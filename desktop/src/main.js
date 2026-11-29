'use strict';
// ──────────────────────────────────────────────────────────────
// ccgadesktop 主进程
//
// 启动顺序（顺序即设计，勿轻易调整）：
//   CDP switch → 单实例锁 → attach/spawn ccgadesktop → 起始页服务
//   → 标签页管理器（含初始标签）→ 主窗口（自适应屏幕）→ 让位注入
//   → CDP 探活 + 过滤代理 → show
//
// 面板：多标签页（浏览器式）；宽度可拖拽持久化；界面可缩放持久化。
// ──────────────────────────────────────────────────────────────
const { app, Menu, Notification, clipboard, dialog, ipcMain, screen, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { ensureServer, killChildTree } = require('./ccgadesktop/server-manager');
const { startStartPageServer } = require('./panel/start-page');
const { createLiveService } = require('./panel/live-service');
const { createTabManager } = require('./panel/panel-tabs');
const { createLiveManager } = require('./panel/live-manager');
const { createToolEventsClient } = require('./panel/tool-events-client');
const { isPreviewableArtifact, isUnderDirectory, isAllowedPreviewPath, defaultPreviewDirs, isArtifactTool } = require('./panel/preview-files');
const { AUMID, createTurnNotifier, ensureToastRegistration } = require('./notify/turn-notifier');
const { createMainWindow, TITLEBAR_THEMES } = require('./window');
const { attachBridge } = require('./bridge/ui-bridge');
const { verifyCdpReady, listPageTargets } = require('./cdp/cdp-verify');
const { startCdpFilterProxy } = require('./cdp/cdp-filter-proxy');

// ── 敏感权限默认拒绝（2026-10-29 加）──
// 背景：Electron 在**没有**权限处理器时会自动放行所有 permission 请求。
// panel-view.js 只对面板标签拒绝了，主窗口 / 起始页 / 各分区 session 都没有兜底 ——
// 结果就是「cc-GAdesktop」会出现在系统的定位访问记录里。
// 这里对所有 session（含 persist:panel 等分区）统一拒绝敏感项，其余保持 Electron 默认。
const DENIED_PERMISSIONS = new Set([
  'geolocation', 'midi', 'midiSysex', 'hid', 'serial', 'usb', 'media', 'display-capture',
]);
function hardenSessionPermissions(s) {
  try {
    s.setPermissionRequestHandler((_wc, permission, callback) => {
      const allow = !DENIED_PERMISSIONS.has(String(permission));
      if (!allow) console.log('[perm] 拒绝 ' + permission);
      callback(allow);
    });
    s.setPermissionCheckHandler((_wc, permission) => !DENIED_PERMISSIONS.has(String(permission)));
  } catch (e) {
    console.log('[perm] 安装权限处理器失败: ' + e.message);
  }
}
app.on('session-created', hardenSessionPermissions);

// ── 以下 switch 必须在 app ready 之前 ──
// 被其它窗口挡住时也保持渲染：面板截图(panel_screenshot)/直播在窗口被遮挡时仍可用。
// 复审修正：原来只在 CDP 开启时才加这个开关 —— 关掉 CDP 后截图会报 "display surface not available"
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// 桌面通知需要固定的 AppUserModelID（配合开始菜单快捷方式，见 notify/turn-notifier.js）
if (process.platform === 'win32') app.setAppUserModelId(AUMID);
const CDP_ENABLED = process.env.CCGADESKTOP_CDP !== '0';
if (CDP_ENABLED) {
  app.commandLine.appendSwitch('remote-debugging-port', String(config.CDP_PORT));
}

const S = {
  host: null,      // { port, spawned, child }
  win: null,
  tabs: null,      // 标签页管理器
  bridge: null,
  startPage: null, // { port, url, server }
  startUrl: null,
  panelVisible: true,
  ratio: config.DEFAULT_RATIO,
  zoom: 1.0,
  live: null,      // 窗口实时直播服务（ffmpeg，起始页服务内）
  liveMgr: null,   // 直播管理器（桌面 + 单窗口，2026-09-23）
  toolEvents: null, // ccgadesktop 原生事件流客户端（自动切换监视器用）
  notifier: null,   // 桌面通知（AI 完成/出错/等你操作，2026-09-24）
  lastPanelOpAt: 0, // 最近一次 AI 调用面板工具的时间（期间不自动切监视器）
  savedTabs: null,     // ② 上次会话的标签（持久化恢复）
  savedActiveIndex: -1,
  shotsDir: 'D:\\ccgadesktop截图', // ⑥ 截图目录（可在 desktop-settings.json 里改 shotsDir）
  quitting: false,
  proxy: null,     // CDP 过滤代理（L3）
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 单实例 ──
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (S.win && !S.win.isDestroyed()) {
      if (S.win.isMinimized()) S.win.restore();
      S.win.focus();
    }
  });
  bootstrap().catch((err) => fatal(err));
}

async function fatal(err) {
  console.error('[main] 启动失败:', err);
  try { dialog.showErrorBox('cc-GAdesktop 启动失败', String((err && err.stack) || err)); } catch {}
  app.quit();
}

