/**
 * Replays remote input on the real desktop. Synthesis needs a native module,
 * kept optional so that if it's missing the connector still runs, view-only.
 */

let backend = null;
let probing = null;
let reason = 'not probed yet';

/** Shared probe: concurrent callers wait for the same load. */
function loadBackend() {
  probing ??= probeBackend();
  return probing;
}

async function probeBackend() {
  try {
    const nut = await import('@nut-tree-fork/nut-js');
    // The viewer paces events; nut's default ~100 ms delay makes dragging unusable.
    nut.mouse.config.autoDelayMs = 0;
    nut.keyboard.config.autoDelayMs = 0;
    backend = nut;
    reason = 'ready';
  } catch (err) {
    backend = null;
    reason = `native input module unavailable: ${err.message}`;
  }
  return backend;
}

/**
 * Relative mouse motion for Pointer Lock games (Windows only).
 *
 * nut-js only warps the cursor absolutely, but Chromium's Pointer Lock on
 * Windows reads raw input (WM_INPUT), so games never see those moves. A
 * relative SendInput move enters the same queue a real mouse does. Called
 * through koffi so no native build is needed. Other platforms nudge the cursor.
 */
let sendInput = null;
let sendInputProbed = false;

async function loadSendInput() {
  if (sendInputProbed) return sendInput;
  sendInputProbed = true;
  if (process.platform !== 'win32') return null;
  try {
    // koffi is CJS; its module.exports arrives as the default export.
    const koffi = (await import('koffi')).default;
    const user32 = koffi.load('user32.dll');
    const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
      dx: 'long', dy: 'long',
      mouseData: 'uint32', dwFlags: 'uint32',
      time: 'uint32', dwExtraInfo: 'uint64',
    });
    const INPUT = koffi.struct('INPUT', { type: 'uint32', mi: MOUSEINPUT });
    sendInput = {
      call: user32.func('SendInput', 'uint32', ['uint32', koffi.pointer(INPUT), 'int']),
      size: koffi.sizeof(INPUT),
    };
  } catch {
    // Fall back to cursor nudging.
    sendInput = null;
  }
  return sendInput;
}

const MOUSEEVENTF_MOVE = 0x0001;

export async function inputAvailable() {
  return !!(await loadBackend());
}

export function inputStatus() {
  return reason;
}

/**
 * @param {object} event  a validated event from input-protocol.js
 * @param {{x:number,y:number,width:number,height:number}} bounds
 *        the display being shared, in real desktop pixels
 */
export async function injectInput(event, bounds) {
  const nut = await loadBackend();
  if (!nut) throw new Error(reason);

  // Pointer calls are serialised: moves arrive faster than nut's native calls
  // complete, and concurrent calls overwrite each other's position updates.
  if (event.t === 'p' || event.t === 'pr' || event.t === 'w') {
    const coalesced = coalesceMove(nut, event, bounds);
    if (coalesced) return coalesced;
    // Any other pointer event closes the move slot so later moves stay after it.
    moveSlot = null;
    return enqueue(() => {
      if (event.t === 'pr') return pointerRelEvent(nut, event);
      if (event.t === 'w') return wheelEvent(nut, event, bounds);
      return pointerEvent(nut, event, bounds);
    });
  }

  switch (event.t) {
    case 'k': return keyEvent(nut, event);
    case 'ku': return releaseAllKeys(nut);
    case 'x': return nut.keyboard.type(event.v);
    case 'c': return setClipboard(nut, event.v);
    default: return undefined;
  }
}

/**
 * Keys this connector has pressed and not released. The viewer tracks its
 * own, but only this side knows for sure, e.g. after a dropped connection.
 */
const pressedKeys = new Set();

/** Lets go of everything, in reverse order of pressing. Never throws. */
async function releaseAllKeys(nut) {
  // Release in reverse so a chord doesn't leave a bare Shift+X behind.
  const keys = Array.from(pressedKeys).reverse();
  pressedKeys.clear();
  for (const mapped of keys) {
    try {
      await nut.keyboard.releaseKey(mapped);
    } catch {
      /* Already up, or the backend disagrees about this key — either way the
         goal is "nothing held", so keep going through the rest. */
    }
  }
}

/** The connector is shutting down; do not leave the desktop holding keys. */
export async function releaseAll() {
  const nut = await loadBackend();
  if (nut) await releaseAllKeys(nut);
}

let mouseQueue = Promise.resolve();

