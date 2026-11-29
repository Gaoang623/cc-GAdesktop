// ── DOM refs ─────────────────────────────────────────────────────────────
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

const dom = {
  btnNew: $('#btn-new-session'),
  btnRefresh: $('#btn-refresh'),
  sessionSearch: $('#session-search-input'),
  btnPickDir: $('#btn-pick-dir'),
  cwdName: $('#cwd-name'),
  cwdFull: $('#cwd-full .path-bubble'),
  sessionList: $('#session-list'),
  sessionEmpty: $('#session-list-empty'),
  connStatus: $('#connection-status'),
  emptyState: $('#empty-state'),
  startNew: $('#start-new'),
  startDirPath: $('#start-dir-path'),
  startDirChange: $('#start-dir-change'),
  startRecentSection: $('#start-recent-section'),
  startRecentList: $('#start-recent-list'),
  startRecentAll: $('#start-recent-all'),
  messages: $('#messages'),
  btnScrollBottom: $('#btn-scroll-bottom'),
  permissionDialog: $('#permission-dialog'),
  permTitle: $('#perm-title'),
  permBody: $('#perm-body'),
  permIcon: $('#perm-icon'),
  permOptions: $('#perm-options'),
  permToolLabel: $('#perm-tool-label'),
  inputArea: $('#input-area'),
  userInput: $('#user-input'),
  btnSend: $('#btn-send'),
  btnInterrupt: $('#btn-interrupt'),
  btnSteer: $('#btn-steer'),
  sidebarSessionId: $('#sidebar-session-id'),
  btnCmds: $('#btn-cmds'),
  cmdsDropdown: $('#cmds-dropdown'),
  cmdsList: $('#cmds-list'),
  cmdsEmpty: $('#cmds-empty'),
  btnSkills: $('#btn-skills'),
  skillsDropdown: $('#skills-dropdown'),
  skillsList: $('#skills-list'),
  skillsEmpty: $('#skills-empty'),
  skillsSearch: $('#skills-search-input'),
  skillChips: $('#skill-chips'),
  btnMcp: $('#btn-mcp'),
  mcpDropdown: $('#mcp-dropdown'),
  mcpList: $('#mcp-list'),
  mcpEmpty: $('#mcp-empty'),
  btnModel: $('#btn-model'),
  modelDropdown: $('#model-dropdown'),
  modelList: $('#model-list'),
  modelEmpty: $('#model-empty'),
  modelLabel: $('#model-label'),
  btnEffort: $('#btn-effort'),
  effortDropdown: $('#effort-dropdown'),
  effortList: $('#effort-list'),
  effortEmpty: $('#effort-empty'),
  effortLabel: $('#effort-label'),
  btnPerm: $('#btn-perm'),
  permLabel: $('#perm-label'),
  permDropdown: $('#perm-mode-dropdown'),
  permList: $('#perm-mode-list'),
  taskStatus: $('#task-status'),
  imageChips: $('#image-chips'),
  btnMore: $('#btn-more'),
  moreDropdown: $('#more-dropdown'),
  btnSidebarToggle: $('#btn-sidebar-toggle'),
  topbarSessionTitle: $('#topbar-session-title'),
  topbarProjectPath: $('#topbar-project-path'),
  btnThemeToggle: $('#btn-theme-toggle'),
  btnThemeColor: $('#btn-theme-color'),
  themeColorPanel: $('#theme-color-panel'),
  themeColorPresets: $('#theme-color-presets'),
  colorPrimary: $('#color-primary'),
  colorAccent: $('#color-accent'),
  themeColorReset: $('#theme-color-reset'),
  topbarUsage: $('#topbar-usage'),
  topbarCost: $('#topbar-cost'),
  topbarMore: $('#btn-topbar-more'),
  topbarMoreMenu: $('#topbar-more-menu'),
  railSessions: $('#btn-rail-sessions'),
  railSearch: $('#btn-rail-search'),
  btnNewDir: $('#btn-new-directory'),
  newDirDialog: $('#new-dir-dialog'),
  newDirParent: $('#new-dir-parent'),
  newDirName: $('#new-dir-name'),
  newDirCancel: $('#new-dir-cancel'),
  newDirCreate: $('#new-dir-create'),
  btnExport: $('#btn-export'),
  reconnectBanner: $('#reconnect-banner'),
};

// ── State ────────────────────────────────────────────────────────────────
let ws = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 30000;

let state = {
  cwd: null,
  sessionId: null,
  isThinking: false,
  turnActive: false,      // 已发出 user_input、后端还没回 idle（进程收尾中也算忙）
  turnFailed: false,      // 保留到 idle：错误后的收尾期间新入队也必须暂停
  messageQueue: [],       // 待发送队列：AI 忙时发的消息，完成后自动依次发出
  queuePaused: false,     // 上一轮被中断/出错/切换会话 → 暂停自动发送，等用户点"继续"
  inflight: new Map(),    // 已发出、还没被后端确认的消息（被退回时要放回队列）
  pendingSteers: new Map(), // 已发出的插话，等后端确认收下或退回
  sessions: [], // flat array of { sessionId, summary, customTitle, cwd, lastModified }
  sessionGroups: [], // grouped by directory
  collapsedGroups: {}, // directory → bool for collapse state
  lastEchoedContent: null, // dedup SDK-replayed user messages
  skills: [],         // SlashCommand[] from SDK
  activeSkills: [],   // selected skill names (shown as chips)
  skillsLoaded: false, // whether skills have been fetched at least once
  skillQuery: '',
  cmds: [],           // built-in command names/DTOs from SDK
  cmdsLoaded: false,
  mcpServers: [],     // McpServerStatus[] from SDK
  mcpLoaded: false,   // whether MCP status has been fetched at least once
  models: [],         // ModelInfo[] from SDK
  currentModel: null,
  modelsLoaded: false,
  modelChosenByUser: false, // becomes true once the user picks a model manually
  currentEffort: null,
  effortLevels: [],
  effortLoaded: false,
  permissionMode: 'default',
  tasks: {},
  backgroundTasks: null, // null = legacy edge events; Map = authoritative SDK snapshot
  pendingImages: [],
  lastSentImages: [],
  sessionQuery: '',
  userNearBottom: true,
  hasUnreadMessages: false,
  sessionUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  sessionUsageMap: {}, // sessionId → historical usage DTO
  pendingAutoTitle: null, // first user prompt waiting for sessionId → auto rename
  autoTitledForSession: null,
  viewRunId: null,        // 正在查看的后端 run；一个连接可以有多个 run 同时运行
  switchingRun: false,    // 点了别的会话、还没收到 run_view：这期间带 runId 的消息都不属于新视图
  activityByRun: {},      // runId → { sessionId, activity, failed, unread }
  runBySession: {},       // sessionId → runId
};

// 切走时把这个会话的运行状态存起来，切回时恢复；后台会话的队列也靠它继续发送
const runUi = new Map();

// Display-only observations, deliberately separate from isThinking/turnActive:
// result/done are not the end of a query, and time never controls the send queue.
const thinkingTiming = { generation: 0, ticker: null, turn: null, messageSequence: 0 };

try {
  const savedEffort = localStorage.getItem('ccgadesktop-effort');
  if (savedEffort) state.currentEffort = savedEffort;
  const savedPerm = localStorage.getItem('ccgadesktop-permission-mode');
  if (savedPerm) state.permissionMode = savedPerm;
} catch {}

// ── SVG icon set (professional, no emoji) ────────────────────────────────

function svgIcon(paths, viewBox = '0 0 24 24') {
  return `<svg viewBox="${viewBox}" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const ICONS = {
  folder: svgIcon('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'),
  trash: svgIcon('<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>'),
  wrench: svgIcon('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'),
  file: svgIcon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'),
  info: svgIcon('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
  warning: svgIcon('<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>'),
  edit: svgIcon('<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>'),
  book: svgIcon('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>'),
  check: svgIcon('<polyline points="20 6 9 17 4 12"/>'),
  palette: svgIcon('<path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/><circle cx="7.5" cy="11.5" r=".5"/><circle cx="10.5" cy="7.5" r=".5"/><circle cx="15" cy="7.5" r=".5"/><circle cx="17.5" cy="11" r=".5"/>'),
  plus: svgIcon('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'),
  folderPlus: svgIcon('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/>'),
  refresh: svgIcon('<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>'),
  menu: svgIcon('<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>'),
  sun: svgIcon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/>'),
  moon: svgIcon('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'),
  arrowUp: svgIcon('<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>'),
  square: svgIcon('<rect x="6" y="6" width="12" height="12" rx="1"/>'),
  arrowDown: svgIcon('<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>'),
  search: svgIcon('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>'),
  home: svgIcon('<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>'),
  terminal: svgIcon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
  sparkles: svgIcon('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>'),
  plug: svgIcon('<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8z"/>'),
  chevronDown: svgIcon('<polyline points="6 9 12 15 18 9"/>'),
  chevronRight: svgIcon('<polyline points="9 18 15 12 9 6"/>'),
  x: svgIcon('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
  copy: svgIcon('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  download: svgIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
  rotate: svgIcon('<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>'),
  external: svgIcon('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>'),
};

function setPopupVisible(element, visible) {
  if (!element) return;
  if (visible) {
    element.style.display = 'block';
    element.classList.remove('popup-closing');
    requestAnimationFrame(() => element.classList.add('popup-open'));
    return;
  }
  element.classList.remove('popup-open');
  element.classList.add('popup-closing');
  clearTimeout(element._hideTimer);
  element._hideTimer = setTimeout(() => {
    if (!element.classList.contains('popup-open')) element.style.display = 'none';
    element.classList.remove('popup-closing');
  }, 160);
}

function closeComposerPopups(except = null) {
  [dom.cmdsDropdown, dom.skillsDropdown, dom.mcpDropdown, dom.modelDropdown, dom.effortDropdown, dom.permDropdown, dom.moreDropdown]
    .filter(element => element !== except)
    .forEach(element => setPopupVisible(element, false));
}

// ── WebSocket ────────────────────────────────────────────────────────────

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${protocol}//${location.host}`;

  setConnectionStatus('connecting', '连接中...');
  ws = new WebSocket(url);

  ws.onopen = () => {
    setConnectionStatus('connected', '已连接');
    resetThinkingTiming();
    clearPromptQueue();
    finishPendingTools(true);
    resetTaskState();
    displayedResultErrors.clear();
    reconnectDelay = 1000;
    // 断线重连 = 后端已清理旧连接的查询；队列暂停，等用户决定
    runUi.clear();
    state.activityByRun = {};
    state.runBySession = {};
    state.viewRunId = null;
    state.switchingRun = false;
    state.resumingRun = false;
    renderAllSessionActivity();
    state.turnActive = false;
    state.isThinking = false;
    state.turnFailed = false;
    hideThinking();
    updateUIState();
    pauseQueueIfAny();
    // Request session list on connect
    send({ type: 'get_sessions' });
    // 服务端权限模式是连接级状态，断线重连会回落 'default'；把本地选择推回去，
    // 否则 UI 显示「允许所有」但宿主侧不会自动放行。
    send({ type: 'permission_mode_set', mode: state.permissionMode });
  };

  ws.onmessage = (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    handleServerMessage(data);
  };

  ws.onclose = () => {
    finishThinkingTurn('disconnected');
    clearPromptQueue();
    setConnectionStatus('connecting', '重新连接中...');
    scheduleReconnect();
  };

  ws.onerror = () => {
    // onclose will fire after this
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
    connect();
  }, reconnectDelay);
}

function send(data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
    return true;
  }
  return false;
}

// ── Theme (light / dark) ────────────────────────────────────────────────

const THEME_STORAGE_KEY = 'ccgadesktop-theme';

function applyTheme(theme) {
  if (theme !== 'light' && theme !== 'dark') {
    let stored;
    try { stored = localStorage.getItem(THEME_STORAGE_KEY); } catch {}
    if (stored === 'light' || stored === 'dark') {
      theme = stored;
    } else {
      theme = 'dark';
    }
  }
  document.documentElement.dataset.theme = theme;
  if (dom.btnThemeToggle) {
    dom.btnThemeToggle.innerHTML = theme === 'dark' ? ICONS.sun : ICONS.moon;
    dom.btnThemeToggle.title = theme === 'dark' ? '切换到浅色模式' : '切换到深色模式';
  }
}

applyTheme();
dom.btnThemeToggle?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
  applyTheme(next);
  rerenderMermaid();
});

// ── Theme color customization ────────────────────────────────────────────