// ── 设置持久化（userData/desktop-settings.json：ratio + zoom） ──
function settingsPath() {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}
function loadSettings() {
  try {
    const d = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (typeof d.ratio === 'number' && d.ratio > 0.1 && d.ratio < 0.95) S.ratio = d.ratio;
    if (typeof d.zoom === 'number' && d.zoom >= 0.6 && d.zoom <= 1.6) S.zoom = d.zoom;
    if (Array.isArray(d.tabs)) S.savedTabs = d.tabs.filter((u) => typeof u === 'string').slice(0, 20);
    if (typeof d.activeIndex === 'number') S.savedActiveIndex = d.activeIndex;
  } catch { /* 首次运行无文件，忽略 */ }
}
let saveTimer = null;
// ⑥ 截图目录解析：实时读设置文件 → 环境变量 → 默认 D 盘（避免占 C 盘）
function shotsDirResolved() {
  try {
    const d = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (d && typeof d.shotsDir === 'string' && d.shotsDir.trim()) return d.shotsDir.trim();
  } catch { /* ignore */ }
  return process.env.CCGADESKTOP_SHOTS_DIR || 'D:\\ccgadesktop截图';
}
// ② 标签持久化：把当前标签列表一起写进设置
function settingsPayload() {
  let tabs = S.savedTabs || null;
  let activeIndex = S.savedActiveIndex;
  try {
    if (S.tabs) { const st = S.tabs.getState(); tabs = st.urls; activeIndex = st.activeIndex; }
  } catch { /* ignore */ }
  return { ratio: S.ratio, zoom: S.zoom, tabs, activeIndex, shotsDir: S.shotsDir };
}
function saveSettingsDebounced() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(settingsPath(), JSON.stringify(settingsPayload(), null, 2)); } catch { /* ignore */ }
  }, 400);
}
function saveSettingsNow() {
  try { fs.writeFileSync(settingsPath(), JSON.stringify(settingsPayload(), null, 2)); } catch { /* ignore */ }
}
function applyZoom() {
  if (!S.win || S.win.isDestroyed()) return;
  try { S.win.webContents.setZoomFactor(S.zoom); } catch { /* ignore */ }
  relayout(); // 让位宽度以 CSS px 表示，缩放变化后需重算
}
function stepZoom(delta) {
  S.zoom = Math.round(Math.min(Math.max(S.zoom + delta, 0.6), 1.6) * 100) / 100;
  applyZoom();
  saveSettingsDebounced();
}

// ── 面板控制 API（原生浏览工具的桌面侧；由起始页服务 /panel/* 调用）──────
const PANEL_SNAPSHOT_JS = `(() => {
  const txt = (el) => String((el.innerText || el.value || el.getAttribute('aria-label') || el.title || '')).replace(/\\s+/g, ' ').trim().slice(0, 120);
  const sel = (el) => {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && parts.length < 5) {
      let s = n.tagName.toLowerCase();
      if (n.id) { s += '#' + n.id; parts.unshift(s); break; }
      const cls = (typeof n.className === 'string' ? n.className : '').split(/\\s+/).filter(Boolean)[0];
      if (cls) s += '.' + cls;
      parts.unshift(s);
      n = n.parentElement;
    }
    return parts.join(' > ');
  };
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const els = [];
  document.querySelectorAll('a,button,input,textarea,select,[role="button"],[onclick]').forEach((el) => {
    if (els.length >= 120 || !vis(el)) return;
    els.push(el.tagName.toLowerCase() + ' | ' + sel(el) + ' | ' + txt(el));
  });
  const body = document.body ? document.body.innerText.replace(/\\n{2,}/g, '\\n').slice(0, 3000) : '';
  return JSON.stringify({ url: location.href, title: document.title, text: body, elements: els });
})()`;

// 面板工具（mcp__panel__*）自己就在操作面板：
//   · 不参与"工具 → 视图"路由，也不触发"切到监视器"（否则会把 AI 正在看的网页盖住，截图拍到监视器）
//   · 操作类调用（截图/快照/点击/填表/执行JS）若前台是我们自己的本地页（监视器/直播/起始页），
//     先切到 AI 在看的外部网页标签（优先 key=ai-web，否则最右边的外部网页）再操作
const PANEL_TOOL_RE = /^mcp__panel__/;
const PANEL_QUIET_MS = 5000; // 刚用过面板工具的这段时间内，不自动切监视器（防事件晚到的竞态）

