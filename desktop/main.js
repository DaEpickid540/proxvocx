/**
 * proxvocx desktop shell. The window just loads the PC connector page; main
 * supplies what a web page can't do itself:
 *
 *   1. fetch other origins without CORS   (the proxy)
 *   2. capture a display without a picker (the screen stream)
 *   3. synthesise mouse and keyboard      (remote control)
 *
 * plus a tray icon, run-at-login and single-instance handling.
 */
import { app, BrowserWindow, ipcMain, desktopCapturer, screen, Tray, Menu, nativeImage, shell, dialog, session } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { fetchThroughProxy, FetchFailedError } from './bridge/fetcher.js';
import { rawFetch } from './bridge/raw-fetch.js';
import { openSocket, sendSocket, closeSocket, closeAllFor } from './bridge/ws-relay.js';
import { UrlRejectedError } from './bridge/safe-url.js';
import { injectInput, inputAvailable, inputStatus, releaseAll } from './bridge/input.js';
import { startStaticServer, packagedPublicDir } from './bridge/static-server.js';
import {
  openScriptedBrowser, navigateScriptedBrowser, sendScriptedBrowserInput,
  closeScriptedBrowser, closeAllScriptedBrowsers, resizeScriptedBrowser,
} from './bridge/scripted-browser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = packagedPublicDir();

