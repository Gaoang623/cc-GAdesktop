// 复审验证：panel-tabs.js 的 create()（key 复用 / 完整 URL 去重 / 后台打开不抢前台）—— 用假 electron 跑
'use strict';
const Module = require('node:module');
const { EventEmitter } = require('node:events');

let wcSeq = 0;
class FakeWC extends EventEmitter {
  constructor() { super(); this.id = ++wcSeq; this.url = ''; this.destroyed = false; }
  setWindowOpenHandler() {}
  loadURL(u) {
    // 模拟 Chromium：先 did-start-navigation，再提交 URL（规范化），再 did-finish-load
    let norm = u; try { norm = new URL(u).href; } catch { /* ignore */ }
    this.emit('did-start-navigation', {}, norm, false, true);
    this.url = norm;
    this.emit('did-finish-load');
    return Promise.resolve();
  }
  getURL() { return this.url; }
  getTitle() { return this.url; }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit('destroyed'); }
  executeJavaScript() { return Promise.resolve(); }
}
class FakeView {
  constructor() { this.webContents = new FakeWC(); this.visible = true; }
  setBounds() {} setVisible(v) { this.visible = v; } getVisible() { return this.visible; }
}
const fakeElectron = { WebContentsView: FakeView, shell: { openExternal() {} } };
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest); };

const { createTabManager } = require('D:/ccgadesktop/desktop/src/panel/panel-tabs.js');
const win = { isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0, width: 1600, height: 900 }), contentView: { addChildView() {}, removeChildView() {} } };
const T = createTabManager({ startUrl: 'http://127.0.0.1:9411/panel-start', tabbarUrl: 'http://127.0.0.1:9411/tabbar', getWin: () => win, isQuitting: () => false, onExternalNav: () => {} });
T.attachTo(win);

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); };
const active = () => T.listAll().find((t) => t.active);

// 1) 同一 URL 复用
const a1 = T.create('https://example.com/page?id=1');
const a2 = T.create('https://example.com/page?id=1');
ok('同一完整 URL → 复用同一标签', a1 === a2);

// 2) 同路径不同查询串 → 不同标签（原 bug：会被当成同一页）
const y1 = T.create('https://www.youtube.com/watch?v=AAA');
const y2 = T.create('https://www.youtube.com/watch?v=BBB');
ok('同路径不同 ?v= → 各自一个标签（原来会跳回第一个）', y1 !== y2);

// 3) 规范化：结尾斜杠 / #hash
const e1 = T.create('https://example.org');
const e2 = T.create('https://example.org/#top');
ok('https://example.org 与 /#top 视为同一页', e1 === e2);

// 4) key 复用：桌面直播换了流 id → 原标签原地换页
const d1 = T.create('http://127.0.0.1:9411/live.html?id=live1&name=desktop', { key: 'live:desktop' });
const d2 = T.create('http://127.0.0.1:9411/live.html?id=live2&name=desktop', { key: 'live:desktop' });
const dTab = T.listAll().find((t) => t.id === d2);
ok('同 key 复用同一标签', d1 === d2);
ok('同 key 标签已原地换到新流', dTab && /id=live2/.test(dTab.url), dTab && dTab.url);

// 5) 后台打开：不抢前台（quietNav）
T.select(y1);
const before = active().id;
const b1 = T.create('file:///D:/ccgadesktop/desktop/src/panel/window-live.html?img=D%3A%5Cx.jpg&name=Blender', { key: 'live:blender', activate: false });
ok('activate:false → 当前标签不变（后台开 Blender 直播）', active().id === before && b1 !== before);

// 6) 后台 key 标签换页也不抢前台
T.create('file:///D:/ccgadesktop/desktop/src/panel/window-live.html?img=D%3A%5Cy.jpg&name=Blender', { key: 'live:blender', activate: false });
ok('后台 key 标签换页 → 仍不抢前台', active().id === before);

// 7) key 标签 + activate:true → 切到前台
T.create('file:///D:/ccgadesktop/desktop/src/panel/window-live.html?img=D%3A%5Cy.jpg&name=Blender', { key: 'live:blender', activate: true });
ok('key 标签 activate:true → 切到前台', active().id === b1);

// 8) 手动"新标签页"(dedupe:false) 永远新开
const n1 = T.create('http://127.0.0.1:9411/panel-start', { dedupe: false });
const n2 = T.create('http://127.0.0.1:9411/panel-start', { dedupe: false });
ok('dedupe:false → 每次都新开标签', n1 !== n2);

// 9) listAll 包含 file:// 标签（panel_info 如实反映）
ok('listAll 含 file:// 本地页标签', T.listAll().some((t) => t.url.startsWith('file:///')));

