'use strict';
// 标签栏视图的 preload：暴露极小的标签操作 API（2026-09-23：+重排/截图/直播/状态）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ccGAdesktopTabs', {
  select: (id) => ipcRenderer.send('tabs:select', id),
  close: (id) => ipcRenderer.send('tabs:close', id),
  newTab: () => ipcRenderer.send('tabs:new'),
  nav: (action) => ipcRenderer.send('tabs:nav', action),
  // ③ 拖拽重排
  move: (id, to) => ipcRenderer.send('tabs:move', { id, to }),
  // ⑥ 截图
  screenshot: () => ipcRenderer.invoke('panel:screenshot'),
  // ④ 直播
  liveWindows: () => ipcRenderer.invoke('live:windows'),
  liveDesktop: () => ipcRenderer.send('live:desktop'),
  liveWindow: (title) => ipcRenderer.send('live:window', title),
  liveStopAll: () => ipcRenderer.send('live:stop-all'),
});
