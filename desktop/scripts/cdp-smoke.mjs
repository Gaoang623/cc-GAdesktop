#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────
// CDP 冒烟 v2（不依赖 Claude）：适配 Chromium 152 的 tab 层级（Electron 同样采用）
//   浏览器级 setAutoAttach → attach 到 tab → 在 tab 会话内再 setAutoAttach → attach 到 page
// 验证：① 端点可枚举且 UI 被代理隐藏 ② tab/page 两级 attach 成功
//      ③ 通过 CDP 驱动面板导航 ④ UI 始终不可见/不受影响
// 用法: npm run cdp:smoke [endpoint]   （应用需先 npm start）
//       SMOKE_ALLOW_UI=1 直连 9222 诊断时允许 UI 可见
// ──────────────────────────────────────────────────────────────
import WebSocket from 'ws';

const base = process.argv[2] || process.env.CDP_BASE || 'http://127.0.0.1:9223';
const TARGET_URL = process.env.SMOKE_URL || 'https://github.com';
const ALLOW_UI = !!process.env.SMOKE_ALLOW_UI;
const j = async (p) => (await fetch(base + p)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => { console.log('❌ ' + msg); process.exit(1); };
const isUi = (t) => !!t && typeof t.url === 'string' && t.url.startsWith('http://localhost:');

let ver;
try { ver = await j('/json/version'); } catch (e) { fail('端点不可达: ' + e.message); }
console.log('✅ /json/version:', ver.Browser || '(未知)', '| ws:', ver.webSocketDebuggerUrl);

const list0 = (await j('/json/list')).filter((t) => t.type === 'page');
console.log('   可见页面:', list0.map((t) => `${JSON.stringify(t.title)} <${t.url}>`).join(' | ') || '(无)');
if (!ALLOW_UI && list0.some(isUi)) fail('UI 窗口泄漏到 /json/list');

const ws = new WebSocket(ver.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 });
let id = 0;
const pageSessions = new Map(); // targetId → { sessionId, info }
const fmt = (t) => `${t.type}:${JSON.stringify(t.title || '')} <${t.url || ''}>`;

const send = (method, params, sessionId) => {
  const msg = { id: ++id, method, params: params || {} };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  return msg.id;
};

ws.on('message', (d) => {
  let m;
  try { m = JSON.parse(d.toString()); } catch { return; }
  if (m.id != null) console.log('   <- 响应 #' + m.id, m.error ? 'ERROR ' + JSON.stringify(m.error) : 'ok');
  if (m.method === 'Target.attachedToTarget') {
    const ti = m.params.targetInfo;
    console.log('   <- attach: ' + fmt(ti));
    if (ti.type === 'tab') {
      // 在 tab 会话内继续 attach 子级（页面）——puppeteer 的原生流程
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{}] }, m.params.sessionId);
    }
    if (ti.type === 'page') {
      send('Runtime.runIfWaitingForDebugger', {}, m.params.sessionId);
      pageSessions.set(ti.targetId, { sessionId: m.params.sessionId, info: ti });
    }
  }
});

await new Promise((r, jj) => { ws.on('open', r); ws.on('error', jj); });
console.log('✅ WS 已连接');

send('Target.setDiscoverTargets', { discover: true });
// puppeteer 原版过滤器（直连时原样、经代理时会被改写；两种都应工作）
send('Target.setAutoAttach', {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: 'page', exclude: true }, {}],
});
await sleep(2500);

console.log('\n== 结果 ==');
for (const s of pageSessions.values()) console.log('   page session:', fmt(s.info));
if (!ALLOW_UI && [...pageSessions.values()].some((s) => isUi(s.info))) fail('UI 页面被 attach（泄漏）');

const candidates = [...pageSessions.values()].filter((s) => !isUi(s.info));
const panel =
  candidates.find((s) => (s.info.url || '').includes('9411') || s.info.title === 'cc-GAdesktop 浏览面板') ||
  candidates[0];
if (!panel) fail('没有 attach 到面板页面（pageSessions 为空或未含面板）');
console.log('✅ 面板已 attach:', fmt(panel.info));

// 驱动面板导航
send('Page.enable', {}, panel.sessionId);
send('Page.navigate', { url: TARGET_URL }, panel.sessionId);
console.log('   已发出 Page.navigate →', TARGET_URL, '（等待加载…）');
await sleep(5000);

const list1 = (await j('/json/list')).filter((t) => t.type === 'page');
if (!ALLOW_UI && list1.some(isUi)) fail('导航后 UI 泄漏');
const host = new URL(TARGET_URL).host;
const hit = list1.find((t) => (t.url || '').includes(host));
console.log('   导航后面板 URL:', hit ? hit.url : (list1[0] && list1[0].url));
// 收尾：把面板导航回起始页（保持界面整洁）
try {
  send('Page.navigate', { url: 'http://127.0.0.1:9411/panel-start' }, panel.sessionId);
  await sleep(800);
} catch { /* ignore */ }

if (hit) {
  console.log('✅ 冒烟全部通过：可见性 / 两级 attach / 面板驱动');
  process.exit(0);
}
console.log('⚠️  面板 URL 未变为目标地址（网络原因？请人工确认面板画面）');
process.exit(2);
