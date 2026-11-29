'use strict';
// ──────────────────────────────────────────────────────────────
// 窗口实时直播服务
//   ffmpeg(gdigrab) 捕获指定窗口（或整个桌面）→ stdout 的 MJPEG 流
//   → 由本地 HTTP 转发给面板里的 <live.html>（<img> 原生支持 multipart MJPEG）
//   用途：Blender 建模、任何桌面软件的"实时过程"进入面板标签，随时切换查看
// ──────────────────────────────────────────────────────────────
const { spawn, spawnSync } = require('node:child_process');

const FFMPEG = process.env.FFMPEG_PATH || 'C:\\ffmpeg\\bin\\ffmpeg.exe';
// 复审修正：没人看的流自动回收（原来关掉直播标签后 ffmpeg 会一直跑到应用退出）
const IDLE_REAP_MS = 60 * 1000;

function createLiveService({ log = () => {} } = {}) {
  const streams = new Map(); // id → { id, title, proc, clients:Set, emptySince }
  let seq = 0;

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const e of streams.values()) {
      if (e.clients.size === 0 && e.emptySince && now - e.emptySince > IDLE_REAP_MS) {
        log(`[${e.id}] 已 ${Math.round((now - e.emptySince) / 1000)}s 无人观看 → 自动停止（省 CPU）`);
        try { e.proc.kill(); } catch { /* ignore */ }
        e.emptySince = 0;
      }
    }
  }, 15000);
  if (reaper.unref) reaper.unref();

  function start({ title = 'desktop', width = 1280, fps = 5 } = {}) {
    const id = 'live' + (++seq);
    const isDesktop = String(title).toLowerCase() === 'desktop';
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'gdigrab', '-framerate', String(fps),
      '-i', isDesktop ? 'desktop' : `title=${title}`,
      '-vf', `scale=${width}:-2`,
      '-c:v', 'mjpeg', '-q:v', '6',
      '-f', 'mpjpeg', 'pipe:1',
    ];
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    const entry = { id, title, proc, clients: new Set(), emptySince: Date.now() };
    proc.stdout.on('data', (chunk) => {
      for (const res of entry.clients) {
        try { res.write(chunk); } catch { /* ignore */ }
      }
    });
    proc.stderr.on('data', (d) => log(`[${id}] ffmpeg: ` + d.toString().trim().slice(0, 240)));
    proc.on('exit', (code) => {
      log(`[${id}] ffmpeg 退出（code=${code}）`);
      for (const res of entry.clients) { try { res.end(); } catch { /* ignore */ } }
      streams.delete(id);
    });
    proc.on('error', (err) => {
      log(`[${id}] ffmpeg 启动失败: ${err.message}`);
      streams.delete(id);
    });
    streams.set(id, entry);
    log(`[${id}] 开始捕获「${isDesktop ? '整个桌面' : title}」（${fps}fps，宽 ${width}）`);
    return { id };
  }

  function handleMjpg(req, res, id) {
    const entry = streams.get(id);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('no such stream');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=ffmpeg',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    entry.clients.add(res);
    entry.emptySince = 0;
    req.on('close', () => {
      entry.clients.delete(res);
      if (entry.clients.size === 0) entry.emptySince = Date.now();
    });
  }

  function stop(id) {
    if (id) {
      const e = streams.get(id);
      if (e) { try { e.proc.kill(); } catch { /* ignore */ } }
      return;
    }
    for (const e of [...streams.values()]) { try { e.proc.kill(); } catch { /* ignore */ } }
  }

  function stopAll() {
    for (const e of [...streams.values()]) {
      try {
        spawnSync('taskkill', ['/PID', String(e.proc.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
      } catch { /* ignore */ }
      try { e.proc.kill(); } catch { /* ignore */ }
    }
  }

  return { start, handleMjpg, stop, stopAll, count: () => streams.size, has: (id) => streams.has(id) };
}

module.exports = { createLiveService };
