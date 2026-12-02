/**
 * The PC connector's controller.
 *
 * The same code drives the Firebase-hosted page and the desktop app's window;
 * `hostBridge` is the only thing that knows the difference. Its job:
 * register this machine, keep presence fresh, get itself paired to one or
 * more accounts (several Google accounts can share the same PC), and then
 * serve those accounts' proxy requests and sessions.
 */
import {
  initFirebase,
  MissingConfigError,
  usePersistentAuth,
  waitForAuth,
  signInWithGoogle,
  signOut,
  describeAuthError,
  serverNow,
  ref,
  get,
  set,
  update,
  remove,
  onValue,
  onDisconnect,
} from './firebase.js';
import { paths, generateMachineId, HEARTBEAT_MS, formatPairingCode } from './paths.js';
import { publishPairingCode, revokePairingCode, watchForClaim } from './pairing.js';
import { hostBridge } from './host-bridge.js';
import { startProxyServer } from './pc-proxy.js';
import { startControlHost } from './pc-control.js';
import { startScriptedBrowserHost } from './pc-scripted-browser.js';
import { startFetchHost } from './pc-fetch.js';
import { $, el, openModal, toast, confirmModal, formatBytes } from './ui.js';

const DEFAULT_SETTINGS = {
  allowControl: true,
  allowScripts: false,
  allowInput: true,
  allowProxy: true,
  maxHeight: 1080,
  // 30 reads as a stutter on a desktop, where the eye is tracking a cursor and
  // a text caret rather than a moving subject. The encoder only spends bits on
  // frames that actually changed, so on a mostly-still screen the extra 30 are
  // close to free.
  frameRate: 60,
  // 'text' refuses to ever reduce resolution, so the first congestion is paid
  // for entirely in frame rate — which on ordinary wifi is most of the time,
  // and reads as a sharp picture that moves in lurches. 'balanced' is the
  // better default for driving a desktop; 'text' is still there for reading.
  streamMode: 'balanced',
  codec: 'auto',
  // Browser mode with JavaScript on. The page is rendered offscreen at this
  // size, so it is both the sharpness and the layout the site sees — 16:10,
  // matching the shape the viewer's stage expects.
  scriptedWidth: 1600,
  scriptedHeight: 1000,
  // 60, not 30: scrolling is most of what anyone does in a browser, and at 30
  // it reads as judder. Paints only happen when the page changes, so a still
  // page costs nothing extra.
  scriptedFrameRate: 60,
  scriptedQuality: 92,
  // Bumped when a default changes enough that stores saved under the old one
  // should be moved onto it once (see boot()).
  settingsRev: 2,
  screenSourceId: null,
  autoLaunch: false,
};

const state = {
  db: null,
  auth: null,
  machineId: null,
  machineName: 'This PC',
  owners: {},  // uid -> true, for every account this PC is paired to
  settings: { ...DEFAULT_SETTINGS },
  stats: { requests: 0, bytes: 0, sessions: 0, errors: 0 },
  proxy: null,
  control: null,
  scripted: null,
  pairing: null,
  heartbeat: null,
};

/* ── logging ─────────────────────────────────────────────────── */

const logHost = $('#log');
const LOG_LIMIT = 300;

function log(message, kind = '') {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  const line = el('div', { class: `log-line ${kind}` },
    el('span', { class: 'log-time' }, time),
    el('span', { class: 'log-msg' }, message),
  );
  const pinned = logHost.scrollTop + logHost.clientHeight >= logHost.scrollHeight - 24;
  logHost.append(line);
  while (logHost.childElementCount > LOG_LIMIT) logHost.firstElementChild.remove();
  if (pinned) logHost.scrollTop = logHost.scrollHeight;
}

function bumpStat(key, amount) {
  state.stats[key] = (state.stats[key] || 0) + amount;
  renderStats();
}

function renderStats() {
  $('#statRequests').textContent = state.stats.requests.toLocaleString();
  $('#statBytes').textContent = formatBytes(state.stats.bytes);
  $('#statSessions').textContent = state.stats.sessions.toLocaleString();
  $('#statErrors').textContent = state.stats.errors.toLocaleString();
}

/* ── status chrome ───────────────────────────────────────────── */

function setStatus(text, tone = 'idle') {
  $('#statusPill').textContent = text;
  const dot = $('#statusDot');
  dot.classList.toggle('logo-dot--live', tone === 'live');
  dot.classList.toggle('logo-dot--idle', tone === 'idle');
  hostBridge.reportStatus({ text, tone });
}