const panelApi = {
  active() {
    try { return S.tabs && S.tabs.activeWc ? S.tabs.activeWc() : null; } catch { return null; }
  },
  touch() { S.lastPanelOpAt = Date.now(); },
  // 返回 AI 应该操作的标签：前台是本地页（监视器/直播/起始页）且有外部网页标签 → 切过去（用户也能看到 AI 在操作哪个页面）
  async target() {
    this.touch();
    try {
      const before = S.tabs && S.tabs.activeWc ? S.tabs.activeWc() : null;
      const id = S.tabs && S.tabs.focusAiWeb ? S.tabs.focusAiWeb() : null;
      if (id != null && S.tabs.activeWc() !== before) {
        await new Promise((r) => setTimeout(r, 250)); // 等视图挂上并完成一次绘制，截图才不是空白
      }
    } catch { /* ignore */ }
    return this.active();
  },
  async info() {
    this.touch();
    const wc = this.active();
    let url = '', title = '';
    try { url = wc ? wc.getURL() : ''; title = wc ? wc.getTitle() : ''; } catch { /* ignore */ }
    let tabs = [];
    // 复审修正：原来只列 http(s) 标签（file:// 的监视器/直播页被漏掉，AI 看到的标签列表与实际不符）
    try { tabs = S.tabs && S.tabs.listAll ? S.tabs.listAll().map((t) => ({ title: t.title, url: t.url, active: t.active })) : []; } catch { /* ignore */ }
    return { ok: true, url, title, tabs };
  },
  async navigate(url) {
    this.touch();
    const u = String(url || '');
    if (!/^https?:|^file:/i.test(u)) return { ok: false, error: '只允许 http/https/file URL' };
    ensurePanelVisible(); // 面板工具打开网页时，面板收起也自动展开
    // 当前标签是 AI 自动打开的监视器/直播页 → 不覆盖它，改用"AI 在看的网页"标签
    //   （重启恢复的标签不带 key → 再按 URL 认一次监视器/直播页）
    const key = S.tabs && S.tabs.activeKey ? S.tabs.activeKey() : '';
    const curUrl = S.tabs && S.tabs.activeUrl ? S.tabs.activeUrl() : '';
    const isAutoPage = /action-monitor\.html|window-live\.html|\/live\.html/.test(curUrl);
    if ((key && key !== 'ai-web') || isAutoPage) {
      try { S.tabs.create(u, { key: 'ai-web', activate: true }); } catch (e) { return { ok: false, error: '打开标签失败: ' + e.message }; }
      const wc2 = this.active();
      if (!wc2) return { ok: false, error: '面板里没有活动标签页' };
      await new Promise((r) => {
        const done = () => { clearTimeout(t); wc2.removeListener('did-stop-loading', done); r(); };
        const t = setTimeout(done, 20000);
        wc2.on('did-stop-loading', done);
      });
      await new Promise((r) => setTimeout(r, 300)); // 失败时友好错误页随后接管，稍等再判断
      let cur = '';
      try { cur = wc2.getURL(); } catch { /* ignore */ }
      if (cur.startsWith('data:')) return { ok: false, error: `页面无法访问（网络错误），面板已显示友好错误页。目标: ${u}` };
      return { ok: true, url: cur || u };
    }
    const wc = this.active();
    if (!wc) return { ok: false, error: '面板里没有活动标签页' };
    try {
      await wc.loadURL(u);
    } catch (e) {
      // -3/ERR_ABORTED 常由"友好错误页接管"引起，此时真实原因是网络错误 —— 看最终状态更准
      await new Promise((r) => setTimeout(r, 300));
      let cur = '';
      try { cur = wc.getURL(); } catch { /* ignore */ }
      if (cur.startsWith('data:')) return { ok: false, error: `页面无法访问（网络错误），面板已显示友好错误页。目标: ${u}` };
      if (cur && cur !== 'about:blank' && !cur.startsWith('data:')) return { ok: true, url: cur, note: '导航被中断但当前页面已就绪' };
      return { ok: false, error: '导航失败: ' + e.message };
    }
    return { ok: true, url: u };
  },
  async snapshot() {
    const wc = await this.target();
    if (!wc) return { ok: false, error: '面板里没有活动标签页' };
    const raw = await wc.executeJavaScript(PANEL_SNAPSHOT_JS, true);
    try { return { ok: true, ...JSON.parse(raw) }; } catch { return { ok: true, raw: String(raw).slice(0, 8000) }; }
  },
  async click(selector) {
    const wc = await this.target();
    if (!wc || !selector) return { ok: false, error: '缺少 selector' };
    const js = `(() => { const el = document.querySelector(${JSON.stringify(String(selector))}); if (!el) return 'not-found'; el.scrollIntoView({ block: 'center' }); el.click(); return 'clicked ' + el.tagName + ' ' + String(el.innerText || el.value || '').slice(0, 60); })()`;
    return { ok: true, result: await wc.executeJavaScript(js, true) };
  },
  async fill(selector, value) {
    const wc = await this.target();
    if (!wc || !selector) return { ok: false, error: '缺少 selector' };
    const js = `(() => { const el = document.querySelector(${JSON.stringify(String(selector))}); if (!el) return 'not-found'; el.focus(); el.value = ${JSON.stringify(String(value == null ? '' : value))}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return 'filled: ' + String(el.value || '').slice(0, 60); })()`;
    return { ok: true, result: await wc.executeJavaScript(js, true) };
  },
  async evalJs(code) {
    const wc = await this.target();
    if (!wc || !code) return { ok: false, error: '缺少 code' };
    const js = `(() => { try { const r = (0, eval)(${JSON.stringify(String(code))}); return JSON.stringify(r === undefined ? null : r).slice(0, 8000); } catch (e) { return 'ERR: ' + (e && e.message); } })()`;
    return { ok: true, result: await wc.executeJavaScript(js, true) };
  },
  async screenshot() {
    const wc = await this.target();
    if (!wc) return { ok: false, error: '面板里没有活动标签页' };
    const img = await wc.capturePage();
    const dir = shotsDirResolved();
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `panel-${Date.now()}.png`);
    fs.writeFileSync(f, img.toPNG());
    return { ok: true, path: f, hint: '可用 Read 工具查看这张 PNG' };
  },
};

// ── 工具 → 视图 自动路由（让用户实时看到"AI 正在操作哪个软件"）────────
// 复审修正（2026-09-23 晚）：
//   · Blender 用 proc:blender.exe 进程匹配（原来按标题子串 "Blender"：会抓到隐藏窗口，
//     工作目录含 blender 时还会抓到本应用自己的窗口 —— 画中画死循环）
//   · 面板忙（用户在看网页）→ 后台开直播标签 + 提示（每分钟最多一次），不抢前台
//   · 桌面流：防并发重复起流、复用前检查流是否还活着、不再被 /live/start 强行开标签
//   · 自动起的流：AI 5 分钟没再操作该软件 → 自动停止抓取（省 CPU）
const LIVE_IDLE_STOP_MS = 5 * 60 * 1000;
const BLENDER_TARGET = 'proc:blender.exe';
const autoLive = {
  blender: { lastTs: 0 },
  desktop: { lastTs: 0, id: '', url: '', pending: null },
};
let lastBusyToastAt = 0;

function panelIsIdle() {
  const cur = S.tabs && S.tabs.activeUrl ? S.tabs.activeUrl() : '';
  // AI 自动打开的标签（监视器/直播/"AI 在看的网页"，都带 key）也算空闲：可被下一个 AI 视图接管
  const key = S.tabs && S.tabs.activeKey ? S.tabs.activeKey() : '';
  return !cur || !!key || /panel-start/.test(cur) || /action-monitor\.html/.test(cur)
    || /window-live\.html/.test(cur) || /\/live\.html/.test(cur);
}
// 监视器只在"起始页/监视器本身"时自动切过去（正在看直播或网页都不打扰）
function panelIsIdleForMonitor() {
  const cur = S.tabs && S.tabs.activeUrl ? S.tabs.activeUrl() : '';
  return !cur || /panel-start/.test(cur) || /action-monitor\.html/.test(cur);
}
// AI 操作监视器（由本地服务以 http 提供：ccgadesktop 事件流只对本机 http 页放行跨域，file:// 页的 Origin 是 null）
function monitorUrl() {
  return `http://127.0.0.1:${S.startPage ? S.startPage.port : config.START_PAGE_PORT}/action-monitor.html?api=${S.host ? S.host.port : 3000}`;
}

