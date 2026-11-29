// 历史里的插话、会话标题清理、Ctrl+K 快速切换。只注入合成消息。
import assert from 'node:assert/strict';
export async function runPolishCases({ test, makePage }) {
  const ago = h => new Date(Date.now() - h * 3600000).toISOString();
  const S = (id, summary, h, cwd = 'D:/projects/app', extra = {}) => ({ sessionId: id, summary, cwd, lastModified: ago(h), ...extra });
  const groupsOf = list => { const m = new Map(); for (const s of list) { if (!m.has(s.cwd)) m.set(s.cwd, []); m.get(s.cwd).push(s); } return [...m].map(([directory, sessions]) => ({ directory, sessions })); };
  async function open(sessions = []) {
    const made = await makePage();
    await made.context.route('**/api/check-directory*', r => r.fulfill({ json: { valid: false } }));
    await made.page.evaluate(g => { window.__groups = g; }, groupsOf(sessions));
    await made.emit({ type: 'session_list', groups: groupsOf(sessions) });
    return made;
  }
  const sent = (page, type) => page.evaluate(type => window.__sent.filter(m => m.type === type), type);

  // ── 历史里的插话 ──
  const tool = (id, file) => [
    { type: 'assistant', uuid: 'a-' + id, message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } },
    { type: 'user', uuid: 'r-' + id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } },
  ];
  const user = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
  const said = (uuid, text) => ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text }] } });
  async function history(page, emit, messages) {
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = false; state.isThinking = false; });
    await emit({ type: 'history', sessionId: 'H', messages });
    await page.waitForFunction(() => document.querySelector('#messages').childElementCount > 0);
  }
  await test('历史插话：紧跟工具结果的用户消息标成插话，不拆开这一轮', async () => {
    const { page, context, emit } = await open();
    await history(page, emit, [user('u1', '帮我看三个文件'), ...tool('t1', 'a'), user('st1', '顺便看看注释'), ...tool('t2', 'b'), ...tool('t3', 'c'), said('f1', '看完了')]);
    assert.equal(await page.locator('.message.user.steer').count(), 1);
    assert.match(await page.locator('.message.user.steer').innerText(), /顺便看看注释/);
    assert.match(await page.locator('.message.user.steer .steer-label').innerText(), /插话/);
    assert.equal(await page.locator('.message.user:not(.steer)').count(), 1);
    assert.equal(await page.locator('.process-summary').count(), 1, '这一轮只有一个摘要');
    assert.match(await page.locator('.process-summary').innerText(), /读取 3 个文件/);
    await context.close();
  });
  await test('历史插话：连续两句插话都标出来', async () => {
    const { page, context, emit } = await open();
    await history(page, emit, [user('u1', '开始'), ...tool('t1', 'a'), user('s1', '第一句'), user('s2', '第二句'), said('f1', '好')]);
    assert.equal(await page.locator('.message.user.steer').count(), 2);
    await context.close();
  });
  await test('历史插话：回答之后的新问题、中断之后的新问题都不是插话', async () => {
    const { page, context, emit } = await open();
    await history(page, emit, [user('u1', '问一'), said('a1', '答一'), user('u2', '问二'), ...tool('t1', 'a'),
      user('i1', '[Request interrupted by user for tool use]'), user('u3', '中断后的新问题'), said('a3', '答三')]);
    assert.equal(await page.locator('.message.user.steer').count(), 0);
    assert.match(await page.locator('#messages').innerText(), /中断后的新问题/);
    await context.close();
  });

  // ── 会话标题 ──
  const titles = page => page.locator('.session-item > span:not(.session-activity):not(.session-actions)').first();
  await test('标题：路径只留文件名，去掉引号，原文放在悬停提示里', async () => {
    const raw = '你读一下"D:\\cc配置经验\\本机AI工具链全景图.md"';
    const { page, context } = await open([S('T1', raw, 1)]);
    await page.evaluate(() => { state.collapsedGroups['D:/projects/app'] = false; renderSessionList(state.sessionGroups); });
    const item = page.locator('.session-item[data-session-id="T1"] > span').filter({ hasNotText: /^$/ }).first();
    assert.equal(await page.evaluate(() => sessionDisplayTitle(state.sessions[0])), '你读一下 本机AI工具链全景图.md');
    assert.equal(await item.getAttribute('title'), raw);
    assert.equal(await page.locator('.start-recent-title').first().innerText(), '你读一下 本机AI工具链全景图.md');
    await context.close();
  });
  await test('标题：各种写法', async () => {
    const { page, context } = await open();
    const cases = await page.evaluate(() => [
      '"D:\\PPT\\关于举办2026年比赛的通知.docx"帮我改一下',
      '"D:\\1.pdf"读一下',
      '看一下 C:/Users/21036/Desktop/报告 里的数据',
      '打开 https://github.com/anthropics/claude-code/issues/1 看看',
      '"D:\\Program Files\\Blender Foundation\\Blender 5.0\\blender.exe" 启动不了',
      '/review 帮我审查代码',
      '普通的标题',
      '""',
    ].map(cleanTitle));
    assert.deepEqual(cases, ['关于举办2026年比赛的通知.docx 帮我改一下', '1.pdf 读一下', '看一下 报告 里的数据', '打开 github.com 看看', 'blender.exe 启动不了', '/review 帮我审查代码', '普通的标题', '""']);
    await context.close();
  });
  await test('标题：自动起的新标题也是清理过的', async () => {
    const { page, context } = await open();
    assert.equal(await page.evaluate(() => summarizeTitle('你读一下"D:\\cc配置经验\\本机AI工具链全景图.md"，然后告诉我')), '你读一下 本机AI工具链全景图.md');
    await context.close();
  });
  await test('标题：搜索仍能按原始路径找到', async () => {
    const { page, context } = await open([S('T2', '"D:\\cc配置经验\\工具链.md"看看', 1), S('T3', '别的', 2)]);
    await page.evaluate(() => { openDrawer(); });
    await page.locator('#session-search-input').fill('cc配置经验');
    assert.equal(await page.locator('.session-item').count(), 1);
    await context.close();
  });

  // ── Ctrl+K 快速切换 ──
  const many = [S('K1', '修复登录问题', 1), S('K2', '写周报', 2, 'D:/work/report'), S('K3', '"D:\\cc配置经验\\工具链.md"更新', 3), ...Array.from({ length: 70 }, (_, i) => S('M' + i, '旧会话 ' + i, 100 + i))];
  const palette = page => page.locator('#quick-switch');
  const options = page => page.locator('#qs-list [role="option"]');
  const selected = page => page.locator('#qs-list [aria-selected="true"]');
  await test('快速切换：Ctrl+K 打开，焦点在搜索框，再按一次关闭并还原焦点', async () => {
    const { page, context } = await open(many);
    await page.locator('#user-input').focus();
    await page.keyboard.press('Control+k');
    assert.equal(await palette(page).isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'qs-input');
    await page.keyboard.press('Control+k');
    assert.equal(await palette(page).isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'user-input');
    await context.close();
  });
  await test('快速切换：默认列出新建对话和最近的会话，最多 50 条', async () => {
    const { page, context } = await open(many);
    await page.keyboard.press('Control+k');
    const first = await options(page).first().innerText();
    assert.match(first, /新建对话/);
    assert.match(await options(page).nth(1).innerText(), /修复登录问题/);
    assert.equal(await options(page).count(), 51);
    assert.match(await selected(page).innerText(), /新建对话/);
    await context.close();
  });
  await test('快速切换：输入过滤，标题和目录都能搜，多个词都要匹配', async () => {
    const { page, context } = await open(many);
    await page.keyboard.press('Control+k');
    await page.locator('#qs-input').fill('周报');
    assert.equal(await options(page).count(), 1); assert.match(await options(page).first().innerText(), /写周报/);
    await page.locator('#qs-input').fill('report');
    assert.match(await options(page).first().innerText(), /写周报/);
    await page.locator('#qs-input').fill('cc配置经验');
    assert.match(await options(page).first().innerText(), /工具链\.md 更新/);
    await page.locator('#qs-input').fill('旧会话 6');
    assert.ok(await options(page).count() >= 1);
    for (const t of await options(page).allInnerTexts()) { assert.match(t, /旧会话/); assert.match(t, /6/); } // 每个词分别匹配
    await page.locator('#qs-input').fill('不存在的东西');
    assert.equal(await options(page).count(), 0);
    assert.match(await page.locator('#qs-list').innerText(), /没有匹配的会话/);
    await context.close();
  });
  await test('快速切换：方向键选择，Enter 打开会话', async () => {
    const { page, context } = await open(many);
    await page.keyboard.press('Control+k');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
    assert.match(await selected(page).innerText(), /写周报/);
    await page.keyboard.press('ArrowUp');
    assert.match(await selected(page).innerText(), /修复登录问题/);
    await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
    assert.match(await selected(page).innerText(), /旧会话/, '从顶部往上绕到最后一条');
    await page.locator('#qs-input').fill('周报');
    await page.keyboard.press('Enter');
    assert.equal(await palette(page).isVisible(), false);
    const r = (await sent(page, 'resume_session')).at(-1);
    assert.equal(r.sessionId, 'K2'); assert.equal(r.directory, 'D:/work/report');
    await context.close();
  });
  await test('快速切换：点击打开，鼠标悬停改变选中', async () => {
    const { page, context } = await open(many);
    await page.keyboard.press('Control+k');
    await options(page).nth(2).hover();
    assert.match(await selected(page).innerText(), /写周报/);
    await options(page).nth(1).click();
    assert.equal((await sent(page, 'resume_session')).at(-1).sessionId, 'K1');
    await context.close();
  });
  await test('快速切换：选新建对话', async () => {
    const { page, context } = await open(many);
    await page.evaluate(() => { state.cwd = 'D:/projects/app'; updateUIState(); window.__sent.length = 0; });
    await page.keyboard.press('Control+k'); await page.keyboard.press('Enter');
    assert.equal((await sent(page, 'create_session')).length, 1);
    await page.evaluate(() => { state.cwd = null; updateUIState(); window.__sent.length = 0; });
    await page.keyboard.press('Control+k'); await page.keyboard.press('Enter');
    assert.equal((await sent(page, 'pick_directory')).length, 1, '没有目录时先选目录');
    await context.close();
  });
  await test('快速切换：Esc 和点外面关闭', async () => {
    const { page, context } = await open(many);
    await page.keyboard.press('Control+k'); await page.keyboard.press('Escape');
    assert.equal(await palette(page).isVisible(), false);
    await page.keyboard.press('Control+k');
    await page.mouse.click(10, 10);
    assert.equal(await palette(page).isVisible(), false);
    await context.close();
  });
  await test('快速切换：显示后台任务状态和目录', async () => {
    const { page, context, emit } = await open(many);
    await emit({ type: 'session_activity', runId: 'rk', sessionId: 'K2', activity: 'waiting' });
    await page.keyboard.press('Control+k');
    const row = options(page).nth(2);
    assert.equal(await row.locator('.session-activity').getAttribute('data-activity'), 'waiting');
    assert.match(await row.innerText(), /report/);
    await context.close();
  });
  await test('快速切换：标题里的 HTML 不会执行，打开时不影响输入框内容', async () => {
    const { page, context } = await open([S('X1', '<img src=x onerror="window.__xss=1">', 1)]);
    await page.locator('#user-input').fill('写了一半');
    await page.keyboard.press('Control+k');
    assert.equal(await page.locator('#qs-list img').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#user-input').inputValue(), '写了一半');
    await context.close();
  });
  await test('快速切换：窄窗口不溢出', async () => {
    const made = await makePage({ width: 375, height: 700 });
    await made.page.evaluate(g => { window.__groups = g; }, groupsOf(many));
    await made.emit({ type: 'session_list', groups: groupsOf(many) });
    await made.page.keyboard.press('Control+k');
    const r = await made.page.locator('.qs-panel').evaluate(el => { const b = el.getBoundingClientRect(); return { l: b.left, r: b.right, w: innerWidth, h: b.bottom, vh: innerHeight }; });
    assert.ok(r.l >= 0 && r.r <= r.w && r.h <= r.vh);
    await made.context.close();
  });
  // ── 思考记录：一行小字，不占整行 ──
  await test('思考记录：缺结束信号也不写「未完成」，宽度贴合文字，点开后才铺满', async () => {
    const { page, context, emit } = await open();
    const stream = event => emit({ type: 'stream_event', event });
    await emit({ type: 'status', status: 'ready', cwd: 'D:/think', sessionId: 'TK' });
    await emit({ type: 'user_echo', content: '问题' });
    await emit({ type: 'status', status: 'thinking' });
    await stream({ type: 'message_start', message: { id: 'tk1', role: 'assistant', content: [] } });
    await stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    await stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想一想' } });
    await stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    await emit({ type: 'assistant', content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '回答'.repeat(80) }] });
    const rec = page.locator('details.thinking-record');
    await rec.waitFor();
    const view = () => rec.evaluate(el => {
      const bubble = el.closest('.message').getBoundingClientRect(), b = el.getBoundingClientRect();
      return { text: el.textContent, w: b.width, bubble: bubble.width, h: b.height, bg: getComputedStyle(el).backgroundColor, complete: el.dataset.complete };
    });
    let v = await view();
    assert.equal(v.complete, 'false');
    assert.doesNotMatch(v.text, /未完成/);
    assert.ok(v.w < v.bubble / 3, '收起时只占文字宽度：' + JSON.stringify(v));
    assert.ok(v.h <= 26, '收起时一行：' + v.h);
    assert.match(v.bg, /^rgb\(/, '底色不透明，壁纸上也看得清');
    await rec.locator('summary').click();
    v = await view();
    assert.ok(v.w > v.bubble / 2, '展开后铺开显示内容');
    await context.close();
  });
  await test('思考记录：没有内容又不到 1 秒的思考段不显示', async () => {
    const { page, context, emit } = await open();
    const stream = event => emit({ type: 'stream_event', event });
    await emit({ type: 'status', status: 'ready', cwd: 'D:/think', sessionId: 'TK2' });
    await emit({ type: 'user_echo', content: '问题' });
    await emit({ type: 'status', status: 'thinking' });
    await stream({ type: 'message_start', message: { id: 'tk2', role: 'assistant', content: [] } });
    await stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    await stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    const rec = page.locator('div.thinking-record');
    await rec.waitFor({ state: 'attached' });
    assert.equal(await rec.getAttribute('data-short'), 'true');
    assert.equal(await rec.isVisible(), false);
    await context.close();
  });
}
