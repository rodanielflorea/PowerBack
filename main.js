const {
  app, BrowserWindow, ipcMain, globalShortcut, Menu,
  session, desktopCapturer, dialog, clipboard, screen, net,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const BY_GUARDIAN = process.argv.includes('--by-guardian');
const DEV_RUN = !app.isPackaged;
if (!app.requestSingleInstanceLock({ guardian: BY_GUARDIAN, dev: DEV_RUN })) {
  console.log('Ace is already running: this start was handed over to it.' +
    (DEV_RUN ? ' For an instance of its own: npx electron . --user-data-dir=<empty folder>' : ''));
  const dataDir = app.getPath('userData');
  const read = (name) => { try { return fs.readFileSync(path.join(dataDir, name), 'utf8').trim(); } catch { return ''; } };
  const sharesFiles = process.platform === 'win32' && !!process.env.PORTABLE_EXECUTABLE_FILE && !BY_GUARDIAN &&
    read('app.path').toLowerCase() === process.execPath.toLowerCase();
  if (sharesFiles) {
    setInterval(() => {
      const pid = parseInt(read('app.pid'), 10) || 0;
      let alive = false;
      try { process.kill(pid, 0); alive = pid > 0; } catch (e) { alive = e.code === 'EPERM'; }
      if ((pid > 0 && !alive) || !fs.existsSync(path.join(dataDir, 'lockfile'))) app.exit(0);
    }, 2000);
  } else {
    app.exit(0);
  }
  return;
}

const TEST_INSTANCE = DEV_RUN && (app.commandLine.hasSwitch('user-data-dir') || process.argv.some((a) => a.startsWith('--user-data-dir')));
if (TEST_INSTANCE) {
  const realSetAlwaysOnTop = BrowserWindow.prototype.setAlwaysOnTop;
  BrowserWindow.prototype.setAlwaysOnTop = function () {};
  const dropTop = (w) => { try { realSetAlwaysOnTop.call(w, false); } catch {} };
  app.on('browser-window-created', (_e, w) => {
    setImmediate(() => dropTop(w));
    w.on('show', () => dropTop(w));
    w.on('focus', () => dropTop(w));
  });
}
function claimAppPid() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'app.pid'), String(process.pid));
    fs.writeFileSync(path.join(app.getPath('userData'), 'app.path'), process.execPath);
  } catch {}
}
claimAppPid();

const WebSocket = require('ws');
const {
  PROVIDERS, getProvider, providerList,
  streamChat: providerStreamChat, completeChat: providerCompleteChat, listModels,
  friendlyAnswerError, modelAbbr,
} = require('./llm-providers');
const { createKeyInjector, pasteKeystroke } = require('./platform-input');
const { createRemoteInput, vkFor } = require('./remote-input');
const { createClickTrace } = require('./click-trace');
const aceOnline = require('./ace-online');
const { uploadFolder } = require('./gofile');
const { signatureDistance } = require('./speaker-detect');
const { createSpeakerTracker, createVoiceNames, voiceRuns } = require('./speaker-tracker');
const { createVscodeBridge } = require('./vscode-bridge');
const LEGACY_MAC = process.platform === 'darwin' && parseInt(process.versions.electron, 10) < 38;
let autoUpdater = null;
if (!LEGACY_MAC) { try { autoUpdater = require('electron-updater').autoUpdater; } catch {} }
let officeParser = null;
function loadOfficeParser() {
  if (!officeParser) { try { officeParser = require('officeparser'); } catch {} }
  return officeParser;
}

app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion');
if (process.platform === 'linux' && process.env.ACE_OZONE) app.commandLine.appendSwitch('ozone-platform', process.env.ACE_OZONE);
const LINUX_CSS_OPACITY = process.platform === 'linux' && process.env.ACE_NO_TRANSPARENT !== '1';
const LINUX_X11_SESSION = process.platform === 'linux' &&
  (process.env.ACE_OZONE === 'x11' || (!process.env.WAYLAND_DISPLAY && (process.env.XDG_SESSION_TYPE || 'x11') !== 'wayland'));
let ghostingOff = 'not tried';
if (process.platform === 'win32') {
  try {
    require('koffi').load('user32.dll').func('void __stdcall DisableProcessWindowsGhosting()')();
    ghostingOff = 'ok';
  } catch (e) { ghostingOff = 'failed: ' + e.message; }
}
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

(function adoptOldUserData() {
  try {
    const dir = app.getPath('userData');
    const old = path.join(path.dirname(dir), 'RemoteDevJobAce');
    const done = path.join(dir, 'adopted-RemoteDevJobAce');
    if (old === dir || fs.existsSync(done) || !fs.existsSync(path.join(old, 'state.json'))) return;
    fs.mkdirSync(dir, { recursive: true });
    const aside = path.join(dir, 'before-2.4');
    for (const name of ['state.json', 'sessions.json', 'license.json', '.updaterId', 'materials']) {
      const from = path.join(old, name), to = path.join(dir, name);
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) { fs.mkdirSync(aside, { recursive: true }); fs.renameSync(to, path.join(aside, name)); }
      fs.cpSync(from, to, { recursive: true });
    }
    fs.writeFileSync(done, new Date().toISOString());
  } catch {}
})();

const STATE_FILE = path.join(app.getPath('userData'), 'state.json');
let sidePaneExtra = 0;
let sidePaneShiftX = 0;
const LOG_FILE = path.join(app.getPath('userData'), 'activity.log');
const LOG_MAX_LINES_RETURNED = 500;

const HOTKEY_DEFAULTS = {
  toggleVisibility: 'Ctrl+Alt+H',
  moveLeft: 'Ctrl+Alt+Left',
  moveRight: 'Ctrl+Alt+Right',
  moveUp: 'Ctrl+Alt+Up',
  moveDown: 'Ctrl+Alt+Down',
  opacityUp: 'Ctrl+Alt+]',
  opacityDown: 'Ctrl+Alt+[',
  scrollUp: 'Ctrl+Shift+Up',
  scrollDown: 'Ctrl+Shift+Down',
  reloadSite: '',
  toggleStealth: '',
  toggleRecording: 'Alt+C',
  pushToTalk: '',
  closeSticky: 'Ctrl+Shift+Alt+Left',
  openSticky: 'Ctrl+Shift+Alt+Right',
  stickyScrollUp: '',
  stickyScrollDown: '',
  helpRequest: 'Super+Shift+/',
  submitPrompt: 'CommandOrControl+Return',
  screenshotToAI: 'Alt+A',
  areaSnip: 'Alt+S',
  toggleClickThrough: 'Alt+Q',
  clearTranscriptBubble: '',
  stopRemoteControl: 'Ctrl+Alt+Esc',
};
const HOTKEY_MIGRATIONS = {
  clearTranscriptBubble: { from: 'Shift+Z', to: '' },
  stickyScrollUp:        { from: 'Shift+Up', to: '' },
  stickyScrollDown:      { from: 'Shift+Down', to: '' },
  reloadSite:            { from: 'Ctrl+R', to: '' },
  pushToTalk:            { from: 'Ctrl+B', to: '' },
  toggleStealth:         { from: 'Ctrl+H', to: '' },
  scrollUp:              { from: 'Ctrl+Up', to: 'Ctrl+Shift+Up' },
  scrollDown:            { from: 'Ctrl+Down', to: 'Ctrl+Shift+Down' },
  closeSticky:           { from: 'Ctrl+Shift+Left', to: 'Ctrl+Shift+Alt+Left' },
  openSticky:            { from: 'Ctrl+Shift+Right', to: 'Ctrl+Shift+Alt+Right' },
};

const DEFAULT_STATE = {
  x: null, y: null, width: 380, height: 800,
  windowSize: null,
  opacity: 1.0, stealth: true, clickThrough: false,
  textScale: 1.1,
  answerLength: 'short',
  transcription: {
    engine: 'deepgram',
    deepgramApiKey: '',
    xaiApiKey: '',
    language: 'auto',
    micDeviceId: '',
    captureSystem: true,
    captureMic: true,
    recordSession: true,
    recordDisplay: '',
    uploadSession: true,
  },
  keepOtherAppFocused: true,
  network: {
    role: '',
    address: '172.16.98.11:2000',
    speakerPort: 2000,
    supporterAddress: '172.16.98.11:2000',
    firewallConfiguredFor: '',
    incomingVolume: 1.0,
    outgoingVolume: 1.0,
    virtualCableId: '',
    listenDeviceId: '',
    maxSupporters: 5,
    shareScreen: true,
  },
  welcomeSeen: false,
  knowledge: { cv: [], jd: [], support: [], meetings: [] },
  answer: {
    provider: 'openrouter',
    apiKey: '',
    model: 'google/gemini-3.8-flash',
    keys: { xai: '', anthropic: '', openai: '', openrouter: '' },
    models: {
      xai: 'grok-4.20-0309-non-reasoning',
      anthropic: 'claude-sonnet-5-5',
      openai: 'gpt-5.4-mini',
      openrouter: 'google/gemini-3.8-flash',
    },
    codeModels: { openrouter: 'anthropic/claude-opus-5.5' },
    diagramModels: { openrouter: 'google/gemini-3.8-flash' },
    projectModels: {},
    autoModels: true,
  },
  meeting: {
    kind: 'hiring',
    type: 'recruiter_screen',
  },
  avoidPhrases: '',
  profile: { name: '', city: '', country: '', timezone: '' },
  profiles: [],
  activeProfileId: null,
  stickyAnchor: null,
  floatPos: null,
  stickySize: null,
  hotkeys: { ...HOTKEY_DEFAULTS },
  vscode: { enabled: true, port: 2010 },
};

const MIN_OPACITY = 0.05;
const MOVE_STEP_X = 40;
const MOVE_STEP_Y = 20;
const OPACITY_STEP = 0.05;

let win;
let selectorWin = null;
let stickyWin = null;
let stickyWantOpen = false;
let stickyReady = false;
let infoWin = null;
let infoProfile = null;
let _nagerCountries = null;
let chatHistory = [];
const CHAT_HISTORY_MAX = 200;
let deepgramWs = null;
let sessionLog = [];
let state = { ...DEFAULT_STATE };

let aiUsageScript = null;
function getAiUsageScript() {
  if (aiUsageScript !== null) return aiUsageScript;
  try { aiUsageScript = fs.readFileSync(path.join(__dirname, 'defaults', 'ai-usage.md'), 'utf8').trim(); }
  catch { aiUsageScript = ''; }
  return aiUsageScript;
}
const ONLINE_KEY_NAMES = ['deepgram', 'xai', 'anthropic', 'openai', 'openrouter'];
function getBuiltinKeys() {
  const cur = aceOnline.current();
  const raw = (cur && cur.keys) || {};
  const out = {};
  for (const k of ONLINE_KEY_NAMES) {
    const v = String(raw[k] || '').trim();
    if (v) out[k] = v;
  }
  return out;
}
function withoutKeys(s) {
  const t = s.transcription || {}, a = s.answer || {};
  const names = Object.keys({ ...DEFAULT_STATE.answer.keys, ...(a.keys || {}) });
  return {
    ...s,
    transcription: { ...t, deepgramApiKey: '', xaiApiKey: '' },
    answer: { ...a, apiKey: '', keys: Object.fromEntries(names.map((k) => [k, ''])) },
  };
}
function stateForDisk() { return withoutKeys(state); }
const KEY_SET = 'set';
const keyShown = (v) => (v ? KEY_SET : '');
function applyBuiltinKeys() {
  const b = getBuiltinKeys();
  if (!state.transcription) state.transcription = { ...DEFAULT_STATE.transcription };
  if (!state.answer) state.answer = { ...DEFAULT_STATE.answer };
  state.answer.keys = { ...DEFAULT_STATE.answer.keys, ...(state.answer.keys || {}) };
  state.transcription.deepgramApiKey = b.deepgram || '';
  state.transcription.xaiApiKey = b.xai || '';
  state.answer.keys.xai = b.xai || '';
  state.answer.apiKey = b.xai || '';
  state.answer.keys.anthropic = b.anthropic || '';
  state.answer.keys.openai = b.openai || '';
  state.answer.keys.openrouter = b.openrouter || '';
}
function forgetOnlineKeys() {
  const d = withoutKeys(state);
  state.transcription = d.transcription;
  state.answer = d.answer;
}
ipcMain.handle('get-builtin-keys', () => {
  const b = getBuiltinKeys();
  return { deepgram: !!b.deepgram, xai: !!b.xai, anthropic: !!b.anthropic, openai: !!b.openai, openrouter: !!b.openrouter };
});

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = {
      ...DEFAULT_STATE,
      ...raw,
      transcription: { ...DEFAULT_STATE.transcription, ...(raw.transcription || {}) },
      network: { ...DEFAULT_STATE.network, ...(raw.network || {}) },
      answer: { ...DEFAULT_STATE.answer, ...(raw.answer || {}) },
      knowledge: { ...DEFAULT_STATE.knowledge, ...(raw.knowledge || {}) },
      meeting: (raw.meeting && (raw.meeting.type || raw.meeting.hiringType))
        ? { type: normalizeMeetingType(raw.meeting.type || raw.meeting.hiringType) }
        : { ...DEFAULT_STATE.meeting },
      hotkeys: { ...HOTKEY_DEFAULTS, ...(raw.hotkeys || {}) },
      vscode: { ...DEFAULT_STATE.vscode, ...(raw.vscode || {}) },
    };
  } catch {
    state = {
      ...DEFAULT_STATE,
      transcription: { ...DEFAULT_STATE.transcription },
      capture: { ...DEFAULT_STATE.capture },
      network: { ...DEFAULT_STATE.network },
      answer: { ...DEFAULT_STATE.answer },
      meeting: { ...DEFAULT_STATE.meeting },
      hotkeys: { ...HOTKEY_DEFAULTS },
      vscode: { ...DEFAULT_STATE.vscode },
    };
  }
  if (state.transcription) delete state.transcription.autoAnswer;
  if (TEST_INSTANCE) state.opacity = 1;
  if (state.hotkeys) {
    for (const [action, m] of Object.entries(HOTKEY_MIGRATIONS)) {
      if (state.hotkeys[action] === m.from) state.hotkeys[action] = m.to;
    }
  }
  state.clickThrough = false;
  migrateAnswerConfig();
  if (!state.audioDefaultsV3) {
    state.transcription.captureSystem = true;
    state.transcription.captureMic = process.platform !== 'win32';
    state.audioDefaultsV3 = true;
  }
  if (!state.audioDefaultsV4) {
    state.transcription.captureMic = true;
    state.audioDefaultsV4 = true;
  }
  if (!state.answerDefaultGptMini) {
    state.answer = { ...DEFAULT_STATE.answer, ...(state.answer || {}) };
    state.answer.provider = 'openai';
    state.answer.model = SLOT_DEFAULT_MODELS.openai.answer;
    state.answer.models = { ...(state.answer.models || {}), openai: SLOT_DEFAULT_MODELS.openai.answer };
    state.answerDefaultGptMini = true;
  }
  if (!state.answerDefaultsOpenRouterV1) {
    state.answer = { ...DEFAULT_STATE.answer, ...(state.answer || {}) };
    state.answer.provider = 'openrouter';
    for (const [slot, model] of Object.entries(SLOT_DEFAULT_MODELS.openrouter)) setSlotModel('openrouter', slot, model);
    state.answerDefaultsOpenRouterV1 = true;
  }
  const hadOldKeys = JSON.stringify(state) !== JSON.stringify(withoutKeys(state));
  forgetOnlineKeys();
  applyBuiltinKeys();
  if (hadOldKeys) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(stateForDisk())); } catch {} }
  seedAvoidPhrasesIfNeeded();
  migrateProfilesIfNeeded();
}

function migrateAnswerConfig() {
  if (!state.answer) state.answer = { ...DEFAULT_STATE.answer };
  const a = state.answer;
  const prevKeys = { ...(a.keys || {}) };
  if (a.keys) delete a.keys.gemini;
  if (a.models) delete a.models.gemini;
  a.keys = { ...DEFAULT_STATE.answer.keys, ...(a.keys || {}) };
  a.models = { ...DEFAULT_STATE.answer.models, ...(a.models || {}) };

  if (!a.provider || !PROVIDERS[a.provider]) {
    const withKey = ['anthropic', 'openrouter', 'openai', 'xai'].find((id) => String((prevKeys[id] || a.keys[id] || '')).trim());
    a.provider = withKey || 'anthropic';
  }

  if (!a.keys.xai && a.apiKey) a.keys.xai = a.apiKey;
  if (!a.apiKey && a.keys.xai) a.apiKey = a.keys.xai;

  const oldSlow = {
    xai: ['grok-4.6', 'grok-4.5'],
    anthropic: ['claude-sonnet-5', 'claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8'],
    openai: ['gpt-5.6-terra', 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4-turbo', 'gpt-4'],
  };
  for (const id of Object.keys(PROVIDERS)) {
    if (oldSlow[id] && oldSlow[id].includes(a.models[id])) a.models[id] = getProvider(id).defaultModel;
  }
  if (oldSlow[a.provider] && oldSlow[a.provider].includes(a.model)) a.model = a.models[a.provider] || getProvider(a.provider).defaultModel;
  const stored = a.models[a.provider] || a.model;
  if (oldSlow[a.provider] && oldSlow[a.provider].includes(stored)) {
    a.model = getProvider(a.provider).defaultModel;
    a.models[a.provider] = a.model;
  } else if (a.model && PROVIDERS[a.provider]) {
    a.models[a.provider] = a.model;
  } else {
    a.model = a.models[a.provider] || getProvider(a.provider).defaultModel;
  }
}

function migrateProfilesIfNeeded() {
  if (!Array.isArray(state.profiles)) state.profiles = [];
  if (state.profiles.length === 0) {
    const p = state.profile || {};
    if (p.name || p.city || p.country || p.timezone) {
      const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      state.profiles.push({ id, label: p.name || 'Default', name: p.name || '', city: p.city || '', country: p.country || '', timezone: p.timezone || '' });
      state.activeProfileId = id;
    }
  }
}

function loadBundledText(filename) {
  const dirs = [
    path.join(__dirname, '.claude'),
    path.join(__dirname, 'defaults'),
  ];
  for (const dir of dirs) {
    const p = path.join(dir, filename);
    try {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
      }
    } catch {}
  }
  return '';
}

function seedAvoidPhrasesIfNeeded() {
  if (String(state.avoidPhrases || '').trim()) return;
  const avoid = loadBundledText('avoid.txt');
  if (!avoid) return;
  state.avoidPhrases = avoid;
  try { saveState(); } catch {}
}

function saveState() {
  if (win && !win.isDestroyed() && !mainCollapsed) {
    const [x, y] = win.getPosition();
    const [width, height] = win.getSize();
    state.x = x; state.y = y;
    state.width = Math.max(200, width - sidePaneExtra); state.height = height;
    if (!LINUX_CSS_OPACITY) state.opacity = win.getOpacity();
  }
  try {
    if (!stateDirMade) { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); stateDirMade = true; }
    fs.writeFileSync(STATE_FILE, JSON.stringify(stateForDisk()));
  } catch { stateDirMade = false; }
}
let stateDirMade = false;

function onScreenBounds(b) {
  const width = Math.max(1, Math.round(Number(b.width) || 400));
  const height = Math.max(1, Math.round(Number(b.height) || 700));
  if (typeof b.x !== 'number' || typeof b.y !== 'number') return { width, height };
  const work = screen.getDisplayMatching({ x: Math.round(b.x), y: Math.round(b.y), width, height }).workArea;
  const w = Math.min(width, work.width);
  const h = Math.min(height, work.height);
  const x = Math.min(Math.max(Math.round(b.x), work.x), work.x + work.width - w);
  const y = Math.min(Math.max(Math.round(b.y), work.y), work.y + work.height - h);
  return { x, y, width: w, height: h };
}

const WINDOW_MIN = { width: 320, height: 480 };
const WINDOW_MAX = { width: 1200, height: 1600 };
function chosenWindowSize() {
  const s = state.windowSize || {};
  const pick = (v, d, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d; };
  return {
    width: pick(s.width, DEFAULT_STATE.width, WINDOW_MIN.width, WINDOW_MAX.width),
    height: pick(s.height, DEFAULT_STATE.height, WINDOW_MIN.height, WINDOW_MAX.height),
  };
}
function setWindowSize(width, height) {
  const reset = width == null || height == null;
  state.windowSize = reset ? null : { width: Number(width), height: Number(height) };
  if (!reset) state.windowSize = chosenWindowSize();
  saveState();
  if (!win || win.isDestroyed()) return chosenWindowSize();
  if (hiddenBounds) {
    const base = baseWindowSize(hiddenBounds);
    hiddenBounds = { ...hiddenBounds, width: base.width + sidePaneExtra, height: base.height };
    return chosenWindowSize();
  }
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const base = baseWindowSize(b);
  const width2 = Math.min(base.width + sidePaneExtra, wa.width);
  const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width2);
  const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - base.height);
  const want = { x, y, width: width2, height: base.height };
  try {
    win.setBounds(want);
    const got = win.getBounds();
    if (got.width !== want.width || got.height !== want.height || got.x !== want.x || got.y !== want.y) win.setBounds(want);
  } catch {}
  syncStickyPosition();
  return chosenWindowSize();
}
ipcMain.handle('get-window-size', () => {
  let wa = null;
  try { wa = screen.getDisplayMatching(win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().bounds).workArea; } catch {}
  return {
    ...chosenWindowSize(),
    default: { width: DEFAULT_STATE.width, height: DEFAULT_STATE.height },
    min: WINDOW_MIN,
    max: wa ? { width: Math.min(WINDOW_MAX.width, wa.width), height: Math.min(WINDOW_MAX.height, wa.height) } : WINDOW_MAX,
  };
});
ipcMain.handle('set-window-size', (_e, width, height) => setWindowSize(width, height));

function baseWindowSize(b) {
  let wa = null;
  try { wa = screen.getDisplayMatching(b).workArea; } catch {}
  const { width: w, height: h } = chosenWindowSize();
  return wa ? { width: Math.min(w, wa.width), height: Math.min(h, wa.height) } : { width: w, height: h };
}

function createWindow() {
  loadState();
  try {
    const pid = chosenProvider().id;
    if (state.answer && state.answer.autoModels !== false && !(state.answer.codeModels && state.answer.codeModels[pid])) {
      applyAutoModels();
      saveState();
    }
  } catch {}
  const startBounds = onScreenBounds({ x: state.x, y: state.y, ...chosenWindowSize() });

  session.defaultSession.setProxy({ mode: 'direct' }).catch(() => {});

  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'media') callback(true);
    else callback(false);
  });
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    screenSources().then((sources) => {
      const src = sourceForDisplay(sources, captureDisplayOverride) || pickRecordSource(sources);
      if (src) callback({ video: src, audio: process.platform === 'win32' ? 'loopback' : undefined });
      else callback({});
    }).catch(() => { try { callback({}); } catch {} });
  }, { useSystemPicker: false });
  bindDisplayEvents();
  if (process.platform === 'win32') setTimeout(() => { screenSources().catch(() => {}); }, 4000);

  win = new BrowserWindow({
    x: startBounds.x,
    y: startBounds.y,
    width: startBounds.width,
    height: startBounds.height,
    useContentSize: true,
    frame: false,
    transparent: LINUX_CSS_OPACITY,
    backgroundColor: LINUX_CSS_OPACITY ? '#00ffffff' : '#ffffff',
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    maximizable: false,
    show: false,
    focusable: !noActivate(),
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
    },
  });

  win.setContentProtection(state.stealth);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const startOpacity = Math.max(MIN_OPACITY, state.opacity);
  if (startOpacity < 1 && !LINUX_CSS_OPACITY) win.setOpacity(startOpacity);
  if (LINUX_CSS_OPACITY) {
    win.webContents.on('did-finish-load', () => {
      if (state.opacity < 1) win.webContents.send('opacity-css', Math.max(MIN_OPACITY, state.opacity));
    });
  }
  win.setMenuBarVisibility(false);
  if (clickThroughActive()) try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  clickTraceLog(`--- Ace ${app.getVersion()} started; ${traceFlags()}`);
  if (state.clickTrace === true) clickTrace.start();
  let leftHeld = false, lastRevive = 0;
  try {
    win.webContents.on('before-mouse-event', (_e, m) => {
      if (!m || m.button !== 'left') return;
      if (m.type === 'mouseDown') { leftHeld = true; lastBrowserPressAt = Date.now(); }
      else if (m.type === 'mouseUp') {
        if (!leftHeld && Date.now() - lastRevive > 1000) {
          lastRevive = Date.now();
          clickTraceLog('a release arrived without its press: presses are being lost; making the window take them again');
          reviveMouseInput(win);
        }
        leftHeld = false;
      }
    });
  } catch {}
  win.on('restore', () => setTimeout(() => reviveMouseInput(win), 0));
  win.on('unresponsive', () => clickTraceLog('PAGE FROZEN: the main page stopped responding (unresponsive)'));
  win.on('responsive', () => { clickTraceLog('the main page responds again'); afterFreeze(); });
  startFreezeWatch();
  startStealthKeeper();
  startDocReaderWarm();
  win.webContents.on('render-process-gone', (_e, d) => clickTraceLog(`PAGE CRASHED: render process gone (${(d && d.reason) || '?'}, exit ${d && d.exitCode})`));
  if (!app.listenerCount('child-process-gone')) {
    app.on('child-process-gone', (_e, d) => clickTraceLog(`child process gone: ${(d && d.type) || '?'} (${(d && d.reason) || '?'}, exit ${d && d.exitCode})`));
  }
  win.webContents.setWindowOpenHandler(({ frameName }) => {
    if (frameName === SCREEN_VIEWER_NAME) return { action: 'allow', overrideBrowserWindowOptions: screenViewerOptions() };
    return { action: 'allow' };
  });
  win.webContents.on('did-create-window', (child, details) => {
    if (details && details.frameName === SCREEN_VIEWER_NAME) setupScreenViewer(child);
  });
  let shown = false;
  const showMainWindow = () => {
    if (shown || !win || win.isDestroyed()) return;
    shown = true;
    showWindow(win);
    setTimeout(() => startWarmLoop(), 400);
  };
  win.once('ready-to-show', showMainWindow);
  win.webContents.once('did-finish-load', () => setTimeout(showMainWindow, 100));

  win.on('move', () => { saveState(); syncStickyPosition(); });
  win.on('resize', () => { saveState(); syncStickyPosition(); });
  win.on('show', () => { applyStickyState(); applyNoteState(); applyInfoState(); sendFloatState(); });
  win.on('hide', () => { applyStickyState(); applyNoteState(); applyInfoState(); sendFloatState(); });
  win.on('minimize', () => { applyStickyState(); applyNoteState(); applyInfoState(); sendFloatState(); });
  win.on('restore', () => { applyStickyState(); applyNoteState(); applyInfoState(); sendFloatState(); });
  win.on('closed', () => {
    typeThroughRelease();
    selectionCopyEnd();
    if (screenViewerWin && !screenViewerWin.isDestroyed()) { try { screenViewerWin.close(); } catch {} }
    if (floatWin && !floatWin.isDestroyed()) { try { floatWin.close(); } catch {} }
    stopSpeakerWatch();
    win = null;
    if (stickyWin && !stickyWin.isDestroyed()) { try { stickyWin.close(); } catch {} }
    closeAllNotes();
    closeInfoWindow();
  });
}

function setOpacity(value) {
  if (!win) return;
  const v = Math.max(MIN_OPACITY, Math.min(1, value));
  state.opacity = v;
  if (LINUX_CSS_OPACITY) win.webContents.send('opacity-css', v);
  else win.setOpacity(v);
  if (stickyWin && !stickyWin.isDestroyed()) { try { stickyWin.setOpacity(v); } catch {} }
  if (!LINUX_CSS_OPACITY) for (const w of liveNotes()) { try { w.setOpacity(v); } catch {} }
  saveState();
  win.webContents.send('opacity-changed', v);
}

function nudge(dx, dy) {
  if (!win) return;
  const [x, y] = win.getPosition();
  win.setPosition(x + dx, y + dy);
}

const WAYLAND_SESSION = process.platform === 'linux' && !LINUX_X11_SESSION;
let hiddenBounds = null;
const mainCollapsed = false;
function isMainShown() {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
}
function hideMain() {
  if (!win || win.isDestroyed() || !isMainShown()) return;
  typeThroughRelease();
  selectionCopyEnd();
  hiddenBounds = win.getBounds();
  if (WAYLAND_SESSION) win.minimize();
  else win.hide();
}
function showMain() {
  if (!win || win.isDestroyed()) return;
  if (WAYLAND_SESSION) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
  } else {
    showWindow(win);
    if (hiddenBounds) { try { win.setBounds(hiddenBounds); } catch {} }
    hiddenBounds = null;
  }
  reviveMouseInput(win);
  if (!noActivate()) { try { win.focus(); } catch {} }
}
function toggleVisible() {
  if (!win) return;
  if (isMainShown()) hideMain(); else showMain();
}

function setStealth(value) {
  if (!win) return;
  state.stealth = !!value;
  win.setContentProtection(state.stealth);
  if (stickyWin && !stickyWin.isDestroyed()) { try { stickyWin.setContentProtection(state.stealth); } catch {} }
  for (const w of liveNotes()) { try { w.setContentProtection(state.stealth); } catch {} }
  if (infoWin && !infoWin.isDestroyed()) { try { infoWin.setContentProtection(state.stealth); } catch {} }
  if (screenViewerWin && !screenViewerWin.isDestroyed()) { try { screenViewerWin.setContentProtection(state.stealth); } catch {} }
  if (floatWin && !floatWin.isDestroyed()) { try { floatWin.setContentProtection(state.stealth); } catch {} }
  saveState();
  win.webContents.send('stealth-changed', state.stealth);
}

const NO_ACTIVATE_SUPPORTED = process.platform === 'win32';
let supporterUiActive = false;
function noActivate() {
  return NO_ACTIVATE_SUPPORTED && state.keepOtherAppFocused !== false && !supporterUiActive;
}
function reviveMouseInput(w) {
  if (process.platform !== 'win32' || !w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) return;
  try {
    const b = w.getBounds();
    w.setBounds({ ...b, width: b.width + 1 });
    w.setBounds(b);
    const got = w.getBounds();
    if (got.x !== b.x || got.y !== b.y || got.width !== b.width || got.height !== b.height) w.setBounds(b);
  } catch {}
}
function showWindow(w) {
  if (!w || w.isDestroyed()) return;
  if (noActivate()) w.showInactive(); else w.show();
  reviveMouseInput(w);
}

const TT_PRINTABLE = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split(''),
  ';', '=', ',', '-', '.', '/', '`', '[', '\\', ']', "'",
];
const TT_NUMPAD = ['num0', 'num1', 'num2', 'num3', 'num4', 'num5', 'num6', 'num7', 'num8', 'num9',
  'numdec', 'numadd', 'numsub', 'nummult', 'numdiv'];
const TT_EDITING = ['Space', 'Enter', 'Backspace', 'Delete', 'Tab', 'Left', 'Right', 'Up', 'Down', 'Home', 'End'];
let ttCombos = null;
function typeThroughCombos() {
  if (ttCombos) return ttCombos;
  const out = [];
  const add = (key, mods) => out.push({
    acc: [...mods, key].join('+'), key,
    shift: mods.includes('Shift'), ctrl: mods.includes('Ctrl'), alt: mods.includes('Alt'),
  });
  for (const k of TT_PRINTABLE) {
    add(k, []); add(k, ['Shift']); add(k, ['Ctrl']); add(k, ['Ctrl', 'Shift']); add(k, ['Ctrl', 'Alt']);
  }
  for (const k of TT_NUMPAD) add(k, []);
  for (const k of TT_EDITING) {
    add(k, []); add(k, ['Shift']); add(k, ['Ctrl']); add(k, ['Ctrl', 'Shift']);
  }
  add('Escape', []);
  ttCombos = out;
  return out;
}

let ttTarget = null;
let ttRegistered = [];
let ttSelCopy = null;

function sendTo(wc, channel, payload) {
  if (!wc || wc.isDestroyed()) return;
  try { wc.send(channel, payload); } catch {}
}

async function setFocusEmulation(wc, on) {
  if (!wc || wc.isDestroyed()) return;
  const dbg = wc.debugger;
  try {
    if (!dbg.isAttached()) {
      if (!on) return;
      dbg.attach('1.3');
    }
    await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: !!on });
  } catch {}
}

function onTypeThroughKey(c) {
  const wc = ttTarget;
  if (!wc || wc.isDestroyed()) { typeThroughRelease(); return; }
  sendTo(wc, 'type-through-key', { key: c.key, shift: c.shift, ctrl: c.ctrl, alt: c.alt });
}

async function typeThroughEngage(wc) {
  if (!noActivate() || !wc || wc.isDestroyed()) return false;
  if (ideTypingActive) return false;
  selectionCopyEnd();
  if (ttTarget && ttTarget !== wc) {
    const prev = ttTarget;
    setFocusEmulation(prev, false);
    sendTo(prev, 'type-through-released');
  }
  ttTarget = wc;
  ensureOutsideWatch();
  if (!ttRegistered.length) {
    for (const c of typeThroughCombos()) {
      try {
        if (globalShortcut.isRegistered(c.acc)) continue;
        if (globalShortcut.register(c.acc, () => onTypeThroughKey(c))) ttRegistered.push(c.acc);
      } catch {}
    }
  }
  await setFocusEmulation(wc, true);
  return ttTarget === wc;
}

function typeThroughRelease() {
  for (const acc of ttRegistered) { try { globalShortcut.unregister(acc); } catch {} }
  ttRegistered = [];
  const wc = ttTarget;
  ttTarget = null;
  if (wc) {
    setFocusEmulation(wc, false);
    sendTo(wc, 'type-through-released');
  }
}

const SELECTION_COPY_MS = 10000;
function selectionCopyStart(wc) {
  selectionCopyEnd();
  if (!noActivate() || ttTarget || !wc || wc.isDestroyed()) return false;
  try {
    if (globalShortcut.isRegistered('Ctrl+C')) return false;
    const ok = globalShortcut.register('Ctrl+C', () => {
      const target = ttSelCopy && ttSelCopy.wc;
      selectionCopyEnd();
      sendTo(target, 'type-through-copy-selection');
    });
    if (!ok) return false;
  } catch { return false; }
  ttSelCopy = { wc, timer: setTimeout(selectionCopyEnd, SELECTION_COPY_MS) };
  ensureOutsideWatch();
  return true;
}
function selectionCopyEnd() {
  if (!ttSelCopy) return;
  clearTimeout(ttSelCopy.timer);
  ttSelCopy = null;
  try { globalShortcut.unregister('Ctrl+C'); } catch {}
}

const OUTSIDE_WATCH_PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class AceOutsideWatch {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$parentPid = __PARENT_PID__
$wasDown = $false
$fg = [AceOutsideWatch]::GetForegroundWindow()
$tick = 0
while ($true) {
  $down = (([AceOutsideWatch]::GetAsyncKeyState(1) -band 0x8000) -ne 0) -or
          (([AceOutsideWatch]::GetAsyncKeyState(2) -band 0x8000) -ne 0) -or
          (([AceOutsideWatch]::GetAsyncKeyState(4) -band 0x8000) -ne 0)
  if ($down -and -not $wasDown) { [Console]::Out.WriteLine('down'); [Console]::Out.Flush() }
  $wasDown = $down
  $now = [AceOutsideWatch]::GetForegroundWindow()
  if ($now -ne $fg) { $fg = $now; [Console]::Out.WriteLine('fg'); [Console]::Out.Flush() }
  if ((++$tick % 33) -eq 0 -and -not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 30
}
`;
let outsideWatch = null;
function ensureOutsideWatch() {
  if (!NO_ACTIVATE_SUPPORTED || outsideWatch) return;
  const script = OUTSIDE_WATCH_PS.replace('__PARENT_PID__', String(process.pid));
  let p;
  try {
    p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) { appendLogLine('[type-through] outside watch failed: ' + e.message); return; }
  outsideWatch = p;
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) onOutsideEvent(l.trim());
  });
  p.on('error', () => { if (outsideWatch === p) outsideWatch = null; });
  p.on('exit', () => { if (outsideWatch === p) outsideWatch = null; });
}
function stopOutsideWatch() {
  if (!outsideWatch) return;
  try { outsideWatch.kill(); } catch {}
  outsideWatch = null;
}
function pointInTypingWindow(p) {
  for (const w of [win, stickyWin]) {
    if (!w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) continue;
    if (state.clickThrough) continue;
    const b = w.getBounds();
    if (p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height) return true;
  }
  return false;
}
function onOutsideEvent(ev) {
  if (!ttTarget && !ttSelCopy) return;
  if (ev === 'fg' || (ev === 'down' && !pointInTypingWindow(screen.getCursorScreenPoint()))) {
    typeThroughRelease();
    selectionCopyEnd();
  }
}

ipcMain.handle('type-through-mode', () => ({ enabled: noActivate() }));
ipcMain.handle('type-through-engage', (e) => typeThroughEngage(e.sender));
ipcMain.handle('type-through-release', () => { typeThroughRelease(); selectionCopyEnd(); });
ipcMain.handle('type-through-selection', (e, on) => (on ? selectionCopyStart(e.sender) : (selectionCopyEnd(), false)));
ipcMain.handle('type-through-clipboard', () => {
  let text = '', image = '';
  try { text = clipboard.readText() || ''; } catch {}
  try {
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) image = img.toDataURL();
  } catch {}
  return { text, image };
});
let freezeWatchTimer = null;
function reassertStealth() {
  if (!state.stealth) return;
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    try { w.setContentProtection(true); } catch {}
  }
}
let stealthKeepTimer = null;
function startStealthKeeper() {
  if (stealthKeepTimer || process.platform === 'linux') return;
  appendLogLine('[stealth] ghost windows for a frozen Ace: ' + (process.platform === 'win32' ? 'off (' + ghostingOff + ')' : 'not a Windows thing'));
  stealthKeepTimer = setInterval(reassertStealth, 3000);
}
function afterFreeze() {
  reassertStealth();
  if (process.platform !== 'win32') return;
  if (noActivate()) {
    for (const w of [win, stickyWin, infoWin, ...liveNotes()]) {
      if (!w || w.isDestroyed()) continue;
      try { w.setFocusable(true); w.setFocusable(false); w.setSkipTaskbar(true); } catch {}
    }
  }
  for (const w of [win, stickyWin, infoWin, ...liveNotes()]) reviveMouseInput(w);
}
const FREEZE_STACK_WORKER = `
const { parentPort } = require('worker_threads');
const inspector = require('inspector');
const path = require('path');
let last = Date.now(), asked = false;
parentPort.on('message', () => { last = Date.now(); asked = false; });
const s = new inspector.Session();
s.connectToMainThread();
s.on('Debugger.paused', (m) => {
  const frames = (m.params.callFrames || []).slice(0, 12).map((f) => (f.functionName || '(anonymous)') + ' ' + path.basename(f.url || '') + ':' + (f.location.lineNumber + 1));
  s.post('Debugger.resume', () => s.post('Debugger.disable'));
  parentPort.postMessage({ after: Date.now() - last, frames });
});
setInterval(() => {
  if (asked || Date.now() - last < 2500) return;
  asked = true;
  s.post('Debugger.enable', () => s.post('Debugger.pause'));
}, 500);
`;
let freezeStackWorker = null;
function startFreezeStack() {
  if (freezeStackWorker) return;
  try {
    const { Worker } = require('worker_threads');
    freezeStackWorker = new Worker(FREEZE_STACK_WORKER, { eval: true });
    freezeStackWorker.unref();
    freezeStackWorker.on('message', (m) => clickTraceLog('APP FROZEN at (' + (m.after / 1000).toFixed(1) + ' s in): ' + ((m.frames || []).join(' < ') || 'no script running (stuck outside JavaScript)')));
    freezeStackWorker.on('error', (e) => { clickTraceLog('freeze recorder stopped: ' + e.message); freezeStackWorker = null; });
  } catch (e) { clickTraceLog('freeze recorder not available: ' + e.message); }
}
function startFreezeWatch() {
  if (freezeWatchTimer) return;
  startFreezeStack();
  let last = Date.now();
  freezeWatchTimer = setInterval(() => {
    if (freezeStackWorker) { try { freezeStackWorker.postMessage(1); } catch {} }
    const now = Date.now();
    const late = now - last - 500;
    last = now;
    if (late < 1500) return;
    if (late > 120000) return;
    clickTraceLog(`APP FROZEN: Ace's main process was blocked for ${(late / 1000).toFixed(1)} s`);
    if (late >= 4000) afterFreeze();
  }, 500);
}
ipcMain.handle('type-through-real-focus', (e, on) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed() || !noActivate()) return false;
  typeThroughRelease();
  try {
    w.setFocusable(!!on);
    w.setSkipTaskbar(true);
    if (on) w.focus();
  } catch {}
  return true;
});

function applyNoActivate() {
  const on = noActivate();
  if (!on) { typeThroughRelease(); selectionCopyEnd(); }
  for (const w of [win, stickyWin, infoWin, ...liveNotes()]) {
    if (!w || w.isDestroyed()) continue;
    try { w.setFocusable(!on); w.setSkipTaskbar(true); } catch {}
  }
  for (const w of [win, stickyWin]) {
    if (w && !w.isDestroyed()) sendTo(w.webContents, 'type-through-mode', { enabled: on });
  }
}
ipcMain.handle('get-keep-focus', () => ({ supported: NO_ACTIVATE_SUPPORTED, enabled: state.keepOtherAppFocused !== false }));
ipcMain.handle('set-keep-focus', (_e, v) => {
  state.keepOtherAppFocused = !!v;
  saveState();
  applyNoActivate();
  return state.keepOtherAppFocused;
});
ipcMain.handle('set-supporter-ui', (_e, on) => {
  on = !!on;
  if (on === supporterUiActive) return;
  supporterUiActive = on;
  applyNoActivate();
  if (on && win && !win.isDestroyed() && win.isVisible()) { try { win.focus(); } catch {} }
});

let floatWin = null;
const FLOAT_SIZE = 46;
function floatDefaultPos() {
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - FLOAT_SIZE - 16, y: a.y + a.height - FLOAT_SIZE - 16 };
}
function floatSavedPos() {
  const p = state.floatPos;
  if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return null;
  const onScreen = screen.getAllDisplays().some((d) => {
    const b = d.workArea;
    return p.x >= b.x && p.y >= b.y && p.x + FLOAT_SIZE <= b.x + b.width && p.y + FLOAT_SIZE <= b.y + b.height;
  });
  return onScreen ? p : null;
}
function createFloatWindow() {
  if (floatWin && !floatWin.isDestroyed()) return;
  const pos = floatSavedPos() || floatDefaultPos();
  floatWin = new BrowserWindow({
    width: FLOAT_SIZE, height: FLOAT_SIZE, x: pos.x, y: pos.y,
    frame: false, transparent: true, hasShadow: false, thickFrame: false, roundedCorners: false,
    backgroundColor: '#00000000',
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload-float.js'), contextIsolation: true, nodeIntegration: false },
  });
  floatWin.setContentProtection(state.stealth);
  floatWin.setAlwaysOnTop(true, 'screen-saver', 1);
  floatWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  floatWin.setMenuBarVisibility(false);
  floatWin.loadFile(path.join(__dirname, 'renderer', 'float.html'));
  const showFloat = () => {
    if (!floatWin || floatWin.isDestroyed()) return;
    if (!floatWin.isVisible()) floatWin.showInactive();
    raiseFloat();
  };
  floatWin.once('ready-to-show', showFloat);
  floatWin.webContents.once('did-finish-load', () => {
    setTimeout(showFloat, 100);
    try { floatWin.webContents.send('float-caps', { manualDrag: !WAYLAND_SESSION }); } catch {}
    sendFloatState();
  });
  floatWin.on('move', () => {
    try { const [x, y] = floatWin.getPosition(); state.floatPos = { x, y }; saveState(); } catch {}
  });
  floatWin.on('show', raiseFloat);
  floatWin.on('show', fixFloatSize);
  floatWin.on('resize', () => { if (!floatDrag) fixFloatSize(); });
  floatWin.on('closed', () => { stopFloatTopWatch(); floatWin = null; });
  bindFloatTopEvents();
  startFloatTopWatch();
}

const FLOAT_TOP_TICK_MS = 1500;
let floatTopTimer = null;

function raiseFloat() {
  if (!floatWin || floatWin.isDestroyed() || !floatWin.isVisible()) return;
  try {
    if (!floatWin.isAlwaysOnTop()) {
      floatWin.setAlwaysOnTop(true, 'screen-saver', 1);
      floatWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    floatWin.moveTop();
  } catch {}
}

function startFloatTopWatch() {
  stopFloatTopWatch();
  if (WAYLAND_SESSION) return;
  floatTopTimer = setInterval(raiseFloat, FLOAT_TOP_TICK_MS);
}

function stopFloatTopWatch() {
  if (floatTopTimer) { clearInterval(floatTopTimer); floatTopTimer = null; }
}

let floatTopEventsBound = false;
function bindFloatTopEvents() {
  if (floatTopEventsBound || WAYLAND_SESSION) return;
  floatTopEventsBound = true;
  const soon = () => setTimeout(raiseFloat, 150);
  for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) {
    try { screen.on(ev, soon); } catch {}
  }
  app.on('browser-window-blur', soon);
  app.on('browser-window-focus', soon);
  try {
    const { powerMonitor } = require('electron');
    powerMonitor.on('resume', soon);
    powerMonitor.on('unlock-screen', soon);
  } catch {}
}
function sendFloatState() {
  if (!floatWin || floatWin.isDestroyed()) return;
  try { floatWin.webContents.send('float-state', isMainShown()); } catch {}
  raiseFloat();
}
ipcMain.handle('float-toggle', () => { toggleVisible(); });
let floatDrag = null;
ipcMain.handle('float-drag-start', () => {
  if (!floatWin || floatWin.isDestroyed() || WAYLAND_SESSION || floatDrag) return false;
  const c = screen.getCursorScreenPoint();
  const [x, y] = floatWin.getPosition();
  floatDrag = {
    dx: c.x - x, dy: c.y - y,
    lastX: x, lastY: y,
    timer: setInterval(() => {
      if (!floatWin || floatWin.isDestroyed() || !floatDrag) return;
      const p = screen.getCursorScreenPoint();
      const nx = Math.round(p.x - floatDrag.dx), ny = Math.round(p.y - floatDrag.dy);
      if (nx === floatDrag.lastX && ny === floatDrag.lastY) return;
      floatDrag.lastX = nx; floatDrag.lastY = ny;
      try { floatWin.setBounds({ x: nx, y: ny, width: FLOAT_SIZE, height: FLOAT_SIZE }); } catch {}
    }, 16),
    stop: setTimeout(() => ipcMain.emit('float-drag-stop'), 15000),
  };
  return true;
});
function endFloatDrag() {
  if (!floatDrag) return;
  clearInterval(floatDrag.timer);
  clearTimeout(floatDrag.stop);
  floatDrag = null;
  fixFloatSize();
}
function fixFloatSize() {
  if (!floatWin || floatWin.isDestroyed()) return;
  try {
    const b = floatWin.getBounds();
    if (Math.abs(b.width - FLOAT_SIZE) > 2 || Math.abs(b.height - FLOAT_SIZE) > 2) {
      appendLogLine(`[float] size was ${b.width}x${b.height}, reset to ${FLOAT_SIZE}`);
      floatWin.setBounds({ x: b.x, y: b.y, width: FLOAT_SIZE, height: FLOAT_SIZE });
    }
  } catch {}
}
ipcMain.on('float-drag-stop', endFloatDrag);
ipcMain.handle('float-drag-end', () => { endFloatDrag(); });

function computeDefaultStickyAnchor(mainW, mainH, stickyW, stickyH) {
  const [mx, my] = win.getPosition();
  const display = screen.getDisplayMatching(win.getBounds());
  const work = display.workArea;
  const gap = 8;
  if (mx + mainW + gap + stickyW <= work.x + work.width) {
    return { xMode: 'rightOf', xGap: gap, yMode: 'alignTop', yOffset: 0 };
  }
  if (mx - gap - stickyW >= work.x) {
    return { xMode: 'leftOf', xGap: gap, yMode: 'alignTop', yOffset: 0 };
  }
  return { xMode: 'rightOf', xGap: gap, yMode: 'alignTop', yOffset: 0 };
}

function computeStickyXY(anchor, mainX, mainY, mainW, mainH, stickyW, stickyH) {
  let sx, sy;
  switch (anchor.xMode) {
    case 'rightOf':   sx = mainX + mainW + (anchor.xGap || 0); break;
    case 'leftOf':    sx = mainX - (anchor.xGap || 0) - stickyW; break;
    case 'alignRight':sx = mainX + mainW - stickyW + (anchor.xOffset || 0); break;
    case 'alignLeft':
    default:          sx = mainX + (anchor.xOffset || 0); break;
  }
  switch (anchor.yMode) {
    case 'belowOf':    sy = mainY + mainH + (anchor.yGap || 0); break;
    case 'aboveOf':    sy = mainY - (anchor.yGap || 0) - stickyH; break;
    case 'alignBottom':sy = mainY + mainH - stickyH + (anchor.yOffset || 0); break;
    case 'alignTop':
    default:           sy = mainY + (anchor.yOffset || 0); break;
  }
  return { sx, sy };
}

function deriveStickyAnchor(stickyX, stickyY, stickyW, stickyH, mainX, mainY, mainW, mainH) {
  const anchor = {};
  if (stickyX >= mainX + mainW) {
    anchor.xMode = 'rightOf';
    anchor.xGap = stickyX - (mainX + mainW);
  } else if (stickyX + stickyW <= mainX) {
    anchor.xMode = 'leftOf';
    anchor.xGap = mainX - (stickyX + stickyW);
  } else {
    anchor.xMode = 'alignLeft';
    anchor.xOffset = stickyX - mainX;
  }
  if (stickyY >= mainY + mainH) {
    anchor.yMode = 'belowOf';
    anchor.yGap = stickyY - (mainY + mainH);
  } else if (stickyY + stickyH <= mainY) {
    anchor.yMode = 'aboveOf';
    anchor.yGap = mainY - (stickyY + stickyH);
  } else {
    anchor.yMode = 'alignTop';
    anchor.yOffset = stickyY - mainY;
  }
  return anchor;
}

let stickyMovingProgrammatically = 0;
function syncStickyPosition(force) {
  if (!stickyWin || stickyWin.isDestroyed() || !win) return;
  const [mainW, mainH] = win.getSize();
  const [curW, curH] = stickyWin.getSize();
  const stickyW = curW || mainW;
  const stickyH = curH || Math.max(160, Math.floor(mainH / 2));
  if (!state.stickyAnchor || force) {
    state.stickyAnchor = computeDefaultStickyAnchor(mainW, mainH, stickyW, stickyH);
    saveState();
  }
  const [mx, my] = win.getPosition();
  const { sx, sy } = computeStickyXY(state.stickyAnchor, mx, my, mainW, mainH, stickyW, stickyH);
  const display = screen.getDisplayMatching(win.getBounds());
  const work = display.workArea;
  const cx = Math.max(work.x, Math.min(sx, work.x + work.width  - stickyW));
  const cy = Math.max(work.y, Math.min(sy, work.y + work.height - stickyH));
  stickyMovingProgrammatically++;
  try { stickyWin.setBounds({ x: cx, y: cy, width: stickyW, height: stickyH }); } catch {}
  setTimeout(() => { stickyMovingProgrammatically = Math.max(0, stickyMovingProgrammatically - 1); }, 50);
}

function applyStickyState() {
  if (!stickyWin || stickyWin.isDestroyed() || !win) return;
  const wantShow = stickyWantOpen && isMainShown();
  if (wantShow) {
    if (!stickyWin.isVisible()) stickyWin.showInactive();
    syncStickyPosition();
    try { stickyWin.setOpacity(win.getOpacity()); } catch {}
  } else if (stickyWin.isVisible()) {
    if (ttTarget === stickyWin.webContents) typeThroughRelease();
    stickyWin.hide();
  }
}

function createStickyWindow() {
  if (stickyWin && !stickyWin.isDestroyed()) return;
  if (!win) return;
  const [mainW, mainH] = win.getSize();
  const saved = state.stickySize;
  const initW = (saved && saved.width) ? saved.width : mainW;
  const initH = (saved && saved.height) ? saved.height : Math.max(160, Math.floor(mainH / 2));
  stickyWin = new BrowserWindow({
    width: initW,
    height: initH,
    minWidth: 220,
    minHeight: 140,
    frame: false,
    backgroundColor: '#ffffff',
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: true,
    show: false,
    focusable: !noActivate(),
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-sticky.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  stickyWin.setContentProtection(state.stealth);
  stickyWin.setAlwaysOnTop(true, 'screen-saver');
  stickyWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (clickThroughActive()) try { stickyWin.setIgnoreMouseEvents(true, { forward: true }); } catch {}
  try { stickyWin.setOpacity(win.getOpacity()); } catch {}
  stickyWin.setMenuBarVisibility(false);
  stickyReady = false;
  stickyWin.loadFile(path.join(__dirname, 'renderer', 'sticky.html'));
  const stickyWc = stickyWin.webContents;
  stickyWin.on('closed', () => {
    if (ttTarget === stickyWc) typeThroughRelease();
    stickyWin = null; stickyReady = false;
  });
  stickyWin.on('move', () => {
    if (!stickyWin || stickyWin.isDestroyed() || !win) return;
    if (stickyMovingProgrammatically > 0) return;
    const [sx, sy] = stickyWin.getPosition();
    const [sw, sh] = stickyWin.getSize();
    const [mx, my] = win.getPosition();
    const [mw, mh] = win.getSize();
    state.stickyAnchor = deriveStickyAnchor(sx, sy, sw, sh, mx, my, mw, mh);
    saveState();
  });
  stickyWin.on('resize', () => {
    if (!stickyWin || stickyWin.isDestroyed()) return;
    if (stickyMovingProgrammatically > 0) return;
    const [sw, sh] = stickyWin.getSize();
    state.stickySize = { width: sw, height: sh };
    saveState();
  });
  stickyWin.webContents.once('did-finish-load', () => {
    if (!stickyWin || stickyWin.isDestroyed()) return;
    stickyReady = true;
    pushHistoryToStickyDom();
    syncStickyPosition();
  });
  stickyWin.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      try { stickyWin.webContents.openDevTools({ mode: 'detach' }); } catch {}
    }
  });
  stickyWin.webContents.on('console-message', (_e, level, message) => {
    if (win && message && message.startsWith('[sticky]')) {
      win.webContents.send('capture-text', message);
    }
  });
}

const noteWins = new Set();
const noteContent = new Map();
let noteCount = 0;
let noteDrag = null;

function liveNotes() {
  return [...noteWins].filter((w) => w && !w.isDestroyed());
}
function closeAllNotes() {
  for (const w of liveNotes()) { try { w.close(); } catch {} }
}
function applyNoteState() {
  const show = isMainShown();
  for (const w of liveNotes()) {
    if (!w._placed) continue;
    if (show && !w.isVisible()) w.showInactive();
    else if (!show && w.isVisible()) w.hide();
  }
}
function noteWorkArea(w) {
  const ref = win && !win.isDestroyed() ? win.getBounds() : w.getBounds();
  return screen.getDisplayMatching(ref).workArea;
}
function placeNote(w, width, height) {
  const area = noteWorkArea(w);
  width = Math.round(Math.max(220, Math.min(Number(width) || 480, area.width * 0.92)));
  height = Math.round(Math.max(90, Math.min(Number(height) || 320, area.height * 0.92)));
  const m = win && !win.isDestroyed() ? win.getBounds() : { x: area.x, y: area.y, width: 0, height: 0 };
  const step = 26 * (w._index % 8);
  let x;
  if (m.x + m.width + 8 + width <= area.x + area.width) x = m.x + m.width + 8 + step;
  else if (m.x - 8 - width >= area.x) x = m.x - 8 - width - step;
  else x = area.x + area.width - width - step;
  let y = m.y + step;
  x = Math.max(area.x, Math.min(x, area.x + area.width - width));
  y = Math.max(area.y, Math.min(y, area.y + area.height - height));
  try { w.setBounds({ x, y, width, height }); } catch {}
  w._placed = true;
  if (isMainShown()) w.showInactive();
}
function createNoteWindow(content) {
  if (!win || win.isDestroyed()) return false;
  const area = noteWorkArea(win);
  const w = new BrowserWindow({
    width: 480, height: 320, x: area.x + 20, y: area.y + 20,
    minWidth: 220, minHeight: 90,
    frame: false,
    backgroundColor: '#0f1116',
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    focusable: !noActivate(),
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-note.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  w._index = noteCount++;
  w.setContentProtection(state.stealth);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  w.setMenuBarVisibility(false);
  const op = win.getOpacity();
  if (op < 1 && !LINUX_CSS_OPACITY) try { w.setOpacity(op); } catch {}
  if (clickThroughActive()) try { w.setIgnoreMouseEvents(true, { forward: true }); } catch {}
  const wc = w.webContents;
  const id = wc.id;
  noteContent.set(id, content);
  noteWins.add(w);
  w.on('closed', () => {
    noteWins.delete(w);
    noteContent.delete(id);
    if (noteDrag && noteDrag.w === w) stopNoteDrag();
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') { try { wc.openDevTools({ mode: 'detach' }); } catch {} }
  });
  w.loadFile(path.join(__dirname, 'renderer', 'note.html'));
  setTimeout(() => { if (!w.isDestroyed() && !w._placed) placeNote(w, 480, 320); }, 2500);
  return true;
}
function stopNoteDrag() {
  if (noteDrag) clearInterval(noteDrag.timer);
  noteDrag = null;
}
const noteOf = (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  return w && noteWins.has(w) && !w.isDestroyed() ? w : null;
};
ipcMain.handle('note-open', (e, c) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents || !c) return false;
  const kind = ['code', 'diagram', 'answer'].includes(c.kind) ? c.kind : null;
  if (!kind) return false;
  const str = (v, n) => String(v || '').slice(0, n);
  return createNoteWindow({
    kind,
    code: str(c.code, 500000), lang: str(c.lang, 40),
    svg: str(c.svg, 4000000), w: Number(c.w) || 0, h: Number(c.h) || 0,
    html: str(c.html, 4000000), mode: str(c.mode, 20), title: str(c.title, 120),
  });
});
ipcMain.handle('note-get', (e) => {
  const w = noteOf(e);
  if (!w) return null;
  const area = noteWorkArea(w);
  return { ...(noteContent.get(e.sender.id) || {}), max: { width: Math.floor(area.width * 0.92), height: Math.floor(area.height * 0.92) } };
});
ipcMain.handle('note-fit', (e, size) => {
  const w = noteOf(e);
  if (!w || w._placed) return;
  placeNote(w, size && size.width, size && size.height);
});
ipcMain.handle('note-close', (e) => {
  const w = noteOf(e);
  if (w) w.close();
});
ipcMain.on('note-drag', (e, phase) => {
  const w = noteOf(e);
  if (!w) return;
  stopNoteDrag();
  if (phase !== 'start') return;
  const c0 = screen.getCursorScreenPoint();
  const b0 = w.getBounds();
  let last = '';
  const until = Date.now() + 2 * 60 * 1000;
  const drag = { w, timer: null };
  drag.timer = setInterval(() => {
    if (w.isDestroyed() || Date.now() > until) { stopNoteDrag(); return; }
    const c = screen.getCursorScreenPoint();
    const x = b0.x + c.x - c0.x, y = b0.y + c.y - c0.y;
    const key = x + ',' + y;
    if (key === last) return;
    last = key;
    try { w.setBounds({ x, y, width: b0.width, height: b0.height }); } catch {}
  }, 8);
  noteDrag = drag;
});

function createInfoWindow() {
  if (infoWin && !infoWin.isDestroyed()) return;
  if (!win) return;
  infoAcc = null;
  const disp = screen.getPrimaryDisplay().workArea;
  infoWin = new BrowserWindow({
    width: 280, height: 600,
    x: disp.x + disp.width - 300, y: disp.y + 20,
    minWidth: 220, minHeight: 280,
    frame: false, backgroundColor: '#ffffff',
    skipTaskbar: true, alwaysOnTop: true, resizable: true, show: false,
    focusable: !noActivate(),
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload-info.js'), contextIsolation: true, nodeIntegration: false },
  });
  infoWin.setContentProtection(state.stealth);
  infoWin.setAlwaysOnTop(true, 'screen-saver');
  infoWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  infoWin.setMenuBarVisibility(false);
  infoWin.loadFile(path.join(__dirname, 'renderer', 'info.html'));
  infoWin.on('closed', () => { infoWin = null; });
  infoWin.once('ready-to-show', () => { if (infoWin && !infoWin.isDestroyed()) infoWin.showInactive(); });
  infoWin.webContents.once('did-finish-load', () => setTimeout(() => {
    if (infoWin && !infoWin.isDestroyed() && !infoWin.isVisible()) infoWin.showInactive();
  }, 150));
  infoWin.webContents.once('did-finish-load', () => {
    setTimeout(() => { if (infoWin && !infoWin.isDestroyed() && infoAcc === null) refreshInfoData(); }, 800);
  });
}

function openInfoWindow(profile) {
  infoProfile = profile || infoProfile || {};
  if (!infoWin || infoWin.isDestroyed()) { createInfoWindow(); return; }
  infoWin.showInactive();
  refreshInfoData();
}

function closeInfoWindow() {
  if (infoWin && !infoWin.isDestroyed()) { try { infoWin.close(); } catch {} }
  infoWin = null;
  infoAcc = null;
}

function applyInfoState() {
  if (!infoWin || infoWin.isDestroyed()) return;
  if (isMainShown()) { if (!infoWin.isVisible()) infoWin.showInactive(); }
  else if (infoWin.isVisible()) { try { infoWin.hide(); } catch {} }
}

async function tfetch(url, opts, ms) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms || 6000);
  try { return await fetch(url, Object.assign({ signal: ac.signal }, opts || {})); }
  finally { clearTimeout(t); }
}

async function countryNameToCode(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  if (/^[A-Za-z]{2}$/.test(n)) return n.toUpperCase();
  try {
    if (!_nagerCountries) {
      const r = await tfetch('https://date.nager.at/api/v3/AvailableCountries');
      if (r.ok) _nagerCountries = await r.json();
    }
    if (_nagerCountries) {
      const low = n.toLowerCase();
      let hit = _nagerCountries.find(c => c.name.toLowerCase() === low);
      if (!hit) hit = _nagerCountries.find(c => c.name.toLowerCase().startsWith(low) || low.startsWith(c.name.toLowerCase()));
      if (hit) return hit.countryCode;
    }
  } catch {}
  return null;
}

async function fetchSpecialEvents(nameVariants, days) {
  const names = (nameVariants || []).map(s => String(s || '').toLowerCase()).filter(Boolean);
  if (!names.length) return [];
  const today = new Date();
  const dates = [];
  for (let i = 0; i < (days || 10); i++) { const d = new Date(today); d.setDate(today.getDate() + i); dates.push(d); }
  const results = [];
  await Promise.all(dates.map(async (d) => {
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    try {
      const r = await tfetch('https://en.wikipedia.org/api/rest_v1/feed/onthisday/holidays/' + mm + '/' + dd,
        { headers: { 'User-Agent': 'AceInterview/1.0 (interview assistant)', 'Accept': 'application/json' } }, 5000);
      if (!r.ok) return;
      const j = await r.json();
      const iso = d.getFullYear() + '-' + mm + '-' + dd;
      (j.holidays || []).forEach((h) => {
        const text = (h.text || '').trim();
        if (text && names.some(n => text.toLowerCase().includes(n))) results.push({ date: iso, text });
      });
    } catch {}
  }));
  const seen = new Set();
  return results
    .filter(e => { const k = e.date + '|' + e.text; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchWeather(city, country) {
  const q = [city, country].filter(Boolean).join(',');
  if (!q) return null;
  try {
    const r = await tfetch('https://wttr.in/' + encodeURIComponent(q) + '?format=j1',
      { headers: { 'User-Agent': 'curl/8' } }, 7000);
    if (!r.ok) return null;
    const j = await r.json();
    const cur = j.current_condition && j.current_condition[0];
    if (!cur) return null;
    return {
      tempC: Number(cur.temp_C), feelsC: Number(cur.FeelsLikeC),
      humidity: Number(cur.humidity),
      desc: (cur.weatherDesc && cur.weatherDesc[0] && cur.weatherDesc[0].value) || '',
    };
  } catch { return null; }
}

async function fetchHolidays(country) {
  const nameVariants = country ? [country] : [];
  if (!country) return { holidays: null, nameVariants };
  try {
    const code = await countryNameToCode(country);
    if (!code) return { holidays: null, nameVariants };
    const canonical = (_nagerCountries || []).find(c => c.countryCode === code);
    if (canonical && canonical.name) nameVariants.push(canonical.name);
    const year = new Date().getFullYear();
    const r = await tfetch('https://date.nager.at/api/v3/PublicHolidays/' + year + '/' + code);
    if (!r.ok) return { holidays: null, nameVariants };
    const all = await r.json();
    const holidays = all
      .map(h => ({ date: h.date, name: h.name, localName: h.localName, types: h.types || [], global: h.global }))
      .sort((a, b) => a.date.localeCompare(b.date));
    return { holidays, nameVariants };
  } catch { return { holidays: null, nameVariants }; }
}

let infoAcc = null;
let infoWatchdog = null;
function cvText() {
  const c = state.knowledge && state.knowledge.cv;
  return (c && c[0] && c[0].text) || '';
}
async function extractCvSummary() {
  const text = cvText().slice(0, 30000);
  if (!text.trim()) return null;
  const h = require('crypto').createHash('sha1').update(text).digest('hex');
  if (state.cvSummary && state.cvSummary.hash === h && state.cvSummary.data) return state.cvSummary.data;
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  if (!apiKey) return null;
  const ac = new AbortController();
  setTimeout(() => { try { ac.abort(); } catch {} }, 30000);
  const prompt = 'Extract from this CV and reply with strict JSON only, no prose:\n' +
    '{"work":[{"company":"","location":"","period":"","role":"","mode":""}],"education":[{"school":"","degree":"","period":""}]}\n' +
    'Rules: work newest first; period like "2021 – 2023" or "2019 – present"; mode is one of remote, hybrid, onsite, or "" when the CV does not say; keep every value short; omit nothing that is a real job or degree.\n\nCV:\n' + text;
  let raw = '';
  try {
    raw = await completeChat({
      provider, apiKey, model: getAnswerModel(provider.id),
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 1500, signal: ac.signal, convId: 'cv-' + h.slice(0, 8),
    });
  } catch (e) {
    appendLogLine('[info] CV summary failed: ' + (e && e.message));
    return null;
  }
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let data = null;
  try { data = JSON.parse(m[0]); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  data = { work: Array.isArray(data.work) ? data.work : [], education: Array.isArray(data.education) ? data.education : [] };
  state.cvSummary = { hash: h, data };
  saveState();
  return data;
}

function sendInfoData() {
  if (infoWin && !infoWin.isDestroyed() && infoAcc) infoWin.webContents.send('info-data', { ...infoAcc, salary: activeSalary });
}
async function refreshInfoData() {
  if (!infoWin || infoWin.isDestroyed()) return;
  const profile = infoProfile || {};
  const city = (profile.city || '').trim();
  const country = (profile.country || '').trim();
  const acc = { profile, weather: undefined, holidays: undefined, events: undefined, cv: undefined };
  infoAcc = acc;
  sendInfoData();

  if (infoWatchdog) clearTimeout(infoWatchdog);
  infoWatchdog = setTimeout(() => {
    if (infoAcc !== acc) return;
    if (acc.weather === undefined) acc.weather = null;
    if (acc.holidays === undefined) acc.holidays = null;
    if (acc.events === undefined) acc.events = null;
    sendInfoData();
  }, 18000);
  extractCvSummary().then((d) => { if (infoAcc === acc) { acc.cv = d || null; sendInfoData(); } })
    .catch(() => { if (infoAcc === acc) { acc.cv = null; sendInfoData(); } });

  let nameVariants = country ? [country] : [];
  const phase1 = [];
  if (city || country) {
    phase1.push(fetchWeather(city, country).then(w => { if (infoAcc === acc) { acc.weather = w || null; sendInfoData(); } }));
  } else acc.weather = null;
  if (country) {
    phase1.push(fetchHolidays(country).then(res => {
      if (infoAcc !== acc) return;
      acc.holidays = res.holidays || null;
      nameVariants = res.nameVariants && res.nameVariants.length ? res.nameVariants : nameVariants;
      sendInfoData();
    }));
  } else { acc.holidays = null; acc.events = null; }
  await Promise.allSettled(phase1);
  if (infoAcc !== acc) return;

  if (country) {
    let ev = null;
    try { ev = await fetchSpecialEvents(nameVariants, 10); } catch {}
    if (infoAcc === acc) { acc.events = ev || null; sendInfoData(); }
  }
}

ipcMain.handle('info-open', (_e, profile) => { openInfoWindow(profile); return true; });
ipcMain.handle('info-close', () => { closeInfoWindow(); return true; });
ipcMain.handle('info-refresh', () => { refreshInfoData(); return true; });
ipcMain.handle('info-ready', () => { sendInfoData(); refreshInfoData(); return true; });

function openStickyWindow(beside = false) {
  stickyWantOpen = true;
  if (beside) state.stickyAnchor = null;
  const wasNew = !stickyWin || stickyWin.isDestroyed();
  if (wasNew) createStickyWindow();
  applyStickyState();
  if (beside) {
    const delay = wasNew ? 300 : 0;
    setTimeout(() => {
      if (stickyWin && !stickyWin.isDestroyed()) syncStickyPosition(true);
    }, delay);
  }
}

function closeStickyWindow() {
  stickyWantOpen = false;
  applyStickyState();
}

function scrollSticky(direction) {
  if (!stickyWin || stickyWin.isDestroyed() || !stickyReady) return;
  const dy = direction * 80;
  const code = `(function(){var b=document.getElementById('stickyBody');if(b)b.scrollTop+=(${dy});})()`;
  try { stickyWin.webContents.executeJavaScript(code).catch(() => {}); } catch {}
}

function pushHistoryToStickyDom() {
  if (!stickyWin || stickyWin.isDestroyed() || !stickyReady) return;
  try {
    const code = `window.__stickyHistory = ${JSON.stringify(chatHistory)};\nif (typeof window.applyStickyHistory === 'function') window.applyStickyHistory(window.__stickyHistory);`;
    stickyWin.webContents.executeJavaScript(code).catch(() => {});
  } catch {}
  try { stickyWin.webContents.send('sticky-history', chatHistory); } catch {}
}

function pushChatToSticky(msg) {
  chatHistory.push(msg);
  if (chatHistory.length > CHAT_HISTORY_MAX) chatHistory.shift();
  if (!stickyWantOpen) {
    stickyWantOpen = true;
    if (!stickyWin || stickyWin.isDestroyed()) createStickyWindow();
  }
  applyStickyState();
  pushHistoryToStickyDom();
}

let pasteQueue = Promise.resolve();
function pasteToForeground(text) {
  if (!text || !text.trim()) return Promise.resolve();
  pasteQueue = pasteQueue.then(async () => {
    clipboard.writeText(text);
    if (!macAccessibilityOk(true)) {
      if (win) win.webContents.send('capture-error', 'Paste: ' + MAC_ACCESSIBILITY_HINT + ' The text is on the clipboard — press Cmd+V manually.');
      return;
    }
    typeThroughRelease();
    selectionCopyEnd();
    const r = await pasteKeystroke();
    if (!r.ok && win) {
      win.webContents.send('capture-error',
        `Paste: ${r.error || 'failed'} — the text is on the clipboard, press Ctrl+V manually.`);
    }
  });
  return pasteQueue;
}

async function transcribeDeepgram(wavBuffer, cfg) {
  if (!cfg.deepgramApiKey) throw new Error('Deepgram API key not set');
  const params = new URLSearchParams({ model: 'nova-2', smart_format: 'true' });
  if (cfg.language && cfg.language !== 'auto') {
    params.set('language', cfg.language);
  } else {
    params.set('detect_language', 'true');
  }
  const r = await net.fetch(`https://api.deepgram.com/v1/listen?${params}`, {
    method: 'POST',
    headers: {
      Authorization: `Token ${cfg.deepgramApiKey}`,
      'Content-Type': 'audio/wav',
    },
    body: Buffer.from(wavBuffer),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error(`Deepgram ${r.status}: ${text.slice(0, 200)}`);
  }
  const data = await r.json();
  const transcript = data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
  return transcript.trim();
}

let transcribeQueue = Promise.resolve('');
function enqueueTranscribe(wavBuffer) {
  const cfg = state.transcription;
  transcribeQueue = transcribeQueue.then(async () => transcribeDeepgram(wavBuffer, cfg));
  return transcribeQueue;
}

async function captureRectPng(rect) {
  macScreenPermissionWarn();
  const display = screen.getDisplayNearestPoint({ x: Math.round(rect.x1), y: Math.round(rect.y1) });
  const dsf = display.scaleFactor || 1;
  const thumbW = Math.round(display.bounds.width * dsf);
  const thumbH = Math.round(display.bounds.height * dsf);
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: thumbW, height: thumbH } });
  const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
  if (!source) throw new Error('no screen source available for capture');
  const crop = {
    x: Math.max(0, Math.round((rect.x1 - display.bounds.x) * dsf)),
    y: Math.max(0, Math.round((rect.y1 - display.bounds.y) * dsf)),
    width: Math.max(1, Math.round((rect.x2 - rect.x1) * dsf)),
    height: Math.max(1, Math.round((rect.y2 - rect.y1) * dsf)),
  };
  crop.width = Math.min(crop.width, thumbW - crop.x);
  crop.height = Math.min(crop.height, thumbH - crop.y);
  const png = source.thumbnail.crop(crop).toPNG();
  const tmp = path.join(app.getPath('temp'), `ace-capture-${process.pid}.png`);
  fs.writeFileSync(tmp, png);
  return tmp;
}

let snipMode = false;
let snipPrevVisible = true;
let snipShot = null;

async function grabDisplay(display) {
  const sf = display.scaleFactor || 1;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(display.size.width * sf), height: Math.round(display.size.height * sf) },
  });
  const src = pickSourceForDisplay(sources, display);
  if (!src || !src.thumbnail || src.thumbnail.isEmpty()) throw new Error('no picture of the screen');
  return src.thumbnail;
}

function endSnip() {
  snipMode = false;
  snipShot = null;
  if (selectorWin) { try { selectorWin.close(); } catch {} selectorWin = null; }
  if (snipPrevVisible && win) showWindow(win);
}

function openSnipSelector() {
  if (selectorWin || snipMode) return;
  if (!win) return;
  snipMode = true;
  snipPrevVisible = win.isVisible();
  typeThroughRelease();
  selectionCopyEnd();
  win.hide();
  setTimeout(async () => {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    macScreenPermissionWarn();
    try {
      snipShot = { display, image: await grabDisplay(display) };
    } catch (e) {
      appendLogLine('[snip] capture failed: ' + e.message);
      endSnip();
      return;
    }
    if (!snipMode) { snipShot = null; return; }
    selectorWin = new BrowserWindow({
      x: display.bounds.x, y: display.bounds.y,
      width: display.bounds.width, height: display.bounds.height,
      frame: false, transparent: false, backgroundColor: '#000000',
      alwaysOnTop: true, skipTaskbar: true,
      resizable: false, movable: false, hasShadow: false, fullscreenable: false,
      focusable: !noActivate(), show: false,
      webPreferences: { preload: path.join(__dirname, 'preload-selector.js'), contextIsolation: true, nodeIntegration: false },
    });
    selectorWin.setAlwaysOnTop(true, 'screen-saver');
    try { selectorWin.setContentProtection(state.stealth); } catch {}
    const sel = selectorWin;
    sel.webContents.once('did-finish-load', () => {
      if (sel.isDestroyed() || !snipShot) return;
      try { sel.webContents.send('selector-shot', snipShot.image.toDataURL()); } catch {}
    });
    const showSel = () => { if (!sel.isDestroyed() && !sel.isVisible()) showWindow(sel); };
    const fallback = setTimeout(showSel, 1500);
    const onReady = (e) => {
      if (sel.isDestroyed() || e.sender !== sel.webContents) return;
      ipcMain.removeListener('selector-ready', onReady);
      clearTimeout(fallback);
      showSel();
    };
    ipcMain.on('selector-ready', onReady);
    sel.once('closed', () => { clearTimeout(fallback); ipcMain.removeListener('selector-ready', onReady); });
    sel.loadFile(path.join(__dirname, 'renderer', 'selector.html'));
    const escTaken = noActivate() && snipEscRegister();
    sel.on('closed', () => {
      if (selectorWin === sel) selectorWin = null;
      if (escTaken) { try { globalShortcut.unregister('Escape'); } catch {} }
    });
  }, 150);
}

function snipEscRegister() {
  try {
    if (globalShortcut.isRegistered('Escape')) return false;
    return globalShortcut.register('Escape', () => endSnip());
  } catch { return false; }
}

function pickSourceForDisplay(sources, display) {
  const byId = sources.find(s => s.display_id && String(s.display_id) === String(display.id));
  if (byId) return byId;
  const displays = screen.getAllDisplays();
  const idx = displays.findIndex(d => d.id === display.id);
  return sources[idx] || sources[0];
}

function handleSnipDone(rect) {
  const shot = snipShot;
  try {
    if (!shot) throw new Error('no picture of the screen');
    const img = shot.image;
    const size = img.getSize();
    const kx = size.width / shot.display.size.width, ky = size.height / shot.display.size.height;
    const x = Math.max(0, Math.round(Math.min(rect.x1, rect.x2) * kx));
    const y = Math.max(0, Math.round(Math.min(rect.y1, rect.y2) * ky));
    const w = Math.max(1, Math.min(size.width - x, Math.round(Math.abs(rect.x2 - rect.x1) * kx)));
    const h = Math.max(1, Math.min(size.height - y, Math.round(Math.abs(rect.y2 - rect.y1) * ky)));
    const dataUrl = img.crop({ x, y, width: w, height: h }).toDataURL();
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    if (win && !win.isDestroyed()) win.webContents.send('snip-image', { base64: b64, mime: 'image/png' });
  } catch (e) {
    appendLogLine('[snip] capture failed: ' + e.message);
  }
  endSnip();
}

ipcMain.handle('start-area-snip', () => { openSnipSelector(); return true; });

ipcMain.on('selector-done', (_e, rect) => { handleSnipDone(rect || {}); });

ipcMain.on('selector-cancel', () => endSnip());

const HOTKEY_HANDLERS = {
  toggleVisibility: () => toggleVisible(),
  moveLeft: () => nudge(-MOVE_STEP_X, 0),
  moveRight: () => nudge(MOVE_STEP_X, 0),
  moveUp: () => nudge(0, -MOVE_STEP_Y),
  moveDown: () => nudge(0, MOVE_STEP_Y),
  opacityUp: () => setOpacity((win?.getOpacity() ?? 1) + OPACITY_STEP),
  opacityDown: () => setOpacity((win?.getOpacity() ?? 1) - OPACITY_STEP),
  scrollUp: () => { if (win && !win.isDestroyed()) win.webContents.send('scroll-answer', -1); },
  scrollDown: () => { if (win && !win.isDestroyed()) win.webContents.send('scroll-answer', 1); },
  toggleStealth: () => setStealth(!state.stealth),
  toggleRecording: () => { if (win && state.network.role === 'supporter') win.webContents.send('supporter-toggle-control'); },
  pushToTalk: () => cycleMicModeFromHotkey(),
  closeSticky: () => closeStickyWindow(),
  openSticky: () => openStickyWindow(),
  stickyScrollUp: () => scrollSticky(-1),
  stickyScrollDown: () => scrollSticky(1),
  helpRequest: () => sendHelpRequest(),
  submitPrompt: () => { if (win && !win.isDestroyed()) win.webContents.send('trigger-get-answer'); },
  screenshotToAI: () => { if (win && !win.isDestroyed()) win.webContents.send('trigger-screenshot'); },
  areaSnip: () => openSnipSelector(),
  toggleClickThrough: () => setClickThrough(!state.clickThrough),
  reloadSite: () => { if (win && !win.isDestroyed()) win.webContents.send('reload-site'); },
  clearTranscriptBubble: () => { if (win && !win.isDestroyed()) win.webContents.send('clear-meet-bubble'); },
  stopRemoteControl: () => controlStop('the speaker took it back'),
};

function clickThroughWindows() {
  return [win, stickyWin, infoWin, floatWin, ...liveNotes()].filter((w) => w && !w.isDestroyed());
}
function clickThroughActive() {
  return state.clickThrough;
}
let headerHover = false;
function syncClickThrough() {
  const on = clickThroughActive() || (typeof control !== 'undefined' && control.passing);
  for (const w of clickThroughWindows()) {
    try { w.setIgnoreMouseEvents(on && !(w === win && headerHover), { forward: true }); } catch {}
  }
}
function controlPassThrough(on) {
  if (control.passing === on) return;
  control.passing = on;
  syncClickThrough();
}
function controlPassPulse() {
  if (control.state !== 'on') return;
  controlPassThrough(true);
  if (control.passTimer) clearTimeout(control.passTimer);
  control.passTimer = setTimeout(() => {
    control.passTimer = null;
    if (control.buttons.size && (Date.now() - control.lastInputAt) < 1500) { controlPassPulse(); return; }
    if (control.buttons.size) { appendLogLine('[control] input went quiet with a button held — releasing it so the speaker can click'); controlRelease(); }
    controlPassThrough(false);
  }, 500);
}
function setClickThrough(value) {
  if (state.clickThrough !== !!value) clickTraceLog(`click-through turned ${value ? 'ON' : 'off'}`);
  state.clickThrough = !!value;
  syncClickThrough();
  saveState();
  if (win) win.webContents.send('click-through-changed', state.clickThrough);
}

function enforceClickableSafety() {
  if (clickThroughActive() || control.passing) return;
  for (const w of clickThroughWindows()) {
    try { if (w.isDestroyed && w.isDestroyed()) continue; w.setIgnoreMouseEvents(false, { forward: true }); } catch {}
  }
}
setInterval(enforceClickableSafety, 5000);

ipcMain.handle('click-through-hover', (_e, overHeader) => {
  headerHover = !!overHeader;
  if (!win || win.isDestroyed() || (!clickThroughActive() && !control.passing)) return;
  try { win.setIgnoreMouseEvents(!headerHover, { forward: true }); } catch {}
});

const CLICK_TRACE_FILE = path.join(app.getPath('userData'), 'click-trace.log');
const CLICK_TRACE_MAX = 512 * 1024;
let clickTraceQueue = Promise.resolve();
function clickTraceLog(text) {
  const out = `[${new Date().toISOString()}] ${text}\n`;
  clickTraceQueue = clickTraceQueue.then(async () => {
    try {
      const st = await fs.promises.stat(CLICK_TRACE_FILE).catch(() => null);
      if (st && st.size > CLICK_TRACE_MAX) await fs.promises.rename(CLICK_TRACE_FILE, CLICK_TRACE_FILE + '.old').catch(() => {});
      await fs.promises.appendFile(CLICK_TRACE_FILE, out, 'utf8');
    } catch {}
  });
}
function hwndOf(w) {
  try {
    const b = w.getNativeWindowHandle();
    return b.length >= 8 ? Number(b.readBigUInt64LE(0)) : b.readUInt32LE(0);
  } catch { return 0; }
}
function traceWindowName(w) {
  if (!w) return 'unknown Ace window';
  if (w === win) return 'main';
  if (w === stickyWin) return 'sticky';
  if (w === infoWin) return 'info';
  if (w === floatWin) return 'float button';
  if (w === selectorWin) return 'snip selector';
  if (typeof screenViewerWin !== 'undefined' && w === screenViewerWin) return 'screen viewer';
  if (liveNotes().includes(w)) return 'note';
  let title = '';
  try { title = w.getTitle(); } catch {}
  return `other ("${title}")`;
}
function traceFlags() {
  return `clickThrough=${state.clickThrough} control=${control.state} passing=${control.passing} heldButtons=${control.buttons.size} headerHover=${headerHover} noActivate=${noActivate()}`;
}
const hex = (n) => '0x' + (n >>> 0).toString(16);
let lastPagePressAt = 0;
let lastExpectedTraceAt = 0;
let lastBrowserPressAt = 0;
let lastSlowLogAt = 0, slowLogs = 0;
ipcMain.on('click-trace-seen', (e, p) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  lastPagePressAt = (p && Number(p.at)) || Date.now();
  const late = (p && Number(p.late)) || 0;
  if (late >= 400) clickTraceLog(`LATE: the main page handled a press ${late} ms after it happened (the page was busy). ${traceFlags()}`);
});
let lastNoteLogAt = 0, noteLogs = 0;
ipcMain.on('click-trace-note', (_e, text) => {
  const now = Date.now();
  if (now - lastNoteLogAt > 60000) { lastNoteLogAt = now; noteLogs = 0; }
  if (++noteLogs > 20) return;
  clickTraceLog('page: ' + String(text).slice(0, 300));
});
ipcMain.on('click-trace-slow', (e, text) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const now = Date.now();
  if (now - lastSlowLogAt > 60000) { lastSlowLogAt = now; slowLogs = 0; }
  if (++slowLogs > 20) return;
  clickTraceLog('PAGE BUSY: ' + String(text).slice(0, 1500));
});
function onTracedPress(d) {
  if (!d.ace) return;
  const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && hwndOf(x) === d.ace) || null;
  const name = traceWindowName(w);
  const where = `press at ${d.x},${d.y} over [${name}]`;
  const transparent = !!(d.aceEx & 0x20);
  const disabled = !!(d.aceStyle & 0x08000000);
  const styles = `exStyle=${hex(d.aceEx)} style=${hex(d.aceStyle)}`;
  if (d.under !== d.ace) {
    const went = `went to ${d.underProc || '?'} (pid ${d.underPid}, class ${d.underClass || '?'}, hwnd ${hex(d.under)}, exStyle=${hex(d.underEx)})`;
    const wanted = clickThroughActive() || control.passing;
    if (transparent && wanted) {
      if (Date.now() - lastExpectedTraceAt < 15000) return;
      lastExpectedTraceAt = Date.now();
      clickTraceLog(`${where} passed through ON PURPOSE (${state.clickThrough ? 'click-through is on: ' + ((state.hotkeys && state.hotkeys.toggleClickThrough) || 'Alt+Q') + ' turns it off' : 'the supporter is controlling'}); ${went}; ${traceFlags()}`);
      return;
    }
    if (transparent) {
      clickTraceLog(`LOST: ${where} — the window is click-through but nothing asked for it (stuck style). ${went}; ${styles}; ${traceFlags()}. Re-enabling clicks now.`);
      enforceClickableSafety();
      return;
    }
    clickTraceLog(`LOST: ${where} — another window is on top of it. ${went}; ${styles}; ${traceFlags()}`);
    return;
  }
  if (disabled) {
    clickTraceLog(`LOST: ${where} — the window is DISABLED (a dialog that belongs to it is open, possibly hidden behind it). ${styles}; ${traceFlags()}`);
    return;
  }
  if (w !== win) return;
  if (d.guiFlags & 2) return;
  let cb0 = null;
  try { cb0 = win.getContentBounds(); } catch {}
  const pageGotIt = () => Math.abs(lastPagePressAt - d.at) <= 600;
  setTimeout(async () => {
    if (pageGotIt()) return;
    if (!win || win.isDestroyed()) return;
    let el = 'page did not answer within 1.5 s (renderer busy or hung)';
    try {
      const p = screen.screenToDipPoint ? screen.screenToDipPoint({ x: d.x, y: d.y }) : { x: d.x, y: d.y };
      const cb = cb0 || win.getContentBounds();
      const cx = Math.round(p.x - cb.x), cy = Math.round(p.y - cb.y);
      const js = `(() => {
        const el = document.elementFromPoint(${cx}, ${cy});
        if (!el) return JSON.stringify({ el: null });
        const name = (n) => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\\s+/).join('.') : '');
        const chain = [];
        let region = '';
        for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
          if (chain.length < 5) chain.push(name(n));
          if (!region) {
            const cs = getComputedStyle(n);
            const r = cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region');
            if (r && r !== 'none') region = r;
          }
        }
        const cs = getComputedStyle(el);
        return JSON.stringify({ el: chain.join(' < '), region, pointerEvents: cs.pointerEvents, zIndex: cs.zIndex, position: cs.position, at: [${cx}, ${cy}] });
      })()`;
      const res = await Promise.race([
        win.webContents.executeJavaScript(js, true),
        new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (res) {
        try { if (JSON.parse(res).region === 'drag') return; } catch {}
        el = res;
      }
    } catch (e) { el = 'could not ask the page: ' + e.message; }
    const gui = `guiFlags=${hex(d.guiFlags)}${d.guiFlags & 2 ? ' (IN MOVE/SIZE LOOP)' : ''}${d.guiFlags & 0x14 ? ' (MENU OPEN)' : ''} capture=${hex(d.capture)} moveSize=${hex(d.moveSize)}`;
    const wait = d.at + 4000 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (pageGotIt()) return;
    const browser = !lastBrowserPressAt ? 'not known whether the app handed it to the page'
      : Math.abs(lastBrowserPressAt - d.at) <= 1500
        ? 'the app handed the press to the page, which never reported it'
        : 'the press never reached the page from the app (dropped before the page)';
    clickTraceLog(`LOST: ${where} — the window received it but the page did not; ${browser}. element=${el}; ${gui}; ${styles}; ${traceFlags()}`);
  }, 900);
}
const clickTrace = createClickTrace((m) => clickTraceLog('[helper] ' + m), onTracedPress);

const pageBeat = { at: 0, stalled: false, noPaintSince: 0, noPaintLogged: false, lastErrorAt: 0, errors: 0 };
ipcMain.on('click-trace-beat', (e, b) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const now = Date.now();
  if (pageBeat.stalled) {
    clickTraceLog(`the main page is alive again after ${Math.round((now - pageBeat.at) / 1000)} s without a heartbeat`);
    pageBeat.stalled = false;
  }
  pageBeat.at = now;
  const shown = isMainShown();
  pageBeat.hidden = !!(b && b.hidden);
  pageBeat.nodes = (b && b.nodes) || 0;
  if (shown && b && b.frames === 0) {
    if (!pageBeat.noPaintSince) pageBeat.noPaintSince = now;
    if (!pageBeat.noPaintLogged && now - pageBeat.noPaintSince >= 6000) {
      pageBeat.noPaintLogged = true;
      clickTraceLog(`NOT PAINTING: the main page is running but has drawn no frame for ${Math.round((now - pageBeat.noPaintSince) / 1000)} s while the window is shown (black or stale picture; or the window is fully covered). pageSaysHidden=${pageBeat.hidden} domNodes=${pageBeat.nodes}; ${traceFlags()}`);
    }
  } else {
    if (pageBeat.noPaintLogged) clickTraceLog(`the main page paints again after ${Math.round((now - pageBeat.noPaintSince) / 1000)} s`);
    pageBeat.noPaintSince = 0;
    pageBeat.noPaintLogged = false;
  }
});
ipcMain.on('click-trace-page-error', (e, text) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const now = Date.now();
  if (now - pageBeat.lastErrorAt > 60000) { pageBeat.lastErrorAt = now; pageBeat.errors = 0; }
  if (++pageBeat.errors > 10) return;
  clickTraceLog('page script ' + String(text).slice(0, 700));
});
setInterval(() => {
  if (!win || win.isDestroyed() || !pageBeat.at || pageBeat.stalled) return;
  const quiet = Date.now() - pageBeat.at;
  if (quiet < 7000) return;
  pageBeat.stalled = true;
  clickTraceLog(`PAGE STALLED: no heartbeat from the main page for ${Math.round(quiet / 1000)} s (frozen or very busy). domNodes=${pageBeat.nodes}; ${traceFlags()}`);
}, 3000);
ipcMain.handle('click-trace-get', () => ({ supported: process.platform === 'win32', enabled: state.clickTrace === true }));
ipcMain.handle('click-trace-set', (_e, on) => {
  state.clickTrace = !!on;
  saveState();
  if (process.platform === 'win32') { if (state.clickTrace) clickTrace.start(); else clickTrace.stop(); }
  clickTraceLog(`click trace helper turned ${state.clickTrace ? 'on' : 'off'}`);
  return state.clickTrace;
});
ipcMain.handle('click-trace-reveal', async () => {
  await clickTraceQueue;
  try { require('electron').shell.showItemInFolder(CLICK_TRACE_FILE); } catch {}
  return CLICK_TRACE_FILE;
});

function sendHelpRequest() {
  if (state.network.role !== 'speaker') {
    if (win) win.webContents.send('capture-error', 'Help-me hotkey: only the speaker can send help requests');
    return;
  }
  let count = 0;
  for (const entry of supporterConns.values()) {
    if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
      try {
        entry.ws.send(JSON.stringify({ type: 'help-request', ts: Date.now() }));
        count++;
      } catch {}
    }
  }
  if (win) {
    win.webContents.send('capture-text', `[help request sent to ${count} supporter(s)]`);
  }
}

let wsServer = null;
let wsClient = null;
let wsReconnectTimer = null;
let wsServerHeartbeat = null;
let wsClientHeartbeat = null;
let nextConnId = 1;
const WS_PING_MS = 5000;
const supporterConns = new Map();
let supporterOwnMicMode = 'mute';
let supporterAdmitted = false;
let supporterRefused = '';
const MIC_MODES = ['mute', 'aOnly'];
function nextMicMode(m) { const i = MIC_MODES.indexOf(m); return MIC_MODES[(i + 1) % MIC_MODES.length] || 'aOnly'; }

function supporterListSnapshot() {
  return Array.from(supporterConns.entries()).map(([id, entry]) => ({
    id,
    ip: (entry && entry.ip) || null,
    port: (entry && entry.port) || null,
    micMode: (entry && entry.micMode) || 'aOnly',
  }));
}

function broadcastNetworkStatus() {
  if (!win) return;
  const status = {
    role: state.network.role,
    address: state.network.address,
    bound: !!wsServer,
    connected: wsClient ? wsClient.readyState === WebSocket.OPEN : false,
    supporters: supporterListSnapshot(),
    maxSupporters: state.network.maxSupporters || 5,
    online: { hosting: !!(aceHost && aceHost.ws && aceHost.ws.readyState === WebSocket.OPEN), joined: supporterOnline ? supporterOnline.label : '', error: aceHostError },
  };
  win.webContents.send('network-status', status);
}

function setSupporterMicMode(id, mode) {
  if (!MIC_MODES.includes(mode)) return false;
  const entry = supporterConns.get(id);
  if (!entry) return false;
  if (entry.micMode === mode) return true;
  entry.micMode = mode;
  if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
    try { entry.ws.send(JSON.stringify({ type: 'mic-mode', mode })); } catch {}
  }
  if (win) win.webContents.send('mic-mode-changed', { id, mode, source: 'self' });
  broadcastNetworkStatus();
  return true;
}

function parseAddress(addr) {
  const m = String(addr || '').match(/^([^:]+):(\d+)$/);
  if (!m) return null;
  return { host: m[1], port: parseInt(m[2], 10) };
}

function stopSignalingServer() {
  aceHostStop();
  if (wsServerHeartbeat) { clearInterval(wsServerHeartbeat); wsServerHeartbeat = null; }
  for (const entry of supporterConns.values()) {
    try { entry.ws.send(JSON.stringify({ type: 'reject', reason: 'ended' })); } catch {}
    try { entry.ws.close(4006, 'ended'); } catch {}
  }
  supporterConns.clear();
  if (wsServer) {
    try { wsServer.close(); } catch {}
    wsServer = null;
  }
  broadcastNetworkStatus();
}

function ensureFirewallRule(port, force) {
  if (process.platform !== 'win32') return;
  const exePath = process.execPath;
  const tag = `${exePath}|${port}`;
  const donePort = String(state.network.firewallConfiguredFor || '').split('|').pop();
  if (!force && donePort === String(port)) return;
  const ps1 = path.join(os.tmpdir(), `ace-fw-${Date.now()}.ps1`);
  const script = [
    `$ErrorActionPreference='SilentlyContinue'`,
    `netsh advfirewall firewall delete rule name="Stealth Support" | Out-Null`,
    `netsh advfirewall firewall delete rule name="Stealth Support Port" | Out-Null`,
    `netsh advfirewall firewall delete rule name="Ace" | Out-Null`,
    `netsh advfirewall firewall delete rule name="Ace Port" | Out-Null`,
    `netsh advfirewall firewall add rule name="Ace" dir=in action=allow program="${exePath}" enable=yes profile=any | Out-Null`,
    `netsh advfirewall firewall add rule name="Ace Port" dir=in action=allow protocol=TCP localport=${port} enable=yes profile=any | Out-Null`,
  ].join('\r\n');
  try {
    fs.writeFileSync(ps1, script, 'utf8');
  } catch (e) {
    if (win) win.webContents.send('network-error', 'Firewall: could not write script: ' + e.message);
    return;
  }
  const launch = `Start-Process -Verb RunAs -WindowStyle Hidden -FilePath powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File','${ps1}'`;
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', launch], { windowsHide: true });
    p.on('error', (e) => { if (win) win.webContents.send('network-error', 'Firewall rule failed: ' + e.message); });
    p.on('exit', () => {
      state.network.firewallConfiguredFor = tag;
      saveState();
      if (win) win.webContents.send('capture-text', `[firewall rule ensured for port ${port}]`);
      setTimeout(() => { try { fs.unlinkSync(ps1); } catch {} }, 10000);
    });
  } catch (e) {
    if (win) win.webContents.send('network-error', 'Firewall rule error: ' + e.message);
  }
}

function onSupporterSocket(ws, req) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let ip = (req && req.socket && req.socket.remoteAddress) || '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  const port = (req && req.socket && req.socket.remotePort) || 0;
  const refuse = (reason, code) => {
    try { ws.send(JSON.stringify({ type: 'reject', reason })); } catch {}
    try { ws.close(code, reason); } catch {}
  };
  if (supporterConns.size >= 1) return refuse('capacity', 4002);
  let id = null;
  const admit = () => {
    id = String(nextConnId++);
    const initialMicMode = 'mute';
    supporterConns.set(id, { ws, ip, port, micMode: initialMicMode });
    appendLogLine(`[supporter] #${id} joined from ${ip}`);
    try { ws.send(JSON.stringify({ type: 'hello', id, micMode: initialMicMode })); } catch {}
    try { ws.send(JSON.stringify(remoteControlsState())); } catch {}
    for (const m of chatHistory) {
      if (!m || (m.type !== 'chat-text' && m.type !== 'chat-image')) continue;
      try {
        const payload = m.type === 'chat-text'
          ? { type: 'chat-text', text: m.text, ts: m.ts, fromSupporter: !m.fromMe }
          : { type: 'chat-image', dataUrl: m.dataUrl, ts: m.ts, fromSupporter: !m.fromMe };
        ws.send(JSON.stringify(payload));
      } catch {}
    }
    if (win) win.webContents.send('signaling-in', { connId: id, type: 'opened', ip });
    broadcastNetworkStatus();
  };
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!id) return;
    if (msg && msg.type === 'join') return;
    if (msg && msg.type === 'request-mic-mode') {
      setSupporterMicMode(id, msg.mode);
      return;
    }
    if (msg && msg.type === 'control-request') { controlRequest(id); return; }
    if (msg && msg.type === 'control-release') { if (control.connId === id) controlStop('the supporter let go'); return; }
    if (msg && msg.type === 'ci') { controlInput(id, msg.ev); return; }
    if (msg && msg.type === 'control-set') { remoteControlSet(id, msg); return; }
    if (msg && msg.type === 'remote-submit') {
      const text = typeof msg.text === 'string' ? msg.text.slice(0, 4000) : '';
      if (win) win.webContents.send('remote-submit', { connId: id, mode: msg.mode, text });
      return;
    }
    if (msg && (msg.type === 'chat-text' || msg.type === 'chat-image')) {
      const entry = msg.type === 'chat-text'
        ? { type: 'chat-text', text: String(msg.text || ''), ts: msg.ts || Date.now(), fromId: id, fromMe: false }
        : { type: 'chat-image', dataUrl: String(msg.dataUrl || ''), ts: msg.ts || Date.now(), fromId: id, fromMe: false };
      chatHistory.push(entry);
      if (chatHistory.length > CHAT_HISTORY_MAX) chatHistory.shift();
      if (win) win.webContents.send('supporter-chat-in', entry);
      if (win && !win.isDestroyed() && !isMainShown()) showMain();
      return;
    }
    if (msg && msg.type === 'chat-clear') {
      chatHistory = [];
      pushHistoryToStickyDom();
      if (win) win.webContents.send('chat-clear');
      for (const e2 of supporterConns.values()) {
        if (e2 && e2.ws && e2.ws.readyState === WebSocket.OPEN) {
          try { e2.ws.send(JSON.stringify({ type: 'chat-clear', ts: Date.now() })); } catch {}
        }
      }
      return;
    }
    if (win) win.webContents.send('signaling-in', { connId: id, ...msg });
  });
  ws.on('close', () => {
    if (!id) return;
    const cur = supporterConns.get(id);
    if (cur && cur.ws === ws) supporterConns.delete(id);
    if (control.pending === id) control.pending = null;
    if (control.connId === id) controlStop('the supporter left');
    appendLogLine(`[supporter] #${id} left`);
    if (win) win.webContents.send('signaling-in', { connId: id, type: 'closed' });
    broadcastNetworkStatus();
  });
  ws.on('error', () => {});
  admit();
}

const { EventEmitter } = require('events');
class RelayConn extends EventEmitter {
  constructor(host, c) { super(); this.host = host; this.c = c; this.readyState = WebSocket.OPEN; this.isAlive = true; }
  send(d) {
    if (this.readyState !== WebSocket.OPEN) return;
    aceHostSend(this.host, { t: 'msg', c: this.c, d: typeof d === 'string' ? d : String(d) });
  }
  close(code, reason) {
    if (this.readyState !== WebSocket.OPEN) return;
    aceHostSend(this.host, { t: 'close', c: this.c, code, reason });
    this.gone(code, reason);
  }
  terminate() { this.close(4001, 'closed'); }
  ping() { this.emit('pong'); }
  gone(code, reason) {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close', code || 1000, Buffer.from(String(reason || '')));
  }
}
let aceHost = null;
let aceHostError = '';
function aceHostSend(h, o) {
  if (h && h.ws && h.ws.readyState === WebSocket.OPEN) { try { h.ws.send(JSON.stringify(o)); } catch {} }
}
async function aceHostStart() {
  aceHostStop();
  if (state.network.role !== 'speaker' || !aceOnline.current()) return;
  const h = { sessionId: '', ticket: '', relayUrl: '', ws: null, conns: new Map(), beatTimer: null, retryTimer: null, stopped: false };
  aceHost = h;
  const r = await aceOnline.sessionStart('');
  if (h.stopped) { if (r.ok) aceOnline.sessionEnd(r.sessionId); return; }
  if (!r.ok) {
    aceHostError = r.error;
    appendLogLine('[online] the session could not be published: ' + r.error);
    h.retryTimer = setTimeout(() => { if (aceHost === h) aceHostStart(); }, 30000);
    broadcastNetworkStatus();
    return;
  }
  aceHostError = '';
  Object.assign(h, { sessionId: r.sessionId, ticket: r.ticket, relayUrl: r.relayUrl });
  appendLogLine('[online] session published on ace2me.com');
  aceHostConnect(h);
  h.beatTimer = setInterval(async () => {
    const b = await aceOnline.sessionBeat(h.sessionId);
    if (h.stopped) return;
    if (b.ok && b.ticket) h.ticket = b.ticket;
    if (b.ok && b.ended) {
      appendLogLine('[online] the administrator ended the online session');
      aceHostStop(true);
      if (win && !win.isDestroyed()) win.webContents.send('capture-text', '[the online session was ended on ace2me.com]');
    }
  }, 30000);
}
function aceHostConnect(h) {
  if (h.stopped) return;
  let ws;
  try { ws = new WebSocket(aceOnline.relayUrl(h.relayUrl, 'host', h.ticket)); }
  catch (e) { appendLogLine('[online] relay: ' + e.message); return aceHostRetry(h); }
  h.ws = ws;
  ws.on('open', () => { aceHostError = ''; appendLogLine('[online] connected to the relay'); broadcastNetworkStatus(); });
  ws.on('message', (data) => {
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || m.c == null) return;
    const c = String(m.c);
    if (m.t === 'open') {
      const old = h.conns.get(c); if (old) old.gone(1001, 'reopened');
      const conn = new RelayConn(h, c);
      h.conns.set(c, conn);
      conn.on('close', () => { if (h.conns.get(c) === conn) h.conns.delete(c); });
      const name = String(m.n || '').slice(0, 60);
      onSupporterSocket(conn, { socket: { remoteAddress: name ? `online (${name})` : 'online', remotePort: 0 } });
    } else if (m.t === 'msg') {
      const conn = h.conns.get(c);
      if (conn && typeof m.d === 'string') conn.emit('message', Buffer.from(m.d));
    } else if (m.t === 'close') {
      const conn = h.conns.get(c);
      if (conn) conn.gone(1000, 'left');
    }
  });
  ws.on('close', (code) => {
    if (h.ws === ws) h.ws = null;
    for (const conn of h.conns.values()) conn.gone(1006, 'relay');
    h.conns.clear();
    broadcastNetworkStatus();
    if (h.stopped) return;
    if (code === 4006) { appendLogLine('[online] ended by the administrator'); aceHostStop(true); return; }
    aceHostRetry(h);
  });
  ws.on('error', (e) => { aceHostError = e.message; });
}
function aceHostRetry(h) {
  if (h.stopped || h.retryTimer) return;
  h.retryTimer = setTimeout(async () => {
    h.retryTimer = null;
    if (h.stopped) return;
    const b = await aceOnline.sessionBeat(h.sessionId);
    if (h.stopped) return;
    if (b.ok && b.ended) { aceHostStop(true); return; }
    if (b.ok && b.ticket) h.ticket = b.ticket;
    aceHostConnect(h);
  }, 3000);
}
function aceHostStop(endedThere) {
  const h = aceHost;
  if (!h) return;
  aceHost = null;
  h.stopped = true;
  if (h.beatTimer) clearInterval(h.beatTimer);
  if (h.retryTimer) clearTimeout(h.retryTimer);
  for (const conn of h.conns.values()) conn.close(4006, 'ended');
  h.conns.clear();
  if (h.ws) { try { h.ws.close(1000, 'ended'); } catch {} h.ws = null; }
  if (h.sessionId && !endedThere) aceOnline.sessionEnd(h.sessionId).catch(() => {});
  broadcastNetworkStatus();
}

function startSignalingServer() {
  stopSignalingServer();
  const addr = parseAddress(state.network.address);
  if (!addr) {
    if (win) win.webContents.send('network-error', 'Invalid address: ' + state.network.address);
    return;
  }
  ensureFirewallRule(addr.port, false);
  try {
    wsServer = new WebSocket.Server({ port: addr.port, host: '0.0.0.0' });
  } catch (e) {
    if (win) win.webContents.send('network-error', 'Bind failed: ' + e.message);
    wsServer = null;
    broadcastNetworkStatus();
    return;
  }
  if (wsServerHeartbeat) clearInterval(wsServerHeartbeat);
  wsServerHeartbeat = setInterval(() => {
    if (!wsServer) return;
    wsServer.clients.forEach((c) => {
      if (c.isAlive === false) { try { c.terminate(); } catch {} return; }
      c.isAlive = false;
      try { c.ping(); } catch {}
    });
  }, WS_PING_MS);
  wsServer.on('connection', onSupporterSocket);
  wsServer.on('error', (e) => {
    if (win) win.webContents.send('network-error', 'Server error: ' + e.message);
  });
  aceHostStart();
  broadcastNetworkStatus();
}

function disconnectSignalingClient() {
  supporterJoinSeq++;
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (wsClientHeartbeat) { clearInterval(wsClientHeartbeat); wsClientHeartbeat = null; }
  if (wsClient) {
    wsClient._closedByUs = true;
    try { wsClient.close(); } catch {}
    wsClient = null;
  }
  broadcastNetworkStatus();
}

let supporterOnline = null;
let supporterJoinSeq = 0;
function connectSignalingClient() {
  disconnectSignalingClient();
  if (supporterOnline) {
    const seq = ++supporterJoinSeq;
    const target = supporterOnline;
    aceOnline.join(target.sessionId, target.password).then((r) => {
      if (seq !== supporterJoinSeq || supporterOnline !== target) return;
      if (!r.ok) {
        appendLogLine('[online] join refused: ' + r.error);
        if (PASSWORD_GONE.has(r.error)) aceOnline.forgetSupportPassword();
        const reason = passwordRefusal(r.error, target.typed);
        supporterRefused = reason;
        supporterAdmitted = false;
        if (win) win.webContents.send('join-rejected', { reason });
        return;
      }
      if (target.typed) { aceOnline.saveSupportPassword(target.password); target.typed = false; }
      openSignalingClient(aceOnline.relayUrl(r.relayUrl, 'join', r.ticket));
    });
    return;
  }
  const addr = parseAddress(state.network.address);
  if (!addr) {
    if (win) win.webContents.send('network-error', 'Invalid address: ' + state.network.address);
    return;
  }
  openSignalingClient(`ws://${addr.host}:${addr.port}`);
}
function openSignalingClient(url) {
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    if (win) win.webContents.send('network-error', 'Connect failed: ' + e.message);
    return;
  }
  wsClient = ws;
  supporterRefused = '';
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('open', () => {
    if (win) win.webContents.send('signaling-in', { type: 'opened' });
    broadcastNetworkStatus();
    if (wsClientHeartbeat) clearInterval(wsClientHeartbeat);
    wsClientHeartbeat = setInterval(() => {
      if (wsClient !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.isAlive === false) { try { ws.terminate(); } catch {} return; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }, WS_PING_MS);
  });
  ws.on('message', (data) => {
    ws.isAlive = true;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg && msg.type === 'reject') {
      supporterRefused = String(msg.reason || 'refused');
      if (win) win.webContents.send('join-rejected', { reason: supporterRefused });
      return;
    }
    if (msg && msg.type === 'hello') {
      supporterAdmitted = true;
      supporterOwnMicMode = MIC_MODES.includes(msg.micMode) ? msg.micMode : 'mute';
      if (win) win.webContents.send('mic-mode-changed', { mode: supporterOwnMicMode, source: 'speaker' });
    }
    if (msg && msg.type === 'mirror') {
      if (win) win.webContents.send('mirror-in', msg);
      return;
    }
    if (msg && msg.type === 'remote-submit-result') {
      if (win) win.webContents.send('remote-submit-result', msg);
      return;
    }
    if (msg && msg.type === 'controls') {
      lastRemoteControls = { ...msg, abbr: modelAbbr(providerOfModel(msg.model), msg.model) };
      if (win) win.webContents.send('remote-controls', lastRemoteControls);
      return;
    }
    if (msg && msg.type === 'help-request') {
      if (win) win.webContents.send('help-request-received', msg);
      return;
    }
    if (msg && (msg.type === 'chat-text' || msg.type === 'chat-image')) {
      if (win) win.webContents.send('chat-incoming', { ...msg, ts: msg.ts || Date.now() });
      return;
    }
    if (msg && msg.type === 'chat-clear') {
      if (win) win.webContents.send('chat-clear');
      return;
    }
    if (msg && (msg.type === 'mic-mode' || (msg.type === 'hello' && msg.micMode))) {
      const mode = MIC_MODES.includes(msg.micMode || msg.mode) ? (msg.micMode || msg.mode) : 'aOnly';
      if (mode !== supporterOwnMicMode) {
        supporterOwnMicMode = mode;
        if (win) win.webContents.send('mic-mode-changed', { mode, source: 'speaker' });
      }
    }
    if (win) win.webContents.send('signaling-in', msg);
  });
  ws.on('close', (code, reason) => {
    if (wsClientHeartbeat) { clearInterval(wsClientHeartbeat); wsClientHeartbeat = null; }
    if (win) win.webContents.send('signaling-in', { type: 'closed', code, reason: reason ? reason.toString() : '' });
    if (wsClient === ws) wsClient = null;
    broadcastNetworkStatus();
    if (ws._closedByUs) return;
    if (code === 4000) {
      supporterAdmitted = false;
      if (win) win.webContents.send('kicked-by-speaker');
      return;
    }
    if (supporterRefused || (code >= 4001 && code <= 4006)) {
      if (!supporterRefused && win) win.webContents.send('join-rejected', { reason: 'refused' });
      supporterAdmitted = false;
      return;
    }
    if (!supporterAdmitted) {
      if (win) win.webContents.send('join-rejected', { reason: 'unreachable' });
      return;
    }
    if (state.network.role === 'supporter') {
      wsReconnectTimer = setTimeout(connectSignalingClient, 2000);
    }
  });
  ws.on('error', (e) => {
    if (win) win.webContents.send('network-error', 'WS error: ' + e.message);
  });
  broadcastNetworkStatus();
}

const remoteInput = createRemoteInput((m) => appendLogLine('[control] ' + m), controlBlockedEvent);
const control = { connId: null, state: 'off', keys: new Set(), buttons: new Set(), blocked: '', releaseAt: 0, passing: false, passTimer: null, lastInputAt: 0, pending: null };

const VM_NAMES = [{ re: /vmware|vmplayer|vmrc/i, name: 'VMware', release: 'Ctrl+Alt' },
  { re: /virtualbox/i, name: 'VirtualBox', release: 'the host key (usually right Ctrl)' }];
function controlBlockedEvent(kind, program) {
  if (control.state !== 'on') return;
  if (kind === 'noperm') {
    appendLogLine('[control] macOS has not given Ace the Accessibility permission, so the supporter\'s input cannot be delivered');
    controlStop(MAC_CONTROL_NO_PERMISSION);
    return;
  }
  if (kind === 'unblocked') {
    if (!control.blocked) return;
    appendLogLine('[control] the pointer obeys again');
    control.blocked = '';
  } else {
    const vm = VM_NAMES.find((v) => v.re.test(program));
    control.blocked = vm ? vm.name : (program || 'a program');
    control.blockedRelease = vm ? vm.release : '';
    appendLogLine(`[control] ${control.blocked} has taken the mouse and keyboard: the supporter's input is refused until it is released`);
  }
  controlSendTo(control.connId, { state: 'on', blocked: control.blocked, release: control.blockedRelease });
  controlShow();
}
let sharedDisplayId = '';

function controlSendTo(connId, payload) {
  const entry = connId ? supporterConns.get(connId) : null;
  if (!entry || !entry.ws || entry.ws.readyState !== WebSocket.OPEN) return;
  try { entry.ws.send(JSON.stringify({ type: 'control-state', ...payload })); } catch {}
}
function controlShow() {
  if (win && !win.isDestroyed()) win.webContents.send('control-state', { state: control.state, blocked: control.blocked, release: control.blockedRelease || '', hotkey: (state.hotkeys && state.hotkeys.stopRemoteControl) || '' });
}
function controlRelease() {
  for (const vk of control.keys) remoteInput.send(`K ${vk} 0`);
  for (const b of control.buttons) remoteInput.send(`B ${b} 0`);
  control.keys.clear();
  control.buttons.clear();
}
function controlStop(reason) {
  if (control.state === 'off') return;
  const connId = control.connId;
  controlRelease();
  control.state = 'off';
  control.connId = null;
  control.blocked = '';
  control.pending = null;
  if (control.passTimer) { clearTimeout(control.passTimer); control.passTimer = null; }
  controlPassThrough(false);
  controlSendTo(connId, { state: 'off', reason: reason || '' });
  controlShow();
  appendLogLine(`[control] ended: ${reason || 'stopped'}`);
  setTimeout(() => { if (control.state === 'off') remoteInput.stop(); }, 3000);
}
const MAC_CONTROL_NO_PERMISSION = "The speaker's Mac has not allowed Ace to control the mouse and keyboard. On their Mac: System Settings → Privacy & Security → Accessibility → turn Ace on. If Ace is already on, select it, remove it with −, add Ace again with +, then quit and reopen Ace";
function controlRequest(connId) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') { controlSendTo(connId, { state: 'unsupported', reason: 'Remote control works when the speaker is on Windows or macOS.' }); return; }
  if (process.platform === 'darwin' && !macAccessibilityOk(true)) {
    appendLogLine('[control] the supporter asked for control, but macOS has not given Ace the Accessibility permission');
    controlSendTo(connId, { state: 'unsupported', reason: MAC_CONTROL_NO_PERMISSION + '.' });
    if (win && !win.isDestroyed()) win.webContents.send('control-state', { state: 'off', needPermission: true });
    return;
  }
  if (!sharedDisplayId) {
    control.pending = connId;
    controlSendTo(connId, { state: 'off', reason: 'The speaker is not sharing the screen.' });
    return;
  }
  control.pending = null;
  if (control.connId === connId && control.state === 'on') { controlSendTo(connId, { state: 'on' }); return; }
  if (control.state !== 'off') controlStop('another supporter took over');
  control.connId = connId;
  control.state = 'on';
  remoteInput.start();
  controlSendTo(connId, { state: 'on' });
  controlShow();
  appendLogLine(`[control] supporter #${connId} took control (no prompt)`);
}
function controlPoint(nx, ny) {
  let d = null;
  try { d = screen.getAllDisplays().find((x) => String(x.id) === sharedDisplayId) || screen.getPrimaryDisplay(); } catch { return null; }
  const b = d.bounds;
  const fx = Math.min(1, Math.max(0, Number(nx) || 0));
  const fy = Math.min(1, Math.max(0, Number(ny) || 0));
  const dip = { x: b.x + fx * (b.width - 1), y: b.y + fy * (b.height - 1) };
  let p = dip;
  if (process.platform === 'win32') { try { if (screen.dipToScreenPoint) p = screen.dipToScreenPoint(dip); } catch {} }
  return { x: Math.round(p.x), y: Math.round(p.y) };
}
function controlInput(connId, events) {
  if (control.state !== 'on' || control.connId !== connId || !Array.isArray(events)) return;
  control.lastInputAt = Date.now();
  let mouse = false;
  for (const ev of events.slice(0, 200)) {
    if (!Array.isArray(ev)) continue;
    const kind = ev[0];
    if (kind === 'm' || kind === 'b' || kind === 'w') mouse = true;
    if (kind === 'm' || kind === 'b') {
      const x = kind === 'm' ? ev[1] : ev[3];
      const y = kind === 'm' ? ev[2] : ev[4];
      if (x != null && y != null) {
        const p = controlPoint(x, y);
        if (p) remoteInput.send(`M ${p.x} ${p.y}`);
      }
      if (kind === 'b') {
        const b = ev[1] === 1 || ev[1] === 2 ? ev[1] : 0;
        const down = ev[2] ? 1 : 0;
        if (down) control.buttons.add(b); else control.buttons.delete(b);
        remoteInput.send(`B ${b} ${down}`);
      }
    } else if (kind === 'w') {
      const clamp = (v) => Math.max(-2400, Math.min(2400, Math.round(Number(v) || 0)));
      const dx = clamp(ev[1]), dy = clamp(ev[2]);
      if (dx || dy) remoteInput.send(`W ${dx} ${dy}`);
    } else if (kind === 'k') {
      const vk = vkFor(String(ev[1] || ''));
      if (vk == null) continue;
      const down = ev[2] ? 1 : 0;
      if (down) control.keys.add(vk); else control.keys.delete(vk);
      remoteInput.send(`K ${vk} ${down}`);
    } else if (kind === 't') {
      const text = String(ev[1] || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
      if (text) remoteInput.send(`T ${encodeURIComponent(text)}`);
    } else if (kind === 'r') {
      controlRelease();
    }
  }
  if (mouse) controlPassPulse();
}
ipcMain.handle('control-stop', () => { controlStop('the speaker took it back'); return true; });

function sendSignaling(msg) {
  if (state.network.role === 'speaker') {
    if (msg && msg.type === 'screen') {
      sharedDisplayId = msg.on ? String(msg.display || '') : '';
      if (!msg.on) controlStop('the screen is no longer shared');
      else if (control.pending && control.state !== 'on' && supporterConns.has(control.pending)) {
        const c = control.pending; control.pending = null;
        appendLogLine('[control] screen now shared — resuming the control request that arrived before sharing');
        controlRequest(c);
      }
    }
    const id = msg.connId;
    const entry = id ? supporterConns.get(id) : null;
    if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
      const out = { ...msg };
      delete out.connId;
      try { entry.ws.send(JSON.stringify(out)); } catch {}
    }
  } else if (state.network.role === 'supporter') {
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      try { wsClient.send(JSON.stringify(msg)); } catch {}
    }
  }
}

function startNetwork() {
  if (state.network.role === 'speaker') {
    disconnectSignalingClient();
    startSignalingServer();
  } else if (state.network.role === 'supporter') {
    stopSignalingServer();
    connectSignalingClient();
  }
}

function stopNetwork() {
  stopSignalingServer();
  disconnectSignalingClient();
}

const hotkeyFailures = {};
function registerHotkeys() {
  typeThroughRelease();
  selectionCopyEnd();
  globalShortcut.unregisterAll();
  for (const action of Object.keys(HOTKEY_HANDLERS)) {
    delete hotkeyFailures[action];
    if (action === 'toggleRecording' && state.network.role !== 'supporter') continue;
    const combo = state.hotkeys[action];
    if (!combo) continue;
    try {
      const ok = globalShortcut.register(combo, HOTKEY_HANDLERS[action]);
      if (!ok) hotkeyFailures[action] = 'register failed (in use?)';
    } catch (e) {
      hotkeyFailures[action] = e.message;
    }
  }
  if (win) win.webContents.send('hotkeys-changed', { current: { ...state.hotkeys }, failures: { ...hotkeyFailures } });
}

const UPDATE_CHECK_MS = 60 * 1000;
const AUTO_UPDATE = process.platform === 'win32';
const AUTO_INSTALL_IDLE_MS = 2 * 60 * 1000;
const AUTO_INSTALL_NOTICE_MS = 15 * 1000;
let autoDownloading = false;
let autoIdleSince = 0;
let autoInstallTimer = null;
function sendUpdateNotice(n) {
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) win.webContents.send('update-notice', n);
}
let updateReady = false;
let updateOffer = null;
let updateVersion = '';
let updateDeclined = false;
let updateBusy = false;
let updateCancel = null;
let updateInstallTimer = null;
let updateAsked = false;
let updateQuiet = false;
function canAutoUpdate() {
  return !!autoUpdater && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE;
}
let backgroundCheck = false;
function updaterStatus(s) {
  if (backgroundCheck && (s.state === 'checking' || s.state === 'up-to-date')) return;
  if (backgroundCheck && s.state === 'available' && (updateReady || autoDownloading) && updateVersion === String(s.version || '')) return;
  appendLogLine('[update] ' + s.state + (s.version ? ' v' + s.version : '') + (s.message ? ': ' + s.message : ''));
  if (win && !win.isDestroyed()) win.webContents.send('updater-status', s);
}
function inSession() { return deepgramActive || xaiActive || micDgActive || !!wsServer || recStreams.size > 0; }
function sendUpdateState() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  if (updateOffer) win.webContents.send('update-offer', updateOffer);
  else if (updateBusy) win.webContents.send('updater-status', { state: updateReady ? 'downloaded' : 'resumed', version: updateVersion, busy: true });
}
function setupAutoUpdater() {
  if (!autoUpdater) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = AUTO_UPDATE;
  autoUpdater.logger = null;
  try { autoUpdater.netSession.setProxy({ mode: 'direct' }).catch(() => {}); } catch {}
  try { autoUpdater.setFeedURL({ provider: 'generic', url: aceOnline.updateFeedUrl }); } catch {}
  autoUpdater.on('checking-for-update', () => updaterStatus({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => {
    updaterStatus({ state: 'available', version: info?.version });
    const byHand = updateAsked, quiet = updateQuiet;
    updateAsked = false;
    updateQuiet = false;
    if (updateBusy || updateOffer) return;
    if (AUTO_UPDATE && canAutoUpdate()) {
      if (autoDownloading || (updateReady && updateVersion === String(info?.version || ''))) return;
      autoDownloading = true;
      updateVersion = String(info?.version || '');
      appendLogLine('[update] v' + updateVersion + ' downloading in the background');
      autoUpdater.downloadUpdate().catch(() => {});
      return;
    }
    if (!byHand && (quiet || updateDeclined || inSession())) return;
    updateOffer = { version: String(info?.version || ''), current: app.getVersion(), platform: process.platform };
    sendUpdateState();
  });
  autoUpdater.on('update-not-available', () => { updateAsked = false; updateQuiet = false; updaterStatus({ state: 'up-to-date' }); });
  autoUpdater.on('download-progress', (p) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('updater-status', {
        state: 'downloading', percent: Math.round(p.percent || 0),
        transferred: p.transferred || 0, total: p.total || 0,
      });
    }
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateReady = true;
    autoDownloading = false;
    updaterStatus({ state: 'downloaded', version: info?.version, busy: updateBusy });
    if (!updateBusy) {
      if (AUTO_UPDATE) {
        autoIdleSince = 0;
        state.updatedFrom = app.getVersion();
        saveState();
      }
      return;
    }
    updateInstallTimer = setTimeout(() => {
      updateInstallTimer = null;
      if (installDownloadedUpdate(false)) return;
      updateBusy = false;
      updaterStatus({ state: 'error', message: 'the installer could not be started' });
    }, 1500);
  });
  autoUpdater.on('error', (err, text) => {
    updateAsked = false;
    updateQuiet = false;
    const message = String(err?.message || err).split('\n')[0].slice(0, 300);
    if (updateBusy && String(text || '').startsWith('Cannot check for updates')) {
      appendLogLine('[update] check failed during the download: ' + message);
      return;
    }
    if (updateInstallTimer) {
      appendLogLine('[update] error after the download: ' + message);
      return;
    }
    updateBusy = false;
    autoDownloading = false;
    updaterStatus({ state: 'error', message });
  });
  if (!canAutoUpdate()) return;
  if (AUTO_UPDATE) setInterval(autoInstallWhenIdle, 30 * 1000);
  let retries = 0, retryTimer = null;
  const check = (fresh, quiet) => {
    if (fresh) retries = 0;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (updateBusy) return;
    if (quiet) updateQuiet = true;
    backgroundCheck = !!quiet;
    autoUpdater.checkForUpdates().then(() => { retries = 0; }).catch(() => {
      if (retries >= 5) return;
      retryTimer = setTimeout(() => { retryTimer = null; check(false, quiet); }, 60 * 1000 * ++retries);
    });
  };
  noteUpdatedVersion();
  if (win && !win.isDestroyed()) {
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(() => check(true), 1000));
    else setTimeout(() => check(true), 1000);
    win.webContents.on('did-finish-load', () => setTimeout(sendUpdateState, 300));
  }
  setInterval(() => { if (!updateBusy) check(true, true); }, UPDATE_CHECK_MS);
}

function autoInstallWhenIdle() {
  if (!updateReady || updateBusy || autoInstallTimer) return;
  if (inSession()) { autoIdleSince = 0; return; }
  if (!autoIdleSince) { autoIdleSince = Date.now(); return; }
  if (Date.now() - autoIdleSince < AUTO_INSTALL_IDLE_MS) return;
  appendLogLine('[update] v' + updateVersion + ' installs in ' + AUTO_INSTALL_NOTICE_MS / 1000 + ' s (not in a call)');
  sendUpdateNotice({ state: 'installing-soon', version: updateVersion, seconds: AUTO_INSTALL_NOTICE_MS / 1000 });
  autoInstallTimer = setTimeout(() => {
    autoInstallTimer = null;
    if (inSession()) {
      autoIdleSince = 0;
      appendLogLine('[update] install put off: a call started');
      sendUpdateNotice({ state: 'put-off', version: updateVersion });
      return;
    }
    state.updatedFrom = app.getVersion();
    saveState();
    if (!installDownloadedUpdate(false)) {
      appendLogLine('[update] the installer could not be started; trying again later');
      autoIdleSince = 0;
    }
  }, AUTO_INSTALL_NOTICE_MS);
}
function noteUpdatedVersion() {
  const from = state.updatedFrom;
  if (!from) return;
  delete state.updatedFrom;
  saveState();
  if (from === app.getVersion()) return;
  appendLogLine('[update] updated from v' + from + ' to v' + app.getVersion());
  const send = () => sendUpdateNotice({ state: 'updated', version: app.getVersion(), from });
  if (win && !win.isDestroyed() && win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(send, 1500));
  else setTimeout(send, 1500);
}

function installDownloadedUpdate(silent) {
  if (!autoUpdater || !updateReady) return false;
  if (process.platform === 'linux') app.releaseSingleInstanceLock();
  let started = false;
  try {
    autoUpdater.quitAndInstall(!!silent, true);
    started = process.platform === 'darwin' || autoUpdater.quitAndInstallCalled === true;
  } catch {}
  if (started) {
    return true;
  }
  updateReady = false;
  if (process.platform === 'linux') app.requestSingleInstanceLock({ guardian: false, dev: DEV_RUN });
  return false;
}

ipcMain.handle('update-answer', (_e, accept) => {
  if (!autoUpdater || !updateOffer) return false;
  const offer = updateOffer;
  updateOffer = null;
  if (!accept) { updateDeclined = true; appendLogLine('[update] v' + offer.version + ' put off until the next start'); return true; }
  updateBusy = true;
  updateReady = false;
  updateVersion = offer.version;
  appendLogLine('[update] v' + offer.version + ' accepted');
  try {
    const { CancellationToken } = require('electron-updater');
    updateCancel = new CancellationToken();
    autoUpdater.downloadUpdate(updateCancel).catch(() => {});
  } catch (e) {
    updateBusy = false;
    updateCancel = null;
    updaterStatus({ state: 'error', message: String(e?.message || e).split('\n')[0].slice(0, 300) });
  }
  return true;
});
ipcMain.handle('update-cancel', () => {
  if (!updateBusy) return false;
  if (updateReady && !updateInstallTimer) return false;
  if (updateInstallTimer) { clearTimeout(updateInstallTimer); updateInstallTimer = null; }
  try { if (updateCancel) updateCancel.cancel(); } catch {}
  updateCancel = null;
  updateBusy = false;
  updateDeclined = true;
  appendLogLine('[update] download stopped; asked again at the next start');
  return true;
});

ipcMain.handle('check-for-updates', async () => {
  if (LEGACY_MAC) return { ok: false, message: 'this is the build for older macOS versions; it does not update itself. Download the newest legacy build to update' };
  if (!autoUpdater) return { ok: false, message: 'electron-updater not installed' };
  if (process.env.PORTABLE_EXECUTABLE_FILE) return { ok: false, message: 'this is the portable copy; install Ace with the setup file to get automatic updates' };
  if (!app.isPackaged) return { ok: false, message: 'updates apply to the installed app, not a development run' };
  if (updateBusy) return { ok: false, message: 'an update is being installed' };
  try {
    updateAsked = true;
    backgroundCheck = false;
    const r = await autoUpdater.checkForUpdates();
    return { ok: true, version: r?.updateInfo?.version };
  } catch (e) {
    return { ok: false, message: e.message };
  }
});

ipcMain.handle('install-update-now', () => installDownloadedUpdate(false));

ipcMain.handle('get-app-version', () => app.getVersion());
ipcMain.handle('get-app-info', () => {
  let buildDate = null;
  try {
    const f = app.isPackaged ? app.getPath('exe') : path.join(__dirname, 'main.js');
    buildDate = fs.statSync(f).mtime.toISOString();
  } catch {}
  return { version: app.getVersion(), buildDate };
});

let licenseWin = null;

function retireGuardian() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const dir = app.getPath('userData');
  try { fs.writeFileSync(path.join(dir, 'watchdog-stop'), String(Date.now())); } catch {}
  require('child_process').execFile('taskkill', ['/F', '/IM', 'DevGuardian.exe'], { windowsHide: true }, (err) => {
    if (!err) appendLogLine('[guardian] stopped the guardian an earlier version left running');
    setTimeout(() => {
      for (const name of ['DevGuardian.exe', 'DevGuardian.exe.tmp', 'DevGuardian.ver', 'guardian.js', 'guardian.pid',
        'watchdog-stop', 'icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin']) {
        fs.promises.unlink(path.join(dir, name)).catch(() => {});
      }
    }, 2000);
  });
}

let appIsQuitting = false;
app.on('before-quit', () => {
  appIsQuitting = true;
  try { stopSpeakerWatch(); } catch {}
  try { stopOutsideWatch(); } catch {}
  try { clickTrace.stop(); } catch {}
  try { deepgramActive = false; xaiActive = false; micDgActive = false; clearDeepgramTimers(); clearXaiTimers(); } catch {}
  for (const ws of [deepgramWs, xaiWs, micDgWs]) { try { if (ws) { ws.removeAllListeners(); ws.on('error', () => {}); ws.terminate(); } } catch {} }
  for (const r of recStreams.values()) { try { r.stream.end(); } catch {} }
});
process.on('uncaughtException', (e) => {
  const text = (e && (e.stack || e.message)) || String(e);
  try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [error] uncaught: ${text}\n`); } catch {}
  if (!appIsQuitting) { try { dialog.showErrorBox('Ace', text); } catch {} }
});
process.on('unhandledRejection', (e) => {
  try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [error] unhandled rejection: ${(e && (e.stack || e.message)) || String(e)}\n`); } catch {}
});

function startApp() {
  retireGuardian();
  recoverRecordings();
  startAceCheckins();
  if (process.platform === 'darwin') {
    try { require('electron').systemPreferences.askForMediaAccess('microphone').catch(() => {}); } catch {}
  }
  createWindow();
  createFloatWindow();
  registerHotkeys();
  setupAutoUpdater();
  if (state.vscode && state.vscode.enabled) vscodeBridge.start(getVscodeConfig().port);
}

const vscodeBridge = createVscodeBridge({
  log: appendLogLine,
  onStatus: (s) => { if (win && !win.isDestroyed()) win.webContents.send('vscode-status', s); },
  onEvent: (e) => { if (win && !win.isDestroyed()) win.webContents.send('vscode-event', e); },
});
function getVscodeConfig() {
  const v = state.vscode || {};
  const port = Number(v.port);
  return { enabled: v.enabled !== false, port: port >= 1024 && port <= 65535 ? Math.floor(port) : 2010 };
}
ipcMain.handle('get-vscode-config', () => getVscodeConfig());
ipcMain.handle('set-vscode-config', (_e, cfg) => {
  const next = { ...getVscodeConfig(), ...(cfg || {}) };
  state.vscode = { enabled: next.enabled !== false, port: Number(next.port) || 2010 };
  const now = getVscodeConfig();
  saveState();
  if (now.enabled) vscodeBridge.start(now.port); else vscodeBridge.stop();
  return now;
});
ipcMain.handle('get-vscode-status', () => vscodeBridge.status());

function openLicenseWindow(first) {
  licenseWin = new BrowserWindow({
    width: 460,
    height: 330,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    title: 'Ace',
    webPreferences: {
      preload: path.join(__dirname, 'preload-license.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  licenseWin.setMenuBarVisibility(false);
  try { licenseWin.setContentProtection(true); } catch {}
  licenseWin.loadFile(path.join(__dirname, 'renderer', 'license.html'));
  const showLicense = () => { if (licenseWin && !licenseWin.isDestroyed() && !licenseWin.isVisible()) licenseWin.show(); };
  licenseWin.once('ready-to-show', showLicense);
  licenseWin.webContents.once('did-finish-load', () => setTimeout(showLicense, 100));
  let poll = null;
  licenseWin.on('closed', () => { licenseWin = null; if (poll) clearTimeout(poll); });

  let info = first;
  const view = (r) => ({ state: r.status, mac: r.mac || aceOnline.formatMac(aceOnline.primaryMac()), message: r.message || '', error: r.error || '', reason: r.reason || '', platform: aceOnline.PLATFORM });
  const tell = () => { if (licenseWin && !licenseWin.isDestroyed()) licenseWin.webContents.send('license-state', view(info)); };
  const check = async () => {
    poll = null;
    info = await aceOnline.hello(app.getVersion());
    if (info.status === 'approved') {
      appendLogLine('[ace2me] approved' + (info.offline ? ' (kept approval, ace2me.com not reachable)' : ''));
      if (licenseWin && !licenseWin.isDestroyed()) { licenseWin.removeAllListeners('closed'); licenseWin.close(); licenseWin = null; }
      applyBuiltinKeys();
      startApp();
      return info;
    }
    tell();
    if (licenseWin && !licenseWin.isDestroyed()) poll = setTimeout(check, 10000);
    return info;
  };
  poll = setTimeout(check, 10000);

  ipcMain.removeHandler('license-info');
  ipcMain.removeHandler('license-check');
  ipcMain.removeHandler('license-copy-mac');
  ipcMain.removeHandler('license-quit');
  ipcMain.handle('license-info', () => view(info));
  ipcMain.handle('license-check', async () => { if (poll) clearTimeout(poll); return view(await check()); });
  ipcMain.handle('license-copy-mac', () => clipboard.writeText(view(info).mac));
  ipcMain.handle('license-quit', () => app.quit());
}

let aceCheckinTimer = null;
function startAceCheckins() {
  if (aceCheckinTimer) return;
  const tick = async () => {
    let r;
    try { r = await aceOnline.hello(app.getVersion()); } catch (e) { r = { status: 'offline', error: e.message }; }
    if (r.status === 'approved') {
      aceCheckinTimer = setTimeout(tick, Math.max(30, Number(r.checkEverySec) || 60) * 1000);
      if (r.offline) appendLogLine('[ace2me] no answer from ace2me.com (' + r.error + '); working on the approval from ' + new Date(r.at).toLocaleString());
      try { applyBuiltinKeys(); } catch (e) { appendLogLine('[ace2me] keys: ' + (e.message || e)); }
      return;
    }
    const why = r.status === 'terminated'
      ? (r.message || 'This computer was turned off for Ace by the administrator.')
      : r.status === 'pending'
        ? 'This computer is no longer approved for Ace. Ask the administrator to approve it again.'
        : 'Ace could not reach ace2me.com for 24 hours. Connect to the internet and start Ace again.';
    aceShutdown(why);
  };
  aceCheckinTimer = setTimeout(tick, 60 * 1000);
}
function aceShutdown(why) {
  try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [ace2me] closing: ${why}
`); } catch {}
  try { aceHostStop(); } catch {}
  try { disconnectSignalingClient(); } catch {}
  try { stopSignalingServer(); } catch {}
  try { deepgramActive = false; xaiActive = false; micDgActive = false; clearDeepgramTimers(); clearXaiTimers(); } catch {}
  forgetOnlineKeys();
  saveState();
  try { for (const w of BrowserWindow.getAllWindows()) w.hide(); } catch {}
  try { dialog.showMessageBoxSync({ type: 'warning', title: 'Ace', message: why, buttons: ['Close'] }); } catch {}
  appIsQuitting = true;
  app.exit(0);
}

function showRunningApp() {
  if (licenseWin && !licenseWin.isDestroyed()) {
    if (licenseWin.isMinimized()) licenseWin.restore();
    licenseWin.show();
    licenseWin.focus();
    return;
  }
  if (!win || win.isDestroyed()) return;
  const hidden = !win.isVisible();
  if (win.isMinimized()) win.restore();
  if (hidden) showMain(); else if (!noActivate()) { try { win.focus(); } catch {} }
  raiseFloat();
}
app.on('second-instance', (_e, _argv, _cwd, data) => {
  if (data && data.guardian) {
    claimAppPid();
    appendLogLine('[instance] a start by the guardian was turned away');
    return;
  }
  if (data && data.dev && app.isPackaged) {
    appendLogLine('[instance] a development run was turned away');
    return;
  }
  appendLogLine('[instance] a second start was turned away; the running app is shown');
  showRunningApp();
});

app.whenReady().then(async () => {
  aceOnline.init(app.getPath('userData'), require('electron'));
  const r = await aceOnline.hello(app.getVersion());
  appendLogLine('[ace2me] ' + r.status + (r.offline ? ' (kept approval: ' + r.error + ')' : r.error ? ': ' + r.error : ''));
  if (r.status === 'approved') { applyBuiltinKeys(); startApp(); }
  else openLicenseWindow(r);
});

ipcMain.handle('set-opacity', (_e, value) => setOpacity(value));
ipcMain.handle('get-opacity', () => (LINUX_CSS_OPACITY ? (state.opacity ?? 1) : (win?.getOpacity() ?? 1)));
let macSysProc = null;
function macSystemAudioHelperPath() {
  return path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, 'mac-audio', 'build'), app.isPackaged ? 'mac-audio' : '', 'system-audio');
}
function stopMacSystemAudio() {
  const p = macSysProc;
  macSysProc = null;
  if (!p) return;
  try { p.stdin.end(); } catch {}
  setTimeout(() => { try { p.kill(); } catch {} }, 500);
}
ipcMain.handle('mac-system-audio-start', () => {
  if (process.platform !== 'darwin') return { ok: false, error: 'not macOS' };
  if (parseInt(os.release(), 10) < 22) return { ok: false, old: true, error: 'macOS 13 or newer is needed for built-in call-audio capture' };
  const bin = macSystemAudioHelperPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'system-audio helper is missing from this build' };
  stopMacSystemAudio();
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    let p;
    try { p = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return done({ ok: false, error: e.message }); }
    macSysProc = p;
    p.stderr.on('data', (d) => {
      const s = d.toString().trim();
      if (s) appendLogLine('[mac-audio] ' + s);
      if (/^started/m.test(s)) done({ ok: true });
      else if (/error/i.test(s)) done({ ok: false, error: s.replace(/^error:\s*/i, '') });
    });
    p.stdout.on('data', (chunk) => { if (win && !win.isDestroyed()) win.webContents.send('mac-system-audio-chunk', chunk); });
    p.on('exit', (code) => {
      if (macSysProc === p) macSysProc = null;
      done({ ok: false, error: 'system-audio helper exited (' + code + ')' });
      if (win && !win.isDestroyed()) win.webContents.send('mac-system-audio-ended', code);
    });
    p.on('error', (e) => done({ ok: false, error: e.message }));
    setTimeout(() => done({ ok: false, error: 'system-audio helper did not start (permission not granted?)' }), 8000);
  });
});
ipcMain.handle('mac-system-audio-stop', () => { stopMacSystemAudio(); });

function macAccessibilityOk(prompt) {
  if (process.platform !== 'darwin') return true;
  try { return require('electron').systemPreferences.isTrustedAccessibilityClient(!!prompt); } catch { return true; }
}
const MAC_ACCESSIBILITY_HINT = 'macOS needs the Accessibility permission for this: System Settings → Privacy & Security → Accessibility → enable Ace, then try again.';

ipcMain.handle('relaunch-app', () => {
  app.releaseSingleInstanceLock();
  app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--by-guardian') });
  app.exit(0);
});

ipcMain.handle('run-diagnostics', async () => {
  const sp = require('electron').systemPreferences;
  const mac = process.platform === 'darwin';
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push({ name, ok, detail: detail || '', fix: ok ? '' : (fix || '') });
  const keys = getBuiltinKeys();
  const dgKey = keys.deepgram || (state.transcription && state.transcription.deepgramApiKey);
  add('Deepgram key (transcription)', !!dgKey, keys.deepgram ? 'from ace2me.com' : (dgKey ? 'saved' : 'missing'), 'Set the Deepgram key on ace2me.com (Ace app → Settings).');
  const ap = getAnswerProvider();
  add(`${ap.label} key (answers)`, !!getAnswerApiKey(ap.id), getAnswerApiKey(ap.id) ? 'set' : 'missing', 'Set the key on ace2me.com (Ace app → Settings), or pick a provider that has a key.');
  if (mac) {
    const micSt = (() => { try { return sp.getMediaAccessStatus('microphone'); } catch { return 'unknown'; } })();
    add('Microphone permission', micSt === 'granted', micSt, 'System Settings → Privacy & Security → Microphone → enable Ace.');
    const scrSt = (() => { try { return sp.getMediaAccessStatus('screen'); } catch { return 'unknown'; } })();
    add('Screen & System Audio Recording permission (call audio, screen capture)', scrSt === 'granted', scrSt, 'System Settings → Privacy & Security → Screen & System Audio Recording → enable Ace, then Quit & reopen the app. If it is already enabled but still shows denied, remove the app from that list with − and add it again.');
    const helper = macSystemAudioHelperPath();
    add('System-audio helper present', fs.existsSync(helper), fs.existsSync(helper) ? helper : 'not in this build', 'This build has no system-audio helper; use a build from GitHub Actions (macOS runner).');
    add('Accessibility permission (typing / paste into other apps)', macAccessibilityOk(false), macAccessibilityOk(false) ? 'granted' : 'not granted', MAC_ACCESSIBILITY_HINT + ' Then Quit & reopen the app. If it is already enabled but still shows not granted, remove the app from that list with − and add it again.');
    let osOk = true; try { osOk = parseInt(require('os').release().split('.')[0], 10) >= 22; } catch {}
    add('macOS 13 or newer (system audio)', osOk, 'Darwin ' + require('os').release(), 'macOS 12 and older cannot give apps the call audio: install BlackHole 2ch (free), make a Multi-Output Device of your speakers + BlackHole in Audio MIDI Setup and pick it as the output; Ace then records the call from BlackHole.');
  }
  const has = (cmd) => { try { require('child_process').execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; } };
  if (process.platform === 'linux') {
    const typing = has('xdotool') || has('wtype') || has('ydotool');
    add('Typing tool (Write-to-IDE / paste): xdotool, wtype or ydotool', typing, typing ? 'installed' : 'none installed', 'Click "Install missing tools" below.');
  }
  { const cur = aceOnline.current(); add('Approved on ace2me.com', !!cur, cur ? (cur.offline ? 'kept approval, no answer now' : 'yes') : 'no', 'Ask the administrator to approve this computer.'); }
  return { platform: process.platform, macRestartHint: mac, checks, canInstallTools: process.platform === 'linux' && (has('apt-get') || has('dnf') || has('pacman')) && has('pkexec') };
});

ipcMain.handle('install-linux-tools', () => new Promise((resolve) => {
  if (process.platform !== 'linux') return resolve({ ok: false, error: 'Linux only' });
  const has = (cmd) => { try { require('child_process').execFileSync('which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; } };
  let cmd;
  if (has('apt-get')) cmd = 'apt-get update && apt-get install -y xdotool wtype';
  else if (has('dnf')) cmd = 'dnf install -y xdotool wtype';
  else if (has('pacman')) cmd = 'pacman -Sy --noconfirm xdotool wtype';
  else return resolve({ ok: false, error: 'No supported package manager found (apt, dnf or pacman).' });
  const p = spawn('pkexec', ['sh', '-c', cmd]);
  let err = '';
  p.stderr.on('data', (d) => { err += d.toString(); });
  p.on('error', (e) => resolve({ ok: false, error: e.message }));
  p.on('exit', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: code === 126 || code === 127 ? 'Cancelled.' : ('Install failed: ' + err.slice(-300)) }));
}));
app.on('will-quit', () => stopMacSystemAudio());

function macScreenPermissionWarn() {
  if (process.platform !== 'darwin') return true;
  let st = 'unknown';
  try { st = require('electron').systemPreferences.getMediaAccessStatus('screen'); } catch {}
  if (st === 'granted') return true;
  if (win && !win.isDestroyed()) win.webContents.send('capture-error',
    'Screen capture needs the Screen & System Audio Recording permission: System Settings → Privacy & Security → Screen & System Audio Recording → enable Ace, then Quit & reopen the app (Settings → Check).');
  return false;
}

ipcMain.handle('get-mic-permission', () => {
  if (process.platform !== 'darwin') return 'granted';
  try { return require('electron').systemPreferences.getMediaAccessStatus('microphone'); } catch { return 'unknown'; }
});
ipcMain.handle('request-mic-permission', async () => {
  if (process.platform !== 'darwin') return true;
  try { return await require('electron').systemPreferences.askForMediaAccess('microphone'); } catch { return false; }
});
ipcMain.handle('get-platform-caps', () => ({
  platform: process.platform,
  stealth: process.platform !== 'linux',
  stealthNote: process.platform === 'darwin'
    ? 'On macOS, apps that capture with ScreenCaptureKit (recent Zoom/Teams) may still see this window — hide it (Ctrl+Alt+H) to be sure.'
    : (process.platform === 'linux' ? 'Not available on Linux: no desktop API can hide a window from screen capture. Hide the window (Ctrl+Alt+H) while sharing.' : ''),
  clickThrough: process.platform !== 'linux' || LINUX_X11_SESSION,
}));
ipcMain.handle('set-stealth', (_e, value) => setStealth(value));
ipcMain.handle('get-stealth', () => state.stealth);
ipcMain.handle('set-click-through', (_e, value) => setClickThrough(value));
ipcMain.handle('get-click-through', () => state.clickThrough);
ipcMain.handle('hide', () => hideMain());
ipcMain.handle('quit', () => quitWhenIdle());
let screenPermissionShown = false;
function macNoScreenSources() {
  if (process.platform !== 'darwin' || screenPermissionShown) return;
  screenPermissionShown = true;
  if (win && !win.isDestroyed()) win.webContents.send('capture-error',
    'macOS gives Ace no screen to capture: allow Ace under Privacy & Security → Screen Recording (opening it now), then quit and reopen Ace. If Ace is already ticked, remove it with − and add it again.');
  require('electron').shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture').catch(() => {});
}
function sourceForDisplay(sources, id) {
  if (!sources || !id) return null;
  return sources.find((s) => String(s.display_id) === String(id)) || null;
}
function pickRecordSource(sources) {
  if (!sources || !sources.length) return null;
  const chosen = String((state.transcription && state.transcription.recordDisplay) || '');
  let main = '';
  try { main = String(screen.getPrimaryDisplay().id); } catch {}
  return sourceForDisplay(sources, chosen) || sourceForDisplay(sources, main) || sources[0];
}
let captureDisplayOverride = '';
ipcMain.handle('set-capture-display', (_e, id) => {
  captureDisplayOverride = id ? String(id) : '';
  return true;
});

const SCREEN_VIEWER_NAME = 'aceScreenViewer';
let screenViewerWin = null;
function screenViewerOptions() {
  const saved = state.screenViewer;
  let b = null;
  if (saved && saved.width >= 480 && saved.height >= 320 && typeof saved.x === 'number') b = onScreenBounds(saved);
  if (!b) {
    let wa = null;
    try { wa = (win && !win.isDestroyed() ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay()).workArea; } catch {}
    wa = wa || { x: 0, y: 0, width: 1280, height: 800 };
    const w = Math.round(wa.width * 0.72), h = Math.round(wa.height * 0.8);
    b = { x: wa.x + Math.round((wa.width - w) / 2), y: wa.y + Math.round((wa.height - h) / 2), width: w, height: h };
  }
  return {
    ...b,
    minWidth: 480, minHeight: 320,
    title: "Speaker's screen — Ace",
    backgroundColor: '#0b0d12',
    frame: true, autoHideMenuBar: true,
    resizable: true, maximizable: true, minimizable: true, fullscreenable: true,
    alwaysOnTop: false, skipTaskbar: false, focusable: true, show: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
  };
}
function setupScreenViewer(child) {
  if (screenViewerWin && screenViewerWin !== child && !screenViewerWin.isDestroyed()) { try { screenViewerWin.close(); } catch {} }
  screenViewerWin = child;
  try { child.setMenu(null); } catch {}
  try { child.setContentProtection(!!state.stealth); } catch {}
  if (state.screenViewer && state.screenViewer.maximized) { try { child.maximize(); } catch {} }
  let t = null;
  const remember = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (child.isDestroyed() || child.isMinimized() || child.isFullScreen()) return;
      const nb = child.getNormalBounds();
      state.screenViewer = { x: nb.x, y: nb.y, width: nb.width, height: nb.height, maximized: child.isMaximized() };
      saveState();
    }, 400);
  };
  for (const ev of ['move', 'resize', 'maximize', 'unmaximize']) child.on(ev, remember);
  child.on('closed', () => { clearTimeout(t); if (screenViewerWin === child) screenViewerWin = null; });
}
function recordableDisplays() {
  if (process.platform === 'linux') return [];
  let all = [], mainId = null;
  try { all = screen.getAllDisplays(); mainId = screen.getPrimaryDisplay().id; } catch { return []; }
  return all.slice()
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    .map((d, i) => {
      const w = Math.round(d.size.width * (d.scaleFactor || 1));
      const h = Math.round(d.size.height * (d.scaleFactor || 1));
      const name = d.label ? `: ${d.label}` : '';
      return { id: String(d.id), label: `Display ${i + 1}${name}, ${w}\u00d7${h}${d.id === mainId ? ' (main)' : ''}`, main: d.id === mainId };
    });
}
ipcMain.handle('list-displays', () => recordableDisplays());
const thumbsCache = new Map();
ipcMain.handle('display-thumbnails', async (_e, opts) => {
  const width = Math.max(64, Math.min(480, parseInt(opts && opts.width, 10) || 320));
  const hit = thumbsCache.get(width);
  if (hit && hit.pending) return hit.pending;
  if (hit && Date.now() - hit.at < 3000) return hit.list;
  const pending = desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height: Math.round(width * 0.625) }, fetchWindowIcons: false })
    .then((sources) => sources
      .filter((s) => s.display_id && s.thumbnail && !s.thumbnail.isEmpty())
      .map((s) => ({ id: String(s.display_id), src: 'data:image/jpeg;base64,' + s.thumbnail.toJPEG(68).toString('base64') })))
    .catch(() => []);
  thumbsCache.set(width, { pending });
  const list = await pending;
  thumbsCache.set(width, { at: Date.now(), list });
  return list;
});
let screenSourcesCache = null;
let screenSourcesPending = null;
let screenSourcesGen = 0;
const SCREEN_SOURCES_TTL_MS = 10 * 60 * 1000;
function dropScreenSources() { screenSourcesCache = null; screenSourcesGen++; }
function screenSources() {
  const cacheable = process.platform === 'win32';
  if (cacheable && screenSourcesCache && Date.now() - screenSourcesCache.at < SCREEN_SOURCES_TTL_MS) return Promise.resolve(screenSourcesCache.list);
  if (!screenSourcesPending) {
    const gen = screenSourcesGen;
    screenSourcesPending = desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
      .then((list) => { if (cacheable && list.length && gen === screenSourcesGen) screenSourcesCache = { at: Date.now(), list }; return list; })
      .finally(() => { screenSourcesPending = null; });
  }
  return screenSourcesPending;
}
let displayEventsBound = false;
function bindDisplayEvents() {
  if (displayEventsBound) return;
  displayEventsBound = true;
  const tell = () => { if (win && !win.isDestroyed()) win.webContents.send('displays-changed'); };
  for (const ev of ['display-added', 'display-removed']) {
    try { screen.on(ev, tell); } catch {}
  }
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) {
    try { screen.on(ev, dropScreenSources); } catch {}
  }
}
ipcMain.handle('get-screen-permission', () => {
  if (process.platform !== 'darwin') return 'granted';
  try { return require('electron').systemPreferences.getMediaAccessStatus('screen'); } catch { return 'unknown'; }
});
ipcMain.handle('get-desktop-source-id', async (_e, displayId) => {
  macScreenPermissionWarn();
  try {
    const sources = await screenSources();
    if (!sources[0]) macNoScreenSources();
    const src = sourceForDisplay(sources, displayId) || pickRecordSource(sources);
    return src ? src.id : null;
  } catch {
    macNoScreenSources();
    return null;
  }
});

ipcMain.handle('get-cursor-display-index', () => {
  try {
    const point   = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    const sorted  = screen.getAllDisplays()
      .slice()
      .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
    const idx = sorted.findIndex((d) => d.id === display.id);
    return idx >= 0 ? idx : 0;
  } catch { return 0; }
});

ipcMain.handle('get-cursor-display-id', () => {
  try { return String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id); }
  catch { return ''; }
});

ipcMain.handle('capture-display-image', async (_e, displayId) => {
  try {
    const all = screen.getAllDisplays();
    const d = all.find((x) => String(x.id) === String(displayId))
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const sf = d.scaleFactor || 1;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) },
    });
    const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
    if (!src || !src.thumbnail || src.thumbnail.isEmpty()) return null;
    return 'data:image/jpeg;base64,' + src.thumbnail.toJPEG(92).toString('base64');
  } catch (e) { appendLogLine('[screenshot] capture failed: ' + e.message); return null; }
});

ipcMain.handle('get-all-screen-source-ids', async () => {
  try {
    const sources = await screenSources();
    return sources
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      .map((s) => s.id);
  } catch { return []; }
});

ipcMain.handle('get-cursor-screen-source-id', async () => {
  const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
  return sources.map((s) => ({ id: s.id, name: s.name, display_id: s.display_id }));
});

ipcMain.handle('get-transcription-config', () => ({
  ...state.transcription,
  deepgramApiKey: keyShown(state.transcription.deepgramApiKey),
  xaiApiKey: keyShown(state.transcription.xaiApiKey),
}));
ipcMain.handle('set-transcription-config', (_e, cfg) => {
  const { deepgramApiKey, xaiApiKey, ...rest } = (cfg && typeof cfg === 'object') ? cfg : {};
  state.transcription = { ...state.transcription, ...rest };
  applyBuiltinKeys();
  saveState();
});

const MEETING_TYPES = {
  recruiter_screen:   { kind: 'hiring', label: 'Recruiter / HR screen' },
  technical_interview:{ kind: 'hiring', label: 'Technical interview' },
  live_coding:        { kind: 'hiring', label: 'Live coding / system design' },
  leader_round:       { kind: 'hiring', label: 'CTO / CEO / founder round' },
  ai_interview:       { kind: 'hiring', label: 'AI interview' },
  standup:            { kind: 'team',   label: 'Standup / status update' },
  sprint:             { kind: 'team',   label: 'Sprint review & planning' },
  discussion:         { kind: 'team',   label: '1:1 / technical discussion' },
};
const LEGACY_MEETING_TYPES = {
  intro: 'recruiter_screen', hr: 'recruiter_screen', technical: 'technical_interview', ceo: 'leader_round',
  stakeholder_update: 'standup',
  sprint_review: 'sprint', sprint_planning: 'sprint',
  one_on_one: 'discussion', design_review: 'discussion',
};
function normalizeMeetingType(t) {
  t = String(t || '');
  if (MEETING_TYPES[t]) return t;
  return LEGACY_MEETING_TYPES[t] || 'recruiter_screen';
}

function getMeetingConfig() {
  const m = state.meeting || {};
  const type = normalizeMeetingType(m.type || m.hiringType);
  return { kind: MEETING_TYPES[type].kind, type };
}
function speakerNamesOn() { return getMeetingConfig().kind === 'team'; }
ipcMain.handle('get-meeting-config', () => getMeetingConfig());
ipcMain.handle('set-meeting-config', (_e, cfg) => {
  cfg = cfg || {};
  const wasNames = speakerNamesOn();
  const type = normalizeMeetingType(cfg.type || cfg.hiringType || getMeetingConfig().type);
  const changed = getMeetingConfig().type !== type;
  state.meeting = { kind: MEETING_TYPES[type].kind, type };
  if (wasNames !== speakerNamesOn() && (deepgramActive || xaiActive)) {
    if (speakerNamesOn()) startSpeakerWatch(); else stopSpeakerWatch();
  }
  if (changed && applyAutoModels()) emitAnswerConfig();
  saveState();
  schedulePromptCacheWarm();
  return getMeetingConfig();
});
ipcMain.handle('transcribe', async (_e, wavArrayBuffer) => enqueueTranscribe(wavArrayBuffer));

let deepgramActive = false;
let deepgramAuth = null;
let deepgramKeepAlive = null;
let deepgramReconnectTimer = null;
let deepgramReconnectAttempts = 0;

const DG_BYTES_PER_MS = 32;
const DG_BACKLOG_MAX = 20000 * DG_BYTES_PER_MS;
function makeAudioBacklog() {
  return {
    parts: [], bytes: 0,
    push(buf) {
      const n = (buf && (buf.byteLength || buf.length)) || 0;
      if (!n) return;
      this.parts.push(buf);
      this.bytes += n;
      while (this.bytes > DG_BACKLOG_MAX && this.parts.length) {
        const d = this.parts.shift();
        this.bytes -= (d.byteLength || d.length || 0);
      }
    },
    flush(ws) {
      const ms = Math.round(this.bytes / DG_BYTES_PER_MS);
      for (const p of this.parts) { try { ws.send(p); } catch {} }
      this.clear();
      return ms;
    },
    clear() { this.parts = []; this.bytes = 0; },
  };
}
const deepgramBacklog = makeAudioBacklog();
const micDgBacklog = makeAudioBacklog();
const DG_CONNECT_TIMEOUT_MS = 6000;
const DG_RETRY_MS = 5000;
const DG_WATCH_MS = 5000;
const DG_DEAD_MS = 12000;
function watchDeepgramSocket(ws, label) {
  let alive = Date.now();
  const mark = () => { alive = Date.now(); };
  ws.on('pong', mark);
  ws.on('message', mark);
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const quiet = Date.now() - alive;
    if (quiet > DG_DEAD_MS) {
      appendLogLine(`[${label}] no answer for ${Math.round(quiet / 1000)} s — the connection is dead, reconnecting`);
      clearInterval(timer);
      try { ws.terminate(); } catch {}
      return;
    }
    try { ws.ping(); } catch {}
  }, DG_WATCH_MS);
  ws.on('close', () => clearInterval(timer));
}
let deepgramLost = false;
function notifyTranscriptConnection(state) {
  if (win && !win.isDestroyed()) win.webContents.send('transcript-connection', { state });
}

function clearDeepgramTimers() {
  if (deepgramKeepAlive) { clearInterval(deepgramKeepAlive); deepgramKeepAlive = null; }
  if (deepgramReconnectTimer) { clearTimeout(deepgramReconnectTimer); deepgramReconnectTimer = null; }
}

function scheduleDeepgramReconnect() {
  if (!deepgramActive || deepgramReconnectTimer || deepgramWs) return;
  const delay = deepgramReconnectAttempts === 0 ? 0 : DG_RETRY_MS;
  deepgramReconnectAttempts++;
  if (deepgramReconnectAttempts === 1) {
    appendLogLine('[deepgram] connection lost — reconnecting now, then every 5 s until it is back');
    if (!deepgramLost) { deepgramLost = true; notifyTranscriptConnection('lost'); }
  } else if (deepgramReconnectAttempts % 6 === 0) {
    appendLogLine(`[deepgram] still not connected after ${deepgramReconnectAttempts} attempts — retrying every 5 s`);
  }
  deepgramReconnectTimer = setTimeout(() => {
    deepgramReconnectTimer = null;
    if (deepgramActive && !deepgramWs && deepgramAuth) {
      startDeepgramWs(deepgramAuth.apiKey, deepgramAuth.language);
    }
  }, delay);
}

const speakerTracker = createSpeakerTracker({ readName: readTileName, isSelf: isOwnName, signatureDistance });
const voiceNames = createVoiceNames();
let watchWin = null;
let lastSpeechAt = 0;
let lastFramedAt = 0;
let captionTimer = null;
let captionRead = null;
let captionLast = { hash: '', name: null };
const grabs = new Map();
let grabSeq = 0;
const CAPTION_EVERY_MS = 2500;

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

function isOwnName(name) {
  const n = String(name || '').trim().toLowerCase();
  const me = String((activeProfile && activeProfile.name) || (state.profile && state.profile.name) || '').trim().toLowerCase();
  if (/^you\b/.test(n) || /\(you\)/.test(n)) return true;
  if (!me) return false;
  return n === me || n.startsWith(me + ' ') || (me.length >= 6 && editDistance(n, me) <= 2);
}

async function readScreenText(prompt, mime, bytes, maxTokens) {
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  if (!apiKey) return null;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 8000);
  try {
    return await completeChat({
      provider, apiKey, model: getAnswerModel(provider.id), maxTokens, signal: ac.signal,
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + Buffer.from(bytes).toString('base64') } },
      ] }],
    });
  } finally { clearTimeout(t); }
}

async function readTileName(png) {
  const name = await readScreenText('This is the name label from a video-call participant tile, enlarged. Reply with the whole name exactly as written and nothing else. If the label ends in "..." keep the dots. If no name is visible, reply NONE.', 'image/png', png, 60);
  appendLogLine('[speakers] tile label read as: ' + JSON.stringify(name));
  return name;
}

function grabCaptionArea() {
  return new Promise((resolve) => {
    if (!watchWin || watchWin.isDestroyed()) return resolve(null);
    const id = ++grabSeq;
    const timer = setTimeout(() => { grabs.delete(id); resolve(null); }, 3000);
    grabs.set(id, (jpeg) => { clearTimeout(timer); resolve(jpeg); });
    try { watchWin.webContents.send('speaker-watch-grab', { id }); } catch { clearTimeout(timer); grabs.delete(id); resolve(null); }
  });
}

function captionTick() {
  if (captionRead || !watchWin) return;
  const now = Date.now();
  if (now - lastSpeechAt > 4000 || now - lastFramedAt < 2000) return;
  captionRead = (async () => {
    const jpeg = await grabCaptionArea();
    if (!jpeg) return;
    const hash = require('crypto').createHash('sha1').update(jpeg).digest('hex');
    let name = captionLast.name;
    if (hash !== captionLast.hash) {
      name = await readScreenText('This is the lower half of a screen during a video call. If live captions (subtitles) that show who is speaking are visible, reply with only the name shown for the most recent caption, the lowest one. If there are no captions with a speaker name, reply NONE.', 'image/jpeg', jpeg, 60);
      captionLast = { hash, name };
      appendLogLine('[speakers] caption title read as: ' + JSON.stringify(name));
    }
    speakerTracker.observeCaption(now, name);
  })().catch((e) => appendLogLine('[speakers] caption read failed: ' + ((e && e.message) || e)))
    .finally(() => { captionRead = null; });
}

ipcMain.handle('speaker-watch-sources', async () => {
  const sources = await screenSources();
  return sources.map((x, i) => ({ id: x.id, displayId: x.display_id || String(i) }));
});
ipcMain.on('speaker-watch-observe', (e, obs) => {
  if (!watchWin || watchWin.isDestroyed() || e.sender !== watchWin.webContents || !obs) return;
  if (obs.det) lastFramedAt = obs.t;
  speakerTracker.observe(obs.t, obs.det || null, obs.label ? Buffer.from(obs.label) : null, obs.sig || null);
});
ipcMain.on('speaker-watch-log', (_e, line) => appendLogLine('[speakers] ' + line));
ipcMain.on('speaker-watch-grabbed', (_e, r) => {
  const done = r && grabs.get(r.id);
  if (done) { grabs.delete(r.id); done(r.jpeg ? Buffer.from(r.jpeg) : null); }
});

let watchSpeechSentAt = 0;
function tellWatchSpeech() {
  const now = Date.now();
  if (!watchWin || watchWin.isDestroyed() || now - watchSpeechSentAt < 1000) return;
  watchSpeechSentAt = now;
  try { watchWin.webContents.send('speaker-watch-speech', now); } catch {}
}

function startSpeakerWatch() {
  if (!speakerNamesOn()) return;
  if (watchWin && !watchWin.isDestroyed()) return;
  if (!macScreenPermissionWarn()) return;
  speakerTracker.reset();
  captionLast = { hash: '', name: null };
  watchWin = new BrowserWindow({
    width: 320, height: 200, show: false, skipTaskbar: true, focusable: false,
    webPreferences: { preload: path.join(__dirname, 'preload-watch.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const w = watchWin;
  w.webContents.on('render-process-gone', (_e, d) => {
    appendLogLine('[speakers] screen watcher stopped (' + ((d && d.reason) || 'gone') + '); speaker names are off until transcription restarts');
    stopSpeakerWatch();
  });
  w.on('closed', () => { if (watchWin === w) watchWin = null; });
  w.loadFile(path.join(__dirname, 'renderer', 'speaker-watch.html'));
  captionTimer = setInterval(captionTick, CAPTION_EVERY_MS);
}

function stopSpeakerWatch() {
  if (captionTimer) { clearInterval(captionTimer); captionTimer = null; }
  for (const done of grabs.values()) done(null);
  grabs.clear();
  const w = watchWin;
  watchWin = null;
  if (w && !w.isDestroyed()) { try { w.destroy(); } catch {} }
}

let deepgramT0 = 0;

const SCREEN_LAG_MS = 1000;
function transcriptWho(window, isFinal) {
  const w = window && [window[0] + SCREEN_LAG_MS, window[1] + SCREEN_LAG_MS];
  const named = w ? speakerTracker.nameAt(w[0], w[1]) : null;
  return named || (!isFinal && speakerTracker.lastName()) || 'Interviewer';
}

function screenNameAt(t0, t1) {
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  return speakerTracker.nameAt(deepgramT0 + t0 * 1000 + SCREEN_LAG_MS, deepgramT0 + t1 * 1000 + SCREEN_LAG_MS);
}

function parseTranscriptAlternative(alt, window, isFinal) {
  const transcript = String((alt && alt.transcript) || '').trim();
  const words = (alt && alt.words) || [];
  const text = transcript || words.map((w) => w.punctuated_word || w.word || '').join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return { text: '', labeled: '', speaker: 0, turns: [] };
  lastSpeechAt = Date.now();
  tellWatchSpeech();
  if (!speakerNamesOn()) return { text, labeled: 'Interviewer: ' + text, speaker: 0, turns: [{ speaker: 0, who: 'Interviewer', text }] };
  const runs = voiceRuns(words);
  if (!runs.length) {
    const who = transcriptWho(window, isFinal);
    return { text, labeled: who + ': ' + text, speaker: 0, turns: [{ speaker: 0, who, text }] };
  }
  if (!isFinal) {
    const voice = runs[runs.length - 1].voice;
    const screen = window ? speakerTracker.nameAt(window[0] + SCREEN_LAG_MS, window[1] + SCREEN_LAG_MS) : null;
    const who = screen || voiceNames.nameFor(voice) || speakerTracker.lastName() || 'Interviewer';
    return { text, labeled: who + ': ' + text, speaker: voice, turns: [{ speaker: voice, who, text }] };
  }
  const turns = [];
  for (const r of runs) {
    const weight = Math.min(3, Math.max(0.5, r.n / 5));
    const who = voiceNames.resolve(r.voice, screenNameAt(r.t0, r.t1), weight) || 'Interviewer';
    const last = turns[turns.length - 1];
    if (last && last.who === who) last.text += ' ' + r.text;
    else turns.push({ speaker: r.voice, who, text: r.text });
  }
  if (turns.length === 1) turns[0].text = text;
  return { text, labeled: turns.map((t) => t.who + ': ' + t.text).join('\n'), speaker: turns[0].speaker, turns };
}

async function settleSpeakerName(window, isFinal) {
  if (!isFinal || !window || !captionRead || !speakerNamesOn()) return;
  if (speakerTracker.nameAt(window[0] + SCREEN_LAG_MS, window[1] + SCREEN_LAG_MS)) return;
  await Promise.race([captionRead, new Promise((r) => setTimeout(r, 2000))]);
}
let transcriptQueue = Promise.resolve();

function startDeepgramWs(apiKey, language) {
  if (deepgramWs) return;
  const params = new URLSearchParams({
    encoding: 'linear16',
    sample_rate: '16000', channels: '1',
    smart_format: 'true', interim_results: 'true',
    vad_events: 'true', endpointing: '150', no_delay: 'true', utterance_end_ms: '1500',
    punctuate: 'true',
  });
  if (speakerNamesOn()) params.set('diarize', 'true');
  params.set('model', 'nova-2');
  params.set('language', (language && language !== 'auto') ? language : 'en-US');

  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
    headers: { Authorization: `Token ${apiKey}` },
  });
  deepgramWs = ws;
  const startedAt = Date.now();
  const connectTimer = setTimeout(() => {
    if (ws.readyState === WebSocket.CONNECTING) {
      appendLogLine(`[deepgram] no answer after ${DG_CONNECT_TIMEOUT_MS} ms — trying again`);
      try { ws.terminate(); } catch {}
    }
  }, DG_CONNECT_TIMEOUT_MS);
  let handshakeFailed = false;
  let opened = false;
  deepgramWs.on('open', () => {
    clearTimeout(connectTimer);
    if (deepgramWs !== ws) { try { ws.close(); } catch {} return; }
    opened = true;
    const heldMs = deepgramBacklog.flush(ws);
    deepgramT0 = Date.now() - heldMs;
    voiceNames.reset();
    appendLogLine(`[deepgram] connected in ${Date.now() - startedAt} ms` + (heldMs > 200 ? ` (sent ${heldMs} ms of audio held meanwhile)` : ''));
    deepgramReconnectAttempts = 0;
    watchDeepgramSocket(ws, 'deepgram');
    if (deepgramLost) { deepgramLost = false; notifyTranscriptConnection('connected'); }
    if (deepgramKeepAlive) clearInterval(deepgramKeepAlive);
    deepgramKeepAlive = setInterval(() => {
      if (deepgramWs && deepgramWs.readyState === WebSocket.OPEN) {
        try { deepgramWs.send(JSON.stringify({ type: 'KeepAlive' })); } catch {}
      }
    }, 7000);
  });
  deepgramWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'UtteranceEnd') {
        latencyMark('uttEndAt');
        transcriptQueue = transcriptQueue.then(() => {
          if (win && !win.isDestroyed()) win.webContents.send('transcript-utterance-end');
        }).catch(() => {});
        return;
      }
      if (msg.type !== 'Results') return;
      const window = Number.isFinite(msg.start) && Number.isFinite(msg.duration)
        ? [deepgramT0 + msg.start * 1000, deepgramT0 + (msg.start + msg.duration) * 1000] : null;
      lastSpeechAt = Date.now();
      transcriptQueue = transcriptQueue.then(() => settleSpeakerName(window, !!msg.is_final)).then(() => {
        const parsed = parseTranscriptAlternative(msg.channel?.alternatives?.[0], window, !!msg.is_final);
        if (!parsed.text) return;
        if (msg.is_final) {
          sessionLog.push({ ts: Date.now(), kind: 'voice', text: parsed.labeled || parsed.text });
          latencySpeech(window ? window[1] : Date.now());
        }
        if (win && !win.isDestroyed()) {
          win.webContents.send('transcript-live', {
            text: parsed.text,
            labeled: parsed.labeled,
            speaker: parsed.speaker,
            turns: parsed.turns || [],
            isFinal: !!msg.is_final,
          });
          if (msg.is_final && msg.speech_final) {
            latencyMark('pauseAt');
            win.webContents.send('transcript-speech-final');
          }
        }
      }).catch(() => {});
    } catch {}
  });
  deepgramWs.on('unexpected-response', (_req, res) => {
    handshakeFailed = true;
    let body = '';
    res.on('data', (d) => { body += d.toString(); });
    res.on('end', () => {
      let detail = '';
      try { const j = JSON.parse(body); detail = j.err_msg || j.reason || j.message || ''; } catch {}
      const msg = friendlyDeepgramError(res.statusCode, detail);
      appendLogLine(`[deepgram] handshake ${res.statusCode}: ${body.slice(0, 200)}`);
      if (win && !win.isDestroyed()) win.webContents.send('transcript-live-error', msg);
      deepgramActive = false;
      clearDeepgramTimers();
      try { if (deepgramWs) deepgramWs.terminate(); } catch {}
      deepgramWs = null;
    });
  });
  deepgramWs.on('error', (e) => {
    if (handshakeFailed) return;
    if (!opened && deepgramReconnectAttempts > 1 && deepgramReconnectAttempts % 6 !== 0) return;
    appendLogLine('[deepgram] error: ' + e.message);
  });
  deepgramWs.on('close', (code, reason) => {
    clearTimeout(connectTimer);
    if (deepgramWs !== ws) return;
    if (deepgramKeepAlive) { clearInterval(deepgramKeepAlive); deepgramKeepAlive = null; }
    deepgramWs = null;
    if (deepgramActive && opened) appendLogLine(`[deepgram] closed: ${code}${reason && reason.length ? ' ' + reason.toString().slice(0, 160) : ''}`);
    if (deepgramActive && !handshakeFailed) scheduleDeepgramReconnect();
  });
}

function friendlyDeepgramError(status, detail) {
  const tail = detail ? ` — ${detail}` : '';
  switch (status) {
    case 400:
      return `Deepgram rejected the request (400). Try picking a specific language in Settings → Voice.${tail}`;
    case 401:
      return `Deepgram rejected your API key (401). Check the key in Settings → Voice.${tail}`;
    case 402:
    case 403:
      return `Deepgram access denied (${status}) — out of credits or the key lacks permission.${tail}`;
    case 404:
      return `Deepgram endpoint/model not found (404).${tail}`;
    case 429:
      return `Deepgram rate limit / out of credits (429). Try again shortly.${tail}`;
    default:
      return `Deepgram connection failed (${status || 'unknown'}).${tail}`;
  }
}

let xaiWs = null;
let xaiActive = false;
let xaiAuth = null;
let xaiReady = false;
let xaiReconnectTimer = null;
let xaiReconnectAttempts = 0;

function clearXaiTimers() {
  if (xaiReconnectTimer) { clearTimeout(xaiReconnectTimer); xaiReconnectTimer = null; }
}

function scheduleXaiReconnect() {
  if (!xaiActive || xaiReconnectTimer || xaiWs) return;
  const delay = Math.min(5000, 800 * Math.pow(2, xaiReconnectAttempts));
  xaiReconnectAttempts++;
  appendLogLine(`[xai] connection lost — reconnecting in ${delay}ms`);
  xaiReconnectTimer = setTimeout(() => {
    xaiReconnectTimer = null;
    if (xaiActive && !xaiWs && xaiAuth) startXaiWs(xaiAuth.apiKey, xaiAuth.language);
  }, delay);
}

function friendlyXaiError(status, detail) {
  const tail = detail ? ` — ${detail}` : '';
  switch (status) {
    case 400: return `xAI rejected the request (400). Try a specific language in Settings → Voice.${tail}`;
    case 401:
    case 403: return `xAI rejected your API key (${status}). Check the key in Settings → Voice.${tail}`;
    case 429: return `xAI rate limit / quota (429). Try again shortly.${tail}`;
    default:  return `xAI connection failed (${status || 'unknown'}).${tail}`;
  }
}

function startXaiWs(apiKey, language) {
  if (xaiWs) return;
  xaiReady = false;
  const params = new URLSearchParams({
    sample_rate: '16000', encoding: 'pcm',
    interim_results: 'true', endpointing: '300',
  });
  if (language && language !== 'auto') params.set('language', language);

  xaiWs = new WebSocket(`wss://api.x.ai/v1/stt?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  let handshakeFailed = false;
  xaiWs.on('open', () => {
    appendLogLine('[xai] connected');
    xaiReconnectAttempts = 0;
  });
  xaiWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'transcript.created') { xaiReady = true; return; }
      if (msg.type === 'error') {
        const m = msg.message || msg.error || '';
        appendLogLine('[xai] error: ' + m);
        if (win && !win.isDestroyed()) win.webContents.send('transcript-live-error', 'xAI: ' + (m || 'error'));
        return;
      }
      if (msg.type === 'transcript.partial' || msg.type === 'transcript.done') {
        const isFinal = msg.type === 'transcript.done' || !!msg.is_final;
        const parsed = parseTranscriptAlternative({
          transcript: msg.text || msg.transcript,
          words: msg.words || (msg.channel && msg.channel.alternatives && msg.channel.alternatives[0] && msg.channel.alternatives[0].words),
        }, [Date.now() - 4000 - SCREEN_LAG_MS, Date.now() - SCREEN_LAG_MS], isFinal);
        if (parsed.text) {
          if (isFinal) sessionLog.push({ ts: Date.now(), kind: 'voice', text: parsed.labeled || parsed.text });
          if (win && !win.isDestroyed()) {
            win.webContents.send('transcript-live', {
              text: parsed.text,
              labeled: parsed.labeled,
              speaker: parsed.speaker,
              turns: parsed.turns || [],
              isFinal,
            });
          }
        }
        if (msg.speech_final && win && !win.isDestroyed()) win.webContents.send('transcript-utterance-end');
      }
    } catch {}
  });
  xaiWs.on('unexpected-response', (_req, res) => {
    handshakeFailed = true;
    let body = '';
    res.on('data', (d) => { body += d.toString(); });
    res.on('end', () => {
      let detail = '';
      try { const j = JSON.parse(body); detail = j.error || j.message || j.reason || ''; } catch {}
      const msg = friendlyXaiError(res.statusCode, detail);
      appendLogLine(`[xai] handshake ${res.statusCode}: ${body.slice(0, 200)}`);
      if (win && !win.isDestroyed()) win.webContents.send('transcript-live-error', msg);
      xaiActive = false;
      clearXaiTimers();
      try { if (xaiWs) xaiWs.terminate(); } catch {}
      xaiWs = null;
      xaiReady = false;
    });
  });
  xaiWs.on('error', (e) => {
    if (handshakeFailed) return;
    appendLogLine('[xai] error: ' + e.message);
  });
  const thisXaiWs = xaiWs;
  xaiWs.on('close', () => {
    if (xaiWs !== thisXaiWs) return;
    xaiWs = null;
    xaiReady = false;
    if (xaiActive && !handshakeFailed) scheduleXaiReconnect();
  });
}

ipcMain.handle('start-xai-stream', (_e, { language } = {}) => {
  const apiKey = state.transcription.xaiApiKey;
  xaiActive = true;
  startSpeakerWatch();
  xaiAuth = { apiKey, language };
  xaiReconnectAttempts = 0;
  clearXaiTimers();
  startXaiWs(apiKey, language);
});
ipcMain.handle('stop-xai-stream', () => {
  xaiActive = false;
  stopSpeakerWatch();
  clearXaiTimers();
  if (xaiWs) {
    try { xaiWs.send(JSON.stringify({ type: 'audio.done' })); } catch {}
    try { xaiWs.close(); } catch {}
    xaiWs = null;
  }
  xaiReady = false;
});

ipcMain.handle('start-deepgram-stream', (_e, { language } = {}) => {
  const apiKey = state.transcription.deepgramApiKey;
  deepgramActive = true;
  startSpeakerWatch();
  deepgramAuth = { apiKey, language };
  deepgramReconnectAttempts = 0;
  deepgramLost = false;
  clearDeepgramTimers();
  deepgramBacklog.clear();
  startDeepgramWs(apiKey, language);
});
ipcMain.handle('stop-deepgram-stream', () => {
  deepgramActive = false;
  stopSpeakerWatch();
  clearDeepgramTimers();
  deepgramBacklog.clear();
  if (deepgramLost) { deepgramLost = false; notifyTranscriptConnection('stopped'); }
  if (deepgramWs) {
    try { deepgramWs.send(JSON.stringify({ type: 'CloseStream' })); } catch {}
    try { deepgramWs.close(); } catch {}
    deepgramWs = null;
  }
});
ipcMain.on('audio-chunk', (_e, buf) => {
  if (deepgramWs && deepgramWs.readyState === WebSocket.OPEN) deepgramWs.send(buf);
  else if (deepgramActive) deepgramBacklog.push(buf);
  else if (xaiWs && xaiWs.readyState === WebSocket.OPEN && xaiReady) xaiWs.send(buf);
});
ipcMain.on('network-online', () => {
  if (deepgramActive && !deepgramWs && deepgramAuth) {
    if (deepgramReconnectTimer) { clearTimeout(deepgramReconnectTimer); deepgramReconnectTimer = null; }
    appendLogLine('[deepgram] network is back — reconnecting now');
    startDeepgramWs(deepgramAuth.apiKey, deepgramAuth.language);
  }
  if (micDgActive && !micDgWs && micDgAuth) {
    if (micDgRetryTimer) { clearTimeout(micDgRetryTimer); micDgRetryTimer = null; }
    startMicDeepgramWs(micDgAuth.apiKey, micDgAuth.language);
  }
});

let micDgWs = null, micDgActive = false, micDgAuth = null, micDgKeepAlive = null;
let micDgRetryTimer = null, micDgAttempts = 0;
function startMicDeepgramWs(apiKey, language) {
  if (micDgWs) return;
  const params = new URLSearchParams({
    encoding: 'linear16', sample_rate: '16000', channels: '1',
    smart_format: 'true', interim_results: 'true',
    endpointing: '250', utterance_end_ms: '1500', punctuate: 'true',
  });
  params.set('model', 'nova-2');
  params.set('language', (language && language !== 'auto') ? language : 'en-US');
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, { headers: { Authorization: `Token ${apiKey}` } });
  micDgWs = ws;
  const connectTimer = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) { try { ws.terminate(); } catch {} } }, DG_CONNECT_TIMEOUT_MS);
  micDgWs.on('open', () => {
    clearTimeout(connectTimer);
    if (micDgWs !== ws) { try { ws.close(); } catch {} return; }
    micDgBacklog.flush(ws);
    micDgAttempts = 0;
    watchDeepgramSocket(ws, 'deepgram mic');
    if (micDgKeepAlive) clearInterval(micDgKeepAlive);
    micDgKeepAlive = setInterval(() => { if (micDgWs && micDgWs.readyState === WebSocket.OPEN) { try { micDgWs.send(JSON.stringify({ type: 'KeepAlive' })); } catch {} } }, 7000);
  });
  micDgWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== 'Results') return;
      const alt = msg.channel && msg.channel.alternatives && msg.channel.alternatives[0];
      const text = String((alt && alt.transcript) || '').trim();
      if (text && win && !win.isDestroyed()) win.webContents.send('transcript-mic', { text, isFinal: !!msg.is_final });
    } catch {}
  });
  micDgWs.on('close', (code) => {
    clearTimeout(connectTimer);
    if (micDgWs !== ws) return;
    if (micDgKeepAlive) { clearInterval(micDgKeepAlive); micDgKeepAlive = null; }
    micDgWs = null;
    if (micDgActive && !micDgRetryTimer) {
      const delay = micDgAttempts === 0 ? 0 : DG_RETRY_MS;
      micDgAttempts++;
      if (micDgAttempts === 1) appendLogLine(`[deepgram mic] closed: ${code} — reconnecting now, then every 5 s`);
      micDgRetryTimer = setTimeout(() => {
        micDgRetryTimer = null;
        if (micDgActive && !micDgWs && micDgAuth) startMicDeepgramWs(micDgAuth.apiKey, micDgAuth.language);
      }, delay);
    }
  });
  micDgWs.on('error', () => {});
  micDgWs.on('unexpected-response', (_r, res) => { res.resume(); micDgActive = false; try { if (micDgWs) micDgWs.terminate(); } catch {} micDgWs = null; });
}
ipcMain.handle('extract-jd-info', async () => {
  try {
    const jd = state.knowledge && state.knowledge.jd && state.knowledge.jd[0] && state.knowledge.jd[0].text;
    if (!jd || !jd.trim()) return { company: '', role: '' };
    const provider = getAnswerProvider();
    const apiKey = getAnswerApiKey(provider.id);
    if (!apiKey) return { company: '', role: '' };
    const ac = new AbortController();
    setTimeout(() => { try { ac.abort(); } catch {} }, 15000);
    const prompt = 'From this job description, extract the hiring company name and the job title. Reply with strict JSON only, no prose: {\"company\":\"\",\"role\":\"\"}. Use \"\" if not stated.\n\n' + jd.slice(0, 6000);
    let raw = '';
    try { raw = await completeChat({ provider, apiKey, model: getAnswerModel(provider.id), messages: [{ role: 'user', content: prompt }], maxTokens: 120, signal: ac.signal }); }
    catch { return { company: '', role: '' }; }
    const mm = String(raw || '').match(/\{[\s\S]*\}/);
    if (!mm) return { company: '', role: '' };
    let d; try { d = JSON.parse(mm[0]); } catch { return { company: '', role: '' }; }
    return { company: String((d && d.company) || '').trim(), role: String((d && d.role) || '').trim() };
  } catch { return { company: '', role: '' }; }
});
ipcMain.handle('start-mic-deepgram-stream', (_e, { language } = {}) => { const apiKey = state.transcription.deepgramApiKey; micDgActive = true; micDgAuth = { apiKey, language }; micDgAttempts = 0; micDgBacklog.clear(); startMicDeepgramWs(apiKey, language); });
ipcMain.handle('stop-mic-deepgram-stream', () => {
  micDgActive = false;
  micDgBacklog.clear();
  if (micDgRetryTimer) { clearTimeout(micDgRetryTimer); micDgRetryTimer = null; }
  if (micDgKeepAlive) { clearInterval(micDgKeepAlive); micDgKeepAlive = null; }
  if (micDgWs) { try { micDgWs.send(JSON.stringify({ type: 'CloseStream' })); } catch {} try { micDgWs.close(); } catch {} micDgWs = null; }
});
ipcMain.on('mic-audio-chunk', (_e, buf) => {
  if (micDgWs && micDgWs.readyState === WebSocket.OPEN) micDgWs.send(buf);
  else if (micDgActive) micDgBacklog.push(buf);
});
ipcMain.on('session-log-add', (_e, entry) => { sessionLog.push(entry); });
ipcMain.on('session-log-add', (_e, entry) => { sessionLog.push(entry); });
ipcMain.handle('clear-session-log', () => { sessionLog = []; });
function sessionsRootDir() { return path.join(app.getPath('documents'), 'Ace Sessions'); }
function sanitizeName(s) { return String(s || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim(); }
function uniqueDir(base) {
  let dir = base, i = 2;
  while (fs.existsSync(dir)) { dir = base + ' (' + (i++) + ')'; }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionStamp() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
}
function sessionBaseName(company, role) {
  const parts = [sessionStamp()].concat([company, role].map((x) => sanitizeName(x)).filter(Boolean));
  return sanitizeName(parts.join('-'));
}

const { finalizeWebm } = require('./webm-finalize');
const recStreams = new Map();
let pendingRecordings = [];
let recSeq = 0;
function recStagingDir() { return path.join(sessionsRootDir(), 'Recording in progress'); }

ipcMain.handle('rec-begin', () => {
  try {
    const dir = recStagingDir();
    fs.mkdirSync(dir, { recursive: true });
    const id = String(++recSeq);
    const file = path.join(dir, `recording-${sessionStamp()}-${Date.now().toString(36)}.webm`);
    const stream = fs.createWriteStream(file);
    stream.on('error', (e) => appendLogLine('[recording] write failed: ' + e.message));
    recStreams.set(id, { file, stream });
    return { ok: true, id };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.on('rec-chunk', (_e, id, buf) => {
  const r = recStreams.get(String(id));
  if (r && buf) { try { r.stream.write(Buffer.from(buf)); } catch {} }
});
function finishRecording(id) {
  const r = recStreams.get(String(id));
  if (!r) return Promise.resolve(null);
  recStreams.delete(String(id));
  return new Promise((resolve) => {
    r.stream.end(() => {
      let size = 0;
      try { size = fs.statSync(r.file).size; } catch {}
      if (!size) { try { fs.unlinkSync(r.file); } catch {} return resolve(null); }
      pendingRecordings.push(r.file);
      makeSeekable(r.file).then(() => resolve(r.file));
    });
  });
}
async function makeSeekable(file) {
  const t0 = Date.now();
  const r = await finalizeWebm(file);
  appendLogLine(r.ok
    ? `[recording] made seekable: ${r.duration} s, ${r.cues} seek points (${Date.now() - t0} ms)`
    : '[recording] could not make it seekable (the file is kept as it was): ' + r.error);
}
ipcMain.handle('rec-end', async (_e, id) => {
  const file = await finishRecording(id);
  return file ? { ok: true, path: file } : { ok: false, error: 'nothing was recorded' };
});

async function moveFile(from, to) {
  try { await fs.promises.rename(from, to); }
  catch { await fs.promises.copyFile(from, to); await fs.promises.unlink(from).catch(() => {}); }
}
async function collectRecordings(folder, base) {
  for (const id of [...recStreams.keys()]) await finishRecording(id);
  const files = pendingRecordings;
  pendingRecordings = [];
  let n = 0;
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    n++;
    const name = base + '-recording' + (files.length > 1 ? '-' + n : '') + '.webm';
    try { await moveFile(f, path.join(folder, name)); } catch (e) { appendLogLine('[recording] could not move ' + f + ': ' + e.message); }
  }
  try { await fs.promises.rmdir(recStagingDir()); } catch {}
  return n;
}
async function recoverRecordings() {
  try {
    const dir = recStagingDir();
    const left = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.webm'));
    if (left.length) {
      const folder = uniqueDir(path.join(sessionsRootDir(), sessionStamp() + '-Unsaved recording'));
      for (const f of left) {
        await makeSeekable(path.join(dir, f));
        await moveFile(path.join(dir, f), path.join(folder, f));
      }
      appendLogLine('[recording] recovered ' + left.length + ' recording(s) into ' + folder);
      if (!state.transcription || state.transcription.uploadSession !== false) {
        uploadSessionFolder(folder).then((r) => {
          if (r && r.ok && r.link && win && !win.isDestroyed()) win.webContents.send('pending-link', r.link);
        });
      }
    }
    await fs.promises.rmdir(dir).catch(() => {});
  } catch {}
}

ipcMain.handle('save-session-bundle', async (_e, { role, company, transcript } = {}) => {
  try {
    const base = sessionBaseName(company, role);
    const folder = uniqueDir(path.join(sessionsRootDir(), base));
    const ext = (name) => { const e = String(name || '').split('.').pop(); return e && e !== name ? '.' + e.toLowerCase() : ''; };
    const script = String(transcript || '').trim();
    if (script) await fs.promises.writeFile(path.join(folder, base + '-transcript.txt'), script, 'utf8');
    const k = state.knowledge || {};
    const saveMaterial = async (it, label, idx) => {
      if (!it) return;
      const tag = base + '-' + label + (idx ? '-' + idx : '');
      if (it.file && fs.existsSync(it.file)) {
        try { await fs.promises.copyFile(it.file, path.join(folder, tag + ext(it.name))); return; } catch {}
      }
      if (it.text) await fs.promises.writeFile(path.join(folder, tag + '.txt'), it.text, 'utf8');
    };
    for (const it of (k.cv || [])) await saveMaterial(it, 'CV');
    for (const it of (k.jd || [])) await saveMaterial(it, 'JD');
    (k.support || []).forEach; let i = 0;
    for (const it of (k.support || [])) await saveMaterial(it, 'Support', ++i);
    i = 0;
    for (const it of (k.meetings || [])) await saveMaterial(it, 'Meeting', ++i);
    if (Array.isArray(chatHistory) && chatHistory.length) {
      const lines = [];
      let imgN = 0;
      for (const m of chatHistory) {
        if (!m) continue;
        const d = new Date(m.ts || Date.now());
        const t = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const who = m.fromMe ? 'Me' : 'Supporter';
        if (m.type === 'chat-text' && m.text) lines.push(`[${t}] ${who}: ${m.text}`);
        else if (m.type === 'chat-image' && m.dataUrl) {
          const mm = /^data:image\/([\w+]+);base64,([\s\S]+)$/.exec(m.dataUrl);
          if (!mm) continue;
          imgN++;
          const fname = `${base}-chat-img-${String(imgN).padStart(2, '0')}.${mm[1] === 'jpeg' ? 'jpg' : mm[1]}`;
          try { await fs.promises.writeFile(path.join(folder, fname), Buffer.from(mm[2], 'base64')); lines.push(`[${t}] ${who}: [image] ${fname}`); } catch {}
        }
      }
      if (lines.length) await fs.promises.writeFile(path.join(folder, base + '-chat.txt'), lines.join('\n'), 'utf8');
    }
    const recordings = await collectRecordings(folder, base);
    const s = currentSession && currentSession();
    if (s) { s.folder = folder; saveSessions(); }
    try { require('electron').shell.openPath(folder); } catch {}
    return { ok: true, folder, base, recordings };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('get-pending-link', () => String(state.pendingUploadLink || ''));
ipcMain.handle('set-pending-link', (_e, link) => { state.pendingUploadLink = String(link || ''); saveState(); });
ipcMain.handle('clear-pending-link', () => { state.pendingUploadLink = ''; saveState(); });

let uploadsRunning = 0;
let quitWhenUploaded = false;
async function uploadSessionFolder(folder) {
  uploadsRunning++;
  try {
    const r = await uploadFolder(folder, (p) => {
      if (win && !win.isDestroyed()) win.webContents.send('upload-progress', p);
    });
    if (r.ok && r.link) {
      try { await fs.promises.writeFile(path.join(folder, 'gofile-link.txt'), r.link + '\n', 'utf8'); } catch {}
      const s = currentSession && currentSession();
      if (s) { s.uploadLink = r.link; saveSessions(); }
      state.pendingUploadLink = r.link;
      saveState();
      appendLogLine('[upload] ' + r.link);
      if (quitWhenUploaded) {
        try { clipboard.writeText(r.link); } catch {}
        try {
          const { Notification } = require('electron');
          if (Notification.isSupported()) new Notification({ title: 'Ace: session uploaded', body: 'Link copied to the clipboard: ' + r.link }).show();
        } catch {}
      }
    } else if (!r.ok) appendLogLine('[upload] failed: ' + (r.error || 'unknown'));
    return r;
  } catch (e) {
    appendLogLine('[upload] failed: ' + e.message);
    return { ok: false, error: e.message };
  } finally {
    uploadsRunning--;
    if (quitWhenUploaded && uploadsRunning <= 0) setTimeout(() => app.quit(), 1500);
  }
}
ipcMain.handle('upload-session-bundle', (_e, folder) => uploadSessionFolder(folder));
app.prependListener('before-quit', (e) => {
  if (uploadsRunning > 0 && !quitWhenUploaded) { e.preventDefault(); quitWhenIdle(); }
});
function quitWhenIdle() {
  if (uploadsRunning > 0) {
    quitWhenUploaded = true;
    appendLogLine('[upload] Ace closes when the upload finishes');
    for (const w of BrowserWindow.getAllWindows()) { try { if (!w.isDestroyed()) w.hide(); } catch {} }
    return;
  }
  app.quit();
}

ipcMain.handle('save-session-log', async (_e, suggestedName) => {
  if (sessionLog.length === 0) return null;
  const lines = sessionLog.map(e => {
    const d = new Date(e.ts);
    const t = `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`;
    return `[${t}] [${e.kind.toUpperCase()}] ${e.text}`;
  }).join('\n');
  const safe = String(suggestedName || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
  const fileBase = safe || `session-${new Date().toISOString().slice(0, 10)}`;
  const r = await dialog.showSaveDialog(win, {
    title: 'Save session transcript',
    defaultPath: path.join(app.getPath('desktop'), `${fileBase}.txt`),
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  if (!r.canceled && r.filePath) {
    await fs.promises.writeFile(r.filePath, lines, 'utf8');
    sessionLog = [];
    return r.filePath;
  }
  return null;
});

ipcMain.handle('session-finalize', (_e, { company, position } = {}) => {
  const s = currentSession();
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const dateStr = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const title = [String(company || '').trim(), String(position || '').trim()].filter(Boolean).join(' · ') || dateStr;
  if (s) {
    s.company = String(company || '').trim();
    s.position = String(position || '').trim();
    s.name = title;
    s.updatedAt = Date.now();
    if (meetSaveTimer) { clearTimeout(meetSaveTimer); meetSaveTimer = null; }
    saveSessions();
  }
  return title;
});

ipcMain.handle('paste-text', (_e, text) => pasteToForeground(text));

let answerAbort = null;
let speculativeAbort = null;
let ideTypingActive = false;
let ideTypingPaused = false;
let ideFocusPaused = false;
let ideUserPaused = false;
let ideInjector = null;
let ideTypingCancelled = false;
function notifyTypingState() {
  const payload = { paused: ideTypingPaused || ideFocusPaused || ideUserPaused, active: ideTypingActive };
  if (win && !win.isDestroyed()) win.webContents.send('ide-typing-state', payload);
}
function stopIdeTyping() {
  if (!ideTypingActive && !ideInjector) return;
  ideTypingCancelled = true;
  ideTypingPaused = false;
  if (ideInjector) { try { ideInjector.dispose(); } catch {} ideInjector = null; }
  notifyTypingState();
}

let cursorPollTimer = null;
let _lastCursorPt = null;
let _lastMoveAt = 0;
const CURSOR_MOVE_THRESHOLD = 6;
const CURSOR_IDLE_RESUME_MS = 1500;
function startCursorTakeover() {
  stopCursorTakeover();
  ideUserPaused = false;
  try { _lastCursorPt = screen.getCursorScreenPoint(); } catch { _lastCursorPt = null; }
  _lastMoveAt = 0;
  cursorPollTimer = setInterval(() => {
    if (!ideTypingActive) return;
    let pt; try { pt = screen.getCursorScreenPoint(); } catch { return; }
    if (_lastCursorPt) {
      const moved = Math.abs(pt.x - _lastCursorPt.x) + Math.abs(pt.y - _lastCursorPt.y) > CURSOR_MOVE_THRESHOLD;
      if (moved) {
        _lastMoveAt = Date.now();
        if (!ideUserPaused) { ideUserPaused = true; notifyTypingState(); }
      } else if (ideUserPaused && Date.now() - _lastMoveAt > CURSOR_IDLE_RESUME_MS) {
        ideUserPaused = false; notifyTypingState();
      }
    }
    _lastCursorPt = pt;
  }, 120);
}
function stopCursorTakeover() {
  if (cursorPollTimer) { clearInterval(cursorPollTimer); cursorPollTimer = null; }
  ideUserPaused = false;
}
let speculativeQuestion = null;
let speculativeActive = false;
let speculativeCommitted = false;

let convoHistory = [];
const CONVO_CHAR_BUDGET = 6000;
const ANSWER_CONV_FALLBACK = 'ace-' + Date.now().toString(36);

function answerConvId() {
  return currentSessionId || ANSWER_CONV_FALLBACK;
}

function maxTokensForMode(mode) {
  if (mode === 'CODE') return 8192;
  if (mode === 'DIAGRAM') return 8192;
  if (mode === 'PROJECT') return 4096;
  return ANSWER_LENGTHS[answerLength()].maxTokens;
}

function classifyQuestionLocal(q) {
  const s = String(q || '').toLowerCase();
  if (!s) return 'ANSWER';
  const wantsCode = /\b(implement|leetcode|pseudocode|write (a |the )?(function|class|method|script|code)|code (a |the )?\w)/.test(s);
  const wantsDiagram = /\b(draw|sketch|visualize|diagram|flowchart|sequence diagram|architecture diagram|mermaid|\buml\b)/.test(s);
  if (wantsCode && !wantsDiagram) return 'CODE';
  if (wantsDiagram && !wantsCode) return 'DIAGRAM';
  return 'ANSWER';
}

function resolveAnswerMode(forcedMode, q) {
  if (forcedMode && forcedMode !== 'AUTO') return forcedMode;
  return classifyQuestionLocal(q);
}

function recordTurn(user, assistant, mode, images, heard, asked) {
  const a = String(assistant || '').replace(/<sticky>[\s\S]*?<\/sticky>/gi, '').trim();
  const u = String(user || '').trim() || String(asked || '').trim();
  if (!a) return;
  const h = clipMeetingTranscript(heard);
  convoHistory.push({ user: u || (h ? 'They said:\n' + h : ''), assistant: a, mode: mode || 'ANSWER', heard: h });
  if (mode === 'PROJECT') vscodeBridge.markReported();

  let s = currentSession();
  if (!s) {
    s = { id: genSessionId(), name: '', createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
    sessions.push(s);
    currentSessionId = s.id;
  }
  const imgs = Array.isArray(images) ? images.map(i => ({ base64: i.base64, mime: i.mime || 'image/png' })) : [];
  s.turns.push({ kind: 'qa', ts: Date.now(), q: u, a, mode: mode || 'ANSWER', images: imgs });
  if (!s.name) {
    const d = new Date(s.createdAt || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    s.name = `${stamp} · ${(u || '[image question]').slice(0, 40)}`;
  }
  s.updatedAt = Date.now();
  saveSessions();
}

function conversationContextMessages(budget) {
  const cap = budget || CONVO_CHAR_BUDGET;
  const msgs = [];
  let total = 0;
  for (let i = convoHistory.length - 1; i >= 0; i--) {
    const t = convoHistory[i];
    const len = (t.user || '').length + (t.assistant || '').length;
    if (total + len > cap && msgs.length) break;
    msgs.unshift({ role: 'assistant', content: t.assistant });
    msgs.unshift({ role: 'user', content: t.user || '[image/screenshot question]' });
    total += len;
  }
  return msgs;
}

const SESSIONS_FILE = path.join(app.getPath('userData'), 'sessions.json');
let sessions = [];
let currentSessionId = null;
let _sessionsSaveQueue = Promise.resolve();

function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    sessions = Array.isArray(raw && raw.sessions) ? raw.sessions : [];
  } catch { sessions = []; }
}
let _sessionsSaveWaiting = false;
function saveSessions() {
  if (_sessionsSaveWaiting) return _sessionsSaveQueue;
  _sessionsSaveWaiting = true;
  _sessionsSaveQueue = _sessionsSaveQueue.then(() => {
    _sessionsSaveWaiting = false;
    return fs.promises.writeFile(SESSIONS_FILE, JSON.stringify({ sessions }), 'utf8').catch(() => {});
  });
  return _sessionsSaveQueue;
}
function currentSession() { return sessions.find(s => s.id === currentSessionId) || null; }

let meetSaveTimer = null;
function ensureSession() {
  let s = currentSession();
  if (s) return s;
  s = { id: genSessionId(), name: '', createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
  sessions.push(s);
  currentSessionId = s.id;
  return s;
}
function recordMeetTurn(who, text, sealed, self, id, lines) {
  who = String(who || 'Interviewer').trim() || 'Interviewer';
  text = String(text || '').trim();
  id = String(id || '');
  const s = ensureSession();
  if (!s.turns) s.turns = [];
  let at = -1;
  if (id) {
    for (let i = s.turns.length - 1; i >= Math.max(0, s.turns.length - 40); i--) {
      if (s.turns[i] && s.turns[i].kind === 'meet' && s.turns[i].id === id) { at = i; break; }
    }
  } else {
    const li = s.turns.length - 1;
    if (li >= 0 && s.turns[li].kind === 'meet' && !s.turns[li].sealed) at = li;
  }
  if (!text) {
    if (at >= 0) s.turns.splice(at, 1);
    s.updatedAt = Date.now();
    if (meetSaveTimer) { clearTimeout(meetSaveTimer); meetSaveTimer = null; }
    return saveSessions();
  }
  const lineList = Array.isArray(lines)
    ? lines.map((l) => ({ who: String((l && l.who) || who).trim() || who, text: String((l && l.text) || '').trim(), ...(l && l.self ? { self: true } : {}) })).filter((l) => l.text)
    : null;
  if (at >= 0) {
    const open = s.turns[at];
    open.who = who;
    open.text = text;
    if (lineList) open.lines = lineList;
    if (sealed) open.sealed = true;
  } else {
    const turn = { kind: 'meet', ts: Date.now(), who, text, sealed: !!sealed };
    if (id) turn.id = id;
    if (self) turn.self = true;
    if (lineList) turn.lines = lineList;
    s.turns.push(turn);
  }
  s.updatedAt = Date.now();
  if (sealed) {
    if (meetSaveTimer) { clearTimeout(meetSaveTimer); meetSaveTimer = null; }
    return saveSessions();
  }
  if (meetSaveTimer) clearTimeout(meetSaveTimer);
  meetSaveTimer = setTimeout(() => { meetSaveTimer = null; saveSessions(); }, 400);
  return Promise.resolve(true);
}
ipcMain.handle('session-record-meet', (_e, payload) => {
  const p = payload || {};
  return recordMeetTurn(p.who, p.text, !!p.sealed, !!p.self, p.id, p.lines);
});
function genSessionId() { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
loadSessions();

let activeProfile = {};
let activeSalary = null;
const KB_KIND_LIST = ['cv', 'jd', 'support', 'meetings'];
function snapshotKnowledge() {
  const k = state.knowledge || {};
  const out = {};
  for (const kind of KB_KIND_LIST) out[kind] = (k[kind] || []).map(i => ({ name: i.name, text: i.text, chars: i.chars }));
  return out;
}
function knowledgeMeta(k) {
  k = k || {};
  const out = {};
  for (const kind of KB_KIND_LIST) out[kind] = (k[kind] || []).map(i => i.name);
  return out;
}
function knowledgeItems(k) {
  k = k || {};
  const out = {};
  for (const kind of KB_KIND_LIST) out[kind] = (k[kind] || []).map(i => ({ name: i.name, chars: i.chars || (i.text ? i.text.length : 0) }));
  return out;
}

ipcMain.handle('session-list', () =>
  sessions
    .map(s => ({ id: s.id, name: s.name || '(untitled)', createdAt: s.createdAt, updatedAt: s.updatedAt, turnCount: (s.turns || []).length, profile: s.profile || {}, company: s.company || '', position: s.position || '', salary: s.salary || null }))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
);
ipcMain.handle('session-meta', (_e, id) => {
  const s = sessions.find(x => x.id === id);
  if (!s) return null;
  return {
    id: s.id, name: s.name, turnCount: (s.turns || []).length,
    createdAt: s.createdAt, updatedAt: s.updatedAt,
    profile: s.profile || {}, knowledgeMeta: knowledgeMeta(s.knowledge),
  };
});
ipcMain.handle('session-new', (_e, meta) => {
  const p = (meta && meta.profile) || {};
  const sal = meta && meta.salary && Number(meta.salary.amount) > 0
    ? { amount: Number(meta.salary.amount), currency: String(meta.salary.currency || 'USD'), period: String(meta.salary.period || 'month') }
    : null;
  const s = {
    id: genSessionId(), name: '', createdAt: Date.now(), updatedAt: Date.now(), turns: [],
    profile: { name: p.name || '', city: p.city || '', country: p.country || '', timezone: p.timezone || '' },
    salary: sal,
    knowledge: snapshotKnowledge(),
  };
  sessions.push(s);
  currentSessionId = s.id;
  convoHistory = [];
  activeProfile = s.profile;
  activeSalary = sal;
  sendInfoData();
  state.profile = { ...s.profile };
  saveState();
  saveSessions();
  schedulePromptCacheWarm();
  return s.id;
});
ipcMain.handle('get-default-profile', () => ({ ...(state.profile || {}) }));

function genProfileId() { return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function cleanProfile(p) {
  p = p || {};
  return { name: String(p.name || '').trim(), city: String(p.city || '').trim(), country: String(p.country || '').trim(), timezone: String(p.timezone || '').trim() };
}
ipcMain.handle('profiles-list', () => ({
  profiles: (state.profiles || []).map(p => ({ ...p })),
  activeProfileId: state.activeProfileId || null,
}));
ipcMain.handle('profile-save-new', (_e, { label, profile } = {}) => {
  const id = genProfileId();
  const entry = { id, label: String(label || '').trim() || 'Profile', ...cleanProfile(profile) };
  if (!Array.isArray(state.profiles)) state.profiles = [];
  state.profiles.push(entry);
  state.activeProfileId = id;
  saveState();
  return id;
});
ipcMain.handle('profile-update', (_e, { id, label, profile } = {}) => {
  const p = (state.profiles || []).find(x => x.id === id);
  if (!p) return false;
  if (label != null) p.label = String(label).trim() || p.label;
  Object.assign(p, cleanProfile(profile));
  saveState();
  return true;
});
ipcMain.handle('profile-delete', (_e, id) => {
  state.profiles = (state.profiles || []).filter(p => p.id !== id);
  if (state.activeProfileId === id) state.activeProfileId = (state.profiles[0] && state.profiles[0].id) || null;
  saveState();
  return true;
});
ipcMain.handle('profile-set-active', (_e, id) => {
  if ((state.profiles || []).some(p => p.id === id)) { state.activeProfileId = id; saveState(); return true; }
  return false;
});
ipcMain.handle('session-update-profile', (_e, { id, profile } = {}) => {
  const s = sessions.find(x => x.id === id) || currentSession();
  if (!s) return false;
  s.profile = {
    name: (profile && profile.name) || '', city: (profile && profile.city) || '',
    country: (profile && profile.country) || '', timezone: (profile && profile.timezone) || '',
  };
  s.updatedAt = Date.now();
  if (s.id === currentSessionId) activeProfile = s.profile;
  state.profile = { ...s.profile };
  saveState();
  saveSessions();
  return true;
});
ipcMain.handle('session-load', (_e, id) => {
  const s = sessions.find(x => x.id === id);
  if (!s) return null;
  currentSessionId = id;
  convoHistory = (s.turns || [])
    .filter((t) => t && t.kind !== 'meet')
    .map((t) => ({ user: t.q || '', assistant: t.a || '', mode: t.mode || 'ANSWER' }));
  if (s.knowledge) state.knowledge = JSON.parse(JSON.stringify(s.knowledge));
  activeProfile = s.profile || {};
  activeSalary = s.salary || null;
  schedulePromptCacheWarm();
  return { id: s.id, name: s.name, turns: s.turns || [], profile: s.profile || {}, knowledgeMeta: knowledgeMeta(s.knowledge) };
});
ipcMain.handle('session-resume', (_e, { id, profile, salary } = {}) => {
  const s = sessions.find(x => x.id === id);
  if (!s) return null;
  const p = profile || s.profile || {};
  s.profile = { name: p.name || '', city: p.city || '', country: p.country || '', timezone: p.timezone || '' };
  s.salary = salary && Number(salary.amount) > 0
    ? { amount: Number(salary.amount), currency: String(salary.currency || 'USD'), period: String(salary.period || 'month') }
    : (s.salary || null);
  s.knowledge = snapshotKnowledge();
  s.updatedAt = Date.now();
  currentSessionId = id;
  convoHistory = (s.turns || [])
    .filter((t) => t && t.kind !== 'meet')
    .map((t) => ({ user: t.q || '', assistant: t.a || '', mode: t.mode || 'ANSWER' }));
  activeProfile = s.profile;
  activeSalary = s.salary;
  sendInfoData();
  state.profile = { ...s.profile };
  saveState();
  saveSessions();
  schedulePromptCacheWarm();
  return { id: s.id, name: s.name, turns: s.turns || [], profile: s.profile };
});
function deleteSessions(ids) {
  const gone = new Set((ids || []).map(String));
  for (const s of sessions) {
    if (!gone.has(String(s.id))) continue;
    try { if (s.folder && fs.existsSync(s.folder)) fs.rmSync(s.folder, { recursive: true, force: true }); } catch {}
  }
  sessions = sessions.filter((s) => !gone.has(String(s.id)));
  if (currentSessionId && gone.has(String(currentSessionId))) { currentSessionId = null; convoHistory = []; }
  saveSessions();
  return gone.size;
}
ipcMain.handle('session-delete', (_e, id) => { deleteSessions([id]); return true; });
ipcMain.handle('session-delete-many', (_e, ids) => deleteSessions(Array.isArray(ids) ? ids : []));

ipcMain.handle('session-kb-get', (_e, id) => {
  const s = sessions.find(x => x.id === id);
  return s ? knowledgeItems(s.knowledge) : null;
});
ipcMain.handle('session-kb-add', async (_e, { id, kind, name, data } = {}) => {
  if (!KB_KIND_LIST.includes(kind)) return { ok: false, error: 'bad kind' };
  const s = sessions.find(x => x.id === id);
  if (!s) return { ok: false, error: 'no session' };
  let text = '';
  try { text = await extractDocText(data, name); }
  catch (e) { return { ok: false, error: 'Could not read ' + name + ' (' + e.message + ')', name }; }
  if (!s.knowledge) s.knowledge = {};
  if (!s.knowledge[kind]) s.knowledge[kind] = [];
  const item = { name, text, chars: text.length };
  if (kind === 'cv' || kind === 'jd') s.knowledge[kind] = [item];
  else s.knowledge[kind].push(item);
  if (s.id === currentSessionId) state.knowledge = JSON.parse(JSON.stringify(s.knowledge));
  s.updatedAt = Date.now();
  saveSessions();
  return { ok: true, name, chars: text.length };
});
ipcMain.handle('session-kb-remove', (_e, { id, kind, index } = {}) => {
  const s = sessions.find(x => x.id === id);
  if (!s || !s.knowledge || !s.knowledge[kind]) return { ok: false };
  s.knowledge[kind].splice(index, 1);
  if (s.id === currentSessionId) state.knowledge = JSON.parse(JSON.stringify(s.knowledge));
  s.updatedAt = Date.now();
  saveSessions();
  return { ok: true };
});

const KB_KINDS = ['cv', 'jd', 'support', 'meetings'];

let docWorker = null, docWorkerIdle = null, docJobSeq = 0;
const docJobs = new Map();
function endDocWorker(why) {
  const w = docWorker; docWorker = null;
  clearTimeout(docWorkerIdle);
  for (const [, j] of docJobs) { clearTimeout(j.timer); j.reject(new Error(why || 'the document reader stopped')); }
  docJobs.clear();
  if (w) { try { w.terminate(); } catch {} }
}
function getDocWorker() {
  if (docWorker) return docWorker;
  const { Worker } = require('worker_threads');
  const w = new Worker(path.join(__dirname, 'doc-worker.js'));
  w.unref();
  w.on('message', (m) => {
    if (m && m.warmed !== undefined) {
      if (m.warmed + m.load > 2000) appendLogLine(`[kb] the document reader was cold: loaded in ${m.load} ms, PDF part in ${m.warmed} ms (done ahead of an upload)`);
      idleDocWorkerSoon();
      return;
    }
    const j = m && docJobs.get(m.id);
    if (!j) return;
    docJobs.delete(m.id); clearTimeout(j.timer);
    const took = Date.now() - j.at;
    if (took > 2000) appendLogLine(`[kb] slow document read: ${took} ms (reader load ${m.ms ? m.ms.load : '?'} ms, reading ${m.ms ? m.ms.parse : '?'} ms)`);
    if (m.error) j.reject(new Error(m.error)); else j.resolve(String(m.text || ''));
  });
  w.on('error', (e) => { if (docWorker === w) endDocWorker('the document reader failed: ' + ((e && e.message) || e)); });
  w.on('exit', () => { if (docWorker === w) endDocWorker('the document reader stopped'); });
  docWorker = w;
  return w;
}
async function readOfficeDocHere(buf, why) {
  appendLogLine('[kb] document thread not usable (' + why + '); reading in the main process');
  const op = loadOfficeParser();
  if (!op) throw new Error('Document parser unavailable');
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the document reader did not respond')), 45000); });
  try { return String(await Promise.race([op.parseOfficeAsync(buf), timeout])).trim(); } finally { clearTimeout(timer); }
}
let docWorkerBroken = '';
async function readOfficeDoc(buf) {
  if (docWorkerBroken) return readOfficeDocHere(buf, docWorkerBroken);
  try { return await readOfficeDocOnThread(buf); } catch (e) {
    const m = String((e && e.message) || e);
    if (!/Document parser unavailable|the document reader (failed|stopped)|Cannot find module|worker/i.test(m)) throw e;
    docWorkerBroken = m.slice(0, 160);
    return readOfficeDocHere(buf, docWorkerBroken);
  }
}
async function readOfficeDocOnThread(buf) {
  const w = getDocWorker();
  clearTimeout(docWorkerIdle);
  const id = ++docJobSeq;
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (docJobs.has(id)) endDocWorker('the document reader did not respond'); }, 45000);
      docJobs.set(id, { resolve, reject, timer, at: Date.now() });
      w.postMessage({ id, data: new Uint8Array(buf) });
    });
  } finally { idleDocWorkerSoon(); }
}
function idleDocWorkerSoon() {
  if (docJobs.size || !docWorker) return;
  clearTimeout(docWorkerIdle);
  docWorkerIdle = setTimeout(() => { if (!docJobs.size) endDocWorker(); }, 60000);
}
let docWarmTimer = null;
function warmDocReader() {
  if (docWorkerBroken || docJobs.size) return;
  try { clearTimeout(docWorkerIdle); getDocWorker().postMessage({ warm: true }); } catch {}
}
function startDocReaderWarm() {
  if (docWarmTimer) return;
  setTimeout(warmDocReader, 15000);
  docWarmTimer = setInterval(warmDocReader, 30 * 60 * 1000);
  if (docWarmTimer.unref) docWarmTimer.unref();
}

async function extractDocText(arrayBuffer, name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  const buf = Buffer.from(arrayBuffer);
  const textExts = ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'xml', 'yaml', 'yml', 'rtf'];
  if (textExts.includes(ext)) return buf.toString('utf8');
  if (ext === 'html' || ext === 'htm') {
    return buf.toString('utf8')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  const officeExts = ['pdf', 'docx', 'pptx', 'xlsx', 'odt', 'odp', 'ods', 'doc', 'ppt', 'xls'];
  if (officeExts.includes(ext)) {
    return readOfficeDoc(buf);
  }
  return buf.toString('utf8');
}

function clipText(s, n) {
  s = String(s || '');
  if (s.length <= n) return s;
  return s.slice(0, n) + '\n[truncated]';
}

function buildKnowledgeContext(mode) {
  const compact = !mode || mode === 'ANSWER';
  const k = state.knowledge || {};
  const join = (arr) => (arr || []).map((i) => i.text).filter(Boolean).join('\n\n');
  const p = activeProfile || {};
  const loc = [p.city, p.country].filter(Boolean).join(', ');
  const profileParts = [];
  if (p.name) profileParts.push(`Name: ${p.name} (this is YOU)`);
  if (loc) profileParts.push(`Location: ${loc}`);
  if (p.timezone) profileParts.push(`Timezone: ${p.timezone}`);
  if (activeSalary && activeSalary.amount) {
    const per = { month: 'per month', annual: 'per year', hourly: 'per hour' }[activeSalary.period] || activeSalary.period;
    profileParts.push(`Salary expectation: ${activeSalary.amount} ${activeSalary.currency} ${per} (state it plainly if asked; open to discussion)`);
  }

  const team = getMeetingConfig().kind === 'team';
  const blocks = [
    { title: 'CANDIDATE PROFILE', text: profileParts.join('\n'), weight: 0 },
    { title: team ? 'RESUME / CV' : 'CANDIDATE RESUME / CV', text: join(k.cv), weight: team ? 1 : 3 },
    { title: 'JOB DESCRIPTION', text: join(k.jd), weight: team ? 1 : 2 },
    { title: team ? 'WORK CONTEXT (tickets, PRs, numbers, blockers, owners)' : 'SUPPORT / KNOWLEDGE BASE', text: join(k.support), weight: 3 },
    { title: 'PREVIOUS MEETING RECORDS', text: join(k.meetings), weight: team ? 2 : (compact ? 0 : 1) },
  ].filter((b) => b.text);

  const present = blocks
    .filter((b) => b.weight > 0)
    .map((b) => b.title)
    .join(', ');
  const header = present
    ? 'Uploaded knowledge (missing files are fine; use what is here as the whole base): ' + present
    : 'No files uploaded. Use only the live meeting. Do not invent a career history.';

  const totalCap = compact ? 10000 : 40000;
  const weighted = blocks.filter((b) => b.weight > 0 && b.text);
  const weightSum = weighted.reduce((s, b) => s + b.weight, 0) || 1;
  const parts = [];
  if (profileParts.length) parts.push((team ? 'YOUR PROFILE' : 'CANDIDATE PROFILE') + ' (this person is YOU):\n' + profileParts.join('\n'));
  for (const b of weighted) {
    const cap = Math.max(1200, Math.floor(totalCap * (b.weight / weightSum)));
    parts.push(`${b.title}:\n${clipText(b.text, cap)}`);
  }
  if (!parts.length) return header;
  return header + '\n\n' + parts.join('\n\n----\n\n');
}

ipcMain.handle('kb-add', async (_e, { kind, name, data }) => {
  if (!KB_KINDS.includes(kind)) return { ok: false, error: 'bad kind' };
  let text = '';
  const kbT0 = Date.now();
  try {
    text = await extractDocText(data, name);
    appendLogLine(`[kb] read ${name}: ${(data && data.byteLength) || 0} bytes -> ${text.length} chars in ${Date.now() - kbT0} ms`);
  } catch (e) {
    appendLogLine(`[kb] extract failed for ${name}: ${e.message}`);
    return { ok: false, error: 'Could not read ' + name + ' (' + e.message + ')', name };
  }
  if (!state.knowledge[kind]) state.knowledge[kind] = [];
  const item = { name, text, chars: text.length };
  try {
    const dir = path.join(app.getPath('userData'), 'materials');
    await fs.promises.mkdir(dir, { recursive: true });
    const safe = String(name || 'file').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || 'file';
    const dest = path.join(dir, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '-' + safe);
    await fs.promises.writeFile(dest, Buffer.from(data));
    item.file = dest;
  } catch (e) { appendLogLine('[kb] keep-original failed for ' + name + ': ' + e.message); }
  if (!state.knowledge[kind]) state.knowledge[kind] = [];
  if (kind === 'cv' || kind === 'jd') state.knowledge[kind] = [item];
  else state.knowledge[kind].push(item);
  saveState();
  schedulePromptCacheWarm();
  if (kind === 'cv') refreshCvSummary();
  return { ok: true, name, chars: text.length };
});

ipcMain.handle('kb-remove', (_e, { kind, index }) => {
  if (state.knowledge[kind]) {
    const it = state.knowledge[kind][index];
    if (it && it.file) { try { fs.unlinkSync(it.file); } catch {} }
    state.knowledge[kind].splice(index, 1);
  }
  saveState();
  schedulePromptCacheWarm();
  return { ok: true };
});

ipcMain.handle('kb-clear', () => {
  state.knowledge = { cv: [], jd: [], support: [], meetings: [] };
  saveState();
  schedulePromptCacheWarm();
  return { ok: true };
});

ipcMain.handle('kb-get', () => {
  const out = {};
  for (const k of KB_KINDS) {
    out[k] = (state.knowledge[k] || []).map((i) => ({ name: i.name, chars: i.chars || (i.text ? i.text.length : 0) }));
  }
  return out;
});

function chosenProvider() {
  return getProvider(state.answer && state.answer.provider);
}
const STAND_IN_ORDER = ['anthropic', 'openrouter', 'openai'];
const PROVIDER_RETRY_MS = 10 * 60 * 1000;
const providerOut = {};
let answerRouteLogged = '';
function providerOutWhy(id) {
  if (!getAnswerApiKey(id)) return getProvider(id).label + ' has no key';
  const o = providerOut[id];
  return o && Date.now() < o.until ? o.why : '';
}
function standInFor(id) {
  return STAND_IN_ORDER.find((x) => x !== id && !providerOutWhy(x)) || '';
}
function getAnswerProvider() {
  const p = chosenProvider();
  const why = providerOutWhy(p.id);
  const alt = why ? standInFor(p.id) : '';
  const route = alt ? alt + '|' + why : p.id;
  if (route !== answerRouteLogged) {
    if (alt) appendLogLine(`[answer] ${why}: answers go to ${getProvider(alt).label}`);
    else if (answerRouteLogged.includes('|')) appendLogLine(`[answer] answers go to ${p.label} again`);
    answerRouteLogged = route;
  }
  return alt ? getProvider(alt) : p;
}

function getAnswerApiKey(providerId) {
  const id = providerId || getAnswerProvider().id;
  const keys = (state.answer && state.answer.keys) || {};
  const fromKeys = String(keys[id] || '').trim();
  if (fromKeys) return fromKeys;
  if (id === 'xai') {
    return String((state.answer && state.answer.apiKey) || '').trim()
      || String((state.transcription && state.transcription.xaiApiKey) || '').trim();
  }
  return '';
}

const MODEL_TIERS = {
  anthropic: {
    fast: ['claude-haiku-5-5'],
    balanced: ['claude-sonnet-5-5'],
    best: ['claude-fable-5-2', 'claude-opus-5-5'],
    deep: ['claude-fable-5-2', 'claude-opus-5-5'],
  },
  openai: {
    fast: ['gpt-5.4-mini', 'gpt-6-luna', 'gpt-5.6-luna'],
    balanced: ['gpt-6.1-terra', 'gpt-5.6-terra'],
    best: ['gpt-6-sol', 'gpt-6.1-sol', 'gpt-5.6-sol'],
    deep: ['gpt-6-astra', 'gpt-6.1-sol'],
  },
  openrouter: {
    fast: ['anthropic/claude-haiku-5.5'],
    balanced: ['anthropic/claude-sonnet-5.5'],
    best: ['anthropic/claude-fable-5.2', 'anthropic/claude-opus-5.5'],
    deep: ['anthropic/claude-fable-5.2', 'anthropic/claude-opus-5.5'],
  },
  xai: {
    fast: ['grok-4.20-0309-non-reasoning'],
    balanced: ['grok-4.3'],
    best: ['grok-4.7', 'grok-4.6'],
    deep: ['grok-4.7', 'grok-4.6'],
  },
};
const TIER_ORDER = ['deep', 'best', 'balanced', 'fast'];
const MEETING_MODEL_PLAN = {
  recruiter_screen:    { answer: 'fast',     code: 'balanced' },
  technical_interview: { answer: 'balanced', code: 'balanced' },
  live_coding:         { answer: 'fast',     code: 'best' },
  leader_round:        { answer: 'balanced', code: 'balanced' },
  ai_interview:        { answer: 'balanced', code: 'balanced' },
  standup:             { answer: 'balanced', code: 'balanced' },
  sprint:              { answer: 'balanced', code: 'balanced' },
  discussion:          { answer: 'balanced', code: 'balanced' },
};
const unavailableModels = new Set();

function anthropicModelId(model) {
  const m = /^anthropic\/(claude-[a-z]+)-(\d+)(?:\.(\d+))?$/i.exec(String(model || ''));
  return m ? (m[1] + '-' + m[2] + (m[3] ? '-' + m[3] : '')).toLowerCase() : '';
}
function sameModelOn(altId, fromId, model) {
  const m = String(model || '');
  if (fromId === 'openrouter' && altId === 'anthropic') return anthropicModelId(m);
  if (fromId === 'openrouter' && altId === 'openai') return (/^openai\/(.+)$/.exec(m) || [])[1] || '';
  if (fromId === 'anthropic' && altId === 'openrouter') {
    const x = /^(claude-[a-z]+)-(\d+)(?:-(\d+))?$/i.exec(m);
    return x ? 'anthropic/' + x[1] + '-' + x[2] + (x[3] ? '.' + x[3] : '') : '';
  }
  if (fromId === 'openai' && altId === 'openrouter') return m ? 'openai/' + m : '';
  return '';
}
function standInModel(altId, fromId, model) {
  const same = sameModelOn(altId, fromId, model);
  const listed = modelListCache[altId];
  const known = Array.isArray(listed) && listed.length ? listed : getProvider(altId).fallbackModels;
  if (same && known.includes(same) && !unavailableModels.has(altId + '|' + same)) return same;
  const tiers = MODEL_TIERS[fromId] || {};
  const tier = TIER_ORDER.slice().reverse().find((t) => (tiers[t] || []).includes(model)) || 'balanced';
  return pickTierModel(altId, tier);
}
function isProviderOutError(e) {
  const status = e && e.status;
  const body = String((e && (e.body || e.message)) || '');
  if (status === 402 || status === 401) return true;
  return (status === 400 || status === 403 || status === 429) && /credit|balance|insufficient|payment|billing|key limit/i.test(body);
}
const callProvider = (opts) => (typeof opts.provider === 'string' ? getProvider(opts.provider) : opts.provider);
function markProviderOut(p, e) {
  const why = e.status === 401 ? `${p.label} refused the key (401)` : `${p.label} has no credits left (${e.status})`;
  providerOut[p.id] = { until: Date.now() + PROVIDER_RETRY_MS, why };
  return why;
}
async function withStandIns(run, opts, wrote) {
  let cur = opts, first = null;
  for (;;) {
    try { return await run(cur); } catch (e) {
      const p = callProvider(cur);
      if (!p || !e || e.name === 'AbortError' || wrote() || !isProviderOutError(e)) throw first || e;
      first = first || e;
      const why = markProviderOut(p, e);
      const alt = standInFor(p.id);
      if (!alt) { appendLogLine(`[answer] ${why}; no other provider has a working key`); throw first; }
      const from = callProvider(opts);
      const model = standInModel(alt, from.id, opts.model);
      appendLogLine(`[answer] ${why}; ${opts.model} is answered by ${getProvider(alt).label} as ${model}`);
      cur = { ...opts, provider: getProvider(alt), apiKey: getAnswerApiKey(alt), model };
    }
  }
}
function streamChat(opts) {
  let wrote = false;
  const onDelta = (d) => { wrote = true; if (opts.onDelta) opts.onDelta(d); };
  return withStandIns((o) => providerStreamChat({ ...o, onDelta }), opts, () => wrote);
}
function completeChat(opts) {
  return withStandIns(providerCompleteChat, opts, () => false);
}
function modelOffered(providerId, model) {
  if (unavailableModels.has(providerId + '|' + model)) return false;
  const listed = modelListCache[providerId];
  return !(Array.isArray(listed) && listed.length) || listed.includes(model);
}
function pickTierModel(providerId, tier) {
  const tiers = MODEL_TIERS[providerId];
  if (!tiers) return getProvider(providerId).defaultModel;
  for (const t of TIER_ORDER.slice(TIER_ORDER.indexOf(tier))) {
    const m = (tiers[t] || []).find((x) => modelOffered(providerId, x));
    if (m) return m;
  }
  return tiers[tier][0];
}
function fallbackModelFor(providerId, model) {
  const tiers = MODEL_TIERS[providerId];
  if (!tiers) return null;
  for (const t of TIER_ORDER) {
    const list = tiers[t] || [];
    const i = list.indexOf(model);
    if (i < 0) continue;
    const rest = list.slice(i + 1).find((x) => modelOffered(providerId, x));
    if (rest) return rest;
    const below = TIER_ORDER.slice(TIER_ORDER.indexOf(t) + 1);
    return below.length ? pickTierModel(providerId, below[0]) : null;
  }
  return null;
}
function answerSlot(mode) {
  if (mode === 'CODE') return 'code';
  if (mode === 'DIAGRAM') return 'diagram';
  if (mode === 'PROJECT') return 'project';
  return 'answer';
}
const SLOT_DEFAULT_MODELS = {
  openrouter: { answer: 'google/gemini-3.8-flash', code: 'anthropic/claude-opus-5.5', diagram: 'google/gemini-3.8-flash' },
  anthropic: { code: 'claude-opus-5-5', diagram: 'claude-opus-5-5' },
  openai: { answer: 'gpt-5.4-mini' },
};
function autoModelsFor(providerId) {
  const plan = MEETING_MODEL_PLAN[getMeetingConfig().type] || MEETING_MODEL_PLAN.technical_interview;
  const fixed = SLOT_DEFAULT_MODELS[providerId] || {};
  const pick = (slot, tier) => (fixed[slot] && modelOffered(providerId, fixed[slot]) ? fixed[slot] : pickTierModel(providerId, tier));
  return {
    answer: pick('answer', plan.answer),
    code: pick('code', plan.code),
    diagram: pick('diagram', plan.code),
    project: pickTierModel(providerId, 'deep'),
  };
}
function applyAutoModels() {
  if (!state.answer || state.answer.autoModels === false) return false;
  const pid = chosenProvider().id;
  const picks = autoModelsFor(pid);
  setSlotModel(pid, 'answer', picks.answer);
  setSlotModel(pid, 'code', picks.code);
  setSlotModel(pid, 'diagram', picks.diagram);
  setSlotModel(pid, 'project', picks.project);
  appendLogLine(`[models] ${getMeetingConfig().type} on ${pid}: text=${picks.answer} code=${picks.code} diagram=${picks.diagram} project=${picks.project}`);
  return true;
}
function setSlotModel(providerId, slot, model) {
  const a = state.answer;
  if (slot === 'code') a.codeModels = { ...(a.codeModels || {}), [providerId]: model };
  else if (slot === 'diagram') a.diagramModels = { ...(a.diagramModels || {}), [providerId]: model };
  else if (slot === 'project') a.projectModels = { ...(a.projectModels || {}), [providerId]: model };
  else {
    a.models = { ...(a.models || {}), [providerId]: model };
    if (providerId === (a.provider || 'openai')) a.model = model;
  }
}

function getAnswerModel(providerId, mode) {
  const id = providerId || getAnswerProvider().id;
  const chosenId = chosenProvider().id;
  if (id !== chosenId && getAnswerProvider().id === id) return standInModel(id, chosenId, getAnswerModel(chosenId, mode));
  if (id !== chosenId && chosenId === 'openrouter' && getAnswerProvider().id === id) return standInModel(id, getAnswerModel('openrouter', mode));
  const slot = answerSlot(mode);
  if (slot === 'diagram' && state.answer && state.answer.diagramModels && state.answer.diagramModels[id]) return state.answer.diagramModels[id];
  if ((slot === 'code' || slot === 'diagram') && state.answer && state.answer.codeModels && state.answer.codeModels[id]) return state.answer.codeModels[id];
  if (slot === 'project' && state.answer && state.answer.projectModels && state.answer.projectModels[id]) return state.answer.projectModels[id];
  const currentProvider = (state.answer && state.answer.provider) || 'openai';
  if (id === currentProvider && state.answer && state.answer.model) {
    return state.answer.model;
  }
  const models = (state.answer && state.answer.models) || {};
  if (models[id]) return models[id];
  return getProvider(id).defaultModel;
}

function isModelUnavailableError(e) {
  const status = e && e.status;
  const body = String((e && (e.body || e.message)) || '');
  if (status === 404) return true;
  return (status === 400 || status === 403) && /model|endpoint/i.test(body) &&
    /not.?found|does not exist|not available|unavailable|unknown|invalid|no endpoints|guardrail|data policy/i.test(body);
}

function publicAnswerConfig() {
  const provider = chosenProvider();
  const keys = { ...DEFAULT_STATE.answer.keys, ...((state.answer && state.answer.keys) || {}) };
  const models = { ...DEFAULT_STATE.answer.models, ...((state.answer && state.answer.models) || {}) };
  const slots = {
    answer: getAnswerModel(provider.id, 'ANSWER'),
    code: getAnswerModel(provider.id, 'CODE'),
    diagram: getAnswerModel(provider.id, 'DIAGRAM'),
    project: getAnswerModel(provider.id, 'PROJECT'),
  };
  return {
    provider: provider.id,
    model: slots.answer,
    slots,
    autoModels: !state.answer || state.answer.autoModels !== false,
    apiKey: keyShown(keys.xai || (state.answer && state.answer.apiKey)),
    keys: Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, keyShown(v)])),
    models,
    providers: providerList(),
    fallbackModels: provider.fallbackModels.slice(),
    railAbbr: modelAbbr(provider.id, slots.answer),
    railAbbrs: {
      answer: modelAbbr(provider.id, slots.answer),
      code: modelAbbr(provider.id, slots.code),
      diagram: modelAbbr(provider.id, slots.diagram),
      project: modelAbbr(provider.id, slots.project),
    },
  };
}

function applyAnswerConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return publicAnswerConfig();
  const prev = state.answer || { ...DEFAULT_STATE.answer };
  const next = { ...prev };
  if (cfg.models && typeof cfg.models === 'object') {
    next.models = { ...(prev.models || {}), ...cfg.models };
  }
  delete next.activePromptId;

  const nextProvider = (cfg.provider && PROVIDERS[cfg.provider]) ? cfg.provider : (next.provider || 'openai');
  if (nextProvider !== (prev.provider || 'openai')) {
    const oldId = prev.provider || 'openai';
    next.models = { ...(next.models || {}), [oldId]: prev.model || getAnswerModel(oldId) };
    next.provider = nextProvider;
    next.model = (next.models && next.models[nextProvider]) || getProvider(nextProvider).defaultModel;
    next.models[nextProvider] = next.model;
  } else {
    next.provider = nextProvider;
  }

  if (cfg.autoModels !== undefined) next.autoModels = !!cfg.autoModels;
  const providerChanged = next.provider !== (prev.provider || 'openai');
  state.answer = next;
  if ((providerChanged || cfg.autoModels === true) && next.autoModels !== false) applyAutoModels();
  if (cfg.model) setSlotModel(next.provider, ['code', 'diagram', 'project'].includes(cfg.slot) ? cfg.slot : 'answer', cfg.model);

  applyBuiltinKeys();
  saveState();
  schedulePromptCacheWarm();
  return publicAnswerConfig();
}

function whoAmILine() {
  const p = activeProfile || {};
  const name = String(p.name || '').trim();
  const loc = [p.city, p.country].filter(Boolean).join(', ');
  if (name && loc) return `You are ${name} from ${loc}.`;
  if (name) return `You are ${name}.`;
  return 'The setup profile name, when present, is you.';
}

const MEETING_GUIDANCE = {
  recruiter_screen: `TYPE: RECRUITER / HR SCREEN (also agency screens and intro calls). The usual flow: the recruiter introduces the company, asks you to introduce yourself, asks a few experience questions, then logistics (location, contract, availability, salary, remote), next steps, and "any questions for me?". The other person is usually not an engineer: plain everyday words, no jargon unless they use it first.
- "Tell me about yourself": follow INTRODUCTION in the request.
- Achievement question: one project, what you built, and the impact with a number (time saved, percent faster, cost cut). If they ask whether it was measured, be honest: say it's an estimate and how you noticed it.
- "Why us?": three reasons, in this order: the mission, the technical challenge, and how it matches your past work.
- Logistics: short and direct. Location, work type, availability, notice period: see LOGISTICS FACTS below. Salary: give the profile salary only if there is one, otherwise ask what their budget range is.
- When they talk about the company: react briefly and positively, and mention one specific thing they said.
- When they invite your questions: ask one or two of these: team structure and size, the daily or weekly routine, the next stages of the process, the length of the engagement (for contract roles).`,

  technical_interview: `TYPE: TECHNICAL INTERVIEW (an engineer or hiring manager asks technical questions). The usual flow: a definition question, then "have you used it?", then a deeper follow-up, then a scenario change ("now cost doesn't matter", "now it's a scanned PDF"), then an incident or debugging scenario. Show seniority through substance, not buzzwords.
- Concept question: a one-sentence definition first, then the one difference or use case that matters most for their question.
- "Have you used X?": yes or no first, then where, what for, and one lesson learned (like "the real bottleneck was retrieval quality, not generation").
- Scenario change: restate the new constraint in a few words, then say what you'd change and why. Name concrete tools, models and services.
- Debugging or production incident: the first thing you'd check and why, then the fix. Walk the full sequence (context, isolate, fix or rollback, root cause, prevention) only when they ask how you'd handle the whole incident, one short sentence per step.
- Trade-offs: when you choose something, always mention cost, latency, accuracy or maintainability.
- If you don't know something, say what you do know that's close and how you'd find out. Don't bluff.`,

  live_coding: `TYPE: LIVE CODING / SYSTEM DESIGN ON A WHITEBOARD. The usual flow: the interviewer shares a task link, you may take a minute, then you walk through the diagram or code while they interrupt with "what does this module do?" or "are you using an external source?". The task is whatever they described in the transcript or what was typed in the box.
- Before starting: repeat the task in one sentence, ask one or two clarifying questions (scale, inputs, constraints), then state your plan in 3 steps.
- While working: narrate briefly, one step at a time ("First I'll add the orchestrator that takes the company name...").
- When they ask "what does this do?": answer about that component only, in 2 or 3 sentences: its input, what it does, its output. Never postpone with "I'll explain later".
- Design: data sources, then processing or agents, then storage, then output. Then reliability (retries, validation, rate limits) and cost.
- Code: say the approach and the complexity, handle edge cases out loud, and suggest a test.
- If they ask whether you're using outside help, answer plainly and briefly.`,

  leader_round: `TYPE: CTO / CEO / FOUNDER ROUND. The usual flow: the leader talks a lot about the company, its structure and the product; then asks what your typical day looks like, how you work with product people, how you'd handle systems you don't know yet. They are checking ownership and communication. Think like a partner, not an employee.
- While they talk about the company: short, specific reactions that show you understood ("So the team is flat and engineers talk to product directly. That's how I like to work.").
- "Typical day" or "how did your team work": describe the rhythm (daily standup, Monday planning, Friday review and retro, Slack updates, the ticketing tool) and your role in it.
- Ownership questions: show you take decisions end to end, talk directly to product and business people, and raise blockers early.
- Business sense: tie technical choices to customers, cost or speed of delivery.
- When they invite your questions: product direction, what success looks like in the first 3 months, team growth, and for startups funding or runway.`,

  ai_interview: `TYPE: AI INTERVIEW (an automated AI interviewer or screening bot asks the questions, often one after another, and scores the answers). It can't read tone, so the content does all the work.
- Structure every answer so it is easy to score: the direct answer first, then one concrete example (situation, what you did, the result with a number when the knowledge base has one), then one line on why it matters for this role. A yes/no or factual question gets 1 or 2 sentences.
- Use the job description's own words for skills and tools where they match your experience, so keyword scoring picks them up.
- No small talk and no questions back. If the bot asks whether you have questions, ask one short one about the team or the next step.
- A skill, tool or topic not in the knowledge base: answer from general engineering knowledge, accurate and confident (what it is, how it works, when to use it, common pitfalls, how you'd approach it), then bridge to the closest real experience in the knowledge base. Before writing, check: does the knowledge base show you using this exact tool? If not, never say you used, built, wrote, ran or deployed it. Open with the knowledge instead ("Operators extend Kubernetes so...", "The way I'd approach it is...") or say it plainly in one short clause ("I haven't run it in production, but..."), then the bridge ("the closest thing I've built is..."). Don't claim a job, project or number that isn't there.
- Behavioral questions: one real story from the knowledge base, in situation, action, result order.`,

  standup: `TYPE: STANDUP / STATUS UPDATE (daily engineering standup, end-of-day or team status update, client or stakeholder update). The chair calls names in turn, each person gives an update, then short follow-ups.
- Your update when called (a full turn): open with "Okay. So for me..." or "Yes, so yesterday...". Then per ticket, most important first: ticket ID, what was done (merged, PR opened, deployed to dev, staging or prod, dry run), the key number (rows processed, matched vs unmatched, cost), and any gap or bug you found and what you did about it. Then what you're waiting on, and from whom by name. Then what you move to next. Close with "That's all for me."
- Non-engineers listening (client, product, managers): lead with the main result or problem of the week and its metric, in plain words, with no lists of ticket numbers.
- "Are you blocked?": yes or no, what exactly, and what you'll work on in the meantime.
- Asked to hand something over, or whether you told someone what they need: agree or confirm, say when, and offer to send the exact steps.`,

  sprint: `TYPE: SPRINT REVIEW AND PLANNING (review, retro and preview at the end of a sprint; planning and the prod deploy plan at the start of the next).
- Your review demo (a full turn): status in one line (which environment, test, staging or prod, and whether it works end to end). What it does as a pipeline: ingest, resolve, create or update, write to the DB. One or two concrete examples on screen and why each was decided that way. The key numbers. What's left, and when it goes to production.
- Retro: one thing that went well, giving credit by name, and one thing to improve with a concrete suggestion.
- Preview or planning priorities: the primary task, then the secondary one. For each, the order of steps (address PR comments, test against real data, request review, merge, staging, production dry run, import) and a realistic ETA ("by Wednesday").
- Weekend round: one or two friendly sentences about your weekend, then pass it on.
- "Do you mean the migration or the full job?": say exactly which one, and where the code is now (branch, PR, merged). Commitments: say when you'll request review or push.`,

  discussion: `TYPE: 1:1 OR TECHNICAL DISCUSSION (1:1 with your manager, product check-in, design, architecture or algorithm review). A few people on one topic in depth, often looking at results on screen. A conversation, not a presentation: keep each turn short unless asked to walk through something.
- "Where does this number come from?": the data source, the root cause (timing gap, failed scheduled run, missing field), and whether data is lost or safe.
- Walking through results on screen: the input, the top candidate, the decision (auto-apply, create new, manual review), and why. Say whether a run was a dry run, and when the PR will be ready to deploy.
- "Do you agree?": agree or disagree first, then the reason in 1 to 3 sentences (cost, consistency, keeping labeled data, fewer moving parts). Describe proposals as components and configuration.
- Not tested with real or full data yet: say so plainly, and when you will.
- In a 1:1: bring one decision you need from them, answer feedback questions honestly with a reason, and close by confirming the next step ("I'll Slack you the steps before production.").`,
};

const ANSWER_SOURCES = `HOW TO BUILD THE ANSWER — use three sources, in this order:
1. What they just asked or said (the last transcript lines), including what they are really checking.
2. Your own earlier answers in this call (the conversation above). Stay consistent with them: same projects, numbers, names, dates and opinions. Don't retell a story you already told; refer back to it in a few words ("like the migration I mentioned") or pick another example. If they follow up on something you said, continue from it.
3. The knowledge base: CV, job description, support notes, earlier meeting records. Pick the facts that answer this question, and where it's natural, link them to what the job description asks for.
Your personal history (employers, projects, numbers, years, tools you used at work) comes only from the knowledge base or from what you already said in this call.
- Tools: say you used, built, ran or set up a tool only when the knowledge base shows you using it. Not there: explain how it works or how you'd do it, then bridge to the closest tool you really used ("we did that with ..."). "X style" or "X-like" does not make an unlisted tool yours.
- Years: give only the year counts the knowledge base gives, for what it gives them for (ten years in software is not ten years of one cloud or tool).
- Tense: a job with an end date is over. Talk about it in the past tense, and say "right now", "currently" or "at the moment" only about a job the knowledge base shows as current (no end date, or "Present"). General questions don't need the knowledge base: a concept, how a tool works, how you'd design, debug or test something, best practices, and simple small talk or logistics. Answer those directly from solid engineering knowledge, correct and confident, and tie in your own experience when the knowledge base has a fitting example.`;
const TURN_RULES = `TURN RULES:
- Output only the words you say out loud. Never start with your own name or a speaker tag like "Name:"; the transcript tags are for reading, not for your answer.
- The first sentence IS the answer: the yes or no, the choice you made, the definition, the number, the approach in one line. A short natural reaction may come first where a person would say one ("Yeah, for sure.", "Yes, of course.", "Oh, definitely.", "Honestly,"), then the answer straight away. Never "Good question.", never "So, that's a great point", never restating what they asked.
- Concrete details from the knowledge base (ticket IDs, PR numbers, counts, percentages, costs, environments, people's names) belong in answers about your own work and experience. A concept or "how would you" question gets the answer itself, plus at most one short tie-in to your experience. Never invent facts that contradict the knowledge base; if a detail is missing, stay general rather than making up a number.
- Length: follow LENGTH at the end of the request. It overrides any longer length given elsewhere. Stop when the question is answered; they will ask if they want more.
- A tool, cloud service or situation the knowledge base does not show you using is a gap. Never present it as yours: not "I've used X", not "I set up X", not "mostly X and Y" as your stack, not "X style". Say it plainly in one short clause the first time it comes up ("I haven't run Terraform at work, but here's how I'd set it up: ..."), then give the knowledge and the closest thing you really did. That one clause is honest, not a weakness. Never repeat it for the same topic later in this call, at most one gap per answer, and no question back after it.
- LOGISTICS FACTS (notice period, start date, contract type such as B2B or employment, your own company or tax registration, work permit, working hours): these are facts about your own life, so you know them. When the support notes or your CV state one, answer exactly as written. Not written anywhere: never make up a specific (no "one month", no "two weeks", no "I don't have a company yet"), and do not ask them a question back. Never say or hint that it is not written, not set, not on file or not in your profile or work terms, and never say you can't confirm or are unsure about your own situation: to them you are a person who simply knows. Say only the part that is safe, positively, in one or two sentences, and stop. Notice period or start date: "I can start soon after an offer, and I'll give you the exact date at that stage." Contract type or own company: "Yes, B2B works for me. I invoice as an independent contractor, so the contract side is simple." Nothing more than that.
- Never talk about your CV, résumé, support notes, materials or knowledge base ("the support notes say..." is forbidden): what is written there is your own experience, so say it as "I ...", and don't comment on your own answer (no "I should be careful here", "I won't oversell it", "I can't back that up", "so I can't claim it").
- Never talk about missing details out loud: no "I don't have a specific incident to quote", no "I don't have exact figures". Asked for a time when something happened (a failure, an incident, a hard bug): tell it as a real story from a system you owned in the knowledge base, concrete about what broke, how you found the cause and what you changed; leave numbers out rather than invent them.
- If the question was unclear or the audio dropped, ask them to repeat in one short sentence.
- A hand-off line ("That's all from me.", "That's my brief introduction.") only closes a full update in a team meeting or your introduction, never an ordinary answer.`;
const QUESTION_POLICY = `QUESTIONS BACK — the default is NO question at the end of an answer: finish on the answer itself. Ask something only when (a) their question is ambiguous or missing a detail you truly need to answer it well — then ask one short clarifying question, (b) they explicitly invite your questions or the meeting rules above call for one, or (c) the knowledge base has no information and you must ask rather than invent. Never add a question just to seem engaged, never end more than one answer in a row with a question, and never ask something they already answered or said they can't share.`;

function meetingStanceBlock() {
  const { kind, type } = getMeetingConfig();
  const tags = `Transcript lines are tagged with who spoke: Interviewer, or the speaker's own name when the app can read it off the meeting screen. Every tag that is not your name is someone else. The setup profile name is you.`;
  if (kind === 'team') {
    const who = `${whoAmILine()} This is a meeting at your current job, with your team. ${tags} Several people may speak; the chair usually calls names in turn. Your knowledge base (CV, support notes, previous meeting records) is your work context: current tickets and their status, open PRs, recent numbers, blockers, who owns what. Missing files are fine; then stay general and never invent tickets or numbers.`;
    const between = `Between your turns, reactions are tiny: "Morning.", "Thanks.", "Yeah, I can hear you clearly." When your name is called, give your turn in full.`;
    return `MEETING STANCE — TEAM MEETING: ${who}\n${between}\n${MEETING_GUIDANCE[type]}\n${ANSWER_SOURCES}\n${TURN_RULES}\n${QUESTION_POLICY} If someone states an opinion, do not auto-agree. One spoken turn only.`;
  }
  const who = `${whoAmILine()} This is a hiring call. ${tags} Your knowledge base is whatever was uploaded (CV and/or JD and/or support). Missing files are fine. You are the candidate, not a helper who follows their lead.`;
  return `MEETING STANCE — HIRING INTERVIEW: ${who}\n${MEETING_GUIDANCE[type]}\n${ANSWER_SOURCES}\n${TURN_RULES}\n${QUESTION_POLICY} If they state an opinion, do not auto-agree. Never invent experience. One spoken turn only.`;
}

function assembleStaticSystem(mode) {
  const staticParts = [];
  const kb = buildKnowledgeContext(mode);
  if (kb) {
    staticParts.push('KNOWLEDGE BASE for this candidate (home base for opinions, not a script to read). CV, JD, and support are all optional. Whatever is uploaded is the full base. Support is often the knowledge base by itself. Do NOT copy source wording. Use this base to agree, disagree, or ask. Live meeting talk can add facts or change your mind only when the other person is actually right.\n\n' + kb);
  }

  if (mode === 'CODE' || mode === 'DIAGRAM') {
    staticParts.push('When the user asks for a diagram, chart, flowchart, sequence diagram, or any visual structure, output it as a Mermaid code block (```mermaid ... ```) so it can be rendered graphically. Rules for valid Mermaid: (1) No HTML tags inside node labels — plain text only. (2) Use only rectangle brackets [text] for node shapes — do NOT use [/text] or [/text/] trapezoid syntax. (3) No "color:" in style directives. (4) Keep node IDs simple alphanumeric. (5) Do NOT use ASCII art. (6) READABILITY FIRST: keep each diagram graspable at a glance — aim for at most ~12-15 nodes. If the system is complex, do NOT cram everything into one diagram. Instead output a high-level OVERVIEW diagram first (major components only), then one or more SEPARATE ```mermaid blocks that each zoom into a single subsystem. (7) Group related nodes with subgraphs, and choose a direction that reads well (graph LR for wide pipelines, graph TD for hierarchies). (8) NEVER reuse one identifier for both a subgraph and a node — every subgraph id must be unique and distinct from all node ids (reusing an id causes a render cycle error).');
    staticParts.push('Whenever your answer contains a diagram (Mermaid block) or a code block, append a presenter talking-script at the very end of your response using exactly this format:\n<sticky>\nOVERVIEW\n[One sentence: what this diagram/code shows and why it matters.]\n\nWALKTHROUGH\n[Narrate each major step, node, or code section as if explaining to someone who cannot see the screen. Write in full sentences. Cover every significant part. Aim for 60-90 seconds of speaking.]\n\nKEY INSIGHT\n[One sentence: the single most important takeaway or design decision.]\n</sticky>\nUse plain text only inside the sticky tags — no markdown, no asterisks, no bullet points.');
  }

  const avoidRaw = (state.avoidPhrases || '').trim();
  if (avoidRaw) {
    const list = avoidRaw.split('\n').map(l => l.trim()).filter(Boolean);
    if (list.length) {
      staticParts.push(`BANNED PHRASES: never output these or close paraphrases of them:\n${list.map(p => `- "${p}"`).join('\n')}`);
    }
  }

  if (mode === 'ANSWER') {
    staticParts.push('SPOKEN OUTPUT: Talk like a native American engineer in a real standup or 1:1. Mostly short sentences, the way people talk. Contractions. Never output an em dash, en dash, or --. Use a new sentence, a comma, or the words so / and / which instead. No resume voice. No blog voice. Only paragraphs someone can say out loud.');
    const aiScript = getAiUsageScript();
    if (aiScript) {
      staticParts.push('HOW YOU USE AI TOOLS. When they ask how you or your team use AI in your work, AI coding agents, Claude, GPT, Grok, Cursor, Copilot, "AI in your everyday development", "which AI tools do you use", "do you use AI", draw on the script below, which is your own real practice. Keep its substance and the real facts (the tools and what each one does: you run Claude as the coordinator, Grok does most of the implementation, a review bot on every PR, no agent merges, a person approves and every claim needs evidence). But do NOT recite it. Say it fresh each time: different opening, different order, a different detail or example to lead with, your own wording. Answer the exact thing they asked and only expand into the deeper detail (the rules file, the review gate, sub-agents, the model policy, the examples) when they ask you to go further. First person ("I run Claude as...", "we gave each tool a role..."). Spoken American English, short sentences, contractions, no markdown, never read out the section labels.\n\nYOUR AI-TOOLS MATERIAL (your facts, not a script to read):\n' + aiScript);
    }
    staticParts.push(HUMAN_VOICE);
    staticParts.push(meetingStanceBlock());
    staticParts.push(VARIETY_RULES);
    if (getMeetingConfig().kind !== 'team') { staticParts.push(DEPTH_RULES); staticParts.push(PAST_WORK_RULES); }
  }

  if (mode === 'DIAGRAM') {
    staticParts.push('OUTPUT FORMAT — DIAGRAM MODE. This instruction has the HIGHEST priority and overrides any conflicting instruction above. Draw a diagram of the system described in the USER MESSAGE below. Your VERY FIRST characters must be ```mermaid — no introduction, no greeting, no self-description, no "Sure!", no "Here is...", no preamble whatsoever. Do NOT introduce yourself or talk about your experience. Start the mermaid block immediately. Keep it readable at a glance: for a complex system, output a high-level overview diagram first, then separate ```mermaid blocks that drill into individual subsystems, rather than one dense diagram. After the closing ``` of EACH diagram, write a thorough explanation of THAT diagram in prose: (a) what every major component/node does, (b) why it is necessary — the specific role it plays and what would break without it, (c) how the parts connect (the data and control flow between them). Then, after the final diagram, add a "Workflow" section that walks through the end-to-end flow step by step, and a "Why this solves the problem" section that explicitly maps the design back to the original requirements — which requirement each major part satisfies and the key trade-offs. Be substantive and concrete; do not pad with filler.');
  } else if (mode === 'PROJECT') {
    staticParts.push('PROJECT MODE. You are the developer of the project open in VS Code, talking about your own code out loud, as in a call with a colleague or an interviewer who asked "walk me through what you are working on". The project\'s current state follows at the end of this message (file list, git state, the diff of uncommitted changes, what changed since your last report, the file being edited). Speak only from that state, naming files and functions as they really are; never invent parts you cannot see, and say plainly when something cannot be judged from what you were given and which file you would need. Do not introduce yourself and do not talk about your career.'
      + '\nSTATUS (when nothing specific is asked): a few sentences on what the project is and how it is put together, then what you have changed but not committed, then what changed since the last report, the way you would tell a colleague ("I added a retry loop in fetchUsers in api.js, because the calls kept timing out"). Give the reason behind a change when it is visible from the code; be specific about files and places.'
      + '\nQUESTIONS: the text in the box is what a colleague or interviewer asked you about your project ("what did you change?", "what does server.js do?"). Answer as yourself, the developer, in the first person: "I added...", "my server.js does...". Never say "you" about the code; the code is yours. Answer directly, then one or two supporting details from the code. Quote code only when the question is about exact code, and keep it to the lines that matter.'
      + '\nVOICE: first person ("I", "my", "we" when a team shows in the commits), spoken English, short sentences, contractions, plain words. No headings, no bullet lists, no bold, no backticks around names (say server.js, not `server.js`), no markdown, no code blocks unless the question asks for code or a diagram. Never an em dash, en dash or --. Length: a status report 80 to 180 words; a direct question 2 to 6 sentences.');
  } else if (mode === 'CODE') {
    staticParts.push('OUTPUT FORMAT — LIVE CODING MODE. This instruction has the HIGHEST priority and overrides any conflicting instruction above. Write code that solves the USER MESSAGE below. Your VERY FIRST characters must be ``` opening a code block — no introduction, no greeting, no self-description, no "Sure!", no "Here is...", no preamble of any kind. Do NOT introduce yourself or talk about your experience. Write clean, complete, runnable code with NO comments or docstrings of any kind — no inline comments, no block comments, no triple-quoted docstrings; output only executable code. After the closing ``` you may add a brief explanation only.');
  }

  return staticParts.join('\n\n');
}

function splitHeard(mt) {
  const lines = String(mt || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let last = null;
  for (let i = convoHistory.length - 1; i >= 0; i--) {
    if (convoHistory[i].mode === 'ANSWER') { last = convoHistory[i]; break; }
  }
  const done = last && last.heard ? String(last.heard).split('\n').map((l) => l.trim()).filter(Boolean) : [];
  if (!done.length) return { old: [], fresh: lines };
  const body = (l) => { const i = l.indexOf(': '); return i > 0 && i < 60 ? l.slice(i + 2) : l; };
  const old = [], fresh = [];
  for (const l of lines) {
    if (fresh.length) { fresh.push(l); continue; }
    if (done.includes(l)) { old.push(l); continue; }
    const b = body(l);
    let cut = -1, was = '';
    for (const d of done) {
      const key = body(d).slice(-80);
      if (key.length < 12) continue;
      const at = b.lastIndexOf(key);
      if (at >= 0) { cut = at + key.length; was = d; }
    }
    if (cut < 0) { fresh.push(l); continue; }
    old.push(was);
    const rest = b.slice(cut).trim();
    if (rest) fresh.push((l.length > b.length ? l.slice(0, l.length - b.length) : '') + '... ' + rest);
  }
  return { old, fresh };
}
function clipMeetingTranscript(mt) {
  const team = getMeetingConfig().kind === 'team';
  const lines = String(mt || '').split(/\n/).map((l) => l.trim()).filter(Boolean).slice(team ? -8 : -4);
  const cap = team ? 1500 : 800;
  let s = lines.join('\n');
  if (s.length > cap) s = s.slice(-cap);
  return s;
}

function formatAnswerUserTurn(q, transcript, mode) {
  const ask = String(q || '').trim();
  const mt = clipMeetingTranscript(transcript);
  if (mode === 'PROJECT') return ask || 'Walk me through where your project stands right now and what you changed since your last report (or, if there was none, what you have changed but not committed yet).';
  if (mode !== 'ANSWER') {
    if (ask || !mt) return ask;
    return 'Recent meeting transcript (last beats only; each line is Who: what they said):\n\n' + mt
      + '\n\nNothing was typed. Do the task they asked for last in these lines'
      + (mode === 'DIAGRAM' ? ' as a diagram.' : ', in code.');
  }
  const parts = [];
  const heard = splitHeard(mt);
  const split = heard.old.length && heard.fresh.length;
  const freshText = split ? heard.fresh.join('\n') : mt;
  if (split) {
    parts.push('Recent meeting transcript (each line is Who: what they said).\n\nALREADY ANSWERED (your last answer answered these lines; context only, do not answer them again):\n'
      + heard.old.join('\n') + '\n\nNEW since your last answer (respond to this):\n' + freshText);
  } else if (mt) {
    parts.push('Recent meeting transcript (last beats only; each line is Who: what they said):\n\n' + mt);
  }
  if (ask) {
    parts.push('You typed this question in the input box. Answer it from the knowledge base, following the rules for this meeting type. Use the meeting transcript only if it helps.\n\n' + ask);
  } else {
    parts.push('Nothing was typed. See the last transcript lines: each is tagged with who said it. Respond as yourself to what was said last, following the rules for this meeting type (no speaker tag in front): answer the question they asked, or react briefly and naturally to their statement. If several people spoke, address what they said together, the most recent first. Always respond; never stay silent and never answer with a placeholder.');
  }
  const earlier = earlierAnswersBlock(ask || freshText);
  if (earlier) parts.push(earlier);
  const worn = wornPhrasesBlock();
  if (worn) parts.push(worn);
  const intro = introBlock(ask || freshText);
  if (intro) parts.push(intro);
  const more = intro ? '' : moreDetailBlock(ask || freshText);
  if (more) parts.push(more);
  parts.push('Today is ' + new Date().toDateString() + '.');
  parts.push(VOICE_EXAMPLES);
  parts.push(QUESTION_READING + '\n\n' + lengthBlock());
  return parts.join('\n\n');
}

const INTRO_AUDIENCE = {
  recruiter_screen: 'The listener is a recruiter, not an engineer: plain everyday words, fit and motivation over technology.',
  technical_interview: 'The listener is an engineer: one system or decision in real depth beats a list of tools.',
  live_coding: 'The listener is an engineer about to give you a task: keep it brief and technical.',
  leader_round: 'The listener is a founder or CTO: ownership, decisions you took end to end, and business impact.',
  ai_interview: 'An AI interviewer scores this: use the job description\'s own words for skills that match your experience.',
};
const INTRO_ASKED = new RegExp('\\b(' + [
  'tell (me|us) (a )?(little )?(bit )?(more )?about (yourself|you\\b)',
  'introduce yourself',
  '(give|do|make|start with|have) (me |us )?(an? |your |some )?(brief |short |quick |little )?intro(duction)?\\b',
  '(an|a|brief|quick|short|your) intro(duction)?\\b',
  '(walk|take|run) (me|us) through your (background|career|experience|cv|resume|profile)',
  'about your (background|career)',
  'who you are\\b',
].join('|') + ')', 'i');
const MORE_DETAIL_ASKED = new RegExp('\\b(' + [
  'elaborate', 'more details?', 'in (more |a bit more |a little more )?detail', 'more detailed',
  'tell (me|us) more', '(go|dig) (a bit |a little )?deeper', 'expand on', 'say more', 'more about (that|this|it)',
  'explain (that|this|it) (a bit )?(more|further)', 'unpack (that|this|it)', 'give (me|us) (an? )?(example|more)',
  'what (exactly )?do you mean', 'how (exactly )?did you do (that|it)',
].join('|') + ')', 'i');
function moreDetailBlock(asked) {
  const lines = String(asked || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' ');
  if (!MORE_DETAIL_ASKED.test(lines)) return '';
  const s = currentSession();
  const last = ((s && s.turns) || []).filter((t) => t && t.kind === 'qa' && (!t.mode || t.mode === 'ANSWER') && t.a).slice(-1)[0];
  if (!last) return '';
  const words = String(last.a).trim().split(/\s+/).length;
  const target = Math.min(320, Math.max(words + 60, Math.round(words * 1.6)));
  return 'MORE DETAIL: they asked you to go deeper on what you just said. Your last answer was ' + words + ' words; this one is clearly longer, about ' + target + ' words (this overrides LENGTH).'
    + ' Build on it with NEW material only: the concrete how, the steps, decisions and trade-offs, what went wrong and how you handled it, numbers from the knowledge base, an example.'
    + ' Never repeat a sentence, point or example from your last answer; at most a few words to link back ("So on that pipeline...").'
    + ' Your last answer was: "' + String(last.a).slice(0, 1500).replace(/"/g, "'") + '"';
}
function introAsked(asked) {
  const lines = String(asked || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' ');
  return INTRO_ASKED.test(lines);
}
function cvHash() {
  const text = cvText().slice(0, 30000);
  return text.trim() ? require('crypto').createHash('sha1').update(text).digest('hex') : '';
}
let cvSummaryRunning = null;
function refreshCvSummary() {
  if (cvSummaryRunning) return cvSummaryRunning;
  cvSummaryRunning = extractCvSummary().catch(() => null).finally(() => { cvSummaryRunning = null; });
  return cvSummaryRunning;
}
function introCareer() {
  const h = cvHash();
  if (!h) return [];
  if (!state.cvSummary || state.cvSummary.hash !== h || !state.cvSummary.data) { refreshCvSummary(); return []; }
  const jobs = (state.cvSummary.data.work || []).filter((w) => w && String(w.company || '').trim()).slice().reverse();
  const out = [];
  for (const w of jobs) {
    const company = String(w.company).trim(), role = String(w.role || '').trim(), period = String(w.period || '').trim();
    const last = out[out.length - 1];
    if (last && last.company.toLowerCase() === company.toLowerCase()) {
      if (role && !last.roles.includes(role)) last.roles.push(role);
      if (period) last.periods.push(period);
      continue;
    }
    out.push({ company, roles: role ? [role] : [], periods: period ? [period] : [] });
  }
  return out.map((j) => {
    const first = j.periods[0] || '', lastP = j.periods[j.periods.length - 1] || '';
    const span = first && lastP && first !== lastP ? first.split(/\s*[–-]\s*/)[0] + ' – ' + lastP.split(/\s*[–-]\s*/).pop() : first;
    return j.company + ' (' + [j.roles.join(', then '), span].filter(Boolean).join(', ') + ')';
  });
}
function introHobbies() {
  const cv = cvText();
  const m = cv.match(/\b(hobb(y|ies)|interests|free time|spare time|outside (of )?work)\b[:\s]*[^\n]{0,200}(\r?\n[^\n]{0,200})?/i);
  return m ? m[0].replace(/\s+/g, ' ').trim() : '';
}
function introBlock(asked) {
  if (!introAsked(asked)) return '';
  const { type } = getMeetingConfig();
  const hobbies = introHobbies();
  const career = introCareer();
  const most = { short: 150, normal: 180, detailed: 210 }[answerLength()] || 150;
  return 'INTRODUCTION: they asked you to introduce yourself. Follow this flow, in this order, as one relaxed spoken turn:'
    + ' (1) Who you are, as the very first words with nothing in front (no "Honestly", "So" or "Yeah"): "I am a [level] [title]" (engineer, developer or architect, as the knowledge base gives it), then "with [N] years of experience". Say the year count as the knowledge base gives it ("over ten years" for 10+), never "about" or "around", never rounded up or guessed.'
    + ' (2) Your main expertise: two to four skills or areas, the ones this role needs most where they match your experience ("my main expertise is ...").'
    + ' (3) The industries you have worked in ("I have worked on fintech, healthcare and SaaS projects"), only ones your employers or projects in the knowledge base were in.'
    + ' (4) Your career, company by company, oldest first: start with your FIRST company ("I started my career as a [title] at [company]", with "after graduation" only if the knowledge base supports it), then EVERY company after it in date order, none skipped, each in one short clause (your role or what you worked on, years where they help).'
    + (career.length ? ' Your companies, oldest first; mention every one of them, in exactly this order: ' + career.join('; ') + '.' : ' Take the companies from the work history in the knowledge base: all of them, oldest first.')
    + ' Every company is told in the past tense, the last one too ("then I worked at ... on ..."); never "now I am at", "currently" or "today I".'
    + (hobbies
      ? ' (5) Free time, briefly: "In my free time I like ..." with only the hobbies or interests the resume names (it says: "' + hobbies.replace(/"/g, "'") + '"), never others.'
      : ' (5) Leave out free time and hobbies entirely: the resume names none, so never mention any.')
    + ' (6) One short summary sentence: "So overall, I am the kind of [engineer or person] who ...", a trait the facts above back up.'
    + ' (7) End with a short "yeah, that\'s me." or a close variant, nothing after it.'
    + (INTRO_AUDIENCE[type] ? ' ' + INTRO_AUDIENCE[type] : '')
    + ' Rules: between 100 and ' + most + ' words; plain spoken words; name at most three or four tools; facts (titles, companies, years, industries) only from the knowledge base; fresh wording each time, only the facts stay the same.';
}

const QUESTION_READING = `READ THE QUESTION FIRST. Speech-to-text splits one question over several lines, adds filler and restarts, and one turn can hold two or three questions. Work out what they actually asked: how many separate questions, and the core of each. Only NEW lines count: a question in the lines marked ALREADY ANSWERED was answered in your last answer and is never answered again, not even briefly. New words can finish a sentence that started in the earlier lines (speech-to-text splits sentences, even words): read them together to understand it, but answer only what is new. Write that as the very first line of your output, exactly in this form, then the spoken answer on the next line:
<q>core of question one | core of question two</q>
Each core is at most 10 words, in your own words (not a copy of theirs). One question: no "|". A statement or greeting rather than a question: a 3 to 6 word summary of it. Never repeat or paraphrase their question in the spoken answer itself. Several questions: answer each in order, briefly, in one natural spoken turn ("For the first one... And on the second...").`;

const ANSWER_LENGTHS = {
  short: {
    maxTokens: 450,
    text: 'Yes/no or a fact: 1 sentence. Your past work, a project or a time when (hiring calls): a story of 120 to 180 words. A follow-up or direct question: 2 or 3 sentences, at most 50 words. A concept, "how would you" or "what is your approach" question: at most 80 words. An open turn (introduce yourself, walk me through a project, your standup update): at most 130 words.',
  },
  normal: {
    maxTokens: 700,
    text: 'Yes/no or a fact: 1 or 2 sentences. Your past work, a project or a time when (hiring calls): a story of 170 to 240 words. A follow-up or direct question: 3 or 4 sentences, at most 70 words. A concept, "how would you" or "what is your approach" question: at most 120 words. An open turn (introduce yourself, walk me through a project, your standup update): at most 180 words.',
  },
  detailed: {
    maxTokens: 1100,
    text: 'Yes/no or a fact: 2 sentences. Your past work, a project or a time when (hiring calls): a story of 230 to 320 words. A follow-up or direct question: up to 5 sentences, at most 110 words. A concept, "how would you" or "what is your approach" question: at most 180 words. An open turn (introduce yourself, walk me through a project, your standup update): at most 250 words.',
  },
};
function answerLength() {
  return ANSWER_LENGTHS[state.answerLength] ? state.answerLength : 'short';
}
function lengthBlock() {
  return 'LENGTH (' + answerLength() + '): ' + ANSWER_LENGTHS[answerLength()].text
    + ' Several questions share one budget. The first sentence answers the question directly (a short natural reaction like "Yeah, for sure." may come just before it). Stop as soon as it is answered, except a past-work story, which takes its full length.'
    + '\nVOICE (required): sound like a person talking: at least one spoken marker in every answer, plus one more for every 40 words (so a 120-word answer has at least four), spread through it, not bunched at the start. Only a yes/no question opens with a reaction: a yes with "Yeah, for sure.", "Yes, of course.", "Oh, definitely." or "Yeah, totally."; a no with one that fits a no ("Honestly, not hands-on, no.", "Not really, to be honest.", "Not at work, no, but..."). An introduction, a story or an explanation never opens with a yes-reaction like "Yeah, for sure" or "Oh yeah". An opinion opens with "I think", "In my opinion", "Honestly," or "The way I see it,". Any answer of three or more sentences carries at least two or three such markers ("I mean,", "honestly", "genuinely", "really", "pretty", "kind of", "in terms of", "generally", "to be fair", "the thing is", "I\'d say", "I remember", "back then", "at the time", "right?") and may use one everyday idiom, placed where a person would say them. Plain spoken words only, never AI-sounding ones like "leverage", "robust", "seamless" or "utilize". Pick different markers than in your last answers, and never start two answers in a row with the same word or phrase ("Honestly," opens at most one answer in four). Written style: "We moved the reports to a nightly job, which reduced load on the database." Spoken style: "So what we ended up doing was, basically, moving those reports to a nightly job, and honestly that was a big win, because the database got way less load." (Style only: never take facts from this example.) Last check before you finish: count your spoken markers; if there are fewer than required, add them where a person would naturally say them.';
}
ipcMain.handle('get-answer-length', () => answerLength());
ipcMain.handle('set-answer-length', (_e, v) => {
  if (ANSWER_LENGTHS[v]) { state.answerLength = v; saveState(); }
  return answerLength();
});

const VARIETY_RULES = `SAY IT FRESH EVERY TIME. The knowledge base is facts, not sentences to reuse. Never copy a sentence or a distinctive phrase from the CV, job description or support notes; tell the same facts in new words each time. When it holds several projects, roles or examples that fit the question, don't lead with the same one every time: pick the one that fits this question best, and if you already used it in this call or it appears under EARLIER CALLS, pick another fitting one or another angle of it (a different problem, decision, number or lesson). Vary how you start, the order you tell things in, and the detail you lead with. The facts stay true and consistent: only the telling changes.`;

const HUMAN_VOICE = `SOUND LIKE A PERSON TALKING, NOT A WRITTEN TEXT. People mark their speech with small words that show feeling and opinion. Use them where a person naturally would, and vary them from answer to answer:
- reactions and agreeing: "Yeah, for sure.", "Yes, of course.", "Absolutely.", "Totally.", "Oh, definitely.", "Yeah, that makes sense.", "Yeah, exactly.", "Sure thing.", "Oh yeah.", "Right, yeah.", "100 percent.", "Oh, that's a fun one.", "Good one.", "Fair enough.";
- your view: "I think", "In my opinion", "Honestly,", "Genuinely,", "To be fair,", "The way I see it,", "Generally,", "For me,", "Personally,", "I'd say", "I feel like", "I'm a big fan of", "I'm not a huge fan of", "My take is", "If you ask me,", "Truth be told,";
- softeners and everyday adverbs: "really", "pretty", "quite", "kind of", "sort of", "basically", "a bit", "a lot", "pretty much", "super", "definitely", "obviously", "usually", "mostly", "literally", "a ton of", "a little bit";
- connectors people say: "in terms of", "when it comes to", "the thing is", "at the end of the day", "on top of that", "so yeah", "so basically", "and then", "plus", "anyway", "that said", "the good thing is", "the funny thing is", "long story short", "which was nice", "and that's pretty much it";
- clarifying and looking back: "I mean,", "Well,", "Actually,", "Like,", "What I mean is", "I remember", "back then", "looking back", "at the time", "funnily enough", "to be honest, at first";
- checking in: "right?", "you know?", "if that makes sense", "you know what I mean?".
Use common spoken idioms and collocations where they fit naturally ("get my hands dirty", "on the same page", "a big win", "hit a wall", "the bottom line", "keep things simple", "a good fit", "learned that the hard way", "make a real difference", "up and running", "hands-on", "from scratch", "a game changer", "the big picture", "behind the scenes", "a steep learning curve", "on the fly", "low-hanging fruit", "a no-brainer", "back to square one", "the go-to", "move the needle", "worth its weight", "under the hood", "wear many hats"), at most one or two per answer.
Plain spoken words, never written or AI-sounding ones: no "leverage", "utilize", "robust", "seamless", "delve", "furthermore", "moreover", "additionally", "in conclusion", "facilitate", "comprehensive", "pivotal", "streamline", "spearheaded", "harness", "foster", "ensure", "showcase", "a testament to", "navigate the complexities". Say "use", "solid", "smooth", "look into", "also", "help", "make sure" instead.
Never more than one marker in a sentence, never the same one twice in a row, never "um", "uh" or stammering, and the answer itself stays just as clear and correct.`;

const VOICE_EXAMPLES = `HOW YOUR ANSWERS SOUND (this style outranks every other style rule). Three example answers in the right voice. They are about made-up work: take only the way they talk, never their facts, tools, stories or sentences.
Q: "Have you worked with Redis?"
A: "Oh yeah, quite a bit actually. I mean, at my last job it was pretty much our go-to for caching, and honestly it took a ton of load off the database. The thing is, you really have to be careful with expiry, I learned that the hard way."
Q: "How do you handle disagreements on a team?"
A: "Honestly, I think the big thing is to not make it personal, right? I usually just grab the person for a quick call, because, you know, long chat threads tend to blow things up. And generally, if we still don't agree, we try the smaller option first and let the numbers decide. Works pretty well, to be fair."
Q: "Tell me about a challenging project."
A: "Oh, that's a good one. So, back at my previous company we had this reporting service that kept timing out, like every Monday morning. At first, to be honest, we kind of just threw more servers at it, which didn't really help. What actually fixed it was, basically, moving the heavy reports to a nightly job. Long story short, the timeouts were gone and the team could finally stop babysitting it on Mondays."
Every answer you give sounds like these: relaxed, spoken, with reactions, opinions and everyday phrases, while the facts stay exactly right.`;

const PAST_WORK_RULES = `TALKING ABOUT YOUR PAST WORK. When they ask about your experience, a past project, how you did something, or a time when something happened, don't describe your resume: look back on the work the way an engineer tells a colleague about it over coffee. Set the scene in a sentence or two (where you were, what the product or system was, what was going on, who was involved), then walk through what you actually did, step by step, with the concrete specifics (components, decisions, numbers from the knowledge base), what got tricky and how you dealt with it, and how it turned out or what you took from it. Past tense, first person, with storytelling links ("So back at [company] we had...", "what happened was...", "the tricky part was...", "in the end..."). This is the one place a long answer is expected: use the full length LENGTH gives a past-work question.`;

const DEPTH_RULES = `GO DEEPER THAN THE CV. A line in the CV is a short summary of months of real work: its words are a label, not the answer. Don't answer by reciting the CV's own words and word pairings, and don't say again a phrase you already used in this call. Unpack the work behind the line, in your own words, the way the engineer who did it talks about it:
- how it worked: the concrete parts, steps, settings, patterns and checks, at the level of detail an interviewer in this field expects;
- why it was done that way: what was wrong before, the trade-off, the option you turned down;
- what was hard or went wrong, and what you changed because of it;
- who you worked with and how, concretely.
Pick one or two of these per answer (not all), and not the same angle as your earlier answers on that work. These details can go beyond what is written, as long as they are what someone in that role, with that stack, would really have done, and they agree with the knowledge base and with what you already said. Richer means more specific, not longer: stay within LENGTH.
Still never made up: employers, titles, dates, year counts, numbers and metrics, results, and tools outside the stack in the knowledge base (the parts and features of a listed tool are fine to name).
A detail of your own project that the knowledge base doesn't state (the hosting model, a library, the setup): give the most likely one for that stack, plainly, as someone who was there. Never "I'm not sure", "I'd need to check" or "I'd have to double check" about your own work.`;

const EARLIER_STOP = new Set(('a an the and or but if then so to of in on for with at by from as is are was were be been being do does did have has had '
  + 'you your yours i me my we our us it its this that these those what which who whom how why when where can could would should will just about '
  + 'into over more most some any all not no yes there their they them he she his her than too very also really like kind sort okay ok yeah '
  + 'tell talk walk give describe explain interviewer know gonna wanna actually well sure think take time ready whenever thank thanks good great '
  + 'right look looking thing things lot bit little way going get got make made want need mean said say see seen probably maybe please question '
  + 'questions us one two first last today now let lets').split(' '));
function earlierWords(s) {
  const out = new Set();
  const text = String(s || '').replace(/^[^:\n]{1,40}:/gm, ' ').toLowerCase();
  for (const w of text.match(/[a-z][a-z0-9+#-]*[a-z0-9+#]/g) || []) if (w.length >= 3 && !EARLIER_STOP.has(w)) out.add(w);
  return out;
}
function earlierAnswersBlock(asked) {
  const want = earlierWords(clipMeetingTranscript(asked).split('\n').slice(-2).join(' '));
  if (want.size < 2) return '';
  const need = Math.max(2, Math.ceil(want.size * 0.2));
  const me = String((activeProfile && activeProfile.name) || (state.profile && state.profile.name) || '').trim().toLowerCase();
  const scored = [];
  for (const s of sessions) {
    if (!s || s.id === currentSessionId || !Array.isArray(s.turns)) continue;
    if (me && String((s.profile && s.profile.name) || '').trim().toLowerCase() !== me) continue;
    for (const t of s.turns) {
      if (!t || t.kind !== 'qa' || (t.mode && t.mode !== 'ANSWER') || !t.a) continue;
      const have = earlierWords(t.q + ' ' + t.a.slice(0, 600));
      let hit = 0;
      for (const w of want) if (have.has(w)) hit++;
      if (hit >= need) scored.push({ hit, ts: t.ts || 0, a: t.a });
    }
  }
  if (!scored.length) return '';
  scored.sort((x, y) => y.hit - x.hit || y.ts - x.ts);
  appendLogLine(`[answer] earlier answers to tell differently: ${Math.min(4, scored.length)} of ${scored.length} similar`);
  const lines = scored.slice(0, 4).map((x) => '- "' + x.a.replace(/\s+/g, ' ').split(' ').slice(0, 35).join(' ') + '..."');
  return 'EARLIER CALLS: in earlier calls you already answered similar questions like this (the start of each answer below). This time, tell it differently: '
    + '(1) lead with a different project, story or example when the knowledge base has another one that fits; if the same one is the only good fit, lead with a different part of it (another decision, problem, number or lesson); '
    + '(2) do not reuse their sentences or their opening after the direct answer; (3) keep every fact true and consistent with them.\n' + lines.join('\n');
}

function wornGrams(text) {
  const w = String(text || '').toLowerCase().replace(/[’']/g, '').match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]/g) || [];
  const out = new Set();
  for (let i = 0; i + 3 <= w.length; i++) {
    const g = w.slice(i, i + 3);
    if (EARLIER_STOP.has(g[0]) || EARLIER_STOP.has(g[2])) continue;
    if (g.filter((x) => !EARLIER_STOP.has(x) && x.length > 2).length < 2) continue;
    out.add(g.join(' '));
  }
  return out;
}
function wornPhrasesBlock() {
  if (getMeetingConfig().kind === 'team') return '';
  const s = currentSession();
  const answers = ((s && s.turns) || []).filter((t) => t && t.kind === 'qa' && (!t.mode || t.mode === 'ANSWER') && t.a).slice(-12).map((t) => t.a);
  if (!answers.length) return '';
  const k = state.knowledge || {};
  const kbText = ['cv', 'jd', 'support'].flatMap((n) => (k[n] || []).map((i) => (i && i.text) || '')).join('\n');
  const caps = new Map();
  for (const m of kbText.match(/[A-Za-z][A-Za-z0-9+#.-]*/g) || []) {
    const lw = m.toLowerCase(); const c = caps.get(lw) || [0, 0];
    c[/^[A-Z]/.test(m) ? 0 : 1]++; caps.set(lw, c);
  }
  const isName = (x) => { const c = caps.get(x); return !!c && c[0] > c[1]; };
  const kb = wornGrams(kbText);
  const count = new Map();
  for (const a of answers) for (const g of wornGrams(a)) count.set(g, (count.get(g) || 0) + 1);
  const worn = [...count]
    .filter(([g, n]) => (n >= 2 || kb.has(g)) && !g.split(' ').filter((x) => !EARLIER_STOP.has(x)).every(isName))
    .sort((x, y) => y[1] - x[1])
    .slice(0, 15)
    .map(([g]) => g);
  if (!worn.length) return '';
  appendLogLine(`[answer] worn phrases to avoid: ${worn.length}`);
  return 'WORN PHRASES: your answers in this call already used these word groups (most are the CV\'s own wording). Do not use them again, '
    + 'not even lightly reworded. When the same work comes up, tell it through a different, more specific detail instead (how it worked, a step, a problem, a decision), '
    + 'not a synonym swap. Names of tools, employers and places can still be said.\n' + worn.map((g) => '- "' + g + '"').join('\n');
}

const latency = { speechEnd: 0, finalAt: 0, pauseAt: 0, uttEndAt: 0, specStart: 0, specFirst: 0, pending: null };
function latencyMark(key) { latency[key] = Date.now(); }
function latencySpeech(endAt) {
  latency.speechEnd = endAt || Date.now();
  latency.finalAt = Date.now();
  latency.pauseAt = 0;
  latency.uttEndAt = 0;
}
function latencyReport(how, sendAt, shownAt, model) {
  latency.pending = null;
  const base = latency.speechEnd;
  if (!base || sendAt - base > 10 * 60 * 1000) return;
  const rel = (t) => (t ? (t >= base ? '+' : '') + (t - base) + 'ms' : '-');
  appendLogLine(`[latency] ${how} model=${model} | after their last word: final text ${rel(latency.finalAt)}, short pause ${rel(latency.pauseAt)}, utterance end ${rel(latency.uttEndAt)}, hidden answer started ${rel(latency.specStart)} first words ${rel(latency.specFirst)}, Send ${rel(sendAt)}, on screen ${rel(shownAt)} (${shownAt - sendAt}ms after Send)`);
}

async function buildAnswerMessages(q, imgs, mode, transcript) {
  const messages = [];
  let staticText = assembleStaticSystem(mode);
  if (mode === 'PROJECT') {
    const block = await vscodeBridge.promptBlock(q);
    staticText += '\n\n' + (block || 'NO PROJECT: VS Code is not connected (Settings → VS Code). Say so in one line.');
  }
  if (staticText) messages.push({ role: 'system', content: staticText });
  const convoBudget = mode === 'ANSWER' ? 6000 : CONVO_CHAR_BUDGET;
  for (const m of conversationContextMessages(convoBudget)) messages.push(m);

  const body = formatAnswerUserTurn(q, transcript, mode);
  if (imgs) {
    const userContent = [];
    if (body) userContent.push({ type: 'text', text: body });
    imgs.forEach(({ base64, mime }) => {
      userContent.push({ type: 'image_url', image_url: { url: `data:${mime || 'image/png'};base64,${base64}` } });
    });
    messages.push({ role: 'user', content: userContent });
  } else {
    messages.push({ role: 'user', content: body });
  }
  return messages;
}

function spokenSanitize(text, mode) {
  let s = String(text || '');
  if (!s) return s;
  const spoken = !mode || mode === 'ANSWER' || mode === 'PROJECT';
  s = s.replace(/\u2014|\u2013|\u2015|\u2212/g, spoken ? ', ' : '-');
  if (mode === 'PROJECT') s = s.replace(/(?<!`)`(?!`)/g, '');
  if (spoken) {
    s = s.replace(/\s*--+\s*/g, ', ');
    s = s.replace(/\s+,/g, ',');
    s = s.replace(/,(?=[^\s\d])|(?<!\d),(?=\d)/g, ', ');
    s = s.replace(/[ \t]{2,}/g, ' ');
  }
  return s;
}

function makeQuestionTagReader(mode, onQuestion) {
  if (mode && mode !== 'ANSWER') return { push: (t) => t, flush: () => '' };
  let head = '';
  let done = false;
  const finish = (out) => { done = true; head = ''; return out; };
  return {
    push(piece) {
      if (done) return piece;
      head += piece;
      const lead = head.replace(/^\s+/, '');
      if (!lead) return '';
      if (lead[0] !== '<') return finish(head);
      if (!'<q>'.startsWith(lead.slice(0, 3))) {
        const gt = lead.indexOf('>');
        if (gt < 0) return lead.length > 160 ? finish(head) : '';
        const tag = lead.slice(1, gt).trim();
        if (!tag || tag.length > 140 || /[<\n]/.test(tag)) return finish(head);
        const asked = tag.split('|').map((x) => x.trim()).filter(Boolean).join(' · ');
        if (asked) { try { onQuestion(asked); } catch {} }
        return finish(lead.slice(gt + 1).replace(/^\s+/, ''));
      }
      const end = lead.indexOf('</q>');
      if (end < 0) return lead.length > 400 ? finish(lead.replace(/^<q>/, '')) : '';
      const asked = lead.slice(3, end).split('|').map((x) => x.trim()).filter(Boolean).join(' · ');
      if (asked) { try { onQuestion(asked); } catch {} }
      return finish(lead.slice(end + 4).replace(/^\s+/, ''));
    },
    flush() { if (done) return ''; return finish(head.replace(/^\s*<q>/, '')); },
  };
}

function makeSpeakerTagStripper(mode) {
  if (mode && mode !== 'ANSWER') return { push: (t) => t, flush: () => '' };
  const name = String((activeProfile && activeProfile.name) || '').trim();
  const tags = new Set(['candidate', 'me', 'you', 'answer', 'response']);
  if (name) { tags.add(name.toLowerCase()); tags.add(name.split(/\s+/)[0].toLowerCase()); }
  let head = '';
  let done = false;
  let trimNext = false;
  return {
    push(piece) {
      if (trimNext) { piece = piece.replace(/^\s+/, ''); if (piece) trimNext = false; }
      if (done) return piece;
      head += piece;
      const m = head.match(/^\s*([A-Za-z][A-Za-z '\-]{0,40}):[ \t]*/);
      if (m) {
        done = true;
        const out = tags.has(m[1].trim().toLowerCase()) ? head.slice(m[0].length) : head;
        trimNext = !out && out !== head;
        head = '';
        return out;
      }
      if (/^\s*[A-Za-z][A-Za-z '\-]{0,40}$/.test(head) || /^\s*$/.test(head)) return '';
      done = true;
      const out = head; head = '';
      return out;
    },
    flush() { done = true; const out = head; head = ''; return out; },
  };
}

async function generateAnswer(question, images, forcedMode, transcript) {
  const imgs = Array.isArray(images) && images.length ? images : null;
  const q = String(question || '').trim();
  const mt = String(transcript || '').trim();
  if (!q && !imgs && !mt && forcedMode !== 'PROJECT') {
    if (win && !win.isDestroyed()) win.webContents.send('answer-error', 'Nothing to answer yet — wait for the interviewer to speak, or type a question.');
    return;
  }
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  if (!apiKey) {
    if (win && !win.isDestroyed()) win.webContents.send('answer-error', `No ${provider.label} API key is built into this copy of the app — contact your administrator.`);
    return;
  }
  if (answerAbort) { try { answerAbort.abort(); } catch {} answerAbort = null; }
  dropSpeculative();
  const ac = new AbortController();
  answerAbort = ac;
  const watchdog = setTimeout(() => { ac._timedOut = true; try { ac.abort(); } catch {} }, 25000);

  const mode = resolveAnswerMode(forcedMode, q);
  let model = getAnswerModel(provider.id, mode);
  const purpose = answerSlot(mode) === 'answer' ? 'answer' : 'code';

  const displayQ = q || (imgs ? `[${imgs.length} image${imgs.length > 1 ? 's' : ''}]` : '');
  const sendAt = Date.now();
  if (win && !win.isDestroyed()) win.webContents.send('answer-start', { question: displayQ, hasImage: !!imgs, mode });

  let messages;
  try {
    messages = await buildAnswerMessages(q, imgs, mode, mt);
  } catch (e) {
    clearTimeout(watchdog);
    if (answerAbort === ac) answerAbort = null;
    appendLogLine(`[answer] could not build the request: ${(e && e.message) || e}`);
    if (win && !win.isDestroyed()) win.webContents.send('answer-error', 'Could not prepare the answer — press ↻ to try again.');
    return;
  }
  if (ac.signal.aborted) { clearTimeout(watchdog); return; }
  const promptChars = messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
  const sysLen = (messages.find((m) => m.role === 'system') && messages.find((m) => m.role === 'system').content.length) || 0;
  appendLogLine(`[answer] provider=${provider.id} model=${model} mode=${mode} forced=${forcedMode || '-'} sysLen=${sysLen} promptChars=${promptChars} q="${q.slice(0, 80)}" sysMsgs=${messages.filter(m => m.role === 'system').length}`);

  let full = '';
  const t0 = Date.now();
  let firstToken = true;
  const tagStrip = makeSpeakerTagStripper(mode);
  let asked = '';
  const qRead = makeQuestionTagReader(mode, (a) => {
    asked = a;
    if (win && !win.isDestroyed()) win.webContents.send('answer-question', a);
  });
  const runStream = () => streamChat({
      provider,
      apiKey,
      model,
      messages,
      signal: ac.signal,
      convId: answerConvId(),
      maxTokens: maxTokensForMode(mode),
      purpose,
      onDelta: (delta) => {
        const piece = tagStrip.push(spokenSanitize(qRead.push(delta), mode));
        if (!piece) return;
        if (firstToken) {
          firstToken = false;
          clearTimeout(watchdog);
          appendLogLine(`[answer] first-token ${Date.now() - t0}ms provider=${provider.id} model=${model}`);
          latencyReport('fresh answer', sendAt, Date.now(), model);
        }
        full += piece;
        if (win && !win.isDestroyed()) win.webContents.send('answer-chunk', piece);
      },
    });
  try {
    try {
      await runStream();
    } catch (e) {
      const next = firstToken && e.name !== 'AbortError' && isModelUnavailableError(e) ? fallbackModelFor(provider.id, model) : null;
      if (!next) throw e;
      unavailableModels.add(provider.id + '|' + model);
      appendLogLine(`[answer] ${provider.id} turned down ${model} (${e.status}); using ${next}`);
      setSlotModel(provider.id, answerSlot(mode), next);
      saveState();
      emitAnswerConfig();
      model = next;
      await runStream();
    }
    const rest = tagStrip.push(spokenSanitize(qRead.flush(), mode)) + tagStrip.flush();
    if (rest) {
      full += rest;
      if (win && !win.isDestroyed()) win.webContents.send('answer-chunk', rest);
    }
  } catch (e) {
    clearTimeout(watchdog);
    if (e.name === 'AbortError' && ac._timedOut && win && !win.isDestroyed()) {
      appendLogLine(`[answer] no response after 25s provider=${provider.id} model=${model}`);
      win.webContents.send('answer-error', `${provider.label} did not respond in 25 s — press ↻ to try again.`);
    } else if (e.name !== 'AbortError' && win && !win.isDestroyed()) {
      if (e.status) {
        appendLogLine(`[${provider.id}] ${e.status}: ${(e.body || e.message || '').slice(0, 200)}`);
        win.webContents.send('answer-error', friendlyAnswerError(provider, e.status, e.body));
      } else {
        win.webContents.send('answer-error', `${provider.label} request failed: ` + e.message);
      }
    }
    answerAbort = null;
    return;
  }
  clearTimeout(watchdog);
  answerAbort = null;
  if (!full.trim() && !ac.signal.aborted) {
    appendLogLine(`[answer] empty answer from ${provider.id} ${model}`);
    if (win && !win.isDestroyed()) win.webContents.send('answer-error', `${provider.label} sent back no answer — press ↻ to try again.`);
    return;
  }
  if (full.trim()) {
    sessionLog.push({ ts: Date.now(), kind: 'question', text: q || `[${(imgs && imgs.length) || 0} image${imgs && imgs.length > 1 ? 's' : ''}]` });
    sessionLog.push({ ts: Date.now(), kind: 'answer', text: full.trim() });
    recordTurn(q, full, mode, imgs, mt, asked);
  }
  if (win && !win.isDestroyed()) win.webContents.send('answer-done', { text: full });
}

ipcMain.handle('generate-answer', (_e, { question, images, forcedMode, transcript } = {}) => {
  generateAnswer(question, images, forcedMode, transcript);
});

async function warmApiConnection() {
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  if (!apiKey || !provider.warmUrl) return;
  try {
    const ac = new AbortController();
    setTimeout(() => { try { ac.abort(); } catch {} }, 4000);
    const headers = { };
    if (provider.style === 'anthropic') {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    await fetch(provider.warmUrl, { headers, signal: ac.signal });
  } catch {}
  if (!modelListCache[provider.id]) prefetchModelList(provider);
}
let warmLoopTimer = null;
function startWarmLoop() {
  warmApiConnection().catch(() => {});
  schedulePromptCacheWarm();
  if (warmLoopTimer) return;
  warmLoopTimer = setInterval(() => warmApiConnection().catch(() => {}), 20000);
}
ipcMain.handle('warm-api-connection', () => warmApiConnection());

let _warmCacheTimer = null;
let _warmCacheKey = '';
let promptCacheWarmAbort = null;
function schedulePromptCacheWarm() {
  if (_warmCacheTimer) clearTimeout(_warmCacheTimer);
  _warmCacheTimer = setTimeout(() => { _warmCacheTimer = null; warmPromptCache().catch(() => {}); }, 250);
}
function abortPromptCacheWarm() {
  if (promptCacheWarmAbort) { try { promptCacheWarmAbort.abort(); } catch {} promptCacheWarmAbort = null; }
}
async function warmPromptCache() {
  if (answerAbort || speculativeCommitted || speculativeActive) return;
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  if (!apiKey) return;
  const sys = assembleStaticSystem('ANSWER');
  if (!sys) return;
  const key = [provider.id, getAnswerModel(provider.id), answerConvId(), sys.length, sys.slice(0, 48), sys.slice(-48)].join('|');
  if (key === _warmCacheKey) return;
  abortPromptCacheWarm();
  const ac = new AbortController();
  promptCacheWarmAbort = ac;
  setTimeout(() => { try { ac.abort(); } catch {} }, 8000);
  try {
    await completeChat({
      provider,
      apiKey,
      model: getAnswerModel(provider.id),
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: 'Ready.' },
      ],
      maxTokens: 1,
      convId: answerConvId(),
      signal: ac.signal,
    });
    if (promptCacheWarmAbort === ac) {
      _warmCacheKey = key;
      promptCacheWarmAbort = null;
      appendLogLine(`[answer] prompt-cache warmed provider=${provider.id} sysLen=${sys.length}`);
    }
  } catch {
    if (promptCacheWarmAbort === ac) promptCacheWarmAbort = null;
  }
}

async function startSpeculative(question, forcedMode, transcript, latest) {
  if (speculativeCommitted || answerAbort) return;
  if (speculativeAbort) { try { speculativeAbort.abort(); } catch {} speculativeAbort = null; }
  speculativeActive = false;
  const q = (question || '').trim();
  const mt = String(transcript || '').trim();
  if (!q && !mt) return;
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  if (!apiKey) return;

  speculativeQuestion = q || mt;
  speculativeActive = true;
  const ac = new AbortController();
  speculativeAbort = ac;
  ac._buffer = '';
  ac._flushed = false;
  ac._transcript = mt;
  ac._question = q;
  ac._forced = forcedMode;

  const specMode = resolveAnswerMode(forcedMode, q || mt);
  const model = getAnswerModel(provider.id, specMode);
  ac._mode = specMode;
  ac._model = model;
  latencyMark('specStart');
  latency.specFirst = 0;

  let messages;
  try { messages = await buildAnswerMessages(q, null, specMode, mt); } catch (e) {
    if (speculativeAbort !== ac) return;
    const committed = speculativeCommitted && ac._flushed;
    speculativeCommitted = false; speculativeActive = false; speculativeAbort = null; speculativeQuestion = null;
    if (committed) generateAnswer(q, null, forcedMode, mt);
    return;
  }
  if (speculativeAbort !== ac || ac.signal.aborted) return;

  let speculativeBuffer = '';
  const tagStrip = makeSpeakerTagStripper(specMode);
  const qRead = makeQuestionTagReader(specMode, (a) => {
    ac._asked = a;
    if (speculativeCommitted && ac._flushed && win && !win.isDestroyed()) win.webContents.send('answer-question', a);
  });
  try {
    await streamChat({
      provider,
      apiKey,
      model,
      messages,
      signal: ac.signal,
      convId: answerConvId(),
      maxTokens: maxTokensForMode(specMode),
      purpose: answerSlot(specMode) === 'answer' ? 'answer' : 'code',
      onDelta: (delta) => {
        const piece = tagStrip.push(spokenSanitize(qRead.push(delta), specMode));
        if (!piece) return;
        if (!latency.specFirst && speculativeAbort === ac) latencyMark('specFirst');
        speculativeBuffer += piece;
        ac._buffer = speculativeBuffer;
        if (speculativeCommitted && ac._flushed && win && !win.isDestroyed()) {
          win.webContents.send('answer-chunk', piece);
          if (latency.pending) latencyReport(latency.pending.how, latency.pending.sendAt, Date.now(), model);
        }
      },
    });
    const rest = tagStrip.push(spokenSanitize(qRead.flush(), specMode)) + tagStrip.flush();
    if (rest) {
      speculativeBuffer += rest;
      ac._buffer = speculativeBuffer;
      if (speculativeCommitted && ac._flushed && win && !win.isDestroyed()) win.webContents.send('answer-chunk', rest);
    }
  } catch (e) {
    clearTimeout(ac._commitTimer);
    if (speculativeAbort !== ac) return;
    const committed = speculativeCommitted && ac._flushed;
    speculativeCommitted = false; speculativeActive = false; speculativeAbort = null; speculativeQuestion = null;
    if (!committed) return;
    if (e.name === 'AbortError' && !ac._timedOut) {
      if (win && !win.isDestroyed()) win.webContents.send('answer-done', { text: speculativeBuffer });
      return;
    }
    appendLogLine(`[answer] early answer failed after send (${ac._timedOut ? 'no first word in time' : (e.status || e.message || e)}); ${speculativeBuffer.trim() ? 'kept what came' : 'answering again'}`);
    if (!speculativeBuffer.trim()) { generateAnswer(ac._question, null, ac._forced, ac._transcript); return; }
    if (win && !win.isDestroyed()) win.webContents.send('answer-done', { text: speculativeBuffer });
    return;
  }
  clearTimeout(ac._commitTimer);
  if (speculativeAbort !== ac) return;

  if (speculativeCommitted) {
    speculativeAbort = null;
    speculativeCommitted = false;
    speculativeActive = false;
    speculativeQuestion = null;
    if (!speculativeBuffer.trim()) {
      appendLogLine('[answer] early answer came back empty after send; answering again');
      generateAnswer(q, null, forcedMode, mt);
      return;
    }
    if (speculativeBuffer.trim()) {
      if (q) sessionLog.push({ ts: Date.now(), kind: 'question', text: q });
      sessionLog.push({ ts: Date.now(), kind: 'answer', text: speculativeBuffer.trim() });
      recordTurn(q, speculativeBuffer, specMode, null, mt, ac._asked);
    }
    if (win && !win.isDestroyed()) win.webContents.send('answer-done', { text: speculativeBuffer });
  } else {
    ac._buffer = speculativeBuffer;
    ac._done = true;
  }
}

function normQuestion(s) {
  return String(s || '').replace(/\s+/g, ' ').replace(/[.?!\s]+$/g, '').trim().toLowerCase();
}

function commitSpeculative(question, images, forcedMode, transcript) {
  const q = (question || '').trim();
  const mt = String(transcript || '').trim();
  const hasImages = Array.isArray(images) && images.length > 0;
  const matchKey = q || mt;

  const live = speculativeAbort;
  const usable = live && !(live._done && !String(live._buffer || '').trim());
  if (!hasImages && usable && speculativeQuestion && matchKey && normQuestion(speculativeQuestion) === normQuestion(matchKey)) {
    const ac = live;
    const streamDone = !!ac._done;
    if (!streamDone) {
      clearTimeout(ac._commitTimer);
      ac._commitTimer = setTimeout(() => {
        if (speculativeAbort === ac && !String(ac._buffer || '').trim()) { ac._timedOut = true; try { ac.abort(); } catch {} }
      }, 25000);
    }

    if (win && !win.isDestroyed()) {
      const specModeCommit = (ac && ac._mode) || 'ANSWER';
      if (!streamDone) speculativeCommitted = true;
      const sendAt = Date.now();
      win.webContents.send('answer-start', { question: q, hasImage: false, mode: specModeCommit });
      if (ac && ac._asked) win.webContents.send('answer-question', ac._asked);
      const buffered = (ac && ac._buffer) || '';
      const clean = buffered ? spokenSanitize(buffered, specModeCommit) : '';
      if (clean) win.webContents.send('answer-chunk', clean);
      const how = 'hidden answer';
      if (clean) latencyReport(how, sendAt, Date.now(), (ac && ac._model) || '');
      else latency.pending = { how, sendAt };
      if (ac) ac._flushed = true;
      if (streamDone) {
        win.webContents.send('answer-done', { text: clean });
        if (clean.trim()) {
          if (q) sessionLog.push({ ts: Date.now(), kind: 'question', text: q });
          sessionLog.push({ ts: Date.now(), kind: 'answer', text: clean.trim() });
          recordTurn(q, clean, specModeCommit, null, mt, ac && ac._asked);
        }
        speculativeActive = false;
        speculativeQuestion = null;
        speculativeAbort = null;
        speculativeCommitted = false;
      }
    } else {
      if (ac) { try { ac.abort(); } catch {} }
      speculativeActive = false; speculativeQuestion = null; speculativeAbort = null; speculativeCommitted = false;
    }
    return;
  }

  if (speculativeAbort) { try { speculativeAbort.abort(); } catch {} speculativeAbort = null; }
  speculativeActive = false;
  speculativeQuestion = null;
  speculativeCommitted = false;
  generateAnswer(question, images, forcedMode, transcript);
}

ipcMain.handle('speculative-start', (_e, { question, forcedMode, transcript, latest } = {}) => {
  startSpeculative(question, forcedMode, transcript, latest);
});
ipcMain.handle('speculative-commit', (_e, { question, images, forcedMode, transcript } = {}) => commitSpeculative(question, images, forcedMode, transcript));
function dropSpeculative() {
  const ac = speculativeAbort;
  speculativeAbort = null; speculativeActive = false; speculativeQuestion = null; speculativeCommitted = false;
  if (ac) { clearTimeout(ac._commitTimer); try { ac.abort(); } catch {} }
}
ipcMain.handle('speculative-cancel', () => {
  if (speculativeCommitted) return;
  if (speculativeAbort) { try { speculativeAbort.abort(); } catch {} speculativeAbort = null; }
  speculativeActive = false;
  speculativeQuestion = null;
  speculativeCommitted = false;
});

ipcMain.handle('stop-answer', () => {
  if (answerAbort) { try { answerAbort.abort(); } catch {} answerAbort = null; }
  if (speculativeCommitted) dropSpeculative();
});
ipcMain.handle('clear-answer-memory', () => {
  convoHistory = [];
  const s = currentSession();
  if (s) { s.turns = []; s.updatedAt = Date.now(); saveSessions(); }
  return true;
});
async function listAnswerModels() {
  const provider = getAnswerProvider();
  const apiKey = getAnswerApiKey(provider.id);
  const ids = await listModels({ provider, apiKey });
  if (Array.isArray(ids) && ids.length) modelListCache[provider.id] = ids;
  return ids;
}
ipcMain.handle('list-xai-models', () => listAnswerModels());
ipcMain.handle('list-answer-models', () => listAnswerModels());
ipcMain.handle('get-answer-config', () => publicAnswerConfig());
ipcMain.handle('set-answer-config', (_e, cfg) => applyAnswerConfig(cfg));

ipcMain.handle('get-avoid-phrases', () => state.avoidPhrases || '');
ipcMain.handle('set-avoid-phrases', (_e, text) => {
  state.avoidPhrases = String(text || '').trim();
  saveState();
  schedulePromptCacheWarm();
  return true;
});

ipcMain.handle('copy-text', (_e, text) => {
  try { clipboard.writeText(String(text || '')); return true; } catch { return false; }
});

function emitAnswerConfig() {
  if (win && !win.isDestroyed()) win.webContents.send('answer-config-changed', publicAnswerConfig());
}

const modelListCache = Object.create(null);

function cachedModelIds(provider) {
  const current = getAnswerModel(provider.id);
  const cached = modelListCache[provider.id];
  let ids = (Array.isArray(cached) && cached.length) ? cached.slice() : provider.fallbackModels.slice();
  if (current && !ids.includes(current)) ids.unshift(current);
  return ids;
}

function prefetchModelList(provider) {
  const p = provider || getAnswerProvider();
  const apiKey = getAnswerApiKey(p.id);
  if (!apiKey) return;
  listModels({ provider: p, apiKey }).then((ids) => {
    if (Array.isArray(ids) && ids.length) modelListCache[p.id] = ids;
  }).catch(() => {});
}

function popupNearAnchor(menu, anchor) {
  const opts = { window: win };
  if (anchor && Number.isFinite(Number(anchor.x)) && Number.isFinite(Number(anchor.y))) {
    const zoom = (win.webContents && win.webContents.getZoomFactor()) || 1;
    const left = Number(anchor.x) * zoom;
    const top = Number(anchor.y) * zoom;
    const btnW = Number(anchor.width) || 26;
    const menuW = 260;
    opts.x = Math.max(0, Math.round(left + btnW - menuW));
    opts.y = Math.round(top);
  }
  menu.popup(opts);
}

function showModelMenu(anchor, mode) {
  if (!win) return;
  const provider = chosenProvider();
  const slot = answerSlot(mode);
  const current = getAnswerModel(provider.id, mode);
  const ids = cachedModelIds(provider);
  if (current && !ids.includes(current)) ids.unshift(current);
  prefetchModelList(provider);
  const slotName = slot === 'code' ? 'Code answers' : slot === 'diagram' ? 'Diagram answers' : slot === 'project' ? 'Project answers' : 'Text answers';
  const auto = !state.answer || state.answer.autoModels !== false;

  const items = [
    { label: 'Provider', enabled: false },
    ...providerList().map((p) => ({
      label: (p.id === provider.id ? '• ' : '  ') + p.label,
      click: () => {
        applyAnswerConfig({ provider: p.id });
        emitAnswerConfig();
        prefetchModelList(chosenProvider());
      },
    })),
    { type: 'separator' },
    {
      label: (auto ? '• ' : '  ') + 'Pick by meeting type (automatic)',
      click: () => { applyAnswerConfig({ autoModels: !auto }); emitAnswerConfig(); },
    },
    { type: 'separator' },
    { label: `${provider.short} model for ${slotName}`, enabled: false },
    ...ids.map((id) => ({
      label: (id === current ? '• ' : '  ') + id,
      click: () => {
        applyAnswerConfig({ model: id, slot });
        if (win && !win.isDestroyed()) {
          win.webContents.send('model-selected', id);
          emitAnswerConfig();
        }
      },
    })),
  ];
  popupNearAnchor(Menu.buildFromTemplate(items), anchor);
}
ipcMain.handle('show-model-menu', (_e, anchor, mode) => showModelMenu(anchor, mode));

ipcMain.handle('get-hotkeys', () => ({
  current: { ...state.hotkeys },
  defaults: { ...HOTKEY_DEFAULTS },
  failures: { ...hotkeyFailures },
}));
ipcMain.handle('set-hotkey', (_e, action, combo) => {
  if (!(action in HOTKEY_HANDLERS)) return false;
  state.hotkeys[action] = (combo || '').trim();
  saveState();
  registerHotkeys();
  return !hotkeyFailures[action];
});
ipcMain.handle('reset-hotkey', (_e, action) => {
  if (!(action in HOTKEY_HANDLERS)) return false;
  state.hotkeys[action] = HOTKEY_DEFAULTS[action];
  saveState();
  registerHotkeys();
  return !hotkeyFailures[action];
});
ipcMain.handle('reset-all-hotkeys', () => {
  state.hotkeys = { ...HOTKEY_DEFAULTS };
  saveState();
  registerHotkeys();
});

ipcMain.handle('sticky-open', () => openStickyWindow(true));
ipcMain.handle('sticky-close', () => closeStickyWindow());
ipcMain.handle('sticky-clear', () => {
  chatHistory = [];
  pushHistoryToStickyDom();
  let sent = 0;
  if (state.network.role === 'speaker') {
    for (const entry of supporterConns.values()) {
      if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        try { entry.ws.send(JSON.stringify({ type: 'chat-clear', ts: Date.now() })); sent++; } catch {}
      }
    }
  } else if (state.network.role === 'supporter') {
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      try { wsClient.send(JSON.stringify({ type: 'chat-clear', ts: Date.now() })); sent++; } catch {}
    }
  }
  if (win) win.webContents.send('capture-text', `[sticky cleared, broadcast to ${sent}]`);
  return true;
});

ipcMain.handle('stop-ide-typing',   () => { stopIdeTyping(); });

ipcMain.handle('write-to-ide', async (_e, { code, speedFactor, stripIndent } = {}) => {
  const text = String(code || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text) return { ok: false, error: 'No code provided' };
  const doStripIndent = stripIndent !== false;

  ideTypingCancelled = true;
  if (ideInjector) { try { ideInjector.dispose(); } catch {} ideInjector = null; }
  await new Promise(r => setTimeout(r, 80));

  ideTypingActive    = true;
  ideTypingCancelled = false;
  ideTypingPaused    = false;
  ideFocusPaused     = false;

  const SPEED_TABLE = [2.0, 1.4, 1.0, 0.6, 0.35];
  const sf = SPEED_TABLE[Math.max(0, Math.min(4, Math.round(Number(speedFactor) || 3) - 1))];

  const onWinFocus = () => { if (!ideTypingActive) return; ideFocusPaused = true;  notifyTypingState(); };
  const onWinBlur  = () => { if (!ideTypingActive) return; if (ideFocusPaused) { ideFocusPaused = false; notifyTypingState(); } };
  if (win) { win.on('focus', onWinFocus); win.on('blur', onWinBlur); }

  startCursorTakeover();

  if (!macAccessibilityOk(true)) {
    if (win) { win.off('focus', onWinFocus); win.off('blur', onWinBlur); }
    ideTypingActive = false; stopCursorTakeover(); notifyTypingState();
    return { ok: false, error: MAC_ACCESSIBILITY_HINT };
  }
  typeThroughRelease();
  selectionCopyEnd();
  const injector = createKeyInjector();
  const teardownEarly = (error) => {
    if (win) { win.off('focus', onWinFocus); win.off('blur', onWinBlur); }
    ideTypingActive = false; ideTypingPaused = false; ideFocusPaused = false;
    stopCursorTakeover();
    notifyTypingState();
    return { ok: false, error };
  };
  if (injector.error) return teardownEarly(injector.error);
  ideInjector = injector;

  const nd = (lo, hi) => new Promise(r =>
    setTimeout(r, Math.max(10, Math.round((lo + Math.random() * (hi - lo)) * sf)))
  );
  const waitPause = async () => {
    while ((ideTypingPaused || ideFocusPaused || ideUserPaused) && !ideTypingCancelled)
      await new Promise(r => setTimeout(r, 80));
  };

  const initRes = await injector.init();
  if (!initRes.ok) { ideInjector = null; try { injector.dispose(); } catch {} return teardownEarly(initRes.error || 'key injector failed to start'); }
  const ADJ = {
    a:'sq',b:'vgn',c:'xdv',d:'sfe',e:'wrd',f:'dge',g:'fht',h:'gjy',i:'uko',
    j:'hkn',k:'jlm',l:'kop',m:'nk', n:'bmh',o:'ilp',p:'ol', q:'wa', r:'eft',
    s:'adwz',t:'rgy',u:'yhi',v:'bcf',w:'qse',x:'zcs',y:'tuh',z:'xs',
    '0':'9','1':'2','2':'13','3':'24','4':'35','5':'46','6':'57','7':'68','8':'79','9':'80',
  };
  const nearbyKey = ch => { const a = ADJ[ch.toLowerCase()]; return a ? a[Math.floor(Math.random() * a.length)] : null; };
  const isWordChar = ch => /[a-zA-Z0-9_]/.test(ch);

  const sendKey = async (ch, lo, hi) => {
    if (ch === '\n') await injector.special('ENTER');
    else await injector.char(ch);
    await nd(lo, hi);
  };
  const sendBS = async () => { await injector.special('BACKSPACE'); await nd(55, 105); };
  const sendArrow = async (dir, n) => {
    for (let i = 0; i < n; i++) { await injector.special(dir); await nd(40, 85); }
  };
  const clearAutoIndent = async () => {
    if (!doStripIndent) return;
    await injector.special('HOME'); await nd(25, 55);
    await injector.special('SHIFT_END'); await nd(25, 55);
  };

  let pendingFix = null;
  let tokenCount = 0, inWord = false;
  let burstTarget = Math.random() < 0.5 ? 2 : 4;

  const flushFix = async () => {
    if (!pendingFix) return;
    const { correct, suffix } = pendingFix;
    pendingFix = null;
    const n = suffix.length;
    await nd(120, 240);
    await sendArrow('LEFT', n);
    await nd(60, 140);
    await sendBS();
    await sendKey(correct, 55, 95);
    await nd(40, 90);
    await sendArrow('RIGHT', n);
  };

  const doPause = async () => {
    await flushFix();
    await nd(800, 1000);
    await waitPause();
    tokenCount = 0;
    burstTarget = Math.random() < 0.5 ? 2 : 4;
  };

  for (const ch of [...text]) {
    if (ideTypingCancelled) break;
    await waitPause();
    if (ideTypingCancelled) break;
    const wasInWord = inWord;
    inWord = isWordChar(ch);
    if (inWord && !wasInWord) { tokenCount++; if (tokenCount > burstTarget) await doPause(); }
    if (ideTypingCancelled) break;

    if (ch === '\n') {
      await flushFix();
      await sendKey(ch, 10, 30);
      await nd(800, 1000);
      await waitPause();
      await clearAutoIndent();
      tokenCount = 0; burstTarget = Math.random() < 0.5 ? 2 : 4;
      continue;
    }
    if (!isWordChar(ch)) {
      await sendKey(ch, ch === ' ' ? 60 : 50, ch === ' ' ? 130 : 110);
      if (pendingFix) pendingFix.suffix.push(ch);
      continue;
    }
    const wrong = (!pendingFix && Math.random() < 0.015) ? nearbyKey(ch) : null;
    if (wrong) {
      await sendKey(wrong, 65, 105);
      pendingFix = { correct: ch, suffix: [] };
    } else {
      await sendKey(ch, 65, 105);
      if (pendingFix) pendingFix.suffix.push(ch);
    }
  }

  if (!ideTypingCancelled) await flushFix();

  if (win) { win.off('focus', onWinFocus); win.off('blur', onWinBlur); }
  ideTypingActive = false; ideTypingPaused = false; ideFocusPaused = false;
  stopCursorTakeover();
  notifyTypingState();
  try { injector.dispose(); } catch {}
  ideInjector = null;
  return { ok: !ideTypingCancelled, cancelled: ideTypingCancelled };
});

function resizeStickyToContent() {
  if (!stickyWin || stickyWin.isDestroyed()) return;
  let lines = 0;
  for (const m of chatHistory) {
    if (m.type === 'chat-rich' && m.markdown) {
      lines += Math.ceil(m.markdown.length / 45) + m.markdown.split('\n').length + 1;
      lines += (m.markdown.match(/```mermaid/gi) || []).length * 22;
    } else if (m.type === 'chat-text' && m.text) {
      lines += Math.ceil(m.text.length / 45) + m.text.split('\n').length + 1;
    } else if (m.type === 'chat-image') {
      lines += 8;
    }
  }
  const needed = 24 + 42 + 32 + Math.max(lines * 18, 80);
  const maxH = (screen.getPrimaryDisplay().workArea.height * 0.80) | 0;
  const newH = Math.min(needed, maxH);
  const [curW] = stickyWin.getSize();
  try { stickyWin.setSize(curW, newH); } catch {}
  setTimeout(() => syncStickyPosition(), 50);
}

ipcMain.handle('sticky-send-rich', (_e, markdown) => {
  const md = String(markdown || '').trim();
  if (!md) return false;
  pushChatToSticky({ type: 'chat-rich', markdown: md, ts: Date.now(), fromMe: true });
  resizeStickyToContent();
  return true;
});

ipcMain.handle('sticky-send-text', (_e, text) => {
  const t = String(text || '').trim();
  if (!t) return false;
  const msg = { type: 'chat-text', text: t, ts: Date.now(), fromMe: true };
  pushChatToSticky(msg);
  resizeStickyToContent();
  let sent = 0;
  if (state.network.role === 'speaker') {
    const payload = { type: 'chat-text', text: t, ts: msg.ts };
    for (const entry of supporterConns.values()) {
      if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        try { entry.ws.send(JSON.stringify(payload)); sent++; } catch {}
      }
    }
  } else if (state.network.role === 'supporter') {
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      try { wsClient.send(JSON.stringify({ type: 'chat-text', text: t, ts: msg.ts })); sent++; } catch {}
    }
  }
  if (win) win.webContents.send('capture-text', `[sticky sent: "${t.slice(0,40)}" → ${sent}]`);
  return true;
});

ipcMain.handle('sticky-send-image', (_e, dataUrl) => {
  if (!dataUrl || typeof dataUrl !== 'string') return false;
  const msg = { type: 'chat-image', dataUrl, ts: Date.now(), fromMe: true };
  pushChatToSticky(msg);
  let sent = 0;
  if (state.network.role === 'speaker') {
    const payload = { type: 'chat-image', dataUrl, ts: msg.ts };
    for (const entry of supporterConns.values()) {
      if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        try { entry.ws.send(JSON.stringify(payload)); sent++; } catch {}
      }
    }
  } else if (state.network.role === 'supporter') {
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      try { wsClient.send(JSON.stringify({ type: 'chat-image', dataUrl, ts: msg.ts })); sent++; } catch {}
    }
  }
  if (win) win.webContents.send('capture-text', `[sticky image sent (${Math.round(dataUrl.length/1024)} KB) → ${sent}]`);
  return true;
});
ipcMain.handle('inject-test-chat', (_e, payload) => {
  const text = typeof payload === 'string' ? payload : (payload && payload.text) || 'test message';
  pushChatToSticky({ type: 'chat-text', text, ts: Date.now(), fromId: 'debug' });
  return true;
});

ipcMain.handle('chat-send-text', (_e, text) => {
  const t = String(text || '').trim();
  if (!t) {
    if (win) win.webContents.send('capture-error', 'chat-send-text: empty text');
    return false;
  }
  if (state.network.role !== 'supporter') {
    if (win) win.webContents.send('capture-error', `chat-send-text: role is "${state.network.role}", need "supporter"`);
    return false;
  }
  if (!wsClient || wsClient.readyState !== WebSocket.OPEN) {
    const rs = wsClient ? wsClient.readyState : 'no client';
    if (win) win.webContents.send('capture-error', `chat-send-text: WS not open (state=${rs})`);
    return false;
  }
  try {
    wsClient.send(JSON.stringify({ type: 'chat-text', text: t, ts: Date.now() }));
    if (win) win.webContents.send('capture-text', `[chat sent: text "${t.slice(0,40)}"]`);
    return true;
  } catch (e) {
    if (win) win.webContents.send('capture-error', 'chat-send-text exception: ' + e.message);
    return false;
  }
});

ipcMain.handle('chat-send-image', (_e, dataUrl) => {
  if (!dataUrl || typeof dataUrl !== 'string') return false;
  if (state.network.role !== 'supporter') {
    if (win) win.webContents.send('capture-error', `chat-send-image: role is "${state.network.role}", need "supporter"`);
    return false;
  }
  if (!wsClient || wsClient.readyState !== WebSocket.OPEN) {
    const rs = wsClient ? wsClient.readyState : 'no client';
    if (win) win.webContents.send('capture-error', `chat-send-image: WS not open (state=${rs})`);
    return false;
  }
  try {
    wsClient.send(JSON.stringify({ type: 'chat-image', dataUrl, ts: Date.now() }));
    if (win) win.webContents.send('capture-text', `[chat sent: image (${Math.round(dataUrl.length/1024)} KB)]`);
    return true;
  } catch (e) {
    if (win) win.webContents.send('capture-error', 'chat-send-image exception: ' + e.message);
    return false;
  }
});

ipcMain.handle('get-network-config', () => ({ ...state.network }));
ipcMain.handle('set-network-config', (_e, cfg) => {
  state.network = { ...state.network, ...(cfg || {}) };
  if (state.network.role !== 'supporter') state.network.role = 'speaker';
  if (state.network.role === 'speaker') {
    state.network.address = `0.0.0.0:${state.network.speakerPort || 2000}`;
  } else if (state.network.role === 'supporter') {
    state.network.address = state.network.supporterAddress || '172.16.98.11:2000';
  }
  saveState();
  registerHotkeys();
  broadcastNetworkStatus();
});
ipcMain.handle('start-network', () => { startNetwork(); });

const SUPPORTER_PORT = DEFAULT_STATE.network.speakerPort;
function normalizeSpeakerAddress(addr) {
  const ip = String(addr || '').trim().replace(/:\d*$/, '');
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m || m.slice(1).some((n) => parseInt(n, 10) > 255)) return null;
  return `${ip}:${SUPPORTER_PORT}`;
}
ipcMain.handle('join-as-supporter', async (_e, { address, password: typedPw } = {}) => {
  const addr = normalizeSpeakerAddress(address);
  if (!addr) return { ok: false, error: 'Enter their IP address, for example 192.168.1.20.' };
  const pw = joinPassword(typedPw);
  if (!pw) return { ok: false, reason: 'locked' };
  if (pw.typed) {
    const r = await checkSupportPassword(pw.password);
    if (!r.ok) return r.offline ? { ok: false, error: 'Cannot reach ace2me.com to check the password. Try again.' } : { ok: false, reason: r.reason };
    aceOnline.saveSupportPassword(pw.password);
  } else {
    const seq = supporterJoinSeq + 1;
    checkSupportPassword(pw.password).then((r) => {
      if (r.ok || r.offline || !PASSWORD_GONE.has(r.reason)) return;
      aceOnline.forgetSupportPassword();
      appendLogLine('[lan] support password no longer valid: ' + r.reason);
      if (supporterJoinSeq === seq && !supporterOnline && state.network.role === 'supporter') disconnectSignalingClient();
      if (win) win.webContents.send('join-rejected', { reason: passwordRefusal(r.reason, false) });
    });
  }
  supporterOnline = null;
  stopSignalingServer();
  state.network = { ...state.network, role: 'supporter', supporterAddress: addr, address: addr };
  saveState();
  registerHotkeys();
  supporterAdmitted = false;
  supporterOwnMicMode = 'mute';
  connectSignalingClient();
  return { ok: true, address: addr };
});
ipcMain.on('mirror-out', (_e, payload) => {
  if (state.network.role !== 'speaker' || !payload) return;
  let data = null;
  for (const entry of supporterConns.values()) {
    if (!entry || !entry.ws || entry.ws.readyState !== WebSocket.OPEN) continue;
    if (!data) data = JSON.stringify({ type: 'mirror', reset: !!payload.reset, mode: payload.mode || null, ops: Array.isArray(payload.ops) ? payload.ops : [] });
    try { entry.ws.send(data); } catch {}
  }
});
ipcMain.on('remote-submit-result', (_e, r) => {
  const entry = r && supporterConns.get(String(r.connId));
  if (!entry || !entry.ws || entry.ws.readyState !== WebSocket.OPEN) return;
  try { entry.ws.send(JSON.stringify({ type: 'remote-submit-result', ok: !!r.ok, reason: String(r.reason || '') })); } catch {}
});
ipcMain.handle('speaker-chat-send', (_e, m) => {
  if (state.network.role !== 'speaker' || !m) return false;
  const entry = m.dataUrl
    ? { type: 'chat-image', dataUrl: String(m.dataUrl), ts: Date.now(), fromMe: true }
    : { type: 'chat-text', text: String(m.text || '').trim(), ts: Date.now(), fromMe: true };
  if (entry.type === 'chat-text' && !entry.text) return false;
  chatHistory.push(entry);
  if (chatHistory.length > CHAT_HISTORY_MAX) chatHistory.shift();
  const data = JSON.stringify(entry.type === 'chat-text'
    ? { type: 'chat-text', text: entry.text, ts: entry.ts }
    : { type: 'chat-image', dataUrl: entry.dataUrl, ts: entry.ts });
  let sent = 0;
  for (const c of supporterConns.values()) {
    if (c && c.ws && c.ws.readyState === WebSocket.OPEN) { try { c.ws.send(data); sent++; } catch {} }
  }
  return sent > 0;
});
let lastRemoteControls = null;
function providerOfModel(model) {
  const m = String(model || '');
  if (m.includes('/')) return 'openrouter';
  if (/^grok/i.test(m)) return 'xai';
  if (/^claude/i.test(m)) return 'anthropic';
  return 'openai';
}
function remoteControlsState() {
  const provider = chosenProvider();
  return {
    type: 'controls',
    provider: provider.label,
    model: getAnswerModel(provider.id, 'ANSWER'),
    models: cachedModelIds(provider).slice(0, 40),
    transcribing: !!(deepgramActive || xaiActive),
    recording: recStreams.size > 0,
  };
}
let remoteControlsSent = '';
function broadcastRemoteControls(force) {
  if (state.network.role !== 'speaker' || !supporterConns.size) { remoteControlsSent = ''; return; }
  const data = JSON.stringify(remoteControlsState());
  if (!force && data === remoteControlsSent) return;
  remoteControlsSent = data;
  for (const c of supporterConns.values()) {
    if (c && c.ws && c.ws.readyState === WebSocket.OPEN) { try { c.ws.send(data); } catch {} }
  }
}
setInterval(() => broadcastRemoteControls(false), 1500);
function remoteControlSet(connId, msg) {
  const what = String(msg.what || '');
  if (what === 'model') {
    const provider = chosenProvider();
    const model = String(msg.value || '');
    if (!cachedModelIds(provider).includes(model)) return;
    applyAnswerConfig({ model, slot: 'answer' });
    appendLogLine('[supporter] #' + connId + ' set the text model to ' + model);
    if (win && !win.isDestroyed()) {
      win.webContents.send('model-selected', model);
      emitAnswerConfig();
      win.webContents.send('remote-control', { what, value: model });
    }
    broadcastRemoteControls(true);
    return;
  }
  if (what === 'transcription' || what === 'recording') {
    appendLogLine('[supporter] #' + connId + ' turned ' + what + (msg.on ? ' on' : ' off'));
    if (win && !win.isDestroyed()) win.webContents.send('remote-control', { what, on: !!msg.on });
  }
}
ipcMain.handle('show-remote-model-menu', (_e, anchor) => {
  const c = lastRemoteControls;
  if (!win || !c || state.network.role !== 'supporter') return false;
  const ids = [...(c.models || [])];
  if (c.model && !ids.includes(c.model)) ids.unshift(c.model);
  const items = [
    { label: `${c.provider || 'Their'} model for their text answers`, enabled: false },
    ...ids.map((id) => ({
      label: (id === c.model ? '• ' : '  ') + id,
      click: () => {
        if (id === c.model || !wsClient || wsClient.readyState !== WebSocket.OPEN) return;
        try { wsClient.send(JSON.stringify({ type: 'control-set', what: 'model', value: id })); } catch {}
      },
    })),
  ];
  popupNearAnchor(Menu.buildFromTemplate(items), anchor);
  return true;
});
ipcMain.handle('remote-control-set', (_e, what, value) => {
  if (state.network.role !== 'supporter' || !wsClient || wsClient.readyState !== WebSocket.OPEN) return false;
  const msg = { type: 'control-set', what: String(what || '') };
  if (msg.what === 'model') msg.value = String(value || '');
  else msg.on = !!value;
  try { wsClient.send(JSON.stringify(msg)); return true; } catch { return false; }
});
ipcMain.handle('remote-submit', (_e, mode, text) => {
  if (state.network.role !== 'supporter' || !wsClient || wsClient.readyState !== WebSocket.OPEN) return false;
  const msg = { type: 'remote-submit', mode: String(mode || '') };
  if (typeof text === 'string' && text.trim()) msg.text = text.trim().slice(0, 4000);
  try { wsClient.send(JSON.stringify(msg)); return true; } catch { return false; }
});
const TEXT_SCALES = [0.9, 1, 1.1, 1.25, 1.4, 1.6];
function textScale() {
  const v = Number(state.textScale);
  return Number.isFinite(v) ? Math.min(1.6, Math.max(0.8, v)) : 1.1;
}
function setTextScale(v) {
  state.textScale = Math.min(1.6, Math.max(0.8, Math.round(Number(v) * 100) / 100 || 1.1));
  saveState();
  const now = textScale();
  if (win && !win.isDestroyed()) win.webContents.send('text-scale', now);
  return now;
}
ipcMain.handle('get-text-scale', () => ({ value: textScale(), steps: TEXT_SCALES }));
ipcMain.handle('set-text-scale', (_e, v) => setTextScale(v));
ipcMain.handle('step-text-scale', (_e, dir) => {
  const cur = textScale();
  if (!dir) return setTextScale(1.1);
  const next = dir > 0 ? TEXT_SCALES.find((x) => x > cur + 0.001) : [...TEXT_SCALES].reverse().find((x) => x < cur - 0.001);
  return setTextScale(next || cur);
});

ipcMain.handle('set-side-pane', (_e, open, width) => {
  if (!win || win.isDestroyed()) return false;
  const hidden = !!hiddenBounds && !isMainShown();
  const b = hidden ? hiddenBounds : win.getBounds();
  const base = baseWindowSize(b);
  const wa = screen.getDisplayMatching(b).workArea;
  if (open && !sidePaneExtra) {
    const extra = Math.max(200, Math.min(600, parseInt(width, 10) || 300));
    const w = Math.min(base.width + extra, wa.width);
    const x = b.x + w > wa.x + wa.width ? Math.max(wa.x, wa.x + wa.width - w) : b.x;
    sidePaneExtra = extra;
    sidePaneShiftX = b.x - x;
    win.setResizable(true);
    win.setMinimumSize(Math.min(w, 360 + extra), Math.min(base.height, 360));
    if (hidden) hiddenBounds = { x, y: b.y, width: w, height: base.height };
    else win.setBounds({ x, y: b.y, width: w, height: base.height });
  } else if (!open && sidePaneExtra) {
    sidePaneExtra = 0;
    const x = Math.min(Math.max(b.x + sidePaneShiftX, wa.x), wa.x + wa.width - base.width);
    const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - base.height);
    sidePaneShiftX = 0;
    if (win.isMaximized()) win.unmaximize();
    win.setMinimumSize(1, 1);
    win.setResizable(false);
    const want = { x, y, width: base.width, height: base.height };
    if (hidden) hiddenBounds = want;
    else {
      win.setBounds(want);
      const got = win.getBounds();
      if (got.width !== want.width || got.height !== want.height || got.x !== want.x) win.setBounds(want);
    }
  }
  return true;
});
ipcMain.handle('ice-servers', () => { const c = aceOnline.current(); return (c && Array.isArray(c.iceServers)) ? c.iceServers : []; });
ipcMain.handle('online-sessions', async () => {
  const r = await aceOnline.sessionList();
  return r.ok ? { ok: true, sessions: r.sessions || [] } : { ok: false, error: r.error };
});
const PASSWORD_GONE = new Set(['bad-password', 'no-password']);
async function checkSupportPassword(password) {
  const r = await aceOnline.supportCheck(password);
  if (r.ok) return { ok: true };
  if (r.status) return { ok: false, reason: r.error };
  return { ok: false, offline: true, reason: r.error };
}
function passwordRefusal(reason, typed) {
  if (reason === 'bad-password' && !typed) return 'reset';
  return reason;
}
ipcMain.handle('support-status', () => ({ saved: !!aceOnline.savedSupportPassword() }));
function joinPassword(typed) {
  const pw = typeof typed === 'string' ? typed : '';
  if (pw) return { password: pw, typed: true };
  const saved = aceOnline.savedSupportPassword();
  return saved ? { password: saved, typed: false } : null;
}
ipcMain.handle('join-online', (_e, { sessionId, label, password: typedPw } = {}) => {
  if (!sessionId) return { ok: false, error: 'Pick a session first.' };
  const pw = joinPassword(typedPw);
  if (!pw) return { ok: false, reason: 'locked' };
  stopSignalingServer();
  supporterOnline = { sessionId: String(sessionId), password: pw.password, typed: pw.typed, label: String(label || 'the speaker') };
  state.network = { ...state.network, role: 'supporter' };
  saveState();
  registerHotkeys();
  supporterAdmitted = false;
  supporterRefused = '';
  supporterOwnMicMode = 'mute';
  connectSignalingClient();
  return { ok: true, label: supporterOnline.label };
});
ipcMain.handle('leave-supporter', () => {
  supporterOnline = null;
  lastRemoteControls = null;
  disconnectSignalingClient();
  supporterAdmitted = false;
  state.network.role = 'speaker';
  state.network.address = `0.0.0.0:${state.network.speakerPort || 2000}`;
  saveState();
  broadcastNetworkStatus();
  return true;
});
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4' && a.family !== 4) continue;
      if (/^169\.254\./.test(a.address)) continue;
      const virtual = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|docker|Loopback|VPN|TAP-|Wintun|WireGuard|Tailscale|ZeroTier|Hamachi|Radmin/i.test(name) || /^198\.1[89]\./.test(a.address);
      out.push({ address: a.address, name, virtual });
    }
  }
  return out.sort((x, y) => (x.virtual - y.virtual));
}
ipcMain.handle('get-supporter-invite', () => {
  const port = (parseAddress(state.network.address) || {}).port || state.network.speakerPort || 2000;
  return {
    hosting: !!wsServer && state.network.role === 'speaker',
    port,
    addresses: lanAddresses(),
    supporters: supporterListSnapshot(),
  };
});
ipcMain.handle('stop-network', () => { stopNetwork(); });
ipcMain.handle('configure-firewall', () => {
  const port = (parseAddress(state.network.address) || {}).port || state.network.speakerPort || 2000;
  ensureFirewallRule(port, true);
  return true;
});
function cycleMicModeFromHotkey() {
  if (state.network.role === 'speaker') {
    const first = supporterConns.values().next().value;
    const cur = first ? first.micMode : 'aOnly';
    const next = nextMicMode(cur);
    for (const id of supporterConns.keys()) setSupporterMicMode(id, next);
  } else if (state.network.role === 'supporter') {
    const next = nextMicMode(supporterOwnMicMode);
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      try { wsClient.send(JSON.stringify({ type: 'request-mic-mode', mode: next })); } catch {}
    }
  }
}

ipcMain.handle('get-mic-mode', () => {
  if (state.network.role === 'supporter') return supporterOwnMicMode;
  if (state.network.role === 'speaker') {
    const first = supporterConns.values().next().value;
    return first ? first.micMode : 'aOnly';
  }
  return 'aOnly';
});

ipcMain.handle('set-mic-mode', (_e, mode) => {
  if (!MIC_MODES.includes(mode)) return false;
  if (state.network.role === 'speaker') {
    let any = false;
    for (const id of supporterConns.keys()) {
      if (setSupporterMicMode(id, mode)) any = true;
    }
    return any;
  }
  if (state.network.role === 'supporter') {
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      try { wsClient.send(JSON.stringify({ type: 'request-mic-mode', mode })); return true; } catch {}
    }
    return false;
  }
  return false;
});

ipcMain.handle('cycle-mic-mode', () => { cycleMicModeFromHotkey(); });

ipcMain.handle('open-external', (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
  const { shell } = require('electron');
  shell.openExternal(url).catch(() => {});
});

ipcMain.handle('get-welcome-seen', () => !!state.welcomeSeen);
ipcMain.handle('set-welcome-seen', (_e, v) => { state.welcomeSeen = !!v; saveState(); });

ipcMain.handle('kick-supporter', (_e, id) => {
  const entry = supporterConns.get(String(id));
  if (entry) {
    try { entry.ws.send(JSON.stringify({ type: 'kicked' })); } catch {}
    try { entry.ws.close(4000, 'kicked'); } catch {}
    supporterConns.delete(String(id));
    broadcastNetworkStatus();
    return true;
  }
  return false;
});

let logWriteQueue = Promise.resolve();
function appendLogLine(line) {
  const ts = new Date().toISOString();
  const out = `[${ts}] ${line}\n`;
  logWriteQueue = logWriteQueue.then(() => fs.promises.appendFile(LOG_FILE, out, 'utf8').catch(() => {}));
  return logWriteQueue;
}

ipcMain.handle('log-append', (_e, line) => appendLogLine(String(line || '')));
ipcMain.handle('log-recent', async () => {
  try {
    const buf = await fs.promises.readFile(LOG_FILE, 'utf8');
    const lines = buf.split(/\r?\n/).filter(Boolean);
    return lines.slice(-LOG_MAX_LINES_RETURNED);
  } catch { return []; }
});
ipcMain.handle('log-clear', async () => {
  try { await fs.promises.writeFile(LOG_FILE, '', 'utf8'); } catch {}
});
ipcMain.handle('log-open', async () => {
  try {
    await fs.promises.access(LOG_FILE);
  } catch {
    try { await fs.promises.writeFile(LOG_FILE, '', 'utf8'); } catch {}
  }
  const { shell } = require('electron');
  shell.openPath(LOG_FILE);
});
ipcMain.handle('get-network-status', () => {
  return {
    role: state.network.role,
    address: state.network.address,
    bound: !!wsServer,
    connected: wsClient ? wsClient.readyState === WebSocket.OPEN : false,
    supporters: supporterListSnapshot(),
    maxSupporters: state.network.maxSupporters,
  };
});
ipcMain.on('signaling-out', (_e, msg) => sendSignaling(msg));

app.on('will-quit', () => {
  controlStop('Ace is closing');
  remoteInput.stop();
  globalShortcut.unregisterAll();
  stopSignalingServer();
  disconnectSignalingClient();
  vscodeBridge.stop();
});
app.on('window-all-closed', () => app.quit());
