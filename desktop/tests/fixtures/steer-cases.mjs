// 运行中插话：只注入合成消息，不连接正式服务。
import assert from 'node:assert/strict';
export async function runSteerCases({ test, page, emit }) {
  let n = 0;
  const sent = type => page.evaluate(type => window.__sent.filter(m => m.type === type), type);
  const begin = async () => {
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.messageQueue = []; state.inflight.clear(); state.pendingSteers?.clear(); renderQueue(); window.__sent.length = 0; state.turnActive = false; state.isThinking = false; updateUIState(); });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '先干活' }));
    const first = (await sent('user_input')).at(-1);
    await emit({ type: 'user_echo', content: '先干活', clientId: first.clientId, runId: 'r1' });
    await emit({ type: 'status', status: 'thinking', runId: 'r1' });
    await page.evaluate(() => { window.__sent.length = 0; });
  };
  const steerBtn = () => page.locator('#btn-steer');
  const type = text => page.locator('#user-input').fill(text);
  const check = (name, fn) => test('插话：' + name, async () => { await begin(); await fn(); });

  await test('插话：空闲时没有插话按钮', async () => {
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = false; state.isThinking = false; updateUIState(); });
    assert.equal(await steerBtn().isVisible(), false);
  });
  await check('运行中显示插话按钮，和发送、停止排在一行不重叠', async () => {
    assert.equal(await steerBtn().isVisible(), true);
    const r = await page.evaluate(() => ['btn-steer', 'btn-send', 'btn-interrupt'].map(id => document.getElementById(id).getBoundingClientRect()).map(b => ({ l: b.left, r: b.right, t: b.top, b: b.bottom })));
    assert.ok(r[0].r <= r[1].l && r[1].r <= r[2].l, '从左到右：插话、排队、停止');
    assert.ok(Math.abs(r[0].t - r[1].t) <= 8 && Math.abs(r[1].t - r[2].t) <= 8, '同一行');
    assert.match(await page.locator('#user-input').getAttribute('placeholder'), /Ctrl\+Enter/);
  });
  await check('点插话：发出插话请求，清空输入框，不进待发送队列', async () => {
    await type('顺便把注释也改了');
    await steerBtn().click();
    const s = await sent('user_steer');
    assert.equal(s.length, 1); assert.equal(s[0].content, '顺便把注释也改了'); assert.ok(s[0].clientId);
    assert.equal((await sent('user_input')).length, 0);
    assert.equal(await page.locator('#user-input').inputValue(), '');
    assert.equal(await page.evaluate(() => state.messageQueue.length), 0);
  });
  await check('Ctrl+Enter 插话，Enter 仍然排队', async () => {
    await type('插一句'); await page.locator('#user-input').press('Control+Enter');
    assert.equal((await sent('user_steer')).length, 1);
    await type('排队的'); await page.locator('#user-input').press('Enter');
    assert.equal(await page.evaluate(() => state.messageQueue.length), 1);
    assert.equal((await sent('user_steer')).length, 1);
  });
  await check('空闲时 Ctrl+Enter 就是普通发送', async () => {
    await page.evaluate(() => { state.turnActive = false; state.isThinking = false; updateUIState(); window.__sent.length = 0; });
    await type('普通发送'); await page.locator('#user-input').press('Control+Enter');
    assert.equal((await sent('user_steer')).length, 0);
    assert.equal((await sent('user_input')).length, 1);
  });
  await check('插话显示成带标记的用户气泡，不重置本轮计时', async () => {
    const turn = await page.evaluate(() => thinkingTiming.turn?.clientId);
    await type('这句是插话'); await steerBtn().click();
    const id = (await sent('user_steer'))[0].clientId;
    await emit({ type: 'steer_echo', content: '这句是插话', clientId: id, runId: 'r1' });
    const bubble = page.locator('.message.user.steer');
    assert.equal(await bubble.count(), 1);
    assert.match(await bubble.innerText(), /这句是插话/);
    assert.match(await bubble.locator('.steer-label').innerText(), /插话/);
    assert.equal(await page.evaluate(() => thinkingTiming.turn?.clientId), turn, '还是同一轮');
    assert.equal(await page.evaluate(() => state.turnActive), true);
  });
  await check('这一轮快结束了被退回：放到待发送队首并提示', async () => {
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '原来排着的' }));
    await type('来晚的插话'); await steerBtn().click();
    const id = (await sent('user_steer'))[0].clientId;
    await emit({ type: 'steer_rejected', clientId: id, runId: 'r1' });
    assert.deepEqual(await page.evaluate(() => state.messageQueue.map(i => i.payload.content)), ['来晚的插话', '原来排着的']);
    assert.match(await page.locator('#messages').innerText(), /改为完成后自动发送/);
    assert.equal(await page.locator('.message.user.steer').count(), 0);
  });
  await check('送达失败：气泡标记出来，并放进待发送', async () => {
    await type('没送到的'); await steerBtn().click();
    const id = (await sent('user_steer'))[0].clientId;
    await emit({ type: 'steer_echo', content: '没送到的', clientId: id, runId: 'r1' });
    await emit({ type: 'steer_failed', clientId: id, runId: 'r1' });
    assert.match(await page.locator('.message.user.steer').getAttribute('class'), /steer-failed/);
    assert.match(await page.locator('.message.user.steer .steer-label').innerText(), /没送到/);
    assert.deepEqual(await page.evaluate(() => state.messageQueue.map(i => i.payload.content)), ['没送到的']);
  });
  await check('待发送里的消息可以改成插话', async () => {
    await type('先排着'); await page.locator('#user-input').press('Enter');
    assert.equal(await page.evaluate(() => state.messageQueue.length), 1);
    await page.locator('#message-queue .mq-steer').click();
    assert.equal(await page.evaluate(() => state.messageQueue.length), 0);
    const s = await sent('user_steer');
    assert.equal(s.length, 1); assert.equal(s[0].content, '先排着');
  });
  await check('同一条不会重复插话', async () => {
    await type('只发一次'); await steerBtn().click(); await steerBtn().click();
    assert.equal((await sent('user_steer')).length, 1);
  });
  await check('插话不把这一轮的过程拆散：结束后仍只有一个摘要', async () => {
    const tool = async id => { await emit({ type: 'assistant', uuid: 'st-' + id + ++n, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: id } }], runId: 'r1' }); await emit({ type: 'tool_result', tool_use_id: id, content: 'x', runId: 'r1' }); };
    await tool('s1' + n); await tool('s2' + n);
    await emit({ type: 'steer_echo', content: '中途插话', clientId: 777 + n, runId: 'r1' });
    await tool('s3' + n);
    await emit({ type: 'assistant', uuid: 'fin' + n, content: [{ type: 'text', text: '最后的回答' }], runId: 'r1' });
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('最后的回答'));
    await emit({ type: 'status', status: 'idle', runId: 'r1' });
    assert.equal(await page.locator('.process-summary').count(), 1);
    assert.equal(await page.locator('.message.user.steer').isVisible(), true, '插话本身一直看得见');
    assert.match(await page.locator('.process-summary').innerText(), /读取 3 个文件/);
  });
  await page.evaluate(() => { dom.messages.innerHTML = ''; state.messageQueue = []; state.turnActive = false; state.isThinking = false; renderQueue(); updateUIState(); });
}