// 10) 关掉 key 标签后再路由 → 新建
T.close(b1);
const b2 = T.create('file:///D:/ccgadesktop/desktop/src/panel/window-live.html?img=D%3A%5Cy.jpg&name=Blender', { key: 'live:blender' });
ok('key 标签被关后再路由 → 新建标签', b2 !== b1 && T.listAll().some((t) => t.id === b2));

// 11) 持久化只存 http(s)（file:// 本地页不恢复，行为不变）
const st = T.getState();
ok('getState 只含 http(s) 标签', st.urls.every((u) => /^https?:/.test(u)), `共 ${st.urls.length} 个`);

// 12) selectByKey：监视器在前台时，面板工具切回 AI 的网页标签（ai-web）
const w1 = T.create('https://github.com/Rice-dog/code-codex', { key: 'ai-web' });
const m1 = T.create('http://127.0.0.1:9411/action-monitor.html?api=3000', { key: 'monitor' });
ok('监视器在前台', active().id === m1 && T.activeKey() === 'monitor');
ok('selectByKey(ai-web) → 切到 AI 网页标签', T.selectByKey('ai-web') === w1 && active().id === w1);
ok('selectByKey 不换页（URL 不变）', active().url === 'https://github.com/Rice-dog/code-codex');
ok('selectByKey 找不到 key → null 且不切换', T.selectByKey('nope') === null && active().id === w1);

// 13) focusAiWeb：前台是本地页（监视器）→ 切到 ai-web；前台是外部网页 → 不动
T.select(m1);
ok('focusAiWeb：监视器在前台 → 切到 ai-web', T.focusAiWeb() === w1 && active().id === w1);
const ext = T.create('https://example.net/x');
ok('focusAiWeb：前台是外部网页 → 不动', T.focusAiWeb() === ext && active().id === ext);

// 14) 重启恢复场景：标签不带 key（监视器、GitHub 都是恢复出来的普通标签）
const T2 = createTabManager({ startUrl: 'http://127.0.0.1:9411/panel-start', tabbarUrl: 'http://127.0.0.1:9411/tabbar', getWin: () => win, isQuitting: () => false, onExternalNav: () => {},
  restoreUrls: ['http://127.0.0.1:9411/panel-start', 'https://github.com/Rice-dog/code-codex', 'http://127.0.0.1:9411/action-monitor.html?api=3000'], restoreActiveIndex: 2 });
T2.attachTo(win);
const act2 = () => T2.listAll().find((t) => t.active);
ok('恢复后监视器在前台且无 key', /action-monitor/.test(act2().url) && T2.activeKey() === '');
T2.focusAiWeb();
ok('focusAiWeb：无 ai-web key 时切到最右边的外部网页', act2().url === 'https://github.com/Rice-dog/code-codex');
const T3 = createTabManager({ startUrl: 'http://127.0.0.1:9411/panel-start', tabbarUrl: 'http://127.0.0.1:9411/tabbar', getWin: () => win, isQuitting: () => false, onExternalNav: () => {} });
T3.attachTo(win);
ok('focusAiWeb：没有外部网页 → null 且不切换', T3.focusAiWeb() === null && T3.listAll().length === 1);

// 15) 面板正忙时：监视器在后台建出来，但不抢前台（原 bug：只提示"点监视器标签"，标签却不存在）
const T4 = createTabManager({ startUrl: 'http://127.0.0.1:9411/panel-start', tabbarUrl: 'http://127.0.0.1:9411/tabbar', getWin: () => win, isQuitting: () => false, onExternalNav: () => {},
  restoreUrls: ['http://127.0.0.1:9411/panel-start', 'https://github.com/Rice-dog/code-codex'], restoreActiveIndex: 1 });
T4.attachTo(win);
const act4 = () => T4.listAll().find((t) => t.active);
const gh4 = act4().id;
const mon4 = T4.create('http://127.0.0.1:9411/action-monitor.html?api=3000', { key: 'monitor', activate: false });
ok('后台建监视器：标签存在', T4.listAll().some((t) => t.id === mon4 && /action-monitor/.test(t.url)));
ok('后台建监视器：前台仍是 GitHub', act4().id === gh4);
const mon4b = T4.create('http://127.0.0.1:9411/action-monitor.html?api=3000', { key: 'monitor', activate: false });
ok('再次后台建监视器 → 复用同一个，不重复', mon4b === mon4 && T4.listAll().filter((t) => /action-monitor/.test(t.url)).length === 1);

console.log(`\n${fail ? '✗' : '✓'} panel-tabs：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
