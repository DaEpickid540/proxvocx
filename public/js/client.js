/**
 * Client app shell: the account, paired PCs, the selected PC, and which mode
 * (Browser or PC Control) is showing. Nothing loads until a PC is picked, and
 * the picker reopens if that PC goes offline.
 */
import {
  initFirebase,
  MissingConfigError,
  usePersistentAuth,
  waitForAuth,
  signOut,
  serverNow,
  ref,
  get,
  onValue,
} from './firebase.js';
import { paths, isPresenceFresh, formatPairingCode } from './paths.js';
import { claimPairingCode, unpairMachine, PairingError } from './pairing.js';
import { createMiniBrowser, normaliseUrl } from './client-browser.js';
import { createBrowserTransport } from './fetch-tunnel.js';
import { createControlViewer, SMOOTHING } from './client-control.js';
import {
  REMAP_TARGETS, REMAP_PRESETS, loadRemap, saveRemap, describeCode, targetLabel,
} from './key-remap.js';
import { createScriptedBrowserViewer } from './client-scripted-browser.js';
import { createNativeBrowserViewer, resolveBrowseOrigin } from './client-native-browser.js';
import { BROWSE_ORIGIN } from './firebase-config.js';
import { $, el, openModal, toast, confirmModal, formatBytes, formatRelative, setBusy } from './ui.js';

const SELECTED_KEY = 'proxvocx.selectedMachine';
const LAST_MODE_KEY = 'proxvocx.mode';
const ENGINE_KEY = 'proxvocx.engine';

/**
 * Browser mode engines: `native` runs the page here through Scramjet, `safe`
 * renders a script-free rewrite, `pctab` streams a real tab on the PC.
 */
const ENGINES = {
  native: 'Native (full sites)',
  safe: 'Safe (no scripts)',
  pctab: 'PC tab (streamed)',
};

const QUICK_LINKS = [
  ['Wikipedia', 'https://en.wikipedia.org'],
  ['Hacker News', 'https://news.ycombinator.com'],
  ['DuckDuckGo', 'https://duckduckgo.com/html/?q=proxvocx'],
  ['example.com', 'https://example.com'],
];

const state = {
  db: null,
  auth: null,
  uid: null,
  machines: new Map(),   // machineId -> { name, pairedAt, presence, meta }
  selected: null,
  mode: 'browser',
  browser: null,
  browserTransport: null,
  scriptedBrowser: null,
  control: null,
  presenceWatchers: new Map(),
  pickerOpen: false,
  nativeBrowser: null,
  browseOrigin: null,
  enginePref: 'native',       // what the engine picker is set to
  activeEngine: null,         // which engine is actually live: native | safe | pctab
  nativeUnavailable: new Map(), // machineId -> reason the native engine could not run there
};

/** isPresenceFresh() against Firebase's clock, not this device's own. */
const fresh = (presence) => isPresenceFresh(presence, serverNow());

/** Whichever Browser-mode engine is currently backing the shared UI. */
function activeBrowser() {
  if (state.activeEngine === 'native') return state.nativeBrowser;
  if (state.activeEngine === 'pctab') return state.scriptedBrowser;
  return state.browser;
}

/**
 * The engine that can run: native needs a browse site and a recent enough
 * connector, pctab needs the PC to allow scripts. Otherwise `safe`.
 */
function pickEngine() {
  const entry = state.selected ? state.machines.get(state.selected) : null;
  const scriptsOn = !!(fresh(entry?.presence) && entry.presence.capabilities?.scripts);
  const pref = state.enginePref;
  if (pref === 'native' && state.browseOrigin && !state.nativeUnavailable.has(state.selected)) return 'native';
  if (pref === 'pctab' && scriptsOn) return 'pctab';
  return 'safe';
}

function renderEnginePicker() {
  const picker = $('#browserEngine');
  if (!picker) return;
  const entry = state.selected ? state.machines.get(state.selected) : null;
  const scriptsOn = !!(fresh(entry?.presence) && entry.presence.capabilities?.scripts);
  for (const option of picker.options) {
    if (option.value === 'native') option.disabled = !state.browseOrigin;
    if (option.value === 'pctab') option.disabled = !scriptsOn;
  }
  picker.value = state.activeEngine || state.enginePref;
}

/** Starts the engine for the current PC, re-read each time since its settings can change. */
function syncBrowserEngine() {
  const entry = state.selected ? state.machines.get(state.selected) : null;
  const engine = pickEngine();

  // Open the fast lane as soon as native or safe is showing. pctab has its own connection.
  if (state.mode === 'browser' && engine !== 'pctab' && fresh(entry?.presence)) {
    state.browserTransport?.warm(state.selected);
  } else if (engine === 'pctab') {
    state.browserTransport?.close();
  }

  if (engine !== state.activeEngine) {
    // Only one engine runs at a time; the old one releases its session and sockets.
    state.browser?.reset();
    state.scriptedBrowser?.reset();
    state.nativeBrowser?.reset();

    state.activeEngine = engine;
    $('#browserFrame').hidden = engine !== 'safe';
    $('#browserVideo').hidden = engine !== 'pctab';
    // Only the native engine has tabs.
    const strip = $('#tabStrip');
    if (strip) strip.hidden = engine !== 'native';
  }
  renderEnginePicker();
}

