import { createServer } from 'node:http';
import { statSync, existsSync, readFileSync } from 'node:fs';
import { normalize, join, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { handleConnection, subscribeToolEvents, getRecentToolEvents } from './ws-handler.js';

// 兜底：任何一个没接住的 Promise 失败/异常都不该让整个服务进程退出
//   （2026-09-24：打断时 SDK 的 interrupt() 异步失败 → 进程退出 → 前端断联、必须重启应用）
process.on('unhandledRejection', (reason) => {
  console.error('[server] 未处理的 Promise 失败（已忽略，服务继续）:', (reason && reason.stack) || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[server] 未捕获异常（已忽略，服务继续）:', (err && err.stack) || err);
});

const FRONTEND_DIR = resolve(join(fileURLToPath(import.meta.url), '../../frontend'));
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

// ── Static file serving with path traversal protection ────────────────

function serveStatic(req, res) {
  let { pathname } = new URL(req.url, `http://${req.headers.host}`);
  if (pathname === '/') pathname = '/index.html';

  // Decode percent-encoded characters (e.g. %2e → ., %2f → /)
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Malformed URI — reject
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // Strip leading slash so path.join treats it as a relative segment
  const relativePath = decoded.startsWith('/') ? decoded.slice(1) : decoded;
  const safePath = normalize(join(FRONTEND_DIR, relativePath));

  // Block path traversal: resolved path must stay within FRONTEND_DIR
  if (!safePath.startsWith(FRONTEND_DIR + sep) && safePath !== FRONTEND_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    if (!existsSync(safePath) || !statSync(safePath).isFile()) {
      // Fall back to index.html for SPA routing
      const indexFallback = join(FRONTEND_DIR, 'index.html');
      if (existsSync(indexFallback) && statSync(indexFallback).isFile()) {
        const content = readFileSync(indexFallback, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = extname(safePath);
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    // Read as Buffer so binary files (PNG/JPG/etc.) survive intact.
    const content = readFileSync(safePath);
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
  }
}

// ── Directory validation API ───────────────────────────────────────────

function validateDirectory(input) {
  if (!input || !input.trim()) {
    return { valid: false, error: '请输入目录路径' };
  }
  const resolved = resolve(normalize(input.trim()));
  if (!existsSync(resolved)) {
    return { valid: false, error: `路径不存在: ${resolved}` };
  }
  if (!statSync(resolved).isDirectory()) {
    return { valid: false, error: `不是目录: ${resolved}` };
  }
  return { valid: true, path: resolved };
}

function apiCheckDirectory(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.searchParams.get('path');
  const result = validateDirectory(path);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result));
}

// ── 访问控制（2026-09-23 复审加固）──────────────────────────────────────
// 官方版监听所有网卡、没有任何鉴权，WebSocket 也不校验 Origin，后果：
//   · 同一局域网/热点里的任何设备都能打开 http://<本机IP>:3000 直接驱动 Claude（WS 消息里
//     permissionMode 由客户端决定，可切到 bypassPermissions 执行任意命令）——
//     这台机器的 Windows 防火墙对 node.exe 放行了"公用网络"入站，实测可从局域网 IP 访问
//   · 浏览器里打开的任意网站也能 new WebSocket('ws://localhost:3000') 做同样的事
//   · DNS 重绑定（恶意域名解析到 127.0.0.1）可绕过同源限制读取接口
// 现在：默认只监听 127.0.0.1；只接受 Host 为本机名的请求；WS/事件流只接受本机页面的 Origin。
// 需要手机/局域网访问时设环境变量 CCGADESKTOP_ALLOW_LAN=1（此时放开来源，但仍要求 Origin 同源）。
const ALLOW_LAN = /^(1|true|yes)$/i.test(String(process.env.CCGADESKTOP_ALLOW_LAN || ''));
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}
function hostIsLoopback(hostHeader) {
  const h = String(hostHeader || '').toLowerCase().replace(/:\d+$/, '');
  return LOOPBACK_NAMES.has(h);
}
// 浏览器发起的跨源请求/WS 才带 Origin；Node、curl 等本机程序不带 → 放行（本机进程本就有同等权限）
function isAllowedOrigin(origin, hostHeader) {
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }      // 含 "null"（file:// 页、沙箱 iframe）
  if (!/^https?:$/.test(u.protocol)) return false;
  if (LOOPBACK_NAMES.has(u.hostname)) return true;         // 本机页面：UI、面板监视器（127.0.0.1:9411）等
  return ALLOW_LAN && !!hostHeader && u.host === String(hostHeader); // 局域网模式：只认同源
}
function isAllowedRequest(req) {
  if (ALLOW_LAN) return true;
  return isLoopbackAddress(req.socket && req.socket.remoteAddress) && hostIsLoopback(req.headers.host);
}

// ── 原生实时监视：SSE 推送工具事件（2026-09-23 新增）────────────────────
function toolEventsSSE(req, res) {
  const origin = req.headers.origin;
  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    Vary: 'Origin',
  };
  if (origin) {
    // 复审加固：原来是 Access-Control-Allow-Origin: *（任何网站都能实时读取你的命令/文件路径/结果摘要）
    if (!isAllowedOrigin(origin, req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    headers['Access-Control-Allow-Origin'] = origin;
  }
  res.writeHead(200, headers);
  res.write(': ccgadesktop tool-events stream\n\n');
  try {
    for (const ev of getRecentToolEvents()) res.write('data: ' + JSON.stringify(ev) + '\n\n');
  } catch { /* ignore */ }
  const unsub = subscribeToolEvents((ev, name) => {
    try { res.write((name ? 'event: ' + name + '\n' : '') + 'data: ' + JSON.stringify(ev) + '\n\n'); } catch { /* ignore */ }
  });
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);
  req.on('close', () => {
    clearInterval(ping);
    try { unsub(); } catch { /* ignore */ }
  });
}

// ── Server startup ─────────────────────────────────────────────────────

export function startServer(port, onReady) {
  const server = createServer((req, res) => {
    try {
      if (!isAllowedRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: cc-GAdesktop 只接受本机访问（需要局域网访问请设 CCGADESKTOP_ALLOW_LAN=1）');
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/check-directory')) {
        return apiCheckDirectory(req, res);
      }
      // 原生实时监视：SSE 推送工具事件（供面板"AI 操作监视器"页订阅）
      if (req.method === 'GET' && req.url?.startsWith('/tool-events')) {
        return toolEventsSSE(req, res);
      }
      if (req.method === 'GET') {
        return serveStatic(req, res);
      }
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  });

  const wss = new WebSocketServer({
    server,
    // 复审加固：只接受本机来源 + 本机页面（或局域网模式下同源页面）发起的 WebSocket
    verifyClient: ({ origin, req }) => {
      const ok = isAllowedRequest(req) && isAllowedOrigin(origin, req.headers.host);
      if (!ok) console.warn(`[ws] 拒绝连接：来源 ${req.socket && req.socket.remoteAddress}，Origin=${origin || '-'}，Host=${req.headers.host || '-'}`);
      return ok;
    },
  });

  wss.on('connection', (ws) => {
    handleConnection(ws);
  });

  const onListening = () => {
    console.log(`✓ cc-GAdesktop 已启动 → http://localhost:${port}${ALLOW_LAN ? '（局域网模式：CCGADESKTOP_ALLOW_LAN=1）' : '（仅本机 127.0.0.1）'}`);
    onReady?.(port, server);
  };
  if (ALLOW_LAN) server.listen(port, onListening);
  else server.listen(port, '127.0.0.1', onListening);

  return server;
}
