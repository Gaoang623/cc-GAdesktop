// 开始页：没进入对话时中间显示什么。只注入合成消息，不连接正式服务。
import assert from 'node:assert/strict';
import { join } from 'node:path';
export async function runStartScreenCases({ test, makePage, output, themes }) {
  const session = (i, ago, cwd = 'D:/projects/app') => ({ sessionId: 'R' + i, summary: '最近的会话 ' + i, cwd, lastModified: new Date(Date.now() - ago * 3600000).toISOString() });
  const eight = [session(1, 200), session(2, 3, 'D:/projects/newest'), session(3, 50), session(4, 90), session(5, 120), session(6, 150), session(7, 180), session(8, 240)];
  const groupsOf = list => { const m = new Map(); for (const s of list) { if (!m.has(s.cwd)) m.set(s.cwd, []); m.get(s.cwd).push(s); } return [...m].map(([directory, sessions]) => ({ directory, sessions })); };
  async function open({ sessions = [], width, height, theme, checkValid = true } = {}) {
    const made = await makePage({ theme, ...(width ? { width } : {}), ...(height ? { height } : {}) });
    await made.context.route('**/api/check-directory*', route => route.fulfill({ json: checkValid ? { valid: true, path: new URL(route.request().url()).searchParams.get('path') } : { valid: false } }));
    if (sessions.length) {
      await made.page.evaluate(g => { window.__groups = g; }, groupsOf(sessions));
      await made.emit({ type: 'session_list', groups: groupsOf(sessions) });
    }
    return made;
  }
  const sent = (page, type) => page.evaluate(type => window.__sent.filter(m => m.type === type), type);
  const start = page => page.locator('#empty-state');
  const ready = (emit, id = null, cwd = 'D:/projects/newest', runId = 'run-1') => [
    emit({ type: 'run_view', runId, sessionId: id }),
    emit({ type: 'status', status: 'ready', cwd, sessionId: id, runId }),
    emit({ type: 'run_resumed', runId, running: false }),
  ];
  const check = (name, fn) => test('开始页：' + name, fn);

  await check('第一次打开：没有目录没有历史，引导选择目录', async () => {
    const { page, context } = await open();
    assert.equal(await start(page).isVisible(), true);
    assert.equal(await page.locator('#messages').isVisible(), false);
    assert.equal(await page.locator('#start-new').innerText(), '选择工作目录');
    assert.match(await page.locator('#start-dir-path').innerText(), /还没有选择/);
    assert.equal(await page.locator('#start-recent-section').isVisible(), false);
    await page.locator('#start-new').click();
    assert.equal((await sent(page, 'pick_directory')).length, 1);
    await context.close();
  });
  await check('有历史：自动沿用最近一次的目录，打开就能输入', async () => {
    const { page, context } = await open({ sessions: eight });
    await page.waitForFunction(() => window.__sent.some(m => m.type === 'create_session'));
    const create = (await sent(page, 'create_session'))[0];
    assert.equal(create.directory, 'D:/projects/newest');
    assert.equal(await page.locator('#start-dir-path').innerText(), 'D:/projects/newest');
    assert.equal(await page.locator('#start-new').innerText(), '新建对话');
    assert.equal(await page.locator('#btn-send').isDisabled(), false);
    await page.locator('#session-search-input').evaluate(() => {});
    await context.close();
  });
  await check('目录已失效：不报错，退回引导选择', async () => {
    const { page, context } = await open({ sessions: eight, checkValid: false });
    await page.waitForTimeout(150);
    assert.equal((await sent(page, 'create_session')).length, 0);
    assert.equal(await page.locator('#start-new').innerText(), '选择工作目录');
    assert.equal(await page.locator('#messages .message.error, #messages .error-message').count(), 0);
    await context.close();
  });
  await check('等目录校验时点了会话，不会被自动新建打断', async () => {
    const { page, context } = await open();
    let release; const gate = new Promise(r => { release = r; });
    await context.route('**/api/check-directory*', async route => { await gate; await route.fulfill({ json: { valid: true, path: 'D:/projects/newest' } }); });
    await page.evaluate(g => { window.__groups = g; window.__socket.emit({ type: 'session_list', groups: g }); }, groupsOf(eight));
    await page.locator('.start-recent-item').first().click();
    release(); await page.waitForTimeout(120);
    assert.equal((await sent(page, 'create_session')).length, 0);
    assert.equal(await page.evaluate(() => state.sessionId), 'R2');
    await context.close();
  });
  await check('最近对话按时间排序，只显示 5 条，点击进入', async () => {
    const { page, context, emit } = await open({ sessions: eight });
    const titles = await page.locator('.start-recent-item .start-recent-title').allInnerTexts();
    assert.deepEqual(titles, ['最近的会话 2', '最近的会话 3', '最近的会话 4', '最近的会话 5', '最近的会话 6']);
    assert.ok((await page.locator('.start-recent-item time').first().innerText()).length > 0);
    await page.locator('.start-recent-item').nth(1).click();
    const resume = (await sent(page, 'resume_session')).at(-1);
    assert.equal(resume.sessionId, 'R3'); assert.equal(resume.directory, 'D:/projects/app'); assert.equal(resume.title, '最近的会话 3');
    assert.equal(await start(page).isVisible(), false, '进入会话后隐藏');
    await Promise.all(ready(emit, 'R3'));
    assert.equal(await start(page).isVisible(), false);
    await context.close();
  });
  await check('标题里的 HTML 不会被执行', async () => {
    const evil = { ...session(9, 1), summary: '<img src=x onerror="window.__xss=1">' };
    const { page, context } = await open({ sessions: [evil] });
    assert.equal(await page.locator('.start-recent-item img').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    await context.close();
  });
  await check('后台任务的状态也显示在最近对话里', async () => {
    const { page, context, emit } = await open({ sessions: eight });
    await emit({ type: 'session_activity', runId: 'run-x', sessionId: 'R2', activity: 'running' });
    assert.equal(await page.locator('.start-recent-item').first().locator('.session-activity').getAttribute('data-activity'), 'running');
    await context.close();
  });
  await check('“全部”打开会话列表', async () => {
    const { page, context } = await open({ sessions: eight });
    await page.locator('#start-recent-all').click();
    assert.equal(await page.evaluate(() => document.body.classList.contains('sidebar-open')), true);
    await context.close();
  });
  await check('点能做的事：把示例填进输入框，不发送，不覆盖草稿', async () => {
    const { page, context } = await open({ sessions: eight });
    const items = page.locator('.start-can-item');
    assert.ok(await items.count() >= 4);
    await page.evaluate(() => { window.__sent.length = 0; });
    await items.first().click();
    const v1 = await page.locator('#user-input').inputValue();
    assert.ok(v1.length > 0);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'user-input');
    assert.equal((await sent(page, 'user_input')).length, 0, '不自动发送');
    await page.locator('#user-input').fill('我自己写的');
    await items.nth(1).click();
    const v2 = await page.locator('#user-input').inputValue();
    assert.ok(v2.startsWith('我自己写的'), '草稿还在');
    assert.ok(v2.length > '我自己写的'.length);
    await context.close();
  });
  await check('新建对话：发新建请求，焦点到输入框', async () => {
    const { page, context } = await open({ sessions: eight });
    await page.waitForFunction(() => window.__sent.some(m => m.type === 'create_session'));
    await page.evaluate(() => { window.__sent.length = 0; });
    await page.locator('#start-new').click();
    assert.equal((await sent(page, 'create_session')).length, 1);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'user-input');
    await context.close();
  });
  await check('更换目录走选择器', async () => {
    const { page, context } = await open({ sessions: eight });
    await page.waitForFunction(() => state.cwd);
    await page.locator('#start-dir-change').click();
    assert.equal((await sent(page, 'pick_directory')).length, 1);
    await context.close();
  });
  await check('发消息后隐藏，新建空对话时再出现', async () => {
    const { page, context, emit } = await open({ sessions: eight });
    await page.waitForFunction(() => state.cwd);
    await Promise.all(ready(emit));
    assert.equal(await start(page).isVisible(), true);
    await emit({ type: 'user_echo', content: '你好', clientId: 1, runId: 'run-1' });
    assert.equal(await start(page).isVisible(), false);
    assert.equal(await page.locator('#messages').isVisible(), true);
    await page.locator('#btn-rail-sessions').click();
    await page.waitForTimeout(240);
    await page.locator('#btn-new-session').click();
    assert.equal(await start(page).isVisible(), true);
    await context.close();
  });
  await check('删除当前会话后回到开始页', async () => {
    const { page, context, emit } = await open({ sessions: eight });
    await page.locator('.start-recent-item').first().click();
    await Promise.all(ready(emit, 'R2'));
    await emit({ type: 'assistant', content: '内容', runId: 'run-1' });
    await emit({ type: 'session_deleted', sessionId: 'R2' });
    assert.equal(await start(page).isVisible(), true);
    await context.close();
  });
  await check('错误提示不会被开始页挡住', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'error', message: '合成错误乙' });
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('合成错误乙'));
    assert.equal(await page.locator('#messages').isVisible(), true);
    await context.close();
  });
  await check('用的是主题的面板透明度，壁纸还在', async () => {
    const { page, context } = await open({ sessions: eight });
    const r = await page.locator('.start-sheet').evaluate(el => { const c = getComputedStyle(el), v = getComputedStyle(document.documentElement).getPropertyValue('--bubble-claude-bg').trim(); return { bg: c.backgroundColor, v, blur: c.backdropFilter }; });
    assert.match(r.bg, /^rgba\(/); assert.match(r.blur, /blur/);
    const nums = c => c.match(/[\d.]+/g).map(Number);
    assert.deepEqual(nums(r.bg), nums(r.v), '和回复气泡同一个透明度');
    await context.close();
  });
  await check('键盘可操作，焦点可见', async () => {
    const { page, context } = await open({ sessions: eight });
    await page.locator('.start-can-item').first().focus();
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement); return [c.outlineStyle !== 'none' || c.boxShadow !== 'none', document.activeElement.classList.contains('start-can-item')]; });
    assert.deepEqual(ring, [true, true]);
    await context.close();
  });
  for (const [w, h, label] of [[1721, 1033, '宽窗口'], [1000, 700, '中等窗口'], [375, 700, '手机宽度'], [1000, 420, '很矮的窗口']]) {
    await check('排版不溢出：' + label, async () => {
      const { page, context } = await open({ sessions: eight, width: w, height: h });
      await page.waitForFunction(() => state.cwd);
      const r = await page.evaluate(() => { const s = document.querySelector('.start-sheet').getBoundingClientRect(), box = document.getElementById('empty-state'), i = document.getElementById('input-wrapper').getBoundingClientRect(); return { over: document.documentElement.scrollWidth - innerWidth, boxOver: box.scrollWidth - box.clientWidth, sheetW: s.width, left: s.left, right: s.right, inputL: i.left, inputR: i.right, canScroll: box.scrollHeight >= box.clientHeight, top: box.getBoundingClientRect().top, inner: innerWidth, bottom: box.getBoundingClientRect().bottom, inputTop: i.top }; });
      assert.ok(r.over <= 0, '页面横向溢出 ' + r.over); assert.ok(r.boxOver <= 0, '开始页横向溢出 ' + r.boxOver);
      assert.ok(r.sheetW <= 720); assert.ok(r.right <= r.inner);
      assert.ok(r.bottom <= r.inputTop + 1, '不压到输入框');
      if (w >= 1000) assert.ok(Math.abs(r.left - r.inputL) <= 1 && Math.abs(r.right - r.inputR) <= 1, '和输入框左右对齐');
      await context.close();
    });
  }
  await check('窗口变窄（面板占位）时变成一列', async () => {
    const { page, context } = await open({ sessions: eight, width: 1100 });
    const cols = async () => page.evaluate(() => { const a = document.getElementById('start-can-section').getBoundingClientRect(), b = document.getElementById('start-recent-section').getBoundingClientRect(); return b.top >= a.bottom - 1 ? 1 : 2; });
    await page.evaluate(() => { document.getElementById('app').style.paddingRight = '560px'; });
    await page.waitForTimeout(100);
    assert.equal(await cols(), 1);
    await page.evaluate(() => { document.getElementById('app').style.paddingRight = '0'; });
    await page.waitForTimeout(100);
    assert.equal(await cols(), 2);
    await context.close();
  });
  for (const theme of themes) {
    const { page, context } = await open({ sessions: eight, theme });
    await page.waitForFunction(() => state.cwd);
    await page.mouse.move(5, 500);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(output, 'start-' + theme + '.png') });
    await context.close();
  }
}
