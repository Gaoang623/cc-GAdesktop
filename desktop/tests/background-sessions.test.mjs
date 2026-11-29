// 会话后台运行：真 ws-handler + 真 WebSocket + 纯内存 SDK 替身（不调用模型、不读用户配置）。
// 用法：CCGADESKTOP_SERVER=D:/ccgadesktop/server-wt node tests/background-sessions.test.mjs
import assert from 'node:assert/strict';
import { register, createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { defineScenario, defineHistory, streamedInputs } from './fixtures/fake-claude-service.mjs';
register('./fixtures/fake-loader.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');
const FORK = process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server';
const { handleConnection, subscribeToolEvents } = await import(`file:///${FORK}/server/ws-handler.js`);

// 只接管 5/10 分钟的权限定时器，用来断言“后台不计时”。
const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout;
const promptTimers = new Set();
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 300000 && ms !== 600000) return nativeSet(fn, ms, ...args);
  const t = { ms, fn: () => fn(...args) }; promptTimers.add(t); return t;
};
globalThis.clearTimeout = t => { if (t?.fn) promptTimers.delete(t); else nativeClear(t); };

const server = createServer((_q, r) => r.writeHead(404).end());
const wss = new WebSocketServer({ server }); wss.on('connection', handleConnection);
const toolEvents = [];
subscribeToolEvents((ev, kind) => { toolEvents.push({ ...ev, __kind: kind || 'tool' }); });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const results = [];
const watchdog = nativeSet(() => { console.error('测试超过 60 秒'); process.exit(1); }, 60000);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const sleep = ms => new Promise(r => nativeSet(r, ms));
let seq = 0;

async function client() {
  const log = [], waiters = new Set();
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  ws.on('message', raw => { log.push(JSON.parse(raw)); for (const c of [...waiters]) c(); });
  await once(ws, 'open');
  const send = d => ws.send(JSON.stringify(d));
  const wait = (pred, label, ms = 6000) => {
    if (pred(log)) return Promise.resolve();
    return new Promise((res, rej) => {
      const t = nativeSet(() => { waiters.delete(c); rej(new Error('timeout: ' + label)); }, ms);
      const c = () => { if (pred(log)) { nativeClear(t); waiters.delete(c); res(); } };
      waiters.add(c);
    });
  };
  const barrier = async () => { const n = log.filter(m => m.type === 'session_list').length; send({ type: 'get_sessions' }); await wait(l => l.filter(m => m.type === 'session_list').length > n, 'barrier'); };
  const viewOf = () => [...log].reverse().find(m => m.type === 'run_view')?.runId;
  const create = async dir => { const n = log.filter(m => m.status === 'ready').length; send({ type: 'create_session', directory: dir }); await wait(l => l.filter(m => m.status === 'ready').length > n, 'ready'); return viewOf(); };
  const resume = async (id, dir = 'D:/tmp/bg') => { const n = log.filter(m => m.status === 'ready').length; send({ type: 'resume_session', sessionId: id, directory: dir }); await wait(l => l.filter(m => m.status === 'ready').length > n, 'ready ' + id); return viewOf(); };
  return { ws, log, send, wait, barrier, viewOf, create, resume };
}
async function test(name, fn) {
  const c = await client();
  try { await fn(c); results.push(name); console.log('PASS ' + name); }
  finally { try { c.ws.close(); } catch {} await sleep(30); }
}
const m = message => ({ message });
const init = (sid, cwd = 'D:/tmp/bg') => m({ type: 'system', subtype: 'init', session_id: sid, cwd, model: 'fake', skills: [], slash_commands: [] });
const asst = (uuid, text, sid) => m({ type: 'assistant', uuid, session_id: sid, message: { content: [{ type: 'text', text }] } });
const res = (extra = {}) => m({ type: 'result', subtype: 'success', result: 'ok', uuid: 'r' + ++seq, is_error: false, ...extra });
const idle = (log, runId) => log.some(x => x.type === 'session_activity' && x.runId === runId && x.activity === 'idle');

