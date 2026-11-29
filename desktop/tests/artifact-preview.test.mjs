// 回归测试：本地文件预览（白名单 / MIME / HTTP 端点 / 跨目录拒绝）
// 用法: node --test tests/artifact-preview.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startStartPageServer } = require('../src/panel/start-page.js');
const {
  isUnderDirectory,
  isAllowedPreviewPath,
  mimeForPath,
  isImagePath,
  isVideoPath,
  isPreviewableArtifact,
  isArtifactTool,
} = require('../src/panel/preview-files.js');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('preview-files: 白名单与 MIME', () => {
  const dirs = ['D:\\cc-images'];
  assert.equal(isAllowedPreviewPath('D:\\cc-images\\a.png', dirs), true);
  assert.equal(isAllowedPreviewPath('D:\\CC-IMAGES\\a.png', dirs), true); // Windows 大小写不敏感
  assert.equal(isAllowedPreviewPath('D:\\cc-images-evil\\a.png', dirs), false);
  assert.equal(isAllowedPreviewPath('D:\\cc-images\\..\\Windows\\win.ini', dirs), false);
  assert.equal(isAllowedPreviewPath('relative\\a.png', dirs), false);
  assert.equal(isAllowedPreviewPath('', dirs), false);

  // 面板截图目录判定（自动预览要跳过 screenshot 产物）
  assert.equal(isUnderDirectory('D:\\ccgadesktop截图\\panel-1.png', 'D:\\ccgadesktop截图'), true);
  assert.equal(isUnderDirectory('d:\\ccgadesktop截图\\panel-1.png', 'D:\\ccgadesktop截图'), true);
  assert.equal(isUnderDirectory('D:\\ccgadesktop截图-evil\\panel-1.png', 'D:\\ccgadesktop截图'), false);

  assert.equal(mimeForPath('a.PNG'), 'image/png');
  assert.equal(mimeForPath('a.svg'), 'image/svg+xml');
  assert.equal(mimeForPath('a.mp4'), 'video/mp4');
  assert.equal(mimeForPath('a.pdf'), 'application/pdf');
  assert.equal(mimeForPath('a.unknown'), 'application/octet-stream');

  assert.equal(isImagePath('a.webp'), true);
  assert.equal(isVideoPath('a.webm'), true);
  assert.equal(isPreviewableArtifact('a.docx'), true);
  assert.equal(isPreviewableArtifact('a.md'), false); // 文本/源码不自动抢面板

  // 只有生成/导出/渲染类工具才自动预览；目录列举/写文件不抢面板
  assert.equal(isArtifactTool('mcp__codex-image__generate_image'), true);
  assert.equal(isArtifactTool('mcp__document-skills__pptx'), true);
  assert.equal(isArtifactTool('mcp__blender__render_frame'), true);
  assert.equal(isArtifactTool('PowerShell'), false);
  assert.equal(isArtifactTool('Write'), false);
  assert.equal(isArtifactTool(''), false);
});

test('start-page: 预览页、文件端点、白名单与 reveal', async (t) => {
  const tempDir = path.join('D:\\tmp', `artifact-preview-test-${process.pid}`);
  fs.mkdirSync(tempDir, { recursive: true });
  const sample = path.join(tempDir, 'sample.png');
  fs.writeFileSync(sample, PNG_1X1);

  let revealed = '';
  const { port, server } = await startStartPageServer({
    onOpenTab: () => {},
    live: null,
    panel: null,
    previewDirs: [tempDir],
    reveal: (filePath) => { revealed = filePath; },
    startPort: 0,
    log: () => {},
  });

  t.after(() => {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const page = await request(port, 'GET', '/artifact-view.html');
  assert.equal(page.status, 200);
  assert.match(page.body.toString('utf8'), /文件预览/);

  const file = await request(port, 'GET', '/panel/file?path=' + encodeURIComponent(sample));
  assert.equal(file.status, 200);
  assert.equal(file.headers['content-type'], 'image/png');
  assert.equal(file.body.length, PNG_1X1.length);
  assert.deepEqual(file.body, PNG_1X1);

  const head = await request(port, 'HEAD', '/panel/file?path=' + encodeURIComponent(sample));
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers['content-length']), PNG_1X1.length);

  const denied = await request(port, 'GET', '/panel/file?path=' + encodeURIComponent('C:\\Windows\\win.ini'));
  assert.equal(denied.status, 403);

  const traversal = await request(port, 'GET', '/panel/file?path=' + encodeURIComponent(path.join(tempDir, '..', 'Windows', 'win.ini')));
  assert.equal(traversal.status, 403);

  const revealOk = await request(port, 'POST', '/panel/reveal', { path: sample });
  assert.equal(revealOk.status, 200);
  assert.equal(revealed, sample);

  const revealDenied = await request(port, 'POST', '/panel/reveal', { path: 'C:\\Windows\\win.ini' });
  assert.equal(revealDenied.status, 403);
});
