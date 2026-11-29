// 复审验证：服务端访问控制（起一个临时实例，逐项打点）
// 用法: node tests/access-security.test.mjs <port> <lanIp> [lanMode=0|1]
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(`${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/package.json`);
const WebSocket = require('ws');

const PORT = Number(process.argv[2] || 3010);
const LAN = process.argv[3] || '192.168.1.100';
const LAN_MODE = process.argv[4] === '1';

const env = { ...process.env, CCGADESKTOP_DIR: (process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server') };
if (LAN_MODE) env.CCGADESKTOP_ALLOW_LAN = '1'; else delete env.CCGADESKTOP_ALLOW_LAN;
const DESKTOP = process.env.CCGADESKTOP_DESKTOP || 'D:/ccgadesktop/desktop';
const hostPath = path.join(DESKTOP, 'src', 'ccgadesktop', 'ccgadesktop-host.mjs');
const host = spawn(process.execPath, [hostPath, '--port', String(PORT)], { env, windowsHide: true });
let hostLog = '';
host.stdout.on('data', (d) => { hostLog += d; });
host.stderr.on('data', (d) => { hostLog += d; });

const waitReady = () => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('READY 超时\n' + hostLog)), 20000);
  const iv = setInterval(() => { if (/READY \d+/.test(hostLog)) { clearTimeout(t); clearInterval(iv); resolve(); } }, 100);
});

async function http(url, { origin, hostHeader, method = 'GET' } = {}) {
  // 用 node:http 以便自定义 Host 头（fetch 不允许改 Host）
  const { request } = await import('node:http');
  const u = new URL(url);
  return new Promise((resolve) => {
    const headers = {};
    if (origin) headers.Origin = origin;
    if (hostHeader) headers.Host = hostHeader;
    const req = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, timeout: 3000 }, (res) => {
      res.destroy();
      resolve({ status: res.statusCode, acao: res.headers['access-control-allow-origin'] || '' });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 'timeout' }); });
    req.on('error', (e) => resolve({ status: e.code || e.message }));
    req.end();
  });
}

function ws(url, origin) {
  return new Promise((resolve) => {
    const opts = origin ? { origin } : {};
    const s = new WebSocket(url, opts);
    const t = setTimeout(() => { try { s.terminate(); } catch {} resolve('timeout'); }, 4000);
    s.on('open', () => { clearTimeout(t); s.close(); resolve('open'); });
    s.on('unexpected-response', (_req, res) => { clearTimeout(t); resolve('rejected ' + res.statusCode); });
    s.on('error', (e) => { clearTimeout(t); resolve('error ' + (e.code || e.message)); });
  });
}

const results = [];
function check(name, got, expect) {
  const ok = typeof expect === 'function' ? expect(got) : got === expect;
  results.push(ok);
  console.log(`${ok ? '✓' : '✗'} ${name.padEnd(46)} → ${typeof got === 'object' ? JSON.stringify(got) : got}`);
}

try {
  await waitReady();
  const B = `http://127.0.0.1:${PORT}`;
  console.log(`— 模式：${LAN_MODE ? '局域网模式 CCGADESKTOP_ALLOW_LAN=1' : '默认（仅本机）'}，端口 ${PORT} —`);
  check('本机 127.0.0.1 打开 UI', (await http(B + '/')).status, 200);
  check('本机 localhost 打开 UI', (await http(`http://localhost:${PORT}/`)).status, 200);
  if (!LAN_MODE) {
    check(`局域网 IP ${LAN} 访问（应连不上）`, (await http(`http://${LAN}:${PORT}/`)).status, (s) => s !== 200);
    check('DNS 重绑定（Host: evil.com）', (await http(B + '/', { hostHeader: `evil.com:${PORT}` })).status, 403);
    check('事件流 · 面板监视器 Origin 127.0.0.1:9411', await http(B + '/tool-events', { origin: 'http://127.0.0.1:9411' }), (r) => r.status === 200 && r.acao === 'http://127.0.0.1:9411');
    check('事件流 · 外部网站 Origin', (await http(B + '/tool-events', { origin: 'https://evil.example' })).status, 403);
    check('事件流 · null Origin（file:// / 沙箱 iframe）', (await http(B + '/tool-events', { origin: 'null' })).status, 403);
    check('事件流 · 无 Origin（桌面应用 Node 客户端）', await http(B + '/tool-events'), (r) => r.status === 200 && !r.acao);
    check('WS · UI 页 Origin http://localhost', await ws(`ws://127.0.0.1:${PORT}`, `http://localhost:${PORT}`), 'open');
    check('WS · 无 Origin（本机脚本）', await ws(`ws://127.0.0.1:${PORT}`), 'open');
    check('WS · 外部网站 Origin（应拒绝）', await ws(`ws://127.0.0.1:${PORT}`, 'https://evil.example'), (s) => /^rejected 40[13]/.test(s));
    check('WS · null Origin（应拒绝）', await ws(`ws://127.0.0.1:${PORT}`, 'null'), (s) => /^rejected 40[13]/.test(s));
  } else {
    check(`局域网 IP ${LAN} 访问（局域网模式应可达）`, (await http(`http://${LAN}:${PORT}/`)).status, 200);
    check('WS · 局域网同源 Origin', await ws(`ws://${LAN}:${PORT}`, `http://${LAN}:${PORT}`), 'open');
    check('WS · 外部网站 Origin（仍应拒绝）', await ws(`ws://${LAN}:${PORT}`, 'https://evil.example'), (s) => /^rejected 40[13]/.test(s));
  }
  const fail = results.filter((x) => !x).length;
  console.log(fail ? `\n✗ ${fail} 项未通过` : `\n✓ 全部 ${results.length} 项通过`);
  const lines = hostLog.split(/\r?\n/).filter((l) => /ccgadesktop 已启动|源码目录|拒绝连接/.test(l));
  console.log('\n[host 日志摘录]\n' + lines.join('\n'));
} catch (e) {
  console.log('测试异常:', e.message);
} finally {
  try { host.kill(); } catch {}
  setTimeout(() => process.exit(0), 300);
}
