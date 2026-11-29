// 端到端：真实前端 + 真实 ws-handler + 真实 WebSocket + 内存 SDK 替身。不调用模型、不读用户配置。
// 用法：CCGADESKTOP_SERVER=D:/ccgadesktop/server-wt PLAYWRIGHT_CORE_PATH=<路径> node tests/background-e2e.test.mjs
import assert from 'node:assert/strict';
import { register, createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname, sep, join } from 'node:path';
import { defineScenario, defineHistory, defineSessions } from './fixtures/fake-claude-service.mjs';
register('./fixtures/fake-loader.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const FORK = process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server';
const { handleConnection } = await import(`file:///${FORK}/server/ws-handler.js`);
const root = resolve(FORK, 'frontend');
const output = process.env.UI_AUDIT_DIR || 'D:/tmp/ccgadesktop-bg-e2e';
await mkdir(join(output, 'browser-tmp'), { recursive: true });
process.env.TEMP = process.env.TMP = join(output, 'browser-tmp');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const path = resolve(root, '.' + (pathname === '/' ? '/index.html' : decodeURIComponent(pathname)));
  if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
  try { const body = await readFile(path); res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream' }); res.end(body); }
  catch { if (!res.headersSent) res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ server }); wss.on('connection', handleConnection);
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, ...(process.env.UI_BROWSER_PATH ? { executablePath: process.env.UI_BROWSER_PATH } : { channel: 'msedge' }) });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const results = [], errors = [];
const DIR = 'D:/tmp/bg-e2e';
const m = message => ({ message });
const init = sid => m({ type: 'system', subtype: 'init', session_id: sid, cwd: DIR, model: 'fake', skills: [], slash_commands: [] });
const text = (uuid, t, sid) => m({ type: 'assistant', uuid, session_id: sid, message: { content: [{ type: 'text', text: t }] } });
const tool = (uuid, id, sid) => m({ type: 'assistant', uuid, session_id: sid, message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'D:/x.txt' } }] } });
const toolResult = (uuid, id, sid) => m({ type: 'user', uuid, session_id: sid, message: { content: [{ type: 'tool_result', tool_use_id: id, content: '结果' }] } });
const done = uuid => m({ type: 'result', subtype: 'success', result: 'ok', uuid, is_error: false });
let n = 0;
async function test(name, fn) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(name + ': ' + e.message));
  try {
    await page.goto(origin);
    await page.waitForFunction(() => ws && ws.readyState === 1 && document.querySelector('.rb-theme-card.active'));
    const h = {
      page,
      messages: () => page.locator('#messages').textContent(), // 含已收起的过程
      see: t => page.waitForFunction(t => document.querySelector('#messages').textContent.includes(t), t, { timeout: 8000 }),
      badge: id => page.locator(`.session-item[data-session-id="${id}"] .session-activity`),
      async newSession() {
        await page.evaluate(d => { state.cwd = d; state.collapsedGroups[d] = false; updateUIState(); }, DIR);
        await page.locator('#btn-new-session').click();
        await page.waitForFunction(() => state.viewRunId && !state.switchingRun);
      },
      async say(t) {
        await page.locator('#user-input').fill(t);
        await page.locator('#btn-send').click();
      },
      async open(id) {
        await page.evaluate(() => { refreshSessions(); });
        await page.waitForFunction(id => document.querySelector(`.session-item[data-session-id="${id}"]`), id);
        await page.evaluate(() => openDrawer());
        await page.waitForTimeout(240);
        await page.locator(`.session-item[data-session-id="${id}"]`).click();
        await page.waitForFunction(() => state.viewRunId && !state.switchingRun && !state.resumingRun);
      },
    };
    await fn(h);
    results.push(true); console.log('PASS ' + name);
  } catch (e) {
    results.push(false); console.error('FAIL ' + name + ': ' + String(e.message).split('\n').slice(0, 5).join(' | '));
    try { await page.screenshot({ path: join(output, 'fail-' + results.length + '.png') }); } catch {}
  } finally { await context.close(); await new Promise(r => setTimeout(r, 60)); }
}
const session = (sessionId, summary) => ({ sessionId, summary, cwd: DIR });

