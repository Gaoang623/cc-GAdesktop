'use strict';
// CDP 端点探活与目标列表（供启动自检与“CDP 状态”菜单使用）
const config = require('../config');

async function fetchJson(url, timeoutMs = 3000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function verifyCdpReady() {
  try {
    const v = await fetchJson(`http://127.0.0.1:${config.CDP_PORT}/json/version`);
    return { ok: true, browser: v.Browser || '' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function listPageTargets() {
  const all = await fetchJson(`http://127.0.0.1:${config.CDP_PORT}/json/list`);
  return all.filter((t) => t.type === 'page');
}

module.exports = { verifyCdpReady, listPageTargets };