/** The engine picker changed: remember it, switch, and re-open the page there. */
function chooseEngine(engine) {
  const entry = state.selected ? state.machines.get(state.selected) : null;
  if (engine === 'pctab' && !(fresh(entry?.presence) && entry.presence.capabilities?.scripts)) {
    renderEnginePicker();
    noScriptsModal(entry?.name);
    return;
  }
  const current = $('#urlInput').value;
  state.enginePref = engine;
  try { localStorage.setItem(ENGINE_KEY, engine); } catch { /* private mode */ }
  if (engine === 'native') state.nativeUnavailable.delete(state.selected);
  const before = state.activeEngine;
  syncBrowserEngine();
  if (current && state.activeEngine !== before) activeBrowser().go(current);
}

/** Native engine can't run on this PC: explain once and fall back to safe. */
function nativeUnavailable(reason, url) {
  const why = {
    unreachable: 'A direct connection to the PC could not be opened (some networks need a TURN relay). Using the safe engine instead.',
    outdated: 'The connector on this PC is too old for the native engine. Update the desktop app on the PC — using the safe engine until then.',
    shell: 'The browse site for the native engine is not reachable. Using the safe engine instead.',
  }[reason] || 'The native engine is not available right now. Using the safe engine instead.';
  if (!state.nativeUnavailable.has(state.selected)) toast(why, 'danger', 9000);
  state.nativeUnavailable.set(state.selected, reason);
  syncBrowserEngine();
  if (url) activeBrowser().go(url);
}

function noScriptsModal(machineName) {
  return openModal((close) =>
    el('div', {},
      el('h2', { class: 'modal-title' }, 'JavaScript isn’t enabled'),
      el('p', { class: 'modal-sub' },
        `${machineName || 'This PC'} does not allow the PC-tab engine, which runs a real browser ` +
        'tab on the PC and streams it here.'),
      el('p', { class: 'hint', style: { marginBottom: '16px' } },
        'Turn on “Allow JavaScript in Browser mode” in the connector’s settings on the PC to use it. ' +
        'The native engine needs no setting on the PC and runs full sites too.'),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn--primary', onClick: () => close() }, 'Got it')),
    ),
  );
}

function watchMachines() {
  onValue(ref(state.db, paths.userMachines(state.uid)), (snapshot) => {
    const seen = new Set();
    snapshot.forEach((child) => {
      const id = child.key;
      seen.add(id);
      const existing = state.machines.get(id) || {};
      state.machines.set(id, { ...existing, ...child.val(), id });
      watchPresence(id);
    });

    for (const id of Array.from(state.machines.keys())) {
      if (seen.has(id)) continue;
      state.machines.delete(id);
      state.presenceWatchers.get(id)?.();
      state.presenceWatchers.delete(id);
      if (state.selected === id) selectMachine(null);
    }
    renderMachinePill();
  }, (err) => {
    toast(`Could not read your PCs: ${err.message}`, 'danger');
  });
}

function watchPresence(machineId) {
  if (state.presenceWatchers.has(machineId)) return;
  const stop = onValue(ref(state.db, paths.presence(machineId)), (snapshot) => {
    const entry = state.machines.get(machineId);
    if (!entry) return;
    const wasOnline = fresh(entry.presence);
    entry.presence = snapshot.val() || null;
    const isOnline = fresh(entry.presence);
    renderMachinePill();

    // The selected PC going away is exactly when the picker should reappear.
    if (state.selected === machineId && wasOnline && !isOnline) {
      toast(`${entry.name} went offline`, 'danger');
      openPicker({ reason: 'offline' });
    }
    if (state.selected === machineId) syncBrowserEngine();
  }, () => {
    /* denied means unpaired on the PC side; the list watch handles it. The SDK
       has cancelled this listener, so forget it — otherwise a later re-pair
       of the same PC would never get a live presence watch again. */
    if (state.presenceWatchers.get(machineId) === stop) state.presenceWatchers.delete(machineId);
  });
  state.presenceWatchers.set(machineId, stop);
}

function machineList() {
  return Array.from(state.machines.values()).sort((a, b) => {
    const online = Number(fresh(b.presence)) - Number(fresh(a.presence));
    if (online) return online;
    return (b.pairedAt || 0) - (a.pairedAt || 0);
  });
}

function selectMachine(machineId) {
  state.selected = machineId;
  try {
    if (machineId) localStorage.setItem(SELECTED_KEY, machineId);
    else localStorage.removeItem(SELECTED_KEY);
  } catch { /* private mode */ }

  state.browser?.reset();
  state.scriptedBrowser?.reset();
  state.nativeBrowser?.reset();
  state.control?.reset();
  renderMachinePill();
  syncBrowserEngine();
}

function renderMachinePill() {
  const entry = state.selected ? state.machines.get(state.selected) : null;
  const online = entry ? fresh(entry.presence) : false;
  $('#machineLabel').textContent = entry ? entry.name : 'No PC selected';
  const dot = $('#machineDot');
  dot.classList.toggle('online', online);
  dot.classList.toggle('offline', !!entry && !online);
}

