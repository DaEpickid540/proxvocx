/**
 * PC Control viewer: answers the connector's WebRTC offer, shows the screen in
 * a <video>, and sends mouse and keyboard input over the data channel.
 * Keyboard capture is explicit (click to take, Escape to release) so browser
 * and PC shortcuts don't fight.
 */
import { ref, set, update } from './firebase.js';
import { paths } from './paths.js';
import { iceServers, attachIce, createSession, closeSession, waitForDescription } from './signaling.js';
import {
  INPUT_CHANNEL, FAST_INPUT_CHANNEL, pointer, pointerRel, wheel, text as textEvent,
  clipboard as clipboardEvent, buttonFromEvent, setFps, switchDisplay, keysUp,
  streamMode as streamModeEvent, setResolution as setResolutionEvent, modifierMask,
} from './input-protocol.js';
import { loadRemap, resolveKey } from './key-remap.js';

const HIDE_HINT_KEY = 'proxvocx.hideEscHint';
const SMOOTHING_KEY = 'proxvocx.smoothing';

/**
 * Jitter buffer before a frame is shown. Off by default: Light adds ~11-14 ms
 * to every cursor move, and the steadier pacing only helps on a jittery link.
 */
export const SMOOTHING = {
  off: { ms: 0, label: 'Off — lowest latency' },
  light: { ms: 40, label: 'Light — steadier picture, about 40 ms more delay' },
  heavy: { ms: 100, label: 'Heavy — for bad wifi, about 100 ms more delay' },
};

/** Minimum gap between pointer-move sends: a ~120 Hz ceiling. */
const MOVE_INTERVAL_MS = 8;

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

