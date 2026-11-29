// 真 WS handler + 真随机本机 WS + 纯内存 SDK；不读取用户配置或调用模型。
// 只接管应用 5/10 分钟权限定时器，手动触发竞态，不修改生产超时值。
import assert from 'node:assert/strict';
import { register, createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once, getEventListeners } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { defineScenario, defineHistory } from './fixtures/fake-claude-service.mjs';
register('./fixtures/fake-loader.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');
const { handleConnection } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/ws-handler.js`);
const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout;
const timers = new Set(), traces = [], results = [];
const nativeInfo = console.info;
console.info = (...args) => { if (args[0] === '[permission]') traces.push(args[1]); else nativeInfo(...args); };
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 300000 && ms !== 600000) return nativeSet(fn, ms, ...args);
  const timer = { ms, callback: () => fn(...args) }; timers.add(timer); return timer;
};
globalThis.clearTimeout = timer => { if (timer?.callback) timers.delete(timer); else nativeClear(timer); };
function fire(timer) { timers.delete(timer); timer.callback(); }
const bounded = (promise, label) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = nativeSet(() => reject(new Error('timeout: ' + label)), 900); })]).finally(() => nativeClear(timer));
};
const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve }; };
const questions = [{ question: '合成问题？', options: [{ label: '甲' }, { label: '乙' }] }];
const opts = (id, signal, extra = {}) => ({ toolUseID: 'tool-' + id, requestId: 'request-' + id, signal: signal || new AbortController().signal, ...extra });
const server = createServer((_req, res) => res.writeHead(404).end());
const wss = new WebSocketServer({ server }); wss.on('connection', handleConnection);
let seq = 0;
async function test(name, fn) {
  const messages = [], waiters = new Set();
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  ws.on('message', raw => {
    messages.push(JSON.parse(raw));
    for (const check of [...waiters]) check();
  });
  const wait = (pred, label) => {
    if (pred(messages)) return Promise.resolve();
    let check;
    const promise = new Promise(resolve => { check = () => { if (pred(messages)) resolve(); }; waiters.add(check); });
    return bounded(promise, label).finally(() => waiters.delete(check));
  };
  const send = data => ws.send(JSON.stringify(data));
  const response = (request, extra = {}) => send({ type: request.type === 'question_request' ? 'question_response' : 'permission_response', toolUseID: request.toolUseID, requestId: request.requestId, ...extra });
  const barrier = async () => { const n = messages.filter(m => m.type === 'session_list').length; send({ type: 'get_sessions' }); await wait(log => log.filter(m => m.type === 'session_list').length > n, 'WS barrier'); };
  const run = (action, after = [], before = []) => {
    const name = 'permission-fixture-' + ++seq, ended = deferred();
    defineScenario(name, { steps: [...before, { run: action }, ...after], onFinished: ended.resolve });
    send({ type: 'user_input', content: name, clientId: name });
    return ended.promise;
  };
  try {
    await once(ws, 'open'); send({ type: 'create_session', directory: 'D:/synthetic-permission-only' });
    await wait(log => log.some(m => m.status === 'ready'), 'ready');
    await fn({ ws, messages, wait, send, response, barrier, run });
    results.push({ name, passed: true }); console.log('PASS ' + name);
  } catch (error) { results.push({ name, passed: false, error: error.message }); console.error('FAIL ' + name + ': ' + error.message); }
  finally {
    if (ws.readyState !== WebSocket.CLOSED) { const closed = once(ws, 'close'); ws.close(); await bounded(closed, 'close').catch(() => ws.terminate()); }
    // Broken pre-fix implementations can leak overwritten promises/timers. Drain only fake timers.
    for (const timer of [...timers]) fire(timer);
    await new Promise(resolve => setImmediate(resolve));
  }
}
const watchdog = nativeSet(() => { console.error('权限测试超过 40 秒'); process.exit(1); }, 40000);
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  await test('并行权限/问答独立关联，只有队首计时且保留原始问答输入', async ({ run, messages, wait, response }) => {
    let answers;
    const ended = run(async ({ canUseTool }) => {
      answers = await Promise.all([
        canUseTool('Read', { sentinel: 'PRIVATE_SYNTHETIC_INPUT' }, opts('a', null, { toolUseID: 'shared' })),
        canUseTool('Write', {}, opts('b', null, { toolUseID: 'shared' })),
        canUseTool('AskUserQuestion', { questions, annotations: { synthetic: true } }, opts('q')),
      ]);
    });
    await wait(log => log.filter(m => /^(permission|question)_request$/.test(m.type)).length === 3, 'three prompts');
    const requests = messages.filter(m => /^(permission|question)_request$/.test(m.type));
    assert.equal(timers.size, 1); assert.equal([...timers][0].ms, 300000);
    assert.deepEqual(requests.map(m => m.requestId), ['request-a', 'request-b', 'request-q']);
    response(requests[0], { granted: true });
    await wait(log => log.some(m => m.type === 'permission_closed' && m.requestId === 'request-a'), 'first closed');
    assert.equal(timers.size, 1);
    response(requests[1], { granted: false });
    await wait(log => log.some(m => m.type === 'permission_closed' && m.requestId === 'request-b'), 'second closed');
    assert.equal([...timers][0].ms, 600000);
    response(requests[2], { answers: { '合成问题？': '乙' } });
    await bounded(ended, 'all answers');
    assert.deepEqual(answers.map(a => a.behavior), ['allow', 'deny', 'allow']);
    assert.deepEqual(answers[2].updatedInput, { questions, annotations: { synthetic: true }, answers: { '合成问题？': '乙' } });
    assert.equal(timers.size, 0);
  });
  await test('已取消 signal 不发卡片，也不等待超时', async ({ run, messages }) => {
    const controller = new AbortController(); controller.abort(); let answers;
    const ended = run(async ({ canUseTool }) => { answers = await Promise.all(['Read', 'AskUserQuestion'].map(name => canUseTool(name, { questions }, opts(name, controller.signal)))); });
    await bounded(ended, 'already aborted');
    assert.deepEqual(answers.map(a => a.behavior), ['deny', 'deny']);
    assert.equal(messages.some(m => /_request$/.test(m.type)), false); assert.equal(timers.size, 0);
  });
  await test('SDK 取消立即解决，移除监听器，已排队超时回调也不能二次结束', async ({ run, wait, messages }) => {
    const controller = new AbortController(); let answer;
    const ended = run(async ({ canUseTool }) => { answer = await canUseTool('Read', {}, opts('cancel', controller.signal)); });
    await wait(log => log.some(m => m.type === 'permission_request'), 'request');
    const timer = [...timers][0];
    controller.abort(); await bounded(ended, 'signal cancellation');
    await wait(log => log.some(m => m.type === 'permission_closed'), 'closed');
    assert.equal(answer.behavior, 'deny');
    assert.equal(messages.find(m => m.type === 'permission_closed').reason, 'sdk_cancelled');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.equal(timers.size, 0);
    fire(timer); assert.equal(messages.some(m => m.type === 'permission_timeout'), false);
  });
  await test('超时带展示状态，迟到允许无效，后续请求仍可回答', async ({ run, wait, messages, send, response, barrier }) => {
    let answers;
    const ended = run(async ({ canUseTool }) => { answers = await Promise.all(['timeout', 'next'].map(id => canUseTool('Read', {}, opts(id)))); });
    await wait(log => log.filter(m => m.type === 'permission_request').length === 2, 'requests');
    const [first, next] = messages.filter(m => m.type === 'permission_request');
    send({ type: 'prompt_shown', kind: 'permission', toolUseID: first.toolUseID, requestId: first.requestId }); await barrier();
    fire([...timers][0]);
    await wait(log => log.some(m => m.type === 'permission_timeout'), 'timeout');
    assert.equal(messages.find(m => m.type === 'permission_timeout').shown, true);
    response(first, { granted: true }); response(next, { granted: false });
    await bounded(ended, 'ended'); assert.deepEqual(answers.map(a => a.behavior), ['deny', 'deny']); assert.equal(timers.size, 0);
  });
  await test('回答先赢竞态，后续 timeout/abort 不重复结束', async ({ run, wait, messages, response, barrier }) => {
    const controller = new AbortController(); let answer;
    const ended = run(async ({ canUseTool }) => { answer = await canUseTool('Read', {}, opts('race', controller.signal)); });
    await wait(log => log.some(m => m.type === 'permission_request'), 'request');
    const timer = [...timers][0]; response(messages.find(m => m.type === 'permission_request'), { granted: true });
    await bounded(ended, 'answer'); fire(timer); controller.abort(); await barrier();
    assert.equal(answer.behavior, 'allow'); assert.equal(messages.filter(m => m.type === 'permission_closed').length, 1);
    assert.equal(messages.some(m => m.type === 'permission_timeout'), false); assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
  await test('明确停止与 SDK 自行中断有不同归因', async ({ run, wait, messages, send }) => {
    let answer;
    const marker = { message: { type: 'user', message: { content: '[Request interrupted by user]' } } };
    const ended = run(async ({ canUseTool }) => { answer = await canUseTool('Read', {}, opts('stop')); }, [marker]);
    await wait(log => log.some(m => m.type === 'permission_request'), 'request'); send({ type: 'interrupt' });
    await bounded(ended, 'user stop'); await wait(log => log.some(m => m.subtype === 'interrupted'), 'marker');
    assert.equal(answer.behavior, 'deny'); assert.equal(messages.find(m => m.type === 'permission_closed').reason, 'user_interrupt');
    assert.equal(messages.find(m => m.subtype === 'interrupted').reason, 'user_interrupt');
  });
  await test('仅 SDK 标记不声称用户停止，引用标记的普通文本不误判', async ({ run, wait, messages }) => {
    await bounded(run(async () => {}, [
      { message: { type: 'user', message: { content: '[Request interrupted by user]' } } },
      { message: { type: 'user', message: { content: '请解释 [Request interrupted by user] 这段文字' } } },
    ]), 'markers');
    await wait(log => log.some(m => m.status === 'idle'), 'idle');
    const interrupted = messages.filter(m => m.subtype === 'interrupted');
    assert.equal(interrupted.length, 1); assert.equal(interrupted[0].reason, 'sdk_interrupted');
    assert.doesNotMatch(interrupted[0].message, /已被用户/); assert.ok(messages.some(m => m.type === 'user' && m.content.startsWith('请解释')));
  });
  for (const mode of ['replacement', 'disconnect']) await test('结束旧提示与拒绝迟到回调：' + mode, async ({ run, wait, messages, send, ws }) => {
    let handler, answer;
    const ended = run(async ({ canUseTool }) => { handler = canUseTool; answer = await canUseTool('Read', {}, opts(mode)); });
    await wait(log => log.some(m => m.type === 'permission_request'), 'request');
    if (mode === 'disconnect') { const closed = once(ws, 'close'); ws.close(); await closed; }
    else send({ type: 'user_input', content: 'quick:replacement', queueIfBusy: false });
    await bounded(ended, 'old request ends'); assert.equal(answer.behavior, 'deny');
    const count = messages.filter(m => /_request$/.test(m.type)).length;
    const late = await bounded(handler('Read', {}, opts('late-' + mode)), 'late handler');
    assert.equal(late.behavior, 'deny'); assert.equal(messages.filter(m => /_request$/.test(m.type)).length, count); assert.equal(timers.size, 0);
  });
  await test('被替换查询的迟到异常不清除新轮权限', async ({ run, wait, messages, send, response, barrier }) => {
    const releaseOld = deferred(), entered = deferred();
    const oldEnded = run(async () => { entered.resolve(); await releaseOld.promise; }, [{ error: 'STALE_PERMISSION_TURN_ERROR' }]);
    try {
      await bounded(entered.promise, 'old entered');
      const currentEnded = deferred();
      defineScenario('new-after-old-error', { steps: [{ run: async ({ canUseTool }) => { await canUseTool('Read', {}, opts('new-error-guard')); } }], onFinished: currentEnded.resolve });
      send({ type: 'user_input', content: 'new-after-old-error', queueIfBusy: false });
      await wait(log => log.some(m => m.type === 'permission_request'), 'current card');
      const at = messages.length; releaseOld.resolve(); await bounded(oldEnded, 'old failed'); await barrier();
      assert.equal(messages.slice(at).some(m => m.status === 'error' || m.type === 'error'), false);
      response(messages.find(m => m.type === 'permission_request'), { granted: false }); await bounded(currentEnded.promise, 'current ended');
    } finally { releaseOld.resolve(); }
  });
  await test('查询正常退出也清理未 await 的权限 promise', async ({ run, wait, messages }) => {
    let answerPromise;
    await bounded(run(async ({ canUseTool }) => { answerPromise = canUseTool('Read', {}, opts('abandoned')); }), 'iterator exits');
    assert.equal((await bounded(answerPromise, 'pending settled')).behavior, 'deny');
    await wait(log => log.some(m => m.type === 'permission_closed'), 'turn ended closes');
    assert.equal(messages.find(m => m.type === 'permission_closed').reason, 'turn_ended'); assert.equal(timers.size, 0);
  });
  await test('持久允许认服务端工具名，安全标记不被 remembered allow 绕过', async ({ run, wait, messages, response }) => {
    let answers = [];
    const ended = run(async ({ canUseTool }) => {
      answers.push(await canUseTool('Read', {}, opts('remember')));
      answers.push(await canUseTool('Read', {}, opts('forced', null, { defaultToNo: true, suppressAlwaysAllowRule: true, matchedAskRule: { source: 'user', toolName: 'Read' } })));
      answers.push(await canUseTool('Write', {}, opts('not-remembered')));
    });
    await wait(log => log.some(m => m.toolUseID === 'tool-remember'), 'remember');
    response(messages.find(m => m.toolUseID === 'tool-remember'), { granted: true, persistent: true, toolName: 'Write' });
    await wait(log => log.some(m => m.type === 'permission_request' && m.toolUseID === 'tool-forced'), 'forced');
    const forced = messages.find(m => m.type === 'permission_request' && m.toolUseID === 'tool-forced');
    assert.equal(forced.defaultToNo, true); assert.equal(forced.suppressAlwaysAllowRule, true);
    response(forced, { granted: true, persistent: true, toolName: 'Write' });
    await wait(log => log.some(m => m.type === 'permission_request' && m.toolUseID === 'tool-not-remembered'), 'not remembered');
    response(messages.find(m => m.type === 'permission_request' && m.toolUseID === 'tool-not-remembered'), { granted: false });
    await bounded(ended, 'decisions'); assert.deepEqual(answers.map(a => a.behavior), ['allow', 'allow', 'deny']);
  });
  await test('旧客户端无 requestId 的迟到批准不能命中新请求', async ({ run, wait, messages, send, response, barrier }) => {
    const firstSignal = new AbortController(); let secondSettled = false;
    const ended = run(async ({ canUseTool }) => {
      await canUseTool('Read', {}, opts('legacy-old', firstSignal.signal, { toolUseID: 'reused' }));
      await canUseTool('Read', {}, opts('legacy-new', null, { toolUseID: 'reused' })); secondSettled = true;
    });
    await wait(log => log.some(m => m.type === 'permission_request' && m.requestId === 'request-legacy-old'), 'old');
    firstSignal.abort();
    await wait(log => log.some(m => m.type === 'permission_request' && m.requestId === 'request-legacy-new'), 'new');
    send({ type: 'permission_response', toolUseID: 'reused', granted: true }); await barrier();
    assert.equal(secondSettled, false);
    response(messages.find(m => m.type === 'permission_request' && m.requestId === 'request-legacy-new'), { granted: false });
    await bounded(ended, 'modern answer');
  });
  await test('旧 resume 历史迟到不能清除新会话权限，切换未完时不启动新查询', async ({ run, wait, messages, send, response, barrier }) => {
    const oldHistory = deferred(), entered = deferred();
    defineHistory('slow-A', () => { entered.resolve(); return oldHistory.promise; });
    try {
      send({ type: 'resume_session', sessionId: 'slow-A', directory: 'D:/synthetic-A' }); await bounded(entered.promise, 'history begins');
      let ranDuringSwitch = false;
      defineScenario('during-switch', { steps: [{ run: async () => { ranDuringSwitch = true; } }] });
      send({ type: 'user_input', content: 'during-switch', clientId: 'switch-race' }); await barrier();
      assert.equal(ranDuringSwitch, false); assert.ok(messages.some(m => m.status === 'busy' && m.clientId === 'switch-race'));
      send({ type: 'resume_session', sessionId: 'fast-B', directory: 'D:/synthetic-B' });
      await wait(log => log.some(m => m.status === 'ready' && m.sessionId === 'fast-B'), 'B ready');
      const ended = run(async ({ canUseTool }) => { await canUseTool('Read', {}, opts('B-live')); });
      await wait(log => log.some(m => m.type === 'permission_request' && m.requestId === 'request-B-live'), 'B permission');
      const at = messages.length; oldHistory.resolve([]); await barrier();
      assert.equal(messages.slice(at).some(m => m.type === 'history' || m.status === 'ready'), false);
      response(messages.find(m => m.type === 'permission_request' && m.requestId === 'request-B-live'), { granted: false });
      await bounded(ended, 'B answer');
    } finally { oldHistory.resolve([]); }
  });
  await test('旧会话历史在新权限出现后返回，不再发 history/ready', async ({ run, wait, messages, send, response, barrier }) => {
    const history = deferred(), entered = deferred();
    defineHistory('late-only-A', () => { entered.resolve(); return history.promise; });
    try {
      send({ type: 'resume_session', sessionId: 'late-only-A', directory: 'D:/synthetic-A' }); await bounded(entered.promise, 'A waits');
      send({ type: 'resume_session', sessionId: 'ready-B', directory: 'D:/synthetic-B' });
      await wait(log => log.some(m => m.status === 'ready' && m.sessionId === 'ready-B'), 'B ready');
      const ended = run(async ({ canUseTool }) => { await canUseTool('Read', {}, opts('late-history-B')); });
      await wait(log => log.some(m => m.type === 'permission_request'), 'B card');
      const at = messages.length; history.resolve([]); await barrier();
      assert.equal(messages.slice(at).some(m => m.type === 'history' || m.status === 'ready'), false);
      response(messages.find(m => m.type === 'permission_request'), { granted: false }); await bounded(ended, 'answer');
    } finally { history.resolve([]); }
  });
  for (const boundary of ['stop']) await test('等待上一轮 result 收尾的输入失效：' + boundary, async ({ run, wait, messages, send, barrier }) => {
    const closing = deferred(), entered = deferred();
    try {
      const oldEnded = run(async () => { entered.resolve(); await closing.promise; }, [], [{ message: { type: 'result', subtype: 'success', result: 'synthetic' } }]);
      await bounded(entered.promise, 'old closing'); await wait(log => log.some(m => m.status === 'done'), 'old result');
      let launched = false;
      defineScenario('pending-input-' + boundary, { steps: [{ run: async () => { launched = true; } }] });
      send({ type: 'user_input', content: 'pending-input-' + boundary, queueIfBusy: false }); await barrier();
      send({ type: 'interrupt' }); await barrier();
      closing.resolve(); await bounded(oldEnded, 'old exited'); await barrier();
      assert.equal(launched, false); assert.equal(messages.some(m => m.type === 'user_echo' && m.content === 'pending-input-' + boundary), false);
    } finally { closing.resolve(); }
  });
  await test('替换旧查询的等待间隙点停止，不再启动新查询', async ({ run, wait, messages, send, barrier }) => {
    const oldEnded = run(async ({ canUseTool }) => { await canUseTool('Read', {}, opts('old-before-replace')); });
    await wait(log => log.some(m => m.type === 'permission_request'), 'old active');
    let launched = false;
    defineScenario('must-not-launch', { steps: [{ run: async () => { launched = true; } }] });
    send({ type: 'user_input', content: 'must-not-launch', queueIfBusy: false });
    send({ type: 'interrupt' });
    await wait(log => log.some(m => m.status === 'idle'), 'replacement cancelled idle');
    await bounded(oldEnded, 'old ends'); await barrier();
    assert.equal(launched, false); assert.equal(messages.some(m => m.type === 'user_echo' && m.content === 'must-not-launch'), false);
  });
  await test('无展示回执的超时明确 shown=false，日志不含输入', async ({ run, wait, messages }) => {
    const ended = run(async ({ canUseTool }) => { await canUseTool('Read', { secret: 'PRIVATE_SYNTHETIC_INPUT' }, opts('unseen')); });
    await wait(log => log.some(m => m.type === 'permission_request'), 'unseen request'); fire([...timers][0]);
    await bounded(ended, 'unseen timeout'); await wait(log => log.some(m => m.type === 'permission_timeout'), 'unseen timeout frame');
    assert.equal(messages.find(m => m.type === 'permission_timeout').shown, false);
    assert.ok(traces.length > 0); assert.doesNotMatch(JSON.stringify(traces), /PRIVATE_SYNTHETIC_INPUT|synthetic-permission-only/);
  });
  await test('「允许所有」宿主侧自动放行普通请求：无卡片、无计时器', async ({ run, messages, send, barrier }) => {
    let answers;
    send({ type: 'permission_mode_set', mode: 'bypassPermissions' }); await barrier();
    const at = messages.length, traceAt = traces.length;
    const ended = run(async ({ canUseTool }) => {
      answers = await Promise.all([
        canUseTool('Read', { file_path: 'D:/synthetic-bypass.txt' }, opts('bp-read')),
        canUseTool('Write', { file_path: 'D:/synthetic-bypass-out.txt', content: 'PRIVATE_SYNTHETIC_INPUT' }, opts('bp-write')),
      ]);
    });
    await bounded(ended, 'bypass auto-allow');
    assert.deepEqual(answers, [{ behavior: 'allow' }, { behavior: 'allow' }]);
    assert.equal(messages.slice(at).some(m => /^(permission|question)_(request|closed|timeout)$/.test(m.type)), false);
    assert.equal(timers.size, 0);
    assert.ok(traces.slice(traceAt).length > 0);
    assert.equal(traces.slice(traceAt).some(t => t.phase !== 'auto_allowed'), false);
  });
  await test('「允许所有」不吞问答：仍弹卡并按 10 分钟窗口作答', async ({ run, wait, messages, response, send, barrier }) => {
    let answer;
    send({ type: 'permission_mode_set', mode: 'bypassPermissions' }); await barrier();
    const ended = run(async ({ canUseTool }) => { answer = await canUseTool('AskUserQuestion', { questions }, opts('bp-question')); });
    await wait(log => log.some(m => m.type === 'question_request' && m.requestId === 'request-bp-question'), 'question card');
    assert.equal(messages.some(m => m.type === 'permission_request'), false);
    assert.deepEqual([...timers].map(t => t.ms), [600000]);
    response(messages.find(m => m.type === 'question_request'), { answers: { '合成问题？': '甲' } });
    await wait(log => log.some(m => m.type === 'question_closed' && m.requestId === 'request-bp-question'), 'question closed');
    await bounded(ended, 'question answered');
    assert.equal(answer.behavior, 'allow');
    assert.deepEqual(answer.updatedInput, { questions, answers: { '合成问题？': '甲' } });
    assert.equal(timers.size, 0);
  });
  await test('「允许所有」不越过要求人工交互与 ask 规则强制的卡', async ({ run, wait, messages, response, send, barrier }) => {
    let answers;
    send({ type: 'permission_mode_set', mode: 'bypassPermissions' }); await barrier();
    const ended = run(async ({ canUseTool }) => {
      answers = await Promise.all([
        canUseTool('Bash', { command: 'synthetic-requires-interaction' }, opts('bp-forced', null, { requiresUserInteraction: true })),
        canUseTool('Bash', { command: 'synthetic-ask-rule' }, opts('bp-rule', null, { matchedAskRule: { source: 'userSettings', toolName: 'Bash' } })),
      ]);
    });
    await wait(log => log.filter(m => m.type === 'permission_request').length === 2, 'two human cards');
    const forced = messages.find(m => m.type === 'permission_request' && m.requestId === 'request-bp-forced');
    const rule = messages.find(m => m.type === 'permission_request' && m.requestId === 'request-bp-rule');
    assert.ok(forced && rule);
    response(forced, { granted: true });
    await wait(log => log.some(m => m.type === 'permission_closed' && m.requestId === 'request-bp-forced'), 'first decided');
    response(rule, { granted: false });
    await wait(log => log.some(m => m.type === 'permission_closed' && m.requestId === 'request-bp-rule'), 'second decided');
    await bounded(ended, 'human decisions');
    assert.deepEqual(answers.map(a => a.behavior), ['allow', 'deny']);
    assert.equal(timers.size, 0);
  });
  await test('切回默认模式恢复弹卡与 5 分钟计时', async ({ run, wait, messages, response, send, barrier }) => {
    let answer;
    send({ type: 'permission_mode_set', mode: 'bypassPermissions' }); await barrier();
    send({ type: 'permission_mode_set', mode: 'default' }); await barrier();
    const ended = run(async ({ canUseTool }) => { answer = await canUseTool('Read', {}, opts('back-default')); });
    await wait(log => log.some(m => m.type === 'permission_request' && m.requestId === 'request-back-default'), 'card returns');
    assert.deepEqual([...timers].map(t => t.ms), [300000]);
    response(messages.find(m => m.type === 'permission_request' && m.requestId === 'request-back-default'), { granted: true });
    await wait(log => log.some(m => m.type === 'permission_closed' && m.requestId === 'request-back-default'), 'closed');
    await bounded(ended, 'answered');
    assert.equal(answer.behavior, 'allow');
    assert.equal(timers.size, 0);
  });
} finally {
  nativeClear(watchdog);
  for (const socket of wss.clients) socket.terminate(); await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve));
  globalThis.setTimeout = nativeSet; globalThis.clearTimeout = nativeClear; console.info = nativeInfo;
  const output = process.env.PERMISSION_AUDIT_DIR || 'D:/tmp/ccgadesktop-ui-audit-20261003/evidence/permission-after'; await mkdir(output, { recursive: true });
  const report = { kind: 'real-ws-pure-memory-sdk-permission-lifecycle', generatedAt: new Date().toISOString(), passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, results };
  await writeFile(output + '/permission-flow.json', JSON.stringify(report, null, 2));
  console.log(`${report.passed} passed, ${report.failed} failed`); process.exitCode = report.failed ? 1 : 0;
}
