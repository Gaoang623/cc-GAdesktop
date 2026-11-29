// 连续工具折叠、任务结束后只留最终回答。只注入合成消息。
import assert from 'node:assert/strict';
export async function runProcessGroupCases({ test, page, emit }) {
  let n = 0;
  const uid = () => 'pg' + ++n;
  const begin = async () => {
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = false; state.isThinking = false; });
    await emit({ type: 'user_echo', content: '问题' + uid(), clientId: 5000 + n, runId: 'r1' });
  };
  const say = (text) => emit({ type: 'assistant', uuid: uid(), content: [{ type: 'text', text }], runId: 'r1' });
  const tool = async (name, input, { done = true, error = false, id = uid() } = {}) => {
    await emit({ type: 'assistant', uuid: uid(), content: [{ type: 'tool_use', id, name, input }], runId: 'r1' });
    if (done) await emit({ type: 'tool_result', tool_use_id: id, content: '结果', is_error: error, runId: 'r1' });
    return id;
  };
  const read = (file, opts) => tool('Read', { file_path: file }, opts);
  const idle = () => emit({ type: 'status', status: 'idle', runId: 'r1' });
  const summaries = () => page.locator('.process-summary');
  const visible = id => page.locator(`[data-id="${id}"]`).isVisible();
  const see = text => page.waitForFunction(t => document.querySelector('#messages').textContent.includes(t), text);
  const seen = async text => (await page.locator('#messages').innerText()).includes(text);
  const check = (name, fn) => test('折叠：' + name, async () => { await begin(); await fn(); });

  await check('运行中两个工具不折叠', async () => {
    const a = await read('a.txt'), b = await read('b.txt');
    assert.equal(await summaries().count(), 0);
    assert.equal(await visible(a), true); assert.equal(await visible(b), true);
  });
  await check('运行中连续三个工具收成一行，正在跑的还看得见', async () => {
    const a = await read('a.txt'), b = await tool('Bash', { command: 'x' }), c = await read('c.txt', { done: false });
    assert.equal(await summaries().count(), 1);
    assert.match(await summaries().first().innerText(), /读取 2 个文件，运行 1 条命令/);
    assert.equal(await visible(a), false); assert.equal(await visible(b), false);
    assert.equal(await visible(c), true, '正在跑的不收起');
  });
  await check('运行中工具都跑完也收起', async () => {
    const a = await read('a.txt'), b = await read('b.txt'), c = await read('c.txt');
    assert.equal(await summaries().count(), 1);
    assert.equal(await visible(c), false); assert.equal(await visible(a), false); assert.equal(await visible(b), false);
  });
  await check('中间的文字把工具分成两段，文字运行时不收', async () => {
    await read('a.txt'); await read('b.txt'); await read('c.txt');
    await say('中间说明'); await see('中间说明');
    await read('d.txt'); await read('e.txt'); await read('f.txt');
    assert.equal(await summaries().count(), 2);
    assert.equal(await seen('中间说明'), true);
  });
  await check('同一个文件读两次只算一个', async () => {
    await read('same.txt'); await read('same.txt'); await read('other.txt');
    assert.match(await summaries().first().innerText(), /读取 2 个文件/);
  });
  await check('点摘要展开、再点收起，新工具来了也保持展开', async () => {
    const a = await read('a.txt'); await read('b.txt'); await read('c.txt');
    await summaries().first().click();
    assert.equal(await visible(a), true);
    assert.equal(await summaries().first().getAttribute('aria-expanded'), 'true');
    await read('d.txt');
    assert.equal(await visible(a), true, '展开状态不丢');
    assert.equal(await summaries().count(), 1);
    await summaries().first().click();
    assert.equal(await visible(a), false);
  });
  await check('键盘能展开', async () => {
    const a = await read('a.txt'); await read('b.txt'); await read('c.txt');
    await summaries().first().focus(); await page.keyboard.press('Enter');
    assert.equal(await visible(a), true);
    await page.keyboard.press(' ');
    assert.equal(await visible(a), false);
  });
  await check('结束后只留最终回答，过程收成一行，气泡连成一个', async () => {
    await say('我先看看'); await see('我先看看');
    const a = await read('a.txt'); await tool('Bash', { command: 'x' });
    await say('最终回答'); await see('最终回答');
    assert.equal(await summaries().count(), 0, '两步以内运行时不折叠');
    await idle();
    assert.equal(await summaries().count(), 1);
    assert.equal(await seen('最终回答'), true);
    assert.equal(await seen('我先看看'), false, '中间文字收起');
    assert.equal(await visible(a), false);
    const r = await page.evaluate(() => { const s = document.querySelector('.process-summary').getBoundingClientRect(); const v = [...document.querySelectorAll('#messages .message.claude')].filter(m => m.getClientRects().length); const last = v.at(-1).getBoundingClientRect(); return { gap: Math.abs(last.top - s.bottom), avatars: v.filter(m => getComputedStyle(m, '::before').display !== 'none').length, count: v.length }; });
    assert.ok(r.gap <= 1, '缝隙 ' + r.gap); assert.equal(r.avatars, 1); assert.equal(r.count, 2);
    await summaries().first().click();
    assert.equal(await seen('我先看看'), true); assert.equal(await visible(a), true);
  });
  await check('过程里有失败要看得出来', async () => {
    await read('a.txt'); await tool('Bash', { command: 'x' }, { error: true });
    await say('结束了'); await see('结束了'); await idle();
    const s = summaries().first();
    assert.match(await s.innerText(), /1 个失败/);
    assert.match(await s.getAttribute('class'), /has-error/);
    assert.equal(await s.locator('.ps-fail').innerText(), '1 个失败');
    const [fail, rest] = await s.evaluate(el => [getComputedStyle(el.querySelector('.ps-fail')).color, getComputedStyle(el.querySelector('.ps-text')).color]);
    assert.notEqual(fail, rest, '只有失败数是红的');
  });
  await check('只有一段回答不折叠', async () => {
    await say('只有回答'); await see('只有回答'); await idle();
    assert.equal(await summaries().count(), 0); assert.equal(await seen('只有回答'), true);
  });
  await check('一个工具加回答不折叠', async () => {
    const a = await read('a.txt'); await say('回答'); await see('回答'); await idle();
    assert.equal(await summaries().count(), 0); assert.equal(await visible(a), true);
  });
  await check('没有最终文字（被中断）时全部收起，摘要自成一块', async () => {
    await read('a.txt'); await read('b.txt'); await idle();
    assert.equal(await summaries().count(), 1);
    const c = await summaries().first().evaluate(el => getComputedStyle(el).borderBottomLeftRadius);
    assert.notEqual(c, '0px', '摘要下面没东西时要有圆角');
  });
  await check('反复刷新不会生成多个摘要', async () => {
    await read('a.txt'); await read('b.txt'); await say('回答'); await see('回答'); await idle();
    await page.evaluate(() => { rebuildProcessGroups({ all: true }); rebuildProcessGroups({ all: true }); rebuildProcessGroups(); });
    assert.equal(await summaries().count(), 1);
  });
  await check('新消息打断时，上一轮也收起', async () => {
    await read('a.txt'); await read('b.txt'); await say('上一轮回答'); await see('上一轮回答');
    await emit({ type: 'user_echo', content: '新问题', clientId: 9000 + n, runId: 'r1' });
    assert.equal(await summaries().count(), 1);
  });
  await check('错误卡片把过程分开，错误不被收起', async () => {
    await read('a.txt'); await read('b.txt');
    await emit({ type: 'error', message: '合成错误甲', runId: 'r1' });
    await see('合成错误甲');
    await emit({ type: 'status', status: 'error', runId: 'r1' });
    assert.equal(await seen('合成错误甲'), true);
  });
  await test('折叠：历史记录每一轮各自收起', async () => {
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = false; state.isThinking = false; });
    const turn = (i) => [
      { type: 'user', uuid: `u${i}`, message: { role: 'user', content: `第${i}问` } },
      { type: 'assistant', uuid: `a${i}`, message: { content: [{ type: 'text', text: `第${i}轮过程` }] } },
      { type: 'assistant', uuid: `t${i}`, message: { content: [{ type: 'tool_use', id: `hx${i}`, name: 'Read', input: { file_path: 'x' } }] } },
      { type: 'user', uuid: `r${i}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `hx${i}`, content: 'c' }] } },
      { type: 'assistant', uuid: `z${i}`, message: { content: [{ type: 'text', text: `第${i}轮结论` }] } },
    ];
    await emit({ type: 'history', sessionId: 'S1', runId: 'r1', messages: [...turn(1), ...turn(2)] });
    await see('第2轮结论');
    assert.equal(await summaries().count(), 2);
    assert.equal(await seen('第1轮过程'), false); assert.equal(await seen('第1轮结论'), true);
    assert.equal(await seen('第2轮结论'), true);
  });
  await check('导出包含收起的内容，不含摘要文字', async () => {
    await say('过程文字'); await see('过程文字'); await read('exported.txt');
    await say('结论文字'); await see('结论文字'); await idle();
    assert.equal(await summaries().count(), 1);
    const md = await page.evaluate(async () => {
      let blob; const orig = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = b => { blob = b; return 'blob:x'; }; HTMLAnchorElement.prototype.click = function () {};
      try { exportConversation(); } finally { URL.createObjectURL = orig; HTMLAnchorElement.prototype.click = click; }
      return blob.text();
    });
    assert.match(md, /过程文字/); assert.match(md, /结论文字/); assert.match(md, /exported\.txt/);
    assert.doesNotMatch(md, /读取 1 个文件/);
  });
  await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = false; state.isThinking = false; });
}