const COLOR_STORAGE_KEY = 'ccgadesktop-theme-colors';
const DEFAULT_COLORS = { primary: '#5b6cff', accent: '#8b5cf6' };
const COLOR_PRESETS = [
  { name: '蓝紫', primary: '#5b6cff', accent: '#a855f7' },
  { name: '青蓝', primary: '#06b6d4', accent: '#3b82f6' },
  { name: '紫粉', primary: '#8b5cf6', accent: '#ec4899' },
  { name: '翡翠', primary: '#10b981', accent: '#06b6d4' },
  { name: '落日', primary: '#f97316', accent: '#e11d48' },
  { name: '玫瑰', primary: '#f43f5e', accent: '#8b5cf6' },
];

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const n = parseInt(full, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function mixHex(a, b, t) {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const mix = (x, y) => Math.round(x + (y - x) * t);
  return '#' + [mix(ca.r, cb.r), mix(ca.g, cb.g), mix(ca.b, cb.b)]
    .map(v => v.toString(16).padStart(2, '0'))
    .join('');
}

function applyThemeColors(colors) {
  const { primary, accent } = colors;
  const mid = mixHex(primary, accent, 0.5);
  const root = document.documentElement.style;
  const pr = hexToRgb(primary);
  const ar = hexToRgb(accent);
  root.setProperty('--primary', primary);
  root.setProperty('--accent', accent);
  root.setProperty('--primary-rgb', `${pr.r}, ${pr.g}, ${pr.b}`);
  root.setProperty('--accent-rgb', `${ar.r}, ${ar.g}, ${ar.b}`);
  root.setProperty('--primary-soft', rgba(primary, 0.12));
  root.setProperty('--accent-soft', rgba(accent, 0.12));
  root.setProperty('--grad-primary', `linear-gradient(135deg, ${primary} 0%, ${mid} 52%, ${accent} 100%)`);
  root.setProperty('--bg-bubble-user', `linear-gradient(135deg, ${rgba(primary, 0.14)}, ${rgba(accent, 0.14)})`);
  root.setProperty('--grad-primary-soft', `linear-gradient(135deg, ${rgba(primary, 0.14)}, ${rgba(accent, 0.14)})`);
  root.setProperty('--code-inline-bg', rgba(primary, 0.12));
  try { localStorage.setItem(COLOR_STORAGE_KEY, JSON.stringify(colors)); } catch {}
  // Diagnostic + visible feedback on the palette button itself
  console.log('[theme-color] applied', primary, accent);
  if (dom.btnThemeColor) {
    dom.btnThemeColor.style.background = `linear-gradient(135deg, ${primary}, ${mid}, ${accent})`;
    dom.btnThemeColor.style.color = '#fff';
    dom.btnThemeColor.style.borderColor = 'transparent';
  }
}

function syncColorPanel(colors) {
  if (dom.colorPrimary) dom.colorPrimary.value = colors.primary;
  if (dom.colorAccent) dom.colorAccent.value = colors.accent;
}

function resetThemeColors() {
  try { localStorage.removeItem(COLOR_STORAGE_KEY); } catch {}
  [
    '--primary', '--accent', '--primary-rgb', '--accent-rgb',
    '--primary-soft', '--accent-soft', '--grad-primary',
    '--bg-bubble-user', '--grad-primary-soft', '--code-inline-bg',
  ].forEach(k => document.documentElement.style.removeProperty(k));
  syncColorPanel(DEFAULT_COLORS);
}

function buildColorPresets() {
  if (!dom.themeColorPresets) return;
  dom.themeColorPresets.innerHTML = '';
  console.log('[theme-color] building presets', COLOR_PRESETS.length);
  for (const preset of COLOR_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-swatch';
    btn.title = `使用 ${preset.name} 配色`;
    btn.innerHTML = `<span class="preset-dot"></span><span class="preset-name">${preset.name}</span>`;
    btn.style.setProperty('--preset-grad', `linear-gradient(135deg, ${preset.primary}, ${mixHex(preset.primary, preset.accent, 0.5)}, ${preset.accent})`);
    btn.onclick = () => {
      console.log('[theme-color] preset clicked', preset.name);
      const colors = { primary: preset.primary, accent: preset.accent };
      applyThemeColors(colors);
      syncColorPanel(colors);
    };
    dom.themeColorPresets.appendChild(btn);
  }
}

function loadThemeColors() {
  let colors = null;
  try {
    colors = JSON.parse(localStorage.getItem(COLOR_STORAGE_KEY));
  } catch {}
  if (colors && colors.primary && colors.accent) {
    applyThemeColors(colors);
    syncColorPanel(colors);
  } else {
    syncColorPanel(DEFAULT_COLORS);
  }
}

function setThemeColorPanel(open) {
  console.log('[theme-color] panel', open);
  dom.themeColorPanel?.classList.toggle('open', open);
}

dom.btnThemeColor?.addEventListener('click', (e) => {
  e.stopPropagation();
  setThemeColorPanel(!dom.themeColorPanel.classList.contains('open'));
});

document.addEventListener('click', (e) => {
  if (!dom.themeColorPanel?.contains(e.target) && !dom.btnThemeColor?.contains(e.target)) {
    setThemeColorPanel(false);
  }
});

dom.colorPrimary?.addEventListener('input', () => {
  applyThemeColors({ primary: dom.colorPrimary.value, accent: dom.colorAccent.value });
});
dom.colorAccent?.addEventListener('input', () => {
  applyThemeColors({ primary: dom.colorPrimary.value, accent: dom.colorAccent.value });
});
dom.themeColorReset?.addEventListener('click', resetThemeColors);

buildColorPresets();
loadThemeColors();

function setConnectionStatus(status, text) {
  // Update only the first text node, preserve the session-id span
  const textNode = dom.connStatus.childNodes[0];
  if (textNode && textNode.nodeType === Node.TEXT_NODE) {
    textNode.textContent = text;
  } else {
    dom.connStatus.prepend(text);
  }
  dom.connStatus.className = `status-${status}`;
  document.body.dataset.connection = status;
  const topbarStatus = document.querySelector('.topbar-status');
  if (topbarStatus) {
    const labels = { connected: '已连接', connecting: '连接中', error: '连接断开' };
    topbarStatus.lastChild.textContent = labels[status] || text;
  }
  if (dom.reconnectBanner) {
    const show = status !== 'connected';
    dom.reconnectBanner.classList.toggle('visible', show);
    if (show) dom.reconnectBanner.textContent = status === 'connecting' ? '连接中，正在重连…' : '连接已断开，正在尝试重连…';
  }
}

// ── Server message dispatcher ────────────────────────────────────────────

function normalizeCommandList(commands) {
  if (!Array.isArray(commands)) return [];
  const seen = new Set();
  const normalized = [];
  for (const command of commands) {
    const rawName = typeof command === 'string' ? command : command?.name;
    if (typeof rawName !== 'string') continue;
    const name = rawName.trim().replace(/^\/+/, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    normalized.push({
      name,
      description: typeof command === 'object' && command ? String(command.description || '') : '',
      argumentHint: typeof command === 'object' && command ? String(command.argumentHint || '') : '',
      aliases: typeof command === 'object' && command && Array.isArray(command.aliases)
        ? command.aliases.filter(alias => typeof alias === 'string')
        : [],
    });
  }
  return normalized;
}

function updateCommandList(commands) {
  state.cmds = normalizeCommandList(commands);
  state.cmdsLoaded = true;
  if (dom.cmdsDropdown.classList.contains('popup-open')) renderCmdsDropdown();
}

function handleServerMessage(data) {
  if (data.runId && !isViewRunMessage(data)) return;
  switch (data.type) {
    case 'run_view':
      enterRunView(data);
      break;

    case 'run_resumed':
      state.switchingRun = false;
      state.resumingRun = false;
      state.turnActive = !!data.running;
      if (!data.running) state.isThinking = false;
      updateUIState();
      if (!data.running) drainQueue();
      break;

    case 'session_activity':
      handleSessionActivity(data);
      break;

    case 'run_limit':
      handleRunLimit(data);
      break;

    case 'steer_echo':
      state.pendingSteers.delete(data.clientId);
      showSteerEcho(data);
      break;

    case 'steer_rejected':
      requeueSteer(data.clientId, '这一轮快结束了，这句话改为完成后自动发送');
      break;

    case 'steer_failed': {
      const bubble = [...dom.messages.querySelectorAll('.message.user.steer')].find(el => el.dataset.steerId === String(data.clientId));
      if (bubble) {
        bubble.classList.add('steer-failed');
        const label = bubble.querySelector('.steer-label');
        if (label) label.textContent = '插话没送到，已改为完成后发送';
        state.messageQueue.unshift({ id: ++queueSeq, payload: { type: 'user_input', content: data.content || bubble.dataset.rawText || '', images: [] } });
        renderQueue();
      }
      break;
    }

    case 'session_list':
      mergeSessionUsage(data.groups);
      renderSessionList(data.groups);
      renderStartRecents();
      applyDefaultWorkspace();
      break;

    case 'session_usage':
      handleSessionUsage(data.items);
      break;

    case 'status':
      handleStatus(data);
      break;

    case 'user_echo':
      if (data.clientId && thinkingTiming.turn?.clientId === data.clientId) break;
      finishThinkingTurn('replaced');
      // Each accepted prompt starts a fresh CLI process, even in one session.
      // Replacement turns deliberately suppress the previous query's idle.
      clearPromptQueue();
      finishPendingTools(true);
      resetTaskState();
      displayedResultErrors.clear();
      state.turnFailed = false;
      state.turnActive = true;
      if (data.clientId) state.inflight.delete(data.clientId);
      cleanupStreamingElements();
      sawStreamText = false;
      state.lastEchoedContent = data.content;
      const echoImages = data.images || state.lastSentImages || [];
      state.lastSentImages = [];
      const echoEl = appendMessage('user', data.content, { images: echoImages });
      window.ccMotion?.flyIntoBubble(echoEl, data.content);
      beginThinkingTurn(data.clientId);
      rebuildProcessGroups({ all: true });
      break;

    case 'user':
      // SDK-replayed user messages from resumed session (dedup against echo)
      if (data.content && data.content !== state.lastEchoedContent) {
        appendMessage('user', data.content);
      }
      break;

    case 'assistant':
      appendAssistantMessage(data);
      break;

    case 'stream_event':
      handleStreamEvent(data);
      break;

    case 'task_event':
      handleTaskEvent(data);
      break;

    case 'tool_progress':
      handleToolProgress(data);
      break;

    case 'tool_result':
      handleToolResult(data);
      break;

    case 'result':
      handleResult(data);
      break;

    case 'permission_request':
      enqueuePrompt('permission', data);
      break;

    case 'permission_timeout':
    case 'permission_closed':
      closePrompt('permission', data);
      break;

    case 'question_request':
      enqueuePrompt('question', data);
      break;

    case 'question_timeout':
    case 'question_closed':
      closePrompt('question', data);
      break;

    case 'permission_denied':
      appendSystemMsg(`工具 "${data.tool_name}" 被拒绝: ${data.message || ''}`);
      break;

    case 'session_info': {
      const isNew = !state.sessionId;
      const sessionChanged = state.sessionId !== data.sessionId;
      state.sessionId = data.sessionId;
      state.cwd = data.cwd || state.cwd;
      if (sessionChanged) {
        if (!isNew) resetThinkingTiming();
        resetTaskState();
        displayedResultErrors.clear();
      }
      // Honor an explicitly-user-selected model over the SDK's reported value,
      // so a manual model choice isn't reset when entering a session window.
      if (data.model && !state.modelChosenByUser) state.currentModel = data.model;
      updateModelLabel();
      if (isNew) {
        updateUIState();
        // Delay the auto-title slightly: on a brand-new session the SDK may
        // not have persisted the session in the project directory yet.
        setTimeout(maybeAutoTitleSession, 500);
        setTimeout(refreshSessions, 300);
      }
      break;
    }

    case 'history':
      historyRendering = true;
      try { renderHistory(data.messages); } finally { historyRendering = false; }
      window.ccMotion?.switchIn(dom.messages);
      break;

    case 'session_renamed':
      refreshSessions();
      break;

    case 'session_deleted':
      forgetSessionRun(data.sessionId);
      // If the deleted session was the one currently open, reset the UI
      if (state.sessionId === data.sessionId) {
        resetTaskState();
        state.sessionId = null;
        state.lastEchoedContent = null;
        state.pendingAutoTitle = null;
        resetSessionUsage();
        resetThinkingTiming();
        dom.messages.innerHTML = '';
        dom.topbarSessionTitle.textContent = '新对话';
        updateUIState();
      }
      refreshSessions();
      break;

    case 'sessions_deleted_in_dir':
      for (const session of state.sessions) if (session.cwd === data.directory) forgetSessionRun(session.sessionId);
      // If the deleted directory is the current workspace, reset the UI
      if (state.cwd === data.directory) {
        resetTaskState();
        state.sessionId = null;
        state.lastEchoedContent = null;
        state.pendingAutoTitle = null;
        resetSessionUsage();
        resetThinkingTiming();
        dom.messages.innerHTML = '';
        dom.topbarSessionTitle.textContent = '新对话';
        updateUIState();
      }
      refreshSessions();
      break;

    case 'directory_picked':
      handleDirectoryPicked(data.path);
      break;

    case 'directory_created':
      handleDirectoryCreated(data.path);
      break;

    case 'directory_pick_cancelled':
      // User cancelled the native picker, do nothing
      break;

    case 'directory_pick_fallback':
      // OS not supported for native picker, use text input
      handleDirectoryFallback();
      break;

    case 'skills_list':
      state.skills = data.skills || [];
      state.skillsLoaded = true;
      if (dom.skillsDropdown.classList.contains('popup-open')) renderSkillsDropdown();
      break;

    case 'cmds_list':
      updateCommandList(data.commands);
      break;

    case 'mcp_list':
      state.mcpServers = data.servers || [];
      state.mcpLoaded = true;
      if (dom.mcpDropdown.classList.contains('popup-open')) renderMcpDropdown();
      break;

    case 'models_list':
      state.models = data.models || [];
      state.modelsLoaded = true;
      if (data.current) state.currentModel = data.current;
      updateModelLabel();
      updateEffortButton();
      if (dom.modelDropdown.classList.contains('popup-open')) renderModelDropdown();
      break;

    case 'effort_applied':
      // 后端已按当前模型真实能力收敛过档位：以它回传的生效值为准。
      if (data.supported && Array.isArray(data.supported)) {
        state.effortLevels = data.supported;
      }
      if (data.applied) {
        state.currentEffort = data.applied;
        try { localStorage.setItem('ccgadesktop-effort', data.applied); } catch {}
      } else {
        state.currentEffort = null;
      }
      updateEffortButton();
      if (data.downgraded && data.requested && data.applied) {
        appendSystemMsg(`思考程度 ${data.requested} 超出当前模型能力，已自动降为 ${data.applied}`);
      } else if (data.downgraded && data.requested && !data.applied) {
        appendSystemMsg(`当前模型不支持思考程度，已忽略 ${data.requested}`);
      }
      break;

    case 'error':
      appendCorrelatedError(data, data.message || '执行出错');
      break;

    case 'system':
      if (data.subtype === 'compact_boundary') {
        appendSystemMsg('上下文已压缩');
      } else if (data.subtype === 'interrupted') {
        appendSystemMsg(data.message || '请求被中断');
      } else if (data.subtype === 'commands_changed') {
        updateCommandList(data.commands);
      }
      break;

    default:
      // Ignore unknown message types
      break;
  }
}

function handleStatus(data) {
  switch (data.status) {
    case 'ready':
      resetThinkingTiming();
      clearPromptQueue();
      finishPendingTools(true);
      resetTaskState();
      state.turnFailed = false;
      state.isThinking = false;
      state.turnActive = false;
      // 切回来的会话沿用它自己的队列状态，由 run_resumed 决定要不要继续发送
      if (!state.resumingRun) pauseQueueIfAny();
      updateUIState();
      if (data.sessionId) {
        state.sessionId = data.sessionId;
      }
      if (data.cwd) state.cwd = data.cwd;
      break;

    case 'thinking':
      state.isThinking = true;
      updateUIState();
      showThinking();
      break;

    case 'done':
      // ⚠ done ≠ 本轮结束：一轮里可能有多个 result（遗留后台任务通知等），只有 idle 才表示进程收尾完毕。
      //   更新展示阶段，但本轮计时保留；是否能发下一条看 turnActive（idle 时才清）。
      //   2026-09-24 踩坑：原来 done 后 8 秒兜底视为空闲 → 中途的 result 让前端误判结束 → 插话把正在干活的一轮打断了
      state.isThinking = false;
      setThinkingActivity('处理中', { boundary: true });
      // Error results are followed by done before idle. Preserve the answer now,
      // otherwise the terminal cleanup cannot recover a missing final frame.
      cleanupStreamingElements(undefined, { preserveText: !!thinkingTiming.turn?.failed });
      updateUIState();
      break;

    case 'idle':
      handleTurnIdle();
      break;

    case 'busy':
      // 后端说它还在忙：这条被退回，放回待发送队列（不打断、不丢）
      if (data.clientId) requeueBounced(data.clientId, limitBouncedIds.delete(data.clientId) ? 'limit' : 'busy');
      updateUIState();
      break;

    case 'cancelled':
      finishThinkingTurn('cancelled');
      clearPromptQueue();
      state.turnFailed = true;
      finishPendingTools(true);
      state.isThinking = false;
      hideThinking();
      cleanupStreamingElements();
      pauseQueueIfAny();
      updateUIState();
      rebuildProcessGroups();
      appendSystemMsg('已中断');
      break;

    case 'interrupting':
      markThinkingStopping();
      appendSystemMsg('正在中断...');
      break;

    case 'error':
      finishThinkingTurn('error');
      clearPromptQueue();
      state.turnFailed = true;
      finishPendingTools(true);
      state.isThinking = false;
      hideThinking();
      pauseQueueIfAny();
      updateUIState();
      break;

    case 'connected':
      break;
    case 'connecting':
      break;
  }
}

// ── 按会话保存运行状态（2026-11-01）───────────────────────
const limitBouncedIds = new Set();

function isViewRunMessage(data) {
  if (data.type === 'run_view' || data.type === 'session_activity') return true;
  // 后台队列的发送被退回：记回它自己的队列
  if (data.runId !== state.viewRunId && data.type === 'status' && data.status === 'busy') {
    const saved = runUi.get(data.runId);
    const item = saved?.inflight.get(data.clientId);
    if (item) {
      saved.inflight.delete(data.clientId);
      item.bounced = 'busy';
      saved.messageQueue.unshift(item);
    }
    return false;
  }
  if (data.runId !== state.viewRunId && data.type === 'run_limit') return false;
  if (state.switchingRun) return false;
  return !state.viewRunId || data.runId === state.viewRunId;
}

function saveViewRun() {
  if (!state.viewRunId) return;
  runUi.set(state.viewRunId, {
    messageQueue: state.messageQueue,
    queuePaused: state.queuePaused,
    inflight: state.inflight,
    permissionMode: state.permissionMode,
    currentModel: state.currentModel,
    modelChosenByUser: state.modelChosenByUser,
    currentEffort: state.currentEffort,
    pendingAutoTitle: state.pendingAutoTitle,
  });
}

/** 用户点了别的会话或新建：先存好当前会话，再清空界面状态等 run_view。 */
function beginRunSwitch() {
  saveViewRun();
  state.viewRunId = null;
  state.switchingRun = true;
  state.messageQueue = [];
  state.queuePaused = false;
  state.inflight = new Map();
  state.turnActive = false;
  state.isThinking = false;
  state.turnFailed = false;
  renderQueue();
}

function savedRunForSession(sessionId) {
  return runUi.get(state.runBySession[sessionId]) || null;
}

function enterRunView(data) {
  // 连点切换时，上一个 run_view 刚恢复的状态还没来得及存，这里补上，也不能带进下一个会话
  if (state.viewRunId && state.viewRunId !== data.runId) {
    saveViewRun();
    state.messageQueue = [];
    state.queuePaused = false;
    state.inflight = new Map();
    renderQueue();
  }
  state.viewRunId = data.runId;
  state.switchingRun = false;
  state.resumingRun = true;
  if (data.sessionId) state.runBySession[data.sessionId] = data.runId;
  const saved = runUi.get(data.runId);
  if (saved) {
    state.messageQueue = saved.messageQueue;
    state.queuePaused = saved.queuePaused;
    state.inflight = saved.inflight;
    state.permissionMode = saved.permissionMode;
    state.currentModel = saved.currentModel;
    state.modelChosenByUser = saved.modelChosenByUser;
    state.currentEffort = saved.currentEffort;
    runUi.delete(data.runId);
    renderQueue();
    updatePermButton();
    updateModelLabel();
    updateEffortButton();
  }
  const entry = state.activityByRun[data.runId];
  if (entry) { entry.unread = false; entry.failed = false; }
  renderAllSessionActivity();
}

function handleSessionActivity(data) {
  const entry = state.activityByRun[data.runId] || (state.activityByRun[data.runId] = { sessionId: null, activity: 'idle', failed: false, unread: false });
  const firstId = data.sessionId && !state.runBySession[data.sessionId];
  if (data.sessionId) { entry.sessionId = data.sessionId; state.runBySession[data.sessionId] = data.runId; }
  entry.activity = data.activity;
  const viewing = data.runId === state.viewRunId;
  if (data.activity === 'running') entry.failed = false;
  if (data.activity === 'error') entry.failed = true;
  if (!viewing && data.activity === 'idle') entry.unread = true;
  if (firstId && !viewing) onBackgroundSessionId(data);
  renderAllSessionActivity();
  if (data.activity === 'idle') retryQueuesAfterIdle();
}

/** 后台新会话拿到 ID：补上切走前没来得及做的自动标题，并把它显示到列表里。 */
function onBackgroundSessionId(data) {
  const saved = runUi.get(data.runId);
  const raw = saved?.pendingAutoTitle;
  if (saved) saved.pendingAutoTitle = null;
  if (raw) {
    const title = summarizeTitle(raw);
    if (title) send({ type: 'rename_session', sessionId: data.sessionId, title });
  }
  setTimeout(refreshSessions, 300);
}

/** 有任务结束 = 可能空出了位置：后台会话的队列继续发，当前会话被上限退回的也重试。 */
function retryQueuesAfterIdle() {
  for (const [runId, saved] of runUi) {
    if (saved.queuePaused || !saved.messageQueue.length || saved.inflight.size) continue;
    const entry = state.activityByRun[runId];
    if (entry && (entry.activity === 'running' || entry.activity === 'waiting')) continue;
    const item = saved.messageQueue.shift();
    delete item.bounced;
    saved.inflight.set(item.id, item);
    send({ ...item.payload, clientId: item.id, queueIfBusy: true, runId });
  }
  const head = state.messageQueue[0];
  if (head?.bounced === 'limit' && !state.queuePaused) {
    delete head.bounced;
    state.messageQueue.shift();
    renderQueue();
    dispatchUserInput(head);
  }
}

function handleRunLimit(data) {
  limitBouncedIds.add(data.clientId);
  appendSystemMsg(`已有 ${data.limit} 个任务在运行，空出后自动发送`);
}

const ACTIVITY_LABELS = { running: '运行中', waiting: '等待批准', done: '有新回复', error: '出错了' };

function sessionActivityOf(sessionId) {
  const runId = state.runBySession[sessionId];
  const entry = runId && state.activityByRun[runId];
  if (!entry) return null;
  if (entry.activity === 'running' || entry.activity === 'waiting') return entry.activity;
  if (runId === state.viewRunId) return null;
  if (entry.failed) return 'error';
  return entry.unread ? 'done' : null;
}

function renderSessionActivity(item, sessionId) {
  item.querySelector('.session-activity')?.remove();
  const activity = sessionActivityOf(sessionId);
  if (!activity) return;
  const mark = document.createElement('span');
  mark.className = 'session-activity';
  mark.dataset.activity = activity;
  mark.title = ACTIVITY_LABELS[activity];
  mark.setAttribute('aria-label', ACTIVITY_LABELS[activity]);
  item.prepend(mark);
}

function renderAllSessionActivity() {
  dom.sessionList.querySelectorAll('.session-item').forEach(item => renderSessionActivity(item, item.dataset.sessionId));
  renderStartRecents();
  if (!dom.railSessions) return;
  const all = Object.keys(state.runBySession).map(sessionOfRun => state.runBySession[sessionOfRun] !== state.viewRunId ? sessionActivityOf(sessionOfRun) : null);
  const top = ['waiting', 'error', 'done', 'running'].find(x => all.includes(x));
  if (top) dom.railSessions.dataset.attention = top;
  else delete dom.railSessions.dataset.attention;
}

function forgetSessionRun(sessionId) {
  const runId = state.runBySession[sessionId];
  if (!runId) return;
  delete state.runBySession[sessionId];
  delete state.activityByRun[runId];
  runUi.delete(runId);
}

// ── 开始页：没进入对话时显示 ─────────────────────────
const START_RECENT_COUNT = 5;
let defaultWorkspaceTried = false;

function shouldShowStart() {
  return !state.sessionId && !isTurnBusy() && dom.messages.childElementCount === 0;
}

function updateStartScreen() {
  const show = shouldShowStart();
  dom.emptyState.style.display = show ? '' : 'none';
  document.getElementById('main').classList.toggle('show-start', show);
  dom.startNew.textContent = state.cwd ? '新建对话' : '选择工作目录';
  dom.startDirPath.textContent = state.cwd || '还没有选择工作目录';
  dom.startDirPath.title = state.cwd || '';
  dom.startDirChange.hidden = !state.cwd;
}

function recentSessions() {
  const time = s => new Date(s.lastModified || 0).getTime() || 0;
  return [...state.sessions].sort((a, b) => time(b) - time(a));
}

function renderStartRecents() {
  const list = recentSessions();
  dom.startRecentSection.hidden = list.length === 0;
  dom.startRecentAll.hidden = list.length <= START_RECENT_COUNT;
  dom.startRecentList.replaceChildren(...list.slice(0, START_RECENT_COUNT).map((s) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'start-recent-item';
    const title = document.createElement('span');
    title.className = 'start-recent-title';
    title.textContent = sessionDisplayTitle(s);
    title.title = title.textContent;
    const time = document.createElement('time');
    time.textContent = formatSessionTime(s.lastModified);
    btn.append(title, time);
    renderSessionActivity(btn, s.sessionId);
    btn.addEventListener('click', () => openSession(s));
    li.appendChild(btn);
    return li;
  }));
}

/** 打开就能输入：沿用最近一次对话的目录。目录没了就算了，留给用户自己选。 */
async function applyDefaultWorkspace() {
  if (defaultWorkspaceTried || state.cwd || state.sessionId) return;
  const recent = recentSessions().find(s => s.cwd);
  if (!recent) return;
  defaultWorkspaceTried = true;
  let path = null;
  try {
    const resp = await fetch(`/api/check-directory?path=${encodeURIComponent(recent.cwd)}`);
    const result = await resp.json();
    if (result.valid) path = result.path;
  } catch { /* 校验不了就不自动选 */ }
  // 等待期间用户可能已经点进别的会话或自己选了目录
  if (!path || state.cwd || state.sessionId || dom.messages.childElementCount) return;
  state.cwd = path;
  beginRunSwitch();
  updateUIState();
  send({ type: 'create_session', directory: path, permissionMode: state.permissionMode });
}

function fillPrompt(text) {
  const draft = dom.userInput.value;
  dom.userInput.value = draft.trim() ? draft.replace(/\s*$/, '') + '\n' + text : text;
  dom.userInput.dispatchEvent(new Event('input', { bubbles: true }));
  dom.userInput.focus();
  dom.userInput.setSelectionRange(dom.userInput.value.length, dom.userInput.value.length);
}

dom.startNew.addEventListener('click', () => {
  if (!state.cwd) { dom.btnPickDir.click(); return; }
  dom.btnNew.click();
  dom.userInput.focus();
});
dom.startDirChange.addEventListener('click', () => dom.btnPickDir.click());
dom.startRecentAll.addEventListener('click', () => openDrawer());
dom.emptyState.addEventListener('click', (event) => {
  const item = event.target.closest('.start-can-item');
  if (item) fillPrompt(item.dataset.prompt);
});

function updateUIState() {
  const hasCwd = !!state.cwd;

  // Always show input area + messages area
  dom.inputArea.style.display = 'block';
  dom.messages.style.display = 'flex';

  if (hasCwd) {
    const parts = state.cwd.split(/[/\\]/);
    dom.cwdName.textContent = parts[parts.length - 1] || state.cwd;
    dom.cwdFull.textContent = state.cwd;
    dom.sidebarSessionId.textContent = state.sessionId ? `会话: ${state.sessionId.slice(0, 5)}...` : '';
    dom.topbarProjectPath.textContent = state.cwd;
    if (!state.sessionId) dom.topbarSessionTitle.textContent = '新对话';
    document.title = (parts[parts.length - 1] || state.cwd) + ' — cc-GAdesktop';
  } else {
    dom.cwdName.textContent = '';
    dom.cwdFull.textContent = '';
    dom.sidebarSessionId.textContent = '';
    dom.topbarSessionTitle.textContent = '新对话';
    dom.topbarProjectPath.textContent = '尚未选择工作区';
    document.title = 'cc-GAdesktop';
  }

  const wrapper = document.getElementById('input-wrapper');
  if (state.isThinking || state.turnActive) {
    // 忙时发送按钮仍在（发送 = 加入待发送队列），旁边是停止按钮
    dom.btnSend.style.display = 'flex';
    dom.btnSend.disabled = !hasCwd;
    dom.btnSend.style.opacity = hasCwd ? '1' : '0.4';
    dom.btnSend.title = '加入待发送（AI 完成后自动发送）';
    dom.btnInterrupt.style.display = 'flex';
    dom.btnInterrupt.title = '停止当前回复';
    if (dom.btnSteer) dom.btnSteer.style.display = 'flex';
    wrapper?.classList.add('busy');
    dom.userInput.placeholder = 'AI 正在工作… Enter 排队等完成后发送，Ctrl+Enter 插话（不打断）';
  } else {
    // Always show send button, let disabled state handle it
    dom.btnSend.style.display = 'flex';
    dom.btnSend.disabled = !hasCwd;
    dom.btnSend.style.opacity = hasCwd ? '1' : '0.4';
    dom.btnSend.title = '发送';
    dom.btnInterrupt.style.display = 'none';
    if (dom.btnSteer) dom.btnSteer.style.display = 'none';
    wrapper?.classList.remove('busy');
    dom.userInput.placeholder = '发送消息给 Claude Code';
  }
  updateStartScreen();
}

// ── 待发送队列（2026-09-24）──────────────────────────────────────────────
// AI 忙时发的消息不再被丢弃/打断当前回复：先排队（输入框上方可见、可撤回、可"立即发送"），
// 后端回 idle（本轮进程彻底收尾）后自动发下一条。上一轮被中断/出错/切换会话 → 暂停，等用户点"继续"。
let queueSeq = 0;

function isTurnBusy() {
  return state.isThinking || state.turnActive;
}

function dispatchUserInput(item, { force = false } = {}) {
  state.turnActive = true;
  if ('autoTitle' in item) state.pendingAutoTitle = item.autoTitle;
  state.lastSentImages = item.payload.images || [];
  // clientId：后端按它去重（被退回后重试时不会发两遍）；force = "立即发送"（允许打断）
  state.inflight.set(item.id, item);
  const title = state.sessions.find(x => x.sessionId === state.sessionId);
  const sessionTitle = title ? (title.customTitle || title.summary || title.firstPrompt) : '';
  send({ ...item.payload, clientId: item.id, queueIfBusy: force ? false : true, ...(sessionTitle ? { title: sessionTitle } : {}) });
}

// 后端说"我还在忙"→ 把这条放回队首（它被退回来了，没发出去、也没打断）
function requeueBounced(clientId, why) {
  const item = state.inflight.get(clientId);
  if (!item) return;
  state.inflight.delete(clientId);
  state.turnActive = why !== 'limit'; // busy = 后端还在跑，别再直接发；limit = 这个会话其实空闲
  if (why) item.bounced = why;
  if (!state.messageQueue.some((x) => x.id === clientId)) state.messageQueue.unshift(item);
  renderQueue();
}

// 兜底：被退回的消息如果后端一直没回 idle（状态不同步/漏了消息），每 5 秒重试一次；
//   后端只会在真正空闲时收下，重复的按 clientId 忽略，所以重试是安全的
setInterval(() => {
  const head = state.messageQueue[0];
  if (!head || !head.bounced || state.queuePaused) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  head.bounced = false;
  state.messageQueue.shift();
  renderQueue();
  dispatchUserInput(head);
}, 5000);

// 所有"发消息给 AI"的入口都走这里：空闲直接发，忙则排队
function submitUserInput(payload, extra = {}) {
  const item = { id: ++queueSeq, payload, ...extra };
  if (isTurnBusy() || state.messageQueue.length) {
    state.messageQueue.push(item);
    if (state.turnFailed) state.queuePaused = true;
    renderQueue();
    return 'queued';
  }
  dispatchUserInput(item);
  return 'sent';
}

function drainQueue() {
  if (state.queuePaused || isTurnBusy() || !state.messageQueue.length) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const item = state.messageQueue.shift();
  renderQueue();
  dispatchUserInput(item);
}

function handleTurnIdle() {
  finishThinkingTurn(state.turnFailed || thinkingTiming.turn?.failed ? 'error' : 'complete');
  clearPromptQueue();
  resetTaskState();
  // 没有 tool_result / result 的剩余工具也必须收束，不能在下一轮被误标成功。
  finishPendingTools(true);
  if (state.turnFailed) pauseQueueIfAny();
  state.turnFailed = false;
  state.turnActive = false;
  if (state.isThinking) {
    state.isThinking = false;
    hideThinking();
    cleanupStreamingElements();
  }
  updateUIState();
  rebuildProcessGroups();
  scrollToBottom();
  drainQueue();
}

function pauseQueueIfAny() {
  if (state.messageQueue.length) {
    state.queuePaused = true;
    renderQueue();
  }
}

function renderQueue() {
  let box = document.getElementById('message-queue');
  if (!state.messageQueue.length) {
    state.queuePaused = false;
    if (box) box.remove();
    return;
  }
  if (!box) {
    box = document.createElement('div');
    box.id = 'message-queue';
    const wrapper = document.getElementById('input-wrapper');
    wrapper.parentNode.insertBefore(box, wrapper);
  }
  box.innerHTML = '';
  box.classList.toggle('paused', state.queuePaused);

  const head = document.createElement('div');
  head.className = 'mq-head';
  const title = document.createElement('span');
  title.textContent = state.queuePaused
    ? `待发送 ${state.messageQueue.length} 条 · 已暂停（上一轮被中断/出错或切换了会话）`
    : `待发送 ${state.messageQueue.length} 条 · AI 完成后自动依次发送（想马上发就点右边的"打断并发送"）`;
  head.appendChild(title);
  if (state.queuePaused) {
    const resume = document.createElement('button');
    resume.className = 'mq-btn mq-resume';
    resume.textContent = '继续发送';
    resume.onclick = () => {
      // 用户已确认这次失败；idle 不应撤销选择，新的失败仍会重新暂停。
      state.turnFailed = false;
      state.queuePaused = false;
      renderQueue();
      drainQueue();
    };
    head.appendChild(resume);
  }
  const clear = document.createElement('button');
  clear.className = 'mq-btn';
  clear.textContent = '全部撤回';
  clear.title = '撤回全部待发送消息（第一条放回输入框）';
  clear.onclick = () => {
    const first = state.messageQueue[0];
    if (first && !dom.userInput.value.trim()) {
      dom.userInput.value = first.payload.content || '';
      dom.userInput.dispatchEvent(new Event('input'));
    }
    state.messageQueue = [];
    renderQueue();
  };
  head.appendChild(clear);
  box.appendChild(head);

  for (const item of state.messageQueue) {
    const row = document.createElement('div');
    row.className = 'mq-item';
    const text = document.createElement('span');
    text.className = 'mq-text';
    const imgs = (item.payload.images || []).length;
    text.textContent = (item.payload.content || '') + (imgs ? `  [图片×${imgs}]` : '');
    text.title = '点击放回输入框编辑';
    text.onclick = () => {
      // 放回输入框编辑（从队列移除）
      state.messageQueue = state.messageQueue.filter(x => x.id !== item.id);
      if (dom.userInput.value.trim()) dom.userInput.value += '\n' + (item.payload.content || '');
      else dom.userInput.value = item.payload.content || '';
      if (item.payload.images?.length) { state.pendingImages.push(...item.payload.images); renderImageChips(); }
      dom.userInput.dispatchEvent(new Event('input'));
      dom.userInput.focus();
      renderQueue();
    };
    const now = document.createElement('button');
    if (isTurnBusy()) {
      const steer = document.createElement('button');
      steer.className = 'mq-btn mq-steer';
      steer.textContent = '插话';
      steer.title = '不打断，AI 做完当前这一步就会看到';
      steer.onclick = () => {
        state.messageQueue = state.messageQueue.filter(x => x.id !== item.id);
        renderQueue();
        dispatchSteer(item);
      };
      row.appendChild(steer);
    }
    now.className = 'mq-btn mq-now';
    now.textContent = '打断并发送';
    now.title = '停止 AI 当前回复，马上发送这一条（会丢弃它还没做完的活）';
    now.onclick = () => {
      state.messageQueue = state.messageQueue.filter(x => x.id !== item.id);
      state.queuePaused = false;
      renderQueue();
      dispatchUserInput(item, { force: true }); // 立即发送 = 明确要打断
    };
    const del = document.createElement('button');
    del.className = 'mq-btn mq-del';
    del.textContent = '×';
    del.title = '撤回这一条';
    del.onclick = () => {
      state.messageQueue = state.messageQueue.filter(x => x.id !== item.id);
      renderQueue();
    };
    row.appendChild(text);
    row.appendChild(now);
    row.appendChild(del);
    box.appendChild(row);
  }
}

// ── Session usage (historical totals) ────────────────────────────────────

function formatSessionUsageShort(usage) {
  if (!usage) return '';
  const input = usage.inputTokens || 0;
  const output = usage.outputTokens || 0;
  if (!input && !output) return '';
  return `↑${formatTokens(input)} ↓${formatTokens(output)}`;
}

function formatSessionUsageFull(usage) {
  if (!usage) return '';
  const parts = [];
  if (usage.inputTokens) parts.push(`输入 ${formatTokens(usage.inputTokens)}`);
  if (usage.outputTokens) parts.push(`输出 ${formatTokens(usage.outputTokens)}`);
  if (usage.cacheReadInputTokens) parts.push(`缓存读 ${formatTokens(usage.cacheReadInputTokens)}`);
  if (usage.cacheCreationInputTokens) parts.push(`缓存写 ${formatTokens(usage.cacheCreationInputTokens)}`);
  return parts.join(' · ');
}

function mergeSessionUsage(groups) {
  if (!groups) return;
  for (const g of groups) {
    for (const s of g.sessions || []) {
      if (s && s.usage) state.sessionUsageMap[s.sessionId] = s.usage;
    }
  }
}

function backfillTopbarUsage(usage) {
  const u = state.sessionUsage;
  if (u.input || u.output || u.cacheRead || u.cacheWrite || u.cost) return;
  state.sessionUsage = {
    input: usage.inputTokens || 0,
    output: usage.outputTokens || 0,
    cacheRead: usage.cacheReadInputTokens || 0,
    cacheWrite: usage.cacheCreationInputTokens || 0,
    cost: 0,
  };
  updateTopbarUsage();
}

function handleSessionUsage(items) {
  if (!items) return;
  let currentUsage = null;
  for (const [sessionId, usage] of Object.entries(items)) {
    state.sessionUsageMap[sessionId] = usage;
    if (sessionId === state.sessionId) currentUsage = usage;
  }

  // Update sidebar labels in place (no full re-render → no flicker)
  for (const [sessionId, usage] of Object.entries(items)) {
    const item = dom.sessionList.querySelector(`.session-item[data-session-id="${sessionId}"]`);
    if (!item) continue;
    if (usage && (usage.inputTokens || usage.outputTokens)) item.title = formatSessionUsageFull(usage);
    else item.removeAttribute('title');
  }

  if (currentUsage) backfillTopbarUsage(currentUsage);
}

// ── Session list ─────────────────────────────────────────────────────────

/** 列表里的标题：路径只留文件名、网址只留域名、去掉引号。原文仍保存在会话里，搜索也按原文。 */
function cleanTitle(raw) {
  const original = String(raw || '').trim();
  const base = p => p.split(/[\\/]+/).filter(Boolean).pop() || p;
  let t = original;
  // 先处理引号里的路径（路径里可能有空格）
  t = t.replace(/["“'「『]([^"”'」』]*[\\/][^"”'」』]*)["”'」』]/g, (_, p) => ' ' + base(p) + ' ');
  t = t.replace(/https?:\/\/([^\/\s]+)\S*/g, ' $1 ');
  t = t.replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"“”'「」『』，。、；;：:!?！？()（）]*/g, p => ' ' + base(p) + ' ');
  t = t.replace(/(?:^|\s)(\/[^\s/]+(?:\/[^\s/]+)+)/g, (m, p) => ' ' + base(p) + ' ');
  t = t.replace(/["“”「」『』]/g, ' ').replace(/\s+/g, ' ').replace(/\s+([，。、；：！？,.;:!?])/g, '$1').trim();
  t = t.replace(/^[，。、,;；:：]+|[，。、,;；:：]+$/g, '').trim();
  return t || original;
}

function sessionDisplayTitle(s) {
  return cleanTitle(s.customTitle || s.summary || s.firstPrompt) || '(无标题)';
}

function openSession(s) {
  const sessionTitle = sessionDisplayTitle(s);
  $$('.session-item.active').forEach(el => el.classList.remove('active'));
  $$('.session-item').forEach(el => { if (el.dataset.sessionId === s.sessionId) el.classList.add('active'); });
  const targetMode = savedRunForSession(s.sessionId)?.permissionMode;
  closeDrawer();
  beginRunSwitch();
  resetThinkingTiming();
  window.ccMotion?.ghostOut(dom.messages);
  dom.messages.innerHTML = '';
  clearPromptQueue();
  resetTaskState();
  state.sessionId = s.sessionId;
  state.cwd = s.cwd;
  state.lastEchoedContent = null;
  state.pendingAutoTitle = null;
  resetSessionUsage();
  dom.topbarSessionTitle.textContent = sessionTitle;
  updateUIState();
  send({ type: 'resume_session', sessionId: s.sessionId, directory: s.cwd, permissionMode: targetMode || state.permissionMode, title: sessionTitle });
}

function renderSessionList(groups) {
  // Restore refresh button & remove loading state
  dom.btnRefresh.innerHTML = ICONS.refresh;
  dom.btnRefresh.disabled = false;
  dom.sessionList.classList.remove('loading');
  const spinner = document.getElementById('session-list-spinner');
  if (spinner) spinner.style.display = 'none';

  if (!groups || groups.length === 0) {
    dom.sessionList.innerHTML = '';
    dom.sessionList.appendChild(dom.sessionEmpty);
    dom.sessionEmpty.style.display = 'block';
    state.sessions = [];
    return;
  }

  dom.sessionEmpty.style.display = 'none';
  state.sessionGroups = groups;
  state.sessions = groups.flatMap(g => g.sessions.map(s => ({ ...s, cwd: s.cwd || g.directory })));
  const query = state.sessionQuery.trim().toLowerCase();
  dom.sessionList.innerHTML = '';
  let visibleCount = 0;

  for (const group of groups) {
    const dir = group.directory;
    const sessions = group.sessions.filter(s => {
      if (!query) return true;
      const haystack = [s.customTitle, s.summary, s.firstPrompt, dir].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(query);
    });
    if (sessions.length === 0) continue;
    visibleCount += sessions.length;
    const isCollapsed = query ? false : state.collapsedGroups[dir] !== false;

    const groupDiv = document.createElement('div');
    groupDiv.className = 'session-group';
    if (isCollapsed) groupDiv.classList.add('collapsed');

    const header = document.createElement('div');
    header.className = 'session-group-header';
    const chevron = document.createElement('span');
    chevron.className = 'session-group-chevron';
    chevron.innerHTML = isCollapsed ? ICONS.chevronRight : ICONS.chevronDown;
    const icon = document.createElement('span');
    icon.className = 'session-group-icon';
    icon.innerHTML = ICONS.folder;
    const name = document.createElement('span');
    name.className = 'session-group-name';
    name.textContent = dir;
    name.title = dir;
    const count = document.createElement('span');
    count.className = 'session-group-count';
    count.textContent = sessions.length;

    const deleteDirBtn = document.createElement('button');
    deleteDirBtn.className = 'session-group-delete';
    deleteDirBtn.innerHTML = ICONS.trash;
    deleteDirBtn.title = '删除该目录下的所有会话';
    deleteDirBtn.onclick = (e) => {
      e.stopPropagation();
      const n = sessions.length;
      if (!confirm(`确定删除「${dir}」下的 ${n} 个会话吗？\n\n只会删除对话记录，不会删除磁盘上的文件夹。\n此操作无法撤销。`)) return;
      send({ type: 'delete_sessions_in_dir', directory: dir });
    };

    header.append(chevron, icon, name, count, deleteDirBtn);

    header.onclick = () => {
      const collapsed = groupDiv.classList.toggle('collapsed');
      chevron.innerHTML = collapsed ? ICONS.chevronRight : ICONS.chevronDown;
      state.collapsedGroups[dir] = collapsed;
    };
    groupDiv.appendChild(header);

    const body = document.createElement('div');
    body.className = 'session-group-body';

    for (const s of sessions) {
      const item = document.createElement('div');
      item.className = 'session-item';
      item.dataset.sessionId = s.sessionId;
      if (s.sessionId === state.sessionId) item.classList.add('active');
      const itemName = document.createElement('span');
      const sessionTitle = sessionDisplayTitle(s);
      itemName.textContent = sessionTitle;
      itemName.title = s.customTitle || s.summary || s.firstPrompt;
      itemName.style.flex = '1';
      itemName.style.overflow = 'hidden';
      itemName.style.textOverflow = 'ellipsis';
      item.appendChild(itemName);
      renderSessionActivity(item, s.sessionId);

      const usage = state.sessionUsageMap[s.sessionId];
      if (usage && (usage.inputTokens || usage.outputTokens)) item.title = formatSessionUsageFull(usage);

      const time = document.createElement('time');
      time.className = 'session-time';
      time.textContent = formatSessionTime(s.lastModified);
      item.appendChild(time);

      const actions = document.createElement('span');
      actions.className = 'session-actions';
      const renameBtn = document.createElement('button');
      renameBtn.className = 'btn-icon';
      renameBtn.innerHTML = ICONS.edit;
      renameBtn.title = '重命名';

      function startRename(e) {
        e.stopPropagation();
        const currentName = s.customTitle || s.summary || s.firstPrompt || '';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'session-rename-input';
        input.value = currentName;
        item.replaceChild(input, itemName);
        time.style.display = 'none';
        actions.innerHTML = '';
        const saveBtn = document.createElement('button');
        saveBtn.className = 'btn-icon btn-icon-save'; saveBtn.innerHTML = ICONS.check; saveBtn.title = '保存';
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'btn-icon btn-icon-cancel'; cancelBtn.innerHTML = ICONS.x; cancelBtn.title = '取消';
        function finishRename(save) {
          const newTitle = input.value.trim();
          if (save && newTitle && newTitle !== currentName) {
            send({ type: 'rename_session', sessionId: s.sessionId, title: newTitle });
            s.customTitle = newTitle;
            itemName.textContent = newTitle;
            if (s.sessionId === state.sessionId) dom.topbarSessionTitle.textContent = newTitle;
          }
          item.replaceChild(itemName, input);
          time.style.display = '';
          actions.innerHTML = '';
          actions.append(renameBtn, deleteBtn);
        }
        saveBtn.onclick = (ev) => { ev.stopPropagation(); finishRename(true); };
        cancelBtn.onclick = (ev) => { ev.stopPropagation(); finishRename(false); };
        input.addEventListener('keydown', (ev) => {
          ev.stopPropagation();
          if (ev.key === 'Enter' && !ev.isComposing) finishRename(true);
          if (ev.key === 'Escape') finishRename(false);
        });
        actions.append(saveBtn, cancelBtn);
        input.focus(); input.select();
      }
      renameBtn.onclick = startRename;

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'btn-icon btn-icon-danger';
      deleteBtn.innerHTML = ICONS.trash;
      deleteBtn.title = '删除会话';
      deleteBtn.onclick = (e) => {
        e.stopPropagation();
        const title = s.customTitle || s.summary || s.firstPrompt || '(无标题)';
        const live = ['running', 'waiting'].includes(sessionActivityOf(s.sessionId));
        const warning = live ? '这个会话的任务还在运行，删除会先停止它。\n' : '';
        if (!confirm(`确定要删除会话「${title}」吗？\n${warning}此操作无法撤销。`)) return;
        send({ type: 'delete_session', sessionId: s.sessionId, directory: s.cwd });
      };

      actions.append(renameBtn, deleteBtn);
      item.appendChild(actions);

      item.onclick = () => openSession(s);
      body.appendChild(item);
    }
    groupDiv.appendChild(body);
    dom.sessionList.appendChild(groupDiv);
  }

  if (!visibleCount) {
    dom.sessionList.innerHTML = '<div class="session-search-empty">没有匹配的会话</div>';
  }
}

function formatSessionTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const diff = Date.now() - date.getTime();
  if (diff < 86400000) return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  if (diff < 604800000) return date.toLocaleDateString('zh-CN', { weekday: 'short' });
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function summarizeTitle(raw) {
  let t = (raw || '').trim();
  // Strip slash-command / skill prefixes, e.g. "/review /foo ..."
  t = t.replace(/^\s*(\/\S+\s*)+/, '');
  // Strip Claude Code slash-command XML wrapper if present.
  t = t.replace(/^<command-(?:name|message)>[^<]*<\/command-(?:name|message)>/g, '');
  t = t.replace(/[#*`>\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  t = cleanTitle(t);
  if (!t) return '';
  // Cut at the first sentence-ending punctuation if it's far enough in.
  const cut = t.search(/[。！？!?；;，,]/);
  if (cut > 10) t = t.slice(0, cut);
  if (t.length > 24) t = t.slice(0, 24) + '…';
  return t;
}

function maybeAutoTitleSession() {
  const raw = state.pendingAutoTitle;
  state.pendingAutoTitle = null;
  if (!raw || !state.sessionId) return;
  if (state.autoTitledForSession === state.sessionId) return;
  const title = summarizeTitle(raw);
  if (!title) return;
  state.autoTitledForSession = state.sessionId;
  dom.topbarSessionTitle.textContent = title;
  send({ type: 'rename_session', sessionId: state.sessionId, title });
}

dom.sessionSearch?.addEventListener('input', () => {
  state.sessionQuery = dom.sessionSearch.value;
  renderSessionList(state.sessionGroups);
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  const isTyping = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable;
  if (event.key === '/' && !isTyping) {
    event.preventDefault();
    openDrawer({ focusSearch: true });
  }
  if (event.key === 'Escape') {
    if (document.activeElement === dom.sessionSearch && dom.sessionSearch.value) {
      // 第一下只清空搜索，再按才收起列表
      dom.sessionSearch.value = '';
      state.sessionQuery = '';
      renderSessionList(state.sessionGroups);
      return;
    }
    if (dom.topbarMoreMenu && !dom.topbarMoreMenu.hidden) { closeTopbarMenu(); dom.topbarMore.focus(); return; }
    if (dom.topbarUsage?.classList.contains('open')) { closeUsageDetail(); return; }
    if (document.body.classList.contains('sidebar-open')) { dom.sessionSearch?.blur(); closeDrawer(); }
  }
});

function refreshSessions() {
  send({ type: 'get_sessions' });
}

// ── Messages ─────────────────────────────────────────────────────────────

let sawStreamText = false;

function appendMessage(role, content, opts = {}) {
  const el = document.createElement('div');
  el.className = `message ${role}`;

  if (opts.label) {
    const label = document.createElement('div');
    label.className = 'msg-label';
    label.textContent = opts.label;
    el.appendChild(label);
  }

  if (opts.images && opts.images.length) {
    const imgWrap = document.createElement('div');
    imgWrap.className = 'image-attachments';
    for (const img of opts.images) {
      const image = document.createElement('img');
      image.className = 'chat-image';
      image.src = `data:${img.media_type || 'image/png'};base64,${img.data}`;
      image.alt = '附件图片';
      image.title = '点击查看大图';
      image.addEventListener('click', () => showImageLightbox(image.src));
      imgWrap.appendChild(image);
    }
    el.appendChild(imgWrap);
  }

  if (typeof content === 'string') {
    el.dataset.rawText = content;
    const textDiv = document.createElement('div');
    textDiv.innerHTML = formatContent(content);
    el.appendChild(textDiv);
    highlightCodeBlocks(el);
  }

  dom.messages.appendChild(el);
  attachMessageActions(el, role);
  scrollToBottom();

  return el;
}

function showImageLightbox(src) {
  let box = document.getElementById('image-lightbox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'image-lightbox';
    box.innerHTML = '<img alt="预览">';
    document.body.appendChild(box);
    box.addEventListener('click', () => box.classList.remove('open'));
  }
  box.querySelector('img').src = src;
  box.classList.add('open');
}

function normalizeAssistantContent(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string' && content.length > 0) {
    return [{ type: 'text', text: content }];
  }
  return [];
}

function appendAssistantMessage(data) {
  const content = normalizeAssistantContent(data.content);
  for (const block of content) if (block?.type === 'tool_use') rememberChildTool(data, block.id);
  const main = !data.parent_tool_use_id;
  const turn = isMainTimingEvent(data) ? thinkingTiming.turn : null;
  if (turn && data.uuid) {
    if (turn.finalIds.has(data.uuid)) return;
    turn.finalIds.add(data.uuid);
    if (turn.finalIds.size > 200) turn.finalIds.delete(turn.finalIds.values().next().value);
  }
  if (turn) setThinkingActivity('处理中', { boundary: true });
  if (content.length === 0) return;
  // The final assistant frame has no message.id in this protocol. Associate it
  // with the current main stream and its block indices, not per-frame UUIDs.
  const observed = turn?.message && !turn.message.finalized ? turn.message : null;
  const messageKey = observed?.key || `final-${data.uuid || ++thinkingTiming.messageSequence}`;
  if (observed) observed.finalized = true;

  const focusedThinking = document.activeElement?.closest('.thinking-record summary');
  const streamOwner = data.parent_tool_use_id || 'main';
  const hadStream = [...dom.messages.querySelectorAll('.message.claude.streaming')].some(s => s.dataset.streamOwner === streamOwner);
  cleanupStreamingElements(streamOwner);

  const useTypewriter = !sawStreamText;
  sawStreamText = false;

  const el = document.createElement('div');
  el.className = 'message claude ' + (hadStream ? 'wb-settled' : 'wb-enter');
  const textParts = [];
  const textBlocks = [];

  for (const [index, block] of content.entries()) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      if (!main) continue;
      let record = observed?.blocks.get(index);
      if (!record) record = createThinkingRecord(messageKey, index, block.thinking || '');
      else if (typeof block.thinking === 'string' && block.thinking) setThinkingRecordText(record, block.thinking);
      el.appendChild(record.node);
    } else if (block.type === 'text') {
      const text = typeof block.text === 'string' ? block.text : String(block.text || '');
      if (!text) continue;
      textParts.push(text);
      const div = document.createElement('div');
      el.appendChild(div);
      textBlocks.push({ div, text });
    } else if (block.type === 'tool_use') {
      const tool = ensureToolProgress(block.id, block.name, el, block.input);
      el.appendChild(tool);
    } else if (block.type === 'tool_result') {
      handleToolResult(block, el);
    }
  }

  if (textParts.length > 0) el.dataset.rawText = textParts.join('\n\n');

  // Only append if there's any visible content
  if (el.children.length > 0) {
    dom.messages.appendChild(el);
    rebuildProcessGroups();
    highlightCodeBlocks(el);
    attachMessageActions(el, 'claude');
    scrollToBottom();

    if (useTypewriter && textBlocks.length > 0) {
      revealTextBlocks(textBlocks, 0);
    } else {
      for (const block of textBlocks) {
        block.div.innerHTML = formatContent(block.text);
      }
      highlightCodeBlocks(el);
    }
  }
  // Reparenting an existing details subtree blurs its summary in Chromium.
  // Restore only that previously focused control, never the input or body.
  if (focusedThinking?.isConnected && document.activeElement !== focusedThinking) {
    focusedThinking.focus({ preventScroll: true });
  }
}

function revealTextBlocks(blocks, index) {
  if (index >= blocks.length) return;
  const block = blocks[index];
  revealText(block.div, block.text, () => revealTextBlocks(blocks, index + 1));
}

function revealText(div, text, done) {
  let pos = 0;
  div.classList.add('stream-text');
  function frame() {
    pos = Math.min(text.length, pos + 12);
    div.innerHTML = formatContent(text.slice(0, pos));
    highlightCodeBlocks(div);
    window.ccMotion?.fadeTail(div, 12);
    scrollToBottom();
    if (pos < text.length) {
      requestAnimationFrame(frame);
    } else {
      div.classList.remove('stream-text');
      if (done) done();
    }
  }
  requestAnimationFrame(frame);
}

function handleStreamEvent(data) {
  if (!data.event) return;

  // Child streams may interleave with the main stream. Keep their placeholders
  // separate so a child final message cannot remove a running main record.
  const owner = data.parent_tool_use_id || 'main';
  let streamEl = [...dom.messages.querySelectorAll('.message.claude.streaming')]
    .find(el => el.dataset.streamOwner === owner);
  if (!streamEl) {
    streamEl = document.createElement('div');
    streamEl.className = 'message claude streaming wb-enter';
    streamEl.dataset.streamOwner = owner;
    dom.messages.appendChild(streamEl);
  }

  const event = data.event;
  observeThinkingStream(data, streamEl);

  if (event.type === 'content_block_delta') {
    if (event.delta?.type === 'thinking_delta') {
      // Main-stream thinking is rendered by observeThinkingStream. Child
      // reasoning is not mixed into the user's main-stream timing record.
    } else if (event.delta?.type === 'text_delta') {
      sawStreamText = true;
      // Accumulate raw text, then re-render the whole block. Rendering each
      // delta separately breaks markdown that spans chunks (code fences,
      // bold, tables, lists), so we keep the raw source and format it fully.
      let textDiv = streamEl.querySelector('.stream-text');
      if (!textDiv) {
        textDiv = document.createElement('div');
        textDiv.className = 'stream-text';
        streamEl.appendChild(textDiv);
      }
      streamEl.dataset.streamText = (streamEl.dataset.streamText || '') + event.delta.text;
      if (!streamEl._renderQueued) {
        streamEl._renderQueued = true;
        requestAnimationFrame(() => {
          streamEl._renderQueued = false;
          const target = streamEl.querySelector('.stream-text');
          if (target) {
            const raw = streamEl.dataset.streamText || '';
            const added = raw.length - (streamEl._shownLen || 0);
            streamEl._shownLen = raw.length;
            target.innerHTML = formatContent(raw);
            window.ccMotion?.fadeTail(target, added);
          }
        });
      }
    } else if (event.delta?.type === 'input_json_delta') {
      // Tool use JSON accumulation
      let toolDiv = streamEl.querySelector('.stream-tool-json');
      if (!toolDiv) {
        toolDiv = document.createElement('div');
        toolDiv.className = 'stream-tool-json';
        streamEl.appendChild(toolDiv);
      }
      toolDiv.textContent += event.delta.partial_json || '';
    }
  } else if (event.type === 'content_block_start') {
    if (event.content_block?.type === 'tool_use') {
      rememberChildTool(data, event.content_block.id);
      ensureToolProgress(event.content_block.id, event.content_block.name, streamEl);
    }
  } else if (event.type === 'content_block_stop') {
    // Only the tool input has finished streaming, not the tool execution.
  } else if (event.type === 'message_delta') {
    // Handle stop reason etc.
  }

  if (data.ttft_ms && !streamEl.dataset.ttft) {
    streamEl.dataset.ttft = data.ttft_ms;
  }

  scrollToBottom();
}

function findToolProgress(id) {
  if (!id) return null;
  return [...dom.messages.querySelectorAll('.tool-progress[data-id]')]
    .find(tool => tool.dataset.id === id) || null;
}

// 工具行：一行显示状态、动作、对象、用时，点开看输入和结果
const TOOL_LABELS = {
  Bash: '执行命令', PowerShell: '执行命令', Edit: '修改文件', Write: '写入文件', MultiEdit: '批量修改',
  Read: '读取文件', Glob: '查找文件', Grep: '搜索内容', WebFetch: '抓取网页', WebSearch: '联网搜索',
  Task: '派发子任务', TodoWrite: '更新任务', NotebookEdit: '改 Notebook', AskUserQuestion: '向用户提问',
};

function toolDisplayName(name) {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  const m = /^mcp__([^_]+)__(.+)$/.exec(name || '');
  return m ? m[1] + ':' + m[2] : String(name || '工具');
}

function summarizeToolInput(input) {
  const i = input || {};
  if (i.file_path) return String(i.file_path);
  if (i.notebook_path) return String(i.notebook_path);
  if (i.command) return String(i.command).replace(/\s+/g, ' ').slice(0, 300);
  if (i.pattern) return String(i.pattern).slice(0, 160);
  if (i.url) return String(i.url).slice(0, 200);
  if (i.query) return String(i.query).slice(0, 160);
  if (i.prompt) return String(i.prompt).replace(/\s+/g, ' ').slice(0, 160);
  if (i.description) return String(i.description).slice(0, 160);
  const text = JSON.stringify(i);
  return text === '{}' ? '' : text.slice(0, 200);
}

const TOOL_DETAIL_MAX = 4000;
const TOOL_DIFF_MAX_LINES = 300;
const TOOL_DIFF_CONTEXT = 2;

function clipToolText(text) {
  const value = String(text ?? '');
  return value.length > TOOL_DETAIL_MAX ? value.slice(0, TOOL_DETAIL_MAX) + '\n…（内容过长，已截断）' : value;
}

/** 取一块详情区并清空；工具行有了详情才变成可点击。内容一律走 textContent，不解析 HTML。 */
function toolDetailPart(tool, kind) {
  const detail = tool.querySelector('.tool-detail');
  if (!detail) return null;
  let part = detail.querySelector(`[data-part="${kind}"]`);
  if (!part) {
    part = document.createElement('div');
    part.className = 'td-part';
    part.dataset.part = kind;
    detail.appendChild(part);
  }
  part.replaceChildren();
  tool.tabIndex = 0;
  tool.setAttribute('role', 'button');
  if (!tool.hasAttribute('aria-expanded')) tool.setAttribute('aria-expanded', 'false');
  return part;
}

function tdAppend(part, tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  part.appendChild(el);
  return el;
}

function tdField(part, label, value) {
  if (value === undefined || value === null || value === '') return;
  const row = document.createElement('div');
  row.className = 'td-field';
  tdAppend(row, 'span', 'td-key', label);
  const nested = typeof value === 'object';
  tdAppend(row, nested ? 'pre' : 'span', 'td-value', clipToolText(nested ? JSON.stringify(value, null, 2) : value));
  part.appendChild(row);
}

/** 只比较首尾相同的行：工具给的是改动片段，这样足够看清改了什么，也不会卡住界面。 */
function toolDiffLines(oldText, newText) {
  const before = String(oldText ?? '').split('\n');
  const after = String(newText ?? '').split('\n');
  if (oldText === undefined || oldText === null || oldText === '') before.length = 0;
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const out = [];
  for (const line of before.slice(Math.max(0, head - TOOL_DIFF_CONTEXT), head)) out.push(['ctx', line]);
  for (const line of before.slice(head, before.length - tail)) out.push(['del', line]);
  for (const line of after.slice(head, after.length - tail)) out.push(['add', line]);
  for (const line of before.slice(before.length - tail, before.length - tail + TOOL_DIFF_CONTEXT)) out.push(['ctx', line]);
  return out;
}

function tdDiff(part, oldText, newText) {
  const all = toolDiffLines(oldText, newText);
  const pre = document.createElement('pre');
  pre.className = 'td-diff';
  for (const [kind, line] of all.slice(0, TOOL_DIFF_MAX_LINES)) tdAppend(pre, 'span', 'td-line ' + kind, line.length > TOOL_DETAIL_MAX ? line.slice(0, TOOL_DETAIL_MAX) + '…' : line);
  if (all.length > TOOL_DIFF_MAX_LINES) tdAppend(pre, 'span', 'td-more', `…其余 ${all.length - TOOL_DIFF_MAX_LINES} 行未显示`);
  part.appendChild(pre);
}

function renderToolInput(part, name, input) {
  switch (name) {
    case 'Edit':
      tdField(part, '文件', input.file_path);
      tdDiff(part, input.old_string, input.new_string);
      return;
    case 'MultiEdit':
      tdField(part, '文件', input.file_path);
      for (const edit of Array.isArray(input.edits) ? input.edits : []) tdDiff(part, edit?.old_string, edit?.new_string);
      return;
    case 'Write':
      tdField(part, '文件', input.file_path);
      tdDiff(part, '', input.content);
      return;
    case 'NotebookEdit':
      tdField(part, '文件', input.notebook_path);
      tdDiff(part, '', input.new_source);
      return;
    case 'Bash':
    case 'PowerShell':
      if (input.description) tdAppend(part, 'div', 'td-note', input.description);
      tdAppend(part, 'pre', 'td-code', '$ ' + clipToolText(input.command));
      return;
    case 'Read':
      tdField(part, '文件', input.file_path);
      if (input.offset || input.limit) {
        tdField(part, '范围', [input.offset ? `第 ${input.offset} 行起` : '', input.limit ? `共 ${input.limit} 行` : ''].filter(Boolean).join('，'));
      }
      return;
    default:
      for (const [key, value] of Object.entries(input)) tdField(part, key, value);
  }
}

function toolResultLabel(name, isError) {
  if (isError) return '错误';
  if (name === 'Bash' || name === 'PowerShell') return '输出';
  if (name === 'Read') return '内容';
  return '结果';
}

function setToolResult(tool, text, isError) {
  if (!text) return;
  const part = toolDetailPart(tool, 'result');
  if (!part) return;
  part.classList.toggle('is-error', !!isError);
  tdAppend(part, 'div', 'td-label', toolResultLabel(tool.dataset.name, isError));
  tdAppend(part, 'pre', 'td-code', clipToolText(text));
}

function setToolInput(tool, input) {
  if (!input || typeof input !== 'object') return;
  const target = tool.querySelector('.tool-target');
  if (target) { const text = summarizeToolInput(input); target.textContent = text; target.title = text; }
  const part = toolDetailPart(tool, 'input');
  if (part) renderToolInput(part, tool.dataset.name, input);
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(b => (typeof b === 'string' ? b : b?.text || '')).filter(Boolean).join('\n');
  return '';
}

function toggleToolDetail(tool) {
  const detail = tool.querySelector('.tool-detail');
  if (!detail || !detail.children.length) return;
  const opening = detail.hidden;
  detail.hidden = !opening;
  tool.setAttribute('aria-expanded', String(opening));
}

dom.messages.addEventListener('click', (event) => {
  const summary = event.target.closest('.process-summary');
  if (summary) { toggleProcessGroup(summary); return; }
  // 在详情里选文字、复制时不要收起
  if (event.target.closest('.tool-detail')) return;
  const tool = event.target.closest('.tool-progress');
  if (tool) toggleToolDetail(tool);
});
dom.messages.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (event.target.classList?.contains('process-summary')) {
    event.preventDefault();
    toggleProcessGroup(event.target);
    return;
  }
  if (!event.target.classList?.contains('tool-progress')) return;
  event.preventDefault();
  toggleToolDetail(event.target);
});

// ── 过程折叠：连续工具收成一行，一轮结束后只留最终回答 ─────────
// 消息节点不动，只给它们加隐藏标记并在前面插一行摘要，所以实时和历史、导出都走同一套。
const PROCESS_LIVE_MIN_TOOLS = 3;
const PROCESS_DONE_MIN_STEPS = 2;
const expandedProcessGroups = new Set();
let processGroupSeq = 0;
/** 每个过程组上次显示的摘要；运行中摘要变了（又多跑了工具）就让它轻跳一下 */
const processSummaryText = new Map();

function hasReplyText(el) {
  if (el.dataset.rawText?.trim()) return true;
  return [...el.children].some(c => !c.matches('.tool-progress, .thinking-record, .msg-actions, .msg-label') && c.textContent.trim());
}

function isToolOnlyMessage(el) {
  return !hasReplyText(el) && !!el.querySelector('.tool-progress');
}

function toolActionKey(name) {
  if (name === 'Read') return ['读取', '个文件', true];
  if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') return ['修改', '个文件', true];
  if (name === 'Write') return ['写入', '个文件', true];
  if (name === 'Bash' || name === 'PowerShell') return ['运行', '条命令', false];
  if (name === 'Grep') return ['搜索', '次', false];
  if (name === 'Glob') return ['查找', '次', false];
  if (name === 'WebFetch') return ['查看', '个网页', true];
  if (name === 'WebSearch') return ['联网搜索', '次', false];
  if (name === 'Task' || name === 'Agent') return ['派发', '个子任务', false];
  return ['调用工具', '次', false];
}

function summarizeProcess(items) {
  const groups = new Map();
  let failed = 0;
  let total = 0;
  for (const item of items) {
    for (const tool of item.querySelectorAll('.tool-progress')) {
      total++;
      if (tool.classList.contains('tool-error')) failed++;
      const [verb, unit, unique] = toolActionKey(tool.dataset.name);
      const key = verb + unit;
      const group = groups.get(key) || { verb, unit, unique, count: 0, seen: new Set() };
      group.count++;
      group.seen.add(tool.querySelector('.tool-target')?.textContent || tool.dataset.id || String(group.count));
      groups.set(key, group);
    }
  }
  const parts = [...groups.values()].map(g => `${g.verb} ${g.unique ? g.seen.size : g.count} ${g.unit}`);
  if (!total) parts.push(`过程说明 ${items.filter(hasReplyText).length} 段`);
  return { text: parts.join('，'), failed };
}

function insertProcessSummary(items, hide) {
  const first = items[0];
  first.dataset.groupKey ||= 'pg' + (++processGroupSeq);
  const key = first.dataset.groupKey;
  const expanded = expandedProcessGroups.has(key);
  const { text, failed } = summarizeProcess(items);
  const summary = document.createElement('div');
  summary.className = 'message claude process-summary' + (failed ? ' has-error' : '');
  summary.dataset.groupKey = key;
  summary.tabIndex = 0;
  summary.setAttribute('role', 'button');
  summary.setAttribute('aria-expanded', String(expanded));
  summary.title = expanded ? '收起过程' : '展开过程';
  const label = document.createElement('span');
  label.className = 'ps-text';
  label.textContent = text;
  const lastText = processSummaryText.get(key);
  if (lastText === undefined) summary.classList.add('wb-ps-new');
  else if (lastText !== text && isTurnBusy()) label.classList.add('wb-ps-bump');
  processSummaryText.set(key, text);
  if (failed) {
    label.append('，');
    const fail = document.createElement('span');
    fail.className = 'ps-fail';
    fail.textContent = `${failed} 个失败`;
    label.append(fail);
  }
  const chevron = document.createElement('span');
  chevron.className = 'ps-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  summary.append(label, chevron);
  first.before(summary);
  if (!expanded) for (const item of hide) item.classList.add('process-hidden');
  // 后面紧跟着看得见的回答才和它连成一块，否则摘要自成一块
  let next = (hide.at(-1) || first).nextElementSibling;
  if (expanded) next = summary.nextElementSibling;
  summary.classList.toggle('ps-alone', !next?.matches('.message.claude'));
}

function groupLiveSegment(segment) {
  let run = [];
  const flush = () => {
    if (run.length >= PROCESS_LIVE_MIN_TOOLS) {
      const last = run.at(-1);
      const running = [...last.querySelectorAll('.tool-progress')].some(t => !t.classList.contains('tool-complete') && !t.classList.contains('tool-error'));
      insertProcessSummary(run, running ? run.slice(0, -1) : run);
    }
    run = [];
  };
  for (const item of segment) {
    if (isToolOnlyMessage(item)) run.push(item);
    else flush();
  }
  flush();
}

function groupDoneSegment(segment) {
  segment = segment.filter(el => !el.classList.contains('steer'));
  if (!segment.length) return;
  const hasFinal = hasReplyText(segment.at(-1));
  const steps = hasFinal ? segment.slice(0, -1) : segment;
  if (steps.length >= PROCESS_DONE_MIN_STEPS) insertProcessSummary(steps, steps);
}

function rebuildProcessGroups({ all = false } = {}) {
  const children = [...dom.messages.children];
  let start = 0;
  if (!all) for (let i = children.length - 1; i >= 0; i--) if (children[i].classList.contains('user') && !children[i].classList.contains('steer')) { start = i; break; }
  const scope = children.slice(start);
  const segments = [];
  let current = null;
  for (const el of scope) {
    if (el.classList.contains('process-summary')) { el.remove(); continue; }
    if (el.classList.contains('message') && el.classList.contains('claude')) {
      el.classList.remove('process-hidden');
      if (!current) segments.push(current = []);
      current.push(el);
    } else if (el.classList.contains('steer')) {
      // 插话属于这一轮：留在段里，但它本身永远显示
      if (!current) segments.push(current = []);
      current.push(el);
    } else if (el.id !== 'thinking-indicator') {
      current = null;
    }
  }
  // current 还开着 = 这一段后面没有用户消息、错误这类内容，它才可能还在进行
  for (const segment of segments) {
    if (isTurnBusy() && segment === current) groupLiveSegment(segment);
    else groupDoneSegment(segment);
  }
}

function toggleProcessGroup(summary) {
  const key = summary.dataset.groupKey;
  const hiddenBefore = [...dom.messages.querySelectorAll('.process-hidden')];
  if (expandedProcessGroups.has(key)) expandedProcessGroups.delete(key);
  else expandedProcessGroups.add(key);
  rebuildProcessGroups({ all: true });
  if (expandedProcessGroups.has(key)) window.ccMotion?.reveal(hiddenBefore.filter(el => el.isConnected && !el.classList.contains('process-hidden')));
  dom.messages.querySelector(`.process-summary[data-group-key="${key}"]`)?.focus({ preventScroll: true });
}

function ensureToolProgress(id, name, parent = dom.messages, input = null) {
  let tool = findToolProgress(id);
  if (!tool) {
    tool = document.createElement('div');
    tool.className = 'tool-progress';
    if (id) tool.dataset.id = id;
    tool.dataset.name = name || '工具';
    tool.dataset.startedAt = String(Date.now());
    tool.innerHTML = `<div class="tool-spinner"></div><span class="tool-name">${escapeHtml(toolDisplayName(tool.dataset.name))}</span><span class="tool-target"></span><span class="tool-time"></span><div class="tool-detail" hidden></div>`;
    parent.appendChild(tool);
  }
  setToolInput(tool, input);
  return tool;
}

function finishToolProgress(tool, isError) {
  tool.classList.toggle('tool-error', isError);
  tool.classList.toggle('tool-complete', !isError);
  const time = tool.querySelector('.tool-time');
  const elapsed = Date.now() - Number(tool.dataset.startedAt || Date.now());
  if (time && elapsed >= 1000) time.textContent = `${Math.round(elapsed / 1000)} 秒`;
  const icon = tool.querySelector('.tool-spinner, .tool-check');
  const wasRunning = !!icon?.classList.contains('tool-spinner');
  if (icon) icon.outerHTML = `<span class="tool-check">${isError ? ICONS.warning : ICONS.check}</span>`;
  if (wasRunning && !historyRendering) window.ccMotion?.toolDone(tool);
}

function handleToolResult(data, parent = dom.messages) {
  if (isMainTimingEvent(data)) {
    const seen = thinkingTiming.turn.toolResults;
    // One user frame can contain several tool results, so UUID alone is not
    // sufficient. Unidentified results remain observable rather than guessed.
    const key = data.uuid && data.tool_use_id
      ? JSON.stringify([data.session_id || '', data.uuid, data.tool_use_id]) : null;
    if (!key || !seen.has(key)) setThinkingActivity('处理中', { boundary: true });
    if (key) {
      seen.add(key);
      if (seen.size > 200) seen.delete(seen.values().next().value);
    }
  }
  const tool = ensureToolProgress(data.tool_use_id, data.tool_name || '工具结果', parent);
  setToolResult(tool, toolResultText(data.content), data.is_error === true);
  finishToolProgress(tool, data.is_error === true);
  rebuildProcessGroups();
  scrollToBottom();
}

function handleToolProgress(data) {
  rememberChildTool(data, data.tool_use_id);
  const tool = ensureToolProgress(data.tool_use_id, data.tool_name);
  // A delayed progress event cannot reopen an already completed/failed tool.
  if (tool.classList.contains('tool-complete') || tool.classList.contains('tool-error')) return;
  if (isMainTimingEvent(data)) setThinkingActivity('执行工具', { boundary: true });
  const time = tool.querySelector('.tool-time');
  if (time && Number.isFinite(data.elapsed_time_seconds)) time.textContent = `${Math.round(data.elapsed_time_seconds)} 秒`;
  scrollToBottom();
}

// ── Token usage ─────────────────────────────────────────────────────────

function formatTokens(n) {
  n = n || 0;
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(n);
}

function formatDurationMs(ms) {
  if (ms == null) return '';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return (ms / 1000).toFixed(1) + 's';
}

function updateTopbarUsage() {
  if (!dom.topbarUsage) return;
  const u = state.sessionUsage;
  if (u.input <= 0 && u.output <= 0) {
    dom.topbarUsage.textContent = '';
    dom.topbarUsage.classList.remove('visible', 'open');
    if (dom.topbarCost) { dom.topbarCost.hidden = true; dom.topbarCost.textContent = ''; dom.topbarCost.setAttribute('aria-expanded', 'false'); }
    return;
  }
  let text = `输入 ${formatTokens(u.input)} · 输出 ${formatTokens(u.output)}`;
  if (u.cacheRead > 0) text += ` · 缓存读 ${formatTokens(u.cacheRead)}`;
  if (u.cost > 0) text += ` · $${u.cost.toFixed(2)}`;
  dom.topbarUsage.textContent = text;
  dom.topbarUsage.classList.add('visible');
  if (dom.topbarCost) {
    dom.topbarCost.hidden = false;
    dom.topbarCost.textContent = u.cost > 0 ? `$${u.cost.toFixed(2)}` : formatTokens(u.input + u.output);
    window.ccMotion?.rollText(dom.topbarCost);
  }
}

function resetSessionUsage() {
  state.sessionUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  updateTopbarUsage();
}

function recordUsage(data) {
  const usage = data.usage;
  if (!usage && !data.modelUsage) return;

  const u = state.sessionUsage;
  if (usage) {
    u.input += usage.input_tokens || 0;
    u.output += usage.output_tokens || 0;
    u.cacheRead += usage.cache_read_input_tokens || 0;
    u.cacheWrite += usage.cache_creation_input_tokens || 0;
  }
  let cost = typeof data.total_cost_usd === 'number' ? data.total_cost_usd : 0;
  if (cost <= 0 && data.modelUsage) {
    cost = Object.values(data.modelUsage).reduce((sum, m) => sum + (m?.costUSD || 0), 0);
  }
  if (cost > 0) u.cost += cost;
  updateTopbarUsage();

  const parts = [];
  if (usage?.input_tokens) parts.push(`输入 ${formatTokens(usage.input_tokens)}`);
  if (usage?.output_tokens) parts.push(`输出 ${formatTokens(usage.output_tokens)}`);
  if (usage?.cache_read_input_tokens) parts.push(`缓存读 ${formatTokens(usage.cache_read_input_tokens)}`);
  if (usage?.cache_creation_input_tokens) parts.push(`缓存写 ${formatTokens(usage.cache_creation_input_tokens)}`);
  if (typeof data.total_cost_usd === 'number' && data.total_cost_usd > 0) parts.push(`$${data.total_cost_usd.toFixed(4)}`);
  if (data.duration_ms) parts.push(formatDurationMs(data.duration_ms));
  if (!parts.length) return;

  const el = document.createElement('div');
  el.className = 'usage-meta';
  el.textContent = parts.join(' · ');
  dom.messages.appendChild(el);
  scrollToBottom();
}

const displayedResultErrors = new Set();

function appendCorrelatedError(data, text) {
  // Only an event UUID identifies a duplicate. A session/subtype/index alone
  // can describe many independent failures and must never suppress them.
  const key = typeof data.uuid === 'string' && data.uuid
    ? JSON.stringify([data.session_id || '', data.uuid]) : '';
  if (key && displayedResultErrors.has(key)) return;
  appendErrorMessage(text);
  if (key) displayedResultErrors.add(key);
  while (displayedResultErrors.size > 200) {
    displayedResultErrors.delete(displayedResultErrors.values().next().value);
  }
}

function resultErrorText(data) {
  const parts = [];
  if (Array.isArray(data.errors)) parts.push(...data.errors.filter(Boolean).map(String));
  if (data.result) parts.push(String(data.result));
  if (data.terminal_reason) parts.push(String(data.terminal_reason));
  if (data.stop_reason) parts.push(String(data.stop_reason));
  return [...new Set(parts.map(part => part.trim()).filter(Boolean))].join('\n') || '执行出错';
}

function finishPendingTools(isError) {
  dom.messages.querySelectorAll('.tool-progress:not(.tool-complete):not(.tool-error)').forEach(tool => {
    finishToolProgress(tool, isError);
  });
}

function handleResult(data) {
  setThinkingActivity('处理中', { boundary: true });
  const isError = data.is_error === true || data.subtype === 'error' || String(data.subtype || '').startsWith('error_');
  finishPendingTools(isError);

  if (isError) {
    if (thinkingTiming.turn) thinkingTiming.turn.failed = true;
    state.turnFailed = true;
    appendCorrelatedError(data, resultErrorText(data));
    // An error result is not idle, but queued messages must not auto-run
    // when the query eventually closes after this failure.
    pauseQueueIfAny();
  }

  recordUsage(data);

  setTimeout(refreshSessions, 500);
}

function resetTaskState() {
  state.tasks = Object.create(null);
  state.backgroundTasks = null;
  renderTaskStatus();
}

function handleTaskEvent(data) {
  if (!data || !data.subtype || !isTurnBusy()) return;
  if (data.session_id && state.sessionId && data.session_id !== state.sessionId) return;
  if (data.subtype === 'background_tasks_changed') {
    const liveTasks = Array.isArray(data.tasks)
      ? data.tasks
      : (Array.isArray(data.background_tasks) ? data.background_tasks : []);
    state.backgroundTasks = new Map(liveTasks
      .filter(task => task && task.task_id && !task.ambient)
      .map(task => [task.task_id, task]));
    state.tasks = Object.create(null);
  } else if (state.backgroundTasks === null && data.task_id) {
    // Older SDKs have only edge events. Once a snapshot arrives it alone is
    // authoritative: late start/finish events must not resurrect or hide tasks.
    const tasks = state.tasks;
    if (data.skip_transcript || data.subtype === 'task_notification') {
      delete tasks[data.task_id];
    } else if (data.subtype === 'task_started' || data.subtype === 'task_progress') {
      tasks[data.task_id] = { description: data.description || '后台任务', status: 'running' };
    } else if (data.subtype === 'task_updated') {
      const task = { ...tasks[data.task_id], ...data.patch };
      if (task.status === 'running' || task.status === 'pending') tasks[data.task_id] = task;
      else delete tasks[data.task_id];
    }
  }
  renderTaskStatus();
}

function renderTaskStatus() {
  if (!dom.taskStatus) return;
  const active = state.backgroundTasks === null
    ? Object.values(state.tasks).filter(t => t.status === 'running' || t.status === 'pending')
    : [...state.backgroundTasks.values()];
  if (active.length === 0) {
    dom.taskStatus.style.display = 'none';
    dom.taskStatus.innerHTML = '';
    return;
  }
  dom.taskStatus.innerHTML = '<div class="task-status-head">后台任务 / 子代理</div>' + active.map(task =>
    `<div class="task-status-item"><span class="task-dot running"></span><span>${escapeHtml(task.description || '后台任务')}</span></div>`
  ).join('');
  dom.taskStatus.style.display = 'block';
}

function stripCommandXml(text) {
  // SDK stores slash commands as <command-name>/x</command-name><command-message>x</command-message><command-args>...</command-args>
  const match = text.match(/^<command-name>([^<]+)<\/command-name>/);
  if (match) return match[1];
  return text;
}

/** 插话在记录里就是普通用户消息；它紧跟在工具结果（或另一句插话）后面，正常提问前面总有回答。 */
function isHistorySteer(messages, i, prevSteer) {
  const prev = messages[i - 1];
  if (!prev || prev.type !== 'user') return false;
  const c = prev.message?.content;
  if (Array.isArray(c) && c.some(b => b?.type === 'tool_result')) return true;
  return prevSteer;
}

/** 正在回放历史：回放出来的工具、消息不播「刚完成」之类的动效。 */
let historyRendering = false;

function renderHistory(messages) {
  resetThinkingTiming();
  if (!messages || messages.length === 0) return;

  let prevSteer = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.type !== 'user') prevSteer = false;
    if (msg.type === 'user') {
      const content = msg.message?.content;
      let text = '';
      let images = [];
      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type !== 'tool_result') continue;
          const tool = findToolProgress(block.tool_use_id);
          if (!tool) continue;
          setToolResult(tool, toolResultText(block.content), block.is_error === true);
          finishToolProgress(tool, block.is_error === true);
        }
        text = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        images = content
          .filter(c => c.type === 'image' && c.source?.type === 'base64')
          .map(c => ({ media_type: c.source.media_type || 'image/png', data: c.source.data }));
      }
      if (text || images.length) {
        text = stripCommandXml(text);
        if (text.includes('[Request interrupted by user')) {
          appendSystemMsg('请求已被用户中断');
          prevSteer = false;
        } else if (isHistorySteer(messages, i, prevSteer)) {
          markSteerBubble(appendMessage('user', text, { images }), msg.uuid || '');
          prevSteer = true;
        } else {
          appendMessage('user', text, { images });
          prevSteer = false;
        }
      }
    } else if (msg.type === 'assistant') {
      const content = normalizeAssistantContent(msg.message?.content);
      let text = '';
      const flushText = () => {
        if (text.trim() && text.trim() !== 'No response requested.') appendMessage('claude', text);
        text = '';
      };
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text + '\n';
        else if (block?.type === 'tool_use') {
          flushText();
          const row = appendMessage('claude', null);
          ensureToolProgress(block.id, block.name, row, block.input);
        }
      }
      flushText();
    }
  }

  rebuildProcessGroups({ all: true });
  scrollToBottom();
}

