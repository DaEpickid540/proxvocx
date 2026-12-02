/**
 * Wire format for remote input, shared by the viewer and the connector.
 * Pointer positions are normalised to 0..1 so neither side needs the other's
 * resolution. Keys are short because a drag sends hundreds of these a second.
 */

export const INPUT_CHANNEL = 'input';

/**
 * Unordered, unreliable channel for absolute pointer moves only. On the
 * ordered channel one lost packet stalls every move behind it; here a lost
 * move is simply superseded by the next. `s` (shared with the reliable
 * channel) lets the host drop moves that arrive out of order.
 */
export const FAST_INPUT_CHANNEL = 'input-fast';

/** `seq` orders pointer events across both channels. */
export const pointer = (action, x, y, button = 'left', rel = false, seq) => ({
  t: 'p', a: action, x: clamp01(x), y: clamp01(y), b: button,
  ...(rel ? { rel: true } : {}),
  ...(Number.isFinite(seq) ? { s: seq } : {}),
});

/** Relative motion under Pointer Lock. */
export const pointerRel = (dx, dy) => ({ t: 'pr', dx: Math.round(dx), dy: Math.round(dy) });

/** Change the host's capture frame rate live. */
export const setFps = (value) => ({ t: 'fps', v: value });

/** Target picture height in pixels (0 = native). Applied as an encoder downscale, so it is instant. */
export const setResolution = (height) => ({ t: 'res', v: Math.round(Number(height) || 0) });

/** Switch the captured display live. */
export const switchDisplay = (id) => ({ t: 'disp', id: String(id) });

/**
 * Width/height ratio of the viewer's stage, for the scripted browser. The PC
 * still decides the pixel budget; this only sets the shape.
 */
export const pageAspect = (ratio) => ({ t: 'ar', v: Math.round(ratio * 1000) / 1000 });

/** Wheel deltas in CSS pixels; the host scales them to notches. */
export const wheel = (x, y, dx, dy) =>
  ({ t: 'w', x: clamp01(x), y: clamp01(y), dx: Math.round(dx), dy: Math.round(dy) });

/** `key`/`code` come straight off the KeyboardEvent. */
export const key = (action, event) => ({
  t: 'k',
  a: action,
  key: event.key,
  code: event.code,
  m: modifierMask(event),
});

/**
 * Release every key the host thinks is held. The viewer misses key-ups in
 * ordinary ways (the OS or browser eats them, focus is lost mid-chord), which
 * would leave a modifier latched on the PC.
 */
export const keysUp = () => ({ t: 'ku' });

/** Re-tune the encoder for a content type. Not input, so allowed on view-only sessions. */
export const streamMode = (value) => ({ t: 'sm', v: String(value) });

/** Literal text: paste or an IME commit. */
export const text = (value) => ({ t: 'x', v: String(value).slice(0, 4096) });

/** Viewer → host clipboard. */
export const clipboard = (value) => ({ t: 'c', v: String(value).slice(0, 100_000) });

/** Navigation commands for a scripted-browser session. */
export const navGo = (url) => ({ t: 'n', a: 'go', url: String(url).slice(0, 2048) });
export const navBack = () => ({ t: 'n', a: 'back' });
export const navForward = () => ({ t: 'n', a: 'forward' });
export const navReload = () => ({ t: 'n', a: 'reload' });

/**
 * Host → viewer: what the capture is actually doing after a change request,
 * so the viewer's controls snap back when a change didn't take.
 *
 * Host → viewer messages (cfg, q, ns) are deliberately absent from
 * isValidEvent: nothing a viewer sends may be accepted as one.
 */
export const configState = ({ sourceId, frameRate, streamMode, resolution, error } = {}) => ({
  t: 'cfg',
  ...(sourceId ? { id: String(sourceId) } : {}),
  ...(Number.isFinite(frameRate) ? { fps: frameRate } : {}),
  ...(streamMode ? { sm: String(streamMode) } : {}),
  ...(Number.isFinite(resolution) ? { res: resolution } : {}),
  ...(error ? { err: String(error).slice(0, 200) } : {}),
});

