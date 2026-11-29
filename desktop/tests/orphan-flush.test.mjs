// 端到端验证（2026-09-24）：遗留后台任务 → 下一轮 panel_* 全部空返回；以及 fork 的"冲刷"修复
//   用 fork 真实的 createQuery / flushOrphanTaskNotifications / trackBackgroundTasks，真实 panel_info 工具（需要桌面应用在跑）。
//   会调用模型约 4 次（D:\tmp\sdk-repro 下的临时会话）。
//   运行：node tests\orphan-flush.test.mjs
import { mkdirSync } from 'node:fs';
const { createQuery, flushOrphanTaskNotifications } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/claude-service.js`);
const { trackBackgroundTasks } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/ws-handler.js`);

const CWD = 'D:\\tmp\\sdk-repro';
mkdirSync(CWD, { recursive: true });
const allow = async (_name, input) => ({ behavior: 'allow', updatedInput: input });
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); };

async function turn(prompt, resume) {
  const tracker = { running: new Set(), sawResult: false, orphaned: false };
  const out = { sid: resume, panelInInit: null, panelResults: [], tracker };
  const q = createQuery({ prompt, cwd: CWD, resume, permissionMode: 'default', canUseTool: allow, abortController: new AbortController() });
  for await (const m of q) {
    trackBackgroundTasks(tracker, m);
    if (process.env.VERBOSE) {
      if (m.type === 'system' && m.subtype === 'init') console.log(`   [init] mcp=${JSON.stringify((m.mcp_servers || []).map((s) => s.name + ':' + s.status))}`);
      if (m.type === 'result') console.log(`   [result] turns=${m.num_turns} ${JSON.stringify(String(m.result || '').slice(0, 100))}`);
      if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'tool_use') console.log(`   [tool_use] ${b.name}`);
      if (m.type === 'user' && Array.isArray(m.message?.content)) for (const b of m.message.content) if (b.type === 'tool_result') console.log(`   [tool_result] ${JSON.stringify(b.content || '').slice(0, 80)}`);
    }
    if (m.type === 'system' && m.subtype === 'init') {
      out.sid = m.session_id;
      if (out.panelInInit === null) out.panelInInit = (m.mcp_servers || []).some((s) => s.name === 'panel' && s.status === 'connected');
    }
    if (m.type === 'user' && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) if (b.type === 'tool_result') out.panelResults.push(JSON.stringify(b.content || '').slice(0, 60));
    }
  }
  return out;
}

const START_BG = 'Use the Bash tool with run_in_background=true to run exactly: sleep 300 . Do not wait for it. Reply: started';
const CALL_PANEL = 'Call the mcp__panel__panel_info tool exactly once, then reply with the first 40 characters of its output. If the tool is unavailable reply UNAVAILABLE.';

// ── 对照组：不冲刷（现状）──
const a1 = await turn(START_BG);
ok('A1：本轮结束时后台任务被判定为"遗留"', a1.tracker.orphaned || a1.tracker.running.size > 0);
const b0 = await turn(CALL_PANEL, a1.sid);
ok('对照：不冲刷 → 下一轮 panel_info 拿不到内容（复现原 bug）', !b0.panelResults.some((r) => r.includes('ok')), `panelInInit=${b0.panelInInit} results=${b0.panelResults.join(' | ') || '(模型没调/调不到)'}`);

// ── 修复组：先冲刷 ──
const a2 = await turn(START_BG);
ok('A2：本轮结束时后台任务被判定为"遗留"', a2.tracker.orphaned || a2.tracker.running.size > 0);
const t0 = Date.now();
const fl = await flushOrphanTaskNotifications({ cwd: CWD, resume: a2.sid });
ok('冲刷消化了遗留通知', fl.consumed === true, `${Date.now() - t0}ms`);
const b1 = await turn(CALL_PANEL, a2.sid);
ok('修复：冲刷后 panel 已连上', b1.panelInInit === true, `panelInInit=${b1.panelInInit}`);
ok('修复：panel_info 真正返回了内容', b1.panelResults.some((r) => r.includes('ok')), b1.panelResults.join(' | '));
ok('修复：本轮无遗留后台任务', !b1.tracker.orphaned && b1.tracker.running.size === 0);

console.log(`\n${fail ? '✗' : '✓'} orphan-flush：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
