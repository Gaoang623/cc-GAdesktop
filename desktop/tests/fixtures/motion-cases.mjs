// 动效（2026-11-05）：12 处动效 + 「减少动画」退回。只注入合成消息，不调用模型。
import assert from 'node:assert/strict';

export async function runMotionCases({ test, makePage }) {
  const groups = [{ directory: 'D:/ui', sessions: [
    { sessionId: 'S1', summary: '第一个会话', cwd: 'D:/ui' },
    { sessionId: 'S2', summary: '第二个会话', cwd: 'D:/ui' },
    { sessionId: 'S3', summary: '第三个会话', cwd: 'D:/ui' },
    { sessionId: 'S4', summary: '第四个会话', cwd: 'D:/ui' },
  ] }];
  async function open() {
    const made = await makePage();
    const { page, emit } = made;
    page.setDefaultTimeout(4000);
    await page.evaluate(g => { window.__groups = g; state.collapsedGroups['D:/ui'] = false; }, groups);
    await emit({ type: 'session_list', groups });
    await emit({ type: 'run_view', runId: 'r1', sessionId: 'S1' });
    await emit({ type: 'status', status: 'ready', cwd: 'D:/ui', sessionId: 'S1', runId: 'r1' });
    await emit({ type: 'run_resumed', runId: 'r1', running: false });
    await page.evaluate(() => { state.sessionId = 'S1'; updateUIState(); });
    return made;
  }
  const settle = (page, ms = 700) => page.waitForTimeout(ms);
  const anim = (page, sel, pseudo = null) => page.$eval(sel, (el, p) => getComputedStyle(el, p).animationName, pseudo);
  const centerY = (page, sel) => page.$eval(sel, el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; });

  // ── 01 导轨 ──
  await test('动效 01：导轨指示块跟着打开的面板走', async () => {
    const { page, context } = await open();
    await page.evaluate(() => openDrawer());
    await settle(page);
    const ind = page.locator('#rail .wb-rail-ind');
    assert.equal(await ind.getAttribute('data-on'), 'true');
    assert.ok(Math.abs(await centerY(page, '#rail .wb-rail-ind') - await centerY(page, '#btn-rail-sessions')) < 2, '指示块对准会话按钮');
    await page.evaluate(() => closeDrawer());
    await settle(page, 200);
    assert.equal(await ind.getAttribute('data-on'), 'false');
    await page.locator('#btn-rb-theme').dispatchEvent('click');
    await settle(page);
    assert.equal(await ind.getAttribute('data-on'), 'true');
    assert.ok(Math.abs(await centerY(page, '#rail .wb-rail-ind') - await centerY(page, '#btn-rb-theme')) < 2, '指示块滑到背景主题按钮');
    await context.close();
  });
  await test('动效 01：导轨按钮悬停时浮起', async () => {
    const { page, context } = await open();
    await page.hover('#btn-rail-search');
    await settle(page, 400);
    assert.notEqual(await page.$eval('#btn-rail-search', el => getComputedStyle(el).transform), 'none');
    await context.close();
  });

  // ── 02 抽屉 ──
  await test('动效 02：抽屉打开时会话一行行依次滑入', async () => {
    const { page, context } = await open();
    await page.evaluate(() => openDrawer());
    assert.ok(await page.$eval('#sidebar', el => el.classList.contains('wb-drawer-enter')));
    const rows = page.locator('#session-list .session-item');
    assert.match(await rows.nth(0).evaluate(el => getComputedStyle(el).animationName), /wbRowIn/);
    const delay = i => rows.nth(i).evaluate(el => parseFloat(getComputedStyle(el).animationDelay));
    assert.ok(await delay(2) > await delay(0), '后面的行晚一点出现');
    await context.close();
  });
  await test('动效 02：抽屉里悬停高亮块跟着鼠标滑到那一行', async () => {
    const { page, context } = await open();
    await page.evaluate(() => openDrawer());
    await settle(page);
    const row = page.locator('#session-list .session-item').nth(2);
    await row.hover();
    await settle(page, 500);
    const hl = page.locator('#session-list .wb-session-hl');
    assert.equal(await hl.getAttribute('data-on'), 'true');
    assert.ok(Math.abs(await centerY(page, '#session-list .wb-session-hl') - await row.evaluate(el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; })) < 2);
    await context.close();
  });

  // ── 03 发送 ──
  await test('动效 03：发送时按钮荡开波纹，回显的气泡由输入框里的字飞过去', async () => {
    const { page, context, emit } = await open();
    await page.fill('#user-input', '帮我看一下这个报错');
    await page.locator('#btn-send').click();
    assert.equal(await page.locator('#btn-send .wb-ripple').count(), 1);
    await emit({ type: 'user_echo', content: '帮我看一下这个报错', clientId: 9001, runId: 'r1' });
    assert.equal(await page.locator('.wb-fly').count(), 1, '飞行中的文字');
    assert.equal(await page.locator('.wb-fly').textContent(), '帮我看一下这个报错');
    await settle(page, 900);
    assert.equal(await page.locator('.wb-fly').count(), 0, '飞完就移除');
    assert.equal(await page.locator('#messages .message.user').last().evaluate(el => getComputedStyle(el).opacity), '1');
    await context.close();
  });
  await test('动效 03：不是刚从输入框发出的消息（历史、别处来的）不飞', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '别处发的', clientId: 9002, runId: 'r1' });
    assert.equal(await page.locator('.wb-fly').count(), 0);
    await context.close();
  });

  // ── 04 回复 ──
  await test('动效 04：新回复的气泡「凝结」出现，历史消息不播', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9003, runId: 'r1' });
    await emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } }, runId: 'r1' });
    const live = '#messages .message.claude.streaming';
    assert.ok(await page.$eval(live, el => el.classList.contains('wb-enter')));
    assert.match(await anim(page, live), /wbCondense/);
    await page.evaluate(() => { dom.messages.innerHTML = ''; });
    await emit({ type: 'history', sessionId: 'S1', runId: 'r1', messages: [
      { type: 'user', uuid: 'h1', message: { role: 'user', content: '旧问题' } },
      { type: 'assistant', uuid: 'h2', message: { content: [{ type: 'text', text: '旧回答' }] } },
    ] });
    assert.equal(await page.locator('#messages .wb-enter').count(), 0);
    await context.close();
  });
  await test('动效 04：流式结束换成最终消息时不再重播出现动画', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9004, runId: 'r1' });
    await emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '回答' } }, runId: 'r1' });
    await emit({ type: 'assistant', uuid: 'a1', content: [{ type: 'text', text: '回答' }], runId: 'r1' });
    const last = page.locator('#messages .message.claude').last();
    assert.equal(await last.evaluate(el => el.classList.contains('wb-settled')), true);
    assert.equal(await last.evaluate(el => getComputedStyle(el).animationName), 'none');
    await context.close();
  });
  await test('动效 04：流式文字新到的一段从模糊淡入，文字内容不变', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9005, runId: 'r1' });
    const delta = text => emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, runId: 'r1' });
    await delta('Hello ');
    await settle(page, 60);
    await delta('world');
    await settle(page, 60);
    const text = '#messages .message.claude.streaming .stream-text';
    assert.equal((await page.$eval(text, el => el.textContent)).trim(), 'Hello world');
    assert.equal(await page.$eval(text, el => el.querySelector('.wb-chunk')?.textContent), 'world');
    await context.close();
  });

  // ── 05 思考 ──
  await test('动效 05：思考中的字有亮带扫过，文字颜色不变、不画背景渐变（对比度检查照常）', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9006, runId: 'r1' });
    await emit({ type: 'status', status: 'thinking', runId: 'r1' });
    const label = '#thinking-indicator .thinking-label';
    assert.match(await anim(page, label), /wbShimmer/);
    assert.match(await page.$eval(label, el => getComputedStyle(el).webkitMaskImage), /linear-gradient/, '亮带用遮罩做');
    assert.equal(await page.$eval(label, el => getComputedStyle(el).backgroundImage), 'none', '不画背景渐变，对比度检查才读得到');
    assert.notEqual(await page.$eval(label, el => getComputedStyle(el).color), 'rgba(0, 0, 0, 0)');
    await context.close();
  });

  // ── 06 工具 ──
  await test('动效 06：工具完成时对勾一笔画出、那一行闪一下；历史里的工具不闪', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9007, runId: 'r1' });
    await emit({ type: 'assistant', uuid: 't-a', content: [{ type: 'tool_use', id: 'mt1', name: 'Read', input: { file_path: 'a.txt' } }], runId: 'r1' });
    await emit({ type: 'tool_result', tool_use_id: 'mt1', content: 'ok', runId: 'r1' });
    const tool = page.locator('[data-id="mt1"]');
    assert.ok(await tool.evaluate(el => el.classList.contains('wb-done-flash')));
    assert.ok(await tool.locator('.tool-check svg').evaluate(el => el.classList.contains('wb-draw')));
    await page.evaluate(() => { dom.messages.innerHTML = ''; });
    await emit({ type: 'history', sessionId: 'S1', runId: 'r1', messages: [
      { type: 'user', uuid: 'q', message: { role: 'user', content: '旧' } },
      { type: 'assistant', uuid: 'ht', message: { content: [{ type: 'tool_use', id: 'ht1', name: 'Read', input: { file_path: 'b.txt' } }] } },
      { type: 'user', uuid: 'hr', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ht1', content: 'x' }] } },
    ] });
    assert.equal(await page.locator('.wb-done-flash').count(), 0);
    await context.close();
  });
  await test('动效 06：展开过程组时，露出来的行依次浮现', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9008, runId: 'r1' });
    for (let i = 0; i < 3; i++) {
      await emit({ type: 'assistant', uuid: 'g' + i, content: [{ type: 'tool_use', id: 'gt' + i, name: 'Read', input: { file_path: `f${i}.txt` } }], runId: 'r1' });
      await emit({ type: 'tool_result', tool_use_id: 'gt' + i, content: 'ok', runId: 'r1' });
    }
    await emit({ type: 'assistant', uuid: 'gfinal', content: [{ type: 'text', text: '结论' }], runId: 'r1' });
    await emit({ type: 'status', status: 'idle', runId: 'r1' });
    await page.locator('.process-summary').first().click();
    const revealed = page.locator('#messages .message.claude.wb-reveal');
    assert.ok(await revealed.count() >= 2, '展开的行带浮现动画');
    const i = n => revealed.nth(n).evaluate(el => Number(el.style.getPropertyValue('--wb-i')));
    assert.ok(await i(1) > await i(0));
    await context.close();
  });

  // ── 07 输入框 ──
  await test('动效 07：Claude 工作时输入框边框有流光绕圈，空闲时没有', async () => {
    const { page, context, emit } = await open();
    assert.equal(await anim(page, '#input-wrapper', '::before'), 'none');
    await emit({ type: 'user_echo', content: '问', clientId: 9009, runId: 'r1' });
    await page.evaluate(() => updateUIState());
    assert.match(await anim(page, '#input-wrapper', '::before'), /wbRingSpin/);
    await context.close();
  });

  // ── 08 Ctrl+K ──
  await test('动效 08：Ctrl+K 背景虚化、面板弹下来，关掉后复位', async () => {
    const { page, context } = await open();
    await page.keyboard.press('Control+k');
    assert.ok(await page.$eval('#quick-switch', el => el.classList.contains('wb-opening')));
    assert.match(await anim(page, '#quick-switch'), /wbQsBack/);
    assert.match(await anim(page, '#quick-switch .qs-panel'), /wbQsIn/);
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('#quick-switch', el => el.classList.contains('wb-opening')), false);
    await context.close();
  });

  // ── 09 开始页 ──
  await test('动效 09：开始页卡片依次升起，悬停时朝鼠标倾斜、离开复位', async () => {
    const { page, context } = await open();
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.sessionId = null; updateUIState(); });
    const cards = page.locator('.start-can-item');
    assert.match(await cards.nth(0).evaluate(el => getComputedStyle(el).animationName), /wbCardIn/);
    const delay = i => cards.nth(i).evaluate(el => parseFloat(getComputedStyle(el).animationDelay));
    assert.ok(await delay(3) > await delay(0));
    await settle(page, 1200);
    const box = await cards.nth(1).boundingBox();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.2);
    await page.mouse.move(box.x + box.width * 0.92, box.y + box.height * 0.22);
    assert.match(await cards.nth(1).evaluate(el => el.style.transform), /rotate/);
    await page.mouse.move(5, 5);
    assert.equal(await cards.nth(1).evaluate(el => el.style.transform), '');
    await context.close();
  });

  // ── 10 费用数字 ──
  await test('动效 10：费用数字按位滚动，文字内容和可读名字都是新值', async () => {
    const { page, context } = await open();
    await page.evaluate(() => { state.sessionUsage = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.42 }; updateTopbarUsage(); });
    await page.evaluate(() => { state.sessionUsage.cost = 1.57; updateTopbarUsage(); });
    const cost = page.locator('#topbar-cost');
    assert.equal((await cost.textContent()).trim(), '$1.57');
    assert.equal(await cost.locator('.wb-roll').getAttribute('aria-hidden'), 'true');
    assert.equal(await cost.locator('.wb-roll-d').count(), 3, '三位数字各自一列');
    await settle(page, 900);
    assert.deepEqual(await cost.locator('.wb-roll-d').evaluateAll(els => els.map(e => e.style.getPropertyValue('--d'))), ['1', '5', '7']);
    await context.close();
  });

  // ── 11 切换会话 ──
  await test('动效 11：切换会话时旧内容侧滑淡出，新内容滑进来', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '旧会话的问题', clientId: 9010, runId: 'r1' });
    await emit({ type: 'assistant', uuid: 'o1', content: [{ type: 'text', text: '旧会话的回答' }], runId: 'r1' });
    await emit({ type: 'status', status: 'idle', runId: 'r1' });
    await page.evaluate(() => { state.collapsedGroups['D:/ui'] = false; openDrawer(); });
    await settle(page, 300);
    await page.locator('#session-list .session-item[data-session-id="S2"]').dispatchEvent('click');
    assert.equal(await page.locator('.wb-ghost').count(), 1, '旧内容的影子');
    assert.ok(await page.locator('.wb-ghost .message').count() >= 1);
    await emit({ type: 'run_view', runId: 'r2', sessionId: 'S2' });
    await emit({ type: 'history', sessionId: 'S2', runId: 'r2', messages: [
      { type: 'user', uuid: 'n1', message: { role: 'user', content: '新会话' } },
      { type: 'assistant', uuid: 'n2', message: { content: [{ type: 'text', text: '新回答' }] } },
    ] });
    assert.ok(await page.$eval('#messages', el => el.classList.contains('wb-switch-in')));
    await settle(page, 700);
    assert.equal(await page.locator('.wb-ghost').count(), 0, '影子播完就移除');
    await context.close();
  });

  // ── 12 权限 ──
  await test('动效 12：权限请求从底部弹起、周围变暗、允许按钮呼吸', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9011, runId: 'r1' });
    await emit({ type: 'permission_request', requestId: 'p1', toolUseID: 'tu-p1', toolName: 'Bash', input: { command: 'pnpm test' }, runId: 'r1' });
    await page.waitForFunction(() => document.querySelector('#permission-dialog')?.style.display === 'block');
    assert.match(await anim(page, '#permission-dialog .perm-card'), /wbPermUp/);
    assert.match(await anim(page, '#permission-dialog .perm-option[data-action="allow"]'), /wbNudge/);
    // 变暗是盖在对话区上的一层（不能用超大阴影：会被外层裁成一圈黑框）
    assert.equal(await page.locator('.wb-dim').getAttribute('data-on'), 'true');
    const [d, m] = await page.evaluate(() => [document.querySelector('.wb-dim'), document.querySelector('#main')].map(e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); }));
    assert.deepEqual(d, m, '盖住整个内容列，没有一半暗一半亮的硬边');
    const z = await page.evaluate(() => [getComputedStyle(document.querySelector('.wb-dim')).zIndex, getComputedStyle(document.querySelector('#input-area')).zIndex].map(Number));
    assert.ok(z[1] > z[0], '输入区（权限卡片在里面）浮在暗层上面');
    assert.equal(await page.$eval('.wb-dim', el => getComputedStyle(el).pointerEvents), 'none', '不挡滚动和点击');
    assert.equal(await page.$eval('#permission-dialog .perm-card', el => getComputedStyle(el, '::after').content), 'none', '卡片外面没有阴影框');
    await page.evaluate(() => { dom.permissionDialog.style.display = 'none'; });
    await settle(page, 50);
    assert.equal(await page.locator('.wb-dim').getAttribute('data-on'), 'false');
    await context.close();
  });

  await test('权限卡片底部的操作提示是正常中文（原来是乱码）', async () => {
    const { page, context, emit } = await open();
    await emit({ type: 'user_echo', content: '问', clientId: 9013, runId: 'r1' });
    await emit({ type: 'permission_request', requestId: 'p2', toolUseID: 'tu-p2', toolName: 'Bash', input: { command: 'ls' }, runId: 'r1' });
    await page.waitForFunction(() => document.querySelector('#permission-dialog')?.style.display === 'block');
    const hints = await page.evaluate(() => [...document.querySelectorAll('#permission-dialog *')].map(el => getComputedStyle(el, '::after').content).filter(c => c && c !== 'none' && c !== 'normal' && c !== '""'));
    assert.ok(hints.some(c => c.includes('选择') && c.includes('确认')), JSON.stringify(hints));
    assert.ok(hints.every(c => !/[鈫閫纭鐐]/.test(c)), '没有乱码：' + JSON.stringify(hints));
    await context.close();
  });

  // ── 减少动画 ──
  await test('动效：系统开了「减少动画」时不飞、不留影子、不倾斜，数字直接是新值', async () => {
    const { page, context, emit } = await open();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.fill('#user-input', '减少动画');
    await page.locator('#btn-send').click();
    await emit({ type: 'user_echo', content: '减少动画', clientId: 9012, runId: 'r1' });
    assert.equal(await page.locator('.wb-fly').count(), 0);
    assert.equal(await page.locator('.wb-ripple').count(), 0);
    await page.evaluate(() => { state.sessionUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 2.5 }; updateTopbarUsage(); });
    assert.equal(await page.locator('#topbar-cost .wb-roll').count(), 0);
    assert.equal((await page.locator('#topbar-cost').textContent()).trim(), '$2.50');
    await page.evaluate(() => { state.collapsedGroups['D:/ui'] = false; openDrawer(); });
    await page.locator('#session-list .session-item[data-session-id="S2"]').dispatchEvent('click');
    assert.equal(await page.locator('.wb-ghost').count(), 0);
    await context.close();
  });
}
