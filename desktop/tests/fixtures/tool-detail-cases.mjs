// 工具详情：不同工具显示成看得懂的样子。只注入合成消息，不执行工具。
import assert from 'node:assert/strict';
export async function runToolDetailCases({ test, page, emit, screenshotPath }) {
  let n = 0;
  const firstLine = { position: { x: 12, y: 12 } };
  async function show(name, input, result, { error = false } = {}) {
    const id = 'dt' + ++n;
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = true; }); // 每个用例只看一行，且任务运行中
    await emit({ type: 'assistant', uuid: 'dtu' + n, content: [{ type: 'tool_use', id, name, input }], runId: 'r1' });
    if (result !== undefined) await emit({ type: 'tool_result', tool_use_id: id, content: result, is_error: error, runId: 'r1' });
    const row = page.locator(`[data-id="${id}"]`);
    await row.waitFor();
    await row.click(firstLine);
    return row.locator('.tool-detail');
  }
  const lines = (detail, cls) => detail.locator('.td-line.' + cls).allInnerTexts();

  await test('修改文件显示红绿对比，不显示原始 JSON', async () => {
    const d = await show('Edit', { file_path: 'D:/a/app.js', old_string: '第一行\n旧的\n第三行', new_string: '第一行\n新的\n第三行' }, 'ok');
    const text = await d.innerText();
    assert.match(text, /D:\/a\/app\.js/);
    assert.doesNotMatch(text, /old_string|new_string|\{/);
    assert.deepEqual(await lines(d, 'del'), ['旧的']);
    assert.deepEqual(await lines(d, 'add'), ['新的']);
    assert.deepEqual(await lines(d, 'ctx'), ['第一行', '第三行']);
    const c = await d.locator('.td-line.del').first().evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).whiteSpace]);
    assert.notEqual(c[0], 'rgba(0, 0, 0, 0)', '删除行有底色');
  });
  await test('上下文只留两行，改动处不会被淹没', async () => {
    const same = Array.from({ length: 40 }, (_, i) => 'L' + i).join('\n');
    const d = await show('Edit', { file_path: 'x', old_string: same + '\n旧\n' + same, new_string: same + '\n新\n' + same });
    assert.deepEqual(await lines(d, 'del'), ['旧']);
    assert.equal((await lines(d, 'ctx')).length, 4);
  });
  await test('批量修改每处都显示', async () => {
    const d = await show('MultiEdit', { file_path: 'x', edits: [{ old_string: 'a1', new_string: 'b1' }, { old_string: 'a2', new_string: 'b2' }] });
    assert.deepEqual(await lines(d, 'del'), ['a1', 'a2']);
    assert.deepEqual(await lines(d, 'add'), ['b1', 'b2']);
  });
  await test('写入文件显示为新增内容', async () => {
    const d = await show('Write', { file_path: 'D:/n.txt', content: '甲\n乙' }, 'ok');
    assert.match(await d.innerText(), /D:\/n\.txt/);
    assert.deepEqual(await lines(d, 'add'), ['甲', '乙']);
    assert.deepEqual(await lines(d, 'del'), []);
  });
  await test('运行命令显示命令和输出', async () => {
    for (const name of ['Bash', 'PowerShell']) {
      const d = await show(name, { command: 'npm test', description: '跑测试' }, '3 passed');
      const text = await d.innerText();
      assert.match(text, /\$ npm test/); assert.match(text, /输出/); assert.match(text, /3 passed/);
      assert.match(text, /跑测试/);
      assert.doesNotMatch(text, /"command"/);
    }
  });
  await test('失败的命令把结果标成错误', async () => {
    const d = await show('Bash', { command: 'boom' }, 'not found', { error: true });
    const text = await d.innerText();
    assert.match(text, /错误/); assert.match(text, /not found/); assert.doesNotMatch(text, /输出/);
  });
  await test('读文件显示路径、行范围和内容', async () => {
    const d = await show('Read', { file_path: 'D:/r.txt', offset: 10, limit: 20 }, '内容片段');
    const text = await d.innerText();
    assert.match(text, /D:\/r\.txt/); assert.match(text, /第 10 行起，共 20 行/); assert.match(text, /内容片段/);
    assert.doesNotMatch(text, /"file_path"/);
  });
  await test('搜索显示关键词和结果', async () => {
    const d = await show('Grep', { pattern: 'foo.*bar', path: 'D:/src' }, 'a.js:1');
    const text = await d.innerText();
    assert.match(text, /foo\.\*bar/); assert.match(text, /D:\/src/); assert.match(text, /a\.js:1/);
  });
  await test('其它工具显示成键值，嵌套内容才用 JSON', async () => {
    const d = await show('mcp__github__get_file', { owner: 'o', repo: 'r', options: { a: 1 } }, 'ok');
    const text = await d.innerText();
    assert.match(text, /owner\s*o/); assert.match(text, /repo\s*r/); assert.match(text, /"a": 1/);
    assert.doesNotMatch(text, /"owner"/);
  });
  await test('命令和结果里的 HTML 不会被执行', async () => {
    const evil = '<img src=x onerror="window.__xss=1">';
    const d = await show('Bash', { command: evil }, evil);
    assert.equal(await d.locator('img').count(), 0);
    assert.match(await d.innerText(), /<img src=x/);
    const e = await show('Edit', { file_path: evil, old_string: evil, new_string: evil + 'x' });
    assert.equal(await e.locator('img').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
  });
  await test('超长内容被截断并说明', async () => {
    const d = await show('Bash', { command: 'x' }, 'y'.repeat(100000));
    assert.match(await d.innerText(), /内容过长，已截断/);
    const big = Array.from({ length: 2000 }, (_, i) => 'N' + i).join('\n');
    const e = await show('Write', { file_path: 'x', content: big });
    assert.ok((await lines(e, 'add')).length <= 300);
    assert.match(await e.innerText(), /其余 1700 行未显示/);
  });
  await test('没有输出的命令不留空白区块', async () => {
    const d = await show('Bash', { command: 'true' }, '');
    assert.doesNotMatch(await d.innerText(), /输出/);
  });
  if (screenshotPath) {
    await page.evaluate(() => { dom.messages.innerHTML = ''; state.turnActive = true; });
    await emit({ type: 'assistant', uuid: 'sh1', content: [{ type: 'tool_use', id: 'sh-edit', name: 'Edit', input: { file_path: 'D:/ccgadesktop/server/frontend/app.js', old_string: 'function a() {\n  return 1;\n}', new_string: 'function a() {\n  return 2;\n}' } }], runId: 'r1' });
    await emit({ type: 'tool_result', tool_use_id: 'sh-edit', content: 'The file has been updated.', runId: 'r1' });
    await emit({ type: 'assistant', uuid: 'sh2', content: [{ type: 'tool_use', id: 'sh-bash', name: 'Bash', input: { command: 'npm test', description: '跑全部测试' } }], runId: 'r1' });
    await emit({ type: 'tool_result', tool_use_id: 'sh-bash', content: '71 passed, 0 failed', runId: 'r1' });
    await page.locator('[data-id="sh-edit"]').click(firstLine);
    await page.locator('[data-id="sh-bash"]').click(firstLine);
    await page.mouse.move(1500, 900);
    await page.waitForTimeout(500);
    await page.screenshot({ path: screenshotPath, clip: { x: 0, y: 0, width: 900, height: 520 } });
  }
  await test('input 缺字段也不报错', async () => {
    const d = await show('Edit', {});
    await d.waitFor({ state: 'attached' });
    const e = await show('Read', { file_path: null });
    await e.waitFor({ state: 'attached' });
  });
}
