'use strict';
// 主窗口 preload：只暴露一个极小 API，供注入的拖拽条/开关按钮与主进程通信。
// 不修改 ccgadesktop 任何文件；contextIsolation 下安全桥接。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ccGAdesktop', {
  setPanelWidth: (px) => ipcRenderer.send('panel:set-width', px),
  zoomStep: (delta) => ipcRenderer.send('zoom:step', delta),
  togglePanel: () => ipcRenderer.send('panel:toggle'),
  showMenu: (index, x) => ipcRenderer.invoke('menu:popup', index, x),
  setTitlebarTheme: (dark) => ipcRenderer.send('titlebar:theme', !!dark),
  // 只读诊断，测试和排查用
  getLayout: () => ipcRenderer.invoke('layout:get'),
  getOverlayTheme: () => ipcRenderer.invoke('titlebar:get-theme'),
  getPanelWidth: () => ipcRenderer.invoke('panel:get-width'),
  // ⑧ 聊天里点 http(s) 链接 → 面板新标签打开
  openInPanel: (url) => ipcRenderer.send('panel:open-url', String(url || '')),
});
