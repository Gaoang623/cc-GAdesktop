// 桌面通知（2026-09-24）：
//   ① turn-notifier 规则（假窗口 + 假 Notification）
//   ② 端到端：真 fork 服务（端口 3011）emitTurnEvent → /tool-events 具名事件 → tool-events-client.onTurn
//      同时确认具名事件不会混进普通工具事件（监视器/视图路由不受影响）
// 用法：node tests\turn-notify.test.js   （不调模型、不弹真通知）
'use strict';
const { EventEmitter } = require('node:events');
const { createTurnNotifier, buildNotice, formatDuration } = require('../src/notify/turn-notifier');
const { createToolEventsClient } = require('../src/panel/tool-events-client');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); };

// ── ① 规则 ──
function fakeWin({ focused = false, minimized = false, visible = true } = {}) {
  return {
    focused, minimized, visible, flashes: [], shown: 0, restored: 0,
    isDestroyed: () => false,
    isFocused() { return this.focused; }, isMinimized() { return this.minimized; }, isVisible() { return this.visible; },
    flashFrame(v) { this.flashes.push(v); },
    restore() { this.restored++; this.minimized = false; }, show() { this.shown++; }, focus() { this.focused = true; },
  };
}
const sent = [];
class FakeNotification extends EventEmitter {
  constructor(o) { super(); this.opts = o; }
  static isSupported() { return true; }
  show() { sent.push(this); }
}

let t = 1_000_000;
const win = fakeWin();
const N = createTurnNotifier({ getWin: () => win, Notification: FakeNotification, enabled: true, now: () => t });

ok('formatDuration', formatDuration(8000) === '8 秒' && formatDuration(133000) === '2 分 13 秒' && formatDuration(3_720_000) === '1 小时 2 分');
ok('start 不通知', N.onTurn({ kind: 'start' }).action === 'none');
ok('短任务完成（<15 秒）→ 只闪烁不弹通知', N.onTurn({ kind: 'done', durationMs: 5000 }).action === 'flash' && sent.length === 0 && win.flashes.at(-1) === true);
let r = N.onTurn({ kind: 'done', durationMs: 133000, project: 'demo', summary: '改完了' });
ok('长任务完成 → 通知', r.action === 'notify' && sent.length === 1 && /demo · 完成（2 分 13 秒）/.test(sent[0].opts.title) && sent[0].opts.body === '改完了', sent[0] && sent[0].opts.title);
r = N.onTurn({ kind: 'error', durationMs: 1000, summary: 'API 529' });
ok('出错（再短也）→ 通知', r.action === 'notify' && /出错/.test(r.notice.title) && r.notice.body === 'API 529');
r = N.onTurn({ kind: 'attention', what: 'permission', summary: '执行命令：rm -rf x' });
ok('等你批准 → 通知', r.action === 'notify' && /等你批准/.test(r.notice.title));
t += 1000;
ok('5 秒内再次等你批准 → 不重复提醒', N.onTurn({ kind: 'attention', what: 'permission' }).action === 'none');
t += 6000;
r = N.onTurn({ kind: 'attention', what: 'question', summary: '选哪个？' });
ok('等你回答 → 通知', r.action === 'notify' && /等你回答/.test(r.notice.title));

win.minimized = true; win.focused = false;
sent.at(-1).emit('click');
ok('点通知 → 还原并聚焦窗口', win.restored === 1 && win.focused === true && win.shown >= 1);

const before = sent.length;
win.focused = true; win.minimized = false;
ok('窗口在前台（正看着）→ 什么都不做', N.onTurn({ kind: 'error' }).action === 'none' && sent.length === before);
win.focused = true; win.minimized = true;
ok('最小化（即使 focused 残留）→ 仍通知', N.onTurn({ kind: 'error' }).action === 'notify');
win.focused = true; win.minimized = false; t += 10000;
r = N.onTurn({ kind: 'done', durationMs: 133000, project: 'demo', sessionTitle: '前端改版', summary: '改完了' });
ok('前台会话正看着 → 不打扰', r.action === 'none');
r = N.onTurn({ kind: 'done', durationMs: 2000, project: 'demo', sessionTitle: '前端改版', summary: '改完了', background: true });
ok('后台会话完成：窗口在前台、耗时短也通知，标题带会话名', r.action === 'notify' && /前端改版/.test(r.notice.title) && !/demo/.test(r.notice.title));
t += 10000;
r = N.onTurn({ kind: 'attention', what: 'permission', sessionTitle: '前端改版', background: true });
ok('后台会话等批准：窗口在前台也通知', r.action === 'notify' && /前端改版/.test(r.notice.title));
r = N.onTurn({ kind: 'error', project: 'demo', background: true });
ok('没有会话名时退回项目名', r.action === 'notify' && /demo/.test(r.notice.title));
win.focused = false;
const off = createTurnNotifier({ getWin: () => fakeWin(), Notification: FakeNotification, enabled: false });
ok('CCGADESKTOP_NOTIFY=0 → 关闭', off.onTurn({ kind: 'error' }).action === 'none');
ok('buildNotice 未知 kind → null', buildNotice({ kind: 'weird' }) === null);

// ── ② 端到端（真 fork 服务）──
(async () => {
  const PORT = 3011;
  const { startServer } = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/index.js`);
  const wsh = await import(`file:///${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/ws-handler.js`);
  const server = await new Promise((res) => startServer(PORT, (_p, srv) => res(srv)));

  const turns = [], tools = [];
  const client = createToolEventsClient({
    port: PORT, burstGapMs: 90000,
    onEvent: (ev) => tools.push(ev),
    onTurn: (ev) => turns.push(ev),
  });
  for (let i = 0; i < 50 && !client.isConnected(); i++) await new Promise((r) => setTimeout(r, 100));
  ok('客户端连上 fork /tool-events', client.isConnected());

  wsh.emitTurnEvent({ cwd: 'D:\\work\\my-proj', sessionId: 'abc' }, { kind: 'done', durationMs: 42000, summary: 'ok' });
  wsh.emitTurnEvent({ cwd: 'D:\\work\\my-proj', sessionId: 'abc' }, { kind: 'attention', what: 'permission', summary: '执行命令' });
  await new Promise((r) => setTimeout(r, 400));
  ok('具名 turn 事件送达 onTurn', turns.length === 2 && turns[0].kind === 'done' && turns[0].project === 'my-proj' && turns[0].sessionId === 'abc' && turns[1].what === 'permission', JSON.stringify(turns));
  ok('turn 事件不混进普通工具事件（监视器/路由不受影响）', tools.length === 0, `tools=${tools.length}`);

  // 重连：服务端补发的是工具事件历史，不含 turn → 不会重复弹通知
  client.stop();
  const turns2 = [];
  const c2 = createToolEventsClient({ port: PORT, onTurn: (ev) => turns2.push(ev) });
  for (let i = 0; i < 50 && !c2.isConnected(); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
  ok('重连不补发 turn 事件', c2.isConnected() && turns2.length === 0);
  c2.stop();

  server.close();
  console.log(`\n${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
