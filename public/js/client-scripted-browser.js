/**
 * Browser mode, scripted: a real browser tab on the PC, streamed like PC
 * Control. The data channel also carries navigation: the viewer sends
 * go/back/forward/reload and the host reports URL, title and history.
 * Keyboard input is forwarded only while the video has focus.
 */
import { ref, set, update } from './firebase.js';
import { paths } from './paths.js';
import { iceServers, attachIce, createSession, closeSession, waitForDescription } from './signaling.js';
import {
  INPUT_CHANNEL, pointer, wheel, key, buttonFromEvent,
  navGo, navBack, navForward, navReload, pageAspect,
} from './input-protocol.js';
import { normaliseUrl } from './client-browser.js';
import { browserChrome, hostOf } from './browser-chrome.js';

export function createScriptedBrowserViewer({ db, uid, getMachineId, elements, onStatus }) {
  const { video, stage, overlay, urlInput,
          backBtn, forwardBtn } = elements;
  const { showOverlay, startLoading, finishLoading, setLock } = browserChrome(elements);

  let pc = null;
  /** Bumped by every connect and teardown, so a superseded attempt can tell. */
  let attempt = 0;
  let connecting = false;
  let channel = null;
  let shapeObserver = null;
  let shapeTimer = null;
  let lastAspect = 0;
  let sessionId = null;
  let detachIce = null;
  let screen = { width: 1280, height: 800 };
  let lastMoveSent = 0;
  // Latest move inside the send interval, sent in the next slot so it isn't lost.
  let pendingPoint = null;
  let moveTimer = null;

  function flushMove() {
    clearTimeout(moveTimer);
    moveTimer = null;
    if (!pendingPoint) return;
    lastMoveSent = performance.now();
    send(pointer('move', pendingPoint.x, pendingPoint.y));
    pendingPoint = null;
  }
  let navStateKnown = false;

  async function go(rawUrl) {
    const machineId = getMachineId();
    if (!machineId) {
      showOverlay('No PC selected', 'Pick a PC to browse through first.');
      return;
    }
    const url = normaliseUrl(rawUrl);
    if (!url) {
      showOverlay('That is not a URL', 'Try something like example.com, or type a search.');
      return;
    }

    if (channel?.readyState === 'open') {
      urlInput.value = url;
      startLoading();
      send(navGo(url));
      return;
    }
    await connect(url);
  }

  function back() { if (channel?.readyState === 'open') send(navBack()); }
  function forward() { if (channel?.readyState === 'open') send(navForward()); }
  function reload() { if (channel?.readyState === 'open') send(navReload()); }

  async function connect(url) {
    // A new address replaces a connection still in progress.
    if (pc || connecting) await teardown();
    const mine = ++attempt;
    connecting = true;
    const machineId = getMachineId();
    showOverlay('Opening a scripted browser tab…', 'The PC is starting a real browser tab for this page.');
    stage.dataset.state = 'connecting';
    startLoading();

    try {
      const created = await createSession(db, machineId, uid, 'scripted', { url });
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

      pc = new RTCPeerConnection({ iceServers: iceServers() });
      detachIce = attachIce(db, machineId, sessionId, pc, 'viewer');

      pc.addEventListener('track', (event) => {
        video.srcObject = event.streams[0];
        video.play().catch(() => {});
      });

      pc.addEventListener('datachannel', (event) => {
        if (event.channel.label !== INPUT_CHANNEL) return;
        channel = event.channel;
        channel.addEventListener('message', onChannelMessage);
        channel.addEventListener('close', () => { channel = null; });
      });

      pc.addEventListener('connectionstatechange', () => {
        const st = pc?.connectionState;
        if (st === 'connected') {
          overlay.hidden = true;
          stage.dataset.state = 'ready';
          finishLoading();
          watchStageShape();
        } else if (['failed', 'closed', 'disconnected'].includes(st)) {
          teardownAndExplain(st === 'failed'
            ? 'The peer connection failed. The PC may be behind a network that needs a TURN relay.'
            : 'The PC ended the session.');
        }
      });

      await pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: offer.sdp }));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await set(ref(db, paths.sessionAnswer(machineId, sessionId)), { type: answer.type, sdp: answer.sdp });
      await update(ref(db, paths.session(machineId, sessionId)), { state: 'answered' });
    } catch (err) {
      if (mine !== attempt) return;
      await teardown();
      showOverlay('Could not open a scripted browser tab', err.message);
      finishLoading();
    } finally {
      if (mine === attempt) connecting = false;
    }
  }

  function onChannelMessage(event) {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data?.t !== 'ns') return; // only navState travels host → client here

    navStateKnown = true;
    if (data.url) { urlInput.value = data.url; setLock(data.url); }
    backBtn.disabled = !data.canGoBack;
    forwardBtn.disabled = !data.canGoForward;
    if (data.loading) startLoading(); else finishLoading();
    onStatus?.({ text: data.loading ? `Loading ${hostOf(data.url)}…` : (data.title || data.url || 'Ready') });
  }

  async function teardownAndExplain(why) {
    const was = !!pc;
    await teardown();
    if (was) showOverlay('Disconnected', why);
  }

  async function teardown() {
    attempt += 1;
    connecting = false;
    detachIce?.();
    detachIce = null;
    try { channel?.close(); } catch { /* already closed */ }
    channel = null;
    try { pc?.close(); } catch { /* already closed */ }
    pc = null;
    if (video.srcObject) {
      for (const track of video.srcObject.getTracks()) track.stop();
      video.srcObject = null;
    }
    stopWatchingShape();
    const machineId = getMachineId();
    if (machineId && sessionId) await closeSession(db, machineId, sessionId);
    sessionId = null;
    navStateKnown = false;
    stage.dataset.state = 'empty';
  }

  /**
   * Tells the host the stage's aspect ratio so it renders to fill it. Sent on
   * connect and on significant resizes, debounced, since re-rendering is costly.
   */
  function sendStageShape() {
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const ratio = rect.width / rect.height;
    if (lastAspect && Math.abs(ratio - lastAspect) / lastAspect < 0.02) return;
    lastAspect = ratio;
    send(pageAspect(ratio));
  }

  function watchStageShape() {
    sendStageShape();
    if (shapeObserver || typeof ResizeObserver === 'undefined') return;
    shapeObserver = new ResizeObserver(() => {
      clearTimeout(shapeTimer);
      shapeTimer = setTimeout(sendStageShape, 250);
    });
    shapeObserver.observe(stage);
  }

  function stopWatchingShape() {
    clearTimeout(shapeTimer);
    shapeObserver?.disconnect();
    shapeObserver = null;
    lastAspect = 0;
  }

  const send = (event) => {
    if (!channel || channel.readyState !== 'open') return;
    try { channel.send(JSON.stringify(event)); } catch { /* buffer full — drop it */ }
  };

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
    video.addEventListener('pointermove', (event) => {
      const point = toScreenPoint(event);
      if (!point.inside) return;
      pendingPoint = point;
      const wait = 8 - (performance.now() - lastMoveSent);
      if (wait <= 0) flushMove();
      else if (!moveTimer) moveTimer = setTimeout(flushMove, wait);
    });
    video.addEventListener('pointerdown', (event) => {
      const point = toScreenPoint(event);
      if (!point.inside) return;
      event.preventDefault();
      video.focus();
      flushMove();
      send(pointer('down', point.x, point.y, buttonFromEvent(event)));
    });
    video.addEventListener('pointerup', (event) => {
      const point = toScreenPoint(event);
      if (!point.inside) return;
      event.preventDefault();
      flushMove();
      send(pointer('up', point.x, point.y, buttonFromEvent(event)));
    });
    video.addEventListener('dblclick', (event) => {
      const point = toScreenPoint(event);
      if (point.inside) send(pointer('dblclick', point.x, point.y, buttonFromEvent(event)));
    });
    video.addEventListener('contextmenu', (event) => event.preventDefault());
    video.addEventListener('wheel', (event) => {
      const point = toScreenPoint(event);
      if (!point.inside) return;
      event.preventDefault();
      send(wheel(point.x, point.y, event.deltaX, event.deltaY));
    }, { passive: false });

    // Only while the video has focus, so typing in the URL bar works.
    window.addEventListener('keydown', (event) => {
      if (document.activeElement !== video) return;
      event.preventDefault();
      send(key('down', event));
    }, true);
    window.addEventListener('keyup', (event) => {
      if (document.activeElement !== video) return;
      event.preventDefault();
      send(key('up', event));
    }, true);
  }

  bindInput();

  return {
    go, back, forward, reload,
    reset: () => teardown(),
    get connected() { return pc?.connectionState === 'connected'; },
    get current() { return urlInput.value || null; },
  };
}
