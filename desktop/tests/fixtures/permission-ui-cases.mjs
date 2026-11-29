// 只向 FakeSocket 注入合成请求；不连接正式服务，不执行工具。
import assert from 'node:assert/strict';
export async function runPermissionUiCases({ test, page, emit, reset }) {
  const permission = (id, extra = {}) => ({ type: 'permission_request', toolUseID: id, toolName: 'Read', title: id, input: {}, ...extra });
  const question = (id, extra = {}) => ({ type: 'question_request', toolUseID: id, questions: [{ question: '合成问题？', options: [{ label: '甲' }, { label: '乙' }] }], ...extra });
  const active = () => page.evaluate(() => askState.active ? askState.data?.toolUseID : permState.data?.toolUseID);
  const sent = type => page.evaluate(type => window.__sent.filter(m => m.type === type), type);
  const check = (name, fn) => test('权限生命周期：' + name, async () => {
    await reset();
    try { await fn(); }
    finally { await page.evaluate(() => { if (typeof clearPromptQueue === 'function') clearPromptQueue(); else hidePermissionDialog(); }); }
  });
  await check('并行普通权限按顺序展示而非覆盖', async () => {
    await emit(permission('first')); await emit(permission('second'));
    assert.equal(await active(), 'first');
    assert.match(await page.locator('#permission-dialog').innerText(), /另有 1 个/);
    await page.locator('.perm-option[data-action="deny"]').click();
    assert.equal(await active(), 'second');
    await page.locator('.perm-option[data-action="allow"]').click();
    assert.deepEqual((await sent('permission_response')).map(m => [m.toolUseID, m.granted]), [['first', false], ['second', true]]);
    assert.equal(await page.locator('#permission-dialog').isVisible(), false);
  });
  await check('问答与权限混合排队且保留已选答案', async () => {
    await emit(question('question-first'));
    await page.locator('.ask-option[data-o="1"]').click();
    await emit(permission('permission-next')); await emit(question('question-last'));
    assert.equal(await active(), 'question-first');
    await page.locator('.ask-submit').click();
    assert.deepEqual((await sent('question_response'))[0].answers, { '合成问题？': '乙' });
    assert.equal(await active(), 'permission-next');
    await page.locator('.perm-option[data-action="deny"]').click();
    assert.equal(await active(), 'question-last');
    await page.locator('.ask-skip').click();
    assert.equal(await page.locator('#permission-dialog').isVisible(), false);
  });
  await check('排队请求超时只删除自己，未知超时不关闭当前卡片', async () => {
    await emit(permission('visible')); await emit(question('queued'));
    await emit({ type: 'question_timeout', toolUseID: 'queued' });
    assert.equal(await active(), 'visible');
    assert.equal(await page.locator('#permission-dialog').isVisible(), true);
    await emit({ type: 'permission_timeout', toolUseID: 'unknown-old' });
    assert.equal(await active(), 'visible');
    assert.equal(await page.locator('#permission-dialog').isVisible(), true);
    await page.locator('.perm-option[data-action="deny"]').click();
    assert.equal(await page.locator('#permission-dialog').isVisible(), false);
  });
  await check('相同 toolUseID 不同 requestId 的迟到关闭不误伤新卡片', async () => {
    await emit(permission('same-tool', { requestId: 'old-request' }));
    await emit({ type: 'permission_closed', toolUseID: 'same-tool', requestId: 'old-request', reason: 'sdk_cancelled' });
    await emit(permission('same-tool', { requestId: 'new-request' }));
    await emit({ type: 'permission_timeout', toolUseID: 'same-tool', requestId: 'old-request' });
    assert.equal(await active(), 'same-tool');
    assert.equal(await page.evaluate(() => permState.data?.requestId), 'new-request');
    assert.equal(await page.locator('#permission-dialog').isVisible(), true);
    assert.doesNotMatch(await page.locator('#messages').innerText(), /权限请求超时/);
  });
  await check('显示回执、回答关联与重复点击只发送一次', async () => {
    const data = permission('ack-tool', { requestId: 'ack-request' });
    await emit(data); await emit(data);
    assert.equal((await sent('prompt_shown')).length, 1);
    assert.equal((await sent('prompt_shown'))[0].requestId, 'ack-request');
    await page.evaluate(() => { const button = document.querySelector('.perm-option[data-action="allow"]'); button.click(); button.click(); });
    assert.equal((await sent('permission_response')).length, 1);
    assert.equal((await sent('permission_response'))[0].requestId, 'ack-request');
    await emit({ type: 'permission_closed', toolUseID: 'ack-tool', requestId: 'ack-request', reason: 'user_allowed' });
    assert.equal(await page.locator('#permission-dialog').isVisible(), false);
  });
  await check('重复点击和双击不能顺手批准下一张权限卡', async () => {
    await emit(permission('double-first', { requestId: 'double-first' }));
    await emit(permission('double-second', { requestId: 'double-second' }));
    await page.evaluate(() => { const button = document.querySelector('.perm-option[data-action="allow"]'); button.click(); button.click(); });
    assert.equal((await sent('permission_response')).length, 1);
    assert.equal(await active(), 'double-second');
    await emit(permission('double-third', { requestId: 'double-third' }));
    await page.locator('.perm-option[data-action="allow"]').dblclick();
    assert.equal((await sent('permission_response')).length, 2);
    assert.equal(await active(), 'double-third');
  });
  await check('问答旧按钮引用不能跳过下一张卡片', async () => {
    await emit(question('skip-first', { requestId: 'skip-first' }));
    await emit(question('skip-second', { requestId: 'skip-second' }));
    await page.evaluate(() => { const button = document.querySelector('.ask-skip'); button.click(); button.click(); });
    assert.equal((await sent('question_response')).length, 1);
    assert.equal(await active(), 'skip-second');
  });
  await check('回答与超时竞态不隐瞒服务器拒绝结果', async () => {
    await emit(permission('race', { requestId: 'race-request' }));
    await page.locator('.perm-option[data-action="allow"]').click();
    await emit({ type: 'permission_timeout', toolUseID: 'race', requestId: 'race-request', shown: true });
    assert.equal(await page.locator('#permission-dialog').isVisible(), false);
    assert.match(await page.locator('#messages').innerText(), /权限请求超时/);
  });
  await check('SDK 取消当前卡片后展示下一个，取消不是超时', async () => {
    await emit(question('cancel-question', { requestId: 'cancel-q' }));
    await emit(permission('after-cancel'));
    await emit({ type: 'question_closed', toolUseID: 'cancel-question', requestId: 'cancel-q', reason: 'sdk_cancelled' });
    assert.equal(await active(), 'after-cancel');
    assert.doesNotMatch(await page.locator('#messages').innerText(), /超时|用户中断/);
  });
  await check('断线、切会话、新轮与 idle 清理卡片，但 done 不清理', async () => {
    for (const boundary of ['done', 'ready', 'replacement', 'idle', 'disconnect']) {
      await emit(permission('boundary-' + boundary)); await emit(question('queued-' + boundary));
      if (boundary === 'disconnect') await page.evaluate(() => window.__socket.close());
      else if (boundary === 'replacement') await emit({ type: 'user_echo', content: '新的合成轮次' });
      else await emit({ type: 'status', status: boundary });
      if (boundary === 'done') {
        assert.equal(await active(), 'boundary-done');
        await emit({ type: 'status', status: 'idle' });
      }
      assert.equal(await page.locator('#permission-dialog').isVisible(), false, boundary);
      assert.equal(await active(), undefined, boundary);
      if (boundary === 'disconnect') await page.waitForFunction(() => window.__socket?.readyState === 1);
    }
  });
  await check('默认拒绝和禁止持久允许的 SDK 标记生效', async () => {
    await emit(permission('safety', { defaultToNo: true, suppressAlwaysAllowRule: true }));
    assert.equal(await page.locator('.perm-option[data-action="persist"]').isVisible(), false);
    assert.equal(await page.locator('.perm-option.selected').getAttribute('data-action'), 'deny');
    await page.locator('#permission-dialog').press('ArrowDown');
    await page.locator('#permission-dialog').press('Enter');
    assert.equal((await sent('permission_response')).length, 0, '安全确认不能用单个 Enter 允许');
    await page.locator('.perm-option[data-action="allow"]').click();
    assert.equal((await sent('permission_response'))[0].granted, true);
    await emit(permission('normal-again'));
    assert.equal(await page.locator('.perm-option[data-action="persist"]').isVisible(), true);
  });
  await check('编辑聊天输入框时 Enter 不误批准权限', async () => {
    await emit(permission('typing'));
    await page.locator('#user-input').focus();
    await page.locator('#user-input').press('Enter');
    assert.equal((await sent('permission_response')).length, 0);
    assert.equal(await active(), 'typing');
  });
}