export function createControlViewer({ db, uid, getMachineId, elements, onState, onNotice }) {
  const { stage, video, overlay, overlayTitle, overlayMessage, connectBtn, hint } = elements;

  let pc = null;
  /** Bumped by every connect and teardown, so a superseded attempt can tell. */
  let attempt = 0;
  let connecting = false;
  let channel = null;
  let fastChannel = null;
  let videoReceiver = null;
  let smoothing = loadSmoothing();
  let keyMap = loadRemap();
  // Shared by pointer events on both channels so the host can drop stale moves.
  let pointerSeq = 0;
  // Latest move that arrived inside the send interval; sent in the next slot so
  // the final position is never lost.
  let pendingPoint = null;
  let moveTimer = null;
  // Why the picture is degraded: the host's reason ('cpu', 'bandwidth') or 'decode' locally.
  let hostLimit = 'none';
  let localLimit = 'none';
  let lastDropped = null;
  let resolution = 0;
  let sessionId = null;
  let detachIce = null;
  let statsTimer = null;
  let captured = false;
  let mouseLocked = false;
  // Chromium reports one bogus movementX/Y right after a pointer lock is
  // acquired (and after refocusing a locked window). Skip it.
  let skipNextMove = false;
  let hostAllowsInput = false;
  let screen = { width: 1920, height: 1080 };
  let sources = [];
  // Taken from the offer so the controls open showing the PC's real settings.
  let activeSourceId = null;
  let activeMode = 'text';
  let captureFps = 60;
  let lastMoveSent = 0;
  // Relative deltas that arrive faster than the send rate are summed, not dropped.
  let pendingDX = 0;
  let pendingDY = 0;
  const MAX_REL_DELTA = 350; // px/event — clamps any other single-event outlier

  /**
   * Keys sent down and not yet released. The viewer misses key-ups in ordinary
   * ways (ChromeOS eats the Search key, the browser keeps Ctrl+W, focus moves
   * mid-chord), so this lets us release them ourselves instead of leaving a
   * modifier latched on the PC.
   */
  const heldKeys = new Map(); // physical code -> { code, key } actually sent

  /** `onState` re-renders from the full state, so always send all of it. */
  function emitState(patch = {}) {
    onState?.({
      connected: !!pc && pc.connectionState === 'connected',
      status: pc ? pc.connectionState : 'idle',
      canInput: hostAllowsInput,
      screen,
      sources,
      activeSourceId,
      streamMode: activeMode,
      frameRate: captureFps,
      mouseLocked,
      resolution,
      smoothing,
      limit: localLimit !== 'none' ? localLimit : hostLimit,
      ...patch,
    });
  }

  async function connect() {
    const machineId = getMachineId();
    if (!machineId) {
      showOverlay('No PC selected', 'Pick a PC to control first.', true);
      return;
    }
    // Ignore repeat clicks while connecting, or the first peer connection is orphaned.
    if (pc || connecting) return;
    connecting = true;
    const mine = ++attempt;

    showOverlay('Connecting…', 'Waiting for the PC to offer its screen.', false);
    stage.dataset.state = 'connecting';
    emitState({ connected: false, status: 'connecting' });

    try {
      const created = await createSession(db, machineId, uid, 'control');
      // Disconnected or switched PC meanwhile: release the row and stop.
      if (mine !== attempt) {
        closeSession(db, machineId, created);
        return;
      }
      sessionId = created;

      const offer = await waitForDescription(db, paths.sessionOffer(machineId, sessionId), 30_000, {
        sessionPath: paths.session(machineId, sessionId),
      });
      if (mine !== attempt) return;
      screen = offer.screen || screen;
      hostAllowsInput = !!offer.capabilities?.input;
      sources = offer.sources || [];
      activeSourceId = offer.activeSourceId || sources[0]?.id || null;
      activeMode = offer.streamMode || activeMode;
      captureFps = offer.frameRate || captureFps;
      pointerSeq = 0;
      hostLimit = 'none';
      localLimit = 'none';
      lastDropped = null;
      resolution = 0;

      pc = new RTCPeerConnection({ iceServers: iceServers() });
      detachIce = attachIce(db, machineId, sessionId, pc, 'viewer');

      pc.addEventListener('track', (event) => {
        video.srcObject = event.streams[0];
        videoReceiver = event.receiver;
        applySmoothing();
        video.play().catch(() => {
          /* Autoplay is allowed because the element is muted; ignore races. */
        });
      });

      pc.addEventListener('datachannel', (event) => {
        if (event.channel.label === FAST_INPUT_CHANNEL) {
          fastChannel = event.channel;
          fastChannel.addEventListener('close', () => { fastChannel = null; });
          return;
        }
        if (event.channel.label !== INPUT_CHANNEL) return;
        channel = event.channel;
        channel.addEventListener('message', onHostMessage);
        channel.addEventListener('close', () => { channel = null; });
      });

      pc.addEventListener('connectionstatechange', () => {
        const st = pc?.connectionState;
        if (st === 'connected') {
          overlay.hidden = true;
          stage.dataset.state = 'live';
          emitState({ connected: true, status: 'connected' });
          startStats();
        } else if (['failed', 'closed', 'disconnected'].includes(st)) {
          disconnect(st === 'failed'
            ? 'The peer connection failed. The PC may be behind a network that needs a TURN relay.'
            : 'The PC ended the session.');
        }
      });

      await pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: offer.sdp }));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await set(ref(db, paths.sessionAnswer(machineId, sessionId)), {
        type: answer.type,
        sdp: answer.sdp,
      });
      await update(ref(db, paths.session(machineId, sessionId)), { state: 'answered' });
    } catch (err) {
      if (mine !== attempt) return;
      await teardown();
      showOverlay('Could not connect', err.message, true);
      emitState({ connected: false, status: 'failed' });
    } finally {
      if (mine === attempt) connecting = false;
    }
  }

  async function disconnect(why = 'Session ended.') {
    // Mid-connect counts too, or the overlay would sit on "Connecting…".
    const wasLive = !!pc || connecting;
    await teardown();
    if (wasLive) {
      showOverlay('Disconnected', why, true);
      emitState({ connected: false, status: 'idle' });
    }
  }

  async function teardown() {
    attempt += 1;
    connecting = false;
    releaseKeyboard();
    clearInterval(statsTimer);
    statsTimer = null;
    detachIce?.();
    detachIce = null;

    try { channel?.close(); } catch { /* already closed */ }
    channel = null;
    try { fastChannel?.close(); } catch { /* already closed */ }
    fastChannel = null;
    videoReceiver = null;
    clearTimeout(moveTimer);
    moveTimer = null;
    pendingPoint = null;
    pendingDX = 0;
    pendingDY = 0;

    try { pc?.close(); } catch { /* already closed */ }
    pc = null;

    if (video.srcObject) {
      for (const track of video.srcObject.getTracks()) track.stop();
      video.srcObject = null;
    }

    const machineId = getMachineId();
    if (machineId && sessionId) await closeSession(db, machineId, sessionId);
    sessionId = null;
    // The display list belongs to this PC; don't carry it into the next session.
    sources = [];
    activeSourceId = null;
    stage.dataset.state = 'idle';
  }

  /** The connector reporting what the capture actually settled on. */
  function onHostMessage(event) {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message?.t === 'q') {
      hostLimit = typeof message.r === 'string' ? message.r : 'none';
      emitState();
      return;
    }
    if (message?.t !== 'cfg') return;

    if (typeof message.id === 'string') activeSourceId = message.id;
    if (Number.isFinite(message.res)) resolution = message.res;
    if (Number.isFinite(message.fps)) captureFps = message.fps;
    if (typeof message.sm === 'string') activeMode = message.sm;
    emitState();
    if (message.err) onNotice?.(message.err);
  }

  /** Send gated only on the channel, for non-input messages allowed in view-only sessions. */
  const sendConfig = (event) => {
    if (!channel || channel.readyState !== 'open') return;
    try {
      channel.send(JSON.stringify(event));
    } catch {
      /* Buffer full — dropping a move frame is better than blocking. */
    }
  };

  const send = (event) => {
    if (!hostAllowsInput) return;
    sendConfig(event);
  };

  /** An absolute cursor move, over the fast channel when there is one. */
  function sendMove(point) {
    if (!hostAllowsInput) return;
    const message = pointer('move', point.x, point.y, 'left', false, ++pointerSeq);
    if (fastChannel?.readyState === 'open') {
      try {
        fastChannel.send(JSON.stringify(message));
        return;
      } catch {
        /* Fall through to the reliable channel. */
      }
    }
    send(message);
  }

  /** Sends whatever motion is waiting — absolute, relative, or both. */
  function flushPointer() {
    clearTimeout(moveTimer);
    moveTimer = null;
    lastMoveSent = performance.now();
    if (pendingDX || pendingDY) {
      send(pointerRel(pendingDX, pendingDY));
      pendingDX = 0;
      pendingDY = 0;
    }
    if (pendingPoint) {
      sendMove(pendingPoint);
      pendingPoint = null;
    }
  }

  /** Send now if the interval allows, otherwise as soon as it does. */
  function schedulePointerFlush() {
    const wait = MOVE_INTERVAL_MS - (performance.now() - lastMoveSent);
    if (wait <= 0) flushPointer();
    else if (!moveTimer) moveTimer = setTimeout(flushPointer, wait);
  }

  /**
   * Maps a pointer position inside the letterboxed <video> to 0..1 of the
   * remote screen, subtracting the bars `object-fit` leaves.
   */
  function toScreenPoint(event) {
    const rect = video.getBoundingClientRect();
    const videoRatio = (video.videoWidth || screen.width) / (video.videoHeight || screen.height);
    const boxRatio = rect.width / rect.height;

    let drawWidth = rect.width;
    let drawHeight = rect.height;
    if (boxRatio > videoRatio) drawWidth = rect.height * videoRatio;
    else drawHeight = rect.width / videoRatio;

    const offsetX = (rect.width - drawWidth) / 2;
    const offsetY = (rect.height - drawHeight) / 2;

    const x = (event.clientX - rect.left - offsetX) / drawWidth;
    const y = (event.clientY - rect.top - offsetY) / drawHeight;
    return { x, y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  }

  function bindInput() {
    // pointerrawupdate (Chromium, secure contexts) fires without waiting for the
    // next frame. Listen to one event or the other, never both, or relative
    // motion is counted twice.
    const moveEvent = 'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove';
    video.addEventListener(moveEvent, (event) => {
      if (mouseLocked) {
        if (skipNextMove) {
          skipNextMove = false;
          return;
        }
        const dx = clamp(event.movementX, -MAX_REL_DELTA, MAX_REL_DELTA);
        const dy = clamp(event.movementY, -MAX_REL_DELTA, MAX_REL_DELTA);
        pendingDX += dx;
        pendingDY += dy;

        // Only the send is throttled (~120 Hz); deltas keep accumulating.
        schedulePointerFlush();
        return;
      }

      const point = toScreenPoint(event);
      if (!point.inside) return;
      pendingPoint = point;
      schedulePointerFlush();
    });

    video.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      captureKeyboard();
      // Pending motion happened before this press, so send it first.
      flushPointer();
      if (mouseLocked) {
        send(pointer('down', 0, 0, buttonFromEvent(event), true, ++pointerSeq));
        return;
      }
      const point = toScreenPoint(event);
      if (!point.inside) return;
      send(pointer('down', point.x, point.y, buttonFromEvent(event), false, ++pointerSeq));
    });

    video.addEventListener('pointerup', (event) => {
      event.preventDefault();
      flushPointer();
      if (mouseLocked) {
        send(pointer('up', 0, 0, buttonFromEvent(event), true, ++pointerSeq));
        return;
      }
      const point = toScreenPoint(event);
      if (!point.inside) return;
      send(pointer('up', point.x, point.y, buttonFromEvent(event), false, ++pointerSeq));
    });

    // The two clicks are already sent and Windows detects the double click
    // itself; forwarding dblclick too would add two extra clicks.
    video.addEventListener('dblclick', (event) => event.preventDefault());

    // The remote desktop has its own context menu; never show the browser's.
    video.addEventListener('contextmenu', (event) => event.preventDefault());

    video.addEventListener('wheel', (event) => {
      const point = toScreenPoint(event);
      if (!point.inside) return;
      event.preventDefault();
      flushPointer();
      // Convert line/page delta modes to pixels.
      const scale = event.deltaMode === 1 ? 33 // DOM_DELTA_LINE, ~one line
        : event.deltaMode === 2 ? 400          // DOM_DELTA_PAGE
          : 1;                                 // DOM_DELTA_PIXEL
      send(wheel(point.x, point.y, event.deltaX * scale, event.deltaY * scale));
    }, { passive: false });

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    video.addEventListener('blur', releaseKeyboard);

    video.addEventListener('paste', (event) => {
      const value = event.clipboardData?.getData('text');
      if (value) send(textEvent(value));
    });

    // The browser can drop the lock on its own (Escape, alt-tab); keep our state in sync.
    document.addEventListener('pointerlockchange', () => {
      const nowLocked = document.pointerLockElement === video;
      if (nowLocked && !mouseLocked) {
        skipNextMove = true;
        pendingDX = 0;
        pendingDY = 0;
      }
      mouseLocked = nowLocked;
      stage.classList.toggle('mouse-locked', mouseLocked);
      // Escape releases both, and it's the only way out while the mouse is captured.
      if (hint) {
        hint.textContent = nowLocked
          ? 'Press Esc to release the mouse and keyboard'
          : 'Press Esc to release the keyboard';
      }
      emitState();
    });

    // The bogus first delta also appears after refocusing a still-locked window,
    // with no pointerlockchange event.
    window.addEventListener('focus', () => {
      if (mouseLocked) skipNextMove = true;
    });

    // A blur mid-chord sends the key-up elsewhere (e.g. the ChromeOS launcher),
    // so release everything we have pressed.
    window.addEventListener('blur', releaseHeldKeys);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) releaseHeldKeys();
    });

    // Keyboard Lock only works in fullscreen, so take it on entry.
    document.addEventListener('fullscreenchange', () => {
      if (captured) lockSystemKeys();
    });
  }

  /**
   * Asks the browser for keys the OS normally keeps (Search, Alt+Tab, Win).
   * Only works in fullscreen. A long Escape still exits the lock.
   */
  function lockSystemKeys() {
    if (!document.fullscreenElement || !navigator.keyboard?.lock) return;
    navigator.keyboard.lock().catch(() => { /* refused or unsupported */ });
  }

  function unlockSystemKeys() {
    try { navigator.keyboard?.unlock?.(); } catch { /* unsupported */ }
  }

  function onKeyDown(event) {
    if (!captured) return;
    if (event.key === 'Escape') {
      releaseKeyboard();
      event.preventDefault();
      return;
    }
    event.preventDefault();
    // Resolve the remap on keydown and remember it, so the release always matches.
    const target = heldKeys.get(event.code) || resolveKey(keyMap, event.code, event.key);
    if (!target) return; // remapped to nothing
    if (event.code) heldKeys.set(event.code, target);
    send({ t: 'k', a: 'down', key: target.key, code: target.code, m: modifierMask(event) });
  }

  function onKeyUp(event) {
    if (!captured) return;
    event.preventDefault();
    const target = heldKeys.get(event.code) || resolveKey(keyMap, event.code, event.key);
    heldKeys.delete(event.code);
    if (!target) return;
    send({ t: 'k', a: 'up', key: target.key, code: target.code, m: modifierMask(event) });
  }

  /**
   * Releases every key we pressed, then tells the host to release anything it
   * still thinks is held (e.g. from an earlier session).
   */
  function releaseHeldKeys() {
    for (const sent of heldKeys.values()) {
      send({ t: 'k', a: 'up', key: sent.key, code: sent.code, m: 0 });
    }
    heldKeys.clear();
    send(keysUp());
  }

  function hintDismissed() {
    try { return localStorage.getItem(HIDE_HINT_KEY) === '1'; } catch { return false; }
  }

  function captureKeyboard() {
    if (captured || !hostAllowsInput) return;
    captured = true;
    stage.classList.add('captured');
    if (hint) hint.hidden = hintDismissed();
    // Scrolling the video into view would shift it under the pointer and make
    // the remote cursor jump.
    video.focus({ preventScroll: true });
    lockSystemKeys();
  }

  function releaseKeyboard() {
    if (document.pointerLockElement === video) document.exitPointerLock();
    if (!captured) return;
    captured = false;
    unlockSystemKeys();
    // Release held keys before input stops being forwarded.
    releaseHeldKeys();
    stage.classList.remove('captured');
    if (hint) hint.hidden = true;
  }

  function startStats() {
    clearInterval(statsTimer);
    statsTimer = setInterval(async () => {
      if (!pc) return;
      try {
        const report = await pc.getStats();
        let rtt = null;
        let fps = null;
        let dropped = null;
        report.forEach((entry) => {
          if (entry.type === 'candidate-pair' && entry.state === 'succeeded' && entry.currentRoundTripTime != null) {
            rtt = Math.round(entry.currentRoundTripTime * 1000);
          }
          if (entry.type === 'inbound-rtp' && entry.kind === 'video') {
            fps = Math.round(entry.framesPerSecond || 0);
            dropped = entry.framesDropped ?? null;
          }
        });
        // Frames dropped locally mean this device can't decode fast enough.
        if (dropped != null && lastDropped != null) {
          const perSecond = (dropped - lastDropped) / 2;
          localLimit = perSecond > Math.max(2, (fps || 0) * 0.1) ? 'decode' : 'none';
        }
        lastDropped = dropped;
        emitState({ connected: true, status: 'connected', rtt, fps });
      } catch {
        /* getStats can throw during teardown */
      }
    }, 2000);
  }

  function showOverlay(title, message, showButton) {
    overlayTitle.textContent = title;
    overlayMessage.textContent = message;
    connectBtn.hidden = !showButton;
    overlay.hidden = false;
  }

  function loadSmoothing() {
    try {
      const saved = localStorage.getItem(SMOOTHING_KEY);
      return SMOOTHING[saved] ? saved : 'off';
    } catch {
      return 'off';
    }
  }

  function applySmoothing() {
    if (!videoReceiver) return;
    const { ms } = SMOOTHING[smoothing] || SMOOTHING.off;
    // jitterBufferTarget (ms) is the standard; playoutDelayHint (s) is older Chromium.
    try { videoReceiver.jitterBufferTarget = ms; } catch { /* pre-M115 */ }
    try { videoReceiver.playoutDelayHint = ms / 1000; } catch { /* not supported */ }
  }

  bindInput();

  return {
    connect,
    disconnect,
    get connected() { return pc?.connectionState === 'connected'; },
    get canInput() { return hostAllowsInput; },

    /** Ctrl+Alt+Del cannot be typed into a browser — send it as three keys. */
    sendCtrlAltDel() {
      if (!hostAllowsInput) return;
      const chord = [
        { code: 'ControlLeft', k: 'Control' },
        { code: 'AltLeft', k: 'Alt' },
        { code: 'Delete', k: 'Delete' },
      ];
      for (const item of chord) send({ t: 'k', a: 'down', key: item.k, code: item.code, m: 0 });
      for (const item of [...chord].reverse()) send({ t: 'k', a: 'up', key: item.k, code: item.code, m: 0 });
    },

    get sources() { return sources; },
    get mouseLocked() { return mouseLocked; },

    /** Pointer Lock: send relative motion instead of a cursor position, for games. */
    lockMouse() {
      if (!hostAllowsInput) return;
      captureKeyboard();
      video.requestPointerLock?.();
    },
    unlockMouse() {
      if (document.pointerLockElement === video) document.exitPointerLock();
    },

    /**
     * Taps a key this keyboard lacks, or a chord the browser keeps. Modifiers
     * are sent as real key presses because the host ignores the modifier mask.
     * Always released in reverse order, even if a send fails.
     */
    sendKeyTap(code, keyName, mods = {}) {
      if (!hostAllowsInput) return;
      const modKeys = [
        mods.ctrl && ['ControlLeft', 'Control'],
        mods.alt && ['AltLeft', 'Alt'],
        mods.shift && ['ShiftLeft', 'Shift'],
        mods.meta && ['MetaLeft', 'Meta'],
      ].filter(Boolean);

      for (const [modCode, modName] of modKeys) {
        send({ t: 'k', a: 'down', key: modName, code: modCode, m: 0 });
      }
      send({ t: 'k', a: 'down', key: keyName, code, m: 0 });
      send({ t: 'k', a: 'up', key: keyName, code, m: 0 });
      for (const [modCode, modName] of [...modKeys].reverse()) {
        send({ t: 'k', a: 'up', key: modName, code: modCode, m: 0 });
      }
    },

    /** Changes the live capture frame rate without dropping the session. */
    setFrameRate(fps) {
      captureFps = fps;
      sendConfig(setFps(fps));
    },

    /** Caps the height the PC sends at, 0 for everything it captures. */
    setResolution(height) {
      resolution = height;
      sendConfig(setResolutionEvent(height));
    },

    /** Trades a little latency for evenly paced frames; see SMOOTHING. */
    setSmoothing(value) {
      if (!SMOOTHING[value]) return;
      smoothing = value;
      try { localStorage.setItem(SMOOTHING_KEY, value); } catch { /* private mode */ }
      applySmoothing();
      emitState();
    },

    /** Picks up remap rules saved since this viewer was created. */
    reloadKeyRemap() {
      keyMap = loadRemap();
    },

    /** Switches which display the host is capturing without reconnecting. */
    switchDisplay(id) {
      activeSourceId = id;
      sendConfig(switchDisplay(id));
    },

    /** Re-tunes the encoder for the kind of content on screen. */
    setStreamMode(mode) {
      activeMode = mode;
      sendConfig(streamModeEvent(mode));
    },

    dismissHint() {
      try { localStorage.setItem(HIDE_HINT_KEY, '1'); } catch { /* private mode */ }
      if (hint) hint.hidden = true;
    },

    async sendClipboard() {
      if (!hostAllowsInput) return false;
      try {
        const value = await navigator.clipboard.readText();
        if (!value) return false;
        send(clipboardEvent(value));
        return true;
      } catch {
        return false;
      }
    },

    reset() { return disconnect('Switched PC.'); },
  };
}