/** Runs `task` after every previously queued mouse task has settled. */
function enqueue(task) {
  const run = mouseQueue.then(task, task);
  // Swallow here so one failure doesn't block the queue; the caller still sees it via `run`.
  mouseQueue = run.catch(() => {});
  return run;
}

/**
 * The queued move that hasn't started yet. New moves merge into it (latest
 * absolute position wins, relative deltas add), so the queue never holds more
 * than one move and the cursor can't fall behind.
 */
let moveSlot = null;

function coalesceMove(nut, event, bounds) {
  const isAbsMove = event.t === 'p' && event.a === 'move' && !event.rel;
  const isRelMove = event.t === 'pr';
  if (!isAbsMove && !isRelMove) return null;

  if (moveSlot && moveSlot.event.t === event.t) {
    if (isRelMove) {
      moveSlot.event = { ...moveSlot.event, dx: moveSlot.event.dx + event.dx, dy: moveSlot.event.dy + event.dy };
    } else {
      moveSlot.event = event;
      moveSlot.bounds = bounds;
    }
    return moveSlot.run;
  }

  const slot = { event, bounds };
  moveSlot = slot;
  slot.run = enqueue(() => {
    // Started — from here on a new move needs a task of its own.
    if (moveSlot === slot) moveSlot = null;
    return slot.event.t === 'pr'
      ? pointerRelEvent(nut, slot.event)
      : pointerEvent(nut, slot.event, slot.bounds);
  });
  return slot.run;
}

/**
 * Cursor position tracked locally, since nut's getPosition() is a slow round
 * trip. Cleared on every absolute move.
 */
let cachedPos = null;

function toPixels(event, bounds) {
  return {
    x: Math.round(bounds.x + event.x * bounds.width),
    y: Math.round(bounds.y + event.y * bounds.height),
  };
}

function buttonOf(nut, name) {
  if (name === 'right') return nut.Button.RIGHT;
  if (name === 'middle') return nut.Button.MIDDLE;
  return nut.Button.LEFT;
}

async function pointerEvent(nut, event, bounds) {
  // Under Pointer Lock the x/y is meaningless, so don't warp the cursor.
  if (!event.rel) {
    const { x, y } = toPixels(event, bounds);
    cachedPos = { x, y };
    await nut.mouse.setPosition(new nut.Point(x, y));
  }

  const button = buttonOf(nut, event.b);
  switch (event.a) {
    case 'down':     return nut.mouse.pressButton(button);
    case 'up':       return nut.mouse.releaseButton(button);
    case 'click':    return nut.mouse.click(button);
    case 'dblclick': return nut.mouse.doubleClick(button);
    default:         return undefined; // plain move, already applied
  }
}

/** Always via `enqueue()`; see injectInput() and loadSendInput() above. */
async function pointerRelEvent(nut, event) {
  const si = await loadSendInput();
  if (si) {
    si.call(1, {
      type: 0, // INPUT_MOUSE
      mi: { dx: event.dx, dy: event.dy, mouseData: 0, dwFlags: MOUSEEVENTF_MOVE, time: 0, dwExtraInfo: 0 },
    }, si.size);
    cachedPos = null; // SendInput moved the real cursor — the cache is now unknown, not stale-safe.
    return;
  }
  if (!cachedPos) cachedPos = await nut.mouse.getPosition();
  cachedPos = { x: cachedPos.x + event.dx, y: cachedPos.y + event.dy };
  await nut.mouse.setPosition(new nut.Point(Math.round(cachedPos.x), Math.round(cachedPos.y)));
}

/**
 * Browsers report scroll in pixels and nut in notches. Trackpads send many
 * small deltas, so the remainder carries forward instead of each delta
 * rounding up to a whole notch.
 */
const PIXELS_PER_NOTCH = 100;
let scrollDebtX = 0;
let scrollDebtY = 0;

