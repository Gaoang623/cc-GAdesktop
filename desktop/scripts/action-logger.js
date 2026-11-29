'use strict';
// ──────────────────────────────────────────────────────────────
// [已停用 · 2026-09-23 复审] 原 Claude Code PostToolUse 钩子：把工具调用写成 JSONP 供监视器读取，
// 并在"新一轮工作"时 POST /tabs/open 打开 file:// 版监视器。
//
// 现在由 ccgadesktop 原生事件流（/tool-events SSE）+ 桌面应用自身判断接管，这个钩子已经多余：
//   · 监视器页已去掉 JSONP 兜底；file:// 版监视器也连不上已加固的事件流
//   · 钩子每次工具调用都要多起一个 node 进程
// 钩子条目保存在 cc-switch 的「通用配置(Claude)」里（切到套用通用配置的供应商时会被写回 settings.json），
// 为保证无论如何都无副作用，脚本本身改为"读完 stdin 立即退出"的空操作。
// 可在 cc-switch → Claude → 通用配置 里删掉这一条钩子，然后删除本文件。
// ──────────────────────────────────────────────────────────────
process.stdin.on('data', () => {});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
setTimeout(() => process.exit(0), 2000).unref();