async function openPicker({ reason = 'manual' } = {}) {
  if (state.pickerOpen) return;
  state.pickerOpen = true;

  const dismissable = reason === 'manual' && !!state.selected;

  const chosen = await openModal((close) => {
    const listHost = el('div', { class: 'machine-list' });
    const codeProblem = el('p', { class: 'notice notice--danger', hidden: true });

    const renderList = () => {
      const machines = machineList();
      if (!machines.length) {
        listHost.replaceChildren(el('p', { class: 'empty-state' },
          'No PCs are paired to this account yet. Add one with a code below.'));
        return;
      }
      listHost.replaceChildren(...machines.map((machine) => {
        const online = fresh(machine.presence);
        const caps = machine.presence?.capabilities || {};
        const detail = online
          ? [caps.proxy && 'browsing', caps.control && 'control', caps.input && 'input']
              .filter(Boolean).join(' · ') || 'connected, no capabilities'
          : `offline · last seen ${formatRelative(machine.presence?.lastSeen)}`;

        const row = el('button', {
          class: `machine-row ${online ? '' : 'offline'} ${state.selected === machine.id ? 'selected' : ''}`,
        },
          el('span', { class: 'machine-glyph' },
            iconSvg('M2 3h20v14H2zM8 21h8M12 17v4')),
          el('div', { class: 'machine-info' },
            el('div', { class: 'machine-title' }, machine.name || 'PC'),
            el('div', { class: 'machine-meta' }, detail),
          ),
          el('span', { class: `badge ${online ? 'badge--online' : 'badge--offline'} badge--dot` },
            online ? 'Online' : 'Offline'),
        );

        row.addEventListener('click', () => {
          if (!online) {
            toast('That PC is offline. Start the connector on it first.', 'danger');
            return;
          }
          close(machine.id);
        });

        const forget = el('button', { class: 'btn btn--xs', title: 'Forget this PC' }, 'Forget');
        forget.addEventListener('click', async (event) => {
          event.stopPropagation();
          const sure = await confirmModal({
            title: `Forget ${machine.name}?`,
            message: 'You will need a new pairing code from that PC to use it again.',
            confirmLabel: 'Forget',
            danger: true,
          });
          if (!sure) return;
          await unpairMachine(state.db, state.uid, machine.id);
          toast('PC forgotten', 'info');
        });
        row.append(forget);
        return row;
      }));
    };

    renderList();

    /* code entry */
    const codeInput = el('input', {
      class: 'text-input text-input--mono',
      placeholder: 'ABCD-1234',
      maxlength: 9,
      autocapitalize: 'characters',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const addBtn = el('button', { class: 'btn btn--primary' }, 'Pair');

    const submitCode = async () => {
      codeProblem.hidden = true;
      setBusy(addBtn, true, 'Pairing…');
      try {
        const result = await claimPairingCode(state.db, codeInput.value, state.uid);
        toast(`${result.machineName} paired`, 'success');
        codeInput.value = '';
        // Give the machine list a moment to catch up, then jump straight in.
        close(result.machineId);
      } catch (err) {
        codeProblem.textContent = err instanceof PairingError
          ? err.message
          : `Could not pair: ${err.message}`;
        codeProblem.hidden = false;
        setBusy(addBtn, false);
      }
    };

    addBtn.addEventListener('click', submitCode);
    codeInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitCode();
    });
    codeInput.addEventListener('input', () => {
      const raw = codeInput.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 8);
      codeInput.value = raw.length > 4 ? formatPairingCode(raw) : raw;
    });

    const heading = {
      offline: ['That PC went offline', 'Pick another PC, or bring that one back online and try again.'],
      none: ['Choose a PC', 'Pick the machine you want to browse through or take control of.'],
      manual: ['Switch PC', 'Everything you do runs through the PC you pick here.'],
    }[reason] || ['Choose a PC', 'Pick a machine to connect to.'];

    return el('div', {},
      el('h2', { class: 'modal-title' }, heading[0]),
      el('p', { class: 'modal-sub' }, heading[1]),

      el('div', { class: 'section-label' }, 'Your PCs'),
      listHost,

      el('div', { class: 'section-label', style: { marginTop: '20px' } }, 'Add a PC with a code'),
      el('p', { class: 'hint', style: { marginBottom: '10px' } },
        'Open the PC Site on the machine you want to add and type its code here. ' +
        'You only do this once — it stays on your account.'),
      el('div', { class: 'code-entry' }, codeInput, addBtn),
      codeProblem,

      dismissable
        ? el('div', { class: 'modal-footer' },
            el('button', { class: 'btn btn--ghost', onClick: () => close(undefined) }, 'Cancel'))
        : null,
    );
  }, { dismissable, width: '560px' });

  state.pickerOpen = false;

  if (chosen) {
    selectMachine(chosen);
    const entry = state.machines.get(chosen);
    toast(`Connected to ${entry?.name || 'your PC'}`, 'success');
  } else if (!state.selected) {
    // Nothing selected and nothing chosen — the app has no PC to talk to.
    setMode(state.mode);
  }
}

