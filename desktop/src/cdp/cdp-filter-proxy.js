'use strict';
// ──────────────────────────────────────────────────────────────
// CDP 过滤代理（L3，最终方案）：
//   MCP 连 127.0.0.1:9223（本代理），本代理转发到 Electron 的 9222，
//   但把「ccgadesktop 界面窗口」（uiOrigin）这个 target 完全藏起来 ——
//   AI 从根上只能看见面板，不存在选错/误操作 UI 的可能。
//
//   实测结论（2026-09-20）：
//   · Electron/Chromium 152 具备 tab 层级：tab 在浏览器级 attach，
//     page 在 tab 会话内二级 attach —— puppeteer 的原版 setAutoAttach
//     过滤器 [{type:'page',exclude:true},{}] 原生可用，直接放行即可。
//   · 不要改写该过滤器！Chromium 会拒绝同时允许 tab 与 page 的过滤器：
//     "Filter should not simultaneously allow \"tab\" and \"page\""。
//   本代理只做 target 隐藏，不改动任何协议的语义。
// ──────────────────────────────────────────────────────────────
const http = require('node:http');
const { WebSocketServer, WebSocket } = require('ws');

function httpGetJson(base, pathname, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(base + pathname, { timeout: timeoutMs }, (res) => {
      let buf = '';
      res.on('data', (d) => (buf += d));
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function startCdpFilterProxy({ listenPort, upstreamHttpBase, uiOrigin, hiddenExtra = [], onClientConnect = null, log = () => {} }) {
  const isUiInfo = (t) =>
    !!t && typeof t.url === 'string' && (t.url.startsWith(uiOrigin) || hiddenExtra.some((p) => t.url.startsWith(p)));
  const PROXY_WS_PATH = '/devtools/browser/proxied';

  const server = http.createServer(async (req, res) => {
    try {
      const url = req.url || '';
      if (url.startsWith('/json/version')) {
        const v = await httpGetJson(upstreamHttpBase, '/json/version');
        v.webSocketDebuggerUrl = `ws://127.0.0.1:${listenPort}${PROXY_WS_PATH}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
        return;
      }
      if (url.startsWith('/json/list')) {
        const all = await httpGetJson(upstreamHttpBase, '/json/list');
        const filtered = (Array.isArray(all) ? all : []).filter((t) => !isUiInfo(t));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(filtered));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('proxy error: ' + err.message);
    }
  });

  const wss = new WebSocketServer({ server, path: PROXY_WS_PATH });

  wss.on('connection', (client) => {
    try { if (onClientConnect) onClientConnect(); } catch { /* ignore */ } // 每轮 AI 消息一条新连接
    (async () => {
      const v = await httpGetJson(upstreamHttpBase, '/json/version');
      const upstream = new WebSocket(v.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 });
      const pendingMethods = new Map(); // id → method（用于过滤 getTargets 的响应）
      const queue = [];                 // 上游未就绪时先排队（ws 在 CONNECTING 状态下 send 会抛错）
      let upstreamReady = false;
      let seq = 900000;

      upstream.on('open', () => {
        upstreamReady = true;
        log('upstream 已连接');
        for (const t of queue) { try { upstream.send(t); } catch { /* ignore */ } }
        queue.length = 0;
      });
      upstream.on('error', (e) => { log('upstream 错误: ' + e.message); try { client.close(); } catch { /* ignore */ } });
      upstream.on('close', () => { try { client.close(); } catch { /* ignore */ } });
      client.on('error', () => { try { upstream.close(); } catch { /* ignore */ } });
      client.on('close', () => { try { upstream.close(); } catch { /* ignore */ } });

      // 客户端 → 上游
      client.on('message', (data) => {
        const text = data.toString();
        let msg = null;
        try { msg = JSON.parse(text); } catch { /* 原样转发 */ }
        if (msg && msg.id != null && msg.method) pendingMethods.set(msg.id, msg.method);
        const outbound = msg ? JSON.stringify(msg) : text;
        if (!upstreamReady) { queue.push(outbound); return; }
        try { upstream.send(outbound); } catch { /* ignore */ }
      });

      // 上游 → 客户端（藏掉 UI 的一切踪迹）
      upstream.on('message', (data) => {
        const text = data.toString();
        let msg = null;
        try { msg = JSON.parse(text); } catch { /* ignore */ }
        if (msg) {
          const m = msg.method;
          if (m === 'Target.targetCreated' || m === 'Target.targetInfoChanged' || m === 'Target.targetDestroyed') {
            const ti = msg.params && msg.params.targetInfo;
            if (isUiInfo(ti)) return; // 隐藏 UI
          } else if (m === 'Target.attachedToTarget') {
            const ti = msg.params && msg.params.targetInfo;
            if (isUiInfo(ti)) {
              // 上游顺手解开，不留悬挂的 attach
              try {
                upstream.send(JSON.stringify({
                  id: ++seq,
                  method: 'Target.detachFromTarget',
                  params: { sessionId: msg.params.sessionId },
                }));
              } catch { /* ignore */ }
              return;
            }
          } else if (msg.id != null && pendingMethods.get(msg.id) === 'Target.getTargets') {
            pendingMethods.delete(msg.id);
            if (msg.result && Array.isArray(msg.result.targetInfos)) {
              msg.result.targetInfos = msg.result.targetInfos.filter((t) => !isUiInfo(t));
            }
          }
        }
        try { client.send(msg ? JSON.stringify(msg) : text); } catch { /* ignore */ }
      });
    })().catch((err) => {
      log('连接初始化失败: ' + err.message);
      try { client.close(); } catch { /* ignore */ }
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      log(`监听 127.0.0.1:${listenPort}（上游 ${upstreamHttpBase}，隐藏 ${uiOrigin}）`);
      resolve({ port: listenPort, server });
    });
  });
}

module.exports = { startCdpFilterProxy };
