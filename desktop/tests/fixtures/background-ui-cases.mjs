// 前端按会话保存状态：只向 FakeSocket 注入合成消息，不连接正式服务。
import assert from 'node:assert/strict';
export async function runBackgroundUiCases({ test, page, emit, reset }) {
  const groups = [{ directory: 'D:/isolated-ui', sessions: [
    { sessionId: 'A', summary: '会话甲', cwd: 'D:/isolated-ui' },
    { sessionId: 'B', summary: '会话乙', cwd: 'D:/isolated-ui' },
    { sessionId: 'C', summary: '会话丙', cwd: 'D:/isolated-ui' },
  ] }];
  const sent = type => page.evaluate(type => window.__sent.filter(m => m.type === type), type);
  const row = id => page.locator(`.session-item[data-session-id="${id}"]`);
  const badge = id => row(id).locator('.session-activity').getAttribute('data-activity');
  const hasBadge = id => row(id).locator('.session-activity').count();
  const prepare = async () => {
    await reset();
    await page.evaluate(() => { runUi.clear(); state.activityByRun = {}; state.runBySession = {}; state.viewRunId = null; state.switchingRun = false; state.sessionId = null; state.collapsedGroups['D:/isolated-ui'] = false; });
    await emit({ type: 'session_list', groups });
  };
  const enter = async (id, runId, { running = false, history = [] } = {}) => {
    await row(id).dispatchEvent('click');
    await emit({ type: 'run_view', runId, sessionId: id });
    await emit({ type: 'history', sessionId: id, messages: history, runId });
    await emit({ type: 'status', status: 'ready', cwd: 'D:/isolated-ui', sessionId: id, runId });
    await emit({ type: 'run_resumed', runId, running, activity: running ? 'running' : 'idle' });
  };
  const check = (name, fn) => test('后台会话前端：' + name, async () => { await prepare(); await fn(); });

  await check('切换后迟到的旧 runId 消息被忽略', async () => {
    await enter('A', 'run-a');
    await row('B').dispatchEvent('click');
    await emit({ type: 'assistant', content: 'LATE_FROM_A_BEFORE_VIEW', runId: 'run-a' });
    await emit({ type: 'run_view', runId: 'run-b', sessionId: 'B' });
    await emit({ type: 'assistant', content: 'LATE_FROM_A_AFTER_VIEW', runId: 'run-a' });
    await emit({ type: 'assistant', content: 'CURRENT_B', runId: 'run-b' });
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('CURRENT_B'));
    const text = await page.locator('#messages').innerText();
    assert.match(text, /CURRENT_B/);
    assert.doesNotMatch(text, /LATE_FROM_A/);
  });
  await check('列表显示运行中、等待批准、未读、出错', async () => {
    await enter('C', 'run-c');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'running' });
    assert.equal(await badge('A'), 'running');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'waiting' });
    assert.equal(await badge('A'), 'waiting');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'running' });
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'idle' });
    assert.equal(await badge('A'), 'done');
    await emit({ type: 'session_activity', runId: 'run-b', sessionId: 'B', activity: 'error' });
    await emit({ type: 'session_activity', runId: 'run-b', sessionId: 'B', activity: 'idle' });
    assert.equal(await badge('B'), 'error');
    assert.match(await row('A').locator('.session-activity').getAttribute('title'), /新回复/);
    await emit({ type: 'session_list', groups });
    assert.equal(await badge('A'), 'done', '列表重绘后标记还在');
  });
  await check('切回会话后清除未读', async () => {
    await enter('C', 'run-c');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'running' });
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'idle' });
    await enter('A', 'run-a');
    assert.equal(await hasBadge('A'), 0);
  });
  await check('A 的队列切走后保留，变 idle 时带 runId 自动发出', async () => {
    await enter('A', 'run-a', { running: true });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '排队的话' }));
    assert.equal(await page.evaluate(() => state.messageQueue.length), 1);
    await enter('B', 'run-b');
    assert.equal(await page.evaluate(() => state.messageQueue.length), 0, 'B 看不到 A 的队列');
    await page.evaluate(() => { window.__sent.length = 0; });
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'idle' });
    const input = await sent('user_input');
    assert.equal(input.length, 1); assert.equal(input[0].content, '排队的话'); assert.equal(input[0].runId, 'run-a');
  });
  await check('后台发送被退回时，放回 A 的队列并在下次空闲重试', async () => {
    await enter('A', 'run-a', { running: true });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '退回的话' }));
    await enter('B', 'run-b');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'idle' });
    const first = (await sent('user_input')).at(-1);
    await emit({ type: 'status', status: 'busy', clientId: first.clientId, runId: 'run-a' });
    assert.equal(await page.evaluate(() => runUi.get('run-a').messageQueue.length), 1);
    await page.evaluate(() => { window.__sent.length = 0; });
    await emit({ type: 'session_activity', runId: 'run-x', sessionId: 'C', activity: 'idle' });
    assert.equal((await sent('user_input')).length, 1, '有空位后重试');
  });
  await check('连点切换：中间会话的队列不丢，也不带到下一个会话', async () => {
    await enter('B', 'run-b', { running: true });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: 'B 的排队' }));
    await enter('C', 'run-c');
    assert.equal(await page.evaluate(() => runUi.get('run-b').messageQueue.length), 1);
    // 回到 B 的 run_view 刚到，用户已经又点了 A，紧接着 A 的 run_view 才到
    await row('B').dispatchEvent('click');
    await emit({ type: 'run_view', runId: 'run-b', sessionId: 'B' });
    await row('A').dispatchEvent('click');
    await emit({ type: 'run_view', runId: 'run-a', sessionId: 'A' });
    assert.equal(await page.evaluate(() => state.messageQueue.length), 0, 'A 不继承 B 的队列');
    assert.equal(await page.evaluate(() => runUi.get('run-b')?.messageQueue.length), 1, 'B 的队列还在');
  });
  await check('run_view 连续到达、中间没有点击也不丢队列', async () => {
    await enter('B', 'run-b', { running: true });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: 'B 的排队' }));
    await emit({ type: 'run_view', runId: 'run-a', sessionId: 'A' });
    assert.equal(await page.evaluate(() => state.messageQueue.length), 0);
    assert.equal(await page.evaluate(() => runUi.get('run-b')?.messageQueue.length), 1);
  });
  await check('run_limit 显示提示，输入框不卡在运行中', async () => {
    await enter('A', 'run-a');
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '第四个' }));
    const m = (await sent('user_input')).at(-1);
    await emit({ type: 'run_limit', limit: 3, clientId: m.clientId, runId: 'run-a' });
    await emit({ type: 'status', status: 'busy', clientId: m.clientId, runId: 'run-a' });
    assert.match(await page.locator('#messages').innerText(), /已有 3 个任务在运行，空出后自动发送/);
    assert.equal(await page.evaluate(() => state.turnActive), false);
    assert.equal(await page.evaluate(() => state.messageQueue.length), 1);
    await page.evaluate(() => { window.__sent.length = 0; });
    await emit({ type: 'session_activity', runId: 'run-b', sessionId: 'B', activity: 'idle' });
    assert.equal((await sent('user_input')).length, 1, '空出后自动发送');
  });
  await check('run_resumed running 时输入框为运行中，否则可发送', async () => {
    await enter('A', 'run-a', { running: true });
    assert.equal(await page.evaluate(() => state.turnActive), true);
    await enter('B', 'run-b', { running: false });
    assert.equal(await page.evaluate(() => state.turnActive), false);
  });
  await check('切回恢复 A 的模型、档位、权限', async () => {
    await enter('A', 'run-a');
    await page.evaluate(() => { state.currentModel = 'model-a'; state.currentEffort = 'high'; state.permissionMode = 'plan'; });
    await enter('B', 'run-b');
    await page.evaluate(() => { state.currentModel = 'model-b'; state.currentEffort = 'low'; state.permissionMode = 'default'; });
    await page.evaluate(() => { window.__sent.length = 0; });
    await enter('A', 'run-a');
    assert.deepEqual(await page.evaluate(() => [state.currentModel, state.currentEffort, state.permissionMode]), ['model-a', 'high', 'plan']);
    assert.equal((await sent('resume_session'))[0].permissionMode, 'plan');
    assert.equal((await sent('resume_session'))[0].title, '会话甲');
  });
  await check('删除运行中的会话，确认文案写明会停止任务', async () => {
    await enter('C', 'run-c');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'running' });
    let text = '';
    const onDialog = d => { text = d.message(); d.dismiss(); };
    page.once('dialog', onDialog);
    await row('A').locator('.btn-icon-danger').dispatchEvent('click');
    assert.match(text, /停止/);
    page.once('dialog', d => { text = d.message(); d.dismiss(); });
    await row('B').locator('.btn-icon-danger').dispatchEvent('click');
    assert.doesNotMatch(text, /停止/);
  });
  await check('删除后队列被清除，不会发到别的会话', async () => {
    await enter('A', 'run-a', { running: true });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '不该发出' }));
    await enter('B', 'run-b');
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: 'A', activity: 'running' });
    await emit({ type: 'session_deleted', sessionId: 'A' });
    await page.evaluate(() => { window.__sent.length = 0; });
    await emit({ type: 'session_activity', runId: 'run-a', sessionId: null, activity: 'idle' });
    assert.equal((await sent('user_input')).length, 0);
    assert.equal(await page.evaluate(() => runUi.has('run-a')), false);
  });
  await check('后台新会话拿到 ID 后补上自动标题并刷新列表', async () => {
    await page.evaluate(() => { state.sessionId = null; state.viewRunId = 'run-new'; state.pendingAutoTitle = '帮我分析日志'; });
    await row('B').dispatchEvent('click');
    await emit({ type: 'run_view', runId: 'run-b', sessionId: 'B' });
    await page.evaluate(() => { window.__sent.length = 0; });
    await emit({ type: 'session_activity', runId: 'run-new', sessionId: 'new-id', activity: 'running' });
    const rename = await sent('rename_session');
    assert.equal(rename.length, 1); assert.equal(rename[0].sessionId, 'new-id');
    assert.match(rename[0].title, /帮我分析日志/);
    await page.waitForFunction(() => window.__sent.some(m => m.type === 'get_sessions'));
  });
  await page.evaluate(() => { runUi.clear(); state.activityByRun = {}; state.runBySession = {}; state.viewRunId = null; state.switchingRun = false; });
}
