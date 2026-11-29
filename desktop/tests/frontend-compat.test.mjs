// 隔离浏览器验收：真实 frontend 文件 + 内存 WebSocket；不导入后端、不读凭据、不调用模型。
// 用法：PLAYWRIGHT_CORE_PATH=<playwright-core 路径> node tests/frontend-compat.test.mjs
// 可选 CCGADESKTOP_SERVER / UI_AUDIT_DIR / UI_BROWSER_PATH / UI_CATALOG_PATH（已录制 SDK 目录 JSON）。
// 截图、临时浏览器目录全部在 D 盘；目录回放不重新运行 SDK。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, extname, sep, join } from 'node:path';
import { runPermissionUiCases } from './fixtures/permission-ui-cases.mjs';
import { runBackgroundUiCases } from './fixtures/background-ui-cases.mjs';
import { installThinkingClock, runThinkingUiCases } from './fixtures/thinking-ui-cases.mjs';

const require = createRequire(import.meta.url);
const root = resolve(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server', 'frontend');
const output = process.env.UI_AUDIT_DIR || 'D:/tmp/ccgadesktop-ui-audit-20261003/evidence';
await mkdir(output, { recursive: true });
await mkdir(join(output, 'browser-tmp'), { recursive: true });
process.env.TEMP = process.env.TMP = join(output, 'browser-tmp');
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  const path = resolve(root, '.' + (new URL(req.url, 'http://localhost').pathname === '/' ? '/index.html' : decodeURIComponent(new URL(req.url, 'http://localhost').pathname)));
  if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
  try { const body = await readFile(path); res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(body); }
  catch { if (!res.headersSent) res.writeHead(404); res.end(); }
});
let realWebSockets = 0;
server.on('upgrade', (_req, socket) => { realWebSockets++; socket.destroy(); });
await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
const origin = `http://127.0.0.1:${server.address().port}`;
const results = [], pageErrors = [], externalRequests = [];
let browser;
async function test(name, fn) {
  try { await fn(); results.push({ name, passed: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, passed: false, error: e.message }); console.error('FAIL ' + name + ': ' + e.message); }
}
try {
  browser = await chromium.launch({ headless: true, ...(process.env.UI_BROWSER_PATH ? { executablePath: process.env.UI_BROWSER_PATH } : { channel: 'msedge' }) });
  async function makePage({ saved, config, blockedStorage = false, fetchFail = false, fakeClock = false, reducedMotion } = {}) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, ...(reducedMotion ? { reducedMotion } : {}) });
    if (fakeClock) await context.addInitScript(installThinkingClock);
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { externalRequests.push(url.origin); return route.abort(); }
      if (url.pathname === '/rb-themes.json') {
        if (fetchFail) return route.fulfill({ status: 503, body: '{}' });
        if (config !== undefined) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(config) });
      }
      await route.continue();
    });
    await context.addInitScript(({ saved, blockedStorage }) => {
      if (saved) localStorage.setItem('ccgadesktop-rb-theme', saved);
      if (blockedStorage) for (const method of ['getItem', 'setItem', 'removeItem']) Storage.prototype[method] = () => { throw new DOMException('test blocked storage', 'SecurityError'); };
      window.__sent = [];
      class FakeSocket {
        static OPEN = 1; static CONNECTING = 0;
        constructor() { this.readyState = 0; window.__socket = this; setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0); }
        send(raw) {
          const data = JSON.parse(raw); window.__sent.push(data);
          if (data.type === 'get_sessions') this.emit({ type: 'session_list', groups: [] });
        }
        emit(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
        close() { this.readyState = 3; this.onclose?.({}); }
      }
      window.WebSocket = FakeSocket;
    }, { saved, blockedStorage });
    const page = await context.newPage();
    page.on('pageerror', e => pageErrors.push(e.message));
    await page.goto(origin);
    await page.waitForFunction(() => window.__socket?.readyState === 1 && document.querySelector('.rb-theme-card.active'));
    return page;
  }
  const page = await makePage();
  const emit = data => page.evaluate(data => window.__socket.emit(data), data);
  const reset = async () => {
    await page.evaluate(() => {
      dom.messages.innerHTML = ''; state.messageQueue = []; state.inflight.clear(); state.queuePaused = false;
      state.turnActive = false; state.turnFailed = false; state.isThinking = false;
      displayedResultErrors.clear(); resetTaskState(); renderQueue(); window.__sent.length = 0;
    });
    await emit({ type: 'status', status: 'ready', cwd: 'D:/isolated-ui', sessionId: 'ui-test' });
  };
  const start = async () => { await reset(); await emit({ type: 'user_echo', content: '合成回放，不调用模型' }); await emit({ type: 'status', status: 'thinking' }); };
  await test('字符串 assistant 与历史消息可见', async () => {
    await reset();
    await emit({ type: 'assistant', content: 'STRING_OUTPUT_VISIBLE' });
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('STRING_OUTPUT_VISIBLE'));
    await emit({ type: 'history', messages: [{ type: 'assistant', message: { content: 'HISTORY_STRING_VISIBLE' } }] });
    assert.match(await page.locator('#messages').innerText(), /HISTORY_STRING_VISIBLE/);
  });
  for (const subtype of ['error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries', 'success', 'error']) {
    await test('错误卡片与工具失败：' + subtype, async () => {
      await start();
      await emit({ type: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'SyntheticRead', input: {} }] });
      assert.equal(await page.locator('.tool-complete').count(), 0);
      await emit({ type: 'result', subtype, is_error: subtype === 'success', errors: ['唯一诊断', ' 唯一诊断 '], result: '唯一诊断', terminal_reason: 'model_error', uuid: subtype, session_id: 'ui-test' });
      assert.equal(await page.locator('.tool-error').count(), 1);
      assert.equal(await page.locator('.tool-complete').count(), 0);
      assert.equal(await page.evaluate(() => state.turnActive), true);
      assert.equal((await page.locator('#messages').innerText()).match(/唯一诊断/g)?.length, 1);
    });
  }
  await test('错误 UUID 去重且不吞无 ID 的独立错误', async () => {
    await reset();
    const err = { type: 'result', subtype: 'error_max_turns', errors: ['DUPLICATE_MARK'], session_id: 'ui-test', uuid: 'same-id' };
    await emit(err); await emit(err); await emit({ type: 'error', message: 'DUPLICATE_MARK', session_id: 'ui-test', uuid: 'same-id' });
    await emit({ ...err, uuid: 'other-id' });
    await emit({ ...err, uuid: undefined, errors: ['NO_ID_FIRST'] });
    await emit({ ...err, uuid: undefined, errors: ['NO_ID_SECOND'] });
    const text = await page.locator('#messages').innerText();
    assert.equal(text.match(/DUPLICATE_MARK/g)?.length, 2);
    assert.match(text, /NO_ID_FIRST/); assert.match(text, /NO_ID_SECOND/);
    await page.evaluate(() => { for (let i = 0; i < 240; i++) appendCorrelatedError({ uuid: 'bounded-' + i }, 'bounded'); });
    assert.equal(await page.evaluate(() => displayedResultErrors.size), 200);
  });
  await test('错误后收尾期间新入队保持暂停，手动继续才发送', async () => {
    await start();
    await emit({ type: 'result', subtype: 'error_max_turns', errors: ['失败'] });
    await emit({ type: 'status', status: 'done' });
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '晚入队' }));
    await emit({ type: 'status', status: 'idle' });
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 0);
    assert.equal(await page.locator('#message-queue.paused').count(), 1);
    await page.locator('.mq-resume').click();
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 1);
  });
  await test('收尾时点击继续发送有效；后续新错误仍再次暂停', async () => {
    await start();
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '明确继续' }));
    await emit({ type: 'result', subtype: 'error_max_turns', errors: ['首次失败'] });
    await page.locator('.mq-resume').click();
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 0);
    await emit({ type: 'status', status: 'idle' });
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 1);
    await start();
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '再次失败时不发' }));
    await emit({ type: 'result', subtype: 'error_max_turns', errors: ['首次失败'] });
    await page.locator('.mq-resume').click();
    await emit({ type: 'result', subtype: 'error_during_execution', errors: ['新的失败'] });
    await emit({ type: 'status', status: 'idle' });
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 0);
    assert.equal(await page.locator('#message-queue.paused').count(), 1);
  });
  for (const status of ['error', 'cancelled']) await test('无 result 的工具收尾：' + status + ' 不转圈或被下一轮染绿', async () => {
    await start();
    await emit({ type: 'assistant', content: [{ type: 'tool_use', id: 'unterminated', name: 'SyntheticRead' }] });
    if (status === 'error') await emit({ type: 'error', message: '迭代器异常合成测试' });
    await emit({ type: 'status', status }); await emit({ type: 'status', status: 'idle' });
    assert.equal(await page.locator('[data-id="unterminated"] .tool-spinner').count(), 0);
    assert.equal(await page.locator('[data-id="unterminated"].tool-error').count(), 1);
    await emit({ type: 'user_echo', content: '下一轮' }); await emit({ type: 'result', subtype: 'success' });
    assert.equal(await page.locator('[data-id="unterminated"].tool-complete').count(), 0);
  });
  await test('替换轮次、ready、裸 idle 和重连均不遗留工具转圈', async () => {
    for (const boundary of ['replacement', 'ready', 'idle', 'reconnect']) {
      await start();
      await emit({ type: 'assistant', content: [{ type: 'tool_use', id: 'boundary-tool', name: 'SyntheticRead' }] });
      if (boundary === 'replacement') await emit({ type: 'user_echo', content: '立即发送的新轮次' });
      else if (boundary === 'reconnect') {
        await page.evaluate(() => window.__socket.close());
        await page.waitForFunction(() => window.__socket?.readyState === 1 && !state.turnActive);
      } else await emit({ type: 'status', status: boundary });
      assert.equal(await page.locator('[data-id="boundary-tool"] .tool-spinner').count(), 0, boundary);
      assert.equal(await page.locator('[data-id="boundary-tool"].tool-error').count(), 1, boundary);
      await emit({ type: 'result', subtype: 'success' });
      assert.equal(await page.locator('[data-id="boundary-tool"].tool-complete').count(), 0, boundary);
    }
  });
  await test('中途 result/done 不释放队列，唯一 idle 才发送', async () => {
    await start();
    await page.evaluate(() => submitUserInput({ type: 'user_input', content: '正常队列' }));
    await emit({ type: 'result', subtype: 'success' }); await emit({ type: 'status', status: 'done' });
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 0);
    await emit({ type: 'status', status: 'idle' });
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').length), 1);
  });
  await test('工具输入结束不算完成；final/progress/result 共用同一卡片', async () => {
    await start();
    await emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'stream-id', name: 'SyntheticRead' } } });
    await emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    assert.equal(await page.locator('.tool-complete').count(), 0);
    await emit({ type: 'assistant', content: [{ type: 'tool_use', id: 'stream-id', name: 'SyntheticRead' }] });
    await emit({ type: 'tool_progress', tool_use_id: 'stream-id', tool_name: 'SyntheticRead' });
    assert.equal(await page.locator('[data-id="stream-id"]').count(), 1);
    await emit({ type: 'tool_result', tool_use_id: 'stream-id', is_error: true });
    await emit({ type: 'tool_progress', tool_use_id: 'stream-id', elapsed_time_seconds: 2 });
    await emit({ type: 'result', subtype: 'success' });
    assert.equal(await page.locator('[data-id="stream-id"].tool-error').count(), 1);
    assert.equal(await page.locator('[data-id="stream-id"] .tool-spinner').count(), 0);
  });
  await test('命令 DTO 描述/参数、菜单热更新、空快照', async () => {
    await reset(); await emit({ type: 'cmds_list', commands: ['old'] });
    await page.locator('#btn-cmds').click();
    await emit({ type: 'cmds_list', commands: [{ name: '/new-command', description: '新命令说明', argumentHint: '<file>', aliases: ['alias'] }] });
    assert.equal(await page.locator('.cmds-dropdown-item').count(), 1);
    assert.match(await page.locator('#cmds-list').innerText(), /\/new-command/);
    assert.match(await page.locator('#cmds-list').innerText(), /新命令说明 · <file>/);
    await page.locator('.cmds-dropdown-item').click();
    assert.equal(await page.evaluate(() => window.__sent.find(m => m.type === 'user_input')?.content), '/new-command');
    // The production popup closes with a short CSS/JS transition. Wait for the
    // real close/open lifecycle before asserting that a live empty snapshot
    // clears its children; do not bypass it with DOM mutation or a wait-for-timeout.
    await page.locator('#cmds-dropdown').waitFor({ state: 'hidden' });
    await page.locator('#btn-cmds').click();
    await page.locator('#cmds-dropdown').waitFor({ state: 'visible' });
    await emit({ type: 'system', subtype: 'commands_changed', commands: [] });
    await page.locator('.cmds-dropdown-item').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.cmds-dropdown-item').count(), 0);
    assert.match(await page.locator('#cmds-dropdown').innerText(), /暂无可用命令/);
    await page.locator('#btn-cmds').click();
  });
  await test('Skills 动态替换和空目录清除', async () => {
    await emit({ type: 'skills_list', skills: [{ name: 'new-skill', description: '新技能说明' }] });
    await page.locator('#btn-skills').click();
    assert.match(await page.locator('#skills-dropdown').innerText(), /new-skill/);
    await emit({ type: 'skills_list', skills: [] });
    assert.doesNotMatch(await page.locator('#skills-dropdown').innerText(), /new-skill/);
    await page.locator('#btn-skills').click();
  });
  if (process.env.UI_CATALOG_PATH) await test('新版录制目录：28 命令 / 16 Skills 可见，新增项点击仅发假消息', async () => {
    const catalog = JSON.parse(await readFile(process.env.UI_CATALOG_PATH, 'utf8'));
    assert.equal(catalog.commands.length, 28); assert.equal(catalog.skills.length, 16);
    await reset();
    await emit({ type: 'cmds_list', commands: catalog.commands });
    await emit({ type: 'skills_list', skills: catalog.skills });
    await page.locator('#btn-cmds').click();
    assert.deepEqual((await page.locator('.cmds-dropdown-name').allTextContents()).sort(), catalog.commands.map(c => '/' + c.name).sort());
    for (const name of ['auto-mode-setup', 'autocompact', 'output-style', 'focus', 'reload-plugins', 'list-agents']) {
      assert.equal(await page.locator('.cmds-dropdown-name').filter({ hasText: new RegExp('^/' + name + '$') }).count(), 1);
    }
    const focus = page.locator('.cmds-dropdown-item').filter({ has: page.locator('.cmds-dropdown-name', { hasText: /^\/focus$/ }) });
    assert.match(await focus.innerText(), /\[on\|off\]/);
    await focus.click();
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').at(-1)?.content), '/focus');
    await reset();
    await page.locator('#btn-skills').click();
    assert.deepEqual((await page.locator('.skills-dropdown-name').allTextContents()).sort(), catalog.skills.map(s => s.name).sort());
    assert.equal(await page.locator('.skills-dropdown-name').filter({ hasText: /^plugin-authoring$/ }).count(), 1);
    await page.locator('.skills-dropdown-item').filter({ has: page.locator('.skills-dropdown-name', { hasText: /^workflow-authoring$/ }) }).click();
    assert.equal(await page.locator('.skill-chip-name').innerText(), 'workflow-authoring');
    await page.locator('#user-input').fill('仅验证选择后的发送内容');
    await page.locator('#btn-send').click();
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'user_input').at(-1)?.content), '/workflow-authoring 仅验证选择后的发送内容');
    assert.equal(await page.locator('.skill-chip').count(), 0);
  });
  await test('权限卡风险/命令转义及拒绝、单次允许、持久允许 payload', async () => {
    await reset();
    for (const [action, expected] of [
      ['deny', { granted: false }], ['allow', { granted: true }], ['persist', { granted: true, persistent: true, toolName: 'Bash' }],
    ]) {
      const toolUseID = 'permission-' + action;
      await emit({ type: 'permission_request', toolUseID, toolName: 'Bash', description: '隔离权限验收，不执行命令', input: { command: '<img src=x onerror=alert(1)> & synthetic-only' }, decisionReason: 'This command requires approval' });
      assert.ok(await page.locator('#permission-dialog').isVisible());
      assert.equal(await page.locator('.perm-risk-high').count(), 1);
      assert.equal(await page.locator('.perm-command').innerText(), '<img src=x onerror=alert(1)> & synthetic-only');
      assert.equal(await page.locator('.perm-command img').count(), 0);
      assert.match(await page.locator('#perm-body').innerText(), /此命令需要授权/);
      await page.locator('.perm-option[data-action="' + action + '"]').click();
      assert.deepEqual(await page.evaluate(() => window.__sent.filter(m => m.type === 'permission_response').at(-1)), { type: 'permission_response', toolUseID, ...expected });
      assert.equal(await page.locator('#permission-dialog').isVisible(), false);
    }
  });
  await test('问答卡单选/多选/自由输入/跳过及权限卡恢复', async () => {
    await reset();
    const questions = [
      { header: '单选', question: '选哪一种？', multiSelect: false, options: [{ label: '甲', description: '甲说明', preview: '<b>预览按文本显示</b>' }, { label: '乙', description: '乙说明' }] },
      { header: '多选', question: '启用哪些？', multiSelect: true, options: [{ label: '一', description: '第一项' }, { label: '二', description: '第二项' }] },
    ];
    await emit({ type: 'question_request', toolUseID: 'question-submit', questions });
    await page.locator('.ask-submit').click();
    assert.equal(await page.evaluate(() => window.__sent.filter(m => m.type === 'question_response').length), 0);
    assert.match(await page.locator('.ask-hint').innerText(), /请先选择或输入答案/);
    assert.equal(await page.locator('.ask-preview').innerText(), '<b>预览按文本显示</b>');
    assert.equal(await page.locator('.ask-preview b').count(), 0);
    await page.locator('.ask-option[data-q="0"][data-o="1"]').click();
    await page.locator('.ask-option[data-q="1"][data-o="0"]').click();
    await page.locator('.ask-option[data-q="1"][data-o="1"]').click();
    await page.locator('.ask-submit').click();
    assert.deepEqual(await page.evaluate(() => window.__sent.filter(m => m.type === 'question_response').at(-1)), { type: 'question_response', toolUseID: 'question-submit', answers: { '选哪一种？': '乙', '启用哪些？': '一, 二' } });
    await emit({ type: 'question_request', toolUseID: 'question-free', questions: [questions[0]] });
    await page.locator('.ask-option[data-o="0"]').click();
    await page.locator('.ask-other-input').fill('自定义答案');
    await page.locator('.ask-other-input').press('Enter');
    await page.locator('.ask-submit').click();
    assert.deepEqual(await page.evaluate(() => window.__sent.filter(m => m.type === 'question_response').at(-1).answers), { '选哪一种？': '自定义答案' });
    await emit({ type: 'question_request', toolUseID: 'question-skip', questions: [questions[0]] });
    await page.locator('.ask-skip').click();
    assert.deepEqual(await page.evaluate(() => window.__sent.filter(m => m.type === 'question_response').at(-1)), { type: 'question_response', toolUseID: 'question-skip', cancelled: true });
    await emit({ type: 'permission_request', toolUseID: 'permission-restored', toolName: 'Read', input: { file_path: 'D:/synthetic-only.txt' } });
    assert.ok(await page.locator('#perm-options').isVisible());
    assert.equal(await page.locator('.ask-questions').count(), 0);
    await page.locator('.perm-option[data-action="deny"]').click();
  });
  await runPermissionUiCases({ test, page, emit, reset });
  await runBackgroundUiCases({ test, page, emit, reset });
  await test('后台任务快照权威、ambient 过滤、乱序不复活', async () => {
    await start();
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'edge', description: '旧事件任务' });
    await emit({ type: 'task_event', subtype: 'background_tasks_changed', tasks: [{ task_id: 'snapshot', description: '权威快照任务' }, { task_id: 'ambient', description: '环境任务', ambient: true }] });
    await emit({ type: 'task_event', subtype: 'task_notification', task_id: 'snapshot' });
    assert.match(await page.locator('#task-status').innerText(), /权威快照任务/);
    assert.doesNotMatch(await page.locator('#task-status').innerText(), /旧事件任务|环境任务/);
    await emit({ type: 'task_event', subtype: 'background_tasks_changed', tasks: [] });
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'snapshot', description: '迟到任务' });
    assert.equal(await page.locator('#task-status').isVisible(), false);
    await emit({ type: 'user_echo', content: '同会话新轮次' });
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'legacy', description: '旧协议任务' });
    assert.equal(await page.locator('#task-status').isVisible(), true);
    await emit({ type: 'status', status: 'done' }); await emit({ type: 'status', status: 'idle' });
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'late-idle', description: '结束后迟到' });
    assert.equal(await page.locator('#task-status').isVisible(), false);
    await emit({ type: 'user_echo', content: '再开始' });
    await emit({ type: 'task_event', subtype: 'background_tasks_changed', session_id: 'other-session', tasks: [{ task_id: 'other', description: '其他会话' }] });
    assert.equal(await page.locator('#task-status').isVisible(), false);
  });
  await test('换会话和断线重连清理后台任务/思考状态', async () => {
    await start();
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'old', description: '换会话前任务' });
    await emit({ type: 'session_info', sessionId: 'new-ui-session' });
    assert.equal(await page.locator('#task-status').isVisible(), false);
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'old', session_id: 'ui-test' });
    assert.equal(await page.locator('#task-status').isVisible(), false);
    await emit({ type: 'task_event', subtype: 'task_started', task_id: 'new', description: '重连前任务' });
    await page.evaluate(() => window.__socket.close());
    await page.waitForFunction(() => window.__socket?.readyState === 1 && !state.turnActive && !state.isThinking);
    assert.equal(await page.locator('#task-status').isVisible(), false);
  });
  await test('重连后把本地权限模式推回服务端', async () => {
    await reset();
    await page.locator('#btn-perm').click();
    await page.locator('#perm-mode-list .model-item', { hasText: '允许所有' }).click();
    assert.deepEqual(await page.evaluate(() => window.__sent.filter(m => m.type === 'permission_mode_set').at(-1)), { type: 'permission_mode_set', mode: 'bypassPermissions' });
    const before = await page.evaluate(() => window.__sent.filter(m => m.type === 'permission_mode_set').length);
    await page.evaluate(() => window.__socket.close());
    await page.waitForFunction(n => window.__socket?.readyState === 1 && window.__sent.filter(m => m.type === 'permission_mode_set').length > n, before, { timeout: 10000 });
    assert.deepEqual(await page.evaluate(() => window.__sent.filter(m => m.type === 'permission_mode_set').at(-1)), { type: 'permission_mode_set', mode: 'bypassPermissions' });
    await page.locator('#btn-perm').click();
    await page.locator('#perm-mode-list .model-item', { hasText: '默认' }).click();
    await page.evaluate(() => localStorage.removeItem('ccgadesktop-permission-mode'));
  });
  await test('Markdown 表格、代码 token 和 Mermaid 实际渲染', async () => {
    await reset();
    await page.evaluate(() => { sawStreamText = true; });
    await emit({ type: 'assistant', content: '# 验收\n\n| 项目 | 结果 |\n| --- | --- |\n| Markdown | 正常 |\n\n```javascript\nconst answer = 42;\nconsole.log(answer);\n```\n\n```mermaid\ngraph LR\n  A[消息] --> B[页面]\n```' });
    await page.waitForSelector('.mermaid-svg svg');
    assert.ok(await page.locator('pre code.hljs .hljs-keyword').count() > 0);
    assert.equal(await page.locator('#messages table').count(), 1);
    await page.evaluate(async () => { await Promise.all(document.querySelector('#messages').getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))); });
    assert.equal(await page.locator('.message.claude').evaluate(el => getComputedStyle(el).opacity), '1');
    await page.screenshot({ path: join(output, 'frontend-markdown.png'), animations: 'disabled' });
  });
  await test('四套主题逐一点击：背景资源可解码、模式正确且保存选择', async () => {
    const config = JSON.parse(await readFile(join(root, 'rb-themes.json'), 'utf8'));
    for (const theme of config.themes) {
      if (!(await page.locator('#rb-theme-panel').evaluate(el => el.classList.contains('open')))) await page.locator('#btn-rb-theme').click();
      await page.locator('[data-theme-id="' + theme.id + '"]').click();
      assert.equal(await page.locator('.rb-theme-card.active').getAttribute('data-theme-id'), theme.id);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme.mode);
      assert.equal(await page.evaluate(() => localStorage.getItem('ccgadesktop-rb-theme')), theme.id);
      assert.ok((await page.evaluate(() => document.documentElement.style.getPropertyValue('--rb-bg-image'))).includes(theme.image));
      const image = await page.evaluate(async src => {
        const img = new Image(); img.src = src;
        await img.decode(); return { width: img.naturalWidth, height: img.naturalHeight };
      }, theme.image);
      assert.ok(image.width > 0 && image.height > 0, theme.id);
      await page.screenshot({ path: join(output, 'theme-' + theme.id + '.png'), animations: 'disabled' });
    }
    if (await page.locator('#rb-theme-panel').evaluate(el => el.classList.contains('open'))) await page.locator('#btn-rb-theme').click();
  });
  await test('主题实际点击切换，刷新后保留浅色垂钓主题', async () => {
    await page.locator('#btn-rb-theme').click();
    await page.locator('[data-theme-id="diaoyu"]').click();
    await page.reload();
    await page.waitForSelector('[data-theme-id="diaoyu"].active', { state: 'attached' });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    assert.match(await page.evaluate(() => document.documentElement.style.getPropertyValue('--rb-bg-image')), /diaoyu/);
  });
  for (const [name, options, expected] of [
    ['失效 saved ID 回退配置', { saved: 'missing' }, '100ly'],
    ['saved/config 均失效回退首项', { saved: 'missing', config: { active: 'missing', themes: [{ id: 'first', mode: 'dark', primary: '#112233', accent: '#334455' }] } }, 'first'],
    ['空目录回退内置并保留选择', { saved: 'diaoyu', config: { themes: [] } }, 'diaoyu'],
    ['主题请求失败仍保留有效选择', { saved: 'diaoyu', fetchFail: true }, 'diaoyu'],
    ['storage 抛错不阻断页面', { blockedStorage: true }, '100ly'],
  ]) await test(name, async () => {
    const p = await makePage(options);
    try { assert.equal(await p.locator('.rb-theme-card.active').getAttribute('data-theme-id'), expected); }
    finally { await p.context().close(); }
  });
  // Capture the exact production bridge CSS through its public attachBridge API.
  const bridge = require('../src/bridge/ui-bridge.js');
  let panelCss;
  const events = {};
  bridge.attachBridge({ webContents: {
    on: (name, fn) => { events[name] = fn; }, isDestroyed: () => false,
    insertCSS: async (css, opts) => { assert.equal(opts.cssOrigin, 'user'); panelCss = css; }, executeJavaScript: async () => {},
  } }, () => 0);
  events['dom-ready']();
  await page.addStyleTag({ content: panelCss });
  for (const [width, panelWidth] of [[1440, 0], [1440, 700], [1000, 500], [760, 380], [640, 320]]) {
    await test(`原生面板让位 CSS 与点击：${width}/${panelWidth}`, async () => {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(w => { document.documentElement.style.setProperty('--native-panel-w', w + 'px'); document.querySelector('#rb-theme-panel').classList.add('open'); }, panelWidth);
      await page.waitForFunction(() => getComputedStyle(document.querySelector('#rb-theme-panel')).opacity === '1');
      const box = await page.locator('#rb-theme-panel').boundingBox();
      assert.ok(box.x >= -1 && box.x + box.width <= width - panelWidth + 1, JSON.stringify(box));
      await page.locator('[data-theme-id="xueling"]').click({ timeout: 3000 });
      assert.equal(await page.locator('.rb-theme-card.active').getAttribute('data-theme-id'), 'xueling');
      const toolbar = await page.locator('#composer-toolbar').evaluate(el => ({ client: el.clientWidth, scroll: el.scrollWidth, buttons: [...el.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0).map(b => getComputedStyle(b).whiteSpace) }));
      assert.ok(toolbar.scroll <= toolbar.client + 1, JSON.stringify(toolbar));
      assert.ok(toolbar.buttons.every(value => value === 'nowrap'));
      await page.locator('#btn-cmds').click({ timeout: 3000 });
      assert.ok(await page.locator('#cmds-dropdown').isVisible());
      await page.locator('#btn-cmds').click();
    });
  }
  for (const zoom of [0.8, 1.25, 1.5]) await test('缩放等效 CSS 像素布局：' + zoom, async () => {
    // Electron converts DIP / zoom before setting the CSS variable. This checks
    // that contract, not the native WebContentsView compositor itself.
    const width = Math.round(1440 / zoom), panelWidth = Math.round(700 / zoom);
    await page.setViewportSize({ width, height: Math.round(1000 / zoom) });
    await page.evaluate(w => { document.documentElement.style.setProperty('--native-panel-w', w + 'px'); document.querySelector('#rb-theme-panel').classList.add('open'); }, panelWidth);
    const box = await page.locator('#rb-theme-panel').boundingBox();
    assert.ok(box.x >= -1 && box.x + box.width <= width - panelWidth + 1);
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => { document.documentElement.style.setProperty('--native-panel-w', '700px'); document.querySelector('#rb-theme-panel').classList.add('open'); });
  await page.screenshot({ path: join(output, 'frontend-theme-panel.png'), animations: 'disabled' });
  await runThinkingUiCases({ test, makePage, output });
  await test('无真实 WebSocket、无外部请求、无未捕获 JS 异常', async () => {
    assert.equal(realWebSockets, 0); assert.deepEqual(externalRequests, []); assert.deepEqual(pageErrors, []);
  });
} catch (e) {
  results.push({ name: 'test harness', passed: false, error: e.stack }); console.error(e);
} finally {
  await browser?.close();
  await new Promise(res => server.close(res));
  const report = { kind: 'isolated-browser-synthetic-protocol-no-model', generatedAt: new Date().toISOString(), passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, realWebSockets, externalRequests, pageErrors, results };
  await writeFile(join(output, 'frontend-compat.json'), JSON.stringify(report, null, 2));
  console.log(`${report.passed} passed, ${report.failed} failed`);
  process.exitCode = report.failed ? 1 : 0;
}