/** Host → viewer: why the encoder is under target ('none', 'cpu', 'bandwidth', 'other'). */
export const qualityState = ({ reason, fps, width, height }) => ({
  t: 'q',
  r: String(reason || 'none'),
  ...(Number.isFinite(fps) ? { fps } : {}),
  ...(width ? { w: width, h: height } : {}),
});

/** Host → viewer: the scripted browser's navigation state. */
export const navState = ({ url, title, canGoBack, canGoForward, loading }) =>
  ({ t: 'ns', url, title: String(title || '').slice(0, 200), canGoBack: !!canGoBack, canGoForward: !!canGoForward, loading: !!loading });

export const MOD = { ctrl: 1, alt: 2, shift: 4, meta: 8 };

export function modifierMask(event) {
  return (event.ctrlKey ? MOD.ctrl : 0)
    | (event.altKey ? MOD.alt : 0)
    | (event.shiftKey ? MOD.shift : 0)
    | (event.metaKey ? MOD.meta : 0);
}

export function maskToNames(mask) {
  const out = [];
  if (mask & MOD.ctrl) out.push('ctrl');
  if (mask & MOD.alt) out.push('alt');
  if (mask & MOD.shift) out.push('shift');
  if (mask & MOD.meta) out.push('meta');
  return out;
}

/** Rejects malformed events before they reach the OS. */
export function isValidEvent(event) {
  if (!event || typeof event !== 'object') return false;
  switch (event.t) {
    case 'p':
      return ['move', 'down', 'up', 'click', 'dblclick'].includes(event.a)
        && isUnit(event.x) && isUnit(event.y)
        && ['left', 'right', 'middle'].includes(event.b ?? 'left');
    case 'pr':
      return Number.isFinite(event.dx) && Number.isFinite(event.dy)
        && Math.abs(event.dx) <= 100_000 && Math.abs(event.dy) <= 100_000;
    case 'fps':
      return Number.isFinite(event.v) && event.v >= 1 && event.v <= 240;
    case 'res':
      return Number.isInteger(event.v) && (event.v === 0 || (event.v >= 144 && event.v <= 4320));
    case 'disp':
      return typeof event.id === 'string' && event.id.length > 0 && event.id.length <= 256;
    case 'ar':
      return Number.isFinite(event.v) && event.v >= 0.2 && event.v <= 5;
    case 'w':
      return isUnit(event.x) && isUnit(event.y)
        && Number.isFinite(event.dx) && Number.isFinite(event.dy);
    case 'k':
      return ['down', 'up', 'press'].includes(event.a) && typeof event.code === 'string';
    case 'ku':
      return true;
    case 'sm':
      return typeof event.v === 'string' && event.v.length > 0 && event.v.length <= 24;
    // Same limits as text() and clipboard().
    case 'x':
      return typeof event.v === 'string' && event.v.length <= 4096;
    case 'c':
      return typeof event.v === 'string' && event.v.length <= 100_000;
    case 'n':
      if (event.a === 'go') return typeof event.url === 'string' && /^https?:\/\//i.test(event.url);
      return ['back', 'forward', 'reload'].includes(event.a);
    default:
      return false;
  }
}

/**
 * Maps a pointer event over a letterboxed <video> to 0..1 of the remote
 * screen, subtracting the bars `object-fit: contain` leaves. `screen` is the
 * fallback size until the video reports its own.
 */
export function videoPoint(video, screen, event) {
  const rect = video.getBoundingClientRect();
  const videoRatio = (video.videoWidth || screen.width) / (video.videoHeight || screen.height);
  const boxRatio = rect.width / rect.height;

  let drawWidth = rect.width;
  let drawHeight = rect.height;
  if (boxRatio > videoRatio) drawWidth = rect.height * videoRatio;
  else drawHeight = rect.width / videoRatio;

  const x = (event.clientX - rect.left - (rect.width - drawWidth) / 2) / drawWidth;
  const y = (event.clientY - rect.top - (rect.height - drawHeight) / 2) / drawHeight;
  return { x, y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
}

const isUnit = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
const clamp01 = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Buttons a viewer may send. `contextmenu` is suppressed viewer-side. */
export const BUTTONS = ['left', 'middle', 'right'];
export const buttonFromEvent = (event) => BUTTONS[event.button] || 'left';