/** Proxied requests use a plain desktop Chrome UA; many sites degrade pages for bot-like UAs. */
function browserUserAgent() {
  const major = String(process.versions.chrome || '126').split('.')[0];
  const platform = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
    : process.platform === 'linux' ? 'X11; Linux x86_64'
      : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

const FETCH_CONFIG = {
  requestTimeoutMs: Number(process.env.PROXVOCX_TIMEOUT_MS) || 20_000,
  maxResponseBytes: Number(process.env.PROXVOCX_MAX_BYTES) || 512 * 1024,
  maxRedirects: 5,
  allowPrivateNetwork: process.env.PROXVOCX_ALLOW_PRIVATE === 'true',
  userAgent: process.env.PROXVOCX_USER_AGENT || browserUserAgent(),
};
/** Hard ceiling for the direct fast lane's per-response size (see pc-fetch.js). */
const FAST_LANE_MAX_BYTES = 16 * 1024 * 1024;
/** webContents ids that have opened a relayed WebSocket, for cleanup. */
const wsOwners = new Set();

/** Rolling log in userData; the app is never started from a terminal. */
const logPath = () => path.join(app.getPath('userData'), 'connector.log');

function toFile(level, args) {
  try {
    const line = `${new Date().toISOString()} [${level}] ${args.map(String).join(' ')}\n`;
    // Keep it from growing without bound across months of daily launches.
    try {
      if (fsSync.statSync(logPath()).size > 512 * 1024) fsSync.unlinkSync(logPath());
    } catch { /* no log yet */ }
    fsSync.appendFileSync(logPath(), line);
  } catch { /* logging must never be the thing that breaks startup */ }
}

const log = {
  debug: () => {},
  info: (...args) => { console.log('[proxvocx]', ...args); toFile('info', args); },
  warn: (...args) => { console.warn('[proxvocx]', ...args); toFile('warn', args); },
  error: (...args) => { console.error('[proxvocx]', ...args); toFile('error', args); },
};

process.on('uncaughtException', (err) => log.error('uncaught:', err?.stack || err));
process.on('unhandledRejection', (err) => log.error('unhandled rejection:', err?.stack || err));

/**
 * Keep the renderer at full priority while hidden in the tray, since screen
 * capture and encoding run there. Must be set before `ready`.
 */
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let mainWindow = null;
let tray = null;
let staticServer = null;
let quitting = false;
/** Bounds of the display currently being shared, in real desktop pixels. */
let activeDisplayBounds = null;

/** Google OAuth rejects user agents containing "Electron/", so strip it. */
const CHROME_LIKE_USER_AGENT = process.versions.chrome
  ? `Mozilla/5.0 (${process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64'}) ` +
    `AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`
  : undefined;

/** Google's own consent flow and Firebase's redirect-back page for it. */
function isAuthPopupUrl(url) {
  try {
    const host = new URL(url).host;
    return host === 'accounts.google.com' || /\.firebaseapp\.com$/.test(host);
  } catch {
    return false;
  }
}

const storePath = () => path.join(app.getPath('userData'), 'connector.json');

async function loadStore() {
  try {
    return JSON.parse(await fs.readFile(storePath(), 'utf8'));
  } catch {
    return {};
  }
}

let storeWrites = Promise.resolve();

/** One write at a time, so two saves never race over the same temp file. */
function saveStore(value) {
  const run = storeWrites.then(() => writeStore(value));
  storeWrites = run.catch(() => {});
  return run;
}

async function writeStore(value) {
  await fs.mkdir(path.dirname(storePath()), { recursive: true });
  // Write to a temp file and rename, so a crash can't truncate the store and lose the machine id.
  const temp = `${storePath()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2), 'utf8');
  try {
    await fs.rename(temp, storePath());
  } catch {
    // Windows can block the rename (indexer, antivirus); fall back to a direct write.
    await fs.writeFile(storePath(), JSON.stringify(value, null, 2), 'utf8');
    await fs.unlink(temp).catch(() => {});
  }
  return value;
}

/**
 * After an in-place update the stored Firebase session can come back empty
 * until a fresh process starts, leaving an unattended PC stuck at sign-in.
 * For an already-paired PC, relaunch once (the timestamp stops a loop).
 */
async function recoverStalledSignIn() {
  try {
    const store = await loadStore();
    if (!store.machineId) return;

    const since = Date.now() - (Number(store.authRelaunchAt) || 0);
    if (since < 5 * 60 * 1000) {
      log.warn('sign-in still not restored after a relaunch — leaving the prompt for the user');
      return;
    }

    await saveStore({ ...store, authRelaunchAt: Date.now() });
    log.warn('stored session did not restore on this start — relaunching once');
    app.relaunch();
    app.exit(0);
  } catch (err) {
    log.error('could not recover the stalled sign-in:', err.message);
  }
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 720,
    minHeight: 520,
    show: false,
    backgroundColor: '#1a1a1e',
    autoHideMenuBar: true,
    title: 'proxvocx connector',
    icon: appIcon(process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The heartbeat and WebRTC sessions run here and must not be throttled in the tray.
      backgroundThrottling: false,
    },
  });

  // The hosted site, or the packaged copy served on localhost.
  const target = process.env.PROXVOCX_SITE_URL
    ? new URL('pc/', process.env.PROXVOCX_SITE_URL).toString()
    : `${staticServer.origin}/pc/`;
  connectorOrigin = new URL(target).origin;

  if (CHROME_LIKE_USER_AGENT) mainWindow.webContents.setUserAgent(CHROME_LIKE_USER_AGENT);

  // Attach before loadURL: ready-to-show often fires before it resolves.
  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.webContents.on('render-process-gone', (_e, d) =>
    log.error('renderer gone:', d?.reason, d?.exitCode));
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) =>
    log.error('did-fail-load:', code, desc, url));
  mainWindow.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) log.warn('renderer:', message);
  });

  // Log how far boot got.
  mainWindow.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      let parsed;
      try {
        const state = await mainWindow.webContents.executeJavaScript(
          `JSON.stringify({
             url: location.href,
             status: document.querySelector('#statusPill')?.textContent,
             signInGateShown: document.querySelector('#signInGate') &&
               !document.querySelector('#signInGate').hidden,
             booting: document.querySelector('#boot') &&
               !document.querySelector('#boot').hidden,
           })`);
        log.info('boot state:', state);
        parsed = JSON.parse(state);
      } catch (err) {
        log.warn('boot state unavailable:', err.message);
        return;
      }
      if (parsed.signInGateShown) await recoverStalledSignIn();
    }, 25000);
  });

  log.info(`loading connector from ${target}`);
  await mainWindow.loadURL(target);

  // Belt and braces, in case the event fired before the listener attached.
  if (!mainWindow.isVisible()) mainWindow.show();

  // Google sign-in must open as an Electron window sharing this session so the
  // OAuth result can post back. Everything else goes to the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 480,
          height: 640,
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, nodeIntegration: false },
        },
      };
    }
    // http(s) only, so page content can't launch protocol handlers.
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-create-window', (popup) => {
    if (CHROME_LIKE_USER_AGENT) popup.webContents.setUserAgent(CHROME_LIKE_USER_AGENT);
  });

  // Closing hides to the tray; the connector keeps running.
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
}

function createTray() {
  tray = new Tray(appIcon('tray.png'));
  tray.setToolTip('proxvocx — starting');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open connector', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => { quitting = true; app.quit(); },
    },
  ]));
  tray.on('click', () => {
    if (mainWindow?.isVisible()) mainWindow.hide();
    else { mainWindow?.show(); mainWindow?.focus(); }
  });
}

/**
 * The bridge controls input and fetches on this network, so only the connector
 * page's origin may call it (not the OAuth popup, which inherits the preload).
 */
let connectorOrigin = null;

function fromConnector(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
  try {
    return !!connectorOrigin && new URL(event.senderFrame?.url || event.sender.getURL()).origin === connectorOrigin;
  } catch {
    return false;
  }
}

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromConnector(event)) throw new Error('not allowed from this page');
    return listener(event, ...args);
  });
}

function on(channel, listener) {
  ipcMain.on(channel, (event, ...args) => {
    if (!fromConnector(event)) return;
    try {
      listener(event, ...args);
    } catch (err) {
      log.warn(`${channel} failed:`, err?.message || err);
    }
  });
}

function registerIpc() {
  handle('proxvocx:hostname', () => {
    const label = process.platform === 'win32' ? 'Windows'
      : process.platform === 'darwin' ? 'Mac' : 'Linux';
    return `${os.hostname()} (${label})`;
  });

  handle('proxvocx:fetch', async (_event, request) => {
    // The database lane keeps the configured cap; the direct lane may ask for more, up to a ceiling.
    const asked = Number(request?.maxBytes);
    const config = Number.isFinite(asked) && asked > FETCH_CONFIG.maxResponseBytes
      ? { ...FETCH_CONFIG, maxResponseBytes: Math.min(asked, FAST_LANE_MAX_BYTES) }
      : FETCH_CONFIG;
    try {
      return await fetchThroughProxy(request, config, log);
    } catch (err) {
      // Errors cross IPC as plain messages, so tag the code on.
      const code = err instanceof UrlRejectedError ? 'ERR_URL_REJECTED'
        : err instanceof FetchFailedError ? err.code
        : 'ERR_FETCH_FAILED';
      const wrapped = new Error(err.message);
      wrapped.name = code;
      throw wrapped;
    }
  });

  handle('proxvocx:rawFetch', async (_event, request) => {
    try {
      return await rawFetch(request, { ...FETCH_CONFIG, maxResponseBytes: FAST_LANE_MAX_BYTES });
    } catch (err) {
      const wrapped = new Error(err.message);
      wrapped.name = err instanceof UrlRejectedError ? 'ERR_URL_REJECTED'
        : err instanceof FetchFailedError ? err.code
        : 'ERR_FETCH_FAILED';
      throw wrapped;
    }
  });

  handle('proxvocx:wsOpen', async (event, request) => {
    const owner = event.sender.id;
    if (!wsOwners.has(owner)) {
      wsOwners.add(owner);
      event.sender.once('destroyed', () => {
        wsOwners.delete(owner);
        closeAllFor(owner);
      });
    }
    await openSocket(owner, request, FETCH_CONFIG, (payload) => {
      if (!event.sender.isDestroyed()) event.sender.send('proxvocx:wsEvent', payload);
    });
    return true;
  });
  on('proxvocx:wsSend', (event, { id, data }) => sendSocket(event.sender.id, id, data));
  on('proxvocx:wsClose', (event, { id, code, reason }) => closeSocket(event.sender.id, id, code, reason));

  handle('proxvocx:screenSources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 0, height: 0 },
    });
    const displays = screen.getAllDisplays();
    return sources.map((source) => {
      const display = displays.find((d) => String(d.id) === String(source.display_id))
        || screen.getPrimaryDisplay();
      return {
        id: source.id,
        name: source.name,
        displayId: String(source.display_id || display.id),
        bounds: display.bounds,
        scaleFactor: display.scaleFactor,
      };
    });
  });

  handle('proxvocx:inputAvailable', () => inputAvailable());

  handle('proxvocx:injectInput', async (_event, event) => {
    const bounds = boundsForEvent(event);
    try {
      await injectInput(event, bounds);
      return true;
    } catch (err) {
      throw new Error(err.message || inputStatus());
    }
  });

  handle('proxvocx:loadStore', () => loadStore());
  handle('proxvocx:saveStore', (_event, value) => saveStore(value));

  handle('proxvocx:getAutoLaunch', () => app.getLoginItemSettings().openAtLogin);
  handle('proxvocx:setAutoLaunch', (_event, enabled) => {
    app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true });
    return app.getLoginItemSettings().openAtLogin;
  });

  on('proxvocx:status', (_event, status) => {
    tray?.setToolTip(`proxvocx — ${status?.text || 'idle'}`);
  });

  on('proxvocx:activeDisplay', (_event, displayId) => {
    const display = screen.getAllDisplays().find((d) => String(d.id) === String(displayId));
    activeDisplayBounds = display?.bounds || null;
  });

  handle('proxvocx:scriptedOpen', (event, { sessionId, url, width, height, frameRate, quality }) => {
    openScriptedBrowser(sessionId, url, {
      width, height, frameRate, quality,
      onFrame: (jpeg, w, h) => {
        if (event.sender.isDestroyed()) return;
        event.sender.send('proxvocx:scriptedFrame', { sessionId, jpeg, width: w, height: h });
      },
      onNavState: (state) => {
        if (event.sender.isDestroyed()) return;
        event.sender.send('proxvocx:scriptedNavState', { sessionId, ...state });
      },
    });
    return true;
  });

  on('proxvocx:scriptedResize', (_event, { sessionId, width, height }) => {
    resizeScriptedBrowser(sessionId, width, height);
  });

  on('proxvocx:scriptedNavigate', (_event, { sessionId, action, url }) => {
    navigateScriptedBrowser(sessionId, { action, url });
  });

  on('proxvocx:scriptedInput', (_event, { sessionId, inputEvent }) => {
    sendScriptedBrowserInput(sessionId, inputEvent);
  });

  on('proxvocx:scriptedClose', (_event, { sessionId }) => {
    closeScriptedBrowser(sessionId);
  });
}

/** Screen bounds for an event: the shared display, or the primary one. */
function boundsForEvent(event) {
  if (activeDisplayBounds) return activeDisplayBounds;
  if (event?.screen?.width && event?.screen?.height) {
    const primary = screen.getPrimaryDisplay();
    return primary.bounds;
  }
  return screen.getPrimaryDisplay().bounds;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  app.whenReady().then(async () => {
    try {
      if (CHROME_LIKE_USER_AGENT) session.defaultSession.setUserAgent(CHROME_LIKE_USER_AGENT);
      // A fixed port keeps the localhost origin (and its stored config and
      // sign-in) stable across restarts. Random port only if it's taken.
      staticServer = await startStaticServer(PUBLIC_DIR, { port: 51820 }).catch((err) => {
        log.warn(`fixed port 51820 unavailable (${err.message}), falling back to a random port — sign-in may not persist across restarts`);
        return startStaticServer(PUBLIC_DIR);
      });
      registerIpc();
      createTray();
      await createWindow();
      log.info(`input backend: ${(await inputAvailable()) ? 'ready' : inputStatus()}`);
    } catch (err) {
      log.error(err);
      dialog.showErrorBox('proxvocx could not start', err.message);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    // Deliberately does nothing: the tray keeps the connector alive.
  });

  app.on('activate', () => {
    if (mainWindow) mainWindow.show();
  });

  app.on('before-quit', async () => {
    quitting = true;
    closeAllScriptedBrowsers();
    // Release held keys so nothing stays pressed after we exit.
    await releaseAll().catch(() => {});
    await staticServer?.close().catch(() => {});
  });
}

/**
 * App icon from `public/icons`. The .ico carries 16-256 px sizes for Windows;
 * `tray@2x.png` is picked up for HiDPI. The .exe/installer icon comes from
 * electron-builder's config in package.json.
 */
function appIcon(name) {
  const image = nativeImage.createFromPath(path.join(PUBLIC_DIR, 'icons', name));
  // new Tray() throws on an empty image.
  return image.isEmpty() ? nativeImage.createFromDataURL(FALLBACK_ICON_DATA_URL) : image;
}

/* Last resort only: a 16px red dot, inline so it cannot itself go missing. */
const FALLBACK_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAoklEQVR42mNkQAX/GYgEjIx' +
  'IGpgY6AhGLRi1YNSCUQtGLRi1YNSCUQuGgQX/8eD/pFrwn5D8fzIt+E9I/j+ZFvwnJP+fTAv+E5L/T6YF/wnJ/yfTgv' +
  '+E5P+TacF/QvL/ybTgPyH5/2Ra8J+Q/H8yLfhPSP4/mRb8JyT/n0wL/hOS/0+mBf8Jyf8n04L/hOT/k2nBf0Ly/8m04' +
  'D8h+f8AI2wjAV8XQ2gAAAAASUVORK5CYII=';
