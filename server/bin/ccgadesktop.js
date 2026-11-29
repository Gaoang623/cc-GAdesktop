#!/usr/bin/env node

import { createServer } from 'node:net';
import { exec } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Parse arguments ──────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  let port = null;

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--port' || args[i] === '-p') && args[i + 1]) {
      port = parseInt(args[i + 1], 10);
      if (isNaN(port) || port < 1 || port > 65535) {
        console.error(`错误: 无效端口号 "${args[i + 1]}"，请使用 1-65535 之间的数字`);
        process.exit(1);
      }
      i++;
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log(`
ccgadesktop - Claude Code Web UI

用法:
  ccgadesktop              启动服务 (默认端口 3000)
  ccgadesktop -p <port>    使用指定端口启动
  ccgadesktop --port <port>  同上

选项:
  -p, --port <port>   指定端口号 (1-65535)
  -h, --help          显示帮助信息
`);
      process.exit(0);
    } else {
      console.error(`未知参数: ${args[i]}\n使用 ccgadesktop --help 查看帮助`);
      process.exit(1);
    }
  }

  return { port };
}

// ── Find available port ──────────────────────────────────────────────

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const tester = createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port);
  });
}

async function findAvailablePort(startPort) {
  const maxPort = 65535;
  for (let port = startPort; port <= maxPort; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
    console.log(`端口 ${port} 已被占用，尝试 ${port + 1}...`);
  }
  console.error('错误: 没有可用的端口 (3000-65535)');
  process.exit(1);
}

// ── Open browser ─────────────────────────────────────────────────────

function openBrowser(url) {
  const platform = process.platform;
  let command;
  if (platform === 'darwin') {
    command = `open "${url}"`;
  } else if (platform === 'win32') {
    command = `start "" "${url}"`;
  } else {
    command = `xdg-open "${url}"`;
  }
  exec(command, (err) => {
    if (err) {
      console.log(`请手动打开浏览器访问: ${url}`);
    }
  });
}

// ── Main ─────────────────────────────────────────────────────────────

const { port: userPort } = parseArgs();
const startPort = userPort || parseInt(process.env.PORT, 10) || 3000;
const port = userPort ? await findAvailablePort(startPort) : await findAvailablePort(startPort);

startServer(port, (p) => {
  const url = `http://localhost:${p}`;
  openBrowser(url);
});
