'use strict';
// ──────────────────────────────────────────────────────────────
// 面板标签页管理器
//   · 每个标签 = 一个独立 WebContentsView（同一 persist:panel 分区）
//   · 顶部一条 tabbar（独立小视图，本地页面 + preload 桥）
//   · 新一轮 AI 消息（MCP 新连接）后的首次"程序化"导航：
//     把旧页面归档成新标签、当前标签去新页面 —— 不同时间打开多个网页
//     各自成标签，用户可随时点回
//   · 渲染层发起的导航（用户点击链接 / _blank）行为：
//     点击 = 原地跳转；_blank / window.open = 新标签（浏览器习惯）
//
// 2026-09-23 优化（1/2/3/6/9）：
//   ① 加载失败 → 友好错误页（带重试）；渲染进程崩溃 → 自动重开同 URL
//   ② 标签状态可导出（getState）→ 由 main 持久化；支持启动恢复（restore）
//   ③ 标签支持拖拽重排 / 中键关闭 / 上一个下一个 / 重开刚关闭的
//   ⑥ 一键截图（capturePage → PNG）
//   ⑨ 后台标签节流（backgroundThrottling）
// ──────────────────────────────────────────────────────────────
const path = require('node:path');
const fs = require('node:fs');
const { WebContentsView, shell } = require('electron');

const TABBAR_H = 36;
const CLOSED_STACK_MAX = 10;