// ── Thinking / turn observations (page-local, not model compute time) ─────

const THINKING_TIME_HELP = '思考的大致用时，会受网络影响。';
const TURN_TIME_HELP = '从后端接受输入到本轮结束，包含网络、思考、回答、工具及人工确认等待。';

function formatElapsedTime(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = value => String(value).padStart(2, '0');
  return seconds >= 3600
    ? `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
    : `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
}

function setTimingText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function rememberChildTool(data, id) {
  if (!data.parent_tool_use_id || !id || !thinkingTiming.turn) return;
  if (data.session_id && state.sessionId && data.session_id !== state.sessionId) return;
  // tool_result DTOs lack parent_tool_use_id; remember observed child ownership.
  thinkingTiming.turn.childTools.add(id);
}

function isMainTimingEvent(data) {
  return !data.parent_tool_use_id && thinkingTiming.turn
    && !thinkingTiming.turn.childTools.has(data.tool_use_id || data.toolUseID)
    && (!data.session_id || !state.sessionId || data.session_id === state.sessionId);
}

function beginThinkingTurn(clientId) {
  resetThinkingTiming();
  const generation = thinkingTiming.generation;
  thinkingTiming.turn = {
    clientId, startedAt: performance.now(), activity: '等待响应', stopping: false,
    failed: false, segment: null, message: null, finalIds: new Set(), childTools: new Set(), toolResults: new Set(),
  };
  showThinking();
  thinkingTiming.ticker = setInterval(() => {
    // A queued callback from the previous query cannot touch the new one.
    if (generation !== thinkingTiming.generation || !thinkingTiming.turn) return;
    updateThinkingNumbers(performance.now());
  }, 1000);
}

