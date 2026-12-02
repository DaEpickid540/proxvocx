/**
 * The PC Control half of the connector.
 *
 * Waits for a client to drop a session under `machines/{id}/sessions`, checks
 * it really is the paired owner, then offers its screen over WebRTC. Input
 * arrives back on a data channel and is replayed on the real desktop through
 * the native host.
 */
import { ref, set, update, remove, onValue, onChildAdded, onChildRemoved, get } from './firebase.js';
import { paths } from './paths.js';
import { iceServers, attachIce, SESSION_MAX_AGE_MS } from './signaling.js';
import {
  INPUT_CHANNEL, FAST_INPUT_CHANNEL, isValidEvent, configState, qualityState,
} from './input-protocol.js';
import {
  CODEC_ORDERS, STREAM_MODES, bitrateFor, tuneSender, preferCodecs, applyBitrateHints, downscaleFor,
} from './video-tuning.js';

/**
 * A session that never gets as far as a connected peer — the viewer stalled
 * mid-handshake but kept its tab (and so its onDisconnect) alive — would
 * otherwise hold a screen capture and an encoder open for nobody, forever.
 */
const CONNECT_TIMEOUT_MS = 90_000;

export function startControlHost({ db, machineId, bridge, log, onStat, getSettings, onSessionChange }) {
  const active = new Map();
  /** Sessions accept() is still setting up, and those removed meanwhile. */
  const pending = new Set();
  const cancelled = new Set();
  let stopped = false;

  sweepStaleSessions(db, machineId).catch(() => {});

  const sessionsRef = ref(db, paths.sessions(machineId));

  const stopAdded = onChildAdded(sessionsRef, async (snapshot) => {
    if (stopped) return;
    const sessionId = snapshot.key;
    const session = snapshot.val();
    if (!session || active.has(sessionId)) return;
    // A 'scripted' session belongs to pc-scripted-browser.js, not here.
    if (session.mode && session.mode !== 'control') return;
    if (session.state && session.state !== 'requesting') return;

    pending.add(sessionId);
    try {
      await accept(sessionId, session);
    } catch (err) {
      log?.(`session ${sessionId.slice(0, 6)} failed: ${err.message}`, 'error');
      onStat?.('errors', 1);
      teardown(sessionId, 'it failed to start');
      await remove(ref(db, paths.session(machineId, sessionId))).catch(() => {});
    } finally {
      pending.delete(sessionId);
      cancelled.delete(sessionId);
    }
  }, (err) => log?.(`session listener failed: ${err.message}`, 'error'));

  const stopRemoved = onChildRemoved(sessionsRef, (snapshot) => {
    // Removed while accept() was still awaiting: it has nothing in `active`
    // yet for teardown() to find, so leave it a note to stop instead.
    if (pending.has(snapshot.key)) cancelled.add(snapshot.key);
    teardown(snapshot.key, 'the client disconnected');
  });

  async function accept(sessionId, session) {
    const settings = getSettings?.() || {};

    const ownerSnap = await get(ref(db, paths.owner(machineId, session.clientUid)));
    if (ownerSnap.val() !== true) {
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
    // Matches DEFAULT_SETTINGS in pc.js. 'text' was the wrong thing to fall
    // back to: it never reduces resolution, so congestion is paid for entirely
    // in frame rate and the picture moves in lurches — the opposite of what a
    // caller who supplied no preference at all is likely to want.
    const streamMode = settings.streamMode ?? 'balanced';
    const stream = await bridge.captureScreen({
      sourceId: settings.screenSourceId || null,
      maxHeight: settings.maxHeight ?? 1080,
      frameRate,
    });

    // Silent multi-display capture (desktop app only) — lets the client swap
    // which monitor it's watching without walking over to this machine.
    const sources = bridge.capabilities.captureSilent
      ? await bridge.listScreenSources().catch(() => [])
      : [];

    // The client may have gone while the capture was starting.
    if (stopped || cancelled.has(sessionId)) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    const pc = new RTCPeerConnection({ iceServers: iceServers(settings.turn) });
    for (const track of stream.getTracks()) pc.addTrack(track, stream);

    // Codec order has to be settled before the offer is built — it *is* the
    // order of the m-line the viewer answers against.
    const videoTransceiver = pc.getTransceivers().find((t) => t.sender?.track?.kind === 'video');
    preferCodecs(videoTransceiver, CODEC_ORDERS[settings.codec] || CODEC_ORDERS.auto);

    // The host opens the channel: it makes the offer, so this saves a
    // renegotiation round trip.
    const channel = pc.createDataChannel(INPUT_CHANNEL, { ordered: true });
    channel.addEventListener('message', (event) => onInputMessage(sessionId, event.data, false));
    // Cursor moves only — unordered and never retransmitted, so one lost
    // packet cannot hold every later position hostage. See FAST_INPUT_CHANNEL.
    // A viewer that predates it simply never opens it and keeps sending moves
    // on the reliable channel, which still works.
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
      // Live capture settings for this session, so recapture() can change one
      // without losing the other.
      sourceId: settings.screenSourceId || sources[0]?.id || null,
      frameRate,
      maxHeight: settings.maxHeight ?? 1080,
      streamMode,
      // The height the viewer asked to receive; 0 means "whatever is captured".
      resolution: 0,
      // Highest pointer sequence number applied so far, so a move that arrives
      // late over the unordered channel cannot drag the cursor backwards.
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
      // So the viewer's controls open showing what is actually being captured
      // rather than their own guess. A dropdown that opens on the wrong entry
      // is worse than no dropdown: the setting you want is already selected,
      // so choosing it fires no change event and nothing happens.
      activeSourceId: entry.sourceId,
      streamMode,
      frameRate,
    });
    await update(ref(db, paths.session(machineId, sessionId)), { state: 'offered' });
    if (active.get(sessionId) !== entry) return;

    const stopAnswer = onValue(ref(db, paths.sessionAnswer(machineId, sessionId)), async (snap) => {
      const answer = snap.val();
      if (!answer?.sdp || pc.signalingState === 'stable') return;
      stopAnswer();
      // The encoder reads its bitrate hints out of the remote description, so
      // the answer is the only place they can be written. A rewrite that some
      // future browser dislikes must not cost the session the picture
      // entirely, hence the retry on the untouched SDP.
      const hinted = applyBitrateHints(answer.sdp, { maxBitrate: entry.maxBitrate });
      try {
        await pc.setRemoteDescription(new RTCSessionDescription({ type: answer.type, sdp: hinted }));
      } catch (err) {
        log?.(`bitrate hints rejected (${err.message}) — connecting without them`, 'warn');
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(answer));
        } catch (plainErr) {
          log?.(`could not accept the answer: ${plainErr.message}`, 'error');
          teardown(sessionId, 'bad answer');
        }
      }
    });
    entry.stopAnswer = stopAnswer;
  }

  /**
   * Sizes the bitrate ceiling to the picture actually being captured, then
   * pushes it — along with the content hint and the degradation preference —
   * onto the live sender.
   *
   * Called once the offer is in place, and again after every `recapture()`:
   * `replaceTrack()` carries the sender's parameters across, but the content
   * hint is a property of the track that was just swapped away, and the
   * ceiling itself depends on the resolution and frame rate that just changed.
   */
  async function applyVideoTuning(entry) {
    const scaleDownBy = downscaleFor(entry.screen.height, entry.resolution);
    // Sized to what is actually encoded — a 720p picture of a 1080p capture
    // needs well under half the bits.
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
   * Logs why the encoder is sending fewer frames than it was asked for.
   *
   * The viewer only sees the result: the picture stutters. From that side a
   * CPU that cannot keep up and a link that cannot carry the bits look the
   * same, and they need opposite fixes. The first needs a lighter codec or a
   * lower resolution; the second needs a lower bitrate or a wired connection.
   * The sender's own stats say which one it is, so they go to the log. Only
   * a change in the limitation is logged, not every tick, so a session that
   * stays limited produces one line rather than a flood.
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

  /**
   * Tells the viewer what the capture settled on — after every change, and
   * whether or not it worked.
   *
   * Without this the viewer's dropdowns are write-only: they show what was
   * asked for rather than what happened, so a refusal is indistinguishable
   * from success and the only record is a log line on this machine.
   */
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

  /* ── input replay ──────────────────────────────────────────── */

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

    // The fast channel is for cursor moves and nothing else — anything that
    // must not be lost has no business arriving on a channel that may lose it.
    if (fromFastChannel && !(event.t === 'p' && event.a === 'move')) return;
    if (event.t === 'p' && Number.isFinite(event.s)) {
      // A move that was overtaken in flight is stale: something newer has
      // already put the cursor somewhere else. Presses and releases are
      // always applied (they carry their own position), but still advance the
      // sequence so an older move cannot land on top of them mid-drag.
      if (event.a === 'move' && event.s <= entry.pointerSeq) return;
      entry.pointerSeq = Math.max(entry.pointerSeq, event.s);
    }

    // These three reconfigure how the picture is captured and coded rather
    // than the OS input state, so they run regardless of the allowInput
    // setting — they are not input.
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
   * Re-opens the capture with new settings and swaps the outgoing track, which
   * is how BOTH the frame-rate and the display change mid-session.
   *
   * Frame rate does not go through track.applyConstraints(): an Electron
   * desktopCapturer track is created through the legacy `mandatory` constraint
   * path, and re-applying constraints on one is silently ignored, so the
   * request looked accepted while nothing changed. Capturing afresh at the
   * requested rate and calling replaceTrack() actually takes effect, and costs
   * no renegotiation because the sender and its transceiver stay put.
   *
   * The chosen source and rate are remembered per session so that changing one
   * does not quietly reset the other back to the connector's defaults.
   */
  async function recapture(sessionId, entry, { sourceId, frameRate }) {
    // A browser tab can only capture via getDisplayMedia, which raises the
    // system picker every time — re-capturing there would put a dialog in
    // front of the user on every dropdown change, so leave it alone.
    if (!bridge.capabilities.captureSilent) {
      const why = 'the PC is running in a browser tab, which cannot change the capture without a picker';
      log?.(`changing the display or frame rate needs the desktop app`, 'warn');
      reportConfig(entry, why);
      return;
    }
    // Kept so a failure can put them back. Applying the request up front is
    // what lets the two settings be changed independently, but it also means
    // a throw leaves the entry claiming settings that were never achieved —
    // and `reportConfig` would then dutifully tell the viewer its broken
    // change had worked.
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
      // Only after the swap has succeeded, or a failure mid-way would leave
      // the session with its old track already stopped and nothing sending.
      for (const track of previous.getTracks()) track.stop();

      log?.(sourceId !== undefined
        ? 'switched display'
        : `frame rate set to ${entry.frameRate} fps`, 'good');
      reportConfig(entry);
    } catch (err) {
      log?.(`could not reconfigure the capture: ${err.message}`, 'warn');
      // The old capture is still the live one, so the old settings are still
      // the true ones. Restore them before telling the viewer, or its dropdown
      // snaps back to the very value that just failed.
      entry.sourceId = previousSourceId;
      entry.frameRate = previousFrameRate;
      reportConfig(entry, err.message);
    }
  }

  /* ── teardown ──────────────────────────────────────────────── */

  function teardown(sessionId, why) {
    const entry = active.get(sessionId);
    if (!entry) return;
    active.delete(sessionId);

    // A session that drops while a key is held leaves that key held on the
    // real desktop, with nobody left to send the release — the viewer is
    // already gone. Everything typed at the PC afterwards then arrives as a
    // chord, which is a genuinely alarming thing to walk back to.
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
    /** Ends every session whose account is no longer in `owners` (revoked). */
    endUnowned(owners, why = 'that account’s access was revoked') {
      for (const [id, entry] of Array.from(active.entries())) {
        if (owners?.[entry.clientUid] !== true) teardown(id, why);
      }
    },
    stop() {
      stopped = true;
      stopAdded();
      stopRemoved();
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

/** Sessions whose client vanished mid-handshake would otherwise pile up. */
async function sweepStaleSessions(db, machineId) {
  const snapshot = await get(ref(db, paths.sessions(machineId)));
  const now = Date.now();
  const dead = [];
  snapshot.forEach((child) => {
    if (child.val()?.mode && child.val().mode !== 'control') return;
    const createdAt = Number(child.val()?.createdAt) || 0;
    if (now - createdAt > SESSION_MAX_AGE_MS) dead.push(child.key);
  });
  await Promise.all(dead.map((id) => remove(ref(db, paths.session(machineId, id)))));
}