/* ── capabilities panel ──────────────────────────────────────── */

function renderCapabilities() {
  const caps = hostBridge.capabilities;
  const rows = [
    {
      ok: caps.proxy && state.settings.allowProxy,
      warn: caps.proxy && !state.settings.allowProxy,
      name: 'Browser proxy',
      detail: !caps.proxy
        ? 'Needs the desktop app — a web page cannot fetch other origins.'
        : state.settings.allowProxy
          ? 'Fetching pages on behalf of the client.'
          : 'Switched off in settings.',
    },
    {
      ok: caps.capture && state.settings.allowControl,
      warn: caps.capture && !state.settings.allowControl,
      name: caps.captureSilent ? 'Screen capture' : 'Screen capture (picker)',
      detail: !caps.capture
        ? 'This host cannot capture the screen.'
        : !state.settings.allowControl
          ? 'Remote control is switched off in settings.'
          : caps.captureSilent
            ? 'Shares the selected display without prompting.'
            : 'The browser will ask which window to share each session.',
    },
    {
      ok: caps.input && state.settings.allowInput,
      warn: caps.input && !state.settings.allowInput,
      name: 'Remote input',
      detail: !caps.input
        ? hostBridge.isDesktop
          ? 'The optional input backend is not installed — sessions will be view-only.'
          : 'Needs the desktop app. Sessions from a browser tab are view-only.'
        : state.settings.allowInput
          ? 'Mouse and keyboard will be replayed on this desktop.'
          : 'View-only: input is switched off in settings.',
    },
    {
      ok: caps.scripts && state.settings.allowScripts,
      warn: caps.scripts && !state.settings.allowScripts,
      name: 'Scripted Browser mode',
      detail: !caps.scripts
        ? 'Needs the desktop app — a plain browser tab cannot run a second real browser.'
        : state.settings.allowScripts
          ? 'Browser mode opens a real, scripted tab on this PC — full JavaScript and WebSockets.'
          : 'Off by default. Browser mode falls back to a script-free page render.',
    },
  ];

  $('#capList').replaceChildren(...rows.map((row) => {
    const cls = row.ok ? 'ok' : row.warn ? 'warn' : 'off';
    const glyph = row.ok ? '✓' : row.warn ? '!' : '–';
    return el('div', { class: `cap ${cls}` },
      el('span', { class: 'cap-icon' }, glyph),
      el('div', {},
        el('div', { class: 'cap-name' }, row.name),
        el('div', { class: 'cap-detail' }, row.detail),
      ),
    );
  }));

  $('#browserNotice').hidden = hostBridge.isDesktop;
}

/* ── pairing panel ───────────────────────────────────────────── */

let countdownTimer = null;

async function enterPairingMode() {
  $('#pairPanel').hidden = false;
  $('#linkCard').hidden = true;
  $('#statsCard').hidden = true;
  $('#logCard').hidden = true;
  setStatus('Waiting to be paired', 'idle');

  await issueCode();
}

/**
 * Publishes one code and watches for it to be claimed, writing progress into
 * whatever `codeEl`/`countdownEl` are handed in — the dedicated unpaired
 * panel and the "add another account" modal are the same flow pointed at
 * different DOM.
 */
async function runPairingFlow({ codeEl, countdownEl, onPaired, onError }) {
  clearInterval(countdownTimer);
  if (state.pairing) {
    state.pairing.stop();
    await revokePairingCode(state.db, state.pairing.code);
  }

  codeEl.classList.remove('expired');
  codeEl.textContent = '••••-••••';

  let published;
  try {
    published = await publishPairingCode(state.db, {
      machineId: state.machineId,
      machineName: state.machineName,
      deviceUid: state.auth.currentUser.uid,
    });
  } catch (err) {
    log(`could not publish a pairing code: ${err.message}`, 'error');
    countdownEl.textContent = 'Could not reach Firebase.';
    return;
  }

  codeEl.textContent = formatPairingCode(published.code);
  log('pairing code ready, valid for 5 minutes');

  const stop = watchForClaim(state.db, {
    machineId: state.machineId,
    code: published.code,
    onPaired: (uid) => {
      clearInterval(countdownTimer);
      state.pairing = null;
      log(`paired to account ${uid.slice(0, 8)}…`, 'good');
      onPaired?.(uid);
    },
    onError: (err) => {
      log(`pairing failed: ${err.message}`, 'error');
      onError?.(err);
    },
  });
  state.pairing = { code: published.code, stop };

  countdownTimer = setInterval(() => {
    const left = published.expiresAt - Date.now();
    if (left <= 0) {
      clearInterval(countdownTimer);
      codeEl.classList.add('expired');
      countdownEl.innerHTML = 'This code has expired.';
      return;
    }
    const mins = Math.floor(left / 60000);
    const secs = Math.floor((left % 60000) / 1000);
    countdownEl.innerHTML =
      `Expires in <strong>${mins}:${String(secs).padStart(2, '0')}</strong>`;
  }, 500);
}

