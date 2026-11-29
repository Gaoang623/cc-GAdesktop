'use strict';
const path = require('node:path');
const { BrowserWindow, screen } = require('electron');
const config = require('./config');

const TITLEBAR_THEMES = {
  dark: { color: '#0f1219', symbolColor: '#d7dee8' },
  light: { color: '#eef1f6', symbolColor: '#2a3242' },
};

function createMainWindow(port) {
  // 自适应屏幕：窗口不能超过工作区（否则面板会被推到屏幕外——曾踩此坑）
  let wa = { width: 1500, height: 940 };
  try {
    wa = screen.getPrimaryDisplay().workAreaSize;
  } catch { /* ignore */ }

  const win = new BrowserWindow({
    width: Math.min(1500, wa.width),
    height: Math.min(940, wa.height),
    minWidth: Math.min(1024, wa.width),
    minHeight: Math.min(640, wa.height),
    show: false,
    center: true,
    backgroundColor: '#0f1219',
    // 去掉系统标题栏和白色菜单栏，窗口条由 ui-bridge 注入；最小化/最大化/关闭仍是系统按钮
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...TITLEBAR_THEMES.dark, height: config.TITLEBAR_H },
    title: 'cc-GAdesktop',
    // 显式设窗口图标（Claude 橙色标志）：设了 AppUserModelID（通知需要）后，
    //   Windows 不再借用桌面快捷方式的图标，不设就会变回 Electron 默认图标
    icon: path.join(__dirname, '..', 'assets', 'claude-official.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'bridge', 'ui-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadURL(`http://localhost:${port}/`);
  return win;
}

module.exports = { createMainWindow, TITLEBAR_THEMES };
