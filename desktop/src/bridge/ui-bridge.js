'use strict';
// 让 ccgadesktop 页面"让位"给右侧原生面板 + 注入可拖拽分隔条和面板开关按钮。
// 全部运行时注入：不改 ccgadesktop 任何文件。
// cssOrigin:'user' 保证优先级高于页面自身样式（不依赖注入顺序、不会被主题覆盖）。
const PANEL_CSS = [
  '#app { padding-right: var(--native-panel-w, 0px) !important; }',
  '#reconnect-banner, .modal-overlay { right: var(--native-panel-w, 0px) !important; }',
  'body.sidebar-open::after { right: var(--native-panel-w, 0px) !important; }',
  '#theme-color-panel { left: calc((100% - var(--native-panel-w, 0px)) / 2) !important; }',
  // 视口仍很宽时，原生面板也可能把聊天区压窄；工具栏按可用空间换行而不是把中文挤成竖排。
  '#composer-toolbar { flex-wrap: wrap; gap: 4px !important; }',
  '.composer-tools, .composer-context { flex-wrap: wrap; max-width: 100%; }',
  '.composer-tool, .model-trigger { flex-shrink: 0; white-space: nowrap; max-width: 100%; }',
  '.model-trigger span { overflow: hidden; text-overflow: ellipsis; }',
  // fixed 主题选择器不受 #app padding 影响；变量已经是 CSS px，不再换算缩放。
  '#rb-theme-panel { max-width: max(0px, calc(100vw - var(--native-panel-w, 0px) - 76px)) !important; }',
  '#reconnect-banner { top: var(--ccdesk-titlebar-h, 0px) !important; }',
  // 深色窗口条：内容整体下移，可拖动窗口；变量由 setVar 按缩放换算成 CSS px
  'html, body { height: 100% !important; }',
  'body { box-sizing: border-box !important; padding-top: var(--ccdesk-titlebar-h, 0px) !important; }',
  '#app { height: 100% !important; }',
  '#sidebar { top: var(--ccdesk-titlebar-h, 0px) !important; }',
  // user 来源的样式要靠 !important 才压得过页面自己的 button、* 规则
  '#ccdesk-titlebar { position: fixed !important; top: 0 !important; left: 0 !important; right: 0 !important; height: var(--ccdesk-titlebar-h, 0px) !important; z-index: 2147483100 !important;',
  '  display: flex !important; align-items: center !important; gap: 2px !important; padding: 0 10px !important; box-sizing: border-box !important; overflow: hidden !important; color: #c8d4e3 !important; background: #0f1219 !important;',
  '  font: 13px "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif !important; -webkit-app-region: drag !important; user-select: none !important; }',
  ':root[data-theme="light"] #ccdesk-titlebar { color: #2a3242 !important; background: #eef1f6 !important; }',
  '#ccdesk-titlebar strong { font-weight: 600 !important; margin-right: 10px !important; white-space: nowrap !important; }',
  '#ccdesk-titlebar button { height: 24px !important; padding: 0 8px !important; color: inherit !important; font: inherit !important; background: transparent !important; border: 0 !important;',
  '  border-radius: 5px !important; box-shadow: none !important; cursor: pointer !important; transform: none !important; -webkit-app-region: no-drag !important; }',
  '#ccdesk-titlebar button:hover { background: rgba(127, 140, 160, .22) !important; }',
  // 可拖拽分隔条：紧贴面板左缘
  '#ccdesk-divider { position: fixed; top: var(--ccdesk-titlebar-h, 0px); right: var(--native-panel-w, 0px); width: 6px;',
  '  height: calc(100vh - var(--ccdesk-titlebar-h, 0px)); cursor: col-resize; z-index: 2147483200; background: transparent;',
  '  transition: background .15s; }',
  '#ccdesk-divider:hover, #ccdesk-divider.ccdesk-dragging { background: rgba(127,180,255,.4); }',
  // 顶栏的"面板"开关按钮
  '#ccdesk-toggle { margin-left: 6px; padding: 4px 10px; font-size: 12px; line-height: 1.4;',
  '  color: #9aa4b2; background: transparent; border: 1px solid #2a3242; border-radius: 8px;',
  '  cursor: pointer; }',
  '#ccdesk-toggle:hover { color: #dbe2ec; border-color: #3a4557; }',
  // 顶栏的字号按钮（界面缩放）
  '#ccdesk-zoom-out, #ccdesk-zoom-in { margin-left: 4px; padding: 3px 8px; font-size: 11px;',
  '  line-height: 1.4; color: #9aa4b2; background: transparent; border: 1px solid #2a3242;',
  '  border-radius: 8px; cursor: pointer; }',
  '#ccdesk-zoom-out:hover, #ccdesk-zoom-in:hover { color: #dbe2ec; border-color: #3a4557; }',
].join('\n');