function issueCode() {
  return runPairingFlow({
    codeEl: $('#pairCode'),
    countdownEl: $('#pairCountdown'),
    onPaired: () => toast('Paired', 'success'),
  });
}

/** Lets an already-paired PC add a second (or third) Google account. */
function openAddAccountModal() {
  return openModal((close) => {
    const codeEl = el('div', { class: 'pair-code' }, '••••-••••');
    const countdownEl = el('p', { class: 'pair-countdown' }, 'Publishing a code…');

    runPairingFlow({
      codeEl,
      countdownEl,
      onPaired: (uid) => {
        toast('Account added', 'success');
        close(uid);
      },
    });

    const copyBtn = el('button', { class: 'btn btn--ghost btn--sm' }, 'Copy');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(codeEl.textContent);
        toast('Code copied', 'success');
      } catch {
        toast('Could not reach the clipboard', 'danger');
      }
    });

    return el('div', {},
      el('h2', { class: 'modal-title' }, 'Add another account'),
      el('p', { class: 'modal-sub' },
        'Sign in on the client with the Google account you want to add, choose ' +
        '“Add a PC with a code”, and type this in. Both accounts keep working afterwards.'),
      codeEl,
      countdownEl,
      el('div', { class: 'row', style: { justifyContent: 'center', marginTop: '14px' } }, copyBtn),
    );
  }, { dismissable: true }).finally(() => {
    if (state.pairing) {
      state.pairing.stop();
      revokePairingCode(state.db, state.pairing.code);
      state.pairing = null;
    }
  });
}

/* ── paired mode ─────────────────────────────────────────────── */

function enterPairedMode() {
  clearInterval(countdownTimer);
  if (state.pairing) {
    state.pairing.stop();
    revokePairingCode(state.db, state.pairing.code);
    state.pairing = null;
  }

  $('#pairPanel').hidden = true;
  $('#linkCard').hidden = false;
  $('#statsCard').hidden = false;
  $('#logCard').hidden = false;

  $('#machineName').textContent = state.machineName;
  $('#machineIdText').textContent = state.machineId;
  $('#deviceText').textContent = state.auth.currentUser.uid;
  renderOwnerList();

  setStatus('Online · waiting for the client', 'live');
  renderStats();

  if (!state.proxy) {
    state.proxy = startProxyServer({
      db: state.db,
      machineId: state.machineId,
      bridge: hostBridge,
      log,
      onStat: bumpStat,
      getSettings: () => state.settings,
    });
    log('serving proxy requests', 'good');
  }

  if (!state.fetchHost) {
    state.fetchHost = startFetchHost({
      db: state.db,
      machineId: state.machineId,
      bridge: hostBridge,
      log,
      onStat: bumpStat,
      getSettings: () => state.settings,
    });
  }

  if (!state.control) {
    state.control = startControlHost({
      db: state.db,
      machineId: state.machineId,
      bridge: hostBridge,
      log,
      onStat: bumpStat,
      getSettings: () => state.settings,
      onSessionChange: renderSessions,
    });
    log('listening for control sessions', 'good');
  }

  if (!state.scripted) {
    state.scripted = startScriptedBrowserHost({
      db: state.db,
      machineId: state.machineId,
      bridge: hostBridge,
      log,
      onStat: bumpStat,
      getSettings: () => state.settings,
      onSessionChange: renderSessions,
    });
    log('listening for scripted browser sessions', 'good');
  }
}

function renderSessions() {
  const count = (state.control?.sessions.length || 0) + (state.scripted?.sessions.length || 0);
  const banner = $('#liveBanner');
  banner.hidden = count === 0;
  if (count) {
    $('#liveText').textContent = count === 1
      ? 'A client is connected to this PC.'
      : `${count} clients are connected to this PC.`;
    setStatus('Online · session active', 'live');
  } else if (Object.keys(state.owners).length) {
    setStatus('Online · waiting for the client', 'live');
  }
}

