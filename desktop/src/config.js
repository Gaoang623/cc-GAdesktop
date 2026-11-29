'use strict';
// ──────────────────────────────────────────────────────────────
// ccgadesktop 全部可调常量集中在这里（单点调整）
// ──────────────────────────────────────────────────────────────
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function firstExistingPath(candidates) {
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

// ccgadesktop 安装目录（npm 全局）
const CCGADESKTOP_DIR = firstExistingPath([
  process.env.CCGADESKTOP_DIR,
  path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'cc-gadesktop-server'),
  path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', 'cc-gadesktop-server'),
]);

// 运行 node 的可执行文件（host 子进程用）
const NODE_EXE =
  process.env.CCGADESKTOP_NODE || 'node';

module.exports = {
  CCGADESKTOP_DIR,
  NODE_EXE,

  CCGADESKTOP_PROBE_RANGE: [3000, 3005], // attach 探测端口范围
  TITLEBAR_H: 34,                    // 深色窗口条高度（DIP）
  // 端口都可用环境变量覆盖：只给测试实例用，避免和正在运行的 Desktop 冲突
  START_PAGE_PORT: Number(process.env.CCGADESKTOP_START_PORT) || 9411,             // 面板起始页本地服务端口
  // ⚠️ 2026-09-23：9222 被 Windows 僵尸句柄独占（bind 报 WinError 10013 权限拒绝，
  //    进程已死但 socket 未释放），导致每次重启应用 CDP 都绑不上 → 换成 9333。
  //    代理端口 9223 未被占用，保持不变（chrome-devtools MCP 的 --browserUrl 指向它，无需改）。
  CDP_PORT: Number(process.env.CCGADESKTOP_CDP_PORT) || 9333,                    // Electron remote-debugging-port
  CDP_PROXY_PORT: Number(process.env.CCGADESKTOP_CDP_PROXY_PORT) || 9223,              // CDP 过滤代理端口（chrome-devtools MCP 应连这个）

  PANEL_TITLE: 'cc-GAdesktop 浏览面板',    // 面板起始页标题（CDP 顺序自检的锚点）
  DEFAULT_RATIO: 0.5,                // 面板宽度默认占比（可拖拽调整，持久化到 userData）
  PANEL_MIN_W: 340,                  // 面板最小宽度（px）
  MAIN_MIN_W: 500,                   // 聊天主区最小宽度（#main，px）
  SIDEBAR_W: 265,                    // 侧栏 + 拖拽条占位（px，用于计算面板上限）
  UI_TITLE: 'cc-GAdesktop',     // ccgadesktop 页面标题（attach 探活签名）

  // 贴进 ccgadesktop 输入框的"面板使用约定"（2026-09-23 复审：改为原生面板工具；chrome-devtools MCP 已停用）
  PANEL_PROMPT: [
    '操作右侧浏览面板时请使用原生面板工具（mcp__panel__*）：',
    '1) 先 panel_info 看当前标签；打开网页用 panel_navigate；',
    '2) 点击/填表前先 panel_snapshot 拿到元素的 CSS 选择器，再用 panel_click / panel_fill；',
    '3) 需要读数据时用 panel_eval；需要看画面时用 panel_screenshot（PNG 存 D 盘，可用 Read 查看）；',
    '4) 不要用 chrome-devtools / playwright 去操作面板（它们看不到这个面板）。',
  ].join('\n'),
};