function ensurePanelVisible() {
  if (!S.panelVisible) {
    try { togglePanel(true); } catch { /* ignore */ }
  }
}

function showLiveView(url, key, label) {
  if (!S.tabs || !url) return;
  const idle = panelIsIdle();
  S.tabs.create(url, { key, activate: idle }); // 同 key 复用同一个标签
  if (!idle && Date.now() - lastBusyToastAt > 60000) {
    lastBusyToastAt = Date.now();
    S.tabs.setStatus({ msg: `AI 正在操作 ${label}（已在后台标签实时直播，点它即可查看）` });
  }
}

function ensureLiveView(kind) {
  if (!S.liveMgr || !S.tabs) return;
  try {
    if (kind === 'blender') {
      autoLive.blender.lastTs = Date.now();
      const url = S.liveMgr.startWindow(BLENDER_TARGET, { interval: 1.0, width: 1100, name: 'Blender' }); // 同目标自动复用
      if (url) showLiveView(url, 'live:blender', 'Blender');
      return;
    }
    if (kind === 'desktop') {
      const d = autoLive.desktop;
      d.lastTs = Date.now();
      if (d.url && d.id && S.live && S.live.has(d.id)) { showLiveView(d.url, 'live:desktop', '桌面'); return; }
      if (d.pending) return; // 正在起流：同一批并发事件不重复起 ffmpeg
      d.pending = S.liveMgr.startDesktop({ width: 1600, fps: 15, open: false })
        .then((r) => {
          if (!r || !r.url) return;
          d.url = r.url; d.id = r.id;
          showLiveView(r.url, 'live:desktop', '桌面');
        })
        .catch(() => { /* ignore */ })
        .finally(() => { d.pending = null; });
    }
  } catch { /* ignore */ }
}

