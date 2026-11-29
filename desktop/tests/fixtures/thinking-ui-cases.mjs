// 合成协议测试；只操作隔离页面的 FakeSocket 和 DOM，不调用模型或生产测试 API。
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// 在加载 app.js 前注入。setTimeout / requestAnimationFrame 保持原生，避免连接和动画死锁。
// tick 大跨度只触发每个到期 interval 一次，模拟后台节流后恢复；计时必须取 performance.now。
export function installThinkingClock() {
  let now = 10000, nextId = 1000000000;
  const intervals = new Map();
  const scheduled = [];
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  window.setInterval = (callback, delay = 0, ...args) => {
    if (typeof callback !== 'function') throw new TypeError('测试 clock 只接受函数 interval');
    const id = nextId++, ms = Math.max(1, Number(delay) || 0);
    intervals.set(id, { callback, args, delay: ms, due: now + ms });
    scheduled.push({ id, delay: ms });
    return id;
  };
  window.clearInterval = id => intervals.delete(id);
  window.__thinkingClock = {
    advance(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('clock 必须单调向前');
      now += ms;
    },
    tick(ms = 1000) {
      this.advance(ms);
      for (const [id, timer] of [...intervals]) {
        if (!intervals.has(id) || timer.due > now) continue;
        timer.due = now + timer.delay;
        timer.callback(...timer.args);
      }
    },
    snapshot: () => ({ now, pending: intervals.size, intervals: [...intervals].map(([id, t]) => ({ id, delay: t.delay })), scheduled: [...scheduled] }),
  };
}