function resetThinkingTiming() {
  closeThinkingSegment(false);
  if (thinkingTiming.ticker !== null) clearInterval(thinkingTiming.ticker);
  thinkingTiming.ticker = null;
  thinkingTiming.turn = null;
  thinkingTiming.generation++;
  hideThinking();
}

function finishThinkingTurn(reason = 'complete') {
  const turn = thinkingTiming.turn;
  if (!turn) return;
  const now = performance.now();
  closeThinkingSegment(false, now);
  // On abnormal/replacement termination preserve any answer already visible in
  // the streaming placeholder. A final assistant frame may never arrive.
  cleanupStreamingElements(undefined, { preserveText: reason !== 'complete' });
  const labels = {
    complete: '本轮用时', cancelled: '已中断 · 本轮用时',
    error: '执行出错 · 本轮用时', disconnected: '连接中断 · 用时',
    replaced: '已被新消息替换 · 用时', incomplete: '已结束 · 用时',
  };
  const summary = document.createElement('div');
  summary.className = 'turn-timing-summary';
  summary.dataset.reason = reason;
  summary.dataset.complete = String(reason === 'complete');
  summary.dataset.durationMs = String(Math.max(0, Math.round(now - turn.startedAt)));
  summary.title = TURN_TIME_HELP + (reason === 'complete' ? '' : ' 本轮没有正常结束，时间可能不准确。');
  const label = document.createElement('span');
  label.textContent = `${labels[reason] || labels.incomplete} `;
  const time = document.createElement('time');
  time.textContent = formatElapsedTime(now - turn.startedAt);
  time.dateTime = `PT${Math.max(0, (now - turn.startedAt) / 1000).toFixed(3)}S`;
  summary.append(label, time);
  if (reason !== 'complete') summary.append(' · 未完成');
  dom.messages.appendChild(summary);
  resetThinkingTiming();
}