// AI 通过 API 看的网站（GitHub MCP / WebFetch / Tavily / 搜索…）→ 在面板"AI 在看的网页"标签打开对应真实网页。
// 同一个标签复用（key），300ms 防抖：一串 API 调用只加载最后一个页面。
let webViewTimer = null;
function showWebView(url) {
  if (!S.tabs || !/^https?:\/\//i.test(String(url || ''))) return;
  ensurePanelVisible(); // AI 打开网页时，面板收起也自动展开
  clearTimeout(webViewTimer);
  webViewTimer = setTimeout(() => {
    try { showLiveView(url, 'ai-web', '网页'); } catch { /* ignore */ }
  }, 300);
}

function showArtifactPreview(filePath) {
  // 面板截图（panel_screenshot）本身不是 AI 产物，别让它把预览标签顶掉。
  if (isUnderDirectory(filePath, shotsDirResolved())) return;
  // 与预览服务同一套白名单：不在允许目录里的路径不自动开标签（也挡住误识别的 URL 尾巴）。
  if (!isAllowedPreviewPath(filePath, defaultPreviewDirs())) return;
  if (!S.tabs || !S.startPage || !isPreviewableArtifact(filePath)) return;
  ensurePanelVisible(); // 生成图片时，面板收起也自动展开
  try {
    const url = `http://127.0.0.1:${S.startPage.port}/artifact-view.html?path=${encodeURIComponent(filePath)}`;
    S.tabs.create(url, { key: 'artifact-preview', activate: true });
  } catch { /* ignore */ }
}

function routeToolToView(ev) {
  const t = String((ev && ev.tool) || '');
  if (PANEL_TOOL_RE.test(t)) { S.lastPanelOpAt = Date.now(); return; }              // 面板工具 → 不切视图（它自己在操作面板）
  if (/blender/i.test(t)) return ensureLiveView('blender');                          // Blender MCP → Blender 实时画面
  if (/windows-desktop|desktop-automation/i.test(t)) return ensureLiveView('desktop'); // 桌面自动化 → 全屏实时
  if (ev && ev.webUrl) return showWebView(ev.webUrl);                                 // API 看网站 → 面板打开真实网页
  // 只有生成/导出/渲染类工具才自动预览（如 codex-image）；Get-ChildItem 这类命令输出只列了路径，不抢面板。
  if (ev && ev.phase === 'end' && ev.ok !== false && ev.artifactPath && isArtifactTool(ev.tool)) {
    return showArtifactPreview(ev.artifactPath);
  }
  // 其它工具（读写文件/命令）→ 交给"操作监视器"的 burst 逻辑
}

function reapIdleAutoLive() {
  const now = Date.now();
  if (autoLive.blender.lastTs && now - autoLive.blender.lastTs > LIVE_IDLE_STOP_MS) {
    autoLive.blender.lastTs = 0;
    try { S.liveMgr && S.liveMgr.stopTarget(BLENDER_TARGET); } catch { /* ignore */ }
    console.log('[route] Blender 已 5 分钟无 AI 操作 → 停止抓帧');
  }
  const d = autoLive.desktop;
  if (d.lastTs && now - d.lastTs > LIVE_IDLE_STOP_MS) {
    d.lastTs = 0;
    try { if (d.id && S.live) S.live.stop(d.id); } catch { /* ignore */ }
    d.id = ''; d.url = '';
    console.log('[route] 桌面自动化已 5 分钟无 AI 操作 → 停止桌面直播');
  }
}

async function bootstrap() {
  await app.whenReady();
  loadSettings();
  // 默认 session 可能在监听 session-created 之前就建好了，这里补一次
  hardenSessionPermissions(session.defaultSession);

  // 1) ccgadesktop 服务（attach 优先，否则 spawn host）
  S.host = await ensureServer();
  console.log(`[main] ccgadesktop ${S.host.spawned ? '已启动(spawn)' : '已附着(attach)'} → 端口 ${S.host.port}`);

  // 2) 面板本地服务（起始页/标签栏/实时画面 + 控制端点）
  S.live = createLiveService({ log: (m) => console.log('[live] ' + m) });
  S.startPage = await startStartPageServer({
    panel: panelApi, // 原生浏览工具的桌面侧实现
    // 预览页「在文件夹中显示」按钮：只对白名单路径开放（start-page 内已校验）
    reveal: (filePath) => { try { shell.showItemInFolder(filePath); } catch { /* ignore */ } },
    // /tabs/open、/live/start(open=true) 打开的标签：完整 URL 相同则复用
    onOpenTab: (u) => {
      try {
        if (!S.tabs) return;
        // 兼容旧钩子（cc-switch 通用配置里仍可能带着 action-logger）：file:// 版监视器 → 统一到 http 版，
        // 同 key 只保留一个；面板忙时不抢
        if (/action-monitor\.html/.test(String(u || ''))) {
          if (panelIsIdleForMonitor()) S.tabs.create(monitorUrl(), { key: 'monitor' });
          return;
        }
        S.tabs.create(u);
      } catch { /* ignore */ }
    },
    live: S.live,
    log: (m) => console.log('[local] ' + m),
  });
  S.startUrl = S.startPage.url;
  console.log(`[main] 起始页服务 → ${S.startUrl}`);

  // 2.5) 直播管理器（④ 桌面/单窗口；供 tabbar「直播」按钮 + 工具→视图路由使用）
  //      帧文件放 D 盘（原来放 userData 的 live-frames 目录且从未创建 → 抓帧必失败）
  S.liveMgr = createLiveManager({
    startPagePort: S.startPage.port,
    pythonPath: process.env.CCGADESKTOP_PYTHON || 'python',
    scriptPath: path.join(__dirname, '..', 'scripts', 'window-live.py'),
    viewerPath: path.join(__dirname, 'panel', 'window-live.html'),
    outDir: process.env.CCGADESKTOP_LIVE_DIR || path.join(__dirname, '..', '.live-frames'),
    log: (m) => console.log('[liveMgr] ' + m),
  });
  setInterval(reapIdleAutoLive, 30000); // 自动起的直播：AI 空闲 5 分钟自动停

  // 2.5) 桌面通知：AI 完成长任务 / 出错 / 等你批准或回答时，窗口不在前台就弹通知 + 任务栏闪烁
  // 测试实例（关闭通知）绝不能改写真实的开始菜单快捷方式
  if (process.env.CCGADESKTOP_NOTIFY !== '0') ensureToastRegistration({
    app, shell,
    appDir: path.join(__dirname, '..'),
    iconPath: path.join(__dirname, '..', 'assets', 'claude-official.ico'),
    log: (m) => console.log('[notify] ' + m),
  });
  S.notifier = createTurnNotifier({
    getWin: () => S.win,
    Notification,
    log: (m) => console.log('[notify] ' + m),
  });

  // 2.6) AI 开始新一轮工作时 → 自动把面板切到"AI 操作监视器"（软件自己判断，不依赖钩子）
  S.toolEvents = createToolEventsClient({
    port: S.host.port,
    log: (m) => console.log('[tool-events] ' + m),
    onTurn: (ev) => { try { S.notifier && S.notifier.onTurn(ev); } catch { /* ignore */ } },
    // 每个工具事件都过一遍"工具 → 视图"路由（Blender 工具 → Blender 实时画面等）
    onEvent: (ev) => { try { routeToolToView(ev); } catch { /* ignore */ } },
    onBurstStart: (ev) => {
      try {
        // AI 这一轮一上来就在操作面板（或刚用过面板工具）→ 不切监视器，免得盖住它正在看/截图的网页
        //   但监视器标签要保证存在（后台打开），用户随时能点过去看
        if (PANEL_TOOL_RE.test(String((ev && ev.tool) || '')) || Date.now() - (S.lastPanelOpAt || 0) < PANEL_QUIET_MS) {
          S.tabs.create(monitorUrl(), { key: 'monitor', activate: false });
          console.log('[tool-events] AI 开始工作（在操作面板）→ 监视器仅在后台保证存在，不切换');
          return;
        }
        if (panelIsIdleForMonitor()) {
          S.tabs.create(monitorUrl(), { key: 'monitor' }); // 同 key 只保留一个监视器标签
          console.log('[tool-events] AI 开始工作 → 面板已自动切到操作监视器');
        } else {
          // 用户正在面板里看别的东西（网页/直播）→ 不打扰：监视器在后台保证存在 + 提示
          //   （原来只提示"点监视器标签"，但标签可能根本不存在）
          S.tabs.create(monitorUrl(), { key: 'monitor', activate: false });
          S.tabs.setStatus({ msg: 'AI 开始工作了（点「AI 操作监视器」标签可实时查看）' });
          console.log('[tool-events] AI 开始工作 → 面板正忙，监视器后台就绪，仅提示不切换');
        }
      } catch { /* ignore */ }
    },
  });

  // 3) 标签页管理器（视图先建；窗口创建后 attachTo）
  S.tabs = createTabManager({
    startUrl: S.startUrl,
    tabbarUrl: `http://127.0.0.1:${S.startPage.port}/tabbar`,
    getWin: () => S.win,
    isQuitting: () => S.quitting,
    onExternalNav: () => { if (!S.panelVisible) togglePanel(true); }, // AI 一开跑就亮面板
    log: (m) => console.log('[tabs] ' + m),
    restoreUrls: S.savedTabs || [],          // ② 恢复上次标签
    restoreActiveIndex: S.savedActiveIndex,
    shotsDir: S.shotsDir,                     // ⑥ 截图目录（默认 D 盘，见 shotsDirResolved）
    getShotsDir: () => shotsDirResolved(),   // 每次截图时实时解析（改设置无需重启）
    status: { cdp: CDP_ENABLED ? 'starting' : 'down' },               // ⑦ 状态点
  });

  // ② 标签状态定时兜底保存：强制结束进程会跳过 will-quit，靠这个保证标签不丢
  setInterval(() => { try { saveSettingsDebounced(); } catch { /* ignore */ } }, 20000);
  ['tabs:new', 'tabs:close', 'tabs:move'].forEach((ch) =>
    ipcMain.on(ch, () => { try { saveSettingsDebounced(); } catch { /* ignore */ } })
  );

  // 4) 主窗口（自适应屏幕），小屏自动最大化
  S.win = createMainWindow(S.host.port);
  wireWindow(S.win);
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    if (wa.width <= 1800) S.win.maximize(); // 屏幕不算特别宽时默认吃满，给双栏更多空间
  } catch { /* ignore */ }
  applyZoom();

  // 5) 让位注入（必须在 did-finish-load 之前注册监听）
  S.bridge = attachBridge(S.win, currentPanelPx, () => Math.round((config.TITLEBAR_H / (S.zoom || 1)) * 100) / 100);
  await waitUiReady(S.win);

  // 6) CDP 探活 + 过滤代理（隐藏 UI 与标签栏，只对 MCP 暴露内容页面）
  if (CDP_ENABLED) {
    // ⑦ 自愈：启动瞬间端口可能尚未就绪（或被上一实例占着），最多重试 5 次
    let ready = await verifyCdpReady();
    for (let i = 0; i < 5 && !ready.ok; i++) {
      await sleep(1200);
      ready = await verifyCdpReady();
      if (ready.ok) console.log(`[main] CDP 探活第 ${i + 1} 次重试成功`);
    }
    if (ready.ok) {
      if (S.tabs) S.tabs.setStatus({ cdp: 'ok' });
      console.log(`[main] CDP 就绪 → 127.0.0.1:${config.CDP_PORT}（${ready.browser}）`);
      await sleep(400);
      await logCdpTargets();
      // 端口被别的实例占了（多开/残留）→ 只警告，不能让主进程崩（原来会弹 "A JavaScript error occurred in the main process"）
      try {
        S.proxy = await startCdpFilterProxy({
          listenPort: config.CDP_PROXY_PORT,
          upstreamHttpBase: `http://127.0.0.1:${config.CDP_PORT}`,
          uiOrigin: `http://localhost:${S.host.port}`,
          hiddenExtra: [`http://127.0.0.1:${S.startPage.port}/tabbar`],
          onClientConnect: () => { try { S.tabs && S.tabs.markTurnFresh(); } catch { /* ignore */ } },
          log: (m) => console.log('[cdp-proxy] ' + m),
        });
        console.log(`[main] CDP 过滤代理 → 127.0.0.1:${config.CDP_PROXY_PORT}（对 MCP 只暴露面板内容页）`);
      } catch (err) {
        console.warn(`[main][warn] CDP 过滤代理启动失败（端口 ${config.CDP_PROXY_PORT} 被占用？）: ${err && err.message}`);
      }
    } else {
      console.warn(`[main][warn] CDP 不可用（端口 ${config.CDP_PORT} 可能被占用）: ${ready.error}`);
      if (S.tabs) S.tabs.setStatus({ cdp: 'down', msg: 'AI 驱动通道(CDP)不可用：重启应用可恢复（标签栏红点）' });
    }
  }

  // 7) 计算布局并显示
  relayout();
  S.win.show();
  buildMenu();
  console.log('[main] 启动完成');
}

