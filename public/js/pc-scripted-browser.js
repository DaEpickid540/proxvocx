/**
 * Browser mode with JavaScript on, connector side. Like pc-control.js, but the
 * video is an offscreen Electron tab (desktop/bridge/scripted-browser.js), and
 * the data channel also carries navigation commands and state.
 */
import { ref, set, update, remove } from './firebase.js';
import { paths } from './paths.js';
import { iceServers, attachIce } from './signaling.js';
import { INPUT_CHANNEL, isValidEvent, navState as buildNavState } from './input-protocol.js';
import { short } from './pc-proxy.js';
import { CODEC_ORDERS, bitrateFor, tuneSender, preferCodecs } from './video-tuning.js';
import { watchSessions, isOwner, acceptAnswer, endUnownedSessions, CONNECT_TIMEOUT_MS } from './session-host.js';

export function startScriptedBrowserHost({ db, machineId, bridge, log, onStat, getSettings, onSessionChange }) {
  const active = new Map();

  const sessions = watchSessions({
    db, machineId, active, log, accept, teardown,
    matches: (session) => session.mode === 'scripted',
    label: 'scripted session',
    onFailed: () => onStat?.('errors', 1),
  });

  async function accept(sessionId, session) {
    const settings = getSettings?.() || {};

    if (!(await isOwner(db, machineId, session.clientUid))) {
      log?.('refused a scripted session from an account this PC is not paired to', 'warn');
      await remove(ref(db, paths.session(machineId, sessionId)));
      return;
    }
    if (!settings.allowScripts) {
      await update(ref(db, paths.session(machineId, sessionId)), {
        state: 'refused',
        error: 'JavaScript is switched off for Browser mode on this PC.',
      });
      log?.('refused a scripted session — scripts are switched off', 'warn');
      return;
    }
    if (!session.url) {
      await remove(ref(db, paths.session(machineId, sessionId)));
      return;
    }

    log?.(`incoming scripted session ${sessionId.slice(0, 6)} · ${short(session.url)}`, 'good');

    // Declared early because the onNavState callback below refers to it.
    let entry;

    const page = {
      width: settings.scriptedWidth ?? 1600,
      height: settings.scriptedHeight ?? 1000,
      frameRate: settings.scriptedFrameRate ?? 60,
      quality: settings.scriptedQuality ?? 92,
    };

    const scripted = await bridge.openScriptedBrowser(sessionId, session.url, {
      ...page,
      onNavState: (state) => {
        if (entry?.channel?.readyState === 'open') {
          try { entry.channel.send(JSON.stringify(buildNavState(state))); } catch { /* closing */ }
        }
      },
    });

    // The client may have gone while the tab was opening.
    if (sessions.isCancelled(sessionId)) {
      try { scripted.close(); } catch { /* already closed */ }
      return;
    }

    const pc = new RTCPeerConnection({ iceServers: iceServers(settings.turn) });
    for (const track of scripted.stream.getTracks()) pc.addTrack(track, scripted.stream);

    // Same encoder tuning as pc-control.js; the page is mostly text.
    const videoTransceiver = pc.getTransceivers().find((t) => t.sender?.track?.kind === 'video');
    preferCodecs(videoTransceiver, CODEC_ORDERS[settings.codec] || CODEC_ORDERS.auto);

    const channel = pc.createDataChannel(INPUT_CHANNEL, { ordered: true });
    channel.addEventListener('message', (event) => onChannelMessage(sessionId, event.data));

    const detachIce = attachIce(db, machineId, sessionId, pc, 'host');

    pc.addEventListener('connectionstatechange', () => {
      if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
        teardown(sessionId, `connection ${pc.connectionState}`);
      } else if (pc.connectionState === 'connected') {
        log?.('scripted session connected', 'good');
        onStat?.('sessions', 1);
        onSessionChange?.(summary());
      }
    });

    entry = { pc, scripted, channel, page, clientUid: session.clientUid, startedAt: Date.now() };
    active.set(sessionId, entry);
    onSessionChange?.(summary());
    entry.connectTimer = setTimeout(() => {
      if (pc.connectionState !== 'connected') teardown(sessionId, 'the client never connected');
    }, CONNECT_TIMEOUT_MS);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    entry.maxBitrate = bitrateFor(page);
    try {
      await tuneSender(pc.getSenders().find((s) => s.track?.kind === 'video'), {
        // Always 'text': this is a web page, never a game.
        mode: 'text',
        frameRate: page.frameRate,
        maxBitrate: entry.maxBitrate,
      });
    } catch (err) {
      log?.(`could not apply the encoder settings: ${err.message}`, 'warn');
    }

    // Torn down meanwhile: writing the offer now would recreate the row.
    if (active.get(sessionId) !== entry) return;
    await set(ref(db, paths.sessionOffer(machineId, sessionId)), {
      type: offer.type,
      sdp: offer.sdp,
      screen: { width: page.width, height: page.height },
    });
    await update(ref(db, paths.session(machineId, sessionId)), { state: 'offered' });
    if (active.get(sessionId) !== entry) return;

    entry.stopAnswer = acceptAnswer(db, machineId, sessionId, pc, {
      maxBitrate: () => entry.maxBitrate,
      log,
      onFail: () => teardown(sessionId, 'bad answer'),
    });
  }

  async function onChannelMessage(sessionId, raw) {
    const entry = active.get(sessionId);
    if (!entry) return;

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isValidEvent(event)) return;

    if (event.t === 'n') {
      entry.scripted.navigate(event.a, event.url);
      return;
    }
    // A shape request is not OS input and does not go near sendInput().
    if (event.t === 'ar') {
      const size = sizeForAspect(entry.page, event.v);
      entry.scripted.resize(size.width, size.height);
      return;
    }
    try {
      await entry.scripted.sendInput(event);
    } catch (err) {
      log?.(`scripted input rejected: ${err.message}`, 'warn');
    }
  }

  function teardown(sessionId, why) {
    const entry = active.get(sessionId);
    if (!entry) return;
    active.delete(sessionId);

    clearTimeout(entry.connectTimer);
    entry.stopAnswer?.();
    entry.detachIce?.();
    try { entry.channel?.close(); } catch { /* already closed */ }
    try { entry.pc.close(); } catch { /* already closed */ }
    try { entry.scripted.close(); } catch { /* already closed */ }

    log?.(`scripted session ended — ${why}`);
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

/**
 * The configured page size reshaped to the viewer's aspect ratio, keeping the
 * pixel count roughly constant. Bounded so extreme shapes stay sensible.
 */
function sizeForAspect({ width, height }, aspect) {
  const pixels = width * height;
  const even = (n) => Math.round(n / 2) * 2;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  return {
    width: clamp(even(Math.sqrt(pixels * aspect)), 640, 2560),
    height: clamp(even(Math.sqrt(pixels / aspect)), 400, 2000),
  };
}
