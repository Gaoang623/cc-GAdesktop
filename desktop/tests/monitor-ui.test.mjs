// 操作监视器页面：真实 HTML + 假 EventSource；不连接正式服务。
// 用法：PLAYWRIGHT_CORE_PATH=<路径> node tests/monitor-ui.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const here = dirname(fileURLToPath(import.meta.url));
const output = process.env.UI_AUDIT_DIR || 'D:/tmp/ccgadesktop-monitor-ui';
await mkdir(join(output, 'browser-tmp'), { recursive: true });
process.env.TEMP = process.env.TMP = join(output, 'browser-tmp');
const html = await readFile(join(here, '../src/panel/action-monitor.html'));
const server = createServer((_q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(html); });
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const browser = await chromium.launch({ headless: true, ...(process.env.UI_BROWSER_PATH ? { executablePath: process.env.UI_BROWSER_PATH } : { channel: 'msedge' }) });
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('PASS ' + name); }
  catch (e) { results.push(false); console.error('FAIL ' + name + ': ' + String(e.message).split('\n').slice(0, 5).join(' | ')); }
}
try {
  const context = await browser.newContext({ viewport: { width: 640, height: 900 } });
  await context.addInitScript(() => {
    window.EventSource = class { constructor() { window.__es = this; setTimeout(() => this.onopen?.({}), 0); } };
  });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.__es);
  const emit = d => page.evaluate(d => window.__es.onmessage({ data: JSON.stringify(d) }), d);
  const ts = Date.now();
  await emit({ phase: 'start', id: 'a', tool: 'Read', label: '读取文件', detail: 'D:/a/' + 'long/'.repeat(80) + 'b.txt', ts, sessionId: 'S1', sessionTitle: '前端改版' });
  await emit({ phase: 'end', id: 'a', ok: true, result: '第一行\n第二行', ts: ts + 1 });
  await emit({ phase: 'start', id: 'b', tool: 'Bash', label: '执行命令', detail: 'npm test', ts: ts + 2, sessionId: 'S2', sessionTitle: '另一个任务' });
  const row = id => page.locator(`.it[data-id="${id}"]`);

  await test('每条一行，显示时间、动作、对象、会话名', async () => {
    const box = await row('a').boundingBox(); assert.ok(box.height <= 36, '行高 ' + box.height);
    const text = await row('a').innerText();
    assert.match(text, /读取文件/); assert.match(text, /前端改版/); assert.match(text, /\d\d:\d\d:\d\d/);
    assert.match(await row('b').innerText(), /另一个任务/);
    const over = await page.evaluate(() => document.getElementById('list').scrollWidth - document.getElementById('list').clientWidth);
    assert.ok(over <= 0, '横向溢出 ' + over);
  });
  await test('结果默认收起，点开才看，再次渲染不丢展开状态', async () => {
    assert.equal(await row('a').locator('.rs').isVisible(), false);
    const firstLine = { position: { x: 20, y: 12 } }; // 第一行才是开关，结果区里要能选文字
    await row('a').click(firstLine);
    assert.equal(await row('a').locator('.rs').isVisible(), true);
    assert.match(await row('a').locator('.rs').innerText(), /第一行[\s\S]*第二行/);
    await emit({ phase: 'end', id: 'b', ok: false, result: 'boom', ts: ts + 3 });
    assert.equal(await row('a').locator('.rs').isVisible(), true, '新事件到来后仍是展开的');
    await row('a').locator('.rs').click();
    assert.equal(await row('a').locator('.rs').isVisible(), true, '点结果区不收起');
    await row('a').click(firstLine);
    assert.equal(await row('a').locator('.rs').isVisible(), false);
  });
  await test('键盘可展开', async () => {
    await row('a').focus(); await page.keyboard.press('Enter');
    assert.equal(await row('a').locator('.rs').isVisible(), true);
    await page.keyboard.press('Enter');
  });
  await test('失败和运行中仍看得出来', async () => {
    assert.match(await row('b').getAttribute('class'), /fail/);
    await emit({ phase: 'start', id: 'c', tool: 'Bash', label: '执行命令', detail: 'long', ts: ts + 4 });
    assert.match(await row('c').getAttribute('class'), /run/);
  });
  await test('没有会话名的旧事件也能显示', async () => {
    assert.equal(await row('c').locator('.se').count(), 0);
  });
  await test('文字不小于 12px', async () => {
    const small = await page.evaluate(() => [...document.querySelectorAll('.it *, #hd *')].filter(el => el.children.length === 0 && el.textContent.trim() && el.getClientRects().length && parseFloat(getComputedStyle(el).fontSize) < 12).map(el => el.className));
    assert.deepEqual(small, []);
  });
  await test('卡片透明度没有变', async () => {
    await page.mouse.move(600, 880); await page.waitForTimeout(300);
    assert.equal(await row('a').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(10, 13, 20, 0.3)');
  });
  await test('没有页面错误', async () => { assert.deepEqual(errors, []); });
} finally { await browser.close(); server.close(); }
const failed = results.filter(x => !x).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