function iconSvg(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = `<path d="${path}"/>`;
  return svg;
}

function setMode(mode) {
  state.mode = mode;
  try { localStorage.setItem(LAST_MODE_KEY, mode); } catch { /* private mode */ }

  $('#paneBrowser').classList.toggle('active', mode === 'browser');
  $('#paneControl').classList.toggle('active', mode === 'control');
  $('#modeBrowser').classList.toggle('active', mode === 'browser');
  $('#modeControl').classList.toggle('active', mode === 'control');
  $('#modeBrowser').setAttribute('aria-selected', String(mode === 'browser'));
  $('#modeControl').setAttribute('aria-selected', String(mode === 'control'));

  // Leaving control mode should not leave a screen share running.
  if (mode !== 'control') state.control?.disconnect('Switched to Browser mode.');
  if (mode === 'browser') syncBrowserEngine();
}

/** Last state from the control viewer, so the Stream modal opens with current values. */
let lastControlState = {};

/** Frame-rate slider stops. The host reports back what it actually achieved. */
const FPS_STOPS = [15, 30, 60, 90, 120, 144];

/** Heights the viewer can request. The PC never upscales. */
const RESOLUTIONS = [
  [0, 'Full — whatever the PC captures'],
  [1080, '1080p'],
  [900, '900p'],
  [720, '720p — easier on a Chromebook or a weak link'],
  [540, '540p'],
];

/** What each `limit` reason means, and what to try, for the status bar. */
const LIMITS = {
  bandwidth: ['limited by network', 'The link cannot carry this picture. Try a lower resolution or 30 fps, or a wired connection on the PC.'],
  cpu: ['limited by PC CPU', 'The PC cannot encode fast enough. Try a lower resolution or frame rate, or set the PC\'s codec to "Prefer smoothness (H.264)".'],
  decode: ['limited by this device', 'This device is dropping frames it received — it cannot decode or draw them in time. Try 720p or a lower frame rate.'],
  other: ['limited', 'The PC is sending less than it was asked for.'],
};

/**
 * Stream settings: monitor, frame rate, and picture tuning. Changes apply
 * immediately. Monitor and frame rate need a silent re-capture, which only
 * the desktop app can do; picture tuning works on any connector.
 */
function openStreamModal() {
  const {
    sources = [], activeSourceId, frameRate, streamMode, connected, resolution, smoothing,
  } = lastControlState;
  if (!connected) return null;
  const canRecapture = sources.length > 0;

  return openModal((close) => {
    const monitor = el('select', { class: 'select-input' });
    if (canRecapture) {
      monitor.replaceChildren(...sources.map((source) => el('option', { value: source.id }, source.name)));
      // Select the monitor being captured, if this host still lists it.
      if (activeSourceId && sources.some((source) => source.id === activeSourceId)) {
        monitor.value = activeSourceId;
      }
      monitor.addEventListener('change', (event) => state.control.switchDisplay(event.target.value));
    } else {
      monitor.replaceChildren(el('option', {}, 'Whatever the PC is sharing'));
      monitor.disabled = true;
    }

    const startFps = Number(frameRate) || 60;
    const startIndex = FPS_STOPS.reduce(
      (best, stop, i) => (Math.abs(stop - startFps) < Math.abs(FPS_STOPS[best] - startFps) ? i : best),
      0,
    );
    const fpsValue = el('span', { class: 'field-value' }, `${FPS_STOPS[startIndex]} fps`);
    const fps = el('input', {
      class: 'range-input',
      type: 'range',
      min: '0',
      max: String(FPS_STOPS.length - 1),
      step: '1',
      value: String(startIndex),
    });
      // Send on release only: each change re-captures the screen on the PC.
    fps.addEventListener('input', () => {
      fpsValue.textContent = `${FPS_STOPS[Number(fps.value)]} fps`;
    });
    fps.addEventListener('change', () => state.control.setFrameRate(FPS_STOPS[Number(fps.value)]));
    fps.disabled = !canRecapture;

    const mode = el('select', { class: 'select-input' },
      el('option', { value: 'text' }, 'Sharp text — best for reading, editors, browsing'),
      el('option', { value: 'balanced' }, 'Balanced — sharp when it can be, smooth when it can’t'),
      el('option', { value: 'motion' }, 'Smooth motion — best for video and games'),
    );
    if (streamMode) mode.value = streamMode;
    mode.addEventListener('change', (event) => state.control.setStreamMode(event.target.value));

    const res = el('select', { class: 'select-input' },
      ...RESOLUTIONS.map(([value, label]) => el('option', { value: String(value) }, label)));
    res.value = String(resolution || 0);
    res.addEventListener('change', (event) => state.control.setResolution(Number(event.target.value)));

    const smooth = el('select', { class: 'select-input' },
      ...Object.entries(SMOOTHING).map(([value, { label }]) => el('option', { value }, label)));
    if (smoothing) smooth.value = smoothing;
    smooth.addEventListener('change', (event) => state.control.setSmoothing(event.target.value));

    return el('div', {},
      el('h2', { class: 'modal-title' }, 'Stream'),
      el('p', { class: 'modal-sub' }, 'Applies to this session, straight away.'),

      el('div', { class: 'field' },
        el('span', { class: 'field-label' }, 'Monitor'),
        monitor,
      ),
      el('div', { class: 'field' },
        el('div', { class: 'field-head' },
          el('span', { class: 'field-label' }, 'Frame rate'),
          fpsValue,
        ),
        fps,
      ),
      canRecapture ? null : el('p', { class: 'field-note' },
        'Monitor and frame rate need the desktop app. This PC is sharing from a browser tab, '
        + 'which cannot change what it captures without raising the screen picker again.'),
      el('div', { class: 'field' },
        el('span', { class: 'field-label' }, 'Tuned for'),
        mode,
      ),
      el('div', { class: 'field' },
        el('span', { class: 'field-label' }, 'Resolution'),
        res,
      ),
      el('div', { class: 'field' },
        el('span', { class: 'field-label' }, 'Smoothing'),
        smooth,
      ),
      el('p', { class: 'field-note' },
        'Smoothing is added delay: leave it Off for the quickest response. Turn it up only '
        + 'if the picture is sharp but moves unevenly, which is network jitter. '
        + 'The status bar says when the PC, the network or this device is the bottleneck.'),

      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn--primary', onClick: () => close(true) }, 'Done'),
      ),
    );
  }, { width: '420px' });
}

