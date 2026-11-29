// 深色窗口条端到端：独立端口、独立数据目录启动一个真实外壳，不碰运行中的 Desktop 和 3000。
// 不发消息，不调用模型。结束时只结束自己启动的进程树。
// 用法：CCGADESKTOP_SERVER=D:/ccgadesktop/server-wt PLAYWRIGHT_CORE_PATH=<路径> node tests/titlebar-e2e.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, statSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const here = dirname(fileURLToPath(import.meta.url)), appDir = resolve(here, '..');
const out = process.env.UI_AUDIT_DIR || 'D:/tmp/ccgadesktop-titlebar';
mkdirSync(out, { recursive: true });
const PORTS = { app: 3021, start: 9511, cdp: 9533, proxy: 9523 };
const lnk = join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/cc-GAdesktop.lnk');
const lnkBefore = existsSync(lnk) ? statSync(lnk).mtimeMs : null;
const electron = join(appDir, 'node_modules/electron/dist/electron.exe');
const child = spawn(electron, [appDir, `--user-data-dir=${join(out, 'data')}`], {
  stdio: 'ignore', windowsHide: false,
  env: { ...process.env, CCGADESKTOP_DIR: resolve(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server-wt'), CCGADESKTOP_PORT: String(PORTS.app),
    CCGADESKTOP_START_PORT: String(PORTS.start), CCGADESKTOP_CDP_PORT: String(PORTS.cdp), CCGADESKTOP_CDP_PROXY_PORT: String(PORTS.proxy),
    CCGADESKTOP_AUMID: 'cc-GAdesktop.Desktop.E2E', CCGADESKTOP_NOTIFY: '0', HTTP_PROXY: '', HTTPS_PROXY: '', NO_PROXY: '*' },
});
const stop = () => { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch {} };
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log('PASS ' + name); }
  catch (e) { results.push(false); console.error('FAIL ' + name + ': ' + String(e.message).split('\n').slice(0, 5).join(' | ')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
let browser;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORTS.cdp}`); } catch { await sleep(500); }
  }
  assert.ok(browser, '连不上测试实例的 CDP');
  let main;
  for (let i = 0; i < 60 && !main; i++) {
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (p.url().includes(':' + PORTS.app)) main = p;
    if (!main) await sleep(500);
  }
  assert.ok(main, '找不到测试实例的主页面');
  await main.waitForSelector('#ccdesk-titlebar', { timeout: 20000 });
  await sleep(600);

  await test('窗口条在最上面，内容从它下面开始', async () => {
    const r = await main.evaluate(() => { const t = document.getElementById('ccdesk-titlebar').getBoundingClientRect(), a = document.getElementById('app').getBoundingClientRect(), s = document.getElementById('rail').getBoundingClientRect(); return { tTop: t.top, tH: t.height, tW: t.width, aTop: a.top, aBottom: a.bottom, railTop: s.top, inner: innerWidth, innerH: innerHeight, over: document.documentElement.scrollHeight - innerHeight }; });
    assert.equal(r.tTop, 0); assert.ok(r.tH >= 24 && r.tH <= 48, '高度 ' + r.tH); assert.ok(Math.abs(r.tW - r.inner) <= 1, '宽度 ' + r.tW);
    assert.ok(Math.abs(r.aTop - r.tH) <= 1, '内容紧贴窗口条'); assert.ok(Math.abs(r.railTop - r.tH) <= 1);
    assert.ok(r.aBottom <= r.innerH + 1, '底部不被裁掉'); assert.ok(r.over <= 1, '没有多余滚动 ' + r.over);
  });
  await test('重连提示条不被窗口条盖住', async () => {
    const r = await main.evaluate(async () => {
      setConnectionStatus('connecting', '重新连接中...');
      await new Promise(ok => setTimeout(ok, 400));
      const b = document.getElementById('reconnect-banner').getBoundingClientRect(), t = document.getElementById('ccdesk-titlebar').getBoundingClientRect();
      setConnectionStatus('connected', '已连接');
      return { bTop: b.top, tBottom: t.bottom };
    });
    assert.ok(r.bTop >= r.tBottom - 1, `提示条 ${r.bTop}，窗口条底 ${r.tBottom}`);
  });
  await test('窗口条可拖动，菜单按钮不可拖动', async () => {
    const r = await main.evaluate(() => ({ bar: getComputedStyle(document.getElementById('ccdesk-titlebar')).webkitAppRegion || getComputedStyle(document.getElementById('ccdesk-titlebar')).getPropertyValue('-webkit-app-region'), btn: getComputedStyle(document.querySelector('#ccdesk-titlebar button')).getPropertyValue('-webkit-app-region'), labels: [...document.querySelectorAll('#ccdesk-titlebar button')].map(b => b.textContent) }));
    assert.equal(r.bar, 'drag'); assert.equal(r.btn, 'no-drag'); assert.deepEqual(r.labels, ['视图', '面板']);
    const look = await main.evaluate(() => { const bar = document.getElementById('ccdesk-titlebar'), b = bar.querySelector('button'), c = getComputedStyle(b); return { padL: parseFloat(getComputedStyle(bar).paddingLeft), bg: c.backgroundColor, btnPad: parseFloat(c.paddingLeft), border: c.borderTopWidth }; });
    assert.ok(look.padL >= 8, '窗口条有内边距 ' + look.padL);
    assert.equal(look.bg, 'rgba(0, 0, 0, 0)', '菜单按钮平时透明'); assert.ok(look.btnPad >= 6); assert.equal(look.border, '0px');
  });
  await test('右侧面板从窗口条下面开始', async () => {
    let tabbar;
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (p.url().includes('/tabbar')) tabbar = p;
    assert.ok(tabbar, '找不到标签栏');
    const b = await main.evaluate(() => window.__ccdeskLayout?.() ?? null);
    assert.notEqual(b, null); assert.equal(b.panelY, b.titlebar); assert.ok(b.panelH + b.panelY <= b.contentH);
  });
  await test('缩放后窗口条高度不变（物理尺寸一致）', async () => {
    const h1 = await main.evaluate(() => document.getElementById('ccdesk-titlebar').getBoundingClientRect().height * (window.devicePixelRatio));
    await main.evaluate(() => window.ccGAdesktop.zoomStep(0.2)); await sleep(500);
    const h2 = await main.evaluate(() => document.getElementById('ccdesk-titlebar').getBoundingClientRect().height * (window.devicePixelRatio));
    await main.evaluate(() => window.ccGAdesktop.zoomStep(-0.2)); await sleep(400);
    assert.ok(Math.abs(h1 - h2) <= 2.5, `${h1} → ${h2}`);
  });
  await test('点“视图”能弹出现有菜单', async () => {
    const ok = await main.evaluate(() => window.ccGAdesktop.showMenu(0, 40));
    assert.equal(ok, true);
    await sleep(200);
    await main.keyboard.press('Escape');
  });
  await test('切深浅色时系统按钮跟着变', async () => {
    const theme = await main.evaluate(async () => { document.documentElement.dataset.theme = 'light'; await new Promise(r => setTimeout(r, 200)); const c = await window.__ccdeskOverlay?.(); document.documentElement.dataset.theme = 'dark'; await new Promise(r => setTimeout(r, 200)); const d = await window.__ccdeskOverlay?.(); return { c, d }; });
    assert.notEqual(theme.c, theme.d);
  });
  await test('没有改动真实的开始菜单快捷方式', async () => {
    assert.equal(existsSync(lnk) ? statSync(lnk).mtimeMs : null, lnkBefore);
  });
  await main.screenshot({ path: join(out, 'titlebar.png') });
  // 整个窗口的真实截图（含系统按钮和右侧面板），用 PrintWindow，不抢焦点
  const ps = [
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type @"',
    'using System;using System.Runtime.InteropServices;',
    'public class W{[DllImport("user32.dll")]public static extern bool SetProcessDpiAwarenessContext(IntPtr v);',
    '[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out R r);',
    '[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr d,uint f);',
    'public struct R{public int L,T,Ri,B;}}',
    '"@',
    '[W]::SetProcessDpiAwarenessContext([IntPtr](-4))|Out-Null',
    `$p=Get-Process -Id ${child.pid}`,
    '$r=New-Object W+R;[W]::GetWindowRect($p.MainWindowHandle,[ref]$r)|Out-Null',
    '$b=New-Object Drawing.Bitmap ($r.Ri-$r.L),($r.B-$r.T);$g=[Drawing.Graphics]::FromImage($b);$d=$g.GetHdc();[W]::PrintWindow($p.MainWindowHandle,$d,2)|Out-Null;$g.ReleaseHdc($d)',
    `$b.Save('${join(out, 'titlebar-window.png').replace(/\\/g, '\\')}')`,
  ].join('\n');
  spawnSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
} finally {
  try { await browser?.close(); } catch {}
  stop();
}
const failed = results.filter(x => !x).length;
console.log(`${results.length - failed} passed, ${failed} failed`);
process.exit(failed || !results.length ? 1 : 0);