function newThinkingMessage(id) {
  return {
    key: id || `observed-${++thinkingTiming.messageSequence}`,
    blocks: new Map(),
    ended: false,
    finalized: false,
  };
}

function createThinkingRecord(messageKey, index, text = '', startedAt = null, hasStart = false) {
  const node = document.createElement('div');
  node.className = 'thinking-record';
  node.dataset.messageKey = messageKey;
  node.dataset.blockIndex = String(index);
  node.title = THINKING_TIME_HELP;
  const head = document.createElement('div');
  head.className = 'thinking-record-head';
  const title = document.createElement('span');
  title.className = 'thinking-record-title';
  const time = document.createElement('time');
  time.className = 'thinking-record-time';
  time.hidden = startedAt === null;
  head.append(title, time);
  node.appendChild(head);
  const record = {
    node, head, title, time, body: null, text: '', startedAt, lastObservedAt: startedAt,
    hasStart, running: startedAt !== null, duration: null, renderQueued: false,
  };
  node.dataset.running = String(record.running);
  if (!record.running) node.dataset.complete = 'false';
  title.textContent = record.running ? '思考中' : '思考过程';
  if (record.running) time.textContent = '00:00';
  setThinkingRecordText(record, text);
  return record;
}

function setThinkingRecordText(record, text) {
  if (typeof text !== 'string' || text === record.text) return;
  record.text = text;
  if (text && !record.body) {
    // Empty/redacted blocks get metadata only, never an empty disclosure widget.
    const details = document.createElement('details');
    details.className = record.node.className;
    Object.assign(details.dataset, record.node.dataset);
    details.title = THINKING_TIME_HELP;
    const summary = document.createElement('summary');
    summary.className = 'thinking-record-head';
    summary.append(...record.head.childNodes);
    const body = document.createElement('div');
    body.className = 'thinking-text';
    details.append(summary, body);
    record.node.replaceWith(details);
    record.node = details;
    record.head = summary;
    record.body = body;
  }
  // Never parse thinking as HTML. Updates do not replace the details/summary,
  // preserving focus and the user's open/closed choice throughout streaming.
  if (record.body && !record.renderQueued) {
    record.renderQueued = true;
    requestAnimationFrame(() => {
      record.renderQueued = false;
      if (record.body.isConnected) record.body.textContent = record.text;
    });
  }
}

function closeThinkingSegment(explicitStop = false, now = performance.now()) {
  const turn = thinkingTiming.turn;
  const record = turn?.segment;
  if (!record) return;
  // Missing stop: do not charge subsequent tool or human-wait time to thinking.
  const end = explicitStop ? now : record.lastObservedAt;
  record.duration = Math.max(0, end - record.startedAt);
  record.running = false;
  const complete = explicitStop && record.hasStart;
  record.node.dataset.running = 'false';
  record.node.dataset.complete = String(complete);
  record.node.dataset.durationMs = String(Math.round(record.duration));
  // 没收到结束信号只影响计时精度，不代表思考出了问题，标题不再写「未完成」
  record.title.textContent = '思考';
  record.node.dataset.short = String(record.duration < 1000);
  if (!complete) record.node.title = '没收到这段思考的结束信号，用时按最后一次看到它计算。' + THINKING_TIME_HELP;
  record.time.textContent = formatElapsedTime(record.duration);
  record.time.dateTime = `PT${(record.duration / 1000).toFixed(3)}S`;
  record.time.title = `${formatDurationMs(record.duration)}；${THINKING_TIME_HELP}`;
  turn.segment = null;
}

function markThinkingStopping() {
  if (!thinkingTiming.turn) return;
  thinkingTiming.turn.stopping = true;
  setThinkingActivity('正在停止', { boundary: true });
}

function setThinkingActivity(activity, { boundary = false } = {}) {
  const turn = thinkingTiming.turn;
  if (!turn) return;
  if (boundary) closeThinkingSegment(false);
  turn.activity = activity;
  refreshThinkingStatus();
}

function observeThinkingStream(data, streamEl) {
  if (!isMainTimingEvent(data)) return;
  const turn = thinkingTiming.turn;
  const event = data.event;
  const now = performance.now();
  const index = event.index ?? 0;
  if (event.type === 'message_start') {
    const id = event.message?.id;
    const current = turn.message;
    const sameIdentifiedMessage = !!id && current?.key === id;
    const duplicateUnidentifiedStart = !id && current && !current.ended && !current.finalized;
    if (!sameIdentifiedMessage && !duplicateUnidentifiedStart) {
      closeThinkingSegment(false, now);
      turn.message = newThinkingMessage(id);
      turn.activity = '处理中';
    }
  } else if (event.type === 'content_block_start' || event.type === 'content_block_delta') {
    const isStart = event.type === 'content_block_start';
    const kind = isStart ? event.content_block?.type : event.delta?.type;
    if (kind === 'thinking' || kind === 'thinking_delta' || kind === 'redacted_thinking') {
      let message = turn.message;
      const existing = message?.blocks.get(index);
      // A finalized message has ended. If the next message has no
      // message_start, begin a new fallback message instead of reusing the
      // previous block map. Late deltas for an existing block still append
      // safely below without reopening its timer.
      if (!message || message.finalized || (message.ended && !existing)) {
        closeThinkingSegment(false, now);
        message = newThinkingMessage();
        turn.message = message;
      }
      let record = message.blocks.get(index);
      if (!record) {
        closeThinkingSegment(false, now);
        record = createThinkingRecord(message.key, index, '', now, isStart);
        message.blocks.set(index, record);
        turn.segment = record;
        streamEl.appendChild(record.node);
      }
      const text = isStart ? (event.content_block?.thinking || '') : (event.delta?.thinking || '');
      if (text) {
        // A duplicate start must not repeat its seed, while a delta that
        // arrives after conservative closure is still useful content.
        if (!isStart || !record.text) setThinkingRecordText(record, isStart ? text : record.text + text);
      }
      // Duplicate starts/stops cannot reset or reopen a completed block.
      if (record.running) {
        record.lastObservedAt = now;
        turn.segment = record;
        turn.activity = '思考中';
      }
    } else if (kind === 'signature_delta') {
      if (turn.segment && turn.message?.blocks.get(index) === turn.segment) turn.segment.lastObservedAt = now;
    } else if (kind === 'text' || kind === 'text_delta' || kind === 'tool_use' || kind === 'input_json_delta') {
      closeThinkingSegment(false, now);
      turn.activity = kind === 'text' || kind === 'text_delta' ? '生成回答' : '准备工具';
    }
  } else if (event.type === 'content_block_stop') {
    if (turn.segment && turn.message?.blocks.get(index) === turn.segment) closeThinkingSegment(true, now);
    turn.activity = '处理中';
  } else if (event.type === 'message_stop') {
    closeThinkingSegment(false, now);
    if (turn.message) turn.message.ended = true;
    turn.activity = '处理中';
  } else if (event.type === 'message_delta') {
    closeThinkingSegment(false, now);
    turn.activity = '处理中';
  }
  refreshThinkingStatus(now);
}

// “处理中”指示器留在最后：新消息插到它后面的话，气泡会被拆开，指示器也不在视线末尾
new MutationObserver(() => {
  const indicator = document.getElementById('thinking-indicator');
  if (indicator && indicator.parentElement === dom.messages && dom.messages.lastElementChild !== indicator) dom.messages.appendChild(indicator);
  updateStartScreen();
}).observe(dom.messages, { childList: true });

function showThinking() {
  // A status frame alone does not prove the server accepted a new input.
  if (!thinkingTiming.turn) return;
  let el = document.getElementById('thinking-indicator');
  if (!el) {
    el = document.createElement('div');
    el.className = 'thinking';
    el.id = 'thinking-indicator';
    // Keep dots in child positions 2/3/4 for the existing theme animation.
    el.innerHTML = '<span class="thinking-label"></span><span class="dot" aria-hidden="true"></span><span class="dot" aria-hidden="true"></span><span class="dot" aria-hidden="true"></span><span class="thinking-time" hidden></span><span class="turn-time"></span><span class="thinking-note" hidden></span><span class="thinking-announcement" role="status" aria-live="polite" aria-atomic="true"></span>';
    el.querySelector('.thinking-time').title = THINKING_TIME_HELP;
    el.querySelector('.turn-time').title = TURN_TIME_HELP;
    dom.messages.appendChild(el);
  }
  refreshThinkingStatus();
}

function refreshThinkingStatus(now = performance.now()) {
  const turn = thinkingTiming.turn;
  const el = document.getElementById('thinking-indicator');
  if (!turn || !el) return;
  const label = turn.stopping ? '正在停止' : turn.segment ? '思考中' : turn.activity;
  const note = activePrompt
    ? (activePrompt.kind === 'question' ? '等待你回答' : '等待你确认')
      + (promptQueue.length ? ` · 另有 ${promptQueue.length} 个请求` : '')
    : submittedPrompts.size ? '已提交，等待处理' : '';
  setTimingText(el.querySelector('.thinking-label'), label);
  const noteNode = el.querySelector('.thinking-note');
  noteNode.hidden = !note;
  setTimingText(noteNode, note);
  // Only phase changes are announced, never the every-second number updates.
  setTimingText(el.querySelector('.thinking-announcement'), [label, note].filter(Boolean).join('，'));
  updateThinkingNumbers(now);
}

function updateThinkingNumbers(now) {
  const turn = thinkingTiming.turn;
  const el = document.getElementById('thinking-indicator');
  if (!turn || !el) return;
  setTimingText(el.querySelector('.turn-time'), `本轮 ${formatElapsedTime(now - turn.startedAt)}`);
  const current = el.querySelector('.thinking-time');
  current.hidden = !turn.segment;
  if (turn.segment) {
    const text = formatElapsedTime(now - turn.segment.startedAt);
    setTimingText(current, text);
    setTimingText(turn.segment.time, text);
  }
}

function hideThinking() {
  document.getElementById('thinking-indicator')?.remove();
}

// View disposal does not leave a timer holding detached DOM or turn records.
window.addEventListener('pagehide', () => resetThinkingTiming());

// ── Permission ───────────────────────────────────────────────────────────

let permState = { selectedIdx: 0, data: null };

// AskUserQuestion 问题卡片状态（与通用权限弹窗共用同一容器）
let askState = { active: false, data: null, answers: {}, free: {} };
const promptQueue = [];
// Submitted-but-not-yet-acknowledged cards still need a timeout rejection notice.
const submittedPrompts = new Map();
let activePrompt = null;

function promptKey(kind, data) {
  return JSON.stringify([kind, data.requestId || null, data.toolUseID]);
}

function promptMatches(prompt, kind, data) {
  return prompt.kind === kind && prompt.data.toolUseID === data.toolUseID
    && (data.requestId ? prompt.data.requestId === data.requestId : !prompt.data.requestId);
}

function updatePromptQueueHint() {
  let hint = document.getElementById('perm-queue-hint');
  if (!hint) {
    hint = document.createElement('div');
    hint.id = 'perm-queue-hint';
    hint.className = 'perm-reason';
    hint.setAttribute('aria-live', 'polite');
    dom.permissionDialog.querySelector('.perm-header').after(hint);
  }
  hint.textContent = promptQueue.length ? `另有 ${promptQueue.length} 个请求等待确认，将依次展示` : '';
}

function enqueuePrompt(kind, data) {
  if (!data.toolUseID) return;
  const key = promptKey(kind, data);
  if (activePrompt?.key === key || promptQueue.some(p => p.key === key) || submittedPrompts.has(key)) return;
  promptQueue.push({ kind, data, key });
  // A prompt emitted for a known child tool is concurrent with the main
  // thinking stream. It updates the annotation, but must not freeze the main
  // segment; unknown ownership remains conservative and closes the segment.
  const knownChild = !!data.parent_tool_use_id
    || thinkingTiming.turn?.childTools.has(data.toolUseID);
  setThinkingActivity('处理中', { boundary: !knownChild });
  showNextPrompt();
}