// ── IPC：渲染层（拖拽条/按钮/标签栏）→ 主进程 ──
ipcMain.on('panel:set-width', (_e, px) => {
  if (!S.win || S.win.isDestroyed()) return;
  const n = Number(px);
  const W = S.win.getContentBounds().width;
  if (!Number.isFinite(n) || W <= 0) return;
  const dip = n * S.zoom; // 页面传来的是 CSS px（受缩放影响），换算回 DIP
  S.ratio = Math.min(Math.max(dip / W, 0.15), 0.9);
  S.panelVisible = true; // 拖拽即视为要显示
  relayout();
  saveSettingsDebounced();
});
ipcMain.on('panel:toggle', () => togglePanel());
// 窗口条：系统菜单栏隐藏了，“视图”“面板”从这里弹出同一份菜单
ipcMain.handle('menu:popup', (_e, index, x) => {
  const item = Menu.getApplicationMenu()?.items[Number(index)];
  if (!item?.submenu || !S.win || S.win.isDestroyed()) return false;
  item.submenu.popup({ window: S.win, x: Math.round((Number(x) || 0) * (S.zoom || 1)), y: config.TITLEBAR_H });
  return true;
});
let overlayTheme = 'dark';
ipcMain.on('titlebar:theme', (_e, dark) => {
  overlayTheme = dark ? 'dark' : 'light';
  try { S.win && !S.win.isDestroyed() && S.win.setTitleBarOverlay(TITLEBAR_THEMES[overlayTheme]); } catch { /* ignore */ }
});
ipcMain.handle('titlebar:get-theme', () => overlayTheme);
ipcMain.handle('layout:get', () => {
  if (!S.win || S.win.isDestroyed()) return null;
  const { panelBounds } = layoutTargets();
  return { panelY: panelBounds.y, panelH: panelBounds.height, titlebar: config.TITLEBAR_H, contentH: S.win.getContentBounds().height };
});
ipcMain.on('zoom:step', (_e, d) => stepZoom(Number(d) || 0));
ipcMain.handle('panel:get-width', () => currentPanelPx());

// ── IPC：标签栏 → 主进程 ──
ipcMain.on('tabs:select', (_e, id) => { try { S.tabs && S.tabs.select(Number(id)); } catch { /* ignore */ } });
ipcMain.on('tabs:close', (_e, id) => { try { S.tabs && S.tabs.close(Number(id)); } catch { /* ignore */ } });
ipcMain.on('tabs:new', () => { try { S.tabs && S.tabs.create(S.startUrl, { dedupe: false }); } catch { /* ignore */ } });
ipcMain.on('tabs:nav', (_e, action) => {
  const wc = S.tabs && S.tabs.activeWc();
  if (!wc) return;
  try {
    const nh = wc.navigationHistory;
    if (action === 'back') {
      if (nh && nh.canGoBack()) nh.goBack();
      else if (wc.canGoBack && wc.canGoBack()) wc.goBack();
    } else if (action === 'forward') {
      if (nh && nh.canGoForward()) nh.goForward();
      else if (wc.canGoForward && wc.canGoForward()) wc.goForward();
    } else if (action === 'reload') {
      wc.reload();
    }
  } catch { /* ignore */ }
});

