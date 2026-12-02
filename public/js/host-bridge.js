/**
 * Everything the PC page knows about its host. In a browser tab
 * (`window.proxvocx` absent) it can pair and report status only; in the
 * desktop app the preload adds cross-origin fetch, silent capture and input.
 */

const native = typeof window !== 'undefined' ? window.proxvocx : undefined;

export const isDesktop = !!native;

export const hostBridge = {
  isDesktop,

  /** Version of the desktop shell, or null in a browser tab. */
  version: native?.version ?? null,
  platform: native?.platform ?? guessPlatform(),

  /** Falls back to a browser-friendly label so the machine list is readable. */
  async defaultName() {
    if (native?.hostname) {
      try { return await native.hostname(); } catch { /* fall through */ }
    }
    return `${guessPlatform()} (browser)`;
  },

  capabilities: {
    /** Cross-origin fetch without CORS — only the desktop shell can do this. */
    proxy: !!native?.fetch,
    /** Screen capture. Browsers can, but only behind a per-session picker. */
    capture: !!native?.listScreenSources || !!navigator?.mediaDevices?.getDisplayMedia,
    captureSilent: !!native?.listScreenSources,
    /** Synthetic mouse and keyboard. Impossible from a page. */
    input: !!native?.injectInput,
    /** A real, scripted browser tab on the PC's own network. Desktop-only. */
    scripts: !!native?.scriptedOpen,
    /** Browser-exact requests and relayed WebSockets, for the native engine. */
    rawFetch: !!native?.rawFetch,
    websockets: !!native?.wsOpen,
  },

  /** Refreshes flags only the host can answer (e.g. whether the native input module loaded). */
  async probe() {
    if (native?.inputAvailable) {
      try {
        this.capabilities.input = await native.inputAvailable();
      } catch {
        this.capabilities.input = false;
      }
    }
    return this.capabilities;
  },

  /** A browser-exact request for the native engine; see desktop/bridge/raw-fetch.js. */
  async rawFetch(request) {
    if (!native?.rawFetch) throw new Error('the desktop app is required to proxy requests');
    return native.rawFetch(request);
  },

  /** Relayed WebSockets; events for every socket arrive through onWsEvent. */
  wsOpen(request) {
    if (!native?.wsOpen) return Promise.reject(new Error('this PC cannot open WebSockets'));
    return native.wsOpen(request);
  },
  wsSend(id, data) { native?.wsSend?.(id, data); },
  wsClose(id, code, reason) { native?.wsClose?.(id, code, reason); },
  onWsEvent(callback) { return native?.onWsEvent?.(callback) || (() => {}); },

  /** Performs a proxied HTTP request. Rejects when there is no native host. */
  async fetch(request) {
    if (!native?.fetch) throw new Error('the desktop app is required to proxy requests');
    return native.fetch(request);
  },

  async listScreenSources() {
    if (native?.listScreenSources) return native.listScreenSources();
    return [];
  },

  /** A MediaStream of the screen: the chosen source in the desktop app, the system picker in a browser. */
  async captureScreen({ sourceId = null, maxHeight = 1080, frameRate = 60 } = {}) {
    if (native?.listScreenSources) {
      const sources = await native.listScreenSources();
      if (!sources.length) throw new Error('no screen sources were offered by the system');
      const chosen = sources.find((s) => s.id === sourceId) || sources[0];
      // Input arrives as 0..1 of *this* display, so main has to know which one.
      native.setActiveDisplay?.(chosen.displayId);
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: chosen.id,
            // The legacy constraint path ignores aspect ratio, so derive the
            // width cap from the display or non-16:9 screens get letterboxed.
            maxWidth: widthCapFor(chosen, maxHeight),
            maxHeight,
            maxFrameRate: frameRate,
          },
        },
      });
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('this browser cannot capture the screen');
    }
    return navigator.mediaDevices.getDisplayMedia({
      audio: false,
      // Without `ideal` the picker may deliver a very low frame rate.
      video: { height: { max: maxHeight }, frameRate: { ideal: frameRate, max: frameRate } },
    });
  },

  /** Applies one input event on the real desktop. No-op without a host. */
  async injectInput(event) {
    if (!native?.injectInput) return false;
    return native.injectInput(event);
  },

  /** Durable key/value store. Survives a cleared browser profile in Electron. */
  async loadStore() {
    if (native?.loadStore) {
      try { return (await native.loadStore()) || {}; } catch { /* fall through */ }
    }
    try { return JSON.parse(localStorage.getItem('proxvocx.host') || '{}'); } catch { return {}; }
  },

  async saveStore(patch) {
    const merged = { ...(await this.loadStore()), ...patch };
    if (native?.saveStore) {
      try { await native.saveStore(merged); return merged; } catch { /* fall through */ }
    }
    try { localStorage.setItem('proxvocx.host', JSON.stringify(merged)); } catch { /* full or private */ }
    return merged;
  },

  async setAutoLaunch(enabled) {
    if (!native?.setAutoLaunch) return false;
    return native.setAutoLaunch(enabled);
  },

  async getAutoLaunch() {
    if (!native?.getAutoLaunch) return false;
    try { return await native.getAutoLaunch(); } catch { return false; }
  },

  /** Lets the shell reflect connector state in the tray icon and tooltip. */
  reportStatus(status) {
    native?.reportStatus?.(status);
  },

  /**
   * Opens a real scripted browser tab on the PC and returns a MediaStream of
   * it. JPEG frames arrive over IPC and are painted to a canvas whose
   * captureStream() feeds WebRTC.
   */
  async openScriptedBrowser(sessionId, url, {
    width = 1600, height = 1000, frameRate = 30, quality = 92, onNavState,
  } = {}) {
    if (!native?.scriptedOpen) {
      throw new Error('the desktop app is required to run a scripted browser tab');
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });

    /* Manual capture: exactly one captured frame per frame actually painted.
       Sampling the canvas on its own timer instead means the capture clock and
       the paint clock are never in step — every frame waits up to a full
       sampling interval before it is picked up, and a still page is re-encoded
       over and over for no reason. */
    let stream = canvas.captureStream(0);
    let [track] = stream.getVideoTracks();
    if (typeof track?.requestFrame !== 'function') {
      for (const t of stream.getTracks()) t.stop();
      stream = canvas.captureStream(frameRate);
      [track] = stream.getVideoTracks();
    }

    // Keep only the newest frame and decode one at a time, so decodes can't
    // queue up (growing lag) or resolve out of order.
    let latest = null;
    let decoding = false;

    async function drainFrames() {
      if (decoding) return;
      decoding = true;
      try {
        while (latest) {
          const frame = latest;
          latest = null;
          let bitmap;
          try {
            bitmap = await createImageBitmap(new Blob([frame.jpeg], { type: 'image/jpeg' }));
          } catch {
            continue; /* a corrupt frame is not worth failing the session over */
          }
          if (canvas.width !== frame.width) canvas.width = frame.width;
          if (canvas.height !== frame.height) canvas.height = frame.height;
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          track.requestFrame?.();
        }
      } finally {
        decoding = false;
      }
    }

    const offFrame = native.onScriptedFrame(({ sessionId: id, jpeg, width: w, height: h }) => {
      if (id !== sessionId) return;
      latest = { jpeg, width: w, height: h };
      drainFrames();
    });

    /* A page that is not repainting paints nothing, so under manual capture it
       produces no frames at all — correct, and free, but it leaves nothing for
       a receiver that joins or recovers mid-stillness to decode. One frame a
       second is enough to keep that from being a black screen. */
    const keepAlive = setInterval(() => { if (!decoding) track.requestFrame?.(); }, 1000);

    const offNav = native.onScriptedNavState(({ sessionId: id, ...state }) => {
      if (id === sessionId) onNavState?.(state);
    });

    try {
      await native.scriptedOpen({ sessionId, url, width, height, frameRate, quality });
    } catch (err) {
      // Nobody gets a handle to close() on failure, so release it all here.
      clearInterval(keepAlive);
      offFrame();
      offNav();
      for (const t of stream.getTracks()) t.stop();
      throw err;
    }

    return {
      stream,
      resize: (w, h) => native.scriptedResize?.(sessionId, w, h),
      navigate: (action, navUrl) => native.scriptedNavigate(sessionId, action, navUrl),
      sendInput: (event) => native.scriptedInput(sessionId, event),
      close() {
        clearInterval(keepAlive);
        offFrame();
        offNav();
        native.scriptedClose(sessionId);
        for (const t of stream.getTracks()) t.stop();
      },
    };
  },
};

/** Width cap for `maxHeight` on this display, rounded even for the encoder. 16:9 if bounds are unknown. */
function widthCapFor(source, maxHeight) {
  const { width, height } = source?.bounds || {};
  const aspect = width && height ? width / height : 16 / 9;
  return Math.round((maxHeight * aspect) / 2) * 2;
}

function guessPlatform() {
  const ua = navigator?.userAgent || '';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'PC';
}
