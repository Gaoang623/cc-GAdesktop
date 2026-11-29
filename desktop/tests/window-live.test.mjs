// 复审验证：window-live.py 的 proc: 匹配 / 目录自动创建 / 原子替换 / 父进程看门狗
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const PY = 'C:/Users/21036/AppData/Local/Programs/Python/Python311/python.exe';
const DIR = path.join(os.tmpdir(), 'ccgadesktop-wl-test');
const out = path.join(DIR, 'sub', 'win_live_proc-electron-exe.jpg'); // 目录不存在：应自动创建
fs.rmSync(DIR, { recursive: true, force: true });
const child = spawn(PY, ['-u', 'D:/ccgadesktop/desktop/scripts/window-live.py', 'proc:electron.exe', out, '0.5', '900'],
  { windowsHide: true, env: { ...process.env, WINLIVE_PARENT_WATCH: '1', PYTHONIOENCODING: 'utf-8' } });
let log = '';
let tClose = 0;
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += '[err] ' + d; });
child.on('exit', (code) => {
  console.log(log.trim());
  console.log(`→ 关闭 stdin 后进程退出 code=${code}，距关闭 ${Date.now() - tClose}ms`);
  const st = fs.existsSync(out) ? fs.statSync(out) : null;
  console.log(st ? `✓ 帧文件已生成（目录自动创建）: ${st.size} 字节` : '✗ 没有帧文件');
  console.log(fs.existsSync(out + '.tmp') ? '✗ 残留 .tmp' : '✓ 无 .tmp 残留（原子替换）');
});
setTimeout(() => { tClose = Date.now(); child.stdin.end(); }, 2500); // 模拟"父进程退出/被强杀"