// ③ 标签拖拽重排
ipcMain.on('tabs:move', (_e, data) => {
  try { S.tabs && S.tabs.moveTab(Number(data && data.id), Number(data && data.to)); } catch { /* ignore */ }
});

// ⑥ 截图当前标签（tabbar 📷）
ipcMain.handle('panel:screenshot', async () => {
  try { return S.tabs ? await S.tabs.screenshotActive() : { ok: false, error: '标签管理器未就绪' }; }
  catch (err) { return { ok: false, error: err.message }; }
});

// ④ 直播：窗口列表 / 启动桌面 / 启动单窗口 / 停止全部
ipcMain.handle('live:windows', async () => {
  try { return S.liveMgr ? await S.liveMgr.listWindows() : []; } catch { return []; }
});
ipcMain.on('live:desktop', async () => {
  try {
    const r = await S.liveMgr.startDesktop({ width: 1920, fps: 30, open: false });
    if (r.url && S.tabs) { S.tabs.create(r.url); S.tabs.setStatus({ msg: '桌面直播已启动（可在面板标签中查看；关掉标签 1 分钟后自动停止）' }); }
    else if (S.tabs) S.tabs.setStatus({ msg: '桌面直播启动失败（看主进程日志）' });
  } catch (err) { console.error('[main] live:desktop 失败:', err.message); }
});
ipcMain.on('live:window', (_e, title) => {
  try {
    const url = S.liveMgr && S.liveMgr.startWindow(String(title || ''));
    if (url && S.tabs) { S.tabs.create(url); }
  } catch (err) { console.error('[main] live:window 失败:', err.message); }
});
ipcMain.on('live:stop-all', () => {
  let n = 0;
  try { if (S.liveMgr) n += S.liveMgr.stopAll(); } catch { /* ignore */ }
  try { if (S.live) S.live.stopAll(); } catch { /* ignore */ }
  autoLive.blender.lastTs = 0;
  Object.assign(autoLive.desktop, { lastTs: 0, id: '', url: '' });
  try { S.tabs && S.tabs.setStatus({ msg: `已停止 ${n} 路窗口直播（桌面流也已请求停止）` }); } catch { /* ignore */ }
});

// ⑧ 聊天里点链接 → 面板新标签打开
ipcMain.on('panel:open-url', (_e, url) => {
  try {
    if (/^https?:/i.test(String(url || ''))) S.tabs && S.tabs.create(String(url));
  } catch { /* ignore */ }
});

// ── 窗口 ──
function wireWindow(win) {
  ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((ev) =>
    win.on(ev, () => relayout())
  );
  win.on('closed', () => { if (S.win === win) S.win = null; });
  win.on('focus', () => { try { win.flashFrame(false); } catch { /* ignore */ } }); // 回到窗口 → 停止任务栏闪烁
  win.webContents.on('did-finish-load', () => applyZoom()); // 页面导航后重施缩放
  if (S.tabs) S.tabs.attachTo(win);
}

function waitUiReady(win) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    win.webContents.once('did-finish-load', finish);
    setTimeout(finish, 8000);
  });
}

// ── 布局（DIP：与 View.setBounds 同单位，不乘 scaleFactor） ──
function layoutTargets() {
  const b = S.win.getContentBounds();
  const W = b.width, H = b.height;
  let w = 0;
  if (S.panelVisible) {
    const maxByChat = Math.max(config.PANEL_MIN_W, W - config.SIDEBAR_W - config.MAIN_MIN_W);
    const maxW = Math.min(Math.round(W * 0.85), maxByChat);
    w = Math.round(Math.min(Math.max(S.ratio * W, config.PANEL_MIN_W), maxW));
  }
  const top = config.TITLEBAR_H; // 面板从窗口条下面开始
  return { panelBounds: { x: Math.round(W - w), y: top, width: w, height: Math.max(0, H - top) }, cssWidth: w };
}

function currentPanelPx() {
  if (!S.win || S.win.isDestroyed()) return 0;
  // 页面侧是 CSS px（受缩放影响）：css = dip / zoom
  return Math.round(layoutTargets().cssWidth / (S.zoom || 1));
}

function relayout() {
  if (!S.win || S.win.isDestroyed() || !S.tabs) return;
  try {
    const { panelBounds, cssWidth } = layoutTargets();
    S.tabs.layout(panelBounds, cssWidth > 0);
    if (S.bridge) S.bridge.setVar(Math.round(cssWidth / (S.zoom || 1)));
  } catch (err) {
    console.error('[main] relayout 异常:', err.message);
  }
}

function togglePanel(force) {
  S.panelVisible = force === undefined ? !S.panelVisible : !!force;
  relayout();
}

// ── CDP 目标枚举（诊断日志；排序无关紧要——代理会把 UI/标签栏藏起来） ──
async function logCdpTargets() {
  try {
    const pages = await listPageTargets();
    console.log(
      '[cdp] page targets: ' + pages.map((p, i) => `${i}=${p.title || '(无标题)'} <${p.url}>`).join(' | ')
    );
  } catch (err) {
    console.warn('[cdp] 目标枚举失败:', err.message);
  }
}