/** 一个会停在闸门处的任务：返回 prompt、闸门，以及被 abort 的观察。 */
function gated(sid, { after = [], cwd } = {}) {
  const prompt = 'gated-' + sid + '-' + ++seq, gate = deferred(), entered = deferred(); let controller = null;
  defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init(sid, cwd), asst('a1-' + sid, 'first ' + sid, sid),
    { run: async ({ abortController }) => { controller = abortController; entered.resolve(); await gate.promise; } },
    asst('a2-' + sid, 'second ' + sid, sid), ...after, res()] });
  return { prompt, gate, entered, aborted: () => !!controller?.signal.aborted };
}

try {
  await test('切到 B 后 A 未被打断并跑完', async c => {
    const A = gated('A1'); const a = await c.create('D:/tmp/bg');
    defineHistory('B1', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    const b = await c.resume('B1');
    assert.notEqual(b, a); assert.equal(A.aborted(), false);
    A.gate.resolve();
    await c.wait(l => idle(l, a), 'A idle');
    assert.equal(A.aborted(), false);
  });
  await test('新建会话不打断 A', async c => {
    const A = gated('A2'); const a = await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    const b = await c.create('D:/tmp/bg2');
    assert.notEqual(b, a); assert.equal(A.aborted(), false);
    await c.wait(l => l.some(x => x.type === 'run_resumed' && x.runId === b && x.running === false), '新会话结束恢复状态');
    A.gate.resolve(); await c.wait(l => idle(l, a), 'A idle');
  });
  await test('A 的消息不进入 B 的视图', async c => {
    const A = gated('A3'); const a = await c.create('D:/tmp/bg');
    defineHistory('B3', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('B3'); const at = c.log.length;
    A.gate.resolve(); await c.wait(l => idle(l, a), 'A idle'); await sleep(20);
    const after = c.log.slice(at);
    assert.equal(after.some(x => x.runId === a && x.type !== 'session_activity'), false);
    assert.equal(after.some(x => x.type === 'assistant' || x.type === 'result'), false);
    assert.equal(after.some(x => x.type === 'status' && x.status === 'idle'), false);
  });
  await test('切回 A 内容完整、不重复，并继续实时更新', async c => {
    const A = gated('A4'); const a = await c.create('D:/tmp/bg');
    defineHistory('A4', async () => [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: '旧提示' } },
      { type: 'assistant', uuid: 'a0', message: { content: [{ type: 'text', text: '旧回答' }] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: A.prompt } },
      { type: 'assistant', uuid: 'a1-A4', message: { content: [{ type: 'text', text: 'first A4' }] } },
    ]);
    defineHistory('B4', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('B4'); const at = c.log.length;
    const back = await c.resume('A4'); assert.equal(back, a);
    await c.wait(l => l.slice(at).some(x => x.type === 'assistant' && x.uuid === 'a1-A4'), 'replay');
    const after = c.log.slice(at).filter(x => x.type !== 'session_activity' && x.type !== 'mcp_list' && x.type !== 'models_list');
    const order = after.map(x => x.type === 'status' ? x.status : x.type);
    assert.ok(order.indexOf('run_view') < order.indexOf('history'));
    assert.ok(order.indexOf('history') < order.indexOf('ready'));
    assert.ok(order.indexOf('ready') < order.indexOf('run_resumed'));
    assert.ok(order.indexOf('run_resumed') < order.indexOf('assistant'));
    const hist = after.find(x => x.type === 'history');
    assert.deepEqual(hist.messages.map(x => x.uuid), ['u0', 'a0']);
    assert.equal(after.find(x => x.type === 'run_resumed').running, true);
    assert.equal(after.filter(x => x.type === 'user_echo' && x.content === A.prompt).length, 1);
    A.gate.resolve();
    await c.wait(l => l.slice(at).some(x => x.type === 'assistant' && x.uuid === 'a2-A4'), 'live');
    await c.wait(l => l.slice(at).some(x => x.type === 'status' && x.status === 'idle'), 'idle');
    assert.equal(c.log.slice(at).filter(x => x.type === 'assistant' && x.uuid === 'a1-A4').length, 1);
  });
  await test('相同提示词只截掉最后一条', async c => {
    const A = gated('A5'); await c.create('D:/tmp/bg');
    defineHistory('A5', async () => [
      { type: 'user', uuid: 's1', message: { role: 'user', content: A.prompt } },
      { type: 'assistant', uuid: 's2', message: { content: 'x' } },
      { type: 'user', uuid: 's3', message: { role: 'user', content: A.prompt } },
    ]);
    defineHistory('B5', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('B5'); const at = c.log.length; await c.resume('A5');
    const hist = c.log.slice(at).find(x => x.type === 'history');
    assert.deepEqual(hist.messages.map(x => x.uuid), ['s1', 's2']);
    A.gate.resolve(); await c.wait(l => l.slice(at).some(x => x.status === 'idle'), 'idle');
  });
  await test('在 B 上中断不影响 A', async c => {
    const A = gated('A6'), B = gated('B6'); const a = await c.create('D:/tmp/bg');
    defineHistory('B6', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    const b = await c.resume('B6');
    c.send({ type: 'user_input', content: B.prompt, clientId: 2 }); await B.entered.promise;
    c.send({ type: 'interrupt' });
    await c.wait(l => l.some(x => x.runId === b && x.status === 'interrupting'), 'interrupting');
    await sleep(30);
    assert.equal(B.aborted(), true); assert.equal(A.aborted(), false);
    B.gate.resolve(); A.gate.resolve(); await c.wait(l => idle(l, a), 'A idle');
  });
  await test('新会话拿到 ID 前切走，ID 归属正确且不改变当前视图', async c => {
    const start = deferred(), prompt = 'late-init-' + ++seq;
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [{ run: async () => { await start.promise; } }, init('late-id'), res()] });
    const a = await c.create('D:/tmp/bg');
    defineHistory('B7', async () => []);
    c.send({ type: 'user_input', content: prompt, clientId: 1 }); await sleep(30);
    const b = await c.resume('B7'); const at = c.log.length;
    start.resolve();
    await c.wait(l => l.some(x => x.type === 'session_activity' && x.runId === a && x.sessionId === 'late-id'), 'A id');
    await c.wait(l => idle(l, a), 'A idle');
    assert.equal(c.log.slice(at).some(x => x.type === 'session_info'), false);
    assert.equal(c.viewOf(), b);
    const back = await c.resume('late-id'); assert.equal(back, a);
  });
  await test('A→B→C 连点，B 的迟到历史不发送', async c => {
    await c.create('D:/tmp/bg');
    const slow = deferred(), entered = deferred();
    defineHistory('B8', () => { entered.resolve(); return slow.promise; });
    defineHistory('C8', async () => []);
    c.send({ type: 'resume_session', sessionId: 'B8', directory: 'D:/tmp/bg' }); await entered.promise;
    await c.resume('C8'); const at = c.log.length;
    slow.resolve([{ type: 'user', uuid: 'stale', message: { content: 'stale' } }]); await sleep(20); await c.barrier();
    assert.equal(c.log.slice(at).some(x => x.type === 'history' || x.status === 'ready'), false);
  });
  await test('切回瞬间任务结束：不缺最后的回复', async c => {
    const A = gated('A9'); await c.create('D:/tmp/bg');
    const first = deferred(), entered = deferred(); let calls = 0;
    defineHistory('B9', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('B9');
    defineHistory('A9', () => { calls++; if (calls === 1) { entered.resolve(); return first.promise; }
      return Promise.resolve([{ type: 'user', uuid: 'p', message: { content: A.prompt } }, { type: 'assistant', uuid: 'a2-A9', message: { content: 'final' } }]); });
    const at = c.log.length;
    c.send({ type: 'resume_session', sessionId: 'A9', directory: 'D:/tmp/bg' }); await entered.promise;
    A.gate.resolve(); await sleep(450);
    first.resolve([{ type: 'user', uuid: 'p', message: { content: A.prompt } }]);
    await c.wait(l => l.slice(at).some(x => x.type === 'history'), 'history');
    await c.wait(l => l.slice(at).some(x => x.type === 'run_resumed'), 'resumed');
    const hist = c.log.slice(at).find(x => x.type === 'history');
    assert.ok(hist.messages.some(x => x.uuid === 'a2-A9'), '历史要重读到最终回复');
    assert.equal(c.log.slice(at).find(x => x.type === 'run_resumed').running, false);
    assert.equal(calls, 2);
  });
  await test('后台任务出错，切回时看到错误', async c => {
    const prompt = 'bg-error-' + ++seq, gate = deferred(), entered = deferred();
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init('A10'), { run: async () => { entered.resolve(); await gate.promise; } }, { error: 'BG_BOOM' }] });
    const a = await c.create('D:/tmp/bg');
    defineHistory('B10', async () => []); defineHistory('A10', async () => []);
    c.send({ type: 'user_input', content: prompt, clientId: 1 }); await entered.promise;
    await c.resume('B10'); const at = c.log.length;
    gate.resolve();
    await c.wait(l => l.slice(at).some(x => x.type === 'session_activity' && x.runId === a && x.activity === 'error'), 'error activity');
    await c.wait(l => idle(l, a), 'idle');
    assert.equal(c.log.slice(at).some(x => x.type === 'error'), false);
    const at2 = c.log.length; await c.resume('A10');
    await c.wait(l => l.slice(at2).some(x => x.type === 'error' && x.message === 'BG_BOOM'), 'error replay');
  });
  await test('关闭连接时停止全部任务', async c => {
    const A = gated('A11'), B = gated('B11'); await c.create('D:/tmp/bg');
    defineHistory('B11', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('B11');
    c.send({ type: 'user_input', content: B.prompt, clientId: 2 }); await B.entered.promise;
    const closed = once(c.ws, 'close'); c.ws.close(); await closed; await sleep(50);
    assert.equal(A.aborted(), true); assert.equal(B.aborted(), true);
    A.gate.resolve(); B.gate.resolve();
  });
  await test('超长任务压缩缓存后，已完成的回复仍在', async c => {
    const big = 'x'.repeat(1024 * 1024), prompt = 'big-' + ++seq, gate = deferred(), entered = deferred();
    const deltas = Array.from({ length: 10 }, (_, i) => m({ type: 'stream_event', uuid: 'd' + i, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: big } } }));
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init('A12'), ...deltas, asst('done-1', '完成的回复', 'A12'),
      { run: async () => { entered.resolve(); await gate.promise; } }, res()] });
    await c.create('D:/tmp/bg');
    defineHistory('A12', async () => []); defineHistory('B12', async () => []);
    c.send({ type: 'user_input', content: prompt, clientId: 1 }); await entered.promise;
    await c.resume('B12'); const at = c.log.length; await c.resume('A12');
    await c.wait(l => l.slice(at).some(x => x.type === 'assistant' && x.uuid === 'done-1'), 'kept');
    assert.equal(c.log.slice(at).some(x => x.type === 'stream_event' && x.uuid === 'd0'), false);
    gate.resolve(); await c.wait(l => l.slice(at).some(x => x.status === 'idle'), 'idle');
  });
  const opts = (id, signal) => ({ toolUseID: 'tool-' + id, requestId: 'req-' + id, signal, title: '读文件' });
  const asking = (sid, id) => {
    const prompt = 'ask-' + sid + '-' + ++seq, gate = deferred(), entered = deferred(); let answer = null;
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init(sid),
      { run: async ({ canUseTool, abortController }) => { entered.resolve(); await gate.promise; answer = await canUseTool('Read', {}, opts(id, abortController.signal)); } },
      asst('after-' + sid, 'after', sid), res()] });
    return { prompt, gate, entered, answer: () => answer };
  };
  await test('后台权限不出卡、不计时，状态为等待批准；切回后可批准', async c => {
    const A = asking('P1', 'p1'); const a = await c.create('D:/tmp/bg');
    defineHistory('Q1', async () => []); defineHistory('P1', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('Q1'); const at = c.log.length;
    A.gate.resolve();
    await c.wait(l => l.slice(at).some(x => x.type === 'session_activity' && x.runId === a && x.activity === 'waiting'), 'waiting');
    assert.equal(c.log.slice(at).some(x => x.type === 'permission_request'), false);
    assert.equal(promptTimers.size, 0, '用户不在时不计时');
    const at2 = c.log.length; await c.resume('P1');
    await c.wait(l => l.slice(at2).some(x => x.type === 'permission_request' && x.requestId === 'req-p1'), 'card');
    assert.equal(promptTimers.size, 1, '切回后开始计时');
    c.send({ type: 'permission_response', requestId: 'req-p1', toolUseID: 'tool-p1', granted: true, runId: a });
    await c.wait(l => l.slice(at2).some(x => x.type === 'assistant' && x.uuid === 'after-P1'), 'continued');
    assert.equal(A.answer().behavior, 'allow');
    await c.wait(l => idle(l.slice(at2), a), 'idle');
    assert.equal(promptTimers.size, 0);
  });
  await test('切走时已显示的卡暂停计时，切回给完整窗口', async c => {
    const A = asking('P2', 'p2'); const a = await c.create('D:/tmp/bg');
    defineHistory('Q2', async () => []); defineHistory('P2', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise; A.gate.resolve();
    await c.wait(l => l.some(x => x.type === 'permission_request'), 'card');
    const first = [...promptTimers][0]; assert.ok(first);
    await c.resume('Q2');
    assert.equal(promptTimers.size, 0, '切走时清掉定时器');
    assert.equal(A.answer(), null, '卡片没有被取消');
    const at = c.log.length; await c.resume('P2');
    await c.wait(l => l.slice(at).some(x => x.type === 'permission_request'), 'card again');
    assert.equal(promptTimers.size, 1); assert.notEqual([...promptTimers][0], first);
    c.send({ type: 'permission_response', requestId: 'req-p2', toolUseID: 'tool-p2', granted: false, runId: a });
    await c.wait(l => idle(l.slice(at), a), 'idle');
  });
  await test('第 4 个任务被退回并提示，有空位后重试成功', async c => {
    const gs = [gated('L1'), gated('L2'), gated('L3')]; await c.create('D:/tmp/bg');
    for (let i = 0; i < 3; i++) {
      if (i) { defineHistory('L' + (i + 1), async () => []); await c.resume('L' + (i + 1)); }
      c.send({ type: 'user_input', content: gs[i].prompt, clientId: 'l' + i }); await gs[i].entered.promise;
    }
    defineHistory('L4', async () => []); await c.resume('L4');
    const quick = 'limit-quick-' + ++seq; let ran = false;
    defineScenario(quick, { steps: [init('L4'), { run: async () => { ran = true; } }, res()] });
    const at = c.log.length;
    c.send({ type: 'user_input', content: quick, clientId: 'l4' });
    await c.wait(l => l.slice(at).some(x => x.status === 'busy' && x.clientId === 'l4'), 'busy');
    await c.wait(l => l.slice(at).some(x => x.type === 'run_limit' && x.limit === 3), 'limit');
    assert.equal(ran, false);
    gs[0].gate.resolve();
    await c.wait(l => l.slice(at).filter(x => x.type === 'session_activity' && x.activity === 'idle').length >= 1, 'a slot');
    c.send({ type: 'user_input', content: quick, clientId: 'l4' });
    await c.wait(() => ran, 'retry ran');
    gs[1].gate.resolve(); gs[2].gate.resolve();
  });
  await test('等待收尾的输入在切走后仍然属于 A', async c => {
    const closing = deferred(), entered = deferred(), first = 'closing-' + ++seq, second = 'pending-' + ++seq; let ran = false;
    defineScenario(first, { allowBufferedAfterAbort: true, steps: [init('R1'), res(), { run: async () => { entered.resolve(); await closing.promise; } }] });
    defineScenario(second, { steps: [init('R1'), { run: async () => { ran = true; } }, res()] });
    await c.create('D:/tmp/bg'); defineHistory('S1', async () => []);
    c.send({ type: 'user_input', content: first, clientId: 1 }); await entered.promise;
    c.send({ type: 'user_input', content: second, clientId: 2, queueIfBusy: false }); await c.barrier();
    await c.resume('S1'); const at = c.log.length;
    closing.resolve();
    await c.wait(() => ran, 'A 的第二条运行');
    assert.equal(c.log.slice(at).some(x => x.type === 'user_echo'), false);
  });
  await test('删除后台运行中的会话：先停止，当前视图不变', async c => {
    const A = gated('D1'); const a = await c.create('D:/tmp/bg');
    defineHistory('E1', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    const b = await c.resume('E1');
    c.send({ type: 'delete_session', sessionId: 'D1', directory: 'D:/tmp/bg' });
    await c.wait(l => l.some(x => x.type === 'session_deleted' && x.sessionId === 'D1'), 'deleted');
    assert.equal(A.aborted(), true); assert.equal(c.viewOf(), b); assert.notEqual(a, b);
    A.gate.resolve();
  });
  await test('删除目录只停该目录的任务', async c => {
    const A = gated('D2', { cwd: 'D:/tmp/del' }), B = gated('E2', { cwd: 'D:/tmp/keep' }); await c.create('D:/tmp/del');
    defineHistory('E2', async () => []);
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    await c.resume('E2', 'D:/tmp/keep');
    c.send({ type: 'user_input', content: B.prompt, clientId: 2 }); await B.entered.promise;
    c.send({ type: 'delete_sessions_in_dir', directory: 'D:/tmp/del' });
    await c.wait(l => l.some(x => x.type === 'sessions_deleted_in_dir'), 'deleted');
    assert.equal(A.aborted(), true); assert.equal(B.aborted(), false);
    A.gate.resolve(); B.gate.resolve();
  });
  await test('工具事件和轮次事件带会话 ID 和会话名', async c => {
    const prompt = 'tagged-' + ++seq;
    defineScenario(prompt, { steps: [init('T1'), m({ type: 'assistant', uuid: 'tt', message: { content: [{ type: 'tool_use', id: 'tool-tagged', name: 'Read', input: { file_path: 'x' } }] } }), res()] });
    await c.create('D:/tmp/bg'); toolEvents.length = 0;
    c.send({ type: 'user_input', content: prompt, clientId: 1, title: '我的会话' });
    await c.wait(l => l.some(x => x.status === 'idle'), 'idle');
    const tool = toolEvents.find(e => e.id === 'tool-tagged'); assert.ok(tool);
    assert.equal(tool.sessionId, 'T1'); assert.equal(tool.sessionTitle, '我的会话');
    const done = toolEvents.find(e => e.__kind === 'turn' && e.kind === 'done');
    assert.equal(done.sessionTitle, '我的会话');
  });
  await test('带过期 runId 的消息不落到当前会话', async c => {
    const prompt = 'stale-run-' + ++seq; let ran = false;
    defineScenario(prompt, { steps: [init('V1'), { run: async () => { ran = true; } }, res()] });
    await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: prompt, clientId: 1, runId: 'run-does-not-exist' });
    await c.barrier(); await sleep(50);
    assert.equal(ran, false, '不能发到当前视图');
    assert.equal(c.log.some(x => x.type === 'user_echo'), false);
  });
  await test('运行中插话：交给 streamInput，优先级 next，不打断任务', async c => {
    const A = gated('ST1'); const a = await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    streamedInputs.length = 0;
    c.send({ type: 'user_steer', content: '顺便改注释', clientId: 'st-1' });
    await c.wait(l => l.some(x => x.type === 'steer_echo' && x.clientId === 'st-1' && x.content === '顺便改注释' && x.runId === a), 'echo');
    await c.wait(() => streamedInputs.length === 1, 'streamInput');
    const m = streamedInputs[0].message;
    assert.equal(m.type, 'user'); assert.equal(m.priority, 'next'); assert.equal(m.parent_tool_use_id, null);
    assert.equal(m.message.role, 'user'); assert.equal(m.message.content, '顺便改注释');
    assert.equal(A.aborted(), false);
    A.gate.resolve(); await c.wait(l => idle(l, a), 'idle');
  });
  await test('插话带图片时用图文内容', async c => {
    const A = gated('ST2'); await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    streamedInputs.length = 0;
    c.send({ type: 'user_steer', content: '看这张', images: [{ media_type: 'image/png', data: 'AAAA' }], clientId: 'st-2' });
    await c.wait(() => streamedInputs.length === 1, 'streamInput');
    const content = streamedInputs[0].message.message.content;
    assert.equal(content[0].type, 'image'); assert.equal(content[0].source.data, 'AAAA');
    assert.deepEqual(content.at(-1), { type: 'text', text: '看这张' });
    A.gate.resolve();
  });
  await test('没有运行中的任务：插话被退回，不调用 streamInput', async c => {
    await c.create('D:/tmp/bg'); streamedInputs.length = 0;
    c.send({ type: 'user_steer', content: '空闲时', clientId: 'st-3' });
    await c.wait(l => l.some(x => x.type === 'steer_rejected' && x.clientId === 'st-3'), 'rejected');
    assert.equal(streamedInputs.length, 0);
    assert.equal(c.log.some(x => x.type === 'steer_echo'), false);
  });
  await test('这一轮已出结果在收尾：插话被退回', async c => {
    const prompt = 'closing-steer-' + ++seq, closing = deferred(), entered = deferred();
    defineScenario(prompt, { allowBufferedAfterAbort: true, steps: [init('ST4'), res(), { run: async () => { entered.resolve(); await closing.promise; } }] });
    await c.create('D:/tmp/bg'); streamedInputs.length = 0;
    c.send({ type: 'user_input', content: prompt, clientId: 1 }); await entered.promise;
    c.send({ type: 'user_steer', content: '收尾时', clientId: 'st-4' });
    await c.wait(l => l.some(x => x.type === 'steer_rejected' && x.clientId === 'st-4'), 'rejected');
    assert.equal(streamedInputs.length, 0);
    closing.resolve();
  });
  await test('streamInput 失败：告诉前端没送到', async c => {
    const prompt = 'steer-fail-' + ++seq, gate = deferred(), entered = deferred();
    defineScenario(prompt, { allowBufferedAfterAbort: true, streamInputError: 'PIPE_CLOSED', steps: [init('ST5'), { run: async () => { entered.resolve(); await gate.promise; } }, res()] });
    await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: prompt, clientId: 1 }); await entered.promise;
    c.send({ type: 'user_steer', content: '会失败', clientId: 'st-5' });
    await c.wait(l => l.some(x => x.type === 'steer_failed' && x.clientId === 'st-5'), 'failed');
    gate.resolve();
  });
  await test('同一条插话重发只算一次', async c => {
    const A = gated('ST6'); await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    streamedInputs.length = 0;
    c.send({ type: 'user_steer', content: '一次', clientId: 'st-6' }); c.send({ type: 'user_steer', content: '一次', clientId: 'st-6' });
    await c.wait(() => streamedInputs.length >= 1, 'streamInput'); await sleep(50);
    assert.equal(streamedInputs.length, 1);
    A.gate.resolve();
  });
  await test('空的插话直接忽略', async c => {
    const A = gated('ST7'); await c.create('D:/tmp/bg');
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    streamedInputs.length = 0;
    c.send({ type: 'user_steer', content: '   ', clientId: 'st-7' }); await c.barrier();
    assert.equal(streamedInputs.length, 0);
    assert.equal(c.log.some(x => x.clientId === 'st-7'), false);
    A.gate.resolve();
  });
  await test('轮次事件标明是否在后台', async c => {
    const A = gated('T3'); await c.create('D:/tmp/bg');
    defineHistory('U3', async () => []);
    toolEvents.length = 0;
    c.send({ type: 'user_input', content: A.prompt, clientId: 1 }); await A.entered.promise;
    assert.equal(toolEvents.find(e => e.__kind === 'turn' && e.kind === 'start').background, false);
    await c.resume('U3');
    A.gate.resolve();
    await c.wait(() => toolEvents.some(e => e.__kind === 'turn' && e.kind === 'done'), 'done');
    assert.equal(toolEvents.find(e => e.__kind === 'turn' && e.kind === 'done').background, true);
  });
  await test('没有传标题时，用首条消息当会话名', async c => {
    const prompt = '帮我看一下这个仓库的构建为什么失败了-' + ++seq;
    defineScenario(prompt, { steps: [init('T2'), res()] });
    await c.create('D:/tmp/bg'); toolEvents.length = 0;
    c.send({ type: 'user_input', content: prompt, clientId: 1 });
    await c.wait(l => l.some(x => x.status === 'idle'), 'idle');
    const start = toolEvents.find(e => e.__kind === 'turn' && e.kind === 'start');
    assert.ok(start.sessionTitle.startsWith('帮我看一下'));
    assert.ok(start.sessionTitle.length <= 25);
  });
  console.log(`${results.length} passed, 0 failed`);
} catch (err) {
  console.error('FAIL', err); process.exitCode = 1;
} finally {
  nativeClear(watchdog);
  for (const c of wss.clients) c.terminate();
  wss.close(); server.close();
  nativeSet(() => process.exit(process.exitCode || 0), 50);
}
