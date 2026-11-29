'use strict';
// ──────────────────────────────────────────────────────────────
// ccgadesktop 原生工具事件流客户端（2026-09-23）
//   桌面应用订阅 ccgadesktop 的 GET /tool-events (SSE)：
//   · 收到"新一轮工作"的第一个事件 → 回调 onBurstStart（用于自动把面板切到监视器）
//   · 断线自动重连（最多 10s 退避）
// 零依赖：用 node:http 手写极简 SSE 解析。
// ──────────────────────────────────────────────────────────────
const http = require('node:http');

const STALE_MS = 15000; // 超过 15 秒的事件视为"历史补发"，只显示不触发动作

// start 事件带 tool；end 事件只有 phase/artifactPath（用于面板预览），也要放行。
function isRoutableEvent(ev) {
  return !!ev && (!!ev.tool || !!ev.artifactPath);
}

function createToolEventsClient({ port, onBurstStart, onEvent, onTurn, burstGapMs = 90000, log = () => {} } = {}) {
  let req = null;
  let stopped = false;
  let retries = 0;
  let lastTs = 0;
  let timer = null;
  let connected = false;

  function scheduleReconnect() {
    if (stopped) return;
    retries += 1;
    const delay = Math.min(1000 * retries, 10000);
    clearTimeout(timer);
    timer = setTimeout(connect, delay);
  }

  // 具名事件 `event: turn`（轮次开始/完成/出错/等你操作 → 桌面通知）；服务端不补发历史，仍按时间兜底过滤
  function handleTurnLine(line) {
    let ev;
    try { ev = JSON.parse(line.slice(5).trim()); } catch { return; }
    if (!ev || !ev.kind) return;
    if (ev.ts && Date.now() - Number(ev.ts) > STALE_MS) return;
    try { onTurn && onTurn(ev); } catch { /* ignore */ }
  }

  function handleEventLine(line) {
    const raw = line.slice(5).trim(); // 去掉 "data:"
    if (!raw) return;
    let ev;
    try { ev = JSON.parse(raw); } catch { return; }
    if (!isRoutableEvent(ev)) return;
    const now = Date.now();
    // 复审修正：服务端在每次（重）连接时会补发最近 50 条历史事件 ——
    //   旧事件不能拿来触发"切视图/起直播"，否则应用一重连就会被历史操作带着乱切
    if (ev.ts && now - Number(ev.ts) > STALE_MS) return;
    const isBurstStart = now - lastTs > burstGapMs;
    lastTs = now;
    // 每个事件都回调（用于"工具 → 视图"自动路由，如 Blender 工具 → Blender 实时画面）
    try { onEvent && onEvent(ev, isBurstStart); } catch { /* ignore */ }
    // 只有真正带工具名的 start 事件才算"新一轮工作"；artifact-only 的 end 事件不能抢面板。
    if (isBurstStart && ev.tool) {
      try { onBurstStart && onBurstStart(ev); } catch { /* ignore */ }
    }
  }

  function connect() {
    if (stopped) return;
    try {
      req = http.get(
        { host: '127.0.0.1', port, path: '/tool-events', headers: { Accept: 'text/event-stream' } },
        (res) => {
          if (res.statusCode !== 200) { res.resume(); scheduleReconnect(); return; }
          retries = 0;
          if (!connected) { connected = true; log(`已连接原生事件流（127.0.0.1:${port}/tool-events）`); }
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buf += chunk;
            const blocks = buf.split('\n\n');
            buf = blocks.pop();
            for (const b of blocks) {
              const lines = b.split('\n');
              const line = lines.find((l) => l.startsWith('data:'));
              if (!line) continue;
              const name = (lines.find((l) => l.startsWith('event:')) || '').slice(6).trim();
              if (name === 'turn') handleTurnLine(line);
              else if (!name) handleEventLine(line);
            }
          });
          res.on('end', () => { connected = false; scheduleReconnect(); });
          res.on('error', () => { connected = false; scheduleReconnect(); });
        }
      );
      req.on('error', () => { connected = false; scheduleReconnect(); });
      req.setTimeout(0);
    } catch {
      scheduleReconnect();
    }
  }

  connect();

  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      try { if (req) req.destroy(); } catch { /* ignore */ }
    },
    isConnected: () => connected,
  };
}

module.exports = { createToolEventsClient, isRoutableEvent };
