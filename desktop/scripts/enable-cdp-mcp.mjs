#!/usr/bin/env node
// ──────────────────────────────────────────────────────────────
// chrome-devtools MCP 启用器（幂等、可回滚）
//   启用：把 chrome-devtools 从 ~/.mcp-disabled-backup.json 搬回 ~/.mcp.json，
//         并规范化 args 追加 --browserUrl（默认指向过滤代理 127.0.0.1:9223）
//   回滚：--disable 搬回备份（等价于在 ccgadesktop 界面里关掉该 MCP）
// 用法：
//   node scripts/enable-cdp-mcp.mjs                    # dry-run 预览
//   node scripts/enable-cdp-mcp.mjs --apply            # 实际写入（两文件先备份）
//   node scripts/enable-cdp-mcp.mjs --disable --apply  # 关闭并搬回备份
//   --browser-url http://127.0.0.1:9223                # 覆盖地址
// ──────────────────────────────────────────────────────────────
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const MCP = path.join(homedir(), '.mcp.json');
const BACKUP = path.join(homedir(), '.mcp-disabled-backup.json');
const NAME = 'chrome-devtools';

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const disable = argv.includes('--disable');
const urlIdx = argv.indexOf('--browser-url');
const BROWSER_URL = urlIdx >= 0 && argv[urlIdx + 1] ? argv[urlIdx + 1] : 'http://127.0.0.1:9223';

const load = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; } };
const cfg = load(MCP);
const backup = load(BACKUP);
cfg.mcpServers = cfg.mcpServers || {};

function stripBrowserUrl(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--browserUrl' || a === '--browser-url') { i++; continue; }
    out.push(a);
  }
  return out;
}

if (disable) {
  if (cfg.mcpServers[NAME]) {
    backup[NAME] = cfg.mcpServers[NAME];
    delete cfg.mcpServers[NAME];
  }
  console.log('已把 ' + NAME + ' 移入 disabled-backup（等价于在 ccgadesktop 里关闭）');
} else {
  const src = backup[NAME] || cfg.mcpServers[NAME];
  if (!src) {
    console.error('找不到 ' + NAME + ' 配置（~/.mcp.json 与 disabled-backup 里都没有）');
    process.exit(1);
  }
  cfg.mcpServers[NAME] = {
    ...src,
    args: [...stripBrowserUrl(src.args || []), '--browserUrl', BROWSER_URL],
  };
  delete backup[NAME];
  console.log('已启用 ' + NAME + '，--browserUrl = ' + BROWSER_URL);
}

if (!apply) {
  console.log('\n[dry-run] 预览：');
  console.log('  ~/.mcp.json[' + NAME + '] =', JSON.stringify(cfg.mcpServers[NAME], null, 2));
  console.log('  disabled-backup[' + NAME + '] =', backup[NAME] ? '(仍在)' : '(已移除)');
  console.log('\n加 --apply 实际写入（会先给两个文件做时间戳备份）。');
  process.exit(0);
}

const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
if (existsSync(MCP)) copyFileSync(MCP, `${MCP}.bak-ccgadesktop-${ts}`);
if (existsSync(BACKUP)) copyFileSync(BACKUP, `${BACKUP}.bak-ccgadesktop-${ts}`);
writeFileSync(MCP, JSON.stringify(cfg, null, 2));
writeFileSync(BACKUP, JSON.stringify(backup, null, 2));
console.log('✅ 已写入。备份：*.bak-ccgadesktop-' + ts);
