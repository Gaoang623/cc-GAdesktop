// 窄导轨界面：真实 frontend 文件 + 内存 WebSocket；不启动后端、不调用模型。
// 用法：CCGADESKTOP_SERVER=D:/ccgadesktop/server-wt PLAYWRIGHT_CORE_PATH=<路径> node tests/rail-ui.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname, sep, join } from 'node:path';
import { runToolDetailCases } from './fixtures/tool-detail-cases.mjs';
import { runProcessGroupCases } from './fixtures/process-group-cases.mjs';
import { runStartScreenCases } from './fixtures/start-screen-cases.mjs';
import { runSteerCases } from './fixtures/steer-cases.mjs';
import { runPolishCases } from './fixtures/polish-cases.mjs';
import { runMotionCases } from './fixtures/motion-cases.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const root = resolve(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server', 'frontend');
const output = process.env.UI_AUDIT_DIR || 'D:/tmp/ccgadesktop-rail-ui';
await mkdir(join(output, 'browser-tmp'), { recursive: true });
process.env.TEMP = process.env.TMP = join(output, 'browser-tmp');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const path = resolve(root, '.' + (pathname === '/' ? '/index.html' : decodeURIComponent(pathname)));
  if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
  try { const body = await readFile(path); res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(body); }
  catch { if (!res.headersSent) res.writeHead(404); res.end(); }
});
await new Promise((ok, no) => { server.once('error', no); server.listen(0, '127.0.0.1', ok); });
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, ...(process.env.UI_BROWSER_PATH ? { executablePath: process.env.UI_BROWSER_PATH } : { channel: 'msedge' }) });
const results = [], pageErrors = [];
const themesFile = JSON.parse((await readFile(join(root, 'rb-themes.json'), 'utf8')).replace(/^\uFEFF/, ''));

async function makePage({ theme = '100ly', width = 1721, height = 1033 } = {}) {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(theme => {
    localStorage.setItem('ccgadesktop-rb-theme', theme);
    window.__sent = [];
    class FakeSocket {
      static OPEN = 1; static CONNECTING = 0;
      constructor() { this.readyState = 0; window.__socket = this; setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0); }
      send(raw) { const d = JSON.parse(raw); window.__sent.push(d); if (d.type === 'get_sessions') this.emit({ type: 'session_list', groups: window.__groups || [] }); }
      emit(d) { this.onmessage?.({ data: JSON.stringify(d) }); }
      close() { this.readyState = 3; this.onclose?.({}); }
    }
    window.WebSocket = FakeSocket;
  }, theme);
  const page = await context.newPage();
  page.on('pageerror', e => pageErrors.push(e.message));
  await page.goto(origin);
  await page.waitForFunction(() => window.__socket?.readyState === 1 && document.querySelector('.rb-theme-card.active'));
  const emit = d => page.evaluate(d => window.__socket.emit(d), d);
  return { page, context, emit };
}
const groups = [{ directory: 'D:/ui', sessions: [
  { sessionId: 'S1', summary: '第一个会话', cwd: 'D:/ui', usage: { inputTokens: 1200, outputTokens: 3400 } },
  { sessionId: 'S2', summary: '第二个会话', cwd: 'D:/ui' },
] }];
async function seed(emit, page) {
  await page.evaluate(g => { window.__groups = g; state.collapsedGroups['D:/ui'] = false; }, groups);
  await emit({ type: 'session_list', groups });
  await emit({ type: 'run_view', runId: 'r1', sessionId: 'S1' });
  await emit({ type: 'status', status: 'ready', cwd: 'D:/ui', sessionId: 'S1', runId: 'r1' });
  await emit({ type: 'run_resumed', runId: 'r1', running: false });
  await page.evaluate(() => { state.sessionId = 'S1'; dom.topbarSessionTitle.textContent = '第一个会话'; updateUIState(); });
}
async function test(name, fn) {
  try { await fn(); results.push({ name, passed: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, passed: false }); console.error('FAIL ' + name + ': ' + String(e.message).split('\n').slice(0, 6).join(' | ')); }
}