function renderOwnerList() {
  const uids = Object.keys(state.owners);
  $('#ownerList').replaceChildren(...uids.map((uid) => {
    const revokeBtn = el('button', { class: 'btn btn--xs', title: 'Revoke this account' }, 'Revoke');
    revokeBtn.addEventListener('click', () => revokeOwner(uid));
    return el('div', { class: 'row', style: { justifyContent: 'space-between' } },
      el('span', { class: 'owner-val mono', style: { fontSize: '0.72rem' } }, uid),
      revokeBtn,
    );
  }));
}

async function revokeOwner(uid) {
  const sure = await confirmModal({
    title: 'Revoke this account?',
    message: 'That account loses access to this PC immediately.',
    confirmLabel: 'Revoke',
    danger: true,
  });
  if (!sure) return;
  try {
    await remove(ref(state.db, paths.owner(state.machineId, uid)));
    toast('Access revoked', 'info');
  } catch (err) {
    toast(`Could not revoke: ${err.message}`, 'danger');
  }
}

/* ── settings ────────────────────────────────────────────────── */

/** One switch with its name and a line of explanation. `onChange(next)` may be async. */
function switchRow({ name, detail, checked, disabled = false, onChange }) {
  const button = el('button', {
    class: 'switch',
    role: 'switch',
    'aria-checked': String(!!checked),
    'aria-label': name,
    disabled,
  });
  button.addEventListener('click', async () => {
    const next = button.getAttribute('aria-checked') !== 'true';
    button.setAttribute('aria-checked', String(next));
    await onChange(next);
  });
  return el('div', { class: 'toggle-row' },
    el('div', { class: 'toggle-copy' },
      el('div', { class: 'toggle-name' }, name),
      el('div', { class: 'toggle-detail' }, detail),
    ),
    button,
  );
}

/** Tabs for a modal. Every panel is built up front and only shown or hidden, so
 *  its controls keep their state when you switch away and back. */
function tabbed(panels) {
  const bar = el('div', { class: 'tabs', role: 'tablist' });
  const tabs = [];
  const hosts = panels.map(({ label, content }, index) => {
    const host = el('div', { class: 'tab-panel', role: 'tabpanel', hidden: index !== 0 }, content);
    const tab = el('button', {
      class: `tab${index === 0 ? ' active' : ''}`,
      type: 'button',
      role: 'tab',
      'aria-selected': String(index === 0),
    }, label);
    tab.addEventListener('click', () => {
      tabs.forEach((t, i) => {
        t.classList.toggle('active', i === index);
        t.setAttribute('aria-selected', String(i === index));
        hosts[i].hidden = i !== index;
      });
    });
    tabs.push(tab);
    bar.append(tab);
    return host;
  });
  return el('div', {}, bar, ...hosts);
}

