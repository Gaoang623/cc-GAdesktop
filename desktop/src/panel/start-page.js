'use strict';
// ──────────────────────────────────────────────────────────────
// 面板本地服务（127.0.0.1，端口被占自动顺延）：
//   页面： /panel-start 起始页 | /tabbar 标签栏 | /live.html 实时画面 | /action-monitor.html AI 操作监视器
//          /artifact-view.html                图片/文件预览（工具生成结果）
//   端点（均拒绝跨站网页调用，见 isCrossSite）：
//          POST /tabs/open {url}              打开任意标签（复用同 URL 标签）
//          POST /live/start {title,open,...}  启动桌面/窗口直播（open=false 只起流不开标签）
//          POST /live/stop  {id}              停止直播
//          GET  /mjpg/:id                     MJPEG 流（<img> 直接播放）
//          GET  /panel/file?path=...          预览白名单内的本地文件（支持 HEAD / Range）
//          POST /panel/reveal {path}          在资源管理器中定位文件
//          GET|POST /panel/*                  原生浏览工具（info/navigate/snapshot/click/fill/eval/screenshot）
// ──────────────────────────────────────────────────────────────
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const { defaultPreviewDirs, isAllowedPreviewPath, mimeForPath } = require('./preview-files');

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (d) => {
      buf += d;
      if (buf.length > limit) req.destroy();
    });
    req.on('end', () => {
      try { resolve(buf ? JSON.parse(buf) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// ── 复审修正：控制端点防"网页跨站调用" ─────────────────────────────
// 浏览器里的任何网站都能向 127.0.0.1 发请求：以前恶意网页可以 POST /panel/eval 在面板
// （带着你的登录态）里执行脚本，或用 <img src=".../tabs/open?url=..."> 给面板塞标签。
// 规则：带 Origin 的请求必须来自本机网页；Sec-Fetch-Site=cross-site 一律拒绝。
// Node 侧调用方（ccgadesktop 的 panel_* 工具）不带这两个头，不受影响。
function isLoopbackOrigin(o) {
  try {
    const u = new URL(o);
    return /^https?:$/.test(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch { return false; }
}
function isCrossSite(req) {
  const origin = req.headers.origin;
  if (origin && !isLoopbackOrigin(origin)) return true; // 含 "null"（file:// 页、沙箱 iframe）
  return req.headers['sec-fetch-site'] === 'cross-site';
}

function startStartPageServer({
  onOpenTab,
  live,
  panel = null, // 面板控制 API（原生浏览工具的桌面侧实现，见 main.js panelApi）
  previewDirs = null, // 允许预览的目录；默认见 preview-files.js
  reveal = null, // (filePath) => void；由 main.js 传入 shell.showItemInFolder
  log = () => {},
  startPort = config.START_PAGE_PORT,
  tries = 10,
} = {}) {
  return new Promise((resolve, reject) => {
    const startHtml = fs.readFileSync(path.join(__dirname, 'start.html'));
    const tabbarHtml = fs.readFileSync(path.join(__dirname, 'tabbar.html'));
    const liveHtml = fs.readFileSync(path.join(__dirname, 'live.html'));
    const allowedPreviewDirs = Array.isArray(previewDirs)
      ? previewDirs
      : (previewDirs ? [previewDirs] : defaultPreviewDirs());
    let port = startPort;

    const server = http.createServer(async (req, res) => {
      const url = (req.url || '/').split('?')[0];
      const json = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      const html = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(body);
      };

      if (url === '/healthz') { res.writeHead(200); res.end('ok'); return; }
      if (url === '/tabbar') return html(200, tabbarHtml);
      if (url === '/live.html') return html(200, liveHtml);
      if (url === '/' || url === '/panel-start') return html(200, startHtml);
      // AI 操作监视器（以 http 提供：ccgadesktop 事件流只对本机 http 页放行跨域；每次现读，改页面刷新即生效）
      if (url === '/action-monitor.html') {
        try { return html(200, fs.readFileSync(path.join(__dirname, 'action-monitor.html'))); }
        catch (e) { return html(500, '监视器页面读取失败: ' + e.message); }
      }
      // 图片/文件预览页（每次现读，改页面刷新即生效）
      if (url === '/artifact-view.html') {
        try { return html(200, fs.readFileSync(path.join(__dirname, 'artifact-view.html'))); }
        catch (e) { return html(500, '预览页面读取失败: ' + e.message); }
      }

      // 以下全是控制/数据端点：拒绝跨站网页调用
      if (isCrossSite(req)) {
        log(`拒绝跨站请求 ${req.method} ${url}（Origin=${req.headers.origin || '-'}）`);
        return json(403, { ok: false, error: 'cross-site request blocked' });
      }

      // ── 本地文件预览：只允许 previewDirs 内的文件；同源页面可访问，跨站已在上面拒绝 ──
      if (url === '/panel/file') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return json(405, { ok: false, error: 'GET/HEAD only' });
        }
        let filePath = '';
        let download = false;
        try {
          const parsed = new URL(req.url || '/', `http://127.0.0.1:${server.address()?.port || startPort}`);
          filePath = parsed.searchParams.get('path') || '';
          download = parsed.searchParams.get('download') === '1';
        } catch { /* ignore */ }
        if (!isAllowedPreviewPath(filePath, allowedPreviewDirs)) {
          return json(403, { ok: false, error: 'path not allowed' });
        }
        // 解析符号链接/目录联接后再校验一次，防止在白名单目录里放一个指向外部的链接。
        let realPath;
        try { realPath = fs.realpathSync(filePath); } catch { return json(404, { ok: false, error: 'file not found' }); }
        if (!isAllowedPreviewPath(realPath, allowedPreviewDirs)) {
          return json(403, { ok: false, error: 'path not allowed' });
        }
        let stat;
        try { stat = fs.statSync(realPath); } catch { return json(404, { ok: false, error: 'file not found' }); }
        if (!stat.isFile()) return json(404, { ok: false, error: 'not a file' });

        const base = path.basename(realPath);
        const headers = {
          'Content-Type': mimeForPath(realPath),
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (download) {
          const ascii = base.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
          headers['Content-Disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
        }

        // 单段 Range（视频拖动进度用）；不支持多段，回退整文件。
        const range = req.headers.range;
        if (range && req.method === 'GET') {
          const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
          if (m) {
            const start = m[1] ? Number(m[1]) : 0;
            const end = m[2] ? Number(m[2]) : stat.size - 1;
            if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && start < stat.size) {
              const last = Math.min(end, stat.size - 1);
              res.writeHead(206, {
                ...headers,
                'Content-Range': `bytes ${start}-${last}/${stat.size}`,
                'Content-Length': last - start + 1,
              });
              fs.createReadStream(realPath, { start, end: last })
                .on('error', () => { try { res.destroy(); } catch { /* ignore */ } })
                .pipe(res);
              return;
            }
          }
        }

        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(realPath)
          .on('error', () => { try { res.destroy(); } catch { /* ignore */ } })
          .pipe(res);
        return;
      }

      if (url === '/panel/reveal') {
        if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
        const body = await readBody(req);
        if (!isAllowedPreviewPath(body.path, allowedPreviewDirs)) {
          return json(403, { ok: false, error: 'path not allowed' });
        }
        let realPath;
        try { realPath = fs.realpathSync(body.path); } catch { return json(404, { ok: false, error: 'file not found' }); }
        if (!isAllowedPreviewPath(realPath, allowedPreviewDirs)) {
          return json(403, { ok: false, error: 'path not allowed' });
        }
        if (typeof reveal !== 'function') return json(503, { ok: false, error: 'reveal unavailable' });
        try {
          reveal(realPath);
          return json(200, { ok: true });
        } catch (e) {
          return json(500, { ok: false, error: (e && e.message) || String(e) });
        }
      }

      // ── 面板控制 API（供 ccgadesktop 原生浏览工具调用；仅 127.0.0.1）──
      if (url.startsWith('/panel/')) {
        if (!panel) return json(503, { ok: false, error: '面板控制未就绪（桌面应用未启用）' });
        const pb = req.method === 'POST' ? await readBody(req) : {};
        try {
          switch (url) {
            case '/panel/info': return json(200, await panel.info());
            case '/panel/navigate': return json(200, await panel.navigate(pb.url));
            case '/panel/snapshot': return json(200, await panel.snapshot());
            case '/panel/click': return json(200, await panel.click(pb.selector));
            case '/panel/fill': return json(200, await panel.fill(pb.selector, pb.value));
            case '/panel/eval': return json(200, await panel.evalJs(pb.code));
            case '/panel/screenshot': return json(200, await panel.screenshot());
            default: return json(404, { ok: false, error: '未知的面板端点: ' + url });
          }
        } catch (e) {
          return json(500, { ok: false, error: (e && e.message) || String(e) });
        }
      }

      // ── 控制端点（仅 127.0.0.1；只收 POST —— GET 版可被网页 <img> 触发）──
      if (url === '/tabs/open') {
        if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
        const body = await readBody(req);
        const u = body.url;
        if (!u) return json(400, { ok: false, error: 'url required' });
        try {
          if (onOpenTab) onOpenTab(u);
          return json(200, { ok: true, url: u });
        } catch (e) {
          return json(500, { ok: false, error: e.message });
        }
      }

      if (url === '/live/start') {
        if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
        const body = await readBody(req);
        if (!live) return json(500, { ok: false, error: 'live service unavailable' });
        try {
          const title = body.title || 'desktop';
          const r = live.start({ title, width: body.width, fps: body.fps });
          const portNow = server.address().port;
          const pageUrl = `http://127.0.0.1:${portNow}/live.html?id=${r.id}&name=${encodeURIComponent(title)}`;
          // open=false：只起流不开标签（工具→视图路由自己决定前台/后台，避免强行抢面板）
          if (onOpenTab && body.open !== false) onOpenTab(pageUrl);
          log(`live start: ${title} → ${r.id}`);
          return json(200, { ok: true, id: r.id, pageUrl });
        } catch (e) {
          return json(500, { ok: false, error: e.message });
        }
      }

      if (url === '/live/stop') {
        if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
        const body = await readBody(req);
        if (live) live.stop(body.id);
        return json(200, { ok: true });
      }

      const m = url.match(/^\/mjpg\/([\w-]+)$/);
      if (m && live) return live.handleMjpg(req, res, m[1]);

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < startPort + tries) {
        port += 1;
        server.listen(port, '127.0.0.1');
      } else {
        reject(err);
      }
    });
    server.on('listening', () => {
      const actual = server.address().port;
      resolve({ port: actual, url: `http://127.0.0.1:${actual}/panel-start`, server });
    });
    server.listen(port, '127.0.0.1');
  });
}

module.exports = { startStartPageServer };
