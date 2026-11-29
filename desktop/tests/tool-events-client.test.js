// 回归：工具事件客户端必须放行带 artifactPath 的 end 事件（否则生成图片不会自动预览）
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isRoutableEvent } = require('../src/panel/tool-events-client.js');

test('start 事件（带 tool）放行', () => {
  assert.equal(isRoutableEvent({ phase: 'start', tool: 'mcp__codex-image__generate_image' }), true);
});

test('end 事件带 artifactPath 放行', () => {
  assert.equal(
    isRoutableEvent({ phase: 'end', ok: true, artifactPath: 'D:\\cc-images\\a.png' }),
    true,
  );
});

test('普通 end / turn / null 不放行', () => {
  assert.equal(isRoutableEvent({ phase: 'end', ok: true }), false);
  assert.equal(isRoutableEvent({ kind: 'turn' }), false);
  assert.equal(isRoutableEvent(null), false);
});