async function openSettings() {
  const sources = hostBridge.capabilities.captureSilent
    ? await hostBridge.listScreenSources().catch(() => [])
    : [];

  await openModal((close) => {
    /** A rename saves as soon as the field loses focus, like every other setting here. */
    const nameInput = el('input', { class: 'text-input', value: state.machineName, maxlength: 48 });
    nameInput.addEventListener('change', async () => {
      const name = nameInput.value.trim() || 'This PC';
      nameInput.value = name;
      if (name === state.machineName) return;
      state.machineName = name;
      await update(ref(state.db, paths.machineMeta(state.machineId)), { name });
      await hostBridge.saveStore({ machineName: name });
      $('#machineName').textContent = name;
      log(`renamed to "${name}"`);
    });

    const toggle = (key, name, detail, enabled = true) => switchRow({
      name, detail, disabled: !enabled, checked: state.settings[key],
      onChange: (next) => {
        state.settings[key] = next;
        persistSettings();
        renderCapabilities();
        if (key === 'allowControl' && !next) state.control?.endAll('remote control was switched off');
        if (key === 'allowScripts' && !next) state.scripted?.endAll('JavaScript was switched off for Browser mode');
      },
    });

    /** A select bound straight to one setting. `cast` keeps numbers numbers; `after` runs on change. */
    const settingSelect = (key, options, cast = (v) => v, after = null) => {
      const select = el('select', { class: 'select-input' },
        ...options.map(([value, label]) =>
          el('option', { value, selected: state.settings[key] === value }, label)),
      );
      select.addEventListener('change', () => {
        state.settings[key] = cast(select.value);
        after?.(state.settings[key]);
        persistSettings();
      });
      return select;
    };

    const field = (label, control, hint) => el('div', { class: 'field' },
      el('span', { class: 'field-label' }, label),
      hint ? el('span', { class: 'hint' }, hint) : null,
      control,
    );

    const quality = settingSelect('maxHeight', [
      [720, '720p · lightest'],
      [1080, '1080p · balanced'],
      [1440, '1440p · sharp'],
      [2160, 'Native · heaviest'],
    ], Number);

    const frameRate = settingSelect('frameRate', [
      [15, '15 fps · slowest link'],
      [30, '30 fps · light'],
      [60, '60 fps · smooth'],
    ], Number);

    const streamMode = settingSelect('streamMode', [
      ['text', 'Sharp text · reading, editors, browsing'],
      ['balanced', 'Balanced · sharp when the link allows'],
      ['motion', 'Smooth motion · video and games'],
    ]);

    const codec = settingSelect('codec', [
      ['auto', 'Automatic'],
      ['sharp', 'Prefer sharpness (VP9)'],
      ['smooth', 'Prefer smoothness (H.264)'],
    ]);

    // Width alone, with the height derived: every option is 16:10, and letting
    // the two drift apart only produces a letterboxed picture nobody asked for.
    const pageSize = settingSelect('scriptedWidth', [
      [1280, '1280 x 800 · lightest'],
      [1600, '1600 x 1000 · balanced'],
      [1920, '1920 x 1200 · sharpest'],
    ], Number, (width) => { state.settings.scriptedHeight = Math.round(width / 1.6); });

    const pageQuality = settingSelect('scriptedQuality', [
      [80, 'Lighter · softer text'],
      [92, 'Balanced'],
      [97, 'Sharpest · heaviest on the PC'],
    ], Number);

    const pageFrameRate = settingSelect('scriptedFrameRate', [
      [20, '20 fps · lightest'],
      [30, '30 fps · balanced'],
      [45, '45 fps · smoother'],
      [60, '60 fps · heaviest on the PC'],
    ], Number);

    const display = sources.length
      ? el('select', { class: 'select-input' },
          ...sources.map((source) =>
            el('option', { value: source.id, selected: state.settings.screenSourceId === source.id }, source.name)),
        )
      : null;
    display?.addEventListener('change', () => {
      state.settings.screenSourceId = display.value;
      persistSettings();
    });

    const unpair = el('button', { class: 'btn btn--danger btn--full' }, 'Unpair this PC (revoke everyone)');
    unpair.addEventListener('click', async () => {
      const sure = await confirmModal({
        title: 'Unpair this PC?',
        message:
          `Every account with access (${Object.keys(state.owners).length}) loses it immediately, ` +
          'and this machine goes back to showing a pairing code. To remove just one account, use ' +
          'the Revoke button next to it on the main screen instead.',
        confirmLabel: 'Unpair everyone',
        danger: true,
      });
      if (!sure) return;
      close(false);
      await unpairSelf();
    });

    const signOutBtn = el('button', { class: 'btn btn--ghost btn--full' }, 'Sign out of this PC');
    signOutBtn.addEventListener('click', async () => {
      const sure = await confirmModal({
        title: 'Sign out of this PC?',
        message:
          'This PC keeps a Google identity of its own, separate from the accounts paired to it. ' +
          'Signing out means signing back in — with the same or a different Google account — before ' +
          'this connector can do anything. If you sign back in with a different account, this becomes ' +
          'a brand new machine and needs pairing again; the paired accounts stay exactly as they are.',
        confirmLabel: 'Sign out',
        danger: true,
      });
      if (!sure) return;
      close(false);
      state.control?.endAll('signing out of this PC');
      state.scripted?.endAll('signing out of this PC');
      await signOut(state.auth);
      location.reload();
    });

    const scriptsAvailable = hostBridge.capabilities.scripts;

    return el('div', {},
      el('h2', { class: 'modal-title' }, 'Connector settings'),
      el('p', { class: 'modal-sub' }, 'Applies to this machine only. Changes save as you make them.'),

      tabbed([
        {
          label: 'General',
          content: [
            field('Name shown on the client', nameInput),
            el('div', { class: 'section-label' }, 'Permissions'),
            toggle('allowProxy', 'Serve browser traffic',
              'Fetch pages the client asks for.', hostBridge.capabilities.proxy),
            toggle('allowControl', 'Allow remote sessions',
              'Let the paired account view this screen.', hostBridge.capabilities.capture),
            toggle('allowInput', 'Allow remote input',
              'Replay mouse and keyboard. Off means view-only.', hostBridge.capabilities.input),
            hostBridge.isDesktop ? el('div', { class: 'section-label' }, 'Desktop app') : null,
            hostBridge.isDesktop ? switchRow({
              name: 'Start with this computer',
              detail: 'Launch to the tray on sign-in so the PC is always reachable.',
              checked: state.settings.autoLaunch,
              onChange: async (next) => {
                state.settings.autoLaunch = next;
                await hostBridge.setAutoLaunch(next);
                persistSettings();
              },
            }) : null,
          ],
        },
        {
          label: 'Streaming',
          content: [
            el('div', { class: 'section-label' }, 'Screen'),
            field('Streaming quality', quality),
            field('Frame rate', frameRate),
            field('Optimise for', streamMode),
            field('Video codec', codec,
              'VP9 keeps small text crisp but is encoded in software. H.264 uses the GPU and stays smooth on a busy PC.'),
            display ? field('Display to share', display) : null,
            el('div', { class: 'section-label' }, 'Browser mode'),
            toggle('allowScripts', 'Allow JavaScript in Browser mode',
              'Runs pages in a real browser tab on this PC, with full JavaScript and WebSockets. ' +
              'Heavier than the default text proxy. Off by default.', scriptsAvailable),
            scriptsAvailable ? field('Page size', pageSize) : null,
            scriptsAvailable ? field('Page image quality', pageQuality,
              'Frames are compressed here before being encoded again, so detail lost at this step is lost for good.') : null,
            scriptsAvailable ? field('Page frame rate', pageFrameRate) : null,
          ],
        },
        {
          label: 'Access',
          content: [
            Object.keys(state.owners).length ? unpair : el('p', { class: 'hint' }, 'This PC is not paired yet.'),
            signOutBtn,
          ],
        },
      ]),

      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn--primary', onClick: () => close(true) }, 'Done'),
      ),
    );
  }, { width: '600px' });
}

