/**
 * Runs a real, scripted browser tab on the PC's network for 'scripted'
 * sessions, and hands its frames and navigation state to the WebRTC side.
 * Rendered offscreen, so nothing appears on the PC's display.
 */
import { BrowserWindow } from 'electron';

const DEFAULT_WIDTH = 1600;
const DEFAULT_HEIGHT = 1000;
const DEFAULT_FRAME_RATE = 60;
/**
 * JPEG quality for frames sent to the renderer. WebRTC re-encodes them, so
 * lower values visibly blur small text. The frames only cross local IPC.
 */
const DEFAULT_QUALITY = 92;

const sessions = new Map(); // sessionId -> { win, width, height }

/** http(s) only: the URL comes from the remote viewer, and loadURL() would render local files. */
function isWebUrl(url) {
  try {
    const { protocol } = new URL(String(url));
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function openScriptedBrowser(sessionId, url, {
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  frameRate = DEFAULT_FRAME_RATE,
  quality = DEFAULT_QUALITY,
  onFrame,
  onNavState,
} = {}) {
  closeScriptedBrowser(sessionId);

  const win = new BrowserWindow({
    width,
    height,
    show: false,
    webPreferences: {
      offscreen: true,
      // Isolated from the connector page's session; this window only renders the chosen site.
      contextIsolation: true,
      nodeIntegration: false,
      partition: `persist:scripted-browser`,
    },
  });

  win.webContents.setFrameRate(frameRate);
  win.webContents.on('paint', (_event, _dirty, image) => {
    // Use the frame's size; it differs from the window's after a resize.
    const size = image.getSize();
    onFrame?.(image.toJPEG(quality), size.width, size.height);
  });

  const pushNavState = () => {
    onNavState?.({
      url: win.webContents.getURL(),
      title: win.webContents.getTitle(),
      canGoBack: win.webContents.canGoBack(),
      canGoForward: win.webContents.canGoForward(),
      loading: win.webContents.isLoading(),
    });
  };
  for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated',
    'did-start-loading', 'did-stop-loading', 'did-fail-load']) {
    win.webContents.on(event, pushNavState);
  }

  // One tab per session, so new windows navigate in place.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isWebUrl(target)) win.loadURL(target).catch(() => {});
    return { action: 'deny' };
  });

  sessions.set(sessionId, { win, width, height });
  if (!isWebUrl(url)) {
    onNavState?.({ url: '', title: '', canGoBack: false, canGoForward: false, loading: false, error: 'only http and https pages can be opened' });
    return;
  }
  win.loadURL(url).catch((err) => {
    onNavState?.({ url, title: '', canGoBack: false, canGoForward: false, loading: false, error: err.message });
  });
}

/** Resizes the viewport in place, keeping the page and its history. */
export function resizeScriptedBrowser(sessionId, width, height) {
  const entry = sessions.get(sessionId);
  if (!entry || !Number.isFinite(width) || !Number.isFinite(height)) return;
  if (entry.width === width && entry.height === height) return;
  entry.width = width;
  entry.height = height;
  try {
    entry.win.setSize(Math.round(width), Math.round(height));
  } catch { /* window already gone */ }
}

export function navigateScriptedBrowser(sessionId, { action, url }) {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  const { win } = entry;
  switch (action) {
    case 'go': if (isWebUrl(url)) win.loadURL(url).catch(() => {}); break;
    case 'back': if (win.webContents.canGoBack()) win.webContents.goBack(); break;
    case 'forward': if (win.webContents.canGoForward()) win.webContents.goForward(); break;
    case 'reload': win.webContents.reload(); break;
    default: break;
  }
}

/** @param {{x:number,y:number}} normalised 0..1 across the session's fixed viewport */
export function sendScriptedBrowserInput(sessionId, event) {
  const entry = sessions.get(sessionId);
  if (!entry || !event || typeof event !== 'object') return;
  const { win, width, height } = entry;
  const wc = win.webContents;

  switch (event.t) {
    case 'p': return pointerEvent(wc, event, width, height);
    case 'w': return wheelEvent(wc, event, width, height);
    case 'k': return keyEvent(wc, event);
    case 'x': return typeText(wc, String(event.v ?? ''));
    default: return undefined;
  }
}

export function closeScriptedBrowser(sessionId) {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  try { entry.win.destroy(); } catch { /* already gone */ }
}

export function closeAllScriptedBrowsers() {
  for (const id of Array.from(sessions.keys())) closeScriptedBrowser(id);
}

function toPixels(event, width, height) {
  return { x: Math.round(event.x * width), y: Math.round(event.y * height) };
}

function pointerEvent(wc, event, width, height) {
  const { x, y } = toPixels(event, width, height);
  const button = event.b === 'right' ? 'right' : event.b === 'middle' ? 'middle' : 'left';

  switch (event.a) {
    case 'move':
      return wc.sendInputEvent({ type: 'mouseMove', x, y });
    case 'down':
      return wc.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 });
    case 'up':
      return wc.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 });
    case 'click':
      wc.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 });
      return wc.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 });
    case 'dblclick':
      wc.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 2 });
      return wc.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 2 });
    default:
      return undefined;
  }
}

function wheelEvent(wc, event, width, height) {
  const { x, y } = toPixels(event, width, height);
  return wc.sendInputEvent({
    type: 'mouseWheel',
    x, y,
    deltaX: -event.dx,
    deltaY: -event.dy,
  });
}

/** DOM `key` values that differ from Electron's sendInputEvent keyCode names. */
const KEY_RENAME = {
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  ' ': 'Space', Escape: 'Escape', Control: 'Control', Alt: 'Alt', Shift: 'Shift',
  Meta: 'Meta', Enter: 'Return', Backspace: 'Backspace', Delete: 'Delete',
  Tab: 'Tab', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  Insert: 'Insert', CapsLock: 'Capslock',
};

function electronKeyCode(event) {
  return KEY_RENAME[event.key] || event.key;
}

function modifierList(mask) {
  const mods = [];
  if (mask & 1) mods.push('control');
  if (mask & 2) mods.push('alt');
  if (mask & 4) mods.push('shift');
  if (mask & 8) mods.push('meta');
  return mods;
}

function keyEvent(wc, event) {
  // isValidEvent() only insists on `code`; a missing `key` must not throw here.
  if (typeof event.key !== 'string' || !event.key) return undefined;
  const keyCode = electronKeyCode(event);
  const modifiers = modifierList(event.m || 0);

  if (event.a === 'down') {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    // Printable keys also need a 'char' event to type into a field.
    if (event.key.length === 1) {
      wc.sendInputEvent({ type: 'char', keyCode: event.key, modifiers });
    }
    return undefined;
  }
  if (event.a === 'up') {
    return wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (event.key.length === 1) wc.sendInputEvent({ type: 'char', keyCode: event.key, modifiers });
  return wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}

function typeText(wc, text) {
  for (const ch of text) {
    wc.sendInputEvent({ type: 'keyDown', keyCode: ch });
    wc.sendInputEvent({ type: 'char', keyCode: ch });
    wc.sendInputEvent({ type: 'keyUp', keyCode: ch });
  }
}
