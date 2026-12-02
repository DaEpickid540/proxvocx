/**
 * Browser mode's native engine: the real page runs here through Scramjet,
 * with every byte still loaded through the PC.
 *
 * Scramjet lives in an iframe on a separate origin (public-browse/), because
 * proxied pages run scripts on that origin and this one holds the sign-in.
 * The shell has no network: this module relays its MessagePort to the fast
 * lane (fetch-tunnel.js), and draws the tab strip the shell reports.
 */
import { normaliseUrl } from './client-browser.js';
import { browserChrome, hostOf } from './browser-chrome.js';
import { el } from './ui.js';

const HANDSHAKE_READY = 'proxvocx-browse-ready';
const HANDSHAKE_INIT = 'proxvocx-browse-init';
const SHELL_TIMEOUT_MS = 20_000;

export function createNativeBrowserViewer({
  getMachineId, transport, browseOrigin, elements, onStatus, onUnavailable, onNotice,
}) {
  const { stage, overlay, overlayTitle, overlayMessage, urlInput,
          backBtn, forwardBtn, tabList } = elements;
  const { showOverlay, startLoading, finishLoading, setLock } = browserChrome(elements);
  const blankOverlay = { title: overlayTitle.textContent, message: overlayMessage.textContent };

  let frame = null;
  let port = null;
  let shellReady = null;
  let onWindowMessage = null;
  /** Relayed sockets, by the shell's id. */
  const sockets = new Map();
  /** Relayed requests in flight, by the shell's id, so a reset can abort them. */
  const inFlight = new Map();
  /** The shell's last word on its tabs. Empty until it has one open. */
  let tabState = { tabs: [], active: null };
  /** The address last put in the URL bar, so a title change alone leaves what is being typed there. */
  let shownUrl = null;

  function ensureShell() {
    if (shellReady) return shellReady;
    shellReady = new Promise((resolve, reject) => {
      frame = document.createElement('iframe');
      frame.className = 'browser-frame browser-frame--native';
      frame.setAttribute('allow', 'fullscreen; autoplay; clipboard-read; clipboard-write; encrypted-media; picture-in-picture');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.title = 'Web page';

      const timer = setTimeout(() => reject(new Error(
        `The browse site at ${browseOrigin} did not load. Has it been deployed? (See the README.)`,
      )), SHELL_TIMEOUT_MS);

      onWindowMessage = (event) => {
        // Only that frame, from the browse origin, gets the port.
        if (event.origin !== browseOrigin || event.source !== frame?.contentWindow) return;
        if (event.data?.type !== HANDSHAKE_READY) return;
        // One handshake per shell, so a page inside it can't swap the port.
        if (port) return;
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = (portEvent) => onShellMessage(portEvent.data || {}, { resolve, reject, timer });
        frame.contentWindow.postMessage({ type: HANDSHAKE_INIT }, browseOrigin, [channel.port2]);
      };
      window.addEventListener('message', onWindowMessage);

      // The shell announces itself before load; a loaded frame that hasn't is an error page.
      let announced = false;
      const markAnnounced = (event) => {
        if (event.source === frame?.contentWindow && event.data?.type === HANDSHAKE_READY) announced = true;
      };
      window.addEventListener('message', markAnnounced);
      frame.addEventListener('load', () => {
        setTimeout(() => {
          window.removeEventListener('message', markAnnounced);
          if (!announced) {
            clearTimeout(timer);
            reject(new Error(`The browse site at ${browseOrigin} did not respond. Has it been deployed? (See the README.)`));
          }
        }, 4000);
      }, { once: true });

      frame.src = `${browseOrigin}/`;
      stage.append(frame);
    });
    shellReady.catch(() => { shellReady = null; });
    return shellReady;
  }

  function onShellMessage(message, startup) {
    switch (message.t) {
      case 'ready':
        clearTimeout(startup.timer);
        startup.resolve();
        return;
      case 'error':
        clearTimeout(startup.timer);
        startup.reject(new Error(message.message || 'The native engine failed to start.'));
        showOverlay('The native engine hit a problem', message.message || '');
        finishLoading();
        return;
      case 'nav':
        // Active tab changed or updated. No URL means a new, empty tab.
        if (!message.url) {
          showBlank();
          return;
        }
        if (message.url !== shownUrl) {
          shownUrl = message.url;
          urlInput.value = message.url;
          setLock(message.url);
        }
        overlay.hidden = true;
        stage.dataset.state = 'ready';
        onStatus?.({ text: message.title || hostOf(message.url) || 'Ready' });
        return;
      case 'loading':
        if (message.loading) startLoading(); else finishLoading();
        return;
      case 'tabs':
        tabState = { tabs: Array.isArray(message.tabs) ? message.tabs : [], active: message.active };
        if (!tabState.tabs.length) showBlank();
        renderTabs();
        return;
      case 'notice':
        if (message.message) onNotice?.(String(message.message));
        return;
      case 'fetch': relayFetch(message); return;
      case 'ws-open': relaySocketOpen(message); return;
      case 'ws-send': sockets.get(message.id)?.send(message.data); return;
      case 'ws-close': sockets.get(message.id)?.close(message.code, message.reason); return;
      default:
    }
  }

  async function relayFetch({ id, url, method, headers, body }) {
    const controller = new AbortController();
    inFlight.set(id, controller);
    try {
      const response = await transport.native.request(
        { url, method, headers, body },
        { signal: controller.signal },
      );
      port?.postMessage({
        t: 'fetched',
        id,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        body: response.body,
      }, [response.body]);
    } catch (err) {
      port?.postMessage({ t: 'fetch-error', id, message: err?.message || 'Failed to fetch' });
    } finally {
      inFlight.delete(id);
    }
  }

  function relaySocketOpen({ id, url, protocols, headers }) {
    const post = (payload) => port?.postMessage({ t: 'ws-event', id, ...payload },
      payload.data instanceof ArrayBuffer ? [payload.data] : []);
    const socket = transport.native.socket({ url, protocols, headers }, {
      onopen: (protocol) => post({ type: 'open', protocol }),
      onmessage: (data) => post({ type: 'message', data }),
      onerror: (message) => post({ type: 'error', message }),
      onclose: (code, reason) => {
        sockets.delete(id);
        post({ type: 'close', code, reason });
      },
    });
    sockets.set(id, socket);
  }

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
    urlInput.value = url;
    shownUrl = url;
    setLock(url);
    startLoading();
    onStatus?.({ text: `Connecting to ${hostOf(url)}…` });

    const lane = await transport.native.ready(machineId);
    if (!lane.ok) {
      finishLoading();
      onUnavailable?.(lane.reason, url);
      return;
    }
    try {
      await ensureShell();
    } catch (err) {
      finishLoading();
      showOverlay('The native engine could not start', err.message);
      onUnavailable?.('shell', url);
      return;
    }
    port.postMessage({ t: 'go', url });
    updateNavButtons();
  }

  const command = (t) => () => port?.postMessage({ t });

  /** New empty tab. Before the shell is ready, the single tab here is reused. */
  function newTab() {
    if (port) port.postMessage({ t: 'tab-new' });
    else showBlank();
    urlInput.focus();
  }

  function reset() {
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
    for (const socket of sockets.values()) socket.close(1001, '');
    sockets.clear();
    if (onWindowMessage) window.removeEventListener('message', onWindowMessage);
    onWindowMessage = null;
    try { port?.close(); } catch { /* already closed */ }
    port = null;
    frame?.remove();
    frame = null;
    shellReady = null;
    stage.dataset.state = 'empty';
    tabState = { tabs: [], active: null };
    shownUrl = null;
    renderTabs();
  }

  function renderTabs() {
    if (!tabList) return;
    const list = tabState.tabs.length
      ? tabState.tabs
      : [{ id: null, url: '', title: '', loading: false }];
    // Redrawn on every report, so preserve keyboard focus.
    const focused = tabList.contains(document.activeElement)
      ? { id: document.activeElement.closest('.tab')?.dataset.id, part: document.activeElement.className }
      : null;
    tabList.replaceChildren(...list.map((tab) => {
      const active = tab.id === tabState.active || tab.id == null;
      const label = tab.title || (tab.url && tab.url !== 'about:blank' ? hostOf(tab.url) : 'New tab');
      const select = () => { if (tab.id != null && !active) port?.postMessage({ t: 'tab-select', id: tab.id }); };
      const close = () => { if (tab.id != null) port?.postMessage({ t: 'tab-close', id: tab.id }); };
      return el('div', {
        class: `tab${active ? ' active' : ''}${tab.loading ? ' loading' : ''}`,
        dataset: { id: String(tab.id) },
        title: tab.url && tab.url !== label ? `${label}\n${tab.url}` : label,
        // Middle-click closes, as it does in a browser.
        onAuxclick: (event) => { if (event.button === 1) { event.preventDefault(); close(); } },
        onMousedown: (event) => { if (event.button === 1) event.preventDefault(); },
      },
        el('button', {
          class: 'tab-main', role: 'tab', 'aria-selected': String(active), onClick: select,
        },
          el('span', { class: 'tab-icon', 'aria-hidden': 'true' }, initialOf(tab)),
          el('span', { class: 'tab-title' }, label),
        ),
        tab.id == null ? null : el('button', {
          class: 'tab-close', title: 'Close tab', 'aria-label': `Close ${label}`, onClick: close,
        }, '×'),
      );
    }));
    if (focused) tabList.querySelector(`.tab[data-id="${focused.id}"] .${focused.part}`)?.focus();

    // Not scrollIntoView, which would scroll every ancestor too.
    const current = tabList.querySelector('.tab.active');
    if (current) {
      const { offsetLeft: left, offsetWidth: width } = current;
      if (left < tabList.scrollLeft) tabList.scrollLeft = left;
      else if (left + width > tabList.scrollLeft + tabList.clientWidth) tabList.scrollLeft = left + width - tabList.clientWidth;
    }
  }

  /** The empty-tab page: the start screen, with the URL bar cleared for typing. */
  function showBlank() {
    overlayTitle.textContent = blankOverlay.title;
    overlayMessage.textContent = blankOverlay.message;
    overlay.hidden = false;
    stage.dataset.state = 'empty';
    shownUrl = '';
    urlInput.value = '';
    setLock('');
    onStatus?.({ text: 'New tab' });
  }

  function updateNavButtons() {
    // History depth isn't available from Scramjet, so both buttons stay enabled.
    backBtn.disabled = !port;
    forwardBtn.disabled = !port;
  }

  renderTabs();

  return {
    go,
    newTab,
    back: command('back'),
    forward: command('forward'),
    reload: command('reload'),
    reset,
    get current() { return urlInput.value || null; },
  };
}

/** A tab's stand-in for a favicon: the first letter of its site. */
function initialOf(tab) {
  let host = '';
  try { host = new URL(tab.url).hostname.replace(/^www\./, ''); } catch { /* blank tab */ }
  return (host || tab.title || '+').slice(0, 1).toUpperCase();
}

/**
 * The browse site's origin, or null: a local override, then firebase-config.js,
 * then the `<site>-browse` convention. Never this page's own origin.
 */
export function resolveBrowseOrigin(configured) {
  const candidates = [];
  try { candidates.push(localStorage.getItem('proxvocx.browseOrigin')); } catch { /* private mode */ }
  candidates.push(configured);
  const hosted = /^([a-z0-9-]+)\.(web\.app|firebaseapp\.com)$/i.exec(location.hostname);
  if (hosted) candidates.push(`https://${hosted[1]}-browse.web.app`);

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const origin = new URL(candidate).origin;
      if (origin !== location.origin && /^https?:$/.test(new URL(origin).protocol)) return origin;
    } catch { /* not a URL */ }
  }
  return null;
}