function persistSettings() {
  hostBridge.saveStore({ settings: state.settings });
  update(ref(state.db, paths.presence(state.machineId)), {
    capabilities: currentCapabilities(),
  }).catch(() => {});
}

function currentCapabilities() {
  const caps = hostBridge.capabilities;
  return {
    proxy: !!(caps.proxy && state.settings.allowProxy),
    control: !!(caps.capture && state.settings.allowControl),
    input: !!(caps.input && state.settings.allowInput),
    scripts: !!(caps.scripts && state.settings.allowScripts),
  };
}

async function unpairSelf() {
  try {
    await remove(ref(state.db, paths.owners(state.machineId)));
    state.control?.endAll('the PC was unpaired');
    state.scripted?.endAll('the PC was unpaired');
    log('unpaired', 'warn');
    toast('This PC is no longer paired', 'info');
  } catch (err) {
    toast(`Could not unpair: ${err.message}`, 'danger');
  }
}

/* ── registration & presence ─────────────────────────────────── */

async function registerMachine(attempt = 0) {
  // Each retry below mints a new id. If the rules refuse every id (e.g. they
  // are not deployed, or this account's provider is not allowed), retrying
  // forever would just hammer the database and grow the stack.
  if (attempt >= 3) {
    throw new Error('the database refused to register this machine — check that the rules are deployed and you signed in with Google');
  }
  const uid = state.auth.currentUser.uid;
  const machineRef = ref(state.db, paths.machine(state.machineId));
  const snapshot = await get(machineRef).catch(() => null);

  if (snapshot?.exists() && snapshot.val().deviceUid && snapshot.val().deviceUid !== uid) {
    // The stored machine id belongs to a device account we have lost — start
    // over rather than fighting the rules on every write.
    log('this machine id belongs to another device account, re-registering', 'warn');
    state.machineId = generateMachineId();
    await hostBridge.saveStore({ machineId: state.machineId });
    return registerMachine(attempt + 1);
  }

  if (!snapshot?.exists()) {
    try {
      await set(machineRef, {
        deviceUid: uid,
        meta: {
          name: state.machineName,
          platform: hostBridge.platform,
          appVersion: hostBridge.version || 'web',
          createdAt: Date.now(),
        },
      });
      log('registered this machine');
    } catch (err) {
      // A read denied by the rules looks identical to "does not exist yet"
      // from here — the get() above cannot tell "brand new id" from "this id
      // belongs to a different identity" (e.g. a stale id from before
      // Google-only auth, whose deviceUid can never sign in again). If the
      // create-write also fails, it is the latter: the node really does
      // exist server-side, just not under this identity. Stop fighting the
      // rules for a name that is not ours and mint a fresh one instead.
      log(`could not claim machine id ${state.machineId} (${err.code || err.message}) — it belongs to a different identity, generating a new one`, 'warn');
      state.machineId = generateMachineId();
      await hostBridge.saveStore({ machineId: state.machineId });
      return registerMachine(attempt + 1);
    }
  } else {
    await update(ref(state.db, paths.machineMeta(state.machineId)), {
      name: state.machineName,
      platform: hostBridge.platform,
      appVersion: hostBridge.version || 'web',
    });
    state.owners = snapshot.val().owners || {};
    const storedName = snapshot.val().meta?.name;
    if (storedName) state.machineName = storedName;
  }
}

