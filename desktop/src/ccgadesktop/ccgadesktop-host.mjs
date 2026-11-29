#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────
// ccgadesktop 服务宿主（独立子进程）
//
// 目的：ccgadesktop 官方的 bin/ccgadesktop.js 会“无条件打开系统浏览器”，没有开关。
// 这里绕过它，直接 import server/index.js 的 startServer()：
//   · 不修改 ccgadesktop 任何文件
//   · 不弹系统浏览器
//   · 与 Electron 主进程用 stdout 的 "READY <port>" 行握手
// ──────────────────────────────────────────────────────────────
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
function argVal(name, def) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}
const port = Number(argVal('--port', '3010'));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[ccgadesktop-host] 非法端口: ${argVal('--port', '')}`);
  process.exit(1);
}

// 父进程看门狗：Electron 异常退出时不留下孤儿进程
const parentPid = process.ppid;
if (parentPid && parentPid > 0) {
  setInterval(() => {
    try { process.kill(parentPid, 0); } catch { process.exit(0); }
  }, 5000).unref();
}

// 服务端目录优先级：环境变量 → monorepo 的 server/ → 旧本地路径 → npm 全局包
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MONOREPO_DIR = path.resolve(HERE, '..', '..', '..', 'server');
const LEGACY_DIR = 'D:\\ccgadesktop\\server';
const NPM_DIR = path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'cc-gadesktop-server');

function findServerIndex() {
  const candidates = [
    process.env.CCGADESKTOP_DIR,
    MONOREPO_DIR,
    LEGACY_DIR,
    NPM_DIR,
  ].filter(Boolean);
  for (const dir of candidates) {
    const idx = path.join(dir, 'server', 'index.js');
    if (existsSync(idx)) {
      const tag = dir === MONOREPO_DIR ? '  (monorepo)' : dir === LEGACY_DIR ? '  (legacy path)' : '';
      console.log(`[ccgadesktop-host] 源码目录: ${dir}${tag}`);
      return idx;
    }
  }
  return null;
}

process.on('uncaughtException', (err) => {
  console.error('[ccgadesktop-host] 启动异常:', (err && err.message) || err);
  process.exit(1);
});

const indexFile = findServerIndex();
if (!indexFile) {
  console.error('[ccgadesktop-host] 未找到 ccgadesktop 的 server/index.js（可用 CCGADESKTOP_DIR 环境变量指定安装目录）');
  process.exit(1);
}

const { startServer } = await import(pathToFileURL(indexFile).href);
startServer(port, (p) => {
  console.log(`READY ${p}`);
});