export async function runThinkingUiCases({ test, makePage, output }) {
  const evidence = [];
  let sequence = 0;
  const check = async (name, run, options = {}) => {
    const index = ++sequence;
    await test('思考计时：' + name, async () => {
      const page = await makePage({ fakeClock: true, ...options });
      page.setDefaultTimeout(4000);
      const emit = data => page.evaluate(data => window.__socket.emit(data), data);
      const stream = (event, extra = {}) => emit({ type: 'stream_event', event, ...extra });
      const advance = ms => page.evaluate(ms => window.__thinkingClock.advance(ms), ms);
      const tick = ms => page.evaluate(ms => window.__thinkingClock.tick(ms), ms);
      const flush = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const initialClock = await page.evaluate(() => window.__thinkingClock.snapshot());
      // 现有页面只有非计时 interval 属于基线；任何初始 1000ms interval 都必须被专项发现。
      const baselineIds = initialClock.intervals.filter(t => t.delay !== 1000).map(t => t.id);
      const pending = () => page.evaluate(ids => window.__thinkingClock.snapshot().intervals.filter(t => !ids.includes(t.id)), baselineIds);
      const clock = async expected => {
        const timers = await pending();
        assert.equal(timers.length, expected, '新增计时 ticker 数量（不含页面既有队列重试 interval）');
        assert.ok(timers.every(t => t.delay === 1000), '仅允许一个每秒更新的 ticker：' + JSON.stringify(timers));
        const scheduled = await page.evaluate(ids => window.__thinkingClock.snapshot().scheduled.filter(t => !ids.includes(t.id)), baselineIds);
        assert.ok(scheduled.every(t => t.delay === 1000), '不允许短暂注册高频计时 interval：' + JSON.stringify(scheduled));
      };
      const reset = async (sessionId = 'thinking-test') => {
        await emit({ type: 'status', status: 'ready', cwd: 'D:/isolated-thinking', sessionId });
        await page.evaluate(() => { document.querySelector('#messages').replaceChildren(); window.__sent.length = 0; });
      };
      const begin = async () => {
        await emit({ type: 'user_echo', content: '隔离合成思考轮次，不请求模型' });
        await emit({ type: 'status', status: 'thinking' });
      };
      const message = id => stream({ type: 'message_start', message: { id, role: 'assistant', content: [] } });
      const thinking = (index = 0, text = '') => stream({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: text } });
      const delta = (index, text) => stream({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } });
      const stop = index => stream({ type: 'content_block_stop', index });
      const read = () => page.evaluate(() => {
        const visible = el => !!el && !el.hidden && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
        const root = document.querySelector('#thinking-indicator');
        const field = selector => {
          const el = root?.querySelector(selector);
          return { exists: !!el, text: el?.textContent.trim() || '', visible: visible(el) };
        };
        return {
          indicatorCount: document.querySelectorAll('#thinking-indicator').length,
          indicatorVisible: visible(root), label: field('.thinking-label'), time: field('.thinking-time'), turn: field('.turn-time'), note: field('.thinking-note'),
          records: [...document.querySelectorAll('.thinking-record')].map(el => ({
            tag: el.tagName, key: el.getAttribute('data-message-key'), index: el.getAttribute('data-block-index'),
            complete: el.getAttribute('data-complete'), duration: el.getAttribute('data-duration-ms'),
            title: el.querySelector('.thinking-record-title')?.textContent.trim(), time: el.querySelector('.thinking-record-time')?.textContent.trim(),
            text: el.querySelector('.thinking-text')?.textContent || '', open: el.open === true,
          })),
          summaries: [...document.querySelectorAll('.turn-timing-summary')].map(el => el.textContent.trim()),
          clock: window.__thinkingClock.snapshot(),
        };
      });
      const phase = async (label, duration, turn) => {
        const view = await read();
        assert.equal(view.indicatorCount, 1, JSON.stringify(view));
        assert.equal(view.indicatorVisible, true);
        for (const field of ['label', 'time', 'turn', 'note']) assert.equal(view[field].exists, true, '缺少状态字段 ' + field);
        assert.equal(view.label.text, label);
        assert.equal(view.time.visible, duration !== null, JSON.stringify(view.time));
        if (duration !== null) assert.equal(view.time.text, duration);
        if (turn) assert.equal(view.turn.text.replace(/\s+/g, ''), '本轮' + turn);
      };
      const record = async (position, { index: blockIndex, duration, complete, text, tag = 'DETAILS' }) => {
        await flush(); // 文本增量可由原生 rAF 合并渲染，不要求同步 DOM 更新。
        const item = (await read()).records[position];
        assert.ok(item, '缺少第 ' + position + ' 段思考记录');
        assert.equal(item.tag, tag);
        assert.ok(item.key, '记录必须有 message key');
        assert.equal(item.index, String(blockIndex));
        assert.ok(item.title, '记录必须有标题');
        assert.equal(item.complete, String(complete));
        if (duration === null) {
          assert.equal(item.duration, null, '未知起点不能虚构 duration');
          assert.doesNotMatch(item.time || '', /\d{1,}:\d{2}/);
        } else {
          assert.match(item.duration || '', /^\d+(?:\.\d+)?$/);
          assert.equal(Number(item.duration), duration, '准确冻结毫秒而非最后一个 tick');
          assert.ok(item.time, '已观测记录应展示冻结时间');
        }
        if (text !== undefined) assert.equal(item.text, text);
        return item;
      };
      let passed = false, error;
      try {
        await reset();
        await run({ page, emit, stream, advance, tick, flush, clock, pending, reset, begin, message, thinking, delta, stop, read, phase, record });
        passed = true;
      } catch (e) {
        error = e.message;
        throw e;
      } finally {
        // 失败证据是当前真实 DOM/clock，而不是事后回放到另一个版本。
        const view = await read().catch(e => ({ captureError: e.message }));
        const item = { index, name, passed, ...(error ? { error } : {}), ...view };
        if (!passed) {
          const stem = 'thinking-' + String(index).padStart(2, '0');
          await page.screenshot({ path: join(output, stem + '.png'), animations: 'disabled' }).catch(e => { item.screenshotError = e.message; });
          await writeFile(join(output, stem + '.html'), await page.content());
        }
        evidence.push(item);
        await page.context().close();
      }
    });
  };

  await check('等待不冒充思考，重复 status 不重置，单秒 ticker', async h => {
    await h.emit({ type: 'user_echo', content: '等待开始' });
    await h.tick(8000);
    await h.phase('等待响应', null, '00:08');
    await h.clock(1);
    await h.emit({ type: 'status', status: 'thinking' });
    await h.phase('等待响应', null, '00:08');
    await h.message('wait-message'); await h.thinking();
    await h.tick(2500);
    await h.phase('思考中', '00:02', '00:10');
    await h.emit({ type: 'status', status: 'thinking' });
    await h.delta(0, '合成思考片段');
    await h.tick(1000);
    await h.phase('思考中', '00:03', '00:11');
    await h.clock(1);
  });

  await check('多段/多消息按 message key 和 block index 区分并精确冻结', async h => {
    await h.begin(); await h.message('multi-a'); await h.thinking(0, '第一段');
    await h.advance(2350); await h.stop(0);
    const first = await h.record(0, { index: 0, duration: 2350, complete: true, text: '第一段' });
    await h.advance(5000); await h.thinking(2, '第二段');
    await h.advance(1100); await h.stop(2);
    const second = await h.record(1, { index: 2, duration: 1100, complete: true, text: '第二段' });
    await h.message('multi-b'); await h.thinking(0, '新消息同索引');
    await h.advance(3000); await h.stop(0);
    const third = await h.record(2, { index: 0, duration: 3000, complete: true, text: '新消息同索引' });
    assert.equal(first.key, second.key); assert.notEqual(second.key, third.key);
    assert.match(first.key, /multi-a/); assert.match(third.key, /multi-b/);
    assert.equal((await h.read()).records.length, 3);
    await h.tick(15000);
    await h.record(0, { index: 0, duration: 2350, complete: true, text: '第一段' });
  });

  await check('final assistant 保留原记录/展开状态且不重复，文本安全', async h => {
    const text = '<img src=x onerror=alert(1)> 合成思考，不是 HTML';
    await h.begin(); await h.message('retained'); await h.thinking();
    await h.advance(500); await h.delta(0, text); await h.flush();
    await h.advance(1850); await h.stop(0);
    await h.record(0, { index: 0, duration: 2350, complete: true, text });
    await h.page.evaluate(() => { window.__retainedThinking = document.querySelector('.thinking-record'); window.__retainedThinking.open = true; });
    await h.stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    await h.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '最终回答' } });
    await h.stream({ type: 'message_stop' });
    // 真 WS DTO 没有 message.id；不能为测试虚构一个关联字段。
    await h.emit({ type: 'assistant', uuid: 'final-retained', content: [{ type: 'thinking', thinking: text }, { type: 'text', text: '最终回答' }] });
    await h.flush();
    assert.equal(await h.page.evaluate(() => window.__retainedThinking === document.querySelector('.thinking-record') && window.__retainedThinking.isConnected && window.__retainedThinking.open), true);
    assert.equal((await h.read()).records.length, 1);
    assert.equal(await h.page.locator('.thinking-text img').count(), 0);
    assert.match(await h.page.locator('#messages').innerText(), /最终回答/);
    await h.record(0, { index: 0, duration: 2350, complete: true, text });
    await h.clock(1);
  });

  await check('空 thinking 仍计时并形成不可展开记录', async h => {
    await h.begin(); await h.message('empty'); await h.thinking();
    await h.advance(1530); await h.stop(0);
    await h.record(0, { index: 0, duration: 1530, complete: true, text: '', tag: 'DIV' });
    assert.equal(await h.page.locator('.thinking-record summary').count(), 0);
    await h.emit({ type: 'assistant', content: [{ type: 'thinking', thinking: '' }] });
    assert.equal((await h.read()).records.length, 1);
  });

  await check('缺 stop 按最后 observed 冻结不完整，不把等待/tick 当思考', async h => {
    await h.begin(); await h.message('missing-stop'); await h.thinking();
    await h.advance(1200); await h.delta(0, '最后观测'); await h.flush();
    await h.tick(10000);
    await h.stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    await h.record(0, { index: 0, duration: 1200, complete: false, text: '最后观测' });
    await h.tick(10000);
    await h.emit({ type: 'assistant', content: [{ type: 'thinking', thinking: '最后观测' }, { type: 'text', text: '收尾' }] });
    await h.record(0, { index: 0, duration: 1200, complete: false, text: '最后观测' });
  });

  await check('无 message/start 的 thinking delta 仅作 fallback 起点', async h => {
    await h.begin(); await h.tick(7000);
    await h.delta(7, 'fallback'); await h.flush(); await h.tick(1800);
    await h.phase('思考中', '00:01', '00:08');
    await h.stop(7);
    await h.record(0, { index: 7, duration: 1800, complete: false, text: 'fallback' });
  });

  await check('final-only thinking 只展示内容，不虚构时长', async h => {
    await h.begin(); await h.tick(8000);
    await h.emit({ type: 'assistant', uuid: 'final-only', content: [{ type: 'thinking', thinking: '仅最终消息可见的思考' }, { type: 'text', text: '回答' }] });
    await h.flush();
    const records = (await h.read()).records;
    assert.equal(records.length, 1);
    assert.equal(records[0].tag, 'DETAILS'); assert.ok(records[0].key); assert.equal(records[0].index, '0');
    assert.equal(records[0].text, '仅最终消息可见的思考'); assert.ok(records[0].title);
    assert.match(records[0].complete || '', /^(true|false)$/);
    assert.equal(records[0].duration, null);
    assert.doesNotMatch(records[0].time || '', /\d+:\d{2}/);
    assert.equal((await h.read()).time.visible, false);
    await h.emit({ type: 'status', status: 'idle' });
    assert.equal((await h.read()).records[0].duration, null);
    await h.clock(0);
  });

  await check('多 result/done 不结束本轮，idle 唯一汇总并冻结', async h => {
    await h.begin(); await h.message('results-a'); await h.thinking(0, '先思考');
    await h.tick(2000); await h.stop(0);
    await h.emit({ type: 'result', subtype: 'success', duration_ms: 999999 });
    await h.emit({ type: 'status', status: 'done' });
    await h.tick(3000);
    await h.phase('处理中', null, '00:05'); assert.equal((await h.read()).summaries.length, 0); await h.clock(1);
    await h.message('results-b'); await h.thinking(0, '继续思考'); await h.tick(2000); await h.stop(0);
    await h.emit({ type: 'result', subtype: 'success', duration_ms: 999999 });
    await h.emit({ type: 'status', status: 'done' }); await h.tick(4000);
    await h.phase('处理中', null, '00:11'); await h.clock(1);
    await h.emit({ type: 'status', status: 'idle' });
    const end = await h.read(); assert.equal(end.indicatorVisible, false); assert.equal(end.summaries.length, 1);
    assert.match(end.summaries[0], /本轮用时\s*00:11/); await h.clock(0);
    await h.tick(20000); await h.emit({ type: 'status', status: 'idle' });
    assert.deepEqual((await h.read()).summaries, end.summaries);
    assert.equal((await h.read()).records.length, 2);
  });

  await check('并行子流/工具进度不改主消息计时或阶段', async h => {
    await h.begin(); await h.message('parent'); await h.thinking(0, '主流'); await h.tick(1000);
    const child = { parent_tool_use_id: 'child-agent-tool' };
    await h.stream({ type: 'message_start', message: { id: 'child' } }, child);
    await h.stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '子流' } }, child);
    await h.stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '子增量' } }, child);
    await h.stream({ type: 'content_block_stop', index: 0 }, child);
    await h.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '子回答' } }, child);
    await h.emit({ type: 'tool_progress', tool_use_id: 'child-work', tool_name: 'Read', ...child });
    await h.emit({ type: 'assistant', content: [{ type: 'thinking', thinking: '子流子增量' }], ...child });
    await h.tick(3000);
    await h.phase('思考中', '00:04', '00:04'); await h.clock(1);
    await h.stop(0);
    await h.record(0, { index: 0, duration: 4000, complete: true, text: '主流' });
    assert.equal((await h.read()).records.length, 1);
  });

  await check('生成回答/准备工具/执行工具/处理中/正在停止是独立阶段', async h => {
    await h.begin(); await h.message('phases'); await h.thinking(0, '阶段'); await h.advance(1000); await h.stop(0);
    await h.stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    await h.phase('生成回答', null);
    await h.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '回答片段' } });
    await h.phase('生成回答', null);
    await h.stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'phase-tool', name: 'Read' } });
    await h.phase('准备工具', null);
    await h.stream({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{}' } });
    await h.stop(2); assert.equal(await h.page.locator('[data-id="phase-tool"].tool-complete').count(), 0);
    await h.emit({ type: 'tool_progress', tool_use_id: 'phase-tool', tool_name: 'Read' });
    await h.phase('执行工具', null);
    await h.emit({ type: 'tool_result', tool_use_id: 'phase-tool', is_error: false });
    await h.phase('处理中', null);
    await h.page.locator('#btn-interrupt').click();
    assert.equal(await h.page.evaluate(() => window.__sent.filter(m => m.type === 'interrupt').length), 1);
    await h.emit({ type: 'status', status: 'interrupting' }); await h.phase('正在停止', null); await h.clock(1);
  });

  await check('权限/问答 FIFO 只附注，封口思考且跟踪 active/queued/submitted', async h => {
    await h.begin(); await h.message('permission-mix'); await h.thinking();
    await h.advance(1250); await h.delta(0, '权限前最后观测'); await h.flush(); await h.advance(5000);
    const question = { type: 'question_request', toolUseID: 'q1', requestId: 'q1-request', questions: [{ question: '合成问题？', options: [{ label: '甲' }, { label: '乙' }] }] };
    const permission = { type: 'permission_request', toolUseID: 'p1', requestId: 'p1-request', toolName: 'Read', input: {} };
    await h.emit(question); await h.emit(permission);
    await h.record(0, { index: 0, duration: 1250, complete: false, text: '权限前最后观测' });
    const active = await h.read(); assert.equal(active.time.visible, false); assert.match(active.note.text, /等待|待确认|确认|回答/);
    assert.match(active.note.text, /1|2/); assert.equal(await h.page.evaluate(() => askState.data?.toolUseID), 'q1');
    await h.page.locator('.ask-option[data-o="1"]').click(); await h.page.locator('.ask-submit').click();
    assert.equal(await h.page.evaluate(() => permState.data?.toolUseID), 'p1');
    await h.page.locator('.perm-option[data-action="deny"]').click();
    assert.equal(await h.page.locator('#permission-dialog').isVisible(), false);
    const submitted = await h.read(); assert.ok(submitted.note.text, '已提交但未回执仍有附注'); assert.equal(submitted.time.visible, false);
    assert.deepEqual(await h.page.evaluate(() => window.__sent.filter(m => /^(question|permission)_response$/.test(m.type)).map(m => [m.type, m.toolUseID])), [['question_response', 'q1'], ['permission_response', 'p1']]);
    await h.emit({ type: 'question_closed', toolUseID: 'q1', requestId: 'q1-request', reason: 'user_answered' });
    await h.emit({ type: 'permission_closed', toolUseID: 'p1', requestId: 'p1-request', reason: 'user_denied' });
    await h.tick(5000); const cleared = await h.read(); assert.equal(cleared.note.text, ''); assert.equal(cleared.time.visible, false);
    await h.record(0, { index: 0, duration: 1250, complete: false, text: '权限前最后观测' }); await h.clock(1);
  });

  await check('prompt 封旧段后不自动恢复，新段可与待确认权限并行', async h => {
    await h.begin(); await h.message('prompt-old'); await h.thinking(0, '与权限相遇');
    await h.advance(1500); await h.delta(0, '最后观测'); await h.flush();
    await h.emit({ type: 'permission_request', toolUseID: 'preexisting', requestId: 'preexisting-request', toolName: 'Read', input: {} });
    await h.record(0, { index: 0, duration: 1500, complete: false, text: '与权限相遇最后观测' });
    assert.equal((await h.read()).time.visible, false);
    await h.emit({ type: 'status', status: 'thinking' });
    await h.tick(5000); await h.delta(0, '迟到文本'); await h.flush();
    const after = await h.read(); assert.equal(after.time.visible, false); assert.equal(after.records.length, 1); assert.equal(after.records[0].duration, '1500');
    assert.equal(after.records[0].complete, 'false');
    await h.stop(0); // 迟到 stop 也不能把保守封口的记录改写为完整或延长。
    assert.equal((await h.read()).records[0].duration, '1500'); assert.equal((await h.read()).records[0].complete, 'false');
    // 权限只是附注：不能因仍有 active prompt 而禁止全新 message/block 的真实思考。
    await h.message('prompt-new'); await h.thinking(1, '新段有真实起点'); await h.tick(1000);
    await h.phase('思考中', '00:01'); assert.ok((await h.read()).note.text);
    assert.equal(await h.page.locator('#permission-dialog').isVisible(), true);
    await h.emit({ type: 'permission_closed', toolUseID: 'preexisting', requestId: 'preexisting-request', reason: 'sdk_cancelled' });
    await h.tick(1000); await h.phase('思考中', '00:02');
    assert.equal((await h.read()).note.text, ''); assert.equal((await h.read()).records[0].duration, '1500'); await h.clock(1);
  });

  await check('cancelled/error 立即终止 ticker，idle 不重复汇总', async h => {
    for (const [status, reason] of [['cancelled', /已中断/], ['error', /出错/]]) {
      await h.reset(); await h.begin(); await h.message(status); await h.thinking(0, status);
      await h.advance(1400); await h.delta(0, '最后'); await h.advance(10000);
      await h.emit({ type: 'status', status }); await h.clock(0);
      const final = await h.read(); assert.equal(final.indicatorVisible, false); assert.equal(final.summaries.length, 1); assert.match(final.summaries[0], reason);
      await h.record(0, { index: 0, duration: 1400, complete: false, text: status + '最后' });
      await h.emit({ type: 'status', status: 'idle' }); await h.tick(20000);
      assert.deepEqual((await h.read()).summaries, final.summaries);
    }
  });

  await check('断线冻结不完整段并清 ticker，自动重连不复活', async h => {
    await h.begin(); await h.message('disconnect'); await h.thinking(0, '连接');
    await h.advance(1800); await h.delta(0, '最后观测'); await h.advance(8000);
    await h.page.evaluate(() => window.__socket.close()); await h.clock(0);
    const end = await h.read(); assert.equal(end.indicatorVisible, false); assert.equal(end.summaries.length, 1); assert.match(end.summaries[0], /连接中断/);
    await h.record(0, { index: 0, duration: 1800, complete: false, text: '连接最后观测' });
    await h.page.waitForFunction(() => window.__socket?.readyState === 1);
    await h.tick(10000); await h.clock(0); assert.deepEqual((await h.read()).summaries, end.summaries);
  });

  await check('ready/换会话/history含空/delete 边界清 ticker', async h => {
    for (const boundary of [
      { type: 'status', status: 'ready' }, { type: 'session_info', sessionId: 'changed-session' },
      { type: 'history', messages: [] }, { type: 'history', messages: [{ type: 'assistant', message: { content: '历史回答' } }] },
      { type: 'session_deleted', sessionId: 'thinking-test' }, { type: 'sessions_deleted_in_dir', directory: 'D:/isolated-thinking' },
    ]) {
      await h.reset(); await h.begin(); await h.message('boundary'); await h.thinking(0, '边界前'); await h.tick(2000); await h.clock(1);
      await h.emit(boundary); await h.clock(0);
      assert.equal((await h.read()).indicatorVisible, false, JSON.stringify(boundary));
      await h.tick(10000); assert.equal((await h.read()).indicatorVisible, false, JSON.stringify(boundary));
    }
  });

  await check('点击切会话清理，替换 user_echo 仅新建一个轮次 ticker', async h => {
    await h.begin(); await h.message('replace'); await h.thinking(0, '旧段'); await h.tick(3000);
    await h.emit({ type: 'user_echo', content: '替换轮次' }); await h.tick(2000);
    await h.phase('等待响应', null, '00:02'); await h.clock(1);
    await h.emit({ type: 'session_list', groups: [{ directory: 'D:/isolated-thinking', sessions: [{ sessionId: 'clicked-session', cwd: 'D:/isolated-thinking', summary: '点击切换隔离会话' }] }] });
    const groupHeader = h.page.locator('.session-group-header').first();
    assert.equal(await groupHeader.count(), 1);
    await h.page.evaluate(() => openDrawer()); // 会话列表默认收起
    await h.page.waitForTimeout(250);
    await groupHeader.click();
    const clickedSession = h.page.locator('.session-item[data-session-id="clicked-session"]');
    assert.equal(await clickedSession.isVisible(), true);
    await clickedSession.click();
    assert.equal(await h.page.evaluate(() => window.__sent.filter(m => m.type === 'resume_session').at(-1)?.sessionId), 'clicked-session');
    await h.clock(0); assert.equal((await h.read()).indicatorVisible, false);
  });

  await check('session_info 首次补 ID 和重复 ID 不误清主轮次', async h => {
    await h.page.evaluate(() => { state.sessionId = null; });
    await h.begin(); await h.message('initial-id'); await h.thinking(0, '新会话'); await h.tick(2000);
    await h.emit({ type: 'session_info', sessionId: 'assigned-id', cwd: 'D:/isolated-thinking' });
    await h.tick(3000); await h.phase('思考中', '00:05', '00:05'); await h.clock(1);
    await h.emit({ type: 'session_info', sessionId: 'assigned-id' });
    await h.tick(1000); await h.phase('思考中', '00:06', '00:06'); await h.clock(1);
    await h.emit({ type: 'session_info', sessionId: 'different-id' }); await h.clock(0);
  });

  await check('历史回放和无活动轮次的 idle 不伪造计时汇总', async h => {
    await h.emit({ type: 'history', messages: [
      { type: 'user', message: { content: '历史用户消息' } },
      { type: 'assistant', message: { id: 'history-only', content: [{ type: 'thinking', thinking: '没有客户端计时的历史思考' }, { type: 'text', text: '历史回答仍可见' }] } },
    ] });
    await h.tick(90000); await h.emit({ type: 'status', status: 'idle' });
    const view = await h.read(); assert.equal(view.indicatorVisible, false); assert.equal(view.summaries.length, 0);
    assert.ok(view.records.every(r => r.duration === null && !/\d+:\d{2}/.test(r.time || '')));
    assert.match(await h.page.locator('#messages').innerText(), /历史回答仍可见/); await h.clock(0);
  });

  await check('每秒仅更新时间，不滚动/重建节点或抢焦点', async h => {
    await h.emit({ type: 'history', messages: Array.from({ length: 25 }, (_, i) => ({ type: 'assistant', message: { content: `历史 ${i}\n\n足够撑开滚动区域的合成内容。` } })) });
    await h.begin(); await h.message('steady'); await h.thinking(0, '可展开的思考'); await h.tick(1000); await h.flush();
    await h.phase('思考中', '00:01');
    await h.page.evaluate(() => {
      const record = document.querySelector('.thinking-record'); record.open = true;
      const input = document.querySelector('#user-input'); input.focus({ preventScroll: true });
      const messages = document.querySelector('#messages'); messages.scrollTop = 0;
    });
    await h.flush();
    const before = await h.page.evaluate(() => {
      const root = document.querySelector('#thinking-indicator');
      window.__steadyNodes = [root, ...root.children, document.querySelector('.thinking-record'), document.querySelector('.thinking-text')];
      window.__structuralMutations = 0;
      window.__thinkingObserver = new MutationObserver(changes => {
        window.__structuralMutations += changes.filter(change => [...change.addedNodes, ...change.removedNodes].some(node => node.nodeType === Node.ELEMENT_NODE)).length;
      });
      window.__thinkingObserver.observe(document.querySelector('#messages'), { childList: true, subtree: true });
      return { scrollTop: document.querySelector('#messages').scrollTop, unread: document.querySelector('#btn-scroll-bottom')?.className, focused: document.activeElement.id };
    });
    for (let i = 0; i < 4; i++) await h.tick(1000);
    await h.flush();
    const after = await h.page.evaluate(() => {
      window.__thinkingObserver.disconnect();
      const root = document.querySelector('#thinking-indicator');
      const current = [root, ...root.children, document.querySelector('.thinking-record'), document.querySelector('.thinking-text')];
      return { scrollTop: document.querySelector('#messages').scrollTop, unread: document.querySelector('#btn-scroll-bottom')?.className, focused: document.activeElement.id, sameNodes: current.every((node, i) => node === window.__steadyNodes[i]), mutations: window.__structuralMutations, open: document.querySelector('.thinking-record').open };
    });
    assert.equal(after.scrollTop, before.scrollTop); assert.equal(after.unread, before.unread); assert.equal(after.focused, before.focused);
    assert.equal(after.sameNodes, true); assert.equal(after.mutations, 0); assert.equal(after.open, true);
    await h.phase('思考中', '00:05'); await h.clock(1);
  });

  await check('长时格式/等宽数字/减少动画及键盘折叠焦点', async h => {
    await h.begin(); await h.message('long'); await h.thinking(0, '键盘可阅读的思考');
    await h.tick(3661000);
    const view = await h.read(); assert.match(view.time.text, /^(?:01:01:01|1:01:01|61:01)$/); assert.ok(view.turn.text.endsWith(view.time.text));
    const styles = await h.page.locator('#thinking-indicator').evaluate(el => {
      const timers = [...el.querySelectorAll('.thinking-time, .turn-time')];
      return { digits: timers.map(t => getComputedStyle(t).fontVariantNumeric), animations: [el, ...el.querySelectorAll('*')].map(n => ({ name: getComputedStyle(n).animationName, duration: getComputedStyle(n).animationDuration })), reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    });
    assert.equal(styles.reduced, true); assert.ok(styles.digits.every(value => value.includes('tabular-nums')), JSON.stringify(styles.digits));
    assert.ok(styles.animations.every(s => s.name === 'none' || s.duration.split(',').every(t => parseFloat(t) <= 0.01)), JSON.stringify(styles.animations));
    await h.stop(0);
    const summary = h.page.locator('.thinking-record summary'); assert.equal(await summary.count(), 1);
    await h.page.locator('.thinking-record').evaluate(el => { el.open = false; });
    await summary.focus(); await summary.press('Enter');
    assert.equal(await h.page.locator('.thinking-record').evaluate(el => el.open), true);
    assert.equal(await summary.evaluate(el => el === document.activeElement), true);
    const focusStyle = await summary.evaluate(el => { const s = getComputedStyle(el); return { visible: el.matches(':focus-visible'), outline: s.outlineStyle, width: parseFloat(s.outlineWidth), shadow: s.boxShadow }; });
    assert.equal(focusStyle.visible, true); assert.ok((focusStyle.outline !== 'none' && focusStyle.width > 0) || focusStyle.shadow !== 'none', JSON.stringify(focusStyle));
    await summary.press('Enter'); assert.equal(await h.page.locator('.thinking-record').evaluate(el => el.open), false);
    await h.page.setViewportSize({ width: 640, height: 900 });
    const box = await h.page.locator('#thinking-indicator').boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= 641, JSON.stringify(box));
    await h.clock(1);
  }, { reducedMotion: 'reduce' });

  // 生命周期复核回归：保留上面的 20 个既有契约，各边界独立报告 red/green。
  await check('冻结后接收迟到 thinking 文本，但不续计时或改 complete', async h => {
    await h.begin(); await h.message('late-text'); await h.thinking(0, '封口前');
    await h.advance(1250); await h.delta(0, '最后观测'); await h.flush();
    await h.emit({ type: 'permission_request', toolUseID: 'late-text-prompt', requestId: 'late-text-request', toolName: 'Read', input: {} });
    await h.record(0, { index: 0, duration: 1250, complete: false, text: '封口前最后观测' });
    await h.page.locator('.thinking-record').evaluate(el => { window.__lateRecord = el; el.open = true; });
    await h.tick(5000); await h.delta(0, '迟到文本');
    await h.record(0, { index: 0, duration: 1250, complete: false, text: '封口前最后观测迟到文本' });
    assert.equal((await h.read()).time.visible, false);
    assert.equal(await h.page.evaluate(() => window.__lateRecord === document.querySelector('.thinking-record') && window.__lateRecord.open), true);
    await h.stop(0); await h.tick(3000);
    await h.record(0, { index: 0, duration: 1250, complete: false, text: '封口前最后观测迟到文本' });
    assert.equal((await h.read()).records.length, 1); await h.clock(1);
  });

  for (const kind of ['permission', 'question']) {
    await check(`已知 child 的 ${kind} 仅附注，不封主思考段`, async h => {
      const toolUseID = 'known-child-' + kind;
      await h.begin(); await h.message('main-with-' + kind); await h.thinking(0, '主思考');
      await h.advance(1250); await h.delta(0, '继续');
      await h.emit({ type: 'tool_progress', parent_tool_use_id: 'agent-owner', tool_use_id: toolUseID, tool_name: kind === 'question' ? 'AskUserQuestion' : 'Read' });
      await h.emit(kind === 'permission'
        ? { type: 'permission_request', toolUseID, requestId: kind + '-request', toolName: 'Read', input: {} }
        : { type: 'question_request', toolUseID, requestId: kind + '-request', questions: [{ question: '子任务问题', options: [{ label: '甲' }, { label: '乙' }] }] });
      await h.tick(2000); await h.phase('思考中', '00:03', '00:03');
      assert.ok((await h.read()).note.text, '子任务权限仍有等待附注');
      assert.equal(await h.page.locator('#permission-dialog').isVisible(), true);
      await h.stop(0);
      await h.record(0, { index: 0, duration: 3250, complete: true, text: '主思考继续' });
      assert.equal((await h.read()).records.length, 1); await h.clock(1);
    });
  }

  for (const hasBlockStart of [true, false]) {
    await check(`A stop/final 后 B 缺 message_start（${hasBlockStart ? '有 block_start' : '仅 delta'}）独立关联`, async h => {
      await h.begin(); await h.message('fallback-a'); await h.thinking(0, 'A 思考');
      await h.advance(900); await h.stop(0); await h.stream({ type: 'message_stop' });
      await h.emit({ type: 'assistant', uuid: 'fallback-final-a', content: [{ type: 'thinking', thinking: 'A 思考' }] });
      const first = await h.record(0, { index: 0, duration: 900, complete: true, text: 'A 思考' });
      if (hasBlockStart) await h.thinking(0, 'B 思考');
      else await h.delta(0, 'B 思考');
      await h.advance(1400); await h.delta(0, '继续'); await h.advance(500); await h.stop(0);
      const second = await h.record(1, { index: 0, duration: 1900, complete: hasBlockStart, text: 'B 思考继续' });
      assert.notEqual(second.key, first.key, '无 message_start 的下一消息不得复用已结束消息 key');
      await h.page.evaluate(() => { window.__fallbackNodes = [...document.querySelectorAll('.thinking-record')]; });
      await h.stream({ type: 'message_stop' });
      const final = { type: 'assistant', uuid: 'fallback-final-b', content: [{ type: 'thinking', thinking: 'B 思考继续' }] };
      await h.emit(final); await h.emit(final);
      await h.record(0, { index: 0, duration: 900, complete: true, text: 'A 思考' });
      await h.record(1, { index: 0, duration: 1900, complete: hasBlockStart, text: 'B 思考继续' });
      assert.equal((await h.read()).records.length, 2);
      assert.equal(await h.page.evaluate(() => [...document.querySelectorAll('.thinking-record')].every((el, i) => el === window.__fallbackNodes[i])), true);
      await h.clock(1);
    });
  }

  await check('同消息普通重复 block_start/stop 不重开已完成记录', async h => {
    await h.begin(); await h.message('duplicate-block'); await h.thinking(0, '只保留一次');
    await h.advance(950); await h.stop(0);
    await h.record(0, { index: 0, duration: 950, complete: true, text: '只保留一次' });
    await h.thinking(0, '只保留一次'); await h.tick(4000); await h.stop(0);
    await h.record(0, { index: 0, duration: 950, complete: true, text: '只保留一次' });
    assert.equal((await h.read()).records.length, 1); assert.equal((await h.read()).time.visible, false);
    await h.clock(1);
  });

  for (const terminal of ['error', 'cancelled', 'disconnected', 'replaced']) {
    await check(`${terminal} 保留已渲染及未 rAF 的回答文本/记录/工具身份`, async h => {
      const toolId = 'retained-tool-' + terminal;
      const renderedText = '已显示回答_' + terminal + ' ';
      const pendingText = '尚未刷新回答_' + terminal;
      await h.begin(); await h.message('retained-' + terminal); await h.thinking(0, '终态前思考');
      await h.advance(725); await h.stop(0);
      await h.stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolId, name: 'Read' } });
      await h.stream({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } });
      await h.stream({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: renderedText } });
      await h.flush();
      assert.ok((await h.page.locator('#messages').innerText()).includes(renderedText.trim()));
      const queued = await h.page.evaluate(({ terminal, toolId, pendingText }) => {
        window.__terminalRecord = document.querySelector('.thinking-record');
        window.__terminalRecord.open = true;
        window.__terminalTool = [...document.querySelectorAll('.tool-progress')].find(el => el.dataset.id === toolId);
        window.__socket.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: pendingText } } });
        // 同一 JS task 内直接结束，保证尾段确实还没有经过 rAF，而非依赖机器速度。
        const stream = document.querySelector('.message.claude.streaming[data-stream-owner="main"]');
        const queued = stream?.dataset.streamText.includes(pendingText) && !stream.querySelector('.stream-text')?.textContent.includes(pendingText);
        if (terminal === 'disconnected') window.__socket.close();
        else if (terminal === 'replaced') window.__socket.emit({ type: 'user_echo', clientId: 'replacement-client', content: '后续轮次' });
        else window.__socket.emit({ type: 'status', status: terminal });
        return queued;
      }, { terminal, toolId, pendingText });
      assert.equal(queued, true, '尾段必须在待 rAF 状态触发终态');
      await h.flush();
      const retained = await h.page.evaluate(({ toolId, renderedText, pendingText }) => {
        const text = document.querySelector('#messages').textContent;
        return {
          rendered: text.split(renderedText.trim()).length - 1, pending: text.split(pendingText).length - 1,
          streaming: document.querySelectorAll('.message.claude.streaming').length,
          records: document.querySelectorAll('.thinking-record').length,
          tools: [...document.querySelectorAll('.tool-progress')].filter(el => el.dataset.id === toolId).length,
          sameRecord: window.__terminalRecord.isConnected && window.__terminalRecord === document.querySelector('.thinking-record') && window.__terminalRecord.open,
          sameTool: window.__terminalTool.isConnected && [...document.querySelectorAll('.tool-progress')].some(el => el === window.__terminalTool),
        };
      }, { toolId, renderedText, pendingText });
      assert.deepEqual(retained, { rendered: 1, pending: 1, streaming: 0, records: 1, tools: 1, sameRecord: true, sameTool: true });
      await h.record(0, { index: 0, duration: 725, complete: true, text: '终态前思考' });
      assert.equal((await h.read()).summaries.length, 1);
      await h.clock(terminal === 'replaced' ? 1 : 0);
      await h.tick(3000); await h.flush();
      assert.equal(await h.page.locator('.message.claude.streaming').count(), 0);
      assert.ok((await h.page.locator('#messages').innerText()).includes(renderedText + pendingText));
      if (terminal === 'replaced') await h.phase('等待响应', null, '00:03');
      else assert.equal((await h.read()).indicatorVisible, false);
    });
  }

  await check('重复 (uuid, tool_use_id) 结果不封后续新思考段', async h => {
    const result = { type: 'tool_result', uuid: 'same-result-frame', tool_use_id: 'completed-tool', is_error: false };
    await h.begin(); await h.emit(result);
    await h.message('after-result'); await h.thinking(0, '结果后新思考'); await h.tick(1000);
    await h.emit(result); await h.tick(2000);
    await h.phase('思考中', '00:03', '00:03');
    await h.stop(0);
    await h.record(0, { index: 0, duration: 3000, complete: true, text: '结果后新思考' });
    assert.equal(await h.page.locator('.tool-progress[data-id="completed-tool"]').count(), 1); await h.clock(1);
  });

  await check('同 uuid 不同 tool_use_id 的结果仍各自生效', async h => {
    await h.begin();
    await h.emit({ type: 'tool_result', uuid: 'shared-result-frame', tool_use_id: 'result-first', is_error: false });
    await h.message('between-results'); await h.thinking(0, '第二工具前');
    await h.advance(1200); await h.delta(0, '最后观测'); await h.advance(2000);
    await h.emit({ type: 'tool_result', uuid: 'shared-result-frame', tool_use_id: 'result-second', is_error: true });
    await h.record(0, { index: 0, duration: 1200, complete: false, text: '第二工具前最后观测' });
    assert.equal((await h.read()).time.visible, false);
    assert.equal(await h.page.locator('[data-id="result-first"].tool-complete').count(), 1);
    assert.equal(await h.page.locator('[data-id="result-second"].tool-error').count(), 1); await h.clock(1);
  });

  await check('pagehide 释放 ticker，已排队旧回调不能写入新轮次', async h => {
    await h.page.evaluate(() => {
      const original = window.setInterval;
      window.__capturedTimingCallbacks = [];
      window.setInterval = (callback, delay, ...args) => {
        if (delay === 1000) window.__capturedTimingCallbacks.push(callback);
        return original(callback, delay, ...args);
      };
    });
    await h.begin(); await h.message('pagehide-old'); await h.thinking(0, '离开前');
    await h.advance(1175); await h.delta(0, '最后观测'); await h.flush();
    await h.page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await h.clock(0); assert.equal((await h.read()).indicatorVisible, false);
    await h.record(0, { index: 0, duration: 1175, complete: false, text: '离开前最后观测' });
    await h.tick(10000); assert.equal((await h.read()).summaries.length, 0);
    await h.emit({ type: 'user_echo', clientId: 'pagehide-new', content: '新轮次' });
    const before = await h.read();
    await h.advance(5000);
    await h.page.evaluate(() => window.__capturedTimingCallbacks[0]());
    assert.equal((await h.read()).turn.text, before.turn.text, '旧回调不能刷新新轮次 DOM');
    await h.tick(0); await h.phase('等待响应', null, '00:05'); await h.clock(1);
  });

  await check('busy/排队/重试在 echo 前不启动计时，也不重置活动段', async h => {
    const clientId = await h.page.evaluate(() => {
      submitUserInput({ type: 'user_input', content: '待接受消息' });
      return window.__sent.filter(m => m.type === 'user_input').at(-1).clientId;
    });
    await h.tick(1000); await h.clock(0);
    await h.emit({ type: 'status', status: 'busy', clientId });
    assert.equal(await h.page.evaluate(() => submitUserInput({ type: 'user_input', content: '排队消息' })), 'queued');
    await h.tick(10000); await h.clock(0);
    assert.equal((await h.read()).indicatorVisible, false); assert.equal((await h.read()).summaries.length, 0);
    assert.equal(await h.page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 2, 'busy 重试真实发生但未 echo');
    await h.emit({ type: 'user_echo', clientId, content: '待接受消息' });
    await h.message('busy-active'); await h.thinking(0, '活动思考'); await h.tick(1200);
    const timers = await h.pending();
    assert.equal(await h.page.evaluate(() => submitUserInput({ type: 'user_input', content: '活动轮次排队' })), 'queued');
    await h.emit({ type: 'status', status: 'busy', clientId });
    await h.tick(2000); await h.phase('思考中', '00:03', '00:03');
    assert.deepEqual(await h.pending(), timers); assert.equal((await h.read()).summaries.length, 0);
    await h.stop(0); await h.record(0, { index: 0, duration: 3200, complete: true, text: '活动思考' }); await h.clock(1);
  });

  await check('相同 clientId user_echo 去重，不替换消息/段或 ticker', async h => {
    const echo = { type: 'user_echo', clientId: 'same-client-id', content: '只接受一次' };
    await h.emit(echo); await h.message('dedup-echo'); await h.thinking(0, '原思考'); await h.tick(2100);
    const timers = await h.pending();
    await h.page.evaluate(() => { window.__echoRecord = document.querySelector('.thinking-record'); });
    await h.emit(echo); await h.tick(1000);
    await h.phase('思考中', '00:03', '00:03');
    assert.deepEqual(await h.pending(), timers);
    assert.equal(await h.page.locator('.message.user').count(), 1);
    assert.equal((await h.read()).summaries.length, 0); assert.equal((await h.read()).records.length, 1);
    assert.equal(await h.page.evaluate(() => window.__echoRecord === document.querySelector('.thinking-record')), true);
    await h.stop(0); await h.record(0, { index: 0, duration: 3100, complete: true, text: '原思考' }); await h.clock(1);
  });

  await check('已观察 child 工具结果无 parent id 仍不抢主计时', async h => {
    const child = { parent_tool_use_id: 'known-agent-owner' };
    await h.begin(); await h.message('child-result-main'); await h.thinking(0, '主段保留');
    await h.stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'child-from-stream', name: 'Read' } }, child);
    await h.emit({ type: 'tool_progress', tool_use_id: 'child-from-progress', tool_name: 'Read', ...child });
    await h.emit({ type: 'assistant', content: [{ type: 'tool_use', id: 'child-from-assistant', name: 'Read', input: {} }], ...child });
    await h.tick(1000);
    for (const tool_use_id of ['child-from-stream', 'child-from-progress', 'child-from-assistant']) {
      await h.emit({ type: 'tool_result', tool_use_id, uuid: 'child-result-' + tool_use_id, is_error: false });
      await h.tick(1000);
      assert.equal(await h.page.locator(`[data-id="${tool_use_id}"].tool-complete`).count(), 1);
    }
    await h.phase('思考中', '00:04', '00:04'); await h.stop(0);
    await h.record(0, { index: 0, duration: 4000, complete: true, text: '主段保留' });
    assert.equal((await h.read()).records.length, 1); await h.clock(1);
  });

  await check('错误 result→done→idle 保留回答尾段且不提前结束本轮', async h => {
    await h.begin(); await h.message('error-result-done'); await h.thinking(0, '异常前思考');
    await h.advance(1200); await h.stop(0);
    await h.stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    await h.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '已显示部分；' } });
    await h.flush();
    const queued = await h.page.evaluate(() => {
      window.__socket.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '待绘制尾段。' } } });
      const el = document.querySelector('.message.streaming');
      const pending = el.dataset.streamText.includes('待绘制尾段。') && !el.querySelector('.stream-text').textContent.includes('待绘制尾段。');
      window.__socket.emit({ type: 'result', subtype: 'error_max_turns', uuid: 'error-result-done', errors: ['合成结果失败'] });
      window.__socket.emit({ type: 'status', status: 'done' });
      return pending;
    });
    assert.equal(queued, true);
    await h.flush();
    assert.ok((await h.page.locator('#messages').innerText()).includes('已显示部分；待绘制尾段。'));
    assert.equal((await h.read()).summaries.length, 0); await h.clock(1);
    await h.tick(3800); await h.emit({ type: 'status', status: 'idle' }); await h.flush();
    const text = await h.page.locator('#messages').innerText();
    assert.equal(text.split('已显示部分；待绘制尾段。').length - 1, 1);
    assert.equal(await h.page.locator('.message.streaming').count(), 0);
    assert.match((await h.read()).summaries[0], /执行出错.*00:05/); await h.clock(0);
  });

  await check('最终消息合并及异常清理保留summary键盘焦点，不抢输入焦点', async h => {
    for (const terminal of ['final', 'error']) {
      await h.reset(); await h.begin(); await h.message('focus-' + terminal); await h.thinking(0, '保持键盘阅读位置');
      await h.advance(500); await h.stop(0); await h.flush();
      const summary = h.page.locator('.thinking-record summary');
      await summary.focus(); await summary.press('Enter');
      await h.page.evaluate(() => { window.__focusedSummary = document.activeElement; });
      if (terminal === 'final') await h.emit({ type: 'assistant', uuid: 'focused-final', content: [{ type: 'thinking', thinking: '保持键盘阅读位置' }, { type: 'text', text: '最终回答' }] });
      else await h.emit({ type: 'status', status: 'error' });
      await h.flush();
      assert.equal(await h.page.evaluate(() => document.activeElement === window.__focusedSummary && window.__focusedSummary.isConnected), true);
      assert.equal(await h.page.locator('.thinking-record').evaluate(el => el.open), true);
      await h.page.keyboard.press('Space');
      assert.equal(await h.page.locator('.thinking-record').evaluate(el => el.open), false);
    }
    await h.reset(); await h.begin(); await h.message('input-focus'); await h.thinking(0, '不抢输入焦点');
    await h.page.locator('#user-input').focus();
    await h.emit({ type: 'assistant', uuid: 'input-focused-final', content: [{ type: 'thinking', thinking: '不抢输入焦点' }, { type: 'text', text: '继续输入' }] });
    assert.equal(await h.page.evaluate(() => document.activeElement.id), 'user-input');
  });

  await writeFile(join(output, 'thinking-ui-cases.json'), JSON.stringify({ kind: 'isolated-thinking-ui-synthetic-protocol-no-model', generatedAt: new Date().toISOString(), cases: evidence }, null, 2));
  return evidence;
}
