'use strict';
// 右侧浏览器面板：一个真实的 Chromium WebContentsView（独立持久 Profile）
const path = require('node:path');
const { WebContentsView, session, shell } = require('electron');

function buildPanelView(startUrl) {
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:panel', // 独立持久登录态（与主窗口隔离）
      preload: path.join(__dirname, 'panel-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  const wc = view.webContents;

  // target=_blank / window.open：http(s) 就地导航，其它交给系统浏览器
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      wc.loadURL(url).catch(() => {});
      return { action: 'deny' };
    }
    try { shell.openExternal(url); } catch { /* ignore */ }
    return { action: 'deny' };
  });

  // 非 http(s) 顶层导航（mailto: 等）：交给系统
  wc.on('will-navigate', (e, url) => {
    if (!/^https?:/i.test(url) && !url.startsWith('about:') && !url.startsWith('data:')) {
      e.preventDefault();
      try { shell.openExternal(url); } catch { /* ignore */ }
    }
  });

  // 面板不是用户主浏览器：权限请求（摄像头/定位/通知等）一律拒绝
  try {
    session
      .fromPartition('persist:panel')
      .setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  } catch { /* ignore */ }

  wc.loadURL(startUrl).catch(() => {});
  return { view, wc };
}

module.exports = { buildPanelView };