async function startPresence() {
  const presenceRef = ref(state.db, paths.presence(state.machineId));
  const beat = () => update(presenceRef, {
    online: true,
    lastSeen: serverNow(),
    capabilities: currentCapabilities(),
  }).catch(() => {});

  await onDisconnect(presenceRef).update({ online: false, lastSeen: serverNow() });
  await beat();
  state.heartbeat = setInterval(beat, HEARTBEAT_MS);

  // Best effort on a clean close; the onDisconnect above is the real backstop.
  window.addEventListener('pagehide', () => {
    update(presenceRef, { online: false, lastSeen: serverNow() }).catch(() => {});
  });
}

/* ── sign-in gate ────────────────────────────────────────────── */

/**
 * There is no anonymous fallback any more, and `signInWithPopup` needs a
 * genuine user gesture — so boot stalls here, showing a button, until
 * somebody actually clicks it.
 */
function signInGate() {
  $('#bootSpinner').hidden = true;
  $('#bootLabel').hidden = true;
  $('#signInGate').hidden = false;

  return new Promise((resolve) => {
    $('#pcGoogleBtn').addEventListener('click', async () => {
      const button = $('#pcGoogleBtn');
      const error = $('#signInError');
      error.hidden = true;
      button.disabled = true;
      try {
        const cred = await signInWithGoogle(state.auth);
        $('#signInGate').hidden = true;
        $('#bootSpinner').hidden = false;
        $('#bootLabel').hidden = false;
        resolve(cred.user);
      } catch (err) {
        error.textContent = describeAuthError(err);
        error.hidden = false;
        button.disabled = false;
      }
    });
  });
}

/* ── boot ────────────────────────────────────────────────────── */