function showNextPrompt() {
  if (!activePrompt) {
    activePrompt = promptQueue.shift() || null;
    if (activePrompt) {
      const { kind, data } = activePrompt;
      if (kind === 'question') showQuestionRequest(data);
      else showPermissionRequest(data);
      // A render acknowledgement, not approval or proof the user read it.
      send({ type: 'prompt_shown', kind, toolUseID: data.toolUseID, ...(data.requestId ? { requestId: data.requestId } : {}) });
    }
  }
  updatePromptQueueHint();
  refreshThinkingStatus();
}

function submitPromptResponse(payload) {
  if (!activePrompt || activePrompt.data.toolUseID !== payload.toolUseID) return;
  const prompt = activePrompt;
  if (!send({ ...payload, ...(prompt.data.requestId ? { requestId: prompt.data.requestId } : {}) })) return;
  if (prompt.data.requestId) {
    submittedPrompts.set(prompt.key, prompt);
    if (submittedPrompts.size > 200) submittedPrompts.delete(submittedPrompts.keys().next().value);
  }
  activePrompt = null;
  hidePermissionDialog();
  showNextPrompt();
}

function closePrompt(kind, data) {
  const current = activePrompt && promptMatches(activePrompt, kind, data);
  const queued = promptQueue.findIndex(p => promptMatches(p, kind, data));
  const submitted = [...submittedPrompts.values()].find(p => promptMatches(p, kind, data));
  if (!current && queued < 0 && !submitted) return; // Unknown/old close cannot affect this card.
  if (queued >= 0) promptQueue.splice(queued, 1);
  if (submitted) submittedPrompts.delete(submitted.key);
  if (current) { activePrompt = null; hidePermissionDialog(); }
  if (data.type.endsWith('_timeout')) {
    appendSystemMsg((kind === 'question' ? '问题请求超时，已跳过回答' : '权限请求超时，已自动拒绝')
      + (data.shown === false ? '（未收到前端展示回执）' : ''));
  }
  showNextPrompt();
}

function clearPromptQueue() {
  activePrompt = null;
  promptQueue.length = 0;
  submittedPrompts.clear();
  hidePermissionDialog();
  const hint = document.getElementById('perm-queue-hint');
  if (hint) hint.textContent = '';
  refreshThinkingStatus();
}

function showPermissionRequest(data) {
  let riskClass = 'perm-risk-low';
  let icon = ICONS.info;
  const toolName = data.toolName || '';

  // Make sure a lingering question card state can't leak into this popup.
  askState.active = false;
  // Invalidate old button references; a second click must not answer the next card.
  for (const option of dom.permOptions.querySelectorAll('.perm-option')) option.replaceWith(option.cloneNode(true));
  dom.permToolLabel = document.getElementById('perm-tool-label');
  dom.permOptions.style.display = '';

  if (toolName === 'Bash') { riskClass = 'perm-risk-high'; icon = ICONS.warning; }
  else if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') { riskClass = 'perm-risk-medium'; icon = ICONS.edit; }
  else if (toolName === 'Read') { riskClass = 'perm-risk-low'; icon = ICONS.book; }

  dom.permIcon.innerHTML = icon;
  dom.permTitle.textContent = data.displayName || data.title || `确认执行 ${toolName}`;
  dom.permissionDialog.querySelector('.perm-card').className = `perm-card ${riskClass}`;

  let body = '<div class="perm-detail">';
  if (data.description) {
    body += `<p class="perm-desc">${formatContent(preprocessPermText(data.description))}</p>`;
  }
  // Show command for tools that have one (Bash, etc.)
  const cmd = data.input?.command;
  if (cmd) {
    body += `<div class="perm-command">${escapeHtml(cmd)}</div>`;
  }
  if (data.input?.file_path || data.blockedPath) {
    body += `<p class="perm-path"><span class="perm-path-icon">${ICONS.file}</span>${escapeHtml(data.input?.file_path || data.blockedPath)}</p>`;
  }
  if (data.decisionReason) {
    body += `<p class="perm-reason">${escapeHtml(translatePermText(data.decisionReason))}</p>`;
  }
  body += '</div>';
  dom.permBody.innerHTML = body;

  // Set the tool label for "don't ask again"
  dom.permToolLabel.textContent = toolName;

  const persistOption = dom.permOptions.querySelector('[data-action="persist"]');
  persistOption.hidden = data.suppressAlwaysAllowRule === true;
  persistOption.style.display = persistOption.hidden ? 'none' : '';
  // Safety prompts default to decline and never offer a one-key approve.
  permState = { selectedIdx: data.defaultToNo ? 2 : 0, data };
  updatePermSelection();

  dom.permissionDialog.style.display = 'block';
  dom.permissionDialog.tabIndex = -1;
  dom.permissionDialog.focus();
}

function translatePermText(text) {
  if (!text) return text;
  const translations = [
    [/This command requires approval/gi, '此命令需要授权'],
    [/This tool requires approval/gi, '此工具需要授权'],
    [/This file operation requires approval/gi, '此文件操作需要授权'],
    [/Requires approval/gi, '需要授权'],
  ];
  for (const [regex, replacement] of translations) {
    text = text.replace(regex, replacement);
  }
  return text;
}

function preprocessPermText(text) {
  if (!text) return text;
  // Translate English phrases
  text = translatePermText(text);
  // Detect command-like lines and wrap in backticks for code rendering
  text = text.replace(/^(.+)$/gm, (match) => {
    const trimmed = match.trim();
    if (!trimmed) return match;
    // Skip if already wrapped in backticks
    if (trimmed.startsWith('`')) return match;
    // Skip lines starting with CJK characters (not commands)
    if (/^[一-鿿　-〿＀-￯]/.test(trimmed)) return match;
    // Command detection heuristics
    const firstWord = trimmed.split(/\s/)[0];
    // First word contains _ - . / (system_profiler, git-log, ./script.sh)
    if (/[_.\-\/]/.test(firstWord) && /^[a-zA-Z]/.test(firstWord)) return '`' + match + '`';
    // Common CLI commands (conda, pip, npm, python, node, git, etc.)
    if (/^(conda|pip|pip3|npm|npx|yarn|pnpm|bun|deno|python|python3|node|ruby|java|go|cargo|make|cmake|gcc|g\+\+|docker|kubectl|git|brew|apt|yum|dnf|sudo|su|ssh|scp|curl|wget|tar|unzip|chmod|chown|cp|mv|rm|mkdir|cat|echo|touch|ls|find|grep|sed|awk|head|tail|sort|wc|diff|patch)(\s|$)/.test(trimmed)) return '`' + match + '`';
    // Contains command chaining operators (&& || | ;)
    if (/&&|\|\||[|;]/.test(trimmed)) return '`' + match + '`';
    // Contains shell flags (-x or --xxx) preceded by space
    if (/\s-{1,2}[a-zA-Z]/.test(trimmed)) return '`' + match + '`';
    // Starts with a word and contains a path pattern (/xxx/)
    if (/^[a-zA-Z]\w*\s.*\/[\w]/.test(trimmed)) return '`' + match + '`';
    return match;
  });
  return text;
}

function updatePermSelection() {
  const options = dom.permOptions.querySelectorAll('.perm-option');
  options.forEach((opt, i) => {
    opt.classList.toggle('selected', i === permState.selectedIdx);
    opt.querySelector('.perm-option-marker').textContent = i === permState.selectedIdx ? '❯' : ' ';
  });
}

function confirmPermOption(action, toolUseID, toolName) {
  if (!permState.data || askState.active) return;
  switch (action) {
    case 'allow':
      submitPromptResponse({ type: 'permission_response', toolUseID, granted: true });
      break;
    case 'persist':
      if (permState.data.suppressAlwaysAllowRule) return;
      submitPromptResponse({ type: 'permission_response', toolUseID, granted: true, persistent: true, toolName });
      break;
    case 'deny':
      submitPromptResponse({ type: 'permission_response', toolUseID, granted: false });
      break;
  }
}

function hidePermissionDialog() {
  dom.permissionDialog.style.display = 'none';
  permState.data = null;
  // A question card may have swapped out the standard buttons; restore them.
  askState = { active: false, data: null, answers: {}, free: {} };
  dom.permOptions.style.display = '';
}

// ── AskUserQuestion 问题卡片 ─────────────────────────────────────────────
// 后端把 AskUserQuestion 的 canUseTool 请求转成 question_request 消息；这里渲染
// 选项卡片（label + description），提交后回传 {toolUseID, answers}。

function askEl(tag, cls) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  return n;
}

function ensureAskStyles() {
  if (document.getElementById('ask-q-styles')) return;
  const style = document.createElement('style');
  style.id = 'ask-q-styles';
  style.textContent = `
.ask-questions { display: flex; flex-direction: column; gap: 10px; max-height: 52vh; overflow-y: auto; }
.ask-question { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; background: transparent; }
.ask-head { display: flex; align-items: center; gap: 6px; margin-bottom: 2px; }
.ask-chip { font-size: var(--fs-12); font-weight: 600; color: var(--primary); background: var(--primary-soft, rgba(127,127,255,.14)); border: 1px solid transparent; border-radius: var(--r-full); padding: 1px 8px; }
.ask-multi { font-size: var(--fs-12); color: var(--text-secondary); border: 1px solid var(--border); border-radius: var(--r-full); padding: 1px 8px; }
.ask-text { margin: 4px 0 8px; font-size: var(--fs-13); color: var(--text); }
.ask-options { display: flex; flex-direction: column; gap: 4px; }
.ask-option { display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; border-radius: var(--r-s); cursor: pointer; border: 1px solid transparent; border-left: 3px solid transparent; transition: background .12s ease, border-color .12s ease, transform .12s ease; }
.ask-option:hover { background: var(--primary-soft, rgba(127,127,255,.14)); border-left-color: var(--primary); transform: translateX(2px); }
.ask-option.selected { background: var(--primary-soft, rgba(127,127,255,.14)); border-left-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft, rgba(127,127,255,.1)); }
.ask-option:hover .ask-desc, .ask-option.selected .ask-desc { color: var(--text); opacity: .78; }
.ask-marker { width: 14px; flex: none; color: var(--primary); font-size: var(--fs-12); line-height: 1.6; text-align: center; }
.ask-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.ask-label { font-weight: 600; font-size: var(--fs-13); color: var(--text); }
.ask-desc { color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.45; }
.ask-preview { display: none; margin-top: 4px; padding: 6px 8px; font-family: var(--mono); font-size: var(--fs-12); white-space: pre-wrap; background: var(--surface-2, rgba(127,127,127,.08)); color: var(--text-secondary); border-radius: var(--r-s); max-height: 180px; overflow-y: auto; }
.ask-option.selected .ask-preview { display: block; }
.ask-other { margin-top: 6px; }
.ask-other-input { width: 100%; box-sizing: border-box; padding: 5px 8px; font-size: var(--fs-12); border: 1px solid var(--border); border-radius: var(--r-s); background: transparent; color: var(--text); outline: none; }
.ask-other-input:focus { border-color: var(--primary); }
.ask-other-input.used { border-color: var(--primary); }
.ask-actions { display: flex; align-items: center; gap: 8px; padding-top: 2px; }
.ask-btn { padding: 5px 14px; border-radius: var(--r-s); border: 1px solid var(--border); background: transparent; color: var(--text); font-size: var(--fs-13); cursor: pointer; transition: background .12s ease; }
.ask-btn:hover { background: var(--primary-soft, rgba(127,127,255,.14)); }
.ask-submit { background: var(--primary); border-color: var(--primary); color: #fff; font-weight: 600; }
.ask-submit:hover { background: var(--primary-hover, var(--primary)); }
.ask-hint { font-size: var(--fs-12); color: var(--text-muted); }
.ask-hint.warn { color: var(--danger); }
`;
  document.head.appendChild(style);
}

function showQuestionRequest(data) {
  ensureAskStyles();
  const questions = (data.questions || []).slice(0, 4);
  askState = { active: true, data, answers: {}, free: {} };

  dom.permIcon.innerHTML = ICONS.info;
  dom.permTitle.textContent = questions.length > 1 ? `Claude 有问题要确认（${questions.length}）` : 'Claude 有问题要确认';
  dom.permissionDialog.querySelector('.perm-card').className = 'perm-card perm-risk-low';
  dom.permOptions.style.display = 'none';

  const wrap = askEl('div', 'ask-questions');

  questions.forEach((q, qi) => {
    const card = askEl('div', 'ask-question');

    const head = askEl('div', 'ask-head');
    const chip = askEl('span', 'ask-chip');
    chip.textContent = q.header || `问题 ${qi + 1}`;
    head.appendChild(chip);
    if (q.multiSelect) {
      const multi = askEl('span', 'ask-multi');
      multi.textContent = '多选';
      head.appendChild(multi);
    }
    card.appendChild(head);

    const text = askEl('p', 'ask-text');
    text.textContent = q.question || '';
    card.appendChild(text);

    const opts = askEl('div', 'ask-options');
    (q.options || []).forEach((o, oi) => {
      const row = askEl('div', 'ask-option');
      row.dataset.q = String(qi);
      row.dataset.o = String(oi);
      const marker = askEl('span', 'ask-marker');
      marker.textContent = q.multiSelect ? '☐' : '○';
      row.appendChild(marker);
      const main = askEl('span', 'ask-main');
      const label = askEl('span', 'ask-label');
      label.textContent = o.label || '';
      main.appendChild(label);
      if (o.description) {
        const desc = askEl('span', 'ask-desc');
        desc.textContent = o.description;
        main.appendChild(desc);
      }
      if (o.preview) {
        const prev = askEl('div', 'ask-preview');
        prev.textContent = String(o.preview).slice(0, 1500);
        main.appendChild(prev);
      }
      row.appendChild(main);
      opts.appendChild(row);
    });
    card.appendChild(opts);

    const other = askEl('div', 'ask-other');
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'ask-other-input';
    inp.dataset.q = String(qi);
    inp.placeholder = '其它（自由输入，回车确认）';
    inp.addEventListener('keydown', (ev) => {
      if (askState.data !== data) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        const v = inp.value.trim();
        if (v) {
          // 自由输入优先于已选项
          askState.free[qi] = v;
          delete askState.answers[qi];
          paintAsk(qi);
        }
      }
    });
    other.appendChild(inp);
    card.appendChild(other);

    wrap.appendChild(card);
  });

  const actions = askEl('div', 'ask-actions');
  const submit = document.createElement('button');
  submit.className = 'ask-btn ask-submit';
  submit.textContent = '提交';
  const skip = document.createElement('button');
  skip.className = 'ask-btn ask-skip';
  skip.textContent = '跳过';
  const hint = askEl('span', 'ask-hint');
  actions.appendChild(submit);
  actions.appendChild(skip);
  actions.appendChild(hint);
  wrap.appendChild(actions);

  wrap.addEventListener('click', (e) => {
    if (askState.data !== data || e.detail > 1) return;
    const row = e.target.closest('.ask-option');
    if (row) {
      const qi = Number(row.dataset.q);
      const oi = Number(row.dataset.o);
      const q = questions[qi];
      if (!q) return;
      delete askState.free[qi];
      const label = ((q.options || [])[oi] || {}).label || '';
      if (q.multiSelect) {
        const cur = Array.isArray(askState.answers[qi]) ? askState.answers[qi].slice() : [];
        const idx = cur.indexOf(label);
        if (idx >= 0) cur.splice(idx, 1);
        else cur.push(label);
        askState.answers[qi] = cur;
      } else {
        askState.answers[qi] = label;
      }
      paintAsk(qi);
      return;
    }
    if (e.target.closest('.ask-submit')) {
      submitAskQuestions(hint);
    } else if (e.target.closest('.ask-skip')) {
      if (askState.data) {
        submitPromptResponse({ type: 'question_response', toolUseID: askState.data.toolUseID, cancelled: true });
      }
    }
  });

  dom.permBody.innerHTML = '';
  dom.permBody.appendChild(wrap);
  questions.forEach((_, qi) => paintAsk(qi));

  dom.permissionDialog.style.display = 'block';
  dom.permissionDialog.tabIndex = -1;
  dom.permissionDialog.focus();
}

function paintAsk(qi) {
  const wrap = dom.permBody.querySelector('.ask-questions');
  if (!wrap || !askState.data) return;
  const q = (askState.data.questions || [])[qi] || {};
  const multi = !!q.multiSelect;
  const sel = askState.answers[qi];
  wrap.querySelectorAll(`.ask-option[data-q="${qi}"]`).forEach((row) => {
    const oi = Number(row.dataset.o);
    const label = ((q.options || [])[oi] || {}).label || '';
    const on = multi ? (Array.isArray(sel) && sel.includes(label)) : (sel === label);
    row.classList.toggle('selected', !!on);
    const marker = row.querySelector('.ask-marker');
    if (marker) marker.textContent = multi ? (on ? '☑' : '☐') : (on ? '●' : '○');
  });
  const inp = wrap.querySelector(`.ask-other-input[data-q="${qi}"]`);
  if (inp) inp.classList.toggle('used', !!askState.free[qi]);
}

function submitAskQuestions(hint) {
  if (!askState.data) return;
  const questions = askState.data.questions || [];
  const answers = {};
  questions.forEach((q, qi) => {
    const free = askState.free[qi];
    if (free) { answers[q.question] = free; return; }
    const a = askState.answers[qi];
    if (Array.isArray(a) && a.length) answers[q.question] = a.join(', '); // 多选 → 逗号分隔（SDK 约定）
    else if (typeof a === 'string' && a) answers[q.question] = a;
  });

  if (Object.keys(answers).length === 0) {
    if (hint) {
      hint.textContent = '请先选择或输入答案（或点「跳过」）';
      hint.classList.add('warn');
    }
    return;
  }

  submitPromptResponse({ type: 'question_response', toolUseID: askState.data.toolUseID, answers });
}

// Permission option click handlers
dom.permOptions.addEventListener('click', (e) => {
  const opt = e.target.closest('.perm-option');
  if (!opt || !permState.data || e.detail > 1) return;
  confirmPermOption(opt.dataset.action, permState.data.toolUseID, permState.data.toolName);
});

// Keyboard navigation for permission dialog
document.addEventListener('keydown', (e) => {
  // AskUserQuestion 卡片有自己的输入框/按钮，不参与权限弹窗的上下键导航
  if (!permState.data || askState.active || !dom.permissionDialog.contains(document.activeElement)) return;

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const options = [...dom.permOptions.querySelectorAll('.perm-option')];
    const direction = e.key === 'ArrowDown' ? 1 : -1;
    do { permState.selectedIdx = (permState.selectedIdx + direction + options.length) % options.length; }
    while (options[permState.selectedIdx].hidden);
    updatePermSelection();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (e.repeat) return;
    const selected = dom.permOptions.querySelectorAll('.perm-option')[permState.selectedIdx];
    if (selected && !selected.hidden && !(permState.data.defaultToNo && selected.dataset.action !== 'deny')) {
      confirmPermOption(selected.dataset.action, permState.data.toolUseID, permState.data.toolName);
    }
  }
});

// ── Utility messages ─────────────────────────────────────────────────────

function appendSystemMsg(text) {
  const el = document.createElement('div');
  el.className = 'system-msg';
  el.textContent = text;
  dom.messages.appendChild(el);
  scrollToBottom();
}

function appendErrorMessage(text) {
  const el = document.createElement('div');
  el.className = 'error-msg';
  el.textContent = text;
  dom.messages.appendChild(el);
  scrollToBottom();
}

// ── Content formatting ───────────────────────────────────────────────────