try {
  for (const theme of themesFile.themes) {
    await test('主题透明度与配置一致：' + theme.id, async () => {
      const { page, context, emit } = await makePage({ theme: theme.id });
      await seed(emit, page);
      const got = await page.evaluate(() => {
        const css = getComputedStyle(document.documentElement), v = n => css.getPropertyValue(n).trim();
        const alpha = c => { const m = c.match(/rgba?\(([^)]+)\)/); return m ? +(m[1].split(',')[3] ?? 1) : null; };
        const sidebar = getComputedStyle(document.getElementById('sidebar'));
        return { image: +getComputedStyle(document.getElementById('rb-bg-image')).opacity, overlay: alpha(v('--rb-bg-overlay')), blur: parseFloat(v('--blur')),
          glass: alpha(v('--glass-bg')), sidebarVar: alpha(v('--bg-sidebar')), sidebarBg: alpha(sidebar.backgroundColor), sidebarBlur: sidebar.backdropFilter,
          claude: alpha(v('--bubble-claude-bg')) };
      });
      assert.equal(got.image, theme.imageOpacity);
      assert.equal(got.overlay, theme.overlayOpacity);
      assert.equal(got.blur, theme.panelBlur);
      assert.equal(got.glass, theme.panelOpacity);
      assert.equal(got.sidebarBg, got.sidebarVar);
      assert.match(got.sidebarBlur, new RegExp(`blur\\(${theme.panelBlur}px\\)`));
      assert.equal(got.claude, theme.claudeBubbleOpacity);
      await context.close();
    });
  }
  for (const theme of themesFile.themes) {
    await test('输入框后面没有色带，能看到壁纸：' + theme.id, async () => {
      const { page, context, emit } = await makePage({ theme: theme.id });
      await seed(emit, page);
      const r = await page.evaluate(() => { const clear = el => { const c = getComputedStyle(el); return c.backgroundImage === 'none' && c.backgroundColor === 'rgba(0, 0, 0, 0)'; }; const a = document.getElementById('input-area'); const w = getComputedStyle(document.getElementById('input-wrapper')); return { area: clear(a), main: clear(document.getElementById('main')), app: clear(document.getElementById('app')), wrapper: w.backgroundColor }; });
      assert.equal(r.area, true, '#input-area 透明'); assert.equal(r.main, true, '#main 透明'); assert.equal(r.app, true, '#app 透明');
      assert.notEqual(r.wrapper, 'rgba(0, 0, 0, 0)', '输入框自己还有底，文字看得清');
      await page.screenshot({ path: join(output, 'band-' + theme.id + '.png') });
      await context.close();
    });
  }
  await test('界面可见文字不小于 12px', async () => {
    const { page, context, emit } = await makePage();
    await seed(emit, page);
    await emit({ type: 'assistant', content: [{ type: 'text', text: '一段回复' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }], runId: 'r1' });
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('一段回复'));
    const small = await page.evaluate(() => {
      const out = [];
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const el = walk.currentNode.parentElement;
        if (!walk.currentNode.textContent.trim() || !el.getClientRects().length) continue;
        const s = getComputedStyle(el);
        if (s.visibility === 'hidden' || s.display === 'none') continue;
        const size = parseFloat(s.fontSize);
        if (size > 0 && size < 12) out.push(`${el.tagName}.${el.className}:${size}`);
      }
      return [...new Set(out)];
    });
    assert.deepEqual(small, []);
    await context.close();
  });
  await test('字号和圆角只用统一的几档', async () => {
    const files = await Promise.all(['style.css', 'reactbits-theme.css'].map(f => readFile(join(root, f), 'utf8')));
    const css = files.join('\n');
    const raw = [...css.matchAll(/font-size:\s*([0-9.]+)px/g)].map(m => m[1]);
    assert.deepEqual([...new Set(raw)], [], '不再有写死的 px 字号');
    const radii = [...css.matchAll(/border-radius:\s*([0-9.]+)px\s*(?:!important)?;/g)].map(m => m[1]);
    assert.deepEqual([...new Set(radii)], [], '不再有写死的单值圆角');
  });
  const open = () => page.evaluate(() => document.body.classList.contains('sidebar-open'));
  const { page, emit } = await makePage();
  await seed(emit, page);
  const settle = () => page.waitForTimeout(260);
  await page.evaluate(() => document.body.classList.remove('sidebar-open'));

  await test('会话列表默认收起，导轨可见', async () => {
    assert.equal(await open(), false);
    const r = await page.evaluate(() => { const a = document.getElementById('rail').getBoundingClientRect(), b = document.getElementById('sidebar'); return { w: a.width, x: a.x, right: b.getBoundingClientRect().right, vis: getComputedStyle(b).visibility }; });
    assert.ok(r.w >= 44 && r.w <= 60, '导轨约 52px，实际 ' + r.w); assert.equal(r.x, 0);
    assert.ok(r.right <= 60); assert.equal(r.vis, 'hidden');
    await page.mouse.move(800, 400);
  });
  await test('点图标打开列表，选会话后收起', async () => {
    await page.locator('#btn-rail-sessions').click(); await settle();
    assert.equal(await open(), true);
    assert.equal(await page.locator('#btn-rail-sessions').getAttribute('aria-expanded'), 'true');
    const x = await page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().x);
    assert.ok(x >= 44 && x <= 60, '列表贴着导轨');
    await page.locator('.session-item[data-session-id="S2"]').click();
    assert.equal(await open(), false);
    assert.equal((await page.evaluate(() => window.__sent.filter(m => m.type === 'resume_session').at(-1))).sessionId, 'S2');
    await seed(emit, page); await settle();
  });
  await test('点外面和 Esc 都能收起列表', async () => {
    await page.locator('#btn-rail-sessions').click(); await settle();
    await page.mouse.click(1000, 500); assert.equal(await open(), false);
    await page.locator('#btn-rail-sessions').click(); await settle();
    await page.keyboard.press('Escape'); assert.equal(await open(), false);
    await settle();
  });
  await test('再点一次图标收起', async () => {
    await page.locator('#btn-rail-sessions').click(); await settle();
    await page.locator('#btn-rail-sessions').click(); assert.equal(await open(), false); await settle();
  });
  await test('搜索图标和 / 快捷键打开列表并聚焦搜索框', async () => {
    await page.locator('#btn-rail-search').click(); await settle();
    assert.equal(await open(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'session-search-input');
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await settle();
    assert.equal(await open(), false);
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('/'); await settle();
    assert.equal(await open(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'session-search-input');
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await settle();
  });
  await test('列表行没有比例条和 token 数字，悬停提示含用量', async () => {
    await emit({ type: 'session_list', groups });
    await emit({ type: 'session_usage', items: { S2: { inputTokens: 5000, outputTokens: 700 } } });
    const row = await page.evaluate(() => { const rows = [...document.querySelectorAll('.session-item')]; return rows.map(r => ({ bar: r.querySelectorAll('.session-usage-bar').length, usage: r.querySelectorAll('.session-usage').length, title: r.title, text: r.innerText })); });
    assert.deepEqual(row.map(r => r.bar + r.usage), [0, 0]);
    assert.match(row[0].title, /输入/); assert.match(row[1].title, /输入/);
    assert.doesNotMatch(row[0].text, /↑|↓/);
  });
  await test('顶栏单行，标题过长时省略，1000px 宽也不换行', async () => {
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.evaluate(() => { dom.topbarSessionTitle.textContent = '这是一个非常长的会话标题'.repeat(20); state.sessionUsage = { input: 17000, output: 26000, cacheRead: 2800000, cacheWrite: 0, cost: 6.02 }; updateTopbarUsage(); });
    const r = await page.evaluate(() => { const t = document.getElementById('topbar'), a = document.querySelector('.topbar-actions'); const title = document.getElementById('topbar-session-title'); return { h: t.getBoundingClientRect().height, actH: a.getBoundingClientRect().height, over: t.scrollWidth - t.clientWidth, ell: getComputedStyle(title).textOverflow, clipped: title.scrollWidth > title.clientWidth, right: a.getBoundingClientRect().right, width: t.getBoundingClientRect().right }; });
    assert.ok(r.h <= 48, '顶栏高度 ' + r.h); assert.ok(r.actH <= 40); assert.ok(r.over <= 0);
    assert.equal(r.ell, 'ellipsis'); assert.equal(r.clipped, true); assert.ok(r.right <= r.width);
    await page.setViewportSize({ width: 1721, height: 1033 });
    await page.evaluate(() => { dom.topbarSessionTitle.textContent = '第一个会话'; });
  });
  await test('费用默认只显示金额，点开看明细', async () => {
    assert.equal(await page.locator('#topbar-cost').innerText(), '$6.02');
    assert.equal(await page.locator('#topbar-usage').isVisible(), false);
    await page.locator('#topbar-cost').click();
    assert.equal(await page.locator('#topbar-usage').isVisible(), true);
    assert.match(await page.locator('#topbar-usage').innerText(), /输入 .*输出/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#topbar-usage').isVisible(), false);
    await page.evaluate(() => resetSessionUsage());
    assert.equal(await page.locator('#topbar-cost').isVisible(), false);
  });
  await test('连接正常只有圆点，断开才显示文字', async () => {
    const box = () => page.evaluate(() => { const el = document.querySelector('.topbar-status'); return { text: el.innerText.trim(), font: parseFloat(getComputedStyle(el).fontSize), dot: el.querySelector('i').getBoundingClientRect().width }; });
    let r = await box(); assert.ok(r.dot > 0); assert.equal(r.font, 0);
    await page.evaluate(() => setConnectionStatus('connecting', '重新连接中...'));
    r = await box(); assert.ok(r.font >= 12); assert.match(r.text, /连接中/);
    await page.evaluate(() => setConnectionStatus('connected', '已连接'));
  });
  await test('更多菜单含深浅色、导出，点外面和 Esc 收起，键盘可操作', async () => {
    assert.equal(await page.locator('#topbar-more-menu').isVisible(), false);
    await page.locator('#btn-topbar-more').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#topbar-more-menu').isVisible(), true);
    assert.equal(await page.locator('#btn-topbar-more').getAttribute('aria-expanded'), 'true');
    const items = await page.evaluate(() => [...document.querySelectorAll('#topbar-more-menu .more-item')].map(b => b.dataset.label));
    assert.ok(items.some(x => /深浅色/.test(x))); assert.ok(items.some(x => /导出/.test(x)));
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.closest('#topbar-more-menu') !== null), true);
    const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement); return c.outlineStyle !== 'none' || c.boxShadow !== 'none'; });
    assert.equal(ring, true, '键盘焦点可见');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#topbar-more-menu').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-topbar-more');
    await page.locator('#btn-topbar-more').click();
    await page.mouse.click(700, 500);
    assert.equal(await page.locator('#topbar-more-menu').isVisible(), false);
  });
  await test('原有功能都还能用', async () => {
    const before = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.locator('#btn-topbar-more').click();
    await page.locator('#btn-theme-toggle').click();
    assert.notEqual(await page.evaluate(() => document.documentElement.dataset.theme), before);
    await page.locator('#btn-topbar-more').click();
    await page.locator('#btn-theme-toggle').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), before);
    await page.locator('#btn-rb-theme').click(); await settle();
    assert.equal(await page.locator('#rb-theme-panel').evaluate(el => el.classList.contains('open')), true);
    await page.locator('#btn-rb-theme').click(); await settle();
    await page.locator('#btn-theme-color').click(); await settle();
    assert.equal(await page.locator('#theme-color-panel').isVisible(), true);
    await page.locator('#btn-theme-color').click(); await settle();
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('#rail button')].every(b => b.getBoundingClientRect().right <= 60)), true);
    for (const id of ['btn-new-session', 'btn-pick-dir', 'btn-cmds', 'btn-skills', 'btn-mcp', 'btn-perm', 'btn-model', 'btn-more', 'btn-send'])
      assert.equal(await page.locator('#' + id).isVisible(), true, id + ' 可见');
    await page.locator('#btn-rail-sessions').click(); await settle();
    for (const id of ['btn-new-directory', 'btn-refresh', 'session-search-input'])
      assert.equal(await page.locator('#' + id).isVisible(), true, id + ' 可见');
    await page.keyboard.press('Escape'); await settle();
  });
  await test('背景主题面板开在导轨旁边，不超出窗口', async () => {
    await page.locator('#btn-rb-theme').click(); await settle();
    const r = await page.locator('#rb-theme-panel').evaluate(el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, w: innerWidth, h: innerHeight }; });
    assert.ok(r.left >= 52 && r.left <= 72, '贴着导轨 ' + r.left);
    assert.ok(r.bottom <= r.h && r.top >= 0 && r.right <= r.w, '在窗口内');
    await page.locator('#btn-rb-theme').click(); await settle();
  });
  await test('新建会话按钮可用，点后收起列表', async () => {
    await page.locator('#btn-rail-sessions').click(); await settle();
    await page.locator('#btn-new-session').click();
    assert.equal(await open(), false);
    assert.ok(await page.evaluate(() => window.__sent.some(m => m.type === 'create_session')));
    await seed(emit, page); await settle();
  });
  await test('Claude 消息贴左、用户消息贴右，宽度不超过 720px，长代码不撑破', async () => {
    await emit({ type: 'user_echo', content: '问题', runId: 'r1' });
    await emit({ type: 'assistant', content: [{ type: 'text', text: '长回复'.repeat(200) + '\n\n\`\`\`\n' + 'x'.repeat(2000) + '\n\`\`\`' }], runId: 'r1' });
    await page.waitForFunction(() => document.querySelector('#messages pre'));
    const r = await page.evaluate(() => {
      const c = [...document.querySelectorAll('.message.claude')].at(-1).getBoundingClientRect(), i = document.getElementById('input-wrapper').getBoundingClientRect(), m = document.getElementById('messages').getBoundingClientRect(), pre = document.querySelector('#messages pre');
      const u = [...document.querySelectorAll('.message.user')].at(-1).getBoundingClientRect();
      return { userRightGap: m.right - u.right, w: c.width, input: i.width, leftGap: c.left - m.left, rightGap: m.right - c.right, inputCenter: i.left + i.width / 2, mainCenter: m.left + m.width / 2, over: document.getElementById('messages').scrollWidth - document.getElementById('messages').clientWidth, preScroll: pre.scrollWidth > pre.clientWidth };
    });
    assert.ok(r.w <= 720, '对话宽 ' + r.w); assert.ok(r.input <= 720, '输入框宽 ' + r.input);
    assert.ok(Math.abs(r.inputCenter - r.mainCenter) < 12, '输入框居中');
    assert.ok(r.leftGap <= 24, 'Claude 消息贴左 ' + r.leftGap);
    assert.ok(r.userRightGap <= 24, '用户消息贴右 ' + r.userRightGap);
    assert.ok(r.over <= 0, '没有横向溢出'); assert.equal(r.preScroll, true);
  });
  await test('后台有动静时，导轨的会话图标给出提示', async () => {
    const mark = () => page.locator('#btn-rail-sessions').getAttribute('data-attention');
    assert.equal(await mark(), null);
    await emit({ type: 'session_activity', runId: 'r9', sessionId: 'S2', activity: 'running' });
    assert.equal(await mark(), 'running');
    await emit({ type: 'session_activity', runId: 'r9', sessionId: 'S2', activity: 'waiting' });
    assert.equal(await mark(), 'waiting');
    await emit({ type: 'session_activity', runId: 'r9', sessionId: 'S2', activity: 'idle' });
    assert.equal(await mark(), 'done');
    await page.evaluate(() => { delete state.activityByRun.r9; delete state.runBySession.S2; renderAllSessionActivity(); });
    assert.equal(await mark(), null);
  });
  await test('窄窗口：无横向溢出，抽屉里能新建会话', async () => {
    await page.setViewportSize({ width: 375, height: 700 }); await settle();
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(over <= 0, '溢出 ' + over);
    assert.equal(await page.locator('#btn-sidebar-toggle').isVisible(), true);
    await page.locator('#btn-sidebar-toggle').click(); await settle();
    assert.equal(await page.locator('#btn-new-session').isVisible(), true);
    assert.equal(await page.locator('#btn-rail-search').isVisible(), true);
    await page.keyboard.press('Escape'); await settle();
    await page.setViewportSize({ width: 1721, height: 1033 }); await settle();
  });
  await test('滑出列表没有被顶栏遮挡，按钮真的点得到', async () => {
    await page.locator('#btn-rail-sessions').click(); await settle();
    const hit = await page.evaluate(() => ['btn-new-directory', 'btn-refresh', 'session-search-input'].map(id => { const b = document.getElementById(id), r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return [id, !!top && (top === b || b.contains(top) || top.contains(b))]; }));
    for (const [id, ok] of hit) assert.equal(ok, true, id + ' 被遮挡');
    const title = await page.evaluate(() => { const t = document.querySelector('.drawer-title'), r = t.getBoundingClientRect(); return document.elementFromPoint(r.left + 4, r.top + r.height / 2) === t; });
    assert.equal(title, true, '“会话”标题被遮挡');
    await page.keyboard.press('Escape'); await settle();
  });
  await test('主题颜色按钮平时不高亮', async () => {
    await page.mouse.move(800, 400); await settle();
    const bg = await page.locator('#btn-theme-color').evaluate(el => { const c = getComputedStyle(el); return [c.backgroundColor, c.backgroundImage].join(' '); });
    assert.equal(bg, 'rgba(0, 0, 0, 0) none');
  });
  await test('更多菜单每一项都有图标', async () => {
    const bridge = require(resolve(process.env.CCGADESKTOP_DESKTOP || 'D:/ccgadesktop-wt', 'src/bridge/ui-bridge.js'));
    await page.evaluate(() => { window.ccGAdesktop = window.ccGAdesktop || { zoomStep() {}, togglePanel() {}, setPanelWidth() {} }; });
    await page.evaluate(bridge.INJECT_JS);
    const missing = await page.evaluate(() => [...document.querySelectorAll('#topbar-more-menu .more-item')].filter(b => !b.querySelector('svg')).map(b => b.id));
    assert.deepEqual(missing, []);
  });
  await test('桌面外壳把文字大小和面板开关放进更多菜单', async () => {
    const bridge = require(resolve(process.env.CCGADESKTOP_DESKTOP || 'D:/ccgadesktop-wt', 'src/bridge/ui-bridge.js'));
    assert.ok(bridge.INJECT_JS, 'ui-bridge 导出注入脚本');
    await page.evaluate(() => { window.__calls = []; window.ccGAdesktop = { zoomStep: d => window.__calls.push(['zoom', d]), togglePanel: () => window.__calls.push(['panel']), setPanelWidth: () => {} }; });
    await page.evaluate(bridge.INJECT_JS);
    await page.locator('#btn-topbar-more').click();
    for (const id of ['ccdesk-zoom-out', 'ccdesk-zoom-in', 'ccdesk-toggle']) {
      const inMenu = await page.locator('#' + id).evaluate(el => !!el.closest('#topbar-more-menu') && el.classList.contains('more-item') && !!el.dataset.label);
      assert.equal(inMenu, true, id + ' 在菜单里');
    }
    await page.locator('#ccdesk-zoom-in').click();
    assert.deepEqual(await page.evaluate(() => window.__calls), [['zoom', 0.1]]);
    assert.equal(await page.locator('#topbar-more-menu').isVisible(), true, '调字号时菜单不收起');
    await page.locator('#ccdesk-toggle').click();
    assert.equal(await page.locator('#topbar-more-menu').isVisible(), false);
    assert.equal(await page.evaluate(() => document.querySelector('.topbar-actions > #ccdesk-toggle')), null);
  });
  await seed(emit, page);
  await page.screenshot({ path: join(output, 'rail-closed.png') });
  await page.locator('#btn-rail-sessions').click(); await settle();
  await page.screenshot({ path: join(output, 'rail-drawer.png') });
  await page.keyboard.press('Escape'); await settle();
  await page.locator('#btn-topbar-more').click();
  await page.screenshot({ path: join(output, 'rail-menu.png') });
  await page.context().close();
  const reply = await makePage();
  await seed(reply.emit, reply.page);
  const rp = reply.page, re = reply.emit;
  let seqNo = 0;
  const seq = async () => {
    const n = ++seqNo; // 每一轮用新的 ID，否则会被当成重复消息
    await rp.evaluate(() => { dom.messages.innerHTML = ''; });
    await re({ type: 'user_echo', content: '帮我看一下', clientId: 900 + n, runId: 'r1' });
    await re({ type: 'assistant', uuid: 'g1-' + n, content: [{ type: 'text', text: '先读文件' }], runId: 'r1' });
    await re({ type: 'assistant', uuid: 'g2-' + n, content: [{ type: 'tool_use', id: 'tt1', name: 'Read', input: { file_path: 'D:/a/b.txt' } }], runId: 'r1' });
    await re({ type: 'tool_result', tool_use_id: 'tt1', content: '文件内容', runId: 'r1' });
    await re({ type: 'assistant', uuid: 'g3-' + n, content: [{ type: 'tool_use', id: 'tt2', name: 'Bash', input: { command: 'npm test' } }], runId: 'r1' });
    await re({ type: 'tool_result', tool_use_id: 'tt2', content: 'boom', is_error: true, runId: 'r1' });
    await re({ type: 'assistant', uuid: 'g4-' + n, content: [{ type: 'text', text: '看完了' }], runId: 'r1' });
    await rp.waitForFunction(() => document.querySelector('#messages').textContent.includes('看完了'));
  };
  await test('连续的文字和工具合成一个气泡，头像只有一个', async () => {
    await seq();
    const r = await rp.evaluate(() => {
      const ms = [...document.querySelectorAll('#messages .message.claude')];
      return { n: ms.length, avatars: ms.filter(m => getComputedStyle(m, '::before').display !== 'none').length, gaps: ms.slice(1).map((m, i) => Math.abs(m.getBoundingClientRect().top - ms[i].getBoundingClientRect().bottom)), widths: new Set(ms.map(m => Math.round(m.getBoundingClientRect().width))).size };
    });
    assert.ok(r.n >= 2); assert.equal(r.avatars, 1);
    assert.ok(r.gaps.every(g => g <= 1), '气泡之间没有缝：' + r.gaps); assert.equal(r.widths, 1);
  });
  await test('用户发言后是新的一组，头像重新出现', async () => {
    await re({ type: 'status', status: 'idle', runId: 'r1' });
    await re({ type: 'user_echo', content: '再问一句', clientId: 92, runId: 'r1' });
    await re({ type: 'assistant', uuid: 'g5', content: [{ type: 'text', text: '第二组' }], runId: 'r1' });
    await rp.waitForFunction(() => document.querySelector('#messages').textContent.includes('第二组'));
    const avatars = await rp.evaluate(() => [...document.querySelectorAll('#messages .message.claude')].filter(m => getComputedStyle(m, '::before').display !== 'none').length);
    assert.equal(avatars, 2);
  });
  await test('工具默认一行，显示动作和对象，点开看详情', async () => {
    await seq();
    const row = rp.locator('[data-id="tt1"]');
    const box = await row.boundingBox(); assert.ok(box.height <= 34, '行高 ' + box.height);
    const text = await row.innerText();
    assert.match(text, /读取文件/); assert.match(text, /b\.txt/);
    assert.equal(await row.locator('.tool-detail').isVisible(), false);
    const firstLine = { position: { x: 12, y: 12 } }; // 第一行才是开关，详情区里要能选文字
    await row.click(firstLine);
    assert.equal(await row.locator('.tool-detail').isVisible(), true);
    assert.match(await row.locator('.tool-detail').innerText(), /D:\/a\/b\.txt[\s\S]*文件内容/);
    assert.equal(await row.getAttribute('aria-expanded'), 'true');
    await row.locator('.tool-detail pre').first().click();
    assert.equal(await row.locator('.tool-detail').isVisible(), true, '点详情区不收起');
    await row.click(firstLine);
    assert.equal(await row.locator('.tool-detail').isVisible(), false);
    await row.focus(); await rp.keyboard.press('Enter');
    assert.equal(await row.locator('.tool-detail').isVisible(), true, '键盘可展开');
    await rp.keyboard.press('Enter');
  });
  await test('失败的工具有明确状态', async () => {
    assert.equal(await rp.locator('[data-id="tt2"].tool-error').count(), 1);
    assert.match(await rp.locator('[data-id="tt2"]').innerText(), /执行命令/);
    assert.match(await rp.locator('[data-id="tt2"]').innerText(), /npm test/);
  });
  await test('超长命令不撑破气泡', async () => {
    await re({ type: 'assistant', uuid: 'g6', content: [{ type: 'tool_use', id: 'tt3', name: 'Bash', input: { command: 'x'.repeat(3000) } }], runId: 'r1' });
    const r = await rp.locator('[data-id="tt3"]').evaluate(el => { const b = el.getBoundingClientRect(), m = el.closest('.message').getBoundingClientRect(); return { h: b.height, inside: b.right <= m.right + 1, over: document.getElementById('messages').scrollWidth - document.getElementById('messages').clientWidth }; });
    assert.ok(r.h <= 34); assert.equal(r.inside, true); assert.ok(r.over <= 0);
  });
  await test('历史记录和实时显示结构一致', async () => {
    await rp.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = false; state.isThinking = false; }); // 切换会话时这两个状态已被清掉
    await re({ type: 'history', sessionId: 'S1', runId: 'r1', messages: [
      { type: 'user', uuid: 'h1', message: { role: 'user', content: '历史问题' } },
      { type: 'assistant', uuid: 'h2', message: { content: [{ type: 'text', text: '历史回答' }] } },
      { type: 'assistant', uuid: 'h3', message: { content: [{ type: 'tool_use', id: 'ht1', name: 'Read', input: { file_path: 'D:/h.txt' } }] } },
      { type: 'user', uuid: 'h4', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ht1', content: '历史内容' }] } },
      { type: 'assistant', uuid: 'h5', message: { content: [{ type: 'text', text: '历史结束' }] } },
    ] });
    await rp.waitForFunction(() => document.querySelector('#messages').textContent.includes('历史结束'));
    const r = await rp.evaluate(() => {
      const ms = [...document.querySelectorAll('#messages .message.claude')];
      return { avatars: ms.filter(m => getComputedStyle(m, '::before').display !== 'none').length, text: document.querySelector('[data-id="ht1"]')?.textContent || '' };
    });
    assert.equal(r.avatars, 1); assert.match(r.text, /读取文件/); assert.match(r.text, /h\.txt/);
    assert.equal(await rp.locator('[data-id="ht1"].tool-complete').count(), 1, '历史里已完成的工具显示完成');
    assert.equal(await rp.locator('[data-id="ht1"] .tool-spinner').count(), 0);
    await rp.locator('.process-summary').first().click();
    await rp.locator('[data-id="ht1"]').click({ position: { x: 12, y: 12 } });
    assert.match(await rp.locator('[data-id="ht1"] .tool-detail').innerText(), /历史内容/);
  });
  await test('错误提示不会并进回复气泡', async () => {
    await seq();
    await re({ type: 'error', message: '合成错误', runId: 'r1' });
    await rp.waitForFunction(() => document.querySelector('#messages').textContent.includes('合成错误'));
    await re({ type: 'assistant', uuid: 'g9', content: [{ type: 'text', text: '错误之后' }], runId: 'r1' });
    await rp.waitForFunction(() => document.querySelector('#messages').textContent.includes('错误之后'));
    const last = await rp.evaluate(() => getComputedStyle([...document.querySelectorAll('#messages .message.claude')].at(-1), '::before').display);
    assert.notEqual(last, 'none');
  });
  await test('文案不再出现开发者用语', async () => {
    const src = await readFile(join(root, 'app.js'), 'utf8');
    for (const word of ['观测不完整', '已观测', '观测结束', '前端观测']) assert.equal(src.includes(word), false, word);
  });
  await test('处理中指示器始终在最后，不把气泡拆开', async () => {
    await rp.evaluate(() => { dom.messages.innerHTML = ''; });
    await re({ type: 'user_echo', content: '指示器', clientId: 880, runId: 'r1' });
    await re({ type: 'status', status: 'thinking', runId: 'r1' });
    await rp.waitForSelector('#thinking-indicator');
    await re({ type: 'assistant', uuid: 'i1', content: [{ type: 'text', text: '第一段' }], runId: 'r1' });
    await re({ type: 'assistant', uuid: 'i2', content: [{ type: 'tool_use', id: 'it1', name: 'Read', input: { file_path: 'x' } }], runId: 'r1' });
    await rp.waitForFunction(() => document.querySelector('[data-id="it1"]'));
    const r = await rp.evaluate(() => { const box = document.getElementById('messages'), ind = document.getElementById('thinking-indicator'); return { last: !ind || box.lastElementChild === ind, avatars: [...box.querySelectorAll('.message.claude')].filter(m => getComputedStyle(m, '::before').display !== 'none').length }; });
    assert.equal(r.last, true); assert.equal(r.avatars, 1);
    await re({ type: 'status', status: 'idle', runId: 'r1' });
  });
  await rp.evaluate(() => { dom.messages.innerHTML = ''; });
  await runToolDetailCases({ test, page: rp, emit: re, screenshotPath: join(output, 'tool-detail.png') });
  await runProcessGroupCases({ test, page: rp, emit: re });
  await runSteerCases({ test, page: rp, emit: re });
  await seq();
  await re({ type: 'status', status: 'idle', runId: 'r1' });
  // 模拟右侧面板：用户消息要贴到面板分界线
  const shell = require(resolve(process.env.CCGADESKTOP_DESKTOP || 'D:/ccgadesktop', 'src/bridge/ui-bridge.js'));
  await rp.addStyleTag({ content: shell.PANEL_CSS });
  await rp.evaluate(() => document.documentElement.style.setProperty('--native-panel-w', '640px'));
  await rp.waitForTimeout(800);
  await test('有右侧面板时，用户消息贴到面板分界线', async () => {
    const r = await rp.evaluate(() => { const u = [...document.querySelectorAll('.message.user')].at(-1).getBoundingClientRect(), c = [...document.querySelectorAll('.message.claude')].at(-1).getBoundingClientRect(), rail = document.getElementById('rail').getBoundingClientRect(); return { divider: innerWidth - 640, userRight: u.right, claudeLeft: c.left, railRight: rail.right }; });
    assert.ok(r.divider - r.userRight >= 0 && r.divider - r.userRight <= 24, `距分界线 ${r.divider - r.userRight}`);
    assert.ok(r.claudeLeft - r.railRight <= 24, `距导轨 ${r.claudeLeft - r.railRight}`);
  });
  await rp.screenshot({ path: join(output, 'reply-group.png') });
  await reply.context.close();
  await runStartScreenCases({ test, makePage, output, themes: themesFile.themes.map(t => t.id) });
  await runPolishCases({ test, makePage });
  await runMotionCases({ test, makePage });
  await test('没有未捕获的页面错误', async () => { assert.deepEqual(pageErrors, []); });
} finally {
  await browser.close(); server.close();
}
const failed = results.filter(r => !r.passed).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
