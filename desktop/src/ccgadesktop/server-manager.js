'use strict';
// ──────────────────────────────────────────────────────────────
// ccgadesktop 进程管理：attach 优先（复用已在跑的实例），否则 spawn host 子进程
// ──────────────────────────────────────────────────────────────
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const config = require('../config');

// ccgadesktop 探活：用页面标题 + #app 双签名，避免误判其它服务
async function probeServer(port, timeoutMs = 1200) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.status !== 200) return false;
    const html = await r.text();
    return html.includes(`<title>${config.UI_TITLE}</title>`) && html.includes('id="app"');
  } catch {
    return false;
  }
}

function findFreePort(start, tries = 6) {
  return new Promise((resolve, reject) => {
    let p = start;
    const attempt = () => {
      if (p >= start + tries) {
        reject(new Error(`找不到空闲端口（${start}~${start + tries - 1}）`));
        return;
      }
      const srv = net.createServer();
      srv.once('error', () => { p += 1; attempt(); });
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, '127.0.0.1');
    };
    attempt();
  });
}

function waitForLine(stream, re, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${label} 握手超时（${timeoutMs}ms）`)); }, timeoutMs);
    const onData = (d) => {
      buf += d.toString();
      const m = buf.match(re);
      if (m) { cleanup(); resolve(m); }
    };
    const cleanup = () => { clearTimeout(timer); stream.off('data', onData); };
    stream.on('data', onData);
  });
}

async function ensureServer() {
  // 指定端口（测试/多开用）：CCGADESKTOP_PORT=3010 → 只附着/启动这个端口
  const forced = Number(process.env.CCGADESKTOP_PORT || 0);
  if (forced > 0) {
    if (await probeServer(forced, 1200)) return { port: forced, spawned: false, child: null };
    const child = spawnHost(forced);
    await waitForLine(child.stdout, /^READY (\d+)/m, 20000, 'ccgadesktop');
    return { port: forced, spawned: true, child };
  }
  const [from, to] = config.CCGADESKTOP_PROBE_RANGE;
  for (let p = from; p <= to; p++) {
    if (await probeServer(p, 700)) {
      return { port: p, spawned: false, child: null };
    }
  }
  const port = await findFreePort(from, to - from + 1);
  const child = spawnHost(port);
  await waitForLine(child.stdout, /^READY (\d+)/m, 20000, 'ccgadesktop');
  if (!(await probeServer(port))) {
    throw new Error(`ccgadesktop 已握手但健康检查失败（端口 ${port}）`);
  }
  return { port, spawned: true, child };
}

function spawnHost(port) {
  const hostScript = path.join(__dirname, 'ccgadesktop-host.mjs');
  const child = spawn(config.NODE_EXE, [hostScript, '--port', String(port)], {
    cwd: os.homedir(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env }, // 完整继承 PATH 等（SDK 需要找到 claude 可执行文件）
  });
  // 子进程输出落盘（2026-09-24）：应用没有控制台，崩溃信息原本全丢 → 打断后断联查不出原因
  const logPath = path.join(__dirname, '..', '..', 'logs', 'ccgadesktop.log');
  try { fs.mkdirSync(path.dirname(logPath), { recursive: true }); } catch { /* ignore */ }
  const logFile = (() => {
    try {
      const st = fs.existsSync(logPath) ? fs.statSync(logPath) : null;
      return fs.createWriteStream(logPath, st && st.size > 5 * 1024 * 1024 ? { flags: 'w' } : { flags: 'a' });
    } catch { return null; }
  })();
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const writeLog = (tag, d) => {
    try { logFile && logFile.write(`[${stamp()}] ${tag} ${d}`); } catch { /* ignore */ }
  };
  child.stdout.on('data', (d) => { process.stdout.write(`[ccgadesktop] ${d}`); writeLog(' ', d); });
  child.stderr.on('data', (d) => { process.stderr.write(`[ccgadesktop!] ${d}`); writeLog('!', d); });
  child.on('exit', (code) => console.log(`[ccgadesktop] 子进程退出（code=${code}）`));
  return child;
}

// Windows 进程树清理：必须 /T 才能带走 claude 等孙进程
function killChildTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } catch { /* ignore */ }
  try { child.kill(); } catch { /* ignore */ }
}

module.exports = { ensureServer, killChildTree, probeServer, findFreePort };
