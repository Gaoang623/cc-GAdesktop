'use strict';
// ──────────────────────────────────────────────────────────────
// 直播管理器（2026-09-23 新增，面板「直播」按钮 + 工具→视图自动路由的后端）
//   · desktop：走起始页服务的 ffmpeg 全屏流（已有能力）
//   · window ：spawn scripts/window-live.py（PrintWindow 单窗口抓帧，遮挡可见）
//   · 资源守卫：窗口流并发上限 + 同目标复用 + 退出时全部回收 + 父进程看门狗
//
// 复审修正（2026-09-23 晚）：
//   ① 帧目录从不存在 → 抓帧脚本每秒报 "No such file"，画面永远是"无信号"：现在启动前自动创建
//   ② 同一目标（如 proc:blender.exe）只起一个进程、帧文件名按目标固定 → 查看页 URL 稳定可复用
//   ③ 子进程带 WINLIVE_PARENT_WATCH=1：应用被强杀时抓帧进程随之退出（不再留孤儿）
//   ④ 每秒一帧的 "frame ok" 日志不再刷到主进程控制台
// ──────────────────────────────────────────────────────────────
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_WINDOW_STREAMS = 2;

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'win';
}

function createLiveManager({
  startPagePort,
  pythonPath,          // 默认 'python'
  scriptPath,          // window-live.py 绝对路径
  viewerPath,          // window-live.html 绝对路径（file:// 打开）
  outDir,              // 帧文件输出目录（不存在会自动创建）
  log = () => {},
} = {}) {
  const procs = new Map(); // id → { child, kind, title, name, out, url, startedAt }
  let seq = 0;

  const py = () => pythonPath || 'python';
  const ensureOutDir = () => { try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ } };
  ensureOutDir();

  // 窗口列表（供 tabbar 的下拉选择）
  async function listWindows() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const p = spawn(py(), [scriptPath, '--list'], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let out = '';
        p.stdout.on('data', (d) => { out += d.toString(); });
        p.stderr.on('data', () => { /* ignore */ });
        const t = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } finish([]); }, 8000);
        p.on('exit', () => { clearTimeout(t); try { finish(JSON.parse(out || '[]')); } catch { finish([]); } });
        p.on('error', () => { clearTimeout(t); finish([]); });
      } catch { finish([]); }
    });
  }

  // 全屏桌面（复用起始页服务的 ffmpeg 直播）
  //   open=false：只起流、不自动开标签（由调用方决定要不要切面板，见 main.js 路由的"空闲才切"）
  //   返回 { url, id }；失败返回 { url: '', id: '' }
  async function startDesktop({ width = 1920, fps = 30, open = true } = {}) {
    try {
      const res = await fetch(`http://127.0.0.1:${startPagePort}/live/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'desktop', width, fps, open }),
      });
      const j = await res.json();
      return { url: (j && j.pageUrl) || '', id: (j && j.id) || '' };
    } catch (err) {
      log('桌面直播启动失败: ' + err.message);
      return { url: '', id: '' };
    }
  }

  function viewerUrl(out, name) {
    const normalized = String(viewerPath).replace(/\\/g, '/');
    return `file:///${normalized}?img=${encodeURIComponent(out)}&name=${encodeURIComponent(name)}`;
  }

  // 单窗口（PrintWindow 抓帧）
  //   target：窗口标题子串，或 proc:<exe>（如 proc:blender.exe，推荐：不会误抓别的窗口）
  //   返回查看页 URL（同一 target 恒定 → 标签可复用）
  function startWindow(target, { interval = 1.0, width = 1100, name = '' } = {}) {
    if (!target) return '';
    const displayName = name || target;
    // ② 同一目标已在抓 → 直接复用
    for (const p of procs.values()) {
      if (p.title === target && p.url) return p.url;
    }
    if (procs.size >= MAX_WINDOW_STREAMS) {
      log(`窗口直播已达上限（${MAX_WINDOW_STREAMS}），先停掉最旧的一个`);
      const first = procs.keys().next();
      if (!first.done) stop(first.value);
    }
    ensureOutDir(); // ①
    const id = 'win' + (++seq);
    const out = path.join(outDir, `win_live_${slug(target)}.jpg`);
    const url = viewerUrl(out, displayName);
    try {
      const child = spawn(py(), ['-u', scriptPath, target, out, String(interval), String(width)], {
        windowsHide: true,
        env: { ...process.env, WINLIVE_PARENT_WATCH: '1', PYTHONIOENCODING: 'utf-8' }, // ③
      });
      child.stdout.on('data', (d) => {
        for (const line of d.toString().split(/\r?\n/)) {
          if (line.trim() && !/\] frame #/.test(line)) log(line.trim()); // ④ 只记状态变化
        }
      });
      child.stderr.on('data', (d) => log('[win-live:err] ' + d.toString().trim().slice(0, 300)));
      child.on('exit', (code) => { procs.delete(id); log(`窗口直播退出(${code}): ${target}`); });
      child.on('error', (err) => { procs.delete(id); log(`窗口直播启动失败: ${err.message}`); });
      procs.set(id, { child, kind: 'window', title: target, name: displayName, out, url, startedAt: Date.now() });
    } catch (err) {
      log('窗口直播启动失败: ' + err.message);
      return '';
    }
    return url;
  }

  function stop(id) {
    const p = procs.get(id);
    if (!p) return;
    try { p.child.kill(); } catch { /* ignore */ }
    procs.delete(id);
  }

  function stopTarget(target) {
    for (const [id, p] of [...procs.entries()]) if (p.title === target) stop(id);
  }

  function stopAll() {
    const n = procs.size;
    for (const id of [...procs.keys()]) stop(id);
    return n;
  }

  return {
    listWindows,
    startDesktop,
    startWindow,
    stop,
    stopTarget,
    stopAll,
    count: () => procs.size,
    list: () => [...procs.entries()].map(([id, p]) => ({ id, kind: p.kind, title: p.title, name: p.name, url: p.url || '' })),
  };
}

module.exports = { createLiveManager };