try {
  await test('开任务、切走、任务继续跑，列表显示状态，切回内容完整', async h => {
    const sid = 'A' + ++n, prompt = '任务甲' + n, gate = deferred(), entered = deferred();
    let aborted = false;
    defineSessions([session(sid, '会话甲'), session('B' + n, '会话乙')]);
    defineHistory('B' + n, async () => [{ type: 'user', uuid: 'bu', message: { role: 'user', content: '乙的旧问题' } }, { type: 'assistant', uuid: 'ba', message: { content: [{ type: 'text', text: '乙的旧回答' }] } }]);
    defineHistory(sid, async () => [{ type: 'user', uuid: 'au', message: { role: 'user', content: prompt } }, { type: 'assistant', uuid: 'a1' + n, message: { content: [{ type: 'text', text: '甲的第一段' }] } }]);
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init(sid), text('a1' + n, '甲的第一段', sid),
      { run: async ({ abortController }) => { abortController.signal.addEventListener('abort', () => { aborted = true; }); entered.resolve(); await gate.promise; } },
      text('a2' + n, '甲的第二段', sid), done('ar' + n)] });
    await h.newSession();
    await h.say(prompt);
    await entered.promise; await h.see('甲的第一段');
    await h.open('B' + n);
    await h.see('乙的旧回答');
    let text1 = await h.messages();
    assert.doesNotMatch(text1, /甲的第一段/, '切走后看不到甲');
    assert.equal(aborted, false, '切走没有打断甲');
    await h.page.waitForFunction(id => document.querySelector(`.session-item[data-session-id="${id}"] .session-activity`)?.dataset.activity === 'running', sid);
    assert.equal(await h.page.locator('#btn-rail-sessions').getAttribute('data-attention'), 'running');
    await h.open(sid);
    await h.see('甲的第一段');
    await h.see(prompt);
    assert.equal(await h.page.evaluate(() => state.turnActive), true, '切回运行中的会话，输入框是运行中');
    gate.resolve();
    await h.see('甲的第二段');
    const final = await h.messages();
    assert.equal(final.split('甲的第一段').length - 1, 1, '第一段不重复');
    assert.equal(final.split(prompt).length - 1, 1, '提示词不重复');
    await h.page.waitForFunction(() => state.turnActive === false);
    assert.equal(aborted, false);
  });
  await test('后台跑完后列表显示有新回复，切回能看到最后的回复', async h => {
    const sid = 'A' + ++n, prompt = '任务丙' + n, gate = deferred(), entered = deferred();
    const B = 'B' + n;
    defineSessions([session(sid, '会话丙'), session(B, '会话丁')]);
    defineHistory(B, async () => []);
    defineHistory(sid, async () => [{ type: 'user', uuid: 'cu', message: { role: 'user', content: prompt } }, { type: 'assistant', uuid: 'c9', message: { content: [{ type: 'text', text: '丙的最终回复' }] } }]);
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init(sid), { run: async () => { entered.resolve(); await gate.promise; } }, text('c9', '丙的最终回复', sid), done('cr' + n)] });
    await h.newSession(); await h.say(prompt); await entered.promise;
    await h.open(B);
    gate.resolve();
    await h.page.waitForFunction(id => document.querySelector(`.session-item[data-session-id="${id}"] .session-activity`)?.dataset.activity === 'done', sid);
    await h.open(sid);
    await h.see('丙的最终回复');
    assert.equal((await h.messages()).split('丙的最终回复').length - 1, 1);
    assert.equal(await h.badge(sid).count(), 0, '看过之后清除标记');
  });
  await test('后台要权限：切回才出卡，批准后继续', async h => {
    const sid = 'A' + ++n, prompt = '任务戊' + n, gate = deferred(), entered = deferred(), B = 'B' + n; let answer;
    defineSessions([session(sid, '会话戊'), session(B, '会话己')]);
    defineHistory(B, async () => []); defineHistory(sid, async () => []);
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init(sid), tool('e1' + n, 'etool' + n, sid),
      { run: async ({ canUseTool, abortController }) => { entered.resolve(); await gate.promise; answer = await canUseTool('Read', { file_path: 'D:/x.txt' }, { toolUseID: 'etool' + n, requestId: 'ereq' + n, signal: abortController.signal, title: '读文件' }); } },
      toolResult('e2' + n, 'etool' + n, sid), text('e3' + n, '戊继续了', sid), done('er' + n)] });
    await h.newSession(); await h.say(prompt); await entered.promise;
    await h.open(B);
    gate.resolve();
    await h.page.waitForFunction(id => document.querySelector(`.session-item[data-session-id="${id}"] .session-activity`)?.dataset.activity === 'waiting', sid);
    assert.equal(await h.page.locator('#permission-dialog').isVisible(), false, '当前会话不弹卡');
    assert.equal(await h.page.locator('#btn-rail-sessions').getAttribute('data-attention'), 'waiting');
    await h.open(sid);
    await h.page.waitForSelector('#permission-dialog', { state: 'visible', timeout: 8000 });
    await h.page.locator('.perm-option[data-action="allow"]').click();
    await h.see('戊继续了');
    assert.equal(answer.behavior, 'allow');
    assert.equal(await h.page.locator(`[data-id="etool${n}"].tool-complete`).count(), 1);
  });
  await test('A 排队的消息切走后，A 空闲时自动发出，不会发到 B', async h => {
    const sid = 'A' + ++n, first = '任务庚' + n, second = '排队的话' + n, gate = deferred(), entered = deferred(), B = 'B' + n; let ranSecond = false;
    defineSessions([session(sid, '会话庚'), session(B, '会话辛')]);
    defineHistory(B, async () => []); defineHistory(sid, async () => []);
    defineScenario(first, { allowBufferedAfterAbort: true, steps: [init(sid), { run: async () => { entered.resolve(); await gate.promise; } }, done('gr' + n)] });
    defineScenario(second, { steps: [init(sid), { run: async () => { ranSecond = true; } }, text('g2' + n, '庚的第二轮', sid), done('gr2' + n)] });
    await h.newSession(); await h.say(first); await entered.promise;
    await h.say(second);
    assert.equal(await h.page.evaluate(() => state.messageQueue.length), 1);
    await h.open(B);
    assert.equal(await h.page.evaluate(() => state.messageQueue.length), 0);
    gate.resolve();
    await h.page.waitForFunction(() => window.__dummy !== 1); // 让事件循环跑一下
    for (let i = 0; i < 40 && !ranSecond; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(ranSecond, true, '第二条在 A 里自动运行');
    assert.doesNotMatch(await h.messages(), /排队的话/, '没有出现在 B 里');
  });
  await test('在 B 上点中断不影响 A', async h => {
    const sid = 'A' + ++n, B = 'B' + n, pa = '任务壬' + n, pb = '任务癸' + n, ga = deferred(), ea = deferred(), gb = deferred(), eb = deferred(); let aAborted = false, bAborted = false;
    defineSessions([session(sid, '会话壬'), session(B, '会话癸')]);
    defineHistory(B, async () => []);
    defineScenario(pa, { allowBufferedAfterAbort: true, steps: [init(sid), { run: async ({ abortController }) => { abortController.signal.addEventListener('abort', () => { aAborted = true; }); ea.resolve(); await ga.promise; } }, done('ir' + n)] });
    defineScenario(pb, { allowBufferedAfterAbort: true, steps: [init(B), { run: async ({ abortController }) => { abortController.signal.addEventListener('abort', () => { bAborted = true; }); eb.resolve(); await gb.promise; } }, done('jr' + n)] });
    await h.newSession(); await h.say(pa); await ea.promise;
    await h.open(B); await h.say(pb); await eb.promise;
    await h.page.locator('#btn-interrupt').click();
    for (let i = 0; i < 30 && !bAborted; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(bAborted, true); assert.equal(aAborted, false);
    gb.resolve(); ga.resolve();
  });
  await test('页面刷新停止所有任务（用户确认保持）', async h => {
    const sid = 'A' + ++n, p = '任务子' + n, g = deferred(), e = deferred(); let aborted = false;
    defineScenario(p, { allowBufferedAfterAbort: true, steps: [init(sid), { run: async ({ abortController }) => { abortController.signal.addEventListener('abort', () => { aborted = true; }); e.resolve(); await g.promise; } }, done('kr' + n)] });
    await h.newSession(); await h.say(p); await e.promise;
    await h.page.reload();
    for (let i = 0; i < 40 && !aborted; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(aborted, true);
    g.resolve();
  });
  await test('没有页面错误', async () => { assert.deepEqual(errors, []); });
} finally {
  await browser.close();
  for (const c of wss.clients) c.terminate();
  wss.close(); server.close();
}
const failed = results.filter(x => !x).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