async function wheelEvent(nut, event, bounds) {
  const { x, y } = toPixels(event, bounds);
  cachedPos = { x, y };
  await nut.mouse.setPosition(new nut.Point(x, y));

  // Reset the remainder on a direction change (a zero delta is not a reversal).
  if (reversed(event.dy, scrollDebtY)) scrollDebtY = 0;
  if (reversed(event.dx, scrollDebtX)) scrollDebtX = 0;

  scrollDebtY += event.dy || 0;
  scrollDebtX += event.dx || 0;

  // Clamped: nut replays notches one blocking call at a time.
  const take = (debt) => clamp(Math.trunc(debt / PIXELS_PER_NOTCH), -10, 10);

  const stepsY = take(scrollDebtY);
  if (stepsY) {
    scrollDebtY = keepFraction(scrollDebtY - stepsY * PIXELS_PER_NOTCH);
    if (stepsY > 0) await nut.mouse.scrollDown(stepsY);
    else await nut.mouse.scrollUp(-stepsY);
  }

  const stepsX = take(scrollDebtX);
  if (stepsX) {
    scrollDebtX = keepFraction(scrollDebtX - stepsX * PIXELS_PER_NOTCH);
    if (stepsX > 0) await nut.mouse.scrollRight(stepsX);
    else await nut.mouse.scrollLeft(-stepsX);
  }
}

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/** Cap the carried remainder at one notch so a hard fling doesn't leak into the next scroll. */
const keepFraction = (debt) => clamp(debt, -PIXELS_PER_NOTCH, PIXELS_PER_NOTCH);

/** True only when `delta` genuinely pushes against an existing debt. */
const reversed = (delta, debt) => !!delta && !!debt && (delta > 0) !== (debt > 0);

async function keyEvent(nut, event) {
  const mapped = mapKey(nut, event.code, event.key);
  if (mapped == null) {
    // No physical key for it — fall back to typing the character on press.
    if (event.a === 'down' && typeof event.key === 'string' && event.key.length === 1) {
      return nut.keyboard.type(event.key);
    }
    return undefined;
  }
  if (event.a === 'down') {
    pressedKeys.add(mapped);
    return nut.keyboard.pressKey(mapped);
  }
  if (event.a === 'up') {
    pressedKeys.delete(mapped);
    return nut.keyboard.releaseKey(mapped);
  }
  await nut.keyboard.pressKey(mapped);
  pressedKeys.delete(mapped);
  return nut.keyboard.releaseKey(mapped);
}

async function setClipboard(nut, value) {
  try {
    await nut.clipboard.setContent(value);
  } catch {
    // Older builds expose it as `copy`.
    await nut.clipboard?.copy?.(value);
  }
}

/** `code` is the physical key; the OS applies the layout. */
function mapKey(nut, code, key) {
  const K = nut.Key;
  if (!code) return null;

  if (/^Key[A-Z]$/.test(code)) return K[code.slice(3)];
  if (/^Digit[0-9]$/.test(code)) return K[`Num${code.slice(5)}`];
  if (/^Numpad[0-9]$/.test(code)) return K[`NumPad${code.slice(6)}`];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return K[code];

  const table = {
    Escape: K.Escape, Tab: K.Tab, CapsLock: K.CapsLock,
    ShiftLeft: K.LeftShift, ShiftRight: K.RightShift,
    ControlLeft: K.LeftControl, ControlRight: K.RightControl,
    AltLeft: K.LeftAlt, AltRight: K.RightAlt,
    MetaLeft: K.LeftSuper, MetaRight: K.RightSuper,
    Space: K.Space, Enter: K.Enter, NumpadEnter: K.Enter,
    Backspace: K.Backspace, Delete: K.Delete, Insert: K.Insert,
    Home: K.Home, End: K.End, PageUp: K.PageUp, PageDown: K.PageDown,
    ArrowUp: K.Up, ArrowDown: K.Down, ArrowLeft: K.Left, ArrowRight: K.Right,
    Minus: K.Minus, Equal: K.Equal,
    BracketLeft: K.LeftBracket, BracketRight: K.RightBracket,
    Backslash: K.Backslash, Semicolon: K.Semicolon, Quote: K.Quote,
    Backquote: K.Grave, Comma: K.Comma, Period: K.Period, Slash: K.Slash,
    NumpadAdd: K.Add, NumpadSubtract: K.Subtract,
    NumpadMultiply: K.Multiply, NumpadDivide: K.Divide,
    NumpadDecimal: K.Decimal, NumLock: K.NumLock,
    PrintScreen: K.Print, ScrollLock: K.ScrollLock, Pause: K.Pause,
    AudioVolumeUp: K.AudioVolUp, AudioVolumeDown: K.AudioVolDown,
    AudioVolumeMute: K.AudioMute,
  };

  const mapped = table[code];
  if (mapped !== undefined) return mapped;

  // Last resort: a printable single character we can type instead.
  return typeof key === 'string' && key.length === 1 ? null : null;
}