async function main() {
  document.body.dataset.shell = hostBridge.isDesktop ? 'desktop' : 'browser';
  $('#shellBadge').textContent = hostBridge.isDesktop
    ? `desktop ${hostBridge.version || ''}`.trim()
    : 'browser tab';

  let firebase;
  try {
    firebase = initFirebase();
  } catch (err) {
    if (err instanceof MissingConfigError) {
      location.replace('../');
      return;
    }
    throw err;
  }

  state.db = firebase.db;
  state.auth = firebase.auth;
  await usePersistentAuth(state.auth);

  $('#bootLabel').textContent = 'Checking sign-in…';
  let restored = await waitForAuth(state.auth);

  // Firebase reads its stored session once, moments after the page loads, and
  // never looks again. On the first start after an installer has replaced a
  // running copy of the app that read lands while the browser storage layer is
  // still coming up, so it returns nothing even though the session is on disk
  // — and the connector then waits at a Google prompt on a machine nobody is
  // sitting at, which is exactly when a PC needs to come back by itself.
  // Re-running the read a few seconds later is what actually recovers it; a
  // reload is the only way to make Firebase do that. Bounded, and only on the
  // desktop host, so a genuinely signed-out PC still ends up at the prompt.
  if (!restored && hostBridge.isDesktop) {
    let attempt = 0;
    try { attempt = Number(sessionStorage.getItem('proxvocx.authRetries') || '0'); } catch { attempt = 99; }
    if (attempt < 3) {
      try { sessionStorage.setItem('proxvocx.authRetries', String(attempt + 1)); } catch { /* no store */ }
      $('#bootLabel').textContent = 'Restoring your session…';
      await new Promise((resolve) => setTimeout(resolve, 4000));
      location.reload();
      return;
    }
  }

  await (restored ? Promise.resolve(restored) : signInGate());

  await hostBridge.probe();

  const store = await hostBridge.loadStore();
  state.machineId = store.machineId || generateMachineId();
  state.machineName = store.machineName || (await hostBridge.defaultName());
  state.settings = { ...DEFAULT_SETTINGS, ...(store.settings || {}) };
  // A frame rate saved before this release was never chosen by anyone — there
  // was no control for it, so every store holds the old 30 default and would
  // otherwise pin the stream to it forever. `streamMode` only exists from the
  // same release, so its absence is what dates the store.
  if (store.settings && !store.settings.streamMode) {
    state.settings.frameRate = DEFAULT_SETTINGS.frameRate;
  }
  // Every store before rev 2 holds the old 30 fps scripted default, because
  // settings are saved whole. Move those onto 60 once; anything else was a
  // real choice and is left alone, and so is a 30 chosen after this.
  if (store.settings && !(store.settings.settingsRev >= 2)) {
    if (state.settings.scriptedFrameRate === 30) state.settings.scriptedFrameRate = DEFAULT_SETTINGS.scriptedFrameRate;
    state.settings.settingsRev = DEFAULT_SETTINGS.settingsRev;
  }
  if (hostBridge.isDesktop) {
    state.settings.autoLaunch = await hostBridge.getAutoLaunch();
  }
  await hostBridge.saveStore({ machineId: state.machineId, machineName: state.machineName });

  $('#bootLabel').textContent = 'Registering this machine…';
  await registerMachine();
  await startPresence();

  renderCapabilities();
  $('#boot').hidden = true;
  log(`connector up as ${state.machineName}`, 'good');

  // Ownership drives the whole UI: nobody paired shows a code, at least one
  // owner starts work. The set can change shape after that too — adding or
  // revoking an account — without ever leaving paired mode.
  //
  // Which mode we are in is tracked explicitly rather than inferred from
  // "did the owner set just become non-empty": registerMachine() has already
  // populated state.owners by the time this subscribes, so on an
  // already-paired PC that transition never happens. That left the connector
  // silently half-started — the paired cards stayed hidden, the status pill
  // stayed on "Connecting…", and startControlHost() (which lives in
  // enterPairedMode) never ran, so client sessions were never answered.
  let uiMode = null;
  onValue(ref(state.db, paths.owners(state.machineId)), (snapshot) => {
    const owners = snapshot.val() || {};
    state.owners = owners;
    // Revoking an account has to cut it off now, not at its next session:
    // a session it already has open would otherwise keep its screen and its
    // input until it chose to disconnect.
    state.control?.endUnowned(owners);
    state.scripted?.endUnowned(owners);
    state.fetchHost?.endUnowned(owners);

    if (Object.keys(owners).length === 0) {
      if (uiMode !== 'pairing') { uiMode = 'pairing'; enterPairingMode(); }
      return;
    }
    if (uiMode !== 'paired') { uiMode = 'paired'; enterPairedMode(); }
    else renderOwnerList();
  }, (err) => log(`ownership watch failed: ${err.message}`, 'error'));

  /* controls */
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#newCodeBtn').addEventListener('click', () => issueCode());
  $('#addAccountBtn').addEventListener('click', () => openAddAccountModal());
  $('#copyCodeBtn').addEventListener('click', async () => {
    if (!state.pairing) return;
    try {
      await navigator.clipboard.writeText(formatPairingCode(state.pairing.code));
      toast('Code copied', 'success');
    } catch {
      toast('Could not reach the clipboard', 'danger');
    }
  });
  $('#endSessionBtn').addEventListener('click', () => {
    state.control?.endAll('ended on the PC');
    state.scripted?.endAll('ended on the PC');
  });
  $('#clearLogBtn').addEventListener('click', () => logHost.replaceChildren());
  $('#resetStatsBtn').addEventListener('click', () => {
    state.stats = { requests: 0, bytes: 0, sessions: 0, errors: 0 };
    renderStats();
  });
}

main().catch((err) => {
  $('#boot').hidden = true;
  $('#pairPanel').hidden = true;
  document.querySelector('.pc-body').prepend(
    el('div', { class: 'notice notice--danger pc-wide' },
      `The connector could not start: ${err.message}`),
  );
  console.error(err);
});