// ── 菜单 ──
function buildMenu() {
  const template = [
    {
      label: '视图',
      submenu: [
        { label: '切换浏览面板', accelerator: 'CommandOrControl+Alt+B', click: () => togglePanel() },
        { label: '恢复面板默认宽度', click: () => { S.ratio = config.DEFAULT_RATIO; relayout(); saveSettingsDebounced(); } },
        { type: 'separator' },
        { label: '放大界面', accelerator: 'CommandOrControl+=', click: () => stepZoom(0.1) },
        { label: '缩小界面', accelerator: 'CommandOrControl+-', click: () => stepZoom(-0.1) },
        { label: '重置界面缩放', accelerator: 'CommandOrControl+0', click: () => { S.zoom = 1.0; applyZoom(); saveSettingsDebounced(); } },
        {
          label: '重载界面',
          accelerator: 'CommandOrControl+R',
          click: () => { if (S.win && !S.win.isDestroyed()) S.win.webContents.reloadIgnoringCache(); },
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '面板',
      submenu: [
        { label: '新建标签页', accelerator: 'CommandOrControl+T', click: () => { try { S.tabs && S.tabs.create(S.startUrl, { dedupe: false }); } catch { /* ignore */ } } },
        { label: '关闭当前标签页', accelerator: 'CommandOrControl+W', click: () => { try { S.tabs && S.tabs.closeActive(); } catch { /* ignore */ } } },
        // ③ 标签切换/重开
        { label: '下一个标签页', accelerator: 'Control+Tab', click: () => { try { S.tabs && S.tabs.selectNext(1); } catch { /* ignore */ } } },
        { label: '上一个标签页', accelerator: 'Control+Shift+Tab', click: () => { try { S.tabs && S.tabs.selectNext(-1); } catch { /* ignore */ } } },
        { label: '重开刚关闭的标签页', accelerator: 'CommandOrControl+Shift+T', click: () => { try { S.tabs && S.tabs.reopenLast(); } catch { /* ignore */ } } },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
          label: `切换到第 ${n} 个标签页`, accelerator: `CommandOrControl+${n}`,
          click: () => { try { S.tabs && S.tabs.selectIndex(n - 1); } catch { /* ignore */ } },
        })),
        { type: 'separator' },
        // ⑥ 截图
        { label: '截图当前标签（存到 D:\\ccgadesktop截图）', accelerator: 'CommandOrControl+Shift+S', click: async () => { try { const r = await S.tabs.screenshotActive(); console.log('[shot]', JSON.stringify(r)); } catch { /* ignore */ } } },
        // ④ 直播
        { label: '直播：整个桌面（1080p30）', click: async () => { try { const r = await S.liveMgr.startDesktop({ width: 1920, fps: 30, open: false }); if (r.url) S.tabs.create(r.url); } catch { /* ignore */ } } },
        { label: '直播：停止全部', click: () => { try { S.liveMgr && S.liveMgr.stopAll(); } catch { /* ignore */ } try { S.live && S.live.stopAll(); } catch { /* ignore */ } autoLive.blender.lastTs = 0; Object.assign(autoLive.desktop, { lastTs: 0, id: '', url: '' }); } },
        { type: 'separator' },
        { label: '把面板提示词填入输入框', click: () => injectPanelPrompt() },
        { label: '复制面板提示词', click: () => clipboard.writeText(config.PANEL_PROMPT) },
        { label: '当前标签回到起始页', click: () => { try { const wc = S.tabs && S.tabs.activeWc(); wc && wc.loadURL(S.startUrl).catch(() => {}); } catch { /* ignore */ } } },
        { label: '面板开发者工具', click: () => { try { const wc = S.tabs && S.tabs.activeWc(); wc && wc.openDevTools({ mode: 'detach' }); } catch { /* ignore */ } } },
        { label: 'CDP 状态', click: () => showCdpStatus() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 零文件修改地"教会 Claude 认面板"：把约定模板填进 ccgadesktop 的输入框
function injectPanelPrompt() {
  if (!S.win || S.win.isDestroyed()) return;
  const js = `(() => {
    const t = document.getElementById('user-input');
    if (!t) return false;
    t.value = ${JSON.stringify(config.PANEL_PROMPT)};
    t.dispatchEvent(new InputEvent('input', { bubbles: true }));
    t.focus();
    return true;
  })()`;
  S.win.webContents.executeJavaScript(js, true).catch(() => {});
}

async function showCdpStatus() {
  try {
    const pages = await listPageTargets();
    const lines = pages.map((p, i) => `${i}. [${p.title || '无标题'}] ${p.url}`).join('\n');
    dialog.showMessageBox(S.win, {
      type: 'info',
      title: 'CDP 状态',
      message: `remote-debugging-port = ${config.CDP_PORT}（过滤代理 ${config.CDP_PROXY_PORT}）\n面板标签数：${S.tabs ? S.tabs.count() : 0}\n共 ${pages.length} 个页面目标：`,
      detail: lines || '(无)',
    });
  } catch (err) {
    dialog.showMessageBox(S.win, { type: 'warning', title: 'CDP 状态', message: `不可用: ${err.message}` });
  }
}

// ── 退出清理 ──
app.on('before-quit', () => { S.quitting = true; });
app.on('window-all-closed', () => {
  if (S.win && !S.win.isDestroyed()) return; // 新窗口已就位，不退出
  app.quit();
});
app.on('will-quit', () => {
  saveSettingsNow();
  if (S.host && S.host.spawned) killChildTree(S.host.child); // 只清理自己 spawn 的
  try { if (S.live) S.live.stopAll(); } catch { /* ignore */ }
  try { if (S.liveMgr) S.liveMgr.stopAll(); } catch { /* ignore */ } // ④ 回收窗口抓帧进程
  try { if (S.toolEvents) S.toolEvents.stop(); } catch { /* ignore */ }
  try { if (S.tabs) S.tabs.dispose(); } catch { /* ignore */ }
  try { if (S.startPage && S.startPage.server) S.startPage.server.close(); } catch { /* ignore */ }
  try { if (S.proxy && S.proxy.server) S.proxy.server.close(); } catch { /* ignore */ }
});
process.on('SIGINT', () => { S.quitting = true; app.quit(); });
