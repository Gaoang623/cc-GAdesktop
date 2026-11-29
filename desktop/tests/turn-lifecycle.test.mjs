// 一轮里有多个 result 时的时序（2026-09-24 实测踩坑的回归测试）—— 不调模型：
//   用 ESM 加载钩子把 fork 的 createQuery 换成按脚本吐消息的假查询（tests/fixtures/fake-claude-service.mjs），
//   其余全是真代码（真 ws-handler、真服务端，端口 3014）。
// 场景：遗留后台任务通知先出一个"中途 result"，然后本轮继续干活 2.5 秒再出最终 result。
//   · idle 只在整轮结束时发一次（前端据此发队列里的下一条）
//   · 普通发送撞上忙碌 → 退回排队（busy），绝不打断；"立即发送"(queueIfBusy:false) 才打断，且不白等 5 秒
//   · 最终 result 之后、进程收尾时发下一条 → 等收尾，不报"已中断"
//   · 桌面通知只在整轮结束时报一次 done（不在中途 result 上报）
// 用法：node tests\turn-lifecycle.test.mjs
import { register } from 'node:module';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
register('./fixtures/fake-loader.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const PORT = 3014;
mkdirSync('D:\\tmp\\queue-test', { recursive: true });
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { startServer } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/index.js`);
const wsh = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/ws-handler.js`);
const server = await new Promise((res) => startServer(PORT, (_p, srv) => res(srv)));
const turns = [];
wsh.subscribeToolEvents((ev, name) => { if (name === 'turn') turns.push(ev.kind + (ev.kind === 'done' ? ':' + ev.summary : '')); });

const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Origin: `http://127.0.0.1:${PORT}` } });
const log = [];
const t0 = Date.now();
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  const at = ((Date.now() - t0) / 1000).toFixed(1);
  if (m.type === 'status' && m.status !== 'requesting') { log.push(`${m.status}@${at}`); ws.__lastStatus = m.status; }
  else if (m.type === 'user_echo') log.push(`echo:${m.content}@${at}`);
  else if (m.type === 'result') log.push(`result:${m.result}`);
});
const send = (o) => ws.send(JSON.stringify(o));
await new Promise((r) => ws.on('open', r));
send({ type: 'create_session', directory: 'D:\\tmp\\queue-test' });
await sleep(300);

// ── 1. 多 result 的一轮：idle 只在最后 ──
log.length = 0; turns.length = 0;
send({ type: 'user_input', content: 'multi:1' });
await sleep(4000);
const l1 = log.slice();
const idles = l1.filter((x) => x.startsWith('idle'));
ok('1. 中途 result 也会发 done（前端只收起"思考中"）', l1.filter((x) => x.startsWith('done')).length === 2, l1.join(' | '));
ok('1. idle 只发一次，且在最终 result 之后', idles.length === 1 && l1.indexOf(idles[0]) > l1.findIndex((x) => x.startsWith('result:真正')));
ok('1. 通知只报一次 done，内容是最终结果', turns.filter((k) => k.startsWith('done')).length === 1 && /真正的结果/.test(turns.find((k) => k.startsWith('done')) || ''), turns.join(','));

// ── 2. "立即发送"：中途 result 之后仍在干活 → 立即打断（不白等 5 秒），旧一轮不发 cancelled/idle ──
log.length = 0; turns.length = 0;
send({ type: 'user_input', content: 'multi:2' });
await sleep(1000); // 已过中途 result，正在干活
const tSend = Date.now();
send({ type: 'user_input', content: 'quick:3', queueIfBusy: false });
while (!log.some((x) => x.startsWith('echo:quick:3')) && Date.now() - tSend < 8000) await sleep(50);
const waited = Date.now() - tSend;
await sleep(1500);
const l2 = log.slice();
ok('2. 立即打断，不等 5 秒', waited < 1500, `${waited}ms`);
ok('2. 被打断的一轮不发 cancelled / idle', !l2.includes('cancelled') && l2.filter((x) => x.startsWith('idle')).length === 1 && !l2.some((x) => x.startsWith('result:真正')), l2.join(' | '));
ok('2. 被打断的一轮不报 done 通知', turns.filter((k) => k.startsWith('done')).length === 1 && /quick:3/.test(turns.join(',')), turns.join(','));

// ── 3. 最终 result 后、收尾中"立即发送" → 等收尾，不报已中断 ──
log.length = 0;
send({ type: 'user_input', content: 'quick:4' });
while (!log.some((x) => x.startsWith('result:'))) await sleep(20);
send({ type: 'user_input', content: 'quick:5', queueIfBusy: false });
await sleep(2000);
const l3 = log.slice();
ok('3. 收尾中发下一条 → 两轮都完整结束、无"已中断"', !l3.includes('cancelled') && l3.filter((x) => x.startsWith('idle')).length === 2 && l3.filter((x) => x.startsWith('result:')).length === 2, l3.join(' | '));

// ── 4. 忙碌护栏：前端误判空闲、后端还在跑 → 退回排队，不打断 ──
log.length = 0; turns.length = 0;
send({ type: 'user_input', content: 'multi:6', clientId: 9001 });
await sleep(1000);                        // 正在干活（中途那个 result 已过）
send({ type: 'user_input', content: '护栏测试', clientId: 9002 });   // 没带 queueIfBusy:false = 普通发送
await sleep(600);
const l4 = log.slice();
ok('4. 普通发送撞上忙碌 → 回 busy、不打断、不回显',
  ws.__lastStatus === 'busy' && !l4.some((x) => x.includes('护栏测试')) && !l4.includes('cancelled') && !l4.some((x) => x.startsWith('result:真正的结果 multi:6')),
  JSON.stringify(l4.slice(-4)));
await sleep(3000);
const l4b = log.slice();
ok('4. 原来那一轮照常跑完（没被打断）', l4b.some((x) => x.includes('result:真正的结果 multi:6')) && l4b.filter((x) => x.startsWith('idle')).length === 1, l4b.join(' | '));

// 重试同一条（同 clientId）后端空闲 → 正常执行，且不会跑两遍
log.length = 0;
send({ type: 'user_input', content: '重试测试', clientId: 9002 });
await sleep(200);
send({ type: 'user_input', content: '重试测试', clientId: 9002 });   // 重复
await sleep(1500);
const l5 = log.slice();
ok('4. 重试被接受、重复的被按 clientId 去重', l5.filter((x) => x.includes('echo:重试测试')).length === 1 && l5.filter((x) => x.startsWith('result:')).length === 1, l5.join(' | '));

// "立即发送"（queueIfBusy:false）仍然会打断
log.length = 0;
send({ type: 'user_input', content: 'multi:7', clientId: 9003 });
await sleep(1000);
send({ type: 'user_input', content: 'quick:立即', clientId: 9004, queueIfBusy: false });
await sleep(1500);
const l6 = log.slice();
ok('4. "立即发送"仍然打断（这是用户明确要的）', l6.some((x) => x.includes('echo:quick:立即')) && !l6.some((x) => x.startsWith('result:真正的结果 multi:7')), l6.join(' | '));

ws.close(); server.close();
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
