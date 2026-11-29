#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────
// MCP 层冒烟：真实启动 chrome-devtools MCP 进程（读取 ~/.mcp.json 的配置，含
// --browserUrl 过滤代理），走 stdio JSON-RPC 验证：
//   initialize → tools/list → list_pages（必须只见面板、不见 UI）→ navigate_page（驱动面板）
// 用法: npm run mcp:smoke   （应用需先 npm start；配置需先 enable-cdp-mcp --apply）
// ──────────────────────────────────────────────────────────────
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const cfg = JSON.parse(readFileSync(path.join(homedir(), '.mcp.json'), 'utf8'));
const entry = (cfg.mcpServers || {})['chrome-devtools'];
if (!entry) { console.log('❌ ~/.mcp.json 里没有 chrome-devtools（先跑 enable-cdp-mcp --apply）'); process.exit(1); }
console.log('启动 MCP:', entry.command);
console.log('  args:', (entry.args || []).join(' '));

const child = spawn(entry.command, entry.args || [], {
  env: { ...process.env, ...(entry.env || {}) },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

let buf = '';
let nextId = 1;
const pending = new Map();
child.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { console.log('   (非 JSON 输出)', line.slice(0, 140)); continue; }
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
child.stderr.on('data', (d) => {
  const s = d.toString().trim();
  if (s) console.log('   [mcp stderr]', s.split('\n')[0].slice(0, 200));
});

function rpc(method, params, timeoutMs = 45000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(method + ' 超时')), timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function finish(code) {
  try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ }
  process.exit(code);
}

const init = await rpc('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'mcp-smoke', version: '0.1.0' },
});
if (init.error) { console.log('❌ initialize 失败:', JSON.stringify(init.error)); finish(1); }
console.log('✅ initialize:', init.result?.serverInfo?.name, init.result?.serverInfo?.version);
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
await sleep(500);

const tools = await rpc('tools/list');
const names = (tools.result?.tools || []).map((t) => t.name);
console.log('   工具数:', names.length, '| 关键工具存在:', ['list_pages', 'navigate_page', 'take_snapshot'].filter((n) => names.includes(n)).join(', '));

const lp = await rpc('tools/call', { name: 'list_pages', arguments: {} });
if (lp.error) { console.log('❌ list_pages 失败:', JSON.stringify(lp.error)); finish(1); }
const text = (lp.result?.content || []).map((c) => c.text || '').join('\n');
console.log('   list_pages 输出:');
for (const l of text.split('\n')) console.log('     ' + l);
if (/localhost:3000/.test(text)) { console.log('❌ UI 窗口出现在 MCP 视野里（代理失效）！'); finish(1); }

const m = text.match(/^(\d+):/m);
const pageId = m && Number(m[1]);
if (!pageId && pageId !== 0) { console.log('⚠️  未解析出 pageId，跳过导航测试'); finish(0); }
console.log('   选中 pageId =', pageId, '，尝试导航到 github.com …');

const nav = await rpc('tools/call', { name: 'navigate_page', arguments: { pageId, url: 'https://github.com' } }, 60000);
if (nav.error) { console.log('❌ navigate_page 失败:', JSON.stringify(nav.error)); finish(1); }
const navText = (nav.result?.content || []).map((c) => c.text || '').join('\n');
console.log('   navigate_page 返回:', navText.slice(0, 220).replace(/\n/g, ' '));

await sleep(4000);
const lp2 = await rpc('tools/call', { name: 'list_pages', arguments: {} });
const text2 = (lp2.result?.content || []).map((c) => c.text || '').join('\n');
const ok = /github\.com/.test(text2);
console.log(ok ? '✅ MCP 层冒烟通过：面板可被 MCP 发现并成功驱动' : '⚠️  list_pages 未见 github.com（检查面板画面/网络）');
finish(ok ? 0 : 2);
