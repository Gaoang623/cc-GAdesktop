// 回归测试：fork 的 deriveWebUrl（工具调用 → 面板要打开的真实网页）
// 用法: node tests/web-url.test.mjs
import fs from 'node:fs';
const src = fs.readFileSync(`${(process.env.CCGADESKTOP_SERVER || 'D:/ccgadesktop/server')}/server/ws-handler.js`, 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf('function deriveWebUrl(');
const end = src.indexOf('\n}\n', start) + 2;
const deriveWebUrl = new Function(src.slice(start, end) + '\nreturn deriveWebUrl;')();

const cases = [
  // 用户实际遇到的：另一个窗口用 GitHub API 看仓库
  ['mcp__github__get_file_contents', { owner: 'Rice-dog', repo: 'code-codex', path: '' }, 'https://github.com/Rice-dog/code-codex'],
  ['mcp__github__get_file_contents', { owner: 'Rice-dog', repo: 'code-codex', path: 'README.md' }, 'https://github.com/Rice-dog/code-codex/blob/HEAD/README.md'],
  ['mcp__github__get_file_contents', { owner: 'o', repo: 'r', path: 'crates/launcher/src', branch: 'dev' }, 'https://github.com/o/r/blob/dev/crates/launcher/src'],
  ['mcp__github__list_commits', { owner: 'o', repo: 'r', perPage: 15 }, 'https://github.com/o/r/commits/HEAD'],
  ['mcp__github__get_pull_request', { owner: 'o', repo: 'r', pull_number: 26 }, 'https://github.com/o/r/pull/26'],
  ['mcp__github__search_repositories', { query: 'claude code webui' }, 'https://github.com/search?type=repositories&q=claude%20code%20webui'],
  ['WebFetch', { url: 'https://example.com/a?b=1', prompt: 'x' }, 'https://example.com/a?b=1'],
  ['WebFetch', { url: 'javascript:alert(1)' }, ''],
  ['WebSearch', { query: 'electron 44' }, 'https://www.bing.com/search?q=electron%2044'],
  ['mcp__tavily__tavily_extract', { urls: ['https://a.com', 'https://b.com'] }, 'https://a.com'],
  ['mcp__playwright__browser_navigate', { url: 'https://github.com' }, 'https://github.com'],
  ['mcp__panel__panel_navigate', { url: 'https://github.com' }, ''],   // 面板工具自己就在面板里，不重复
  ['Bash', { command: 'curl https://x.com' }, ''],
  ['mcp__blender__blender_get_version', {}, ''],
];
let fail = 0;
for (const [tool, input, want] of cases) {
  const got = deriveWebUrl(tool, input);
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? '✓' : '✗'} ${tool.padEnd(36)} → ${got || '（不打开）'}${ok ? '' : `   期望 ${want}`}`);
}
console.log(`\n${fail ? '✗' : '✓'} web-url：${cases.length - fail} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
