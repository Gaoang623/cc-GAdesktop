// 打断的安全性（2026-09-24）：SDK 的 interrupt() 是异步的，失败必须被吃掉，
//   否则"未处理的 Promise 失败"会让 ccgadesktop 服务进程退出 → 前端断联、必须重启应用。
// 假查询的 interrupt() 刻意返回一个失败的 Promise（见 fixtures/fake-claude-service.mjs）。
// 不调模型。用法：node tests\interrupt-safety.test.mjs
import { register } from 'node:module';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
register('./fixtures/fake-loader.mjs', import.meta.url);
const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const PORT = 3016;
mkdirSync('D:/tmp/queue-test', { recursive: true });
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { startServer } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/index.js`);
const server = await new Promise((res) => startServer(PORT, (_p, srv) => res(srv)));
const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Origin: `http://127.0.0.1:${PORT}` } });
let open = true, lastEcho = null;
ws.on('close', () => { open = false; });
ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.type === 'user_echo') lastEcho = m.content; });
const send = (o) => ws.send(JSON.stringify(o));
await new Promise((r) => ws.on('open', r));
send({ type: 'create_session', directory: 'D:/tmp/queue-test' });
await sleep(300);

// 1. 空闲时连点停止（没有活动查询）→ 不该有任何影响
send({ type: 'interrupt' });
await sleep(300);
send({ type: 'interrupt' });
await sleep(300);
ok('1. 空闲时连点两次停止 → 服务仍在线', open);

// 2. 正在跑的时候打断（假查询的 interrupt 会异步失败）→ 服务必须活着
send({ type: 'user_input', content: 'multi:打断', clientId: 7001 });
await sleep(1200);
send({ type: 'interrupt' });
await sleep(200);
send({ type: 'interrupt' });   // 第二次打断时查询已经结束 —— 正是以前把服务带走的那种调用
await sleep(1500);
ok('2. 打断后连接没断', open);

// 3. 还能继续正常工作（证明服务进程活着、没被 Promise 失败带走）
lastEcho = null;
send({ type: 'user_input', content: 'quick:还能用', clientId: 7002 });
for (let i = 0; i < 60 && lastEcho !== 'quick:还能用'; i++) await sleep(50);
ok('3. 打断之后还能照常发消息并执行', lastEcho === 'quick:还能用' && open, String(lastEcho));

ws.close(); server.close();
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