function createTabManager({
  startUrl, tabbarUrl, getWin, isQuitting, onExternalNav, log = () => {},
  restoreUrls = [], restoreActiveIndex = -1, shotsDir = '', getShotsDir = null, status = {},
} = {}) {
  const tabs = new Map(); // id → { id, view, wc, title, rendererNav, silent, lastUrl }
  const order = [];
  const closedStack = []; // [{url, index}] 供 Ctrl+Shift+T 重开
  let activeId = null;
  let seq = 0;
  let freshTurn = false;
  let tabbar = null; // { view, wc }
  let lastPanelBounds = null;
  let lastVisible = true;
  let uiStatus = { cdp: 'ok', msg: '', ...status }; // item 7：状态点
  let restoring = false;

  let startOrigin = '';
  try { startOrigin = new URL(startUrl).origin; } catch { /* ignore */ }

  const isKeepable = (u) =>
    !!u && !u.startsWith('about:') && !u.startsWith('data:') && !(startOrigin && u.startsWith(startOrigin));

  const isWebUrl = (u) => /^https?:/i.test(u || '');

  // ── 透明面板（2026-09-23 美化）：我们自己的页面（起始页/监视器/直播/错误页）背景透明，
  //    直接透出 ccgadesktop 的壁纸；外部网站保持白底（很多网站不设背景色，透明会看不清）
  const LOCAL_FILE_PREFIX = 'file:///' + path.join(__dirname).replace(/\\/g, '/');
  const isLocalPage = (u) => {
    const s = String(u || '');
    return (startOrigin && s.startsWith(startOrigin)) || s.startsWith('data:')
      || s.toLowerCase().startsWith(LOCAL_FILE_PREFIX.toLowerCase());
  };
  function applyBg(tab, u) {
    const want = isLocalPage(u) ? '#00000000' : '#FFFFFFFF';
    if (tab.bg === want) return;
    tab.bg = want;
    try { tab.view.setBackgroundColor(want); } catch { /* ignore */ }
  }

  function createView() {
    return new WebContentsView({
      webPreferences: {
        partition: 'persist:panel',
        preload: path.join(__dirname, 'panel-preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: true, // ⑨ 非激活标签降频，省 CPU/内存
      },
    });
  }

  // ① 友好错误页（data: URL，自带重试；点击重试属于渲染层导航，不会被当成 AI 操作）
  function errorPage(url, code, desc) {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>加载失败</title>
<style>html,body{background:transparent}
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
color:rgba(236,241,247,.86);font:14px/1.7 "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;text-align:center;
text-shadow:0 1px 3px rgba(0,0,0,.55)}
.card{padding:26px 34px;border-radius:16px;background:rgba(12,16,24,.38);border:1px solid rgba(255,255,255,.14);
box-shadow:0 12px 40px rgba(0,0,0,.25);max-width:72%}
h2{color:#fff;font-weight:600;margin:0 0 6px} .u{color:rgba(236,241,247,.62);font-size:12px;word-break:break-all}
a.retry{display:inline-block;margin-top:14px;padding:6px 18px;border:1px solid rgba(255,255,255,.22);border-radius:10px;
color:#fff;text-decoration:none;background:rgba(255,255,255,.08)} a.retry:hover{background:rgba(255,255,255,.16)}</style>
</head><body><div class="card">
<div style="font-size:34px">⚠️</div>
<h2>页面加载失败</h2>
<div>${esc(desc || '网络错误')}（错误码 ${esc(code)}）</div>
<div class="u">${esc(url)}</div>
<a class="retry" href="${esc(url)}">重试</a>
</div></body></html>`;
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  }

  function createTab(url, { activate = true, insertBefore = -1, silent = false, key = '' } = {}) {
    const id = ++seq;
    const view = createView();
    const wc = view.webContents;
    // quietNav：本次程序化导航"别抢前台、别自动亮面板"（后台标签 / 路由复用标签时用）
    const tab = { id, view, wc, title: '新标签页', rendererNav: false, silent, lastUrl: url, key, quietNav: !activate, bg: '' };
    applyBg(tab, url);
    tabs.set(id, tab);
    if (insertBefore >= 0 && insertBefore <= order.length) order.splice(insertBefore, 0, id);
    else order.push(id);

    // target=_blank / window.open → 新标签；其他协议交给系统
    wc.setWindowOpenHandler(({ url: u }) => {
      if (/^https?:/i.test(u)) createTab(u, { activate: true });
      else { try { shell.openExternal(u); } catch { /* ignore */ } }
      return { action: 'deny' };
    });

    // 渲染层发起的导航（用户点击 / 页面 JS）：原地跳转（浏览器习惯）
    wc.on('will-navigate', (e, u) => {
      if (!/^https?:/i.test(u) && !u.startsWith('about:') && !u.startsWith('data:')) {
        e.preventDefault();
        try { shell.openExternal(u); } catch { /* ignore */ }
        return;
      }
      tab.rendererNav = true;
    });

    wc.on('did-start-navigation', (_e, u, inPlace, isMainFrame) => {
      if (!isMainFrame) return;
      applyBg(tab, u);
      if (inPlace) { notify(); return; }
      let oldUrl = '';
      try { oldUrl = wc.getURL(); } catch { /* ignore */ }
      const isRenderer = tab.rendererNav;
      tab.rendererNav = false;
      const quiet = tab.quietNav;
      tab.quietNav = false;

      // 新一轮消息的首次程序化导航 → 归档旧页面成新标签
      if (!silent && !quiet && !isRenderer && tab.id === activeId) {
        const wasFresh = freshTurn;
        freshTurn = false;
        if (wasFresh && isKeepable(oldUrl) && u !== oldUrl) {
          log(`归档旧页面到新标签: ${oldUrl}`);
          createTab(oldUrl, { activate: false, insertBefore: order.indexOf(id), silent: true });
        }
      }
      // AI 操作了非激活标签 → 切到前台，用户能看见（后台/复用标签的 quiet 导航除外）
      if (!silent && !quiet && !isRenderer && tab.id !== activeId) selectTab(tab.id);
      if (!silent && !quiet && startOrigin && !u.startsWith(startOrigin)) onExternalNav && onExternalNav();
      notify();
    });

    wc.on('did-finish-load', () => {
      try { const u = wc.getURL(); if (isWebUrl(u) || u.startsWith('file:')) tab.lastUrl = u; } catch { /* ignore */ }
      notify();
    });

    // ① 加载失败 → 友好错误页（-3 = ERR_ABORTED，属正常中断，不处理）
    wc.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      if (!isWebUrl(failedUrl)) return;
      log(`标签 #${id} 加载失败(${code}) ${desc} <- ${failedUrl}`);
      tab.lastUrl = failedUrl;
      try { wc.loadURL(errorPage(failedUrl, code, desc)).catch(() => {}); } catch { /* ignore */ }
    });

    // ① 渲染进程崩溃 → 自动重开同一 URL
    wc.on('render-process-gone', (_e, details) => {
      log(`标签 #${id} 渲染进程退出(${details && details.reason})，自动重开`);
      const u = tab.lastUrl || startUrl;
      try { closeTab(id); } catch { /* ignore */ }
      if (!(isQuitting && isQuitting())) {
        try { createTab(u, { activate: true }); } catch { /* ignore */ }
        uiStatus.msg = '标签崩溃已自动恢复';
        notify();
      }
    });

    wc.on('page-title-updated', (_e, t) => { tab.title = t || '未命名'; notify(); });
    wc.on('destroyed', () => { removeTab(id); });

    wc.loadURL(url).catch(() => {});
    if (activate) selectTab(id);
    else notify();
    return id;
  }

  function selectTab(id) {
    if (!tabs.has(id)) return;
    const win = getWin && getWin();
    const prev = activeId && tabs.get(activeId);
    if (prev && prev.id !== id && win && !win.isDestroyed()) {
      try { win.contentView.removeChildView(prev.view); } catch { /* ignore */ }
    }
    activeId = id;
    if (win && !win.isDestroyed()) {
      try { win.contentView.addChildView(tabs.get(id).view); } catch { /* ignore */ }
    }
    applyLayout();
    notify();
  }

  function removeTab(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    const wasActive = id === activeId;
    // ③ 记录到"最近关闭"，供 Ctrl+Shift+T 重开
    try {
      const u = (tab.wc && !tab.wc.isDestroyed()) ? tab.wc.getURL() : tab.lastUrl;
      if (isWebUrl(u || '')) {
        closedStack.push({ url: u, index: order.indexOf(id) });
        while (closedStack.length > CLOSED_STACK_MAX) closedStack.shift();
      }
    } catch { /* ignore */ }
    tabs.delete(id);
    const i = order.indexOf(id);
    if (i >= 0) order.splice(i, 1);
    const win = getWin && getWin();
    if (win && !win.isDestroyed()) {
      try { win.contentView.removeChildView(tab.view); } catch { /* ignore */ }
    }
    if (wasActive) {
      activeId = null;
      const nextId = order[Math.min(i, order.length - 1)];
      if (nextId != null && tabs.has(nextId)) selectTab(nextId);
    }
    if (tabs.size === 0 && !(isQuitting && isQuitting()) && !restoring) {
      log('所有标签已关闭，重建起始页标签');
      createTab(startUrl, { activate: true });
    }
    notify();
  }

  function closeTab(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    log(`关闭标签 #${id}（${tab.title}）`);
    try { tab.wc.close(); } catch { /* ignore */ }
  }

  function activeWc() {
    const t = activeId && tabs.get(activeId);
    return t && !t.wc.isDestroyed() ? t.wc : null;
  }

  // ── ③ 标签操作 ──────────────────────────────────────────────
  function moveTab(id, toIndex) {
    const from = order.indexOf(id);
    if (from < 0) return false;
    let to = Math.max(0, Math.min(Number(toIndex) || 0, order.length - 1));
    if (from === to) return true;
    order.splice(from, 1);
    order.splice(to, 0, id);
    notify();
    return true;
  }
  function selectNext(delta) {
    if (!order.length) return;
    const i = order.indexOf(activeId);
    const n = order.length;
    const j = ((i < 0 ? 0 : i + delta) % n + n) % n;
    selectTab(order[j]);
  }
  function selectIndex(i) {
    const idx = Number(i);
    if (Number.isFinite(idx) && order[idx] != null) selectTab(order[idx]);
  }
  function reopenLast() {
    const rec = closedStack.pop();
    if (!rec) return false;
    // 占位：先建标签再移动到位（createTab 内部会 notify）
    createTab(rec.url, { activate: true });
    const id = activeId;
    if (id != null && rec.index >= 0) moveTab(id, rec.index);
    return true;
  }

  // ── ⑥ 截图 ──────────────────────────────────────────────────
  async function screenshotActive() {
    const wc = activeWc();
    if (!wc) return { ok: false, error: '没有活动标签页' };
    try {
      const img = await wc.capturePage();
      const buf = img.toPNG();
      let dir = shotsDir;
      try { if (typeof getShotsDir === 'function') dir = getShotsDir() || dir; } catch { /* ignore */ }
      if (!dir) dir = path.join(require('node:os').tmpdir(), 'ccgadesktop-panel-shots');
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `panel-${Date.now()}.png`);
      fs.writeFileSync(f, buf);
      log(`截图已保存: ${f}`);
      uiStatus.msg = `截图已保存: ${f}`;
      notify();
      return { ok: true, path: f };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // ── ② 状态导出/恢复 ─────────────────────────────────────────
  function getState() {
    const urls = [];
    let activeIndex = -1;
    for (let i = 0; i < order.length; i++) {
      const t = tabs.get(order[i]);
      if (!t) continue;
      let u = t.lastUrl;
      try { const cur = t.wc && !t.wc.isDestroyed() ? t.wc.getURL() : ''; if (cur) u = cur; } catch { /* ignore */ }
      if (!isWebUrl(u)) continue;
      if (order[i] === activeId) activeIndex = urls.length;
      urls.push(u);
    }
    return { urls, activeIndex };
  }

  // ── ⑦ 状态点（CDP/直播等） ──────────────────────────────────
  function setStatus(patch) {
    uiStatus = { ...uiStatus, ...(patch || {}) };
    notify();
  }

  function attachTo(win) {
    if (!tabbar) {
      const view = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          preload: path.join(__dirname, 'tabbar-preload.js'),
        },
      });
      view.webContents.loadURL(tabbarUrl).catch(() => {});
      try { view.setBackgroundColor('#00000000'); } catch { /* ignore */ } // 标签栏透明（玻璃感）
      view.webContents.on('did-finish-load', () => notify());
      tabbar = { view, wc: view.webContents };
    }
    try { win.contentView.addChildView(tabbar.view); } catch { /* ignore */ }
    // ★ 把当前激活标签的内容视图补挂上（初始标签创建时窗口还不存在，selectTab 里的挂载被跳过了）
    const act = activeId && tabs.get(activeId);
    if (act) {
      try { win.contentView.addChildView(act.view); } catch { /* ignore */ }
    }
    applyLayout();
  }

  function layout(panelBounds, visible) {
    lastPanelBounds = panelBounds;
    lastVisible = visible;
    applyLayout();
  }

  function applyLayout() {
    if (!tabbar || !lastPanelBounds) return;
    const win = getWin && getWin();
    if (!win || win.isDestroyed()) return;
    const vis = lastVisible && lastPanelBounds.width > 0;
    // ⑩ 布局自检：面板边界不得越过窗口内容区
    let pb = lastPanelBounds;
    try {
      const cb = win.getContentBounds();
      const overflowR = pb.x + pb.width - cb.width;
      const overflowB = pb.y + pb.height - cb.height;
      if (overflowR > 1 || overflowB > 1 || pb.x < -1 || pb.y < -1) {
        console.warn(`[main][布局自检] 面板越界 x=${pb.x} w=${pb.width} y=${pb.y} h=${pb.height} vs 窗口 ${cb.width}x${cb.height}（溢出右${overflowR} 下${overflowB}）→ 已夹紧`);
        pb = {
          x: Math.max(0, Math.min(pb.x, Math.max(0, cb.width - 50))),
          y: Math.max(0, Math.min(pb.y, Math.max(0, cb.height - 50))),
          width: Math.max(0, Math.min(pb.width, cb.width - Math.max(0, pb.x))),
          height: Math.max(0, Math.min(pb.height, cb.height - Math.max(0, pb.y))),
        };
      }
    } catch { /* ignore */ }
    try {
      if (tabbar.view.getVisible() !== vis) tabbar.view.setVisible(vis);
      if (vis) tabbar.view.setBounds({ x: pb.x, y: pb.y, width: pb.width, height: TABBAR_H });
    } catch { /* ignore */ }
    const act = activeId && tabs.get(activeId);
    if (act) {
      try {
        if (act.view.getVisible() !== vis) act.view.setVisible(vis);
        if (vis) {
          act.view.setBounds({
            x: pb.x,
            y: pb.y + TABBAR_H,
            width: pb.width,
            height: Math.max(0, pb.height - TABBAR_H),
          });
        }
      } catch { /* ignore */ }
    }
    // 非激活标签视图：不挂在窗口上（webContents 保持存活，CDP target 持续存在）
  }

  function notify() {
    if (!tabbar || tabbar.wc.isDestroyed()) return;
    const state = order.map((id) => {
      const t = tabs.get(id);
      return { id, title: (t && t.title) || '未命名', active: id === activeId };
    });
    const payload = { tabs: state, status: uiStatus };
    tabbar.wc
      .executeJavaScript(`window.__tabs && window.__tabs.render(${JSON.stringify(payload)})`, true)
      .catch(() => {});
  }

  function markTurnFresh() {
    if (tabs.size) freshTurn = true;
  }

  function dispose() {
    for (const id of [...order]) {
      const t = tabs.get(id);
      if (t) { try { t.wc.close(); } catch { /* ignore */ } }
    }
    try { if (tabbar && !tabbar.wc.isDestroyed()) tabbar.wc.close(); } catch { /* ignore */ }
  }

  // 初始标签：② 若提供了恢复列表则用它，否则起始页
  const restorable = (restoreUrls || []).filter((u) => isWebUrl(u));
  if (restorable.length) {
    restoring = true;
    try {
      restorable.forEach((u, i) => createTab(u, { activate: i === restorable.length - 1 }));
      if (restoreActiveIndex >= 0 && restoreActiveIndex < restorable.length) {
        selectIndex(restoreActiveIndex);
      }
      log(`已恢复 ${restorable.length} 个标签（活动 #${restoreActiveIndex}）`);
    } finally { restoring = false; }
  } else {
    createTab(startUrl, { activate: true });
  }

  // 当前激活标签的 URL（供"仅空闲时自动切换"判断用）
  function activeUrl() {
    const t = activeId && tabs.get(activeId);
    if (!t) return '';
    try { return t.wc && !t.wc.isDestroyed() ? t.wc.getURL() : (t.lastUrl || ''); } catch { return t.lastUrl || ''; }
  }
  // 当前激活标签的 key（'' = 普通标签）；AI 自动打开的标签（监视器/直播/ai-web）都有 key
  function activeKey() {
    const t = activeId && tabs.get(activeId);
    return (t && t.key) || '';
  }

  // 按 key 切到已有标签（不新建、不换页）；找不到返回 null
  function selectByKey(key) {
    if (!key) return null;
    for (const id of order) {
      const t = tabs.get(id);
      if (t && t.key === key && !t.wc.isDestroyed()) { if (id !== activeId) selectTab(id); return id; }
    }
    return null;
  }

  // 面板工具操作前调用：前台是我们自己的本地页（监视器/直播/起始页/错误页）时，切到"AI 在看的网页"：
  //   优先 key=ai-web 的标签；没有（例如重启后恢复的标签不带 key）→ 最右边的外部网页标签。
  //   前台本来就是外部网页 → 不动。返回最终激活的标签 id（没有可切的 → null）。
  function focusAiWeb() {
    const cur = activeId && tabs.get(activeId);
    if (cur && !isLocalPage(tabUrl(cur)) && isWebUrl(tabUrl(cur))) return activeId;
    let pick = null;
    for (const id of order) {
      const t = tabs.get(id);
      if (t && t.key === 'ai-web' && !t.wc.isDestroyed()) { pick = id; break; }
    }
    if (pick == null) {
      for (let i = order.length - 1; i >= 0; i--) {
        const t = tabs.get(order[i]);
        const u = t && !t.wc.isDestroyed() ? tabUrl(t) : '';
        if (isWebUrl(u) && !isLocalPage(u)) { pick = order[i]; break; }
      }
    }
    if (pick == null) return null;
    if (pick !== activeId) selectTab(pick);
    return pick;
  }

  // 全部标签（含 file:// 本地页；供 panel_info 如实告诉 AI 面板里有什么）
  function listAll() {
    return order.map((id) => {
      const t = tabs.get(id);
      let url = (t && t.lastUrl) || '';
      try { if (t && t.wc && !t.wc.isDestroyed() && t.wc.getURL()) url = t.wc.getURL(); } catch { /* ignore */ }
      return { id, title: (t && t.title) || '', url, active: id === activeId };
    });
  }

  // URL 规范化后比较（忽略 #hash；https://a.com 与 https://a.com/ 视为同一个）
  function normUrl(u) {
    try { const x = new URL(String(u || '')); x.hash = ''; return x.href; } catch { return String(u || ''); }
  }
  function tabUrl(t) {
    try { return (t.wc && !t.wc.isDestroyed() ? t.wc.getURL() : '') || t.lastUrl || ''; } catch { return t.lastUrl || ''; }
  }

  // 打开/复用标签：
  //   key      ：同 key 的标签只保留一个（URL 变了就原地换页）—— 监视器、Blender 直播、桌面直播用
  //   dedupe   ：完整 URL（含 ?查询串）相同则直接切过去；手动"新标签页"传 false 永远新开
  //   activate ：false = 后台打开，不抢用户正在看的标签
  // 复审修正：原先按"去掉 ?查询串"的路径去重 —— 不同的搜索结果/视频链接（同路径不同参数）
  //   会被当成同一页，点第二个链接只会跳回第一个标签；两路窗口直播也会互相顶掉。
  function create(u, { key = '', dedupe = true, activate = true } = {}) {
    const url = u || startUrl;
    try {
      if (key) {
        for (const id of order) {
          const t = tabs.get(id);
          if (!t || t.key !== key) continue;
          if (normUrl(tabUrl(t)) !== normUrl(url)) {
            t.lastUrl = url;
            t.quietNav = true; // 原地换页不走"AI 导航抢前台"逻辑，是否切过去由 activate 决定
            t.wc.loadURL(url).catch(() => {});
          }
          if (activate) selectTab(id); else notify();
          return id;
        }
      }
      if (dedupe) {
        const want = normUrl(url);
        for (const id of order) {
          const t = tabs.get(id);
          if (!t) continue;
          if (normUrl(tabUrl(t)) === want) {
            if (key && !t.key) t.key = key;
            if (activate) selectTab(id);
            return id;
          }
        }
      }
    } catch { /* ignore */ }
    return createTab(url, { activate, key });
  }

  return {
    create,
    select: selectTab,
    close: closeTab,
    closeActive: () => { if (activeId != null) closeTab(activeId); },
    activeWc,
    attachTo,
    layout,
    markTurnFresh,
    dispose,
    count: () => tabs.size,
    // 新增
    moveTab,
    selectNext,
    activeUrl,
    activeKey,
    selectByKey,
    focusAiWeb,
    listAll,
    selectIndex,
    reopenLast,
    screenshotActive,
    getState,
    setStatus,
  };
}

module.exports = { createTabManager, TABBAR_H };