/** Key remap editor. Rules are stored in this browser (key-remap.js) and apply immediately. */
function openRemapModal() {
  let map = loadRemap();
  let stopListening = null;

  return openModal((close) => {
    const list = el('div', { class: 'remap-list' });
    const commit = () => {
      saveRemap(map);
      state.control?.reloadKeyRemap();
      renderList();
    };

    function renderList() {
      const rules = Object.entries(map);
      if (!rules.length) {
        list.replaceChildren(el('p', { class: 'hint' }, 'No keys are remapped.'));
        return;
      }
      list.replaceChildren(...rules.map(([from, to]) =>
        el('div', { class: 'remap-row' },
          el('span', { class: 'remap-key' }, describeCode(from)),
          el('span', { class: 'remap-arrow' }, '→'),
          el('span', { class: 'remap-key' }, targetLabel(to)),
          el('button', {
            class: 'btn btn--ghost btn--sm',
            onClick: () => {
              delete map[from];
              commit();
            },
          }, 'Remove'),
        )));
    }

    let fromCode = null;
    const fromBtn = el('button', { class: 'btn btn--ghost btn--sm remap-capture' }, 'Press to pick a key');
    fromBtn.addEventListener('click', () => {
      if (stopListening) return;
      fromBtn.textContent = 'Press the key to remap…';
      fromBtn.classList.add('active');
      const onKey = (event) => {
        // Captured on the window so neither the modal nor the page sees the key.
        event.preventDefault();
        event.stopImmediatePropagation();
        stopListening();
        if (event.key === 'Escape' || !event.code) {
          fromBtn.textContent = fromCode ? describeCode(fromCode) : 'Press to pick a key';
          return;
        }
        fromCode = event.code;
        fromBtn.textContent = describeCode(fromCode);
      };
      window.addEventListener('keydown', onKey, true);
      stopListening = () => {
        window.removeEventListener('keydown', onKey, true);
        fromBtn.classList.remove('active');
        stopListening = null;
      };
    });

    const toSelect = el('select', { class: 'select-input' },
      ...REMAP_TARGETS.map(([group, keys]) => el('optgroup', { label: group },
        ...keys.map(([code, , label]) => el('option', { value: code }, label)))));

    const addBtn = el('button', {
      class: 'btn btn--primary btn--sm',
      onClick: () => {
        if (!fromCode) {
          toast('Pick the key to remap first', 'danger');
          return;
        }
        map[fromCode] = toSelect.value;
        fromCode = null;
        fromBtn.textContent = 'Press to pick a key';
        commit();
      },
    }, 'Add');

    renderList();

    return el('div', {},
      el('h2', { class: 'modal-title' }, 'Remap keys'),
      el('p', { class: 'modal-sub' },
        'Turn a key on this keyboard into a different key on the PC. Saved on this device only.'),

      el('div', { class: 'section-label' }, 'Quick add'),
      el('div', { class: 'remap-presets' },
        ...REMAP_PRESETS.map((preset) => el('button', {
          class: 'btn btn--ghost btn--sm',
          onClick: () => {
            map[preset.from] = preset.to;
            commit();
          },
        }, preset.label))),

      el('div', { class: 'section-label', style: { marginTop: '16px' } }, 'Rules'),
      list,

      el('div', { class: 'section-label', style: { marginTop: '16px' } }, 'New rule'),
      el('div', { class: 'remap-new' }, fromBtn, el('span', { class: 'remap-arrow' }, '→'), toSelect, addBtn),

      el('p', { class: 'field-note' },
        'On a Chromebook, ChromeOS grabs the Search key for its launcher before a web page sees it. '
        + 'Use Fullscreen while controlling the PC: the page can then ask the browser to hand it '
        + 'those system keys. In a normal window the launcher may still open. '
        + 'Esc always releases the keyboard, so it cannot be remapped.'),

      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn--primary', onClick: () => close(true) }, 'Done'),
      ),
    );
  }, { width: '480px' }).finally(() => {
    // The modal can close while a key capture is still armed.
    stopListening?.();
  });
}

