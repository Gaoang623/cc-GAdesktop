import test from 'node:test';
import assert from 'node:assert/strict';
import { extractArtifactPath, isMediaPath } from './artifact-path.js';

test('从 codex-image 的 JSON 结果里取 path', () => {
  const text = JSON.stringify({ path: 'D:\\cc-images\\codex-1.png', mimeType: 'image/png', bytes: 10 });
  assert.equal(extractArtifactPath([{ type: 'text', text }]), 'D:\\cc-images\\codex-1.png');
});

test('从普通文本里取绝对路径', () => {
  assert.equal(
    extractArtifactPath([{ type: 'text', text: 'Saved to D:\\cc-images\\codex-2.webp (done)' }]),
    'D:\\cc-images\\codex-2.webp',
  );
});

test('兼容 JSON 转义后的双反斜杠', () => {
  const text = 'Saved to D:\\\\cc-images\\\\codex-3.png';
  assert.equal(extractArtifactPath([{ type: 'text', text }]), 'D:\\cc-images\\codex-3.png');
});

test('不接受非媒体后缀', () => {
  assert.equal(extractArtifactPath([{ type: 'text', text: 'File created at D:\\tmp\\notes.md' }]), '');
});

test('不把 https://...pdf 误识别成 s:// 本地路径', () => {
  assert.equal(
    extractArtifactPath([{ type: 'text', text: 'See https://www.janestreet.com/static/pdfs/trading-interview.pdf for details' }]),
    '',
  );
  assert.equal(isMediaPath('s://www.janestreet.com/static/pdfs/trading-interview.pdf'), false);
  assert.equal(isMediaPath('D://cc-images/a.png'), false);
});

test('正斜杠本地路径仍支持', () => {
  assert.equal(extractArtifactPath('D:/cc-images/a.png'), 'D:/cc-images/a.png');
});

test('支持字符串 content', () => {
  assert.equal(extractArtifactPath('D:\\cc-images\\codex-4.jpg'), 'D:\\cc-images\\codex-4.jpg');
});

test('isMediaPath 只认绝对路径', () => {
  assert.equal(isMediaPath('D:\\cc-images\\a.png'), true);
  assert.equal(isMediaPath('images/a.png'), false);
  assert.equal(isMediaPath('D:\\tmp\\a.txt'), false);
});

test('错误结果不产出 artifactPath 的约定由调用方处理', () => {
  assert.equal(extractArtifactPath(''), '');
  assert.equal(extractArtifactPath(null), '');
});
