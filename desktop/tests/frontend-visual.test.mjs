import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, extname, sep, join } from 'node:path';
import { createHash } from 'node:crypto';
import { installThinkingClock } from './fixtures/thinking-ui-cases.mjs';

// 独立静态前端 + FakeSocket。绝不启动后端/SDK，或连接正式 3000/9333。
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const root = resolve(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server', 'frontend');
const output = resolve(process.env.UI_VISUAL_DIR || `D:/tmp/ccgadesktop-visual-${Date.now()}`);
const themes = ['100ly', 'xianjian', 'xueling', 'diaoyu'];
const widths = [375, 768, 1440];
const sourceFiles = ['index.html', 'app.js', 'style.css', 'reactbits-theme.css', 'reactbits-theme.js', 'rb-themes.json'];
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const longToolName = 'SyntheticTool_非常长的工具名称_' + 'a'.repeat(88);
const pageErrors = [], externalRequests = [], records = [], interactions = [], failures = [];
let realWebSockets = 0, browser, origin;
await mkdir(output, { recursive: true });
await mkdir(join(output, 'browser-tmp'), { recursive: true });
process.env.TEMP = process.env.TMP = join(output, 'browser-tmp');

async function hashes() {
  const result = {};
  for (const file of sourceFiles) result[file] = createHash('sha256').update(await readFile(join(root, file))).digest('hex');
  return result;
}
const sourceBefore = await hashes();
await writeFile(join(output, 'source-hash-before.json'), JSON.stringify(sourceBefore, null, 2));
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = resolve(root, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
    res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(await readFile(path));
  } catch { if (!res.headersSent) res.writeHead(404); res.end(); }
});
server.on('upgrade', (_request, socket) => { realWebSockets++; socket.destroy(); });

