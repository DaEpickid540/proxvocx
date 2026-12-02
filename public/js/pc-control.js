/**
 * PC Control on the connector: waits for the paired owner to create a
 * session, offers the screen over WebRTC, and replays incoming input through
 * the native host.
 */
import { ref, set, update, remove } from './firebase.js';
import { paths } from './paths.js';
import { iceServers, attachIce } from './signaling.js';
import {
  INPUT_CHANNEL, FAST_INPUT_CHANNEL, isValidEvent, configState, qualityState,
} from './input-protocol.js';
import {
  CODEC_ORDERS, STREAM_MODES, bitrateFor, tuneSender, preferCodecs, downscaleFor,
} from './video-tuning.js';
import { watchSessions, isOwner, acceptAnswer, endUnownedSessions, CONNECT_TIMEOUT_MS } from './session-host.js';

export function startControlHost({ db, machineId, bridge, log, onStat, getSettings, onSessionChange }) {
  const active = new Map();

  const sessions = watchSessions({
    db, machineId, active, log, accept, teardown,
    // Sessions without a mode predate modes and are control sessions.
    matches: (session) => !session.mode || session.mode === 'control',
    label: 'control session',
    onFailed: () => onStat?.('errors', 1),
  });

  async function accept(sessionId, session) {
    const settings = getSettings?.() || {};

    if (!(await isOwner(db, machineId, session.clientUid))) {
      log?.('refused a session from an account this PC is not paired to', 'warn');
      await remove(ref(db, paths.session(machineId, sessionId)));
      return;
    }
    if (settings.allowControl === false) {
      await update(ref(db, paths.session(machineId, sessionId)), {
        state: 'refused',
        error: 'Remote control is switched off on the PC.',
      });
      log?.('refused a session — remote control is switched off', 'warn');
      return;
    }

    log?.(`incoming control session ${sessionId.slice(0, 6)}`, 'good');

    const frameRate = settings.frameRate ?? 60;
    // Matches DEFAULT_SETTINGS in pc.js.
    const streamMode = settings.streamMode ?? 'balanced';
    const stream = await bridge.captureScreen({
      sourceId: settings.screenSourceId || null,
      maxHeight: settings.maxHeight ?? 1080,
      frameRate,
    });

    // Silent multi-display capture (desktop app only), so the viewer can switch monitors.
    const sources = bridge.capabilities.captureSilent
      ? await bridge.listScreenSources().catch(() => [])
      : [];

    // The client may have gone while the capture was starting.
    if (sessions.isCancelled(sessionId)) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    const pc = new RTCPeerConnection({ iceServers: iceServers(settings.turn) });
    for (const track of stream.getTracks()) pc.addTrack(track, stream);

    // Codec order must be set before the offer is created.
    const videoTransceiver = pc.getTransceivers().find((t) => t.sender?.track?.kind === 'video');
    preferCodecs(videoTransceiver, CODEC_ORDERS[settings.codec] || CODEC_ORDERS.auto);

    // The offerer opens the channel, saving a renegotiation.
    const channel = pc.createDataChannel(INPUT_CHANNEL, { ordered: true });
    channel.addEventListener('message', (event) => onInputMessage(sessionId, event.data, false));
    // Cursor moves only (see FAST_INPUT_CHANNEL). Older viewers just don't open it.
    const fastChannel = pc.createDataChannel(FAST_INPUT_CHANNEL, { ordered: false, maxRetransmits: 0 });
    fastChannel.addEventListener('message', (event) => onInputMessage(sessionId, event.data, true));

    const detachIce = attachIce(db, machineId, sessionId, pc, 'host');

    pc.addEventListener('connectionstatechange', () => {
      if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
        teardown(sessionId, `connection ${pc.connectionState}`);
      } else if (pc.connectionState === 'connected') {
        log?.('control session connected', 'good');
        onStat?.('sessions', 1);
        onSessionChange?.(summary());
      }
    });

    const entry = {
      pc, stream, channel, fastChannel, detachIce,
      clientUid: session.clientUid,
      startedAt: Date.now(),
      screen: trackGeometry(stream),
      // Per-session capture settings, so recapture() can change one without resetting the other.
      sourceId: settings.screenSourceId || sources[0]?.id || null,
      frameRate,
      maxHeight: settings.maxHeight ?? 1080,
      streamMode,
      // The height the viewer asked to receive; 0 means "whatever is captured".
      resolution: 0,
      // Highest pointer seq applied, so late moves on the unordered channel are dropped.
      pointerSeq: -1,
    };
    active.set(sessionId, entry);
    onSessionChange?.(summary());
    entry.statsTimer = watchSendQuality(entry);
    entry.connectTimer = setTimeout(() => {
      if (pc.connectionState !== 'connected') teardown(sessionId, 'the client never connected');
    }, CONNECT_TIMEOUT_MS);

    // If the user stops sharing from the browser's own bar, drop the session.
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => teardown(sessionId, 'screen sharing stopped'));
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await applyVideoTuning(entry);
    // Torn down meanwhile: writing the offer now would recreate the row.
    if (active.get(sessionId) !== entry) return;

    await set(ref(db, paths.sessionOffer(machineId, sessionId)), {
      type: offer.type,
      sdp: offer.sdp,
      screen: entry.screen,
      capabilities: {
        input: bridge.capabilities.input && settings.allowInput !== false,
      },
      sources: sources.map((s) => ({ id: s.id, name: s.name })),
      // So the viewer's controls open on the real settings.
      activeSourceId: entry.sourceId,
      streamMode,
      frameRate,
    });
    await update(ref(db, paths.session(machineId, sessionId)), { state: 'offered' });
    if (active.get(sessionId) !== entry) return;

    entry.stopAnswer = acceptAnswer(db, machineId, sessionId, pc, {
      maxBitrate: () => entry.maxBitrate,
      log,
      onFail: () => teardown(sessionId, 'bad answer'),
    });
  }

  /**
   * Sets the bitrate ceiling for the current resolution and frame rate, plus
   * the content hint and degradation preference. Re-run after every
   * recapture(), since the hint belongs to the replaced track.
   */
  async function applyVideoTuning(entry) {
    const scaleDownBy = downscaleFor(entry.screen.height, entry.resolution);
    // Sized to the encoded resolution, not the capture.
    entry.maxBitrate = bitrateFor({
      width: entry.screen.width / scaleDownBy,
      height: entry.screen.height / scaleDownBy,
      frameRate: entry.frameRate,
    });
    const sender = entry.pc.getSenders().find((s) => s.track?.kind === 'video');
    try {
      await tuneSender(sender, {
        mode: entry.streamMode,
        frameRate: entry.frameRate,
        maxBitrate: entry.maxBitrate,
        scaleDownBy,
      });
    } catch (err) {
      // A stream at Chromium's defaults is worse, but it is still a stream.
      log?.(`could not apply the encoder settings: ${err.message}`, 'warn');
    }
  }

  /**
   * Reports why the encoder is under target (CPU vs bandwidth need different
   * fixes). Only changes are logged.
   */
  function watchSendQuality(entry) {
    let lastReason = 'none';
    return setInterval(async () => {
      if (entry.pc.connectionState !== 'connected') return;
      try {
        const report = await entry.pc.getStats();
        report.forEach((stat) => {
          if (stat.type !== 'outbound-rtp' || stat.kind !== 'video') return;
          const reason = stat.qualityLimitationReason || 'none';
          if (reason === lastReason) return;
          lastReason = reason;
          const fps = Math.round(stat.framesPerSecond || 0);
          sendToViewer(entry, qualityState({
            reason, fps, width: stat.frameWidth, height: stat.frameHeight,
          }));
          const size = stat.frameWidth ? ` at ${stat.frameWidth}x${stat.frameHeight}` : '';
          const codec = report.get(stat.codecId)?.mimeType?.replace('video/', '') || 'unknown codec';
          if (reason === 'none') {
            log?.(`stream recovered: ${fps}/${entry.frameRate} fps${size} (${codec})`, 'good');
          } else {
            const hint = {
              cpu: 'the PC cannot encode fast enough. Try "Prefer smoothness (H.264)" or a lower resolution',
              bandwidth: 'the network cannot carry it. Try a wired connection, 30 fps or a lower resolution',
            }[reason] || 'check the connection';
            log?.(`stream limited by ${reason}: ${fps}/${entry.frameRate} fps${size} (${codec}). ${hint}`, 'warn');
          }
        });
      } catch {
        /* getStats can throw while the connection is closing */
      }
    }, 3000);
  }

  /** Tells the viewer what the capture settled on after every change, successful or not. */
  function reportConfig(entry, error = null) {
    sendToViewer(entry, configState({
      sourceId: entry.sourceId,
      frameRate: entry.frameRate,
      streamMode: entry.streamMode,
      resolution: entry.resolution,
      error,
    }));
  }

  function sendToViewer(entry, message) {
    if (entry.channel?.readyState !== 'open') return;
    try {
      entry.channel.send(JSON.stringify(message));
    } catch {
      /* The channel went away mid-send; the session is ending anyway. */
    }
  }

  async function onInputMessage(sessionId, raw, fromFastChannel) {
    const entry = active.get(sessionId);
    if (!entry) return;

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isValidEvent(event)) return;

    // The fast channel may only carry moves.
    if (fromFastChannel && !(event.t === 'p' && event.a === 'move')) return;
    if (event.t === 'p' && Number.isFinite(event.s)) {
      // Drop stale moves. Presses still advance the sequence so an older move
      // can't land after them.
      if (event.a === 'move' && event.s <= entry.pointerSeq) return;
      entry.pointerSeq = Math.max(entry.pointerSeq, event.s);
    }

    // Capture settings, not input, so allowed even when input is off.
    if (event.t === 'fps') return recapture(sessionId, entry, { frameRate: event.v });
    if (event.t === 'disp') return recapture(sessionId, entry, { sourceId: event.id });
    if (event.t === 'res') {
      entry.resolution = event.v;
      await applyVideoTuning(entry);
      log?.(event.v ? `sending at up to ${event.v}p` : 'sending at the captured resolution', 'good');
      return reportConfig(entry);
    }
    if (event.t === 'sm') {
      if (!STREAM_MODES[event.v]) return reportConfig(entry, `unknown stream mode "${event.v}"`);
      entry.streamMode = event.v;
      try {
        await applyVideoTuning(entry);
        log?.(`stream mode set to ${event.v}`, 'good');
        return reportConfig(entry);
      } catch (err) {
        return reportConfig(entry, err.message);
      }
    }

    const settings = getSettings?.() || {};
    if (settings.allowInput === false || !bridge.capabilities.input) return;

    try {
      await bridge.injectInput({ ...event, screen: entry.screen });
    } catch (err) {
      log?.(`input rejected: ${err.message}`, 'warn');
    }
  }

  /**
   * Re-captures with new settings and swaps the track, for both frame rate and
   * display changes. applyConstraints() is silently ignored on Electron
   * desktopCapturer tracks, so a fresh capture is the only way. No
   * renegotiation is needed.
   */
  async function recapture(sessionId, entry, { sourceId, frameRate }) {
    // A browser connector would show the system picker on every change.
    if (!bridge.capabilities.captureSilent) {
      const why = 'the PC is running in a browser tab, which cannot change the capture without a picker';
      log?.(`changing the display or frame rate needs the desktop app`, 'warn');
      reportConfig(entry, why);
      return;
    }
    // Kept so a failure can restore them before reporting back.
    const previousSourceId = entry.sourceId;
    const previousFrameRate = entry.frameRate;
    if (sourceId !== undefined) entry.sourceId = sourceId;
    if (frameRate !== undefined) entry.frameRate = frameRate;

    try {
      const newStream = await bridge.captureScreen({
        sourceId: entry.sourceId,
        maxHeight: entry.maxHeight,
        frameRate: entry.frameRate,
      });
      const sender = entry.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (!sender) throw new Error('no video sender on this session');
      await sender.replaceTrack(newStream.getVideoTracks()[0]);

      const previous = entry.stream;
      entry.stream = newStream;
      entry.screen = trackGeometry(newStream);
      await applyVideoTuning(entry);
      for (const track of newStream.getTracks()) {
        track.addEventListener('ended', () => teardown(sessionId, 'screen sharing stopped'));
      }
      // Stop the old tracks only once the swap succeeded.
      for (const track of previous.getTracks()) track.stop();

      log?.(sourceId !== undefined
        ? 'switched display'
        : `frame rate set to ${entry.frameRate} fps`, 'good');
      reportConfig(entry);
    } catch (err) {
      log?.(`could not reconfigure the capture: ${err.message}`, 'warn');
      // The old capture is still live, so restore its settings.
      entry.sourceId = previousSourceId;
      entry.frameRate = previousFrameRate;
      reportConfig(entry, err.message);
    }
  }

  function teardown(sessionId, why) {
    const entry = active.get(sessionId);
    if (!entry) return;
    active.delete(sessionId);

    // Release any held keys; the viewer is gone and can't.
    bridge.injectInput({ t: 'ku' }).catch(() => { /* no native input backend */ });

    clearInterval(entry.statsTimer);
    clearTimeout(entry.connectTimer);
    entry.stopAnswer?.();
    entry.detachIce?.();
    try { entry.channel?.close(); } catch { /* already closed */ }
    try { entry.fastChannel?.close(); } catch { /* already closed */ }
    try { entry.pc.close(); } catch { /* already closed */ }
    for (const track of entry.stream?.getTracks() || []) track.stop();

    log?.(`control session ended — ${why}`);
    remove(ref(db, paths.session(machineId, sessionId))).catch(() => {});
    onSessionChange?.(summary());
  }

  function summary() {
    return Array.from(active.entries()).map(([id, entry]) => ({
      id,
      clientUid: entry.clientUid,
      startedAt: entry.startedAt,
      state: entry.pc.connectionState,
    }));
  }

  return {
    get sessions() { return summary(); },
    endAll(why = 'ended on the PC') {
      for (const id of Array.from(active.keys())) teardown(id, why);
    },
    endUnowned(owners, why = 'that account’s access was revoked') {
      endUnownedSessions(active, owners, teardown, why);
    },
    stop() {
      sessions.stop();
      this.endAll('the connector stopped');
    },
  };
}

function trackGeometry(stream) {
  const settings = stream.getVideoTracks()[0]?.getSettings?.() || {};
  return {
    width: settings.width || 1920,
    height: settings.height || 1080,
  };
}
