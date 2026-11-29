// 真 ws-handler + 真 WebSocket + 纯内存 SDK 替身（不导入真 SDK、不读凭据、不调用模型）。
// 覆盖队列收尾/立即打断、错误去重通知、动态命令/Skills 的权威快照和迟到响应。
// 用法：node tests/queue-flow.test.mjs；临时端口，所有等待有上限，finally 关闭服务。
import assert from 'node:assert/strict';
import { register, createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { defineScenario, orphanFlushCalls } from './fixtures/fake-claude-service.mjs';
register('./fixtures/fake-loader.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');
const { handleConnection, subscribeToolEvents } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/ws-handler.js`);
const server = createServer((_req, res) => res.writeHead(404).end());
const wss = new WebSocketServer({ server });
wss.on('connection', handleConnection);
const turns = [], messages = [], waiters = new Set(), results = [];
const unsubscribe = subscribeToolEvents((ev, kind) => { if (kind === 'turn') turns.push(ev); });
const waitFor = (pred, label, ms = 6500) => {
  if (pred(messages)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const entry = { pred, resolve, reject, timer: null };
    entry.timer = setTimeout(() => { waiters.delete(entry); reject(new Error('timeout: ' + label)); }, ms);
    waiters.add(entry);
  });
};
function receive(raw) {
  messages.push(JSON.parse(raw.toString()));
  for (const entry of [...waiters]) if (entry.pred(messages)) {
    waiters.delete(entry); clearTimeout(entry.timer); entry.resolve();
  }
}
const idleCount = log => log.filter(m => m.type === 'status' && m.status === 'idle').length;
let ws, clientId = 0;
const send = msg => ws.send(JSON.stringify(msg));
const prompt = (content, extra = {}) => send({ type: 'user_input', content, clientId: ++clientId, ...extra });
function reset() { messages.length = 0; turns.length = 0; }
async function test(name, fn) {
  await fn(); results.push(name); console.log('PASS ' + name);
}
const init = { type: 'system', subtype: 'init', session_id: 'fake-session', cwd: 'D:/tmp/queue-test', model: 'fake', skills: [], slash_commands: [] };
const result = (extra = {}) => ({ type: 'result', subtype: 'success', result: '合成结果', uuid: 'synthetic-result', session_id: 'fake-session', ...extra });
const msg = message => ({ message });
async function scripted(name, steps, options = {}) {
  reset(); defineScenario(name, { steps: [msg(init), ...steps], ...options }); prompt(name);
  await waitFor(log => idleCount(log) === 1, name + ' idle');
}
const watchdog = setTimeout(() => { console.error('测试超过 45 秒'); process.exit(1); }, 45000);
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  ws = new WebSocket(`ws://127.0.0.1:${port}`); ws.on('message', receive);
  await once(ws, 'open');
  send({ type: 'create_session', directory: 'D:/tmp/queue-test' });
  await waitFor(log => log.some(m => m.status === 'ready'), 'ready');
  await test('普通队列在 done 收尾阶段碰到 busy，idle 后重试只执行一次', async () => {
    reset(); prompt('quick:A');
    await waitFor(log => log.some(m => m.status === 'done'), 'A done');
    const retryId = ++clientId;
    const retry = { type: 'user_input', content: 'quick:B', clientId: retryId };
    send(retry);
    await waitFor(log => log.some(m => m.status === 'busy' && m.clientId === retryId), 'B busy');
    assert.equal(messages.some(m => m.type === 'user_echo' && m.content === 'quick:B'), false);
    await waitFor(log => idleCount(log) === 1, 'A idle');
    send(retry);
    await waitFor(log => idleCount(log) === 2, 'B idle');
    assert.equal(messages.filter(m => m.type === 'result').length, 2);
    assert.equal(messages.filter(m => m.type === 'user_echo' && m.content === 'quick:B').length, 1);
    assert.equal(messages.some(m => m.status === 'cancelled' || m.type === 'error'), false);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'done', 'start', 'done']);
  });
  await test('显式立即发送在最终 result 后等收尾，两个独立 idle', async () => {
    reset(); prompt('quick:C');
    await waitFor(log => log.some(m => m.status === 'done'), 'C done');
    prompt('quick:D', { queueIfBusy: false });
    await waitFor(log => idleCount(log) === 2, 'D idle');
    const firstIdle = messages.findIndex(m => m.status === 'idle');
    assert.ok(messages.findIndex(m => m.type === 'user_echo' && m.content === 'quick:D') > firstIdle);
    assert.equal(messages.some(m => m.status === 'cancelled'), false);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'done', 'start', 'done']);
  });
  await test('中途 result 后仍在干活：立即打断，旧轮不发 idle/cancelled', async () => {
    reset(); prompt('multi:E');
    await waitFor(log => log.some(m => m.type === 'assistant'), 'E resumed activity');
    const at = Date.now(); prompt('quick:F', { queueIfBusy: false });
    await waitFor(log => log.some(m => m.type === 'user_echo' && m.content === 'quick:F'), 'F echo');
    assert.ok(Date.now() - at < 1500);
    await waitFor(log => idleCount(log) === 1, 'F idle');
    assert.equal(messages.some(m => m.status === 'cancelled'), false);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'start', 'done']);
  });
  await test('错误 result 后迭代器收尾异常：只有权威 result，不重复错误卡/通知', async () => {
    await scripted('error-close', [msg(result({ subtype: 'error_max_turns', errors: ['达到上限'] })), { error: 'iterator closing' }]);
    assert.equal(messages.filter(m => m.type === 'error').length, 0);
    assert.equal(messages.filter(m => m.type === 'result').length, 1);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'error']);
    assert.match(turns[1].summary, /达到上限/);
  });
  await test('错误 result 后有新活动再异常：不能吞掉新错误', async () => {
    await scripted('error-then-activity', [msg(result({ subtype: 'error_during_execution', is_error: true })), msg({ type: 'assistant', message: { content: '继续执行' } }), { error: 'NEW_FAILURE' }]);
    assert.equal(messages.filter(m => m.type === 'error' && m.message === 'NEW_FAILURE').length, 1);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'error']);
  });
  await test('success result 后真正异常：通知 error 而非成功', async () => {
    await scripted('success-then-error', [msg(result()), { error: 'FAILED_AFTER_SUCCESS' }]);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'error']);
    assert.equal(turns[1].summary, 'FAILEDAFTERSUCCESS');
  });
  await test('legacy error subtype 与 success+is_error 都通知失败', async () => {
    for (const variant of [{ subtype: 'error' }, { subtype: 'success', is_error: true }]) {
      await scripted('error-variant-' + variant.subtype, [msg(result(variant))]);
      assert.deepEqual(turns.map(t => t.kind), ['start', 'error']);
    }
  });
  await test('本地字符串输出与 user 工具结果通过真实 WS 转发', async () => {
    await scripted('local-and-tool', [
      msg({ type: 'system', subtype: 'local_command_output', content: '本地命令合成输出' }),
      msg({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'test-tool', is_error: true, content: '失败' }] } }), msg(result()),
    ]);
    assert.deepEqual(messages.find(m => m.type === 'assistant').content, [{ type: 'text', text: '本地命令合成输出' }]);
    assert.equal(messages.find(m => m.type === 'tool_result').is_error, true);
    assert.equal(messages.find(m => m.type === 'tool_result').tool_use_id, 'test-tool');
  });
  await test('init Skills/命令分组，bundled Skill 不因 builtin 标记进错菜单', async () => {
    reset();
    defineScenario('catalog-init', {
      steps: [msg({ ...init, skills: ['doctor'], slash_commands: ['help', 'doctor'] }), { delay: 100 }, msg(result())],
      commands: [{ name: 'doctor', builtin: true, description: 'bundled skill' }, { name: 'help', builtin: true, description: '帮助' }, { name: 'personal', description: '个人技能' }],
    });
    prompt('catalog-init'); await waitFor(log => idleCount(log) === 1, 'catalog init idle');
    assert.deepEqual(messages.filter(m => m.type === 'cmds_list').at(-1).commands.map(c => c.name), ['help']);
    assert.deepEqual(messages.filter(m => m.type === 'skills_list').at(-1).skills.map(c => c.name), ['doctor', 'personal']);
  });
  await test('动态目录去重 builtin 优先，删除/空目录生效，迟到 init 响应不覆盖', async () => {
    reset();
    defineScenario('catalog-race', {
      commands: [{ name: 'STALE_INIT', builtin: true }], catalogDelay: 120,
      steps: [msg(init), { delay: 10 }, msg({ type: 'system', subtype: 'commands_changed', commands: [
        { name: 'future', description: '插件同名' }, { name: 'future', builtin: true, description: '内置优先', argumentHint: '<path>', aliases: ['f'] }, { name: 'new-skill', description: '新增技能' },
      ] }), { delay: 30 }, msg({ type: 'system', subtype: 'commands_changed', commands: [] }), { delay: 180 }, msg(result())],
    });
    prompt('catalog-race'); await waitFor(log => idleCount(log) === 1, 'catalog race idle');
    const commands = messages.filter(m => m.type === 'cmds_list');
    assert.equal(commands.length, 3); assert.deepEqual(commands[0].commands, []);
    assert.equal(commands[1].commands.length, 1); assert.equal(commands[1].commands[0].description, '内置优先');
    assert.deepEqual(commands[1].commands[0].aliases, ['f']);
    assert.deepEqual(commands.at(-1).commands, []);
    const skills = messages.filter(m => m.type === 'skills_list');
    assert.deepEqual(skills[0].skills.map(s => s.name), ['new-skill']); assert.deepEqual(skills.at(-1).skills, []);
    assert.equal(JSON.stringify(messages).includes('STALE_INIT'), false);
  });
  await test('被替换 query 的 supportedCommands 迟到也不写入新目录', async () => {
    reset();
    defineScenario('catalog-replaced', { commands: [{ name: 'OLD_QUERY', builtin: true }], catalogDelay: 220,
      steps: [msg(init), msg({ type: 'assistant', message: { content: 'running' } }), { delay: 400 }, msg(result())] });
    prompt('catalog-replaced'); await waitFor(log => log.some(m => m.type === 'assistant'), 'old query started');
    prompt('quick:new-query', { queueIfBusy: false });
    await waitFor(log => idleCount(log) === 1, 'replacement idle');
    assert.equal(JSON.stringify(messages).includes('OLD_QUERY'), false);
  });
  await test('旧 query 打断后吐出的缓存任务/结果不污染新轮次', async () => {
    reset();
    defineScenario('buffered-old-query', { allowBufferedAfterAbort: true, steps: [msg(init),
      msg({ type: 'assistant', message: { content: 'old query running' } }), { delay: 180 },
      msg({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'stale', description: 'STALE_BUFFERED_TASK' }] }),
      msg(result({ result: 'STALE_BUFFERED_RESULT' })),
    ] });
    prompt('buffered-old-query'); await waitFor(log => log.some(m => m.type === 'assistant'), 'old buffered activity');
    prompt('quick:buffer-replacement', { queueIfBusy: false });
    await waitFor(log => idleCount(log) === 1, 'buffer replacement idle');
    assert.equal(JSON.stringify(messages).includes('STALE_BUFFERED'), false);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'start', 'done']);
  });
  for (const type of ['create_session', 'resume_session']) await test('切会话后旧缓冲目录/结果失效：' + type, async () => {
    reset();
    let finished, timer;
    const ended = new Promise(resolve => { finished = resolve; });
    defineScenario('session-switch-' + type, { allowBufferedAfterAbort: true, onFinished: finished, steps: [msg(init),
      msg({ type: 'assistant', message: { content: 'old session running' } }), { delay: 200 },
      msg({ type: 'system', subtype: 'commands_changed', commands: [{ name: 'STALE_SESSION_COMMAND', builtin: true }] }),
      msg(result({ result: 'STALE_SESSION_RESULT' })),
    ] });
    prompt('session-switch-' + type);
    await waitFor(log => log.some(m => m.type === 'assistant'), 'old session running');
    send({ type, directory: 'D:/tmp/new-session-test', ...(type === 'resume_session' ? { sessionId: 'new-session' } : {}) });
    await waitFor(log => log.some(m => m.status === 'ready'), 'new session ready');
    const ready = messages.findIndex(m => m.status === 'ready');
    try {
      await Promise.race([ended, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('old iterator did not finish')), 3000); })]);
    } finally { clearTimeout(timer); }
    await new Promise(resolve => setImmediate(resolve));
    send({ type: 'get_sessions' });
    await waitFor(log => log.some(m => m.type === 'session_list'), 'WS read barrier');
    const afterReady = messages.slice(ready + 1);
    assert.equal(JSON.stringify(afterReady).includes('STALE_SESSION'), false);
    assert.equal(afterReady.some(m => m.status === 'idle' || m.status === 'cancelled'), false);
    assert.deepEqual(turns.map(t => t.kind), ['start', 'done']); // 切走后旧会话继续跑到完成
  });
  await test('切会话后的遗留任务只归属旧查询会话，不误冲刷新会话', async () => {
    reset(); orphanFlushCalls.length = 0;
    let finished, timer;
    const ended = new Promise(resolve => { finished = resolve; });
    defineScenario('orphan-session-A', { allowBufferedAfterAbort: true, onFinished: finished, steps: [
      msg({ ...init, session_id: 'orphan-session-A' }),
      msg({ type: 'system', subtype: 'task_started', task_id: 'orphan-A-task', description: '仅属于 A 的任务' }),
      { delay: 200 }, msg(result()),
    ] });
    prompt('orphan-session-A');
    await waitFor(log => log.some(m => m.type === 'task_event'), 'A task started');
    send({ type: 'resume_session', sessionId: 'orphan-session-B', directory: 'D:/tmp/queue-test' });
    await waitFor(log => log.some(m => m.status === 'ready'), 'B ready');
    try {
      await Promise.race([ended, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('A did not finish')), 3000); })]);
    } finally { clearTimeout(timer); }
    await new Promise(resolve => setImmediate(resolve));
    reset();
    defineScenario('run-orphan-B', { steps: [msg({ ...init, session_id: 'orphan-session-B' }), msg(result())] });
    prompt('run-orphan-B'); await waitFor(log => idleCount(log) === 1, 'B idle');
    assert.equal(orphanFlushCalls.length, 0);
    reset();
    send({ type: 'resume_session', sessionId: 'orphan-session-A', directory: 'D:/tmp/queue-test' });
    await waitFor(log => log.some(m => m.status === 'ready'), 'A ready');
    defineScenario('run-orphan-A-again', { steps: [msg({ ...init, session_id: 'orphan-session-A' }), msg(result())] });
    prompt('run-orphan-A-again'); await waitFor(log => idleCount(log) === 1, 'A idle');
    assert.deepEqual(orphanFlushCalls.map(call => call.resume), ['orphan-session-A']);
  });
  if (process.env.RECORDED_CATALOG_PATH) await test('录制的新版完整目录经真实 WS 分类转发：28 命令 / 16 Skills', async () => {
    const recorded = JSON.parse(await readFile(process.env.RECORDED_CATALOG_PATH, 'utf8'));
    assert.equal(recorded.slashCommands.length, 44); assert.equal(recorded.skills.length, 16);
    reset();
    defineScenario('recorded-catalog', {
      steps: [msg({ ...init, slash_commands: recorded.slashCommands, skills: recorded.skills }), { delay: 100 }, msg(result())],
      commands: recorded.controlCommands,
    });
    prompt('recorded-catalog'); await waitFor(log => idleCount(log) === 1, 'recorded catalog idle');
    const commands = messages.filter(m => m.type === 'cmds_list').at(-1).commands;
    const skills = messages.filter(m => m.type === 'skills_list').at(-1).skills;
    const expectedCommands = recorded.slashCommands.filter(name => !recorded.skills.includes(name));
    assert.deepEqual(commands.map(c => c.name).sort(), expectedCommands.sort());
    assert.deepEqual(skills.map(s => s.name).sort(), [...recorded.skills].sort());
    assert.deepEqual(skills.find(s => s.name === 'code-review').aliases, ['review']);
    for (const entry of [...commands, ...skills]) {
      const source = recorded.controlCommands.find(c => c.name === entry.name);
      assert.equal(entry.description, source.description);
      assert.equal(entry.argumentHint, source.argumentHint);
    }
    if (process.env.CATALOG_REPLAY_OUTPUT) await writeFile(process.env.CATALOG_REPLAY_OUTPUT, JSON.stringify({
      kind: 'recorded-sdk-0.3.287-catalog-through-current-ws-handler-no-model',
      commands, skills,
    }, null, 2));
  });
  console.log(`\n${results.length} 通过, 0 失败（无模型请求）`);
} catch (e) {
  console.error(e); process.exitCode = 1;
} finally {
  clearTimeout(watchdog); unsubscribe();
  for (const entry of waiters) { clearTimeout(entry.timer); entry.reject(new Error('test cleanup')); }
  ws?.terminate(); for (const client of wss.clients) client.terminate();
  await new Promise(res => wss.close(res));
  await new Promise(res => server.close(res));
}