function formatContent(text) {
  // Phase 1: Split into code-fence and text segments
  const segments = [];
  const fenceRegex = /```(\w*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match;

  while ((match = fenceRegex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: 'text', content: text.slice(lastIdx, match.index) });
    }
    segments.push({ type: 'code', lang: match[1], code: match[2].trim() });
    lastIdx = fenceRegex.lastIndex;
  }
  if (lastIdx < text.length) {
    segments.push({ type: 'text', content: text.slice(lastIdx) });
  }

  // Phase 2: Render each segment
  return segments.map(seg => {
    if (seg.type === 'code') {
      const lang = (seg.lang || 'code').toLowerCase();
      const copyBtn = `<button class="code-copy" type="button">${ICONS.copy}<span>复制</span></button>`;
      if (lang === 'mermaid') {
        return `<div class="code-block mermaid-block"><div class="code-header"><span class="code-lang">mermaid</span>${copyBtn}</div><pre class="mermaid">${escapeHtml(seg.code)}</pre></div>`;
      }
      return `<div class="code-block"><div class="code-header"><span class="code-lang">${escapeHtml(lang)}</span>${copyBtn}</div><pre><code class="language-${escapeHtml(lang)}">${escapeHtml(seg.code)}</code></pre></div>`;
    }
    return formatTextSegment(seg.content);
  }).join('');
}

function highlightCodeBlocks(container) {
  renderMermaidBlocks(container);
  if (typeof hljs === 'undefined' || !container) return;
  container.querySelectorAll('pre code').forEach(block => {
    if (block.dataset.highlighted) return;
    const match = block.className.match(/language-([\w-]+)/);
    const lang = match ? match[1] : '';
    try {
      if (lang && lang !== 'code' && hljs.getLanguage(lang)) {
        hljs.highlightElement(block);
      } else {
        // Untagged or unrecognised language — let hljs auto-detect.
        block.classList.remove(`language-${lang || 'code'}`);
        hljs.highlightElement(block);
      }
    } catch {
      // Leave the block as plain text if highlighting fails.
    }
  });
}

// ── Mermaid rendering ────────────────────────────────────────────────────

let mermaidReady = false;

function ensureMermaid() {
  if (typeof mermaid === 'undefined') return false;
  if (!mermaidReady) {
    try {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'loose',
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default',
      });
      mermaidReady = true;
    } catch {
      return false;
    }
  }
  return true;
}

async function renderMermaidBlocks(container) {
  if (!container || !ensureMermaid()) return;
  const blocks = container.querySelectorAll('pre.mermaid:not([data-mermaid-rendered])');
  for (const pre of blocks) {
    pre.dataset.mermaidRendered = '1';
    const code = pre.textContent || '';
    if (!code.trim()) continue;
    const id = 'mmd-' + Math.random().toString(36).slice(2, 10);
    try {
      const { svg } = await mermaid.render(id, code);
      const wrap = document.createElement('div');
      wrap.className = 'mermaid-svg';
      wrap.setAttribute('data-mermaid', code);
      wrap.innerHTML = svg;
      pre.replaceWith(wrap);
    } catch (err) {
      pre.classList.add('mermaid-error');
      pre.textContent = code;
    }
  }
}

function rerenderMermaid() {
  if (typeof mermaid === 'undefined') return;
  // Restore source <pre> elements from previously rendered SVGs.
  document.querySelectorAll('.mermaid-svg[data-mermaid]').forEach(wrap => {
    const pre = document.createElement('pre');
    pre.className = 'mermaid';
    pre.textContent = wrap.getAttribute('data-mermaid') || '';
    wrap.replaceWith(pre);
  });
  document.querySelectorAll('pre.mermaid').forEach(pre => pre.removeAttribute('data-mermaid-rendered'));
  mermaidReady = false;
  renderMermaidBlocks(dom.messages);
}

function formatTextSegment(text) {
  const images = [];

  // Markdown images: ![alt](url) — extract before escaping, restore as <img>.
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
    images.push({ alt, url });
    return `@@CCIMG${images.length - 1}@@`;
  });

  // Standalone image URLs (not part of a markdown link) — e.g. gpt-image-2 output.
  text = text.replace(/(^|[\s>])(https?:\/\/[^\s<]+\.(?:png|jpe?g|gif|webp|svg|bmp)(?:\?[^\s<]*)?)/gi, (m, prefix, url) => {
    url = url.replace(/[),.;!?]+$/, '');
    images.push({ alt: '', url });
    return prefix + `@@CCIMG${images.length - 1}@@`;
  });

  let html = escapeHtml(text);

  // Block-level: headers (must run before inline in case of # in code)
  html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

  // Block-level: unordered lists (consecutive lines starting with - or *)
  html = html.replace(/((?:^[-*] .+$\n?)+)/gm, (list) => {
    const items = list.trim().split('\n').map(line =>
      `<li>${line.replace(/^[-*] /, '')}</li>`
    ).join('');
    return `<ul>${items}</ul>`;
  });

  // Block-level: ordered lists (consecutive lines starting with N.)
  html = html.replace(/((?:^\d+\. .+$\n?)+)/gm, (list) => {
    const items = list.trim().split('\n').map(line =>
      `<li>${line.replace(/^\d+\. /, '')}</li>`
    ).join('');
    return `<ol>${items}</ol>`;
  });

  // Block-level: blockquotes
  html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');

  // Block-level: tables (consecutive lines with | separators)
  html = html.replace(/((?:^\|.+\|$\n?)+)/gm, (tableBlock) => {
    const lines = tableBlock.trim().split('\n');
    if (lines.length < 2) return tableBlock;
    const hasHeader = /^[\|\s\-:]+\|?$/.test(lines[1]);
    let result = '<table>';
    for (let i = 0; i < lines.length; i++) {
      if (/^[\|\s\-:]+\|?$/.test(lines[i])) continue;
      // Split on | that is NOT preceded by \
      const raw = lines[i].replace(/^[\|\s]+|[\|\s]+$/g, '');
      const cells = raw.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
      result += '<tr>';
      const tag = (hasHeader && i === 0) ? 'th' : 'td';
      for (const cell of cells) {
        result += `<${tag}>${cell || ''}</${tag}>`;
      }
      result += '</tr>';
    }
    result += '</table>';
    return result;
  });

  // Inline: bold **text**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  // Inline: italic *text* (single asterisks, not inside **)
  html = html.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');

  // Inline: code `text`
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Inline: links [text](url)
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // Restore extracted image URLs as clickable <img> elements.
  html = html.replace(/@@CCIMG(\d+)@@/g, (m, i) => {
    const img = images[Number(i)];
    if (!img) return m;
    const src = escapeHtml(img.url);
    const alt = escapeHtml(img.alt || '');
    return `<img class="chat-image" src="${src}" alt="${alt}" loading="lazy" title="点击在新标签页打开" onclick="window.open(this.getAttribute('src'),'_blank')">`;
  });

  // Remaining newlines → <br> (skip if already inside block tags)
  html = html.replace(/\n\n/g, '<br><br>');
  html = html.replace(/\n/g, '<br>');

  return html;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ── Stream cleanup ────────────────────────────────────────────────────────

function cleanupStreamingElements(owner, { preserveText = false } = {}) {
  const focusedThinking = document.activeElement?.closest('.thinking-record summary');
  dom.messages.querySelectorAll('.message.claude.streaming').forEach(el => {
    if (owner !== undefined && el.dataset.streamOwner !== owner) return;
    // Preserve thinking records and tool identities in document order. Moving
    // nodes (rather than cloning) keeps details open state and timing refs.
    el.querySelectorAll('.thinking-record, .tool-progress[data-id]')
      .forEach(node => dom.messages.insertBefore(node, el));
    if (preserveText) {
      const text = el.dataset.streamText || '';
      if (text) {
        const answer = document.createElement('div');
        answer.className = 'message claude observed-answer';
        answer.dataset.rawText = text;
        const body = document.createElement('div');
        body.innerHTML = formatContent(text);
        answer.appendChild(body);
        dom.messages.insertBefore(answer, el);
        highlightCodeBlocks(answer);
      }
    }
    el.remove();
  });
  if (focusedThinking?.isConnected && document.activeElement !== focusedThinking) {
    focusedThinking.focus({ preventScroll: true });
  }
}

// ── Code block copy ────────────────────────────────────────────────────────

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch {}
  document.body.removeChild(ta);
}

function copyText(text, btn) {
  const original = btn.innerHTML;
  const markDone = () => {
    btn.textContent = '已复制';
    setTimeout(() => { btn.innerHTML = original; }, 1500);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(markDone).catch(() => { fallbackCopy(text); markDone(); });
  } else {
    fallbackCopy(text);
    markDone();
  }
}

dom.messages.addEventListener('click', (e) => {
  const btn = e.target.closest('.code-copy');
  if (!btn) return;
  const block = btn.closest('.code-block');
  const code = block?.querySelector('pre code')?.innerText
    || block?.querySelector('pre.mermaid')?.innerText
    || block?.querySelector('.mermaid-svg')?.getAttribute('data-mermaid')
    || '';
  copyText(code, btn);
});

// ── Message actions (copy / edit / regenerate) ────────────────────────────

function attachMessageActions(el, role) {
  if (!el || el.dataset.hasActions) return;
  el.dataset.hasActions = '1';

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const copyBtn = document.createElement('button');
  copyBtn.className = 'msg-action';
  copyBtn.type = 'button';
  copyBtn.innerHTML = ICONS.copy;
  copyBtn.title = '复制消息';
  copyBtn.onclick = (e) => {
    e.stopPropagation();
    copyMessageText(el, copyBtn);
  };
  actions.appendChild(copyBtn);

  if (role === 'user') {
    const editBtn = document.createElement('button');
    editBtn.className = 'msg-action';
    editBtn.type = 'button';
    editBtn.innerHTML = ICONS.edit;
    editBtn.title = '编辑后重发';
    editBtn.onclick = (e) => {
      e.stopPropagation();
      editUserMessage(el);
    };
    actions.appendChild(editBtn);
  } else {
    const regenBtn = document.createElement('button');
    regenBtn.className = 'msg-action';
    regenBtn.type = 'button';
    regenBtn.innerHTML = ICONS.rotate;
    regenBtn.title = '重新生成';
    regenBtn.onclick = (e) => {
      e.stopPropagation();
      regenerateMessage(el);
    };
    actions.appendChild(regenBtn);
  }

  el.appendChild(actions);
}

function copyMessageText(el, btn) {
  const text = el.dataset.rawText || el.innerText || '';
  const done = () => {
    const old = btn.innerHTML;
    btn.innerHTML = ICONS.check;
    setTimeout(() => { btn.innerHTML = old; }, 1200);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => { fallbackCopy(text); done(); });
  } else {
    fallbackCopy(text);
    done();
  }
}

function editUserMessage(el) {
  const raw = el.dataset.rawText || '';
  dom.userInput.value = raw;
  dom.userInput.style.height = 'auto';
  dom.userInput.style.height = Math.min(dom.userInput.scrollHeight, 150) + 'px';
  dom.userInput.focus();
  const len = dom.userInput.value.length;
  dom.userInput.setSelectionRange(len, len);
}

function regenerateMessage(el) {
  let prev = el.previousElementSibling;
  while (prev) {
    if (prev.classList.contains('message') && prev.classList.contains('user')) break;
    prev = prev.previousElementSibling;
  }
  const raw = prev?.dataset.rawText || '';
  if (!raw) {
    appendSystemMsg('未找到可重新生成的上一条提问');
    return;
  }
  if (!state.cwd || !state.sessionId) {
    appendSystemMsg('请先选择工作区并进入一个会话');
    return;
  }
  submitUserInput({ type: 'user_input', content: raw });
}

// ── Scroll ───────────────────────────────────────────────────────────────

function updateScrollState() {
  const distance = dom.messages.scrollHeight - dom.messages.scrollTop - dom.messages.clientHeight;
  state.userNearBottom = distance < 96;
  dom.btnScrollBottom?.classList.toggle('visible', !state.userNearBottom);
  if (state.userNearBottom) {
    state.hasUnreadMessages = false;
    dom.btnScrollBottom?.classList.remove('has-unread');
  }
}

dom.messages.addEventListener('scroll', updateScrollState, { passive: true });

dom.btnScrollBottom?.addEventListener('click', () => {
  dom.messages.scrollTo({ top: dom.messages.scrollHeight, behavior: 'smooth' });
  state.hasUnreadMessages = false;
  dom.btnScrollBottom.classList.remove('has-unread');
});

function scrollToBottom(force = false) {
  requestAnimationFrame(() => {
    if (force || state.userNearBottom) {
      dom.messages.scrollTop = dom.messages.scrollHeight;
      updateScrollState();
    } else {
      state.hasUnreadMessages = true;
      dom.btnScrollBottom?.classList.add('visible', 'has-unread');
    }
  });
}

dom.messages.addEventListener('pointermove', (event) => {
  const message = event.target.closest('.message.claude');
  if (!message || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const rect = message.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
  const y = ((event.clientY - rect.top) / Math.max(rect.height, 80) - 0.5) * 2;
  message.style.setProperty('--cc-rotate-y', `${Math.max(-1, Math.min(1, x)) * 4}deg`);
  message.style.setProperty('--cc-rotate-x', `${Math.max(-1, Math.min(1, -y)) * 4}deg`);
});

dom.messages.addEventListener('pointerout', (event) => {
  const message = event.target.closest('.message.claude');
  if (!message || message.contains(event.relatedTarget)) return;
  message.style.removeProperty('--cc-rotate-x');
  message.style.removeProperty('--cc-rotate-y');
});

// ── Input handling ───────────────────────────────────────────────────────

dom.userInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if ((e.ctrlKey || e.metaKey) && isTurnBusy()) steerMessage();
    else sendMessage();
  }
  // Backspace on empty input removes last skill chip
  if (e.key === 'Backspace' && dom.userInput.value === '' && state.activeSkills.length > 0) {
    removeSkillChip(state.activeSkills[state.activeSkills.length - 1]);
  }
});

dom.btnSend.addEventListener('click', (event) => {
  event.currentTarget.classList.remove('send-pressed');
  void event.currentTarget.offsetWidth;
  event.currentTarget.classList.add('send-pressed');
  sendMessage();
});

dom.btnSteer?.addEventListener('click', () => steerMessage());

dom.btnInterrupt.addEventListener('click', () => {
  if (send({ type: 'interrupt' })) markThinkingStopping();
});

/** 运行中插话：不打断，AI 做完当前这一步就会看到。 */
function steerMessage() {
  if (!isTurnBusy()) { sendMessage(); return; }
  const payload = takeComposerPayload();
  if (!payload) return;
  dispatchSteer({ id: ++queueSeq, payload });
}

function dispatchSteer(item) {
  state.pendingSteers.set(item.id, item);
  send({ type: 'user_steer', content: item.payload.content, images: item.payload.images, clientId: item.id });
}

/** 插话没被接下：放回待发送的最前面，这一轮结束后自动发出。 */
function requeueSteer(clientId, note) {
  const item = state.pendingSteers.get(clientId);
  if (!item) return;
  state.pendingSteers.delete(clientId);
  delete item.bounced;
  state.messageQueue.unshift(item);
  renderQueue();
  appendSystemMsg(note);
}

function markSteerBubble(el, id) {
  el.classList.add('steer');
  el.dataset.steerId = String(id || '');
  const label = document.createElement('div');
  label.className = 'steer-label';
  label.textContent = '运行中插话';
  el.prepend(label);
  return el;
}

function showSteerEcho(data) {
  const el = markSteerBubble(appendMessage('user', data.content, { images: data.images || [] }), data.clientId);
  el.dataset.rawText = data.content;
  rebuildProcessGroups({ all: true });
  window.ccMotion?.flyIntoBubble(el, data.content);
}

/** 读出输入框里要发的内容并清空；没有可发的就返回 null。 */
function takeComposerPayload() {
  const text = dom.userInput.value.trim();
  if (!text && state.activeSkills.length === 0 && state.pendingImages.length === 0) return null;
  if (!state.cwd) return null;
  const prefix = state.activeSkills.map(s => '/' + s).join(' ');
  const fullText = prefix + (prefix && text ? ' ' : '') + text;
  if (!fullText) { appendSystemMsg('请输入文字说明再发送图片'); return null; }
  window.ccMotion?.armSend(fullText, dom.userInput);
  window.ccMotion?.ripple(dom.btnSteer);
  dom.userInput.value = '';
  dom.userInput.style.height = 'auto';
  state.activeSkills = [];
  dom.skillChips.innerHTML = '';
  const images = state.pendingImages.slice();
  state.pendingImages = [];
  renderImageChips();
  return { type: 'user_input', content: fullText, effort: state.currentEffort || undefined, images, autoTitle: text || null };
}

function sendMessage() {
  const text = dom.userInput.value.trim();
  if (!text && state.activeSkills.length === 0 && state.pendingImages.length === 0) return;
  if (!state.cwd) return;

  // Build full text with skill prefix
  const prefix = state.activeSkills.map(s => '/' + s).join(' ');
  const fullText = prefix + (prefix && text ? ' ' : '') + text;
  // 后端不接受空文本（只贴了图）→ 别清空输入框，免得图片白丢
  if (!fullText) { appendSystemMsg('请输入文字说明再发送图片'); return; }

  window.ccMotion?.armSend(fullText, dom.userInput);
  window.ccMotion?.ripple(dom.btnSend);
  dom.userInput.value = '';
  dom.userInput.style.height = 'auto';

  // Clear skill chips
  state.activeSkills = [];
  dom.skillChips.innerHTML = '';

  const images = state.pendingImages.slice();
  state.pendingImages = [];
  renderImageChips();

  // 忙时自动排队；autoTitle 在真正发出时才生效（给新会话自动起标题）
  submitUserInput(
    { type: 'user_input', content: fullText, effort: state.currentEffort || undefined, images },
    { autoTitle: text || null },
  );
}

// Auto-resize textarea
dom.userInput.addEventListener('input', () => {
  dom.userInput.style.height = 'auto';
  dom.userInput.style.height = Math.min(dom.userInput.scrollHeight, 150) + 'px';
});

// ── Image paste ────────────────────────────────────────────────────────────
dom.userInput.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  let handled = false;
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        const comma = dataUrl.indexOf(',');
        const base64 = dataUrl.slice(comma + 1);
        state.pendingImages.push({ media_type: file.type || 'image/png', data: base64 });
        renderImageChips();
      };
      reader.readAsDataURL(file);
      handled = true;
    }
  }
  if (handled) e.preventDefault();
});

function renderImageChips() {
  if (!dom.imageChips) return;
  dom.imageChips.innerHTML = '';
  state.pendingImages.forEach((img, idx) => {
    const chip = document.createElement('span');
    chip.className = 'image-chip';
    const thumb = document.createElement('img');
    thumb.src = `data:${img.media_type};base64,${img.data}`;
    const remove = document.createElement('button');
    remove.className = 'image-chip-remove';
    remove.textContent = '×';
    remove.onclick = () => {
      state.pendingImages.splice(idx, 1);
      renderImageChips();
    };
    chip.appendChild(thumb);
    chip.appendChild(remove);
    dom.imageChips.appendChild(chip);
  });
}

// ── Image drag & drop ──────────────────────────────────────────────────────
const inputWrapper = document.getElementById('input-wrapper');
if (inputWrapper) {
  inputWrapper.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  inputWrapper.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = e.dataTransfer?.files;
    if (!files) return;
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        const comma = dataUrl.indexOf(',');
        const base64 = dataUrl.slice(comma + 1);
        state.pendingImages.push({ media_type: file.type || 'image/png', data: base64 });
        renderImageChips();
      };
      reader.readAsDataURL(file);
    }
  });
}

// ── Directory validation utility ───────────────────────────────────────────

async function checkDirectory(val) {
  if (!val || !val.trim()) return null;
  try {
    const resp = await fetch(`/api/check-directory?path=${encodeURIComponent(val)}`);
    const result = await resp.json();
    if (result.valid) {
      state.cwd = result.path;
      updateUIState();
      return result.path;
    }
  } catch {}
  return null;
}

// ── New session ──────────────────────────────────────────────────────────

dom.btnNew.addEventListener('click', () => {
  if (!state.cwd) {
    appendErrorMessage('请先通过「选择工作目录」按钮选择目录');
    return;
  }

  // Clear UI
  closeDrawer();
  beginRunSwitch();
  resetThinkingTiming();
  dom.messages.innerHTML = '';
  clearPromptQueue();
  resetTaskState();
  state.sessionId = null;
  state.lastEchoedContent = null;
  state.pendingAutoTitle = null;
  resetSessionUsage();
  dom.topbarSessionTitle.textContent = '新对话';
  updateUIState();

  // Send create session
  send({ type: 'create_session', directory: state.cwd, permissionMode: state.permissionMode });
});

// ── Refresh button ────────────────────────────────────────────────────────

dom.btnRefresh.addEventListener('click', () => {
  dom.btnRefresh.innerHTML = '<span class="btn-spinner"></span>';
  dom.btnRefresh.disabled = true;
  dom.sessionList.classList.add('loading');
  send({ type: 'get_sessions' });
});

// ── Folder picker ─────────────────────────────────────────────────────────

dom.btnPickDir.addEventListener('click', () => {
  // Request server to show native directory picker (no confirmation dialog)
  send({ type: 'pick_directory', permissionMode: state.permissionMode });
});

async function handleDirectoryPicked(path) {
  if (!path) return;
  const validPath = await checkDirectory(path);
  if (validPath) {
    // Clear current messages and create new session
    closeDrawer();
    beginRunSwitch();
    resetThinkingTiming();
    dom.messages.innerHTML = '';
    clearPromptQueue();
    resetTaskState();
    state.sessionId = null;
    state.lastEchoedContent = null;
    state.pendingAutoTitle = null;
    resetSessionUsage();
    updateUIState();
    send({ type: 'create_session', directory: state.cwd, permissionMode: state.permissionMode });
  } else {
    appendErrorMessage(`目录无效: ${path}`);
  }
}

function handleDirectoryFallback() {
  // Fallback for unsupported OS: plain text input
  const path = prompt('输入项目目录完整路径:', state.cwd || '');
  if (path) handleDirectoryPicked(path);
}

function setNewDirDialog(open) {
  dom.newDirDialog?.classList.toggle('open', open);
}

function handleDirectoryCreated(path) {
  setNewDirDialog(false);
  if (path) handleDirectoryPicked(path);
}

// ── New directory dialog ─────────────────────────────────────────────────

dom.btnNewDir?.addEventListener('click', () => {
  if (dom.newDirParent) dom.newDirParent.value = state.cwd || '';
  if (dom.newDirName) dom.newDirName.value = '';
  setNewDirDialog(true);
  setTimeout(() => dom.newDirName?.focus(), 60);
});

dom.newDirCancel?.addEventListener('click', () => setNewDirDialog(false));

dom.newDirCreate?.addEventListener('click', () => {
  const parent = dom.newDirParent?.value.trim();
  const name = dom.newDirName?.value.trim();
  if (!parent || !name) return;
  send({ type: 'create_directory', parent, name });
});

dom.newDirName?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) dom.newDirCreate?.click();
  if (e.key === 'Escape') setNewDirDialog(false);
});

dom.newDirDialog?.addEventListener('click', (e) => {
  if (e.target === dom.newDirDialog) setNewDirDialog(false);
});

// Click the path bubble to edit the cwd manually

// ── Built-in commands selector ──────────────────────────────────────────────

const CMD_DESCRIPTIONS = {
  // Built-in commands
  'clear': '清除对话历史',
  'compact': '压缩对话上下文',
  'usage': '查看使用统计',
  'init': '初始化项目 CLAUDE.md',
  'review': '代码审查',
  // Bundled skills
  'update-config': '配置 Claude Code 设置',
  'debug': '调试代码问题',
  'simplify': '审查并简化代码',
  'batch': '批量处理任务',
  'fewer-permission-prompts': '减少权限提示',
  'loop': '循环定时执行命令',
  'claude-api': 'Claude API 开发辅助',
  'context': '管理上下文',
  'heapdump': '导出堆快照',
  'security-review': '安全审查',
  'insights': '查看洞察分析',
  'team-onboarding': '团队入门引导',
};

dom.btnCmds.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.cmdsDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.cmdsDropdown, false);
    return;
  }
  closeComposerPopups(dom.cmdsDropdown);
  renderCmdsDropdown();
  setPopupVisible(dom.cmdsDropdown, true);
});

function renderCmdsDropdown() {
  dom.cmdsList.innerHTML = '';
  if (state.cmds.length === 0) {
    dom.cmdsEmpty.textContent = state.cmdsLoaded ? '暂无可用命令' : '发送一条消息后可查看可用命令';
    dom.cmdsEmpty.style.display = 'block';
    return;
  }
  dom.cmdsEmpty.style.display = 'none';
  for (const command of state.cmds) {
    const name = typeof command === 'string' ? command : command.name;
    const description = typeof command === 'object' && command.description
      ? command.description
      : CMD_DESCRIPTIONS[name] || '';
    const argumentHint = typeof command === 'object' && command.argumentHint
      ? command.argumentHint
      : '';
    const item = document.createElement('div');
    item.className = 'cmds-dropdown-item';
    const nameEl = document.createElement('span');
    nameEl.className = 'cmds-dropdown-name';
    nameEl.textContent = '/' + name;
    const descEl = document.createElement('span');
    descEl.className = 'cmds-dropdown-desc';
    descEl.textContent = [description, argumentHint].filter(Boolean).join(' · ');
    item.appendChild(nameEl);
    item.appendChild(descEl);
    item.onclick = () => {
      setPopupVisible(dom.cmdsDropdown, false);
      submitUserInput({ type: 'user_input', content: '/' + name });
    };
    dom.cmdsList.appendChild(item);
  }
}

// ── Skill selector ────────────────────────────────────────────────────────

dom.btnSkills.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.skillsDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.skillsDropdown, false);
    return;
  }
  closeComposerPopups(dom.skillsDropdown);
  state.skillQuery = '';
  if (dom.skillsSearch) dom.skillsSearch.value = '';
  renderSkillsDropdown();
  setPopupVisible(dom.skillsDropdown, true);
  setTimeout(() => dom.skillsSearch?.focus(), 60);
});

dom.skillsSearch?.addEventListener('input', () => {
  state.skillQuery = dom.skillsSearch.value;
  renderSkillsDropdown();
});

// Close dropdowns on outside click
document.addEventListener('click', (e) => {
  if (!dom.cmdsDropdown.contains(e.target) && !dom.btnCmds.contains(e.target)) {
    setPopupVisible(dom.cmdsDropdown, false);
  }
  if (!dom.skillsDropdown.contains(e.target) && !dom.btnSkills.contains(e.target)) {
    setPopupVisible(dom.skillsDropdown, false);
  }
  if (!dom.mcpDropdown.contains(e.target) && !dom.btnMcp.contains(e.target)) {
    setPopupVisible(dom.mcpDropdown, false);
  }
  if (!dom.modelDropdown.contains(e.target) && !dom.btnModel.contains(e.target)) {
    setPopupVisible(dom.modelDropdown, false);
  }
});

function renderSkillsDropdown() {
  dom.skillsList.innerHTML = '';
  const q = state.skillQuery.trim().toLowerCase();
  const list = q
    ? state.skills.filter(s => (s.name || '').toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q))
    : state.skills;
  if (list.length === 0) {
    dom.skillsEmpty.textContent = state.skills.length === 0
      ? (state.skillsLoaded ? '暂无可用的 Skill' : '发送一条消息后可查看可用 Skill')
      : '没有匹配的 Skill';
    dom.skillsEmpty.style.display = 'block';
    return;
  }
  dom.skillsEmpty.style.display = 'none';
  for (const skill of list) {
    const item = document.createElement('div');
    item.className = 'skills-dropdown-item';
    const name = document.createElement('span');
    name.className = 'skills-dropdown-name';
    name.textContent = skill.name;
    const desc = document.createElement('span');
    desc.className = 'skills-dropdown-desc';
    desc.textContent = skill.description || '';
    item.appendChild(name);
    item.appendChild(desc);
    item.onclick = () => {
      addSkillChip(skill.name);
      setPopupVisible(dom.skillsDropdown, false);
      dom.userInput.focus();
    };
    dom.skillsList.appendChild(item);
  }
}

function addSkillChip(name) {
  // Claude Code only supports one skill at a time
  state.activeSkills = [name];
  dom.skillChips.innerHTML = '';
  const chip = document.createElement('span');
  chip.className = 'skill-chip';
  chip.dataset.skill = name;
  chip.innerHTML = `<span class="skill-chip-name">${escapeHtml(name)}</span><span class="skill-chip-remove">${ICONS.x}</span>`;
  chip.querySelector('.skill-chip-remove').onclick = () => removeSkillChip(name);
  dom.skillChips.appendChild(chip);
}

function removeSkillChip(name) {
  state.activeSkills = state.activeSkills.filter(s => s !== name);
  const chip = dom.skillChips.querySelector(`[data-skill="${name}"]`);
  if (chip) chip.remove();
}

// ── MCP selector ────────────────────────────────────────────────────────

dom.btnMcp.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.mcpDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.mcpDropdown, false);
    return;
  }
  closeComposerPopups(dom.mcpDropdown);
  renderMcpDropdown();
  setPopupVisible(dom.mcpDropdown, true);
});

function renderMcpDropdown() {
  dom.mcpList.innerHTML = '';
  if (state.mcpServers.length === 0) {
    dom.mcpEmpty.textContent = state.mcpLoaded ? '暂无 MCP 服务器' : '发送一条消息后可查看 MCP 服务器';
    dom.mcpEmpty.style.display = 'block';
    return;
  }
  dom.mcpEmpty.style.display = 'none';
  for (const server of state.mcpServers) {
    const item = document.createElement('div');
    item.className = 'mcp-item';

    // Status dot
    const dot = document.createElement('span');
    dot.className = 'mcp-status-dot ' + (server.status || 'pending');

    // Info
    const info = document.createElement('div');
    info.className = 'mcp-info';
    const nameEl = document.createElement('div');
    nameEl.className = 'mcp-name';
    nameEl.textContent = server.name;
    info.appendChild(nameEl);
    if (server.tools && server.tools.length > 0) {
      const toolsEl = document.createElement('div');
      toolsEl.className = 'mcp-tools-count';
      toolsEl.textContent = server.tools.length + ' 个工具';
      info.appendChild(toolsEl);
    }
    if (server.error) {
      const errEl = document.createElement('div');
      errEl.className = 'mcp-tools-count';
      errEl.style.color = 'var(--danger)';
      errEl.textContent = server.error;
      info.appendChild(errEl);
    }

    // Actions
    const actions = document.createElement('div');
    actions.className = 'mcp-actions';

    // Toggle button
    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'mcp-btn' + (server.status !== 'disabled' ? ' active' : '');
    toggleBtn.textContent = server.status !== 'disabled' ? 'ON' : 'OFF';
    toggleBtn.onclick = (e) => {
      e.stopPropagation();
      const enable = server.status === 'disabled';
      send({ type: 'mcp_toggle', serverName: server.name, enabled: enable });
    };
    actions.appendChild(toggleBtn);

    // Reconnect button (only for failed servers)
    if (server.status === 'failed') {
      const reconnectBtn = document.createElement('button');
      reconnectBtn.className = 'mcp-btn reconnect';
      reconnectBtn.textContent = '重连';
      reconnectBtn.onclick = (e) => {
        e.stopPropagation();
        send({ type: 'mcp_reconnect', serverName: server.name });
      };
      actions.appendChild(reconnectBtn);
    }

    item.appendChild(dot);
    item.appendChild(info);
    item.appendChild(actions);
    dom.mcpList.appendChild(item);
  }
}

// ── Model selector ─────────────────────────────────────────────────────

function updateModelLabel() {
  if (state.currentModel && state.models.length > 0) {
    const match = findCurrentModelEntry();
    dom.modelLabel.textContent = match ? match.displayName : state.currentModel;
  } else {
    dom.modelLabel.textContent = '模型';
  }
}

// 档位一律以「后端真实能力」为准：
// - 后端的 supportedEffortLevels 已经过 getEffortPolicy 收敛，与真正发出去的
//   output_config.effort 共用同一份能力表（见 server/claude-service.js）
// - 这里不再硬编码任何兜底档位，也不再借用别的模型的档位
const EFFORT_LABELS = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};
const EFFORT_HINTS = {
  low: '最快、最省，适合简单任务',
  medium: '日常默认',
  high: '较深入，适合复杂任务',
  xhigh: '更深入，耗时更长',
  max: '最深，可能过度思考、消耗大量 token',
};

/** 模型标识比较：忽略大小写，并兼容 [1M]/[1m] 这类后缀写法差异。 */
function sameModel(a, b) {
  if (!a || !b) return false;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/** 找到当前模型在列表里的那一项（依次按 value、resolvedModel 匹配）。 */
function findCurrentModelEntry() {
  const cur = state.currentModel;
  if (!cur) return null;
  return state.models.find(m => sameModel(m.value, cur))
    || state.models.find(m => m.resolvedModel && sameModel(m.resolvedModel, cur))
    || null;
}

function effortLabel(level) {
  return EFFORT_LABELS[level] ? `${EFFORT_LABELS[level]}（${level}）` : level;
}

function updateEffortButton() {
  if (!dom.btnEffort) return;
  const model = findCurrentModelEntry();
  const levels = model?.supportedEffortLevels || [];
  state.effortLevels = levels;
  state.effortSourceModel = model ? model.value : null;

  // 模型不支持档位（或还没加载到）→ 隐藏按钮，而不是留一个能点开空面板的入口
  if (!model || !model.supportsEffort || levels.length === 0) {
    dom.btnEffort.style.display = 'none';
    dom.effortLabel.textContent = '';
    return;
  }
  dom.btnEffort.style.display = 'inline-flex';

  // 已记住的档位若不在当前模型支持范围内，回落到该模型支持的最高档。
  // 后端在发消息时会再按真实能力收敛一次（effort_applied），这里只是让 UI 不自相矛盾。
  let current = state.currentEffort;
  if (!levels.includes(current)) {
    current = levels[levels.length - 1];
    state.currentEffort = current;
    try { localStorage.setItem('ccgadesktop-effort', current); } catch {}
  }
  dom.btnEffort.title = '思考程度（' + (model.displayName || model.value) + ' 支持 ' + levels.map(effortLabel).join(' / ') + '）'
    + (model.effortSource === 'kernel-catalog' ? ' — 由内核模型目录判定' : '');
  dom.effortLabel.textContent = effortLabel(current);
}

function renderEffortDropdown() {
  dom.effortList.innerHTML = '';
  const levels = state.effortLevels;
  if (levels.length === 0) {
    dom.effortEmpty.textContent = state.currentModel
      ? `当前模型（${state.currentModel}）不支持思考程度`
      : '暂无可用模型';
    dom.effortEmpty.style.display = 'block';
    return;
  }
  dom.effortEmpty.style.display = 'none';
  for (const level of levels) {
    const item = document.createElement('div');
    item.className = 'model-item' + (level === state.currentEffort ? ' active' : '');
    const name = document.createElement('span');
    name.className = 'model-name';
    name.textContent = effortLabel(level);
    item.appendChild(name);
    const hint = document.createElement('span');
    hint.className = 'effort-hint';
    hint.textContent = EFFORT_HINTS[level] || '';
    item.appendChild(hint);
    if (level === state.currentEffort) {
      const check = document.createElement('span');
      check.className = 'model-check';
      check.innerHTML = ICONS.check;
      item.appendChild(check);
    }
    item.onclick = () => {
      state.currentEffort = level;
      try { localStorage.setItem('ccgadesktop-effort', level); } catch {}
      updateEffortButton();
      setPopupVisible(dom.effortDropdown, false);
    };
    dom.effortList.appendChild(item);
  }
}

dom.btnEffort.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.effortDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.effortDropdown, false);
    return;
  }
  closeComposerPopups(dom.effortDropdown);
  renderEffortDropdown();
  setPopupVisible(dom.effortDropdown, true);
});

const PERMISSION_MODES = [
  { value: 'default', label: '默认' },
  { value: 'acceptEdits', label: '自动接受编辑' },
  { value: 'plan', label: '计划模式' },
  { value: 'dontAsk', label: '拒绝未授权' },
  { value: 'auto', label: '自动判断' },
  { value: 'bypassPermissions', label: '允许所有' },
];

function updatePermButton() {
  if (!dom.btnPerm) return;
  const mode = PERMISSION_MODES.find(m => m.value === state.permissionMode);
  dom.permLabel.textContent = mode ? mode.label : '权限';
}

function renderPermDropdown() {
  dom.permList.innerHTML = '';
  for (const mode of PERMISSION_MODES) {
    const item = document.createElement('div');
    item.className = 'model-item' + (mode.value === state.permissionMode ? ' active' : '');
    const name = document.createElement('span');
    name.className = 'model-name';
    name.textContent = mode.label;
    item.appendChild(name);
    if (mode.value === state.permissionMode) {
      const check = document.createElement('span');
      check.className = 'model-check';
      check.innerHTML = ICONS.check;
      item.appendChild(check);
    }
    item.onclick = () => {
      state.permissionMode = mode.value;
      try { localStorage.setItem('ccgadesktop-permission-mode', mode.value); } catch {}
      updatePermButton();
      send({ type: 'permission_mode_set', mode: mode.value });
      setPopupVisible(dom.permDropdown, false);
    };
    dom.permList.appendChild(item);
  }
}

dom.btnPerm.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.permDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.permDropdown, false);
    return;
  }
  closeComposerPopups(dom.permDropdown);
  renderPermDropdown();
  setPopupVisible(dom.permDropdown, true);
});

updatePermButton();

dom.btnMore.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.moreDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.moreDropdown, false);
    return;
  }
  closeComposerPopups(dom.moreDropdown);
  setPopupVisible(dom.moreDropdown, true);
});

dom.moreDropdown.querySelectorAll('.model-item').forEach(item => {
  item.addEventListener('click', () => {
    const cmd = item.getAttribute('data-cmd');
    if (cmd) submitUserInput({ type: 'user_input', content: cmd });
    setPopupVisible(dom.moreDropdown, false);
  });
});

dom.btnModel.addEventListener('click', (e) => {
  e.stopPropagation();
  const visible = dom.modelDropdown.classList.contains('popup-open');
  if (visible) {
    setPopupVisible(dom.modelDropdown, false);
    return;
  }
  closeComposerPopups(dom.modelDropdown);
  renderModelDropdown();
  setPopupVisible(dom.modelDropdown, true);
});

function renderModelDropdown() {
  dom.modelList.innerHTML = '';
  if (state.models.length === 0) {
    dom.modelEmpty.textContent = state.modelsLoaded ? '暂无可用模型' : '正在加载模型...';
    dom.modelEmpty.style.display = 'block';
    return;
  }
  dom.modelEmpty.style.display = 'none';
  for (const model of state.models) {
    const item = document.createElement('div');
    item.className = 'model-item' + (model.value === state.currentModel ? ' active' : '');
    const name = document.createElement('span');
    name.className = 'model-name';
    name.textContent = model.displayName;
    const desc = document.createElement('span');
    desc.className = 'model-desc';
    desc.textContent = model.description || '';
    item.appendChild(name);
    item.appendChild(desc);
    if (model.value === state.currentModel) {
      const check = document.createElement('span');
      check.className = 'model-check';
      check.innerHTML = ICONS.check;
      item.appendChild(check);
    }
    item.onclick = () => {
      if (model.value === state.currentModel) {
        setPopupVisible(dom.modelDropdown, false);
        return;
      }
      state.currentModel = model.value;
      state.modelChosenByUser = true;
      updateModelLabel();
      updateEffortButton();
      setPopupVisible(dom.modelDropdown, false);
      send({ type: 'model_set', model: model.value });
    };
    dom.modelList.appendChild(item);
  }
}

// ── Resize handle ─────────────────────────────────────────────────────────

const resizeHandle = document.getElementById('resize-handle');
const sidebar = document.getElementById('sidebar');

// ── 快速切换（Ctrl+K）─────────────────────────────────
const QUICK_SWITCH_MAX = 50;
const quickSwitch = { items: [], index: 0, returnFocus: null };
const qsEl = document.getElementById('quick-switch');
const qsInput = document.getElementById('qs-input');
const qsList = document.getElementById('qs-list');

function quickSwitchMatches(s, tokens) {
  const haystack = [sessionDisplayTitle(s), s.customTitle, s.summary, s.firstPrompt, s.cwd].filter(Boolean).join(' ').toLowerCase();
  return tokens.every(t => haystack.includes(t));
}

function renderQuickSwitch() {
  const query = qsInput.value.trim().toLowerCase();
  const tokens = query.split(/\s+/).filter(Boolean);
  const sessions = recentSessions().filter(s => quickSwitchMatches(s, tokens)).slice(0, QUICK_SWITCH_MAX);
  const showNew = !query || '新建对话'.includes(query) || 'new'.startsWith(query);
  quickSwitch.items = [...(showNew ? [{ kind: 'new' }] : []), ...sessions.map(s => ({ kind: 'session', s }))];
  quickSwitch.index = Math.min(quickSwitch.index, Math.max(0, quickSwitch.items.length - 1));
  qsList.replaceChildren(...quickSwitch.items.map((item, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.id = 'qs-option-' + i;
    li.className = 'qs-item' + (item.kind === 'new' ? ' qs-new' : '');
    li.dataset.index = String(i);
    const title = document.createElement('span');
    title.className = 'qs-title';
    const meta = document.createElement('span');
    meta.className = 'qs-meta';
    if (item.kind === 'new') {
      title.textContent = '新建对话';
      meta.textContent = state.cwd ? state.cwd : '先选择工作目录';
    } else {
      title.textContent = sessionDisplayTitle(item.s);
      const dir = (item.s.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '';
      meta.textContent = [dir, formatSessionTime(item.s.lastModified)].filter(Boolean).join('  ');
    }
    li.append(title, meta);
    if (item.kind === 'session') renderSessionActivity(li, item.s.sessionId);
    return li;
  }));
  if (!quickSwitch.items.length) {
    const empty = document.createElement('li');
    empty.className = 'qs-empty';
    empty.textContent = '没有匹配的会话';
    qsList.appendChild(empty);
  }
  markQuickSwitchSelection();
}

function markQuickSwitchSelection() {
  qsList.querySelectorAll('[role="option"]').forEach((li, i) => {
    const on = i === quickSwitch.index;
    li.setAttribute('aria-selected', String(on));
    if (on) { qsInput.setAttribute('aria-activedescendant', li.id); li.scrollIntoView({ block: 'nearest' }); }
  });
}

function openQuickSwitch() {
  quickSwitch.returnFocus = document.activeElement;
  quickSwitch.index = 0;
  qsInput.value = '';
  qsEl.hidden = false;
  renderQuickSwitch();
  window.ccMotion?.quickSwitch(qsEl, true);
  qsInput.focus();
}

function closeQuickSwitch({ restoreFocus = true } = {}) {
  if (qsEl.hidden) return;
  qsEl.hidden = true;
  window.ccMotion?.quickSwitch(qsEl, false);
  if (restoreFocus && quickSwitch.returnFocus?.isConnected) quickSwitch.returnFocus.focus();
}

function activateQuickSwitch(item) {
  if (!item) return;
  closeQuickSwitch({ restoreFocus: false });
  if (item.kind === 'new') {
    if (!state.cwd) { dom.btnPickDir.click(); return; }
    dom.btnNew.click();
    dom.userInput.focus();
  } else {
    openSession(item.s);
  }
}

qsInput.addEventListener('input', () => { quickSwitch.index = 0; renderQuickSwitch(); });
qsInput.addEventListener('keydown', (event) => {
  const count = quickSwitch.items.length;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!count) return;
    quickSwitch.index = (quickSwitch.index + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
    markQuickSwitchSelection();
  } else if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    activateQuickSwitch(quickSwitch.items[quickSwitch.index]);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeQuickSwitch();
  }
});
qsList.addEventListener('mousemove', (event) => {
  const li = event.target.closest('[role="option"]');
  if (!li || Number(li.dataset.index) === quickSwitch.index) return;
  quickSwitch.index = Number(li.dataset.index);
  markQuickSwitchSelection();
});
qsList.addEventListener('click', (event) => {
  const li = event.target.closest('[role="option"]');
  if (li) activateQuickSwitch(quickSwitch.items[Number(li.dataset.index)]);
});
qsEl.addEventListener('mousedown', (event) => {
  if (!event.target.closest('.qs-panel')) closeQuickSwitch();
});
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (qsEl.hidden) openQuickSwitch();
    else closeQuickSwitch();
  }
}, true);

function openDrawer({ focusSearch = false } = {}) {
  document.body.classList.add('sidebar-open');
  dom.railSessions?.setAttribute('aria-expanded', 'true');
  // 先让它变成可见，否则 visibility:hidden 的输入框拿不到焦点
  if (focusSearch) { void sidebar.offsetWidth; sidebar.style.visibility = 'visible'; dom.sessionSearch?.focus(); sidebar.style.visibility = ''; }
  window.ccMotion?.drawer(true);
}

function closeDrawer() {
  document.body.classList.remove('sidebar-open');
  dom.railSessions?.setAttribute('aria-expanded', 'false');
  window.ccMotion?.drawer(false);
}

function toggleDrawer() {
  if (document.body.classList.contains('sidebar-open')) closeDrawer();
  else openDrawer();
}

function closeTopbarMenu() {
  if (!dom.topbarMoreMenu) return;
  dom.topbarMoreMenu.hidden = true;
  dom.topbarMore.setAttribute('aria-expanded', 'false');
}

function closeUsageDetail() {
  dom.topbarUsage?.classList.remove('open');
  dom.topbarCost?.setAttribute('aria-expanded', 'false');
}

dom.btnSidebarToggle?.addEventListener('click', toggleDrawer);
dom.railSessions?.addEventListener('click', toggleDrawer);
dom.railSearch?.addEventListener('click', () => openDrawer({ focusSearch: true }));
dom.topbarMore?.addEventListener('click', () => {
  closeUsageDetail();
  const opening = dom.topbarMoreMenu.hidden;
  dom.topbarMoreMenu.hidden = !opening;
  dom.topbarMore.setAttribute('aria-expanded', String(opening));
});
dom.topbarMoreMenu?.addEventListener('click', (event) => {
  const item = event.target.closest('.more-item');
  // 调字号要连续点，菜单留着；其它操作点完就收起
  if (item && !item.dataset.keepOpen) closeTopbarMenu();
});
dom.topbarCost?.addEventListener('click', () => {
  closeTopbarMenu();
  const opening = !dom.topbarUsage.classList.contains('open');
  dom.topbarUsage.classList.toggle('open', opening);
  dom.topbarCost.setAttribute('aria-expanded', String(opening));
});

document.addEventListener('click', (event) => {
  // The mobile backdrop is a body pseudo-element, so outside clicks may target
  // body rather than #messages. Keep sidebar controls and its toggle exempt.
  if (!event.target.closest('#sidebar, #rail, #btn-sidebar-toggle, #start-recent-all, .modal-overlay')) closeDrawer();
  if (!event.target.closest('#btn-topbar-more, #topbar-more-menu')) closeTopbarMenu();
  if (!event.target.closest('#topbar-cost, #topbar-usage')) closeUsageDetail();
});
let isResizing = false;
let resizeStartX = 0;
let resizeStartW = 0;

resizeHandle.addEventListener('mousedown', (e) => {
  isResizing = true;
  resizeStartX = e.clientX;
  resizeStartW = sidebar.offsetWidth;
  resizeHandle.classList.add('active');
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
  e.preventDefault();
});

document.addEventListener('mousemove', (e) => {
  if (!isResizing) return;
  const delta = e.clientX - resizeStartX;
  let newW = resizeStartW + delta;
  const maxW = Math.floor(window.innerWidth * 0.5);
  newW = Math.max(0, Math.min(maxW, newW));
  sidebar.style.width = newW + 'px';
  sidebar.style.overflow = newW < 30 ? 'hidden' : '';
});

document.addEventListener('mouseup', () => {
  if (!isResizing) return;
  isResizing = false;
  resizeHandle.classList.remove('active');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  // Save to CSS variable
  document.documentElement.style.setProperty('--sidebar-w', sidebar.style.width);
});

// ── Export conversation ─────────────────────────────────────────────────

function exportConversation() {
  const msgs = [...dom.messages.querySelectorAll('.message:not(.process-summary)')];
  if (msgs.length === 0) {
    appendSystemMsg('当前没有可导出的对话');
    return;
  }
  const lines = [];
  const title = dom.topbarSessionTitle.textContent || '对话';
  lines.push(`# ${title}`);
  if (state.cwd) lines.push(`\n工作目录: ${state.cwd}`);
  lines.push('');

  for (const el of msgs) {
    const role = el.classList.contains('user') ? '用户' : 'Claude';
    const tools = [...el.querySelectorAll('.tool-progress')].map(t => [t.querySelector('.tool-name')?.textContent, t.querySelector('.tool-target')?.textContent].filter(Boolean).join(' '));
    const text = [el.dataset.rawText || (tools.length ? '' : el.innerText) || '', ...tools].join('\n').trim();
    if (!text) continue;
    lines.push(`## ${role}`);
    lines.push('');
    lines.push(text);
    lines.push('');
  }

  const md = lines.join('\n');
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  a.href = url;
  a.download = `conversation-${stamp}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

dom.btnExport?.addEventListener('click', exportConversation);

// ── Init ─────────────────────────────────────────────────────────────────

connect();
updateUIState();