/**
 * Keys a Chromebook lacks (the F-row) or that ChromeOS/the browser keep
 * (Search, Alt+Tab). Sent as a single tap so nothing is held on this side.
 */
const KEY_PAD = [
  ['Function row', [
    ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`, `F${i + 1}`]),
  ]],
  ['Windows', [
    ['Win', 'MetaLeft', 'Meta'],
    ['Win+D', 'KeyD', 'd', { meta: true }],
    ['Win+E', 'KeyE', 'e', { meta: true }],
    ['Win+L', 'KeyL', 'l', { meta: true }],
    ['Alt+Tab', 'Tab', 'Tab', { alt: true }],
    ['Alt+F4', 'F4', 'F4', { alt: true }],
  ]],
  ['Editing', [
    ['Esc', 'Escape', 'Escape'],
    ['Tab', 'Tab', 'Tab'],
    ['Del', 'Delete', 'Delete'],
    ['Ins', 'Insert', 'Insert'],
    ['Home', 'Home', 'Home'],
    ['End', 'End', 'End'],
    ['PgUp', 'PageUp', 'PageUp'],
    ['PgDn', 'PageDown', 'PageDown'],
    ['PrtScn', 'PrintScreen', 'PrintScreen'],
  ]],
];

function buildKeyPad() {
  const pad = $('#controlKeys');
  const nodes = [];
  for (const [label, keys] of KEY_PAD) {
    nodes.push(el('div', { class: 'key-pad-label' }, label));
    nodes.push(el('div', { class: 'key-pad-group' }, ...keys.map(([caption, code, keyName, mods]) => {
      const cap = el('button', { class: 'key-cap', title: caption }, caption);
      // mousedown, not click, so the video keeps keyboard focus.
      cap.addEventListener('mousedown', (event) => {
        event.preventDefault();
        state.control?.sendKeyTap(code, keyName, mods || {});
      });
      return cap;
    })));
  }
  pad.replaceChildren(...nodes);
}

function toggleKeyPad(force) {
  const pad = $('#controlKeys');
  const open = force ?? pad.hidden;
  pad.hidden = !open;
  $('#controlKeysBtn').setAttribute('aria-expanded', String(open));
  $('#controlKeysBtn').classList.toggle('active', open);
  $('#controlStage').classList.toggle('keys-open', open);
}

function openAccount() {
  const user = state.auth.currentUser;
  return openModal((close) =>
    el('div', {},
      el('h2', { class: 'modal-title' }, 'Account'),
      el('p', { class: 'modal-sub' }, user.email || 'Signed in'),
      el('div', { class: 'notice' },
        `${state.machines.size} PC${state.machines.size === 1 ? '' : 's'} paired to this account. ` +
        'They follow you onto any device you sign in on.'),
      el('div', { class: 'modal-footer' },
        el('button', { class: 'btn btn--ghost', onClick: () => close(false) }, 'Close'),
        el('button', {
          class: 'btn btn--danger',
          onClick: async () => {
            close(false);
            await state.control?.disconnect('Signed out.');
            await state.scriptedBrowser?.reset();
            await signOut(state.auth);
            location.replace('../');
          },
        }, 'Sign out'),
      ),
    ),
  );
}

async function main() {
  let firebase;
  try {
    firebase = initFirebase();
  } catch (err) {
    if (err instanceof MissingConfigError) { location.replace('../'); return; }
    throw err;
  }

  state.db = firebase.db;
  state.auth = firebase.auth;
  await usePersistentAuth(state.auth);

  // Require a fresh Google sign-in: the portal adds `?fresh=1` right after the
  // prompt, and anything else (reload, bookmark) signs out and goes back.
  const url = new URL(location.href);
  const arrivedFresh = url.searchParams.get('fresh') === '1';
  if (arrivedFresh) {
    url.searchParams.delete('fresh');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }

  let user = await waitForAuth(state.auth);
  if (user && !arrivedFresh) {
    await signOut(state.auth);
    user = null;
  }
  if (!user) {
    location.replace('../');
    return;
  }
  state.uid = user.uid;
  $('#accountBtn').textContent = (user.email || user.displayName || '?').slice(0, 1);

  /* mini browser */
  state.browserTransport = createBrowserTransport({ db: state.db, uid: state.uid });
  state.browser = createMiniBrowser({
    db: state.db,
    getMachineId: () => state.selected,
    request: (machineId, spec, options) => state.browserTransport.request(machineId, spec, options),
    isFast: (machineId) => state.browserTransport.isFast(machineId),
    elements: {
      frame: $('#browserFrame'),
      stage: $('#browserStage'),
      overlay: $('#stageOverlay'),
      overlayTitle: $('#stageTitle'),
      overlayMessage: $('#stageMsg'),
      urlInput: $('#urlInput'),
      urlLock: $('#urlLock'),
      loadBar: $('#loadBar'),
      backBtn: $('#navBack'),
      forwardBtn: $('#navForward'),
    },
    onStatus: ({ text, bytes, ms, truncated }) => {
      $('#statusText').textContent = truncated ? `${text} · truncated` : text;
      $('#statusBytes').textContent = bytes != null ? formatBytes(bytes) : '';
      $('#statusTime').textContent = ms != null ? `${ms} ms` : '';
    },
  });

  /* native engine — Scramjet on the separate browse origin, fed by the fast lane */
  state.browseOrigin = resolveBrowseOrigin(BROWSE_ORIGIN);
  try {
    const saved = localStorage.getItem(ENGINE_KEY);
    if (ENGINES[saved]) state.enginePref = saved;
  } catch { /* private mode */ }
  state.nativeBrowser = createNativeBrowserViewer({
    getMachineId: () => state.selected,
    transport: state.browserTransport,
    browseOrigin: state.browseOrigin,
    elements: {
      stage: $('#browserStage'),
      overlay: $('#stageOverlay'),
      overlayTitle: $('#stageTitle'),
      overlayMessage: $('#stageMsg'),
      urlInput: $('#urlInput'),
      urlLock: $('#urlLock'),
      loadBar: $('#loadBar'),
      backBtn: $('#navBack'),
      forwardBtn: $('#navForward'),
      tabList: $('#tabList'),
    },
    onStatus: ({ text }) => {
      $('#statusText').textContent = text;
      $('#statusBytes').textContent = '';
      $('#statusTime').textContent = '';
    },
    onUnavailable: nativeUnavailable,
    onNotice: (message) => toast(message, 'info', 6000),
  });
  // Optional chaining here and below: a cached older index.html may lack these elements.
  $('#tabNew')?.addEventListener('click', () => state.nativeBrowser.newTab());
  $('#browserEngine')?.replaceChildren(...Object.entries(ENGINES).map(([value, label]) =>
    el('option', { value }, label)));
  $('#browserEngine')?.addEventListener('change', (event) => chooseEngine(event.target.value));

  /* scripted browser viewer — the other Browser-mode engine, sharing the
     same URL bar / back / forward / stage / overlay elements */
  state.scriptedBrowser = createScriptedBrowserViewer({
    db: state.db,
    uid: state.uid,
    getMachineId: () => state.selected,
    elements: {
      video: $('#browserVideo'),
      stage: $('#browserStage'),
      overlay: $('#stageOverlay'),
      overlayTitle: $('#stageTitle'),
      overlayMessage: $('#stageMsg'),
      urlInput: $('#urlInput'),
      urlLock: $('#urlLock'),
      loadBar: $('#loadBar'),
      backBtn: $('#navBack'),
      forwardBtn: $('#navForward'),
    },
    onStatus: ({ text }) => {
      $('#statusText').textContent = text;
      $('#statusBytes').textContent = '';
      $('#statusTime').textContent = '';
    },
  });

  /* control viewer */
  state.control = createControlViewer({
    db: state.db,
    uid: state.uid,
    getMachineId: () => state.selected,
    elements: {
      stage: $('#controlStage'),
      video: $('#controlVideo'),
      overlay: $('#controlOverlay'),
      overlayTitle: $('#controlTitle'),
      overlayMessage: $('#controlMsg'),
      connectBtn: $('#connectControlBtn'),
      hint: $('#captureHint'),
    },
    onNotice: (message) => toast(`The PC could not apply that: ${message}`, 'danger', 7000),
    onState: ({
      connected, status, rtt, fps, canInput,
      sources, activeSourceId, frameRate, streamMode, mouseLocked,
      resolution, smoothing, limit,
    }) => {
      $('#controlDisconnect').disabled = !connected;
      $('#controlCtrlAltDel').disabled = !connected || !canInput;
      $('#controlPasteBtn').disabled = !connected || !canInput;
      $('#controlKeysBtn').disabled = !connected || !canInput;
      if (!connected || !canInput) toggleKeyPad(false);

      // Null-guarded: onState runs inside connect(), and a throw here would
      // abort the connect sequence before input is bound.
      const lockBtn = $('#controlLockBtn');
      if (lockBtn) {
        lockBtn.disabled = !connected || !canInput;
        lockBtn.setAttribute('aria-pressed', String(!!mouseLocked));
        lockBtn.textContent = mouseLocked ? 'Mouse locked' : 'Lock mouse';
        lockBtn.classList.toggle('btn--active', !!mouseLocked);
      }
      // Capture settings, not input, so available in view-only sessions too.
      lastControlState = {
        connected, sources, activeSourceId, frameRate, streamMode, resolution, smoothing,
      };
      const streamBtn = $('#controlStreamBtn');
      if (streamBtn) streamBtn.disabled = !connected;

      const dot = $('#latencyDot');
      dot.className = 'latency-dot';
      if (!connected) {
        $('#latencyText').textContent = status === 'connecting' ? 'connecting…' : 'not connected';
        return;
      }
      const bits = [];
      // classList.add('') throws, so an unknown RTT adds no class.
      let health = rtt == null ? null : rtt < 60 ? 'good' : rtt < 150 ? 'fair' : 'poor';
      if (rtt != null) bits.push(`${rtt} ms`);
      if (fps) bits.push(`${fps} fps`);
      if (!canInput) bits.push('view-only');
      const [limitLabel, limitHint] = LIMITS[limit] || [];
      if (limitLabel) {
        bits.push(limitLabel);
        if (health !== 'poor') health = 'fair';
      }
      if (health) dot.classList.add(health);
      $('#latencyText').textContent = bits.join(' · ') || 'connected';
      $('#controlStats').title = limitHint || '';
    },
  });

  /* wiring */
  $('#modeBrowser').addEventListener('click', () => setMode('browser'));
  $('#modeControl').addEventListener('click', () => setMode('control'));
  $('#machinePill').addEventListener('click', () => openPicker({ reason: 'manual' }));
  $('#accountBtn').addEventListener('click', openAccount);

  $('#navGo').addEventListener('click', () => activeBrowser().go($('#urlInput').value));
  $('#urlInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') activeBrowser().go($('#urlInput').value);
  });
  $('#navBack').addEventListener('click', () => activeBrowser().back());
  $('#navForward').addEventListener('click', () => activeBrowser().forward());
  $('#navReload').addEventListener('click', () => activeBrowser().reload());
  $('#browserFullscreen').addEventListener('click', () => {
    const stage = $('#browserStage');
    if (document.fullscreenElement) document.exitFullscreen();
    // iPhone Safari has no element fullscreen at all; say so instead of doing nothing.
    else if (!stage.requestFullscreen) toast('This browser does not allow fullscreen here', 'info');
    else stage.requestFullscreen().catch(() => toast('Fullscreen was refused', 'danger'));
  });

  $('#connectControlBtn').addEventListener('click', () => state.control.connect());
  $('#controlDisconnect').addEventListener('click', () => state.control.disconnect('You disconnected.'));
  $('#controlCtrlAltDel').addEventListener('click', () => state.control.sendCtrlAltDel());
  $('#controlPasteBtn').addEventListener('click', async () => {
    const sent = await state.control.sendClipboard();
    toast(sent ? 'Clipboard sent to the PC' : 'Could not read the clipboard', sent ? 'success' : 'danger');
  });
  $('#controlStreamBtn')?.addEventListener('click', () => openStreamModal());

  // Pointer Lock gives games raw mouse motion. It must start from a user click.
  $('#controlLockBtn')?.addEventListener('click', () => {
    if (state.control.mouseLocked) state.control.unlockMouse();
    else state.control.lockMouse();
  });
  buildKeyPad();
  $('#controlKeysBtn').addEventListener('click', () => toggleKeyPad());
  $('#controlRemapBtn')?.addEventListener('click', () => openRemapModal());
  $('#controlFullscreen').addEventListener('click', () => {
    const stage = $('#controlStage');
    if (document.fullscreenElement) document.exitFullscreen();
    // iPhone Safari has no element fullscreen at all; say so instead of doing nothing.
    else if (!stage.requestFullscreen) toast('This browser does not allow fullscreen here', 'info');
    else stage.requestFullscreen().catch(() => toast('Fullscreen was refused', 'danger'));
  });

  $('#quickLinks').replaceChildren(...QUICK_LINKS.map(([label, url]) => {
    const link = el('button', { class: 'quick-link' }, label);
    link.addEventListener('click', () => activeBrowser().go(url));
    return link;
  }));

  /* load the account's PCs, then decide whether to show the picker */
  watchMachines();
  const initial = await get(ref(state.db, paths.userMachines(state.uid))).catch(() => null);
  initial?.forEach((child) => {
    // Merge so presence already received from the live watch isn't lost.
    state.machines.set(child.key, { ...state.machines.get(child.key), ...child.val(), id: child.key });
    watchPresence(child.key);
  });

  let saved = null;
  try { saved = localStorage.getItem(SELECTED_KEY); } catch { /* private mode */ }
  try { state.mode = localStorage.getItem(LAST_MODE_KEY) || 'browser'; } catch { /* private mode */ }
  setMode(state.mode);

  $('#boot').hidden = true;

  if (saved && state.machines.has(saved)) {
    state.selected = saved;
    renderMachinePill();
    syncBrowserEngine();
    // Presence arrives a beat after the list; give it a moment before judging.
    setTimeout(() => {
      const entry = state.machines.get(saved);
      if (!fresh(entry?.presence)) openPicker({ reason: 'offline' });
      else syncBrowserEngine();
    }, 1500);
  } else {
    openPicker({ reason: 'none' });
  }

  // Deep link: /client/?go=https://example.com
  const target = new URLSearchParams(location.search).get('go');
  if (target) {
    setMode('browser');
    const url = normaliseUrl(target);
    if (url) setTimeout(() => activeBrowser().go(url), 400);
  }
}

main().catch((err) => {
  $('#boot').hidden = true;
  toast(`The client could not start: ${err.message}`, 'danger', 12_000);
  console.error(err);
});
