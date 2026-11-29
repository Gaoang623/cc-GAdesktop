'use strict';
// ──────────────────────────────────────────────────────────────
// 桌面通知（2026-09-24）
//   数据源：ccgadesktop fork 在 /tool-events 里推的具名事件 `event: turn`
//     kind = start | done | error | attention(what = permission | question)
//   规则：窗口在前台（你正看着）→ 什么都不做；否则
//     · 出错 / 等你批准权限 / 等你回答问题 → Windows 通知 + 任务栏闪烁
//     · 完成：耗时 ≥ minDoneMs（默认 15 秒）→ 通知 + 闪烁；更短的只闪烁
//   点通知 → 窗口还原并置前。关闭：环境变量 CCGADESKTOP_NOTIFY=0
//
//   Windows 上 Electron 的通知必须有"开始菜单快捷方式 + 同一个 AppUserModelID"才显示
//   （没有时 show 事件照样触发，但什么都看不到）→ ensureToastRegistration() 启动时自动补建。
// ──────────────────────────────────────────────────────────────
const path = require('node:path');
const fs = require('node:fs');

// 应用标识：通知需要它；同名标识的任务栏按钮会被 Windows 合并成一个（测试/多开时可换一个）
//   ⚠ 这个标识一旦用过就会和当时的 exe 绑定（名字/图标一起被记住）：
//     开发版时期用过 'cc-GAdesktop.Desktop'（那时跑 electron.exe）→ 任务栏一直显示 "Electron" + 原子图标，
//     清图标缓存也没用。打包成独立 exe 后必须换一个新标识，别再用旧的那个。
const AUMID = process.env.CCGADESKTOP_AUMID || 'cc-GAdesktop.Desktop.App';

function formatDuration(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/** 事件 → 通知内容；返回 null 表示不通知（只可能闪烁） */
function buildNotice(ev, { minDoneMs = 15000 } = {}) {
  if (!ev || !ev.kind) return null;
  const name = ev.sessionTitle || ev.project;
  const proj = name ? name + ' · ' : '';
  switch (ev.kind) {
    case 'done':
      // 后台任务不管多短都提醒：用户此刻看不到它
      if (!ev.background && (Number(ev.durationMs) || 0) < minDoneMs) return null;
      return { title: `✅ ${proj}完成（${formatDuration(ev.durationMs)}）`, body: ev.summary || 'AI 已完成本轮任务' };
    case 'error':
      return { title: `⚠️ ${proj}出错了`, body: ev.summary || '本轮执行出错，回来看看', urgent: true };
    case 'attention':
      return ev.what === 'question'
        ? { title: `❓ ${proj}AI 在等你回答`, body: ev.summary || '有一个问题需要你选择', urgent: true }
        : { title: `🔐 ${proj}AI 在等你批准`, body: ev.summary || '有一个操作需要你确认', urgent: true };
    default:
      return null;
  }
}

function createTurnNotifier({
  getWin,
  Notification,
  minDoneMs = 15000,
  enabled = process.env.CCGADESKTOP_NOTIFY !== '0',
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const live = new Set();       // 持有通知对象：被 GC 回收后点击回调会失效
  let lastAttentionAt = 0;

  function winState() {
    const win = getWin && getWin();
    if (!win || win.isDestroyed()) return { win: null, watching: false };
    const watching = win.isVisible() && !win.isMinimized() && win.isFocused();
    return { win, watching };
  }

  function focusWin() {
    const win = getWin && getWin();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function onTurn(ev) {
    if (!enabled || !ev || ev.kind === 'start') return { action: 'none' };
    const { win, watching } = winState();
    // 正看着窗口时不打扰，除非是后台会话：用户此刻看的是别的会话
    if (!win || (watching && !ev.background)) return { action: 'none' };

    // 同一轮里连续多个权限请求 → 5 秒内只提醒一次
    if (ev.kind === 'attention') {
      if (now() - lastAttentionAt < 5000) return { action: 'none' };
      lastAttentionAt = now();
    }

    try { win.flashFrame(true); } catch { /* ignore */ }
    const notice = buildNotice(ev, { minDoneMs });
    if (!notice || !Notification || (Notification.isSupported && !Notification.isSupported())) {
      return { action: 'flash' };
    }
    try {
      const n = new Notification({ title: notice.title, body: notice.body, urgency: notice.urgent ? 'critical' : 'normal' });
      live.add(n);
      const drop = () => live.delete(n);
      n.on('click', () => { focusWin(); drop(); });
      n.on('close', drop);
      n.on('failed', (_e, err) => { log('通知失败: ' + err); drop(); });
      n.show();
      setTimeout(drop, 10 * 60 * 1000).unref?.(); // 兜底释放
      log(`${ev.kind} → 通知：${notice.title}`);
      return { action: 'notify', notice };
    } catch (err) {
      log('通知异常: ' + (err && err.message));
      return { action: 'flash' };
    }
  }

  return { onTurn, _live: live };
}

/**
 * 让 Windows 认这个应用发的通知：设 AppUserModelID + 开始菜单快捷方式（带同一个 ID）+ 显示名。
 * 必须在 app ready 之前调用 setAppUserModelId；快捷方式可以在 ready 后建。
 */
function ensureToastRegistration({ app, shell, appDir, iconPath, log = () => {} }) {
  if (process.platform !== 'win32') return false;
  try {
    const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'cc-GAdesktop.lnk');
    const wantArgs = `"${appDir}"`;
    // 判断快捷方式是否需要（重新）建立：目标、参数、图标、AUMID 任何一项不对都要修
    //   （2026-09-24 踩坑：快捷方式是脚本建的，参数/图标路径的反斜杠被转义吃掉，
    //    通知照样能弹，但从开始菜单启动会失败 —— 所以这几项都要校验）
    const norm = (s) => String(s || '').replace(/"/g, '').replace(/[\\/]+/g, '\\').toLowerCase();
    let need = !fs.existsSync(lnk);
    if (!need) {
      try {
        const cur = shell.readShortcutLink(lnk);
        need = cur.appUserModelId !== AUMID
          || norm(cur.target) !== norm(process.execPath)
          || norm(cur.args) !== norm(wantArgs)
          || (iconPath && fs.existsSync(iconPath) && norm(cur.icon) !== norm(iconPath));
      } catch { need = true; }
    }
    if (need) {
      const ok = shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'replace' : 'create', {
        target: process.execPath,
        args: wantArgs,
        cwd: appDir,
        appUserModelId: AUMID,
        description: 'cc-GAdesktop（Claude Code 桌面版）',
        ...(iconPath && fs.existsSync(iconPath) ? { icon: iconPath, iconIndex: 0 } : {}),
      });
      log(`开始菜单快捷方式${ok ? '已建立' : '建立失败'}（通知需要）：${lnk}`);
      return ok;
    }
    return true;
  } catch (err) {
    log('注册通知快捷方式失败: ' + (err && err.message));
    return false;
  }
}

module.exports = { AUMID, createTurnNotifier, buildNotice, formatDuration, ensureToastRegistration };