// 注入 DOM：拖拽条 + 开关按钮（幂等，每次页面加载执行一次）
const INJECT_JS = `(() => {
  if (!document.getElementById('ccdesk-divider')) {
    const d = document.createElement('div');
    d.id = 'ccdesk-divider';
    d.title = '拖动调整面板宽度（双击恢复 50%）';
    document.body.appendChild(d);
    let dragging = false, raf = 0, pending = 0;
    const push = (px) => {
      pending = px;
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        try { window.ccGAdesktop && window.ccGAdesktop.setPanelWidth(pending); } catch (e) {}
      });
    };
    d.addEventListener('mousedown', (e) => {
      dragging = true; e.preventDefault();
      d.classList.add('ccdesk-dragging');
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';
    });
    d.addEventListener('dblclick', () => {
      try { window.ccGAdesktop && window.ccGAdesktop.setPanelWidth(Math.round(innerWidth * 0.5)); } catch (e) {}
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const px = Math.round(innerWidth - e.clientX);
      document.documentElement.style.setProperty('--native-panel-w', px + 'px');
      push(px);
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      d.classList.remove('ccdesk-dragging');
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    });
  }
  if (!document.getElementById('ccdesk-titlebar')) {
    const bar = document.createElement('div');
    bar.id = 'ccdesk-titlebar';
    const name = document.createElement('strong');
    name.textContent = 'Claude Code';
    bar.appendChild(name);
    ['视图', '面板'].forEach((label, index) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', () => {
        try { window.ccGAdesktop && window.ccGAdesktop.showMenu(index, b.getBoundingClientRect().left); } catch (e) {}
      });
      bar.appendChild(b);
    });
    document.body.appendChild(bar);
    const syncTheme = () => {
      try { window.ccGAdesktop && window.ccGAdesktop.setTitlebarTheme(document.documentElement.dataset.theme !== 'light'); } catch (e) {}
    };
    new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    syncTheme();
    window.__ccdeskLayout = () => window.ccGAdesktop && window.ccGAdesktop.getLayout();
    window.__ccdeskOverlay = () => window.ccGAdesktop && window.ccGAdesktop.getOverlayTheme();
  }
  // 有“更多”菜单时放进菜单，旧版前端退回顶栏
  const menu = document.getElementById('topbar-more-menu');
  const host = menu || document.querySelector('.topbar-actions');
  const mk = (id, label, menuLabel, icon, title, keepOpen, onClick) => {
    if (document.getElementById(id) || !host) return;
    const b = document.createElement('button');
    b.id = id; b.title = title; b.type = 'button';
    if (menu) {
      b.className = 'more-item';
      b.setAttribute('role', 'menuitem');
      b.dataset.label = menuLabel;
      b.innerHTML = icon;
      if (keepOpen) b.dataset.keepOpen = '1';
    } else {
      b.textContent = label;
    }
    b.addEventListener('click', onClick);
    host.appendChild(b);
  };
  const call = fn => { try { window.ccGAdesktop && fn(window.ccGAdesktop); } catch (e) {} };
  mk('ccdesk-zoom-out', 'A-', '缩小文字', '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M4 19 10 5l6 14M6 14h8M17 9h5\"/></svg>', '缩小界面（Ctrl+-）', true, () => call(d => d.zoomStep(-0.1)));
  mk('ccdesk-zoom-in', 'A+', '放大文字', '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M4 19 10 5l6 14M6 14h8M17 9h5M19.5 6.5v5\"/></svg>', '放大界面（Ctrl+=）', true, () => call(d => d.zoomStep(0.1)));
  mk('ccdesk-toggle', '面板', '显示或隐藏面板', '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"2\"/><path d=\"M15 4v16\"/></svg>', '显示/隐藏浏览面板（Ctrl+Alt+B）', false, () => call(d => d.togglePanel()));
  return true;
})()`;

function attachBridge(win, getPanelPx, getTitlebarPx = () => 0) {
  const wc = win.webContents;
  let lastPx = -1;

  async function setVar(px) {
    if (wc.isDestroyed()) return;
    const barPx = getTitlebarPx();
    const key = px + '/' + barPx;
    if (key === lastPx) return; // 幂等：值没变不打扰页面
    lastPx = key;
    try {
      await wc.executeJavaScript(
        `(() => {
          document.documentElement.style.setProperty('--native-panel-w', ${JSON.stringify(px + 'px')});
          document.documentElement.style.setProperty('--ccdesk-titlebar-h', ${JSON.stringify(barPx + 'px')});
          const d = document.getElementById('ccdesk-divider');
          if (d) d.style.display = '${px > 0 ? 'block' : 'none'}';
          return true;
        })()`,
        true
      );
    } catch { /* ignore */ }
  }

  async function inject() {
    try {
      await wc.insertCSS(PANEL_CSS, { cssOrigin: 'user' });
    } catch { /* ignore */ }
    try {
      await wc.executeJavaScript(INJECT_JS, true);
    } catch { /* ignore */ }
    // ⑧ 聊天里的 http(s) 链接 → 在右侧面板新标签打开（不再弹系统浏览器）
    try {
      await wc.executeJavaScript(`(() => {
        if (window.__ccdeskLinkHooked) return false;
        window.__ccdeskLinkHooked = true;
        document.addEventListener('click', (e) => {
          const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
          if (!a) return;
          const href = a.href || '';
          if (!/^https?:/i.test(href)) return;
          e.preventDefault();
          e.stopPropagation();
          try { window.ccGAdesktop && window.ccGAdesktop.openInPanel(href); } catch (err) { /* ignore */ }
        }, true);
        return true;
      })()`, true);
    } catch { /* ignore */ }
    lastPx = -1; // 页面重载会清掉内联变量，强制重设
    await setVar(getPanelPx());
  }

  wc.on('dom-ready', () => { inject(); });
  wc.on('did-finish-load', () => { setVar(getPanelPx()); });

  return { setVar };
}

module.exports = { INJECT_JS, PANEL_CSS, attachBridge };