function fakeSocketInit({ theme }) {
  localStorage.setItem('ccgadesktop-rb-theme', theme);
  window.__sent = [];
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = 0;
      window.__socket = this;
      setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);
    }
    send(raw) {
      const data = JSON.parse(raw);
      window.__sent.push(data);
      if (data.type === 'get_sessions') this.emit({ type: 'session_list', groups: [] });
    }
    emit(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({}); }
  }
  window.WebSocket = FakeSocket;
}
async function contextFor(theme, width, reduced = false) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await context.addInitScript(fakeSocketInit, { theme });
  await context.addInitScript(installThinkingClock);
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { externalRequests.push(url.origin); return route.abort(); }
    return route.continue();
  });
  return context;
}
async function pageFor(context, theme) {
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(origin);
  await page.waitForFunction(id => window.__socket?.readyState === 1 && document.querySelector('.rb-theme-card.active')?.dataset.themeId === id, theme);
  return page;
}
const emit = (page, data) => page.evaluate(data => window.__socket.emit(data), data);
const stream = (page, event) => emit(page, { type: 'stream_event', event });
const tick = (page, ms) => page.evaluate(ms => window.__thinkingClock.tick(ms), ms);
async function settle(page) {
  // 等待有限的淡入/焦点/抽屉过渡，不等待无限思考圆点动画；不改生产样式。
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(document.getAnimations().filter(a => a.effect && a.effect.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
}
async function begin(page, id) {
  await emit(page, { type: 'status', status: 'ready', cwd: 'D:/isolated-visual', sessionId: 'visual-' + id });
  await emit(page, { type: 'user_echo', clientId: 'client-' + id, content: '隔离视觉验收，不请求模型' });
  await emit(page, { type: 'status', status: 'thinking' });
}
async function thinking(page, id, text) {
  await stream(page, { type: 'message_start', message: { id, role: 'assistant', content: [] } });
  await stream(page, { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: text } });
}
async function inspect(page) {
  return page.evaluate(() => {
    const visible = el => {
      if (!el || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const closed = el.closest('details:not([open])');
      return !closed || el === closed || !!closed.querySelector(':scope > summary')?.contains(el);
    };
    const box = el => {
      if (!el) return null;
      const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    const rect = selector => box(document.querySelector(selector));
    const selectors = '#main, #topbar, #messages, #input-area, #input-wrapper, .composer-row, #composer-toolbar, .composer-tools, .composer-context, #thinking-indicator, .thinking-record, .thinking-record-head, .thinking-text, .tool-progress, .tool-progress > span:last-child';
    const candidates = [document.documentElement, document.body, ...document.querySelectorAll(selectors)];
    if (innerWidth > 760 || document.body.classList.contains('sidebar-open')) candidates.push(document.querySelector('#sidebar'));
    const composerGroup = el => el.matches('.composer-tools, .composer-context');
    const overflow = candidates.filter(visible).filter(el => {
      const r = box(el);
      // The toolbar's ::after extends hit targets by 4px horizontally. Its raw
      // scrollWidth is not visible overflow; check actual controls/text below.
      return (!composerGroup(el) && el.scrollWidth > el.clientWidth + 1) || r.x < -1 || r.right > innerWidth + 1;
    }).map(el => ({ selector: el.id ? '#' + el.id : el.className, rect: box(el), clientWidth: el.clientWidth, scrollWidth: el.scrollWidth }));
    const composer = [...document.querySelectorAll('.composer-tools, .composer-context')].filter(visible).map(group => {
      const r = box(group);
      const children = [...group.querySelectorAll('button, button > *, .workspace-label, .toolbar-divider')].filter(visible).map(el => {
        const rect = box(el), control = el.closest('button'), owner = control && control !== el ? box(control) : r;
        const label = el.matches('button > span');
        const range = document.createRange();
        range.selectNodeContents(el);
        const textRects = label ? [...range.getClientRects()].map(t => ({ x: t.x, y: t.y, right: t.right, height: t.height })) : [];
        const lines = new Set(textRects.filter(t => t.height > 0).map(t => Math.round(t.y))).size;
        const clipped = ['hidden', 'clip'].includes(getComputedStyle(el).overflowX);
        const outside = rect.x < owner.x - 1 || rect.right > owner.right + 1
          || (!clipped && textRects.some(t => t.x < owner.x - 1 || t.right > owner.right + 1));
        const selector = el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + (el.className?.baseVal ?? el.className);
        if (outside || lines > 1) overflow.push({ selector, reason: outside ? 'visible-composer-content-outside-parent' : 'toolbar-label-wrapped', rect, owner, textRects });
        return { selector, rect, textRects, lines };
      });
      return { selector: group.className, rect: r, clientWidth: group.clientWidth, scrollWidth: group.scrollWidth, children };
    });
    const color = value => {
      const m = value.match(/rgba?\(\s*([\d.]+)[, ]+\s*([\d.]+)[, ]+\s*([\d.]+)(?:[,/]\s*([\d.]+))?\s*\)/i);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : Number(m[4])] : null;
    };
    const blend = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
    const background = el => {
      const layers = [];
      for (let node = el; node; node = node.parentElement) {
        const s = getComputedStyle(node), c = color(s.backgroundColor);
        // 不把背景图猜成纯色；本轮目标需在遇到背景图前有不透明底。
        if (s.backgroundImage !== 'none') return null;
        if (c?.[3] > 0) layers.push(c);
        if (c?.[3] === 1) return layers.reverse().reduce((bg, fg) => blend(fg, bg));
      }
      return null;
    };
    const lum = c => {
      const [r, g, b] = c.slice(0, 3).map(v => { const x = v / 255; return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; });
      return .2126 * r + .7152 * g + .0722 * b;
    };
    const contrastTargets = ['#thinking-indicator .thinking-label', '#thinking-indicator .thinking-time', '#thinking-indicator .thinking-note', '#thinking-indicator .turn-time', '.thinking-record-title', '.thinking-record-time', '.thinking-record .thinking-text', '.turn-timing-summary'].map(selector => {
      const el = document.querySelector(selector);
      if (!visible(el) || !el.textContent.trim()) return null;
      const bg = background(el), fg = color(getComputedStyle(el).color);
      if (!bg || !fg) return { selector, ratio: null };
      const l1 = lum(blend(fg, bg)), l2 = lum(bg);
      return { selector, ratio: (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05) };
    }).filter(Boolean);
    const motion = [...document.querySelectorAll('#sidebar, #main, #input-wrapper, #thinking-indicator, #thinking-indicator *, .thinking-record, .thinking-record *, .tool-progress, .tool-progress *')].filter(visible).map(el => {
      const s = getComputedStyle(el);
      return { selector: el.id || el.className, animationName: s.animationName, animationDuration: s.animationDuration, transitionDuration: s.transitionDuration };
    });
    const short = text => text.split(',').every(v => parseFloat(v) <= .01);
    const record = document.querySelector('.thinking-record'), summary = record?.querySelector('summary');
    return {
      viewport: innerWidth, documentWidth: document.documentElement.scrollWidth,
      rects: Object.fromEntries(['#main', '#sidebar', '#topbar', '#messages', '#input-wrapper', '#thinking-indicator', '.thinking-record', '.tool-progress'].map(s => [s, rect(s)])),
      overflow, composer, contrastTargets,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      motion, motionShort: motion.every(s => (s.animationName === 'none' || short(s.animationDuration)) && short(s.transitionDuration)),
      record: record ? { tag: record.tagName, open: !!record.open, body: !!record.querySelector('.thinking-text') } : null,
      focus: { input: document.activeElement?.id === 'user-input', summary: document.activeElement === summary, visible: !!summary?.matches(':focus-visible'), outline: summary ? getComputedStyle(summary).outlineStyle : null },
      indicatorVisible: visible(document.querySelector('#thinking-indicator')),
      summary: document.querySelector('.turn-timing-summary')?.textContent || '',
      tool: document.querySelector('.tool-progress')?.textContent || '',
    };
  });
}
async function snapshot(page, theme, width, reduced, state) {
  await settle(page);
  const metrics = await inspect(page);
  const screenshot = join(output, `${theme}-${width}-${state}${reduced ? '-reduced' : ''}.png`);
  await page.screenshot({ path: screenshot, animations: 'disabled' });
  records.push({ theme, width, reduced, state, screenshot, metrics });
  return metrics;
}
async function attempt(name, fn) {
  try { await fn(); } catch (error) { failures.push({ name, message: error.stack || String(error) }); }
}
async function matrix(context, theme, width, reduced) {
  const page = await pageFor(context, theme);
  try {
    await begin(page, 'thinking');
    await tick(page, 2000);
    await thinking(page, 'visual-think', '正在生成一段可折叠的合成思考内容。长一点的思考正文用于视觉检查。');
    await tick(page, 9000);
    const before = await snapshot(page, theme, width, reduced, 'thinking');
    await page.locator('#user-input').focus();
    const focused = await snapshot(page, theme, width, reduced, 'input-focus');
    assert.equal(focused.focus.input, true);
    assert.ok(Math.abs(focused.rects['#input-wrapper'].y - before.rects['#input-wrapper'].y) <= 1);
    assert.equal(before.record?.open, false);
    await snapshot(page, theme, width, reduced, 'thinking-collapsed');
    await page.locator('.thinking-record summary').focus();
    await page.keyboard.press('Enter');
    const expanded = await snapshot(page, theme, width, reduced, 'thinking-expanded');
    assert.equal(expanded.record?.open, true);
    assert.equal(expanded.focus.summary && expanded.focus.visible, true);
    assert.notEqual(expanded.focus.outline, 'none');
    // Space 同样操作原生 disclosure，不用脚本伪造 open。
    await page.keyboard.press('Space');
    assert.equal(await page.locator('.thinking-record').evaluate(el => el.open), false);
  } finally { await page.close(); }
  if (reduced) return;
  for (const state of ['complete', 'empty-thinking', 'long-tool']) {
    const page = await pageFor(context, theme);
    try {
      await begin(page, state);
      if (state === 'long-tool') {
        await emit(page, { type: 'assistant', content: [{ type: 'tool_use', id: 'visual-tool', name: longToolName }] });
        await emit(page, { type: 'tool_progress', tool_use_id: 'visual-tool', tool_name: longToolName, elapsed_time_seconds: 12.3 });
      } else {
        await tick(page, 2000);
        await thinking(page, state, state === 'complete' ? '已完成的合成思考。正文应保留并可展开。' : '');
        await tick(page, 12000);
        await stream(page, { type: 'content_block_stop', index: 0 });
        if (state === 'complete') {
          await emit(page, { type: 'assistant', uuid: 'final-visual', content: [{ type: 'thinking', thinking: '已完成的合成思考。正文应保留并可展开。' }, { type: 'text', text: '回答已完成，思考记录和本轮时间继续保留。' }] });
          await emit(page, { type: 'status', status: 'idle' });
        }
      }
      const metrics = await snapshot(page, theme, width, reduced, state);
      if (state === 'complete') { assert.equal(metrics.indicatorVisible, false); assert.match(metrics.summary, /本轮用时.*00:14/); }
      if (state === 'empty-thinking') { assert.equal(metrics.record?.tag, 'DIV'); assert.equal(metrics.record?.body, false); }
      if (state === 'long-tool') assert.ok(metrics.tool.includes(longToolName));
    } finally { await page.close(); }
  }
}
async function timerBoundaries(context, theme, width) {
  const page = await pageFor(context, theme);
  try {
    await begin(page, 'digits'); await thinking(page, 'digits', '数字切换时保持位置。');
    await settle(page);
    const positions = [];
    let previous = 0;
    for (const [ms, expected] of [[9000, '00:09'], [10000, '00:10'], [59000, '00:59'], [60000, '01:00'], [3599000, '59:59'], [3600000, '01:00:00']]) {
      await tick(page, ms - previous); previous = ms;
      const view = await page.evaluate(() => {
        const selectors = ['#thinking-indicator', '.thinking-time', '.turn-time', '.thinking-record', '.thinking-record-time'];
        return selectors.map(selector => {
          const el = document.querySelector(selector), r = el.getBoundingClientRect();
          return { selector, text: el.textContent, x: r.x, y: r.y, width: r.width, height: r.height };
        });
      });
      assert.equal(view[1].text, expected); assert.equal(view[4].text, expected);
      assert.equal(view[2].text, '本轮 ' + expected);
      if (positions.length) for (let i = 0; i < view.length; i++) for (const key of ['x', 'y', 'width', 'height']) {
        assert.ok(Math.abs(view[i][key] - positions[0].view[i][key]) < 1, `${theme}/${width} ${expected}: ${view[i].selector}.${key} moved ${positions[0].view[i][key]} -> ${view[i][key]}; ${JSON.stringify(view)}`);
      }
      positions.push({ ms, expected, view });
    }
    const metrics = await inspect(page);
    assert.equal(metrics.overflow.length, 0, JSON.stringify(metrics.overflow));
    await page.screenshot({ path: join(output, `${theme}-${width}-hour-boundary.png`), animations: 'disabled' });
    interactions.push({ kind: 'digit-boundaries', theme, width, passed: true, positions });
  } finally { await page.close(); }
}
async function drawer(context, theme, reduced) {
  const page = await pageFor(context, theme);
  try {
    await begin(page, 'drawer'); await settle(page);
    const closed = await inspect(page);
    assert.ok(Math.abs(closed.rects['#main'].x) < 1 && Math.abs(closed.rects['#main'].width - 375) < 1);
    assert.ok(closed.rects['#sidebar'].right <= 0);
    await page.locator('#btn-sidebar-toggle').click(); await settle(page);
    const opened = await inspect(page);
    assert.ok(Math.abs(opened.rects['#sidebar'].x) < 1);
    assert.ok(opened.rects['#sidebar'].width >= 280 && opened.rects['#sidebar'].right <= 375);
    if (reduced) {
      assert.equal(opened.motionShort, true);
      assert.equal(await page.locator('#main').evaluate(el => getComputedStyle(el).transform), 'none');
    }
    await page.screenshot({ path: join(output, `${theme}-375-drawer${reduced ? '-reduced' : ''}.png`), animations: 'disabled' });
    await page.locator('#session-search-input').click();
    assert.equal(await page.locator('#session-search-input').evaluate(el => document.activeElement === el), true, '遮罩不能挡住侧栏内的搜索控件');
    assert.equal(await page.locator('body').evaluate(el => el.classList.contains('sidebar-open')), true, '侧栏内部点击不应被外部关闭监听误伤');
    // 点击可见的抽屉外消息区，验证遮罩没有吞掉产品已有关闭事件。
    await page.mouse.click(360, 400); await settle(page);
    assert.equal(await page.locator('body').evaluate(el => el.classList.contains('sidebar-open')), false, '点击抽屉外应能关闭侧栏');
    const after = await inspect(page);
    assert.equal(after.overflow.length, 0, JSON.stringify(after.overflow));
    interactions.push({ kind: 'drawer', theme, width: 375, reduced, passed: true, closed: closed.rects, opened: opened.rects, after: after.rects });
  } finally { await page.close(); }
}

try {
  await new Promise((resolveServer, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveServer); });
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.UI_BROWSER_PATH ? { executablePath: process.env.UI_BROWSER_PATH } : { channel: 'msedge' }) });
  for (const theme of themes) {
    for (const width of widths) {
      const context = await contextFor(theme, width);
      try {
        await attempt(`${theme}/${width}/matrix`, () => matrix(context, theme, width, false));
        await attempt(`${theme}/${width}/digits`, () => timerBoundaries(context, theme, width));
        if (width === 375) await attempt(`${theme}/drawer`, () => drawer(context, theme, false));
      } finally { await context.close(); }
    }
    const context = await contextFor(theme, 375, true);
    try {
      await attempt(`${theme}/reduced-matrix`, () => matrix(context, theme, 375, true));
      await attempt(`${theme}/reduced-drawer`, () => drawer(context, theme, true));
    } finally { await context.close(); }
  }
} catch (error) {
  failures.push({ name: 'runner', message: error.stack || String(error) });
} finally {
  try { await browser?.close(); } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolveServer => server.close(resolveServer));
  }
  const sourceAfter = await hashes();
  await writeFile(join(output, 'source-hash-after.json'), JSON.stringify(sourceAfter, null, 2));
  const report = {
    kind: 'isolated-visual-audit-fakesocket-no-model', generatedAt: new Date().toISOString(), root, output, themes, widths,
    sourceBefore, sourceAfter, sourceChangedDuringRun: JSON.stringify(sourceBefore) !== JSON.stringify(sourceAfter),
    realWebSockets, externalRequests, pageErrors, failures, recordCount: records.length, records, interactions,
    overflowCases: records.filter(r => r.metrics.overflow.length),
    contrastCases: records.filter(r => r.metrics.contrastTargets.some(t => t.ratio == null || t.ratio < 4.5)),
    reducedMotionFailures: records.filter(r => r.reduced && !r.metrics.motionShort),
    serverClosed: !server.listening,
  };
  report.passed = records.length === 100 && interactions.length === 20 && !report.sourceChangedDuringRun
    && !realWebSockets && !externalRequests.length && !pageErrors.length && !failures.length
    && !report.overflowCases.length && !report.contrastCases.length && !report.reducedMotionFailures.length;
  await writeFile(join(output, 'visual-audit.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, recordCount: records.length, interactions: interactions.length, overflowCases: report.overflowCases.length, contrastCases: report.contrastCases.length, reducedMotionFailures: report.reducedMotionFailures.length, failures, realWebSockets, externalRequests, pageErrors, sourceChangedDuringRun: report.sourceChangedDuringRun, serverClosed: report.serverClosed }, null, 2));
  if (!report.passed) process.exitCode = 1;
}
