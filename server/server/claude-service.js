import { query, listSessions, getSessionMessages, renameSession, deleteSession, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { existsSync, readdirSync, statSync, mkdirSync, readFileSync, writeFileSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { exec } from 'node:child_process';
import {
  ALL_EFFORT_LEVELS,
  EFFORT_CAPABILITY_BY_LEVEL,
  rememberCapability,
  getFreshCapability,
  listCachedCapabilities,
  forgetCapability,
  probeModelEfforts,
  rememberInconclusive,
  recentlyInconclusive,
} from './effort-capabilities.js';

/**
 * Session token-usage extraction.
 *
 * Claude Code stores each session as an append-only JSONL transcript under
 * ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl. Every assistant line carries
 * a `message.usage` object with input/output/cache token counts. We sum those,
 * cache the result on disk keyed by (file size, mtime), and read incrementally
 * on subsequent calls so a 47MB transcript isn't re-parsed on every refresh.
 */

const usageCache = new Map();       // sessionId → { size, mtimeMs, totals }
const parsing = new Map();          // sessionId → in-flight Promise (dedupe)
const transcriptPathCache = new Map(); // sessionId → absolute .jsonl path
const CACHE_FILE = join(homedir(), '.ccgadesktop', 'usage-cache.json');

function loadUsageCache() {
  try {
    const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    for (const [sessionId, entry] of Object.entries(data)) {
      if (entry && entry.totals) usageCache.set(sessionId, entry);
    }
  } catch {
    // First run or unreadable cache — ignore
  }
}

let cacheSaveTimer = null;
function scheduleUsageCacheSave() {
  if (cacheSaveTimer) return;
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null;
    try {
      mkdirSync(dirname(CACHE_FILE), { recursive: true });
      writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(usageCache)));
    } catch {}
  }, 500);
}

function findTranscriptPath(sessionId) {
  if (transcriptPathCache.has(sessionId)) {
    const cached = transcriptPathCache.get(sessionId);
    if (existsSync(cached)) return cached;
    transcriptPathCache.delete(sessionId);
  }
  const projectsDir = join(homedir(), '.claude', 'projects');
  let dirs;
  try {
    dirs = readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const candidate = join(projectsDir, dir, `${sessionId}.jsonl`);
    if (existsSync(candidate)) {
      transcriptPathCache.set(sessionId, candidate);
      return candidate;
    }
  }
  return null;
}

function parseUsageLine(line) {
  if (!line || line[0] !== '{') return null;
  try {
    const obj = JSON.parse(line);
    const usage = obj.message?.usage || obj.usage;
    if (!usage || typeof usage !== 'object') return null;
    return {
      input: usage.input_tokens || 0,
      output: usage.output_tokens || 0,
      cacheRead: usage.cache_read_input_tokens || 0,
      cacheWrite: usage.cache_creation_input_tokens || 0,
    };
  } catch {
    return null;
  }
}

function parseUsageFile(filePath, startByte = 0) {
  return new Promise((resolve, reject) => {
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const stream = createReadStream(filePath, { encoding: 'utf8', start: startByte });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const u = parseUsageLine(line);
      if (u) {
        totals.input += u.input;
        totals.output += u.output;
        totals.cacheRead += u.cacheRead;
        totals.cacheWrite += u.cacheWrite;
      }
    });
    rl.on('close', () => resolve(totals));
    rl.on('error', reject);
  });
}

function toUsageDto(totals) {
  if (!totals) return null;
  return {
    inputTokens: totals.input || 0,
    outputTokens: totals.output || 0,
    cacheReadInputTokens: totals.cacheRead || 0,
    cacheCreationInputTokens: totals.cacheWrite || 0,
  };
}

/** Fast, non-blocking lookup that only hits the cache (no parsing). */
export function getCachedSessionUsage(sessionId) {
  const cached = usageCache.get(sessionId);
  if (!cached) return null;
  const filePath = findTranscriptPath(sessionId);
  if (!filePath) return null;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (st.size === cached.size && st.mtimeMs === cached.mtimeMs) {
    return toUsageDto(cached.totals);
  }
  return null;
}

/** Full async lookup — parses (or incrementally appends) when the file changed. */
export function getSessionUsage(sessionId) {
  const filePath = findTranscriptPath(sessionId);
  if (!filePath) return Promise.resolve(null);

  let st;
  try {
    st = statSync(filePath);
  } catch {
    return Promise.resolve(null);
  }

  const cached = usageCache.get(sessionId);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return Promise.resolve(toUsageDto(cached.totals));
  }

  if (parsing.has(sessionId)) return parsing.get(sessionId);

  const promise = (async () => {
    let totals;
    if (cached && st.size > cached.size && cached.size > 0) {
      // Append-only transcript: only read the bytes added since last time.
      const inc = await parseUsageFile(filePath, cached.size);
      totals = {
        input: cached.totals.input + inc.input,
        output: cached.totals.output + inc.output,
        cacheRead: cached.totals.cacheRead + inc.cacheRead,
        cacheWrite: cached.totals.cacheWrite + inc.cacheWrite,
      };
    } else {
      totals = await parseUsageFile(filePath, 0);
    }
    usageCache.set(sessionId, { size: st.size, mtimeMs: st.mtimeMs, totals });
    scheduleUsageCacheSave();
    return toUsageDto(totals);
  })()
    .catch(() => null)
    .finally(() => parsing.delete(sessionId));

  parsing.set(sessionId, promise);
  return promise;
}

loadUsageCache();

/**
 * Read configured MCP servers directly from the local config files.
 *
 * The Agent SDK's mcpServerStatus() reports an empty list in this setup, so
 * ccgadesktop falls back to parsing the same files `claude mcp list` reads:
 * ~/.mcp.json, ~/.claude.json (mcpServers) and <cwd>/.mcp.json.
 * Secrets (env blocks) are intentionally NOT forwarded to the client.
 */
export function getConfiguredMcpServers(cwd) {
  const byName = new Map();
  const ingest = (obj) => {
    const mcp = obj && obj.mcpServers;
    if (!mcp || typeof mcp !== 'object') return;
    for (const [name, cfg] of Object.entries(mcp)) {
      if (byName.has(name)) continue;
      byName.set(name, {
        name,
        status: 'pending',
        tools: [],
        command: (cfg && cfg.command) || '',
      });
    }
  };

  try { ingest(JSON.parse(readFileSync(join(homedir(), '.mcp.json'), 'utf8'))); } catch {}
  try { ingest(JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'))); } catch {}
  if (cwd) { try { ingest(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8'))); } catch {} }

  // Include disabled servers (from backup) so the frontend can still show
  // them with a toggle to re-enable.
  try {
    const backup = JSON.parse(readFileSync(MCP_DISABLED_BACKUP, 'utf8'));
    for (const [name, cfg] of Object.entries(backup || {})) {
      if (byName.has(name)) continue;
      byName.set(name, {
        name,
        status: 'disabled',
        tools: [],
        command: (cfg && cfg.command) || '',
      });
    }
  } catch {}

  return [...byName.values()];
}

/**
 * Ask the Claude Code CLI for live MCP server health and parse the output:
 *
 *   gpt-image-2: cmd /c npx -y @flownex-ai/mcp-gpt-image-2 - ✔ Connected
 *   github: cmd /c npx -y @modelcontextprotocol/server-github - ✔ Connected
 *
 * Never forwards secrets — only name/status/command.
 */
function getMcpStatusFromCli() {
  return new Promise((resolve) => {
    exec('claude mcp list', { timeout: 30000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) { resolve([]); return; }
      const out = [];
      for (const line of (stdout || '').split(/\r?\n/)) {
        const m = line.match(/^([\w.-]+):\s+(.+?)\s+[✔✓✖✗]\s+(\w+)\s*$/);
        if (!m) continue;
        const statusText = (m[3] || '').toLowerCase();
        out.push({
          name: m[1],
          status: statusText === 'connected' ? 'connected' : statusText === 'failed' ? 'failed' : 'pending',
          tools: [],
          command: (m[2] || '').trim(),
        });
      }
      resolve(out);
    });
  });
}

let mcpStatusCache = { at: 0, servers: [] };
const MCP_STATUS_TTL_MS = 20000;

/**
 * Merge config-file MCP list with live CLI status (cached for a short TTL so
 * we don't run a full `claude mcp list` health check on every session refresh).
 */
export async function getMcpStatusMerged(cwd) {
  const now = Date.now();
  if (now - mcpStatusCache.at < MCP_STATUS_TTL_MS && mcpStatusCache.servers.length) {
    return mcpStatusCache.servers;
  }

  const configured = getConfiguredMcpServers(cwd);
  let live = [];
  try {
    live = await getMcpStatusFromCli();
  } catch {
    live = [];
  }

  const map = new Map(configured.map(s => [s.name, s]));
  for (const s of live) {
    const cur = map.get(s.name) || { name: s.name, status: 'pending', tools: [], command: '' };
    cur.status = s.status;
    cur.tools = cur.tools || [];
    cur.command = s.command || cur.command || '';
    map.set(s.name, cur);
  }

  const merged = [...map.values()];
  mcpStatusCache = { at: now, servers: merged };
  return merged;
}

/**
 * List personal skills installed under ~/.claude/skills by scanning each
 * directory's SKILL.md frontmatter (name + description).
 */
function parseSkillMd(filePath, fallbackName) {
  try {
    const text = readFileSync(filePath, 'utf8');
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    let name = fallbackName;
    let description = '';
    if (fm) {
      const body = fm[1];
      const strip = (v) => {
        v = v.trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        return v;
      };
      const nm = body.match(/^name:\s*([^\r\n]+)$/m);
      const ds = body.match(/^description:\s*([^\r\n]*)$/m);
      if (nm) name = strip(nm[1]);
      if (ds) description = strip(ds[1]);
    }
    return { name, description, argumentHint: '' };
  } catch {
    return { name: fallbackName, description: '', argumentHint: '' };
  }
}

export function getPersonalSkills() {
  const skillsDir = join(homedir(), '.claude', 'skills');
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const skills = [];
  for (const entry of entries) {
    // Accept directories and symlinks (npx skills installs some as links).
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillMd = join(skillsDir, entry.name, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    skills.push(parseSkillMd(skillMd, entry.name));
  }
  return skills;
}

/** Scan installed plugin caches, but only their Claude Code `skills/` dirs. */
export function getPluginSkills() {
  const cacheDir = join(homedir(), '.claude', 'plugins', 'cache');
  const results = new Map(); // name → skill entry (dedupe)

  let marketplaces;
  try {
    marketplaces = readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const mp of marketplaces) {
    if (!mp.isDirectory()) continue;
    const mpPath = join(cacheDir, mp.name);

    let plugins;
    try {
      plugins = readdirSync(mpPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const plugin of plugins) {
      if (!plugin.isDirectory()) continue;
      const pluginPath = join(mpPath, plugin.name);

      let versions;
      try {
        versions = readdirSync(pluginPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const version of versions) {
        if (!version.isDirectory()) continue;
        const skillsDir = join(pluginPath, version.name, 'skills');
        if (!existsSync(skillsDir)) continue;

        let skillDirs;
        try {
          skillDirs = readdirSync(skillsDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const sd of skillDirs) {
          if (!sd.isDirectory() && !sd.isSymbolicLink()) continue;
          const skillMd = join(skillsDir, sd.name, 'SKILL.md');
          if (!existsSync(skillMd)) continue;
          const skill = parseSkillMd(skillMd, sd.name);
          if (!results.has(skill.name)) results.set(skill.name, skill);
        }
      }
    }
  }

  return [...results.values()];
}

export function mergeSkillsByName(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const s of list || []) {
      if (!s || !s.name || seen.has(s.name)) continue;
      seen.add(s.name);
      out.push(s);
    }
  }
  return out;
}

/** Personal + plugin skills, freshly scanned from disk. */
export function getLocalSkills() {
  return mergeSkillsByName(getPersonalSkills(), getPluginSkills());
}

const SKILLS_CACHE_FILE = join(homedir(), '.ccgadesktop', 'skills-cache.json');

export function loadCachedSkills() {
  try {
    const data = JSON.parse(readFileSync(SKILLS_CACHE_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function saveCachedSkills(skills) {
  try {
    mkdirSync(dirname(SKILLS_CACHE_FILE), { recursive: true });
    writeFileSync(SKILLS_CACHE_FILE, JSON.stringify(skills || []));
  } catch {}
}

/**
 * Static model IDs removed: these were comeu.ai-specific names that are
 * invalid under other proxies (e.g. api.deepseek.com/anthropic), causing
 * "model name doesn't match proxy" failures and broken tool-calling.
 * The selector now relies on the current proxy's /v1/models
 * (proxyModelsCache) plus the current model from settings.json.
 */
const STATIC_MODEL_IDS = [];

/** Cache of models fetched from the proxy's /v1/models (merged into the list). */
const proxyModelsCache = new Set();
let lastProxyRefreshAttempt = 0;
const PROXY_REFRESH_GAP_MS = 15000; // at most one proxy refresh per 15s

// ── 思考档位（effort）能力：单一真值源 ─────────────────────────────────────
// 背景（2026-10-22 实测）：Claude Code 内核对「第三方中转站」判为 firstParty，
// 于是 supportedModels() 把所有模型都报成 low/medium/high/xhigh/max——即使该模型
// 实际只支持三档。这个错误信息同时会传给 API 请求的 output_config.effort。
//
// 内核提供了 CLAUDE_CODE_MODEL_CAPABILITIES 环境变量，它同时控制两件事：
//   ① supportedModels() 返回的 supportedEffortLevels（前端显示什么）
//   ② 实际请求里 output_config.effort 的取值（真正发出去什么）
// 实测：设 `deepseek*=-max_effort,-xhigh_effort` 后，列表从 5 档降为 3 档，
//       且传 effort=max 时实际发出的是 effort=high。
// 所以把「显示」和「执行」绑到同一份能力表，前端就不可能显示一套、后端跑另一套。
/** 内核认的能力名（其余档位没有独立能力开关，默认可用）。 */

/**
 * 第三方中转站下的「按模型族」档位真值（2026-10-22 定）。
 *
 * 为什么需要这张表：中转站对所有模型都回 200，不校验 effort；
 * 内核又把第三方一律判成 firstParty，导致 supportedModels() 全报 5 档。
 * 所以只能由我们按模型族声明，并让这个声明同时决定「显示」和「实际发送」。
 *
 * 规则语法：`glob=能力,...`；`*` 打底，后面的具体规则覆盖前面的。
 * 目前只给两个档位做了独立能力开关（xhigh/max），low/medium/high 始终可用。
 *
 * 各族的依据（2026-10-23 实测修订）：
 *  - claude-*  Anthropic 官方模型：内核模型目录自带，最准（不干预）
 *  - gpt-*     OpenAI 模型：5 档
 *  - deepseek-* DeepSeek：**实测 5 档全部真实生效**（3 轮均值
 *      low 6118 < medium 9976 < high 13639 < xhigh 14765 < max 28321），
 *      原先按「三档」处理是错的，已改为五档（不加任何禁用）
 *  - 其他国产模型：暂仍按三档，等实测确认后再放宽
 *    （glm/kimi/hy/mimo/minimax/qwen/doubao）
 */
const DEFAULT_MODEL_FAMILY_SPEC = [
  // 只列「需要降到三档」的模型族。不写 `*` 通配 —— 否则会把内核自己判定的
  // 官方模型（如 Opus 4.8 支持五档、Sonnet 4.5 完全不支持）一起改坏。
  // DeepSeek 已实测为五档，不再列在这里。
  'glm*=-max_effort,-xhigh_effort',
  'kimi*=-max_effort,-xhigh_effort',
  'hy*=-max_effort,-xhigh_effort',
  'mimo*=-max_effort,-xhigh_effort',
  'minimax*=-max_effort,-xhigh_effort',
  'qwen*=-max_effort,-xhigh_effort',
  'doubao*=-max_effort,-xhigh_effort',
].join(';');

/** 这些族在中转站下按三档处理（与 DEFAULT_MODEL_FAMILY_SPEC 保持一致）。 */
const THREE_LEVEL_FAMILY_PREFIXES = ['glm', 'kimi', 'hy', 'mimo', 'minimax', 'qwen', 'doubao'];

/** 把模型名归类（只用于展示/诊断，能力判定仍走 glob 规则）。 */
function modelFamily(modelValue) {
  const n = String(modelValue || '').toLowerCase();
  if (n.startsWith('claude')) return 'anthropic';
  if (/^(gpt|o1|o3|o4|chatgpt)/.test(n)) return 'openai';
  if (n.includes('deepseek')) return 'deepseek';
  if (n.startsWith('glm')) return 'zhipu';
  if (n.startsWith('kimi')) return 'moonshot';
  if (/^(hy|hunyuan)/.test(n)) return 'tencent';
  if (n.startsWith('mimo')) return 'xiaomi';
  if (n.startsWith('minimax')) return 'minimax';
  if (n.startsWith('qwen')) return 'qwen';
  return 'other';
}

/**
 * 判断一个 CLAUDE_CODE_MODEL_CAPABILITIES 值是不是「我们自己的产物」。
 *
 * 为什么要判：我们在 createQuery 里会把它写进子进程 env，
 * 而 ccgadesktop 自身的进程如果是从带这个变量的环境启动的（或调试时被设置过），
 * process.env 里就会残留我们生成的表达式 —— 那是**输出**，不是**用户配置**。
 * 若不排除，会把「自己算出来的结论」当成用户意图，导致手动 set / 实测缓存全被绕过。
 *
 * 用户真正手写的配置通常很短（一两条），我们的产物是由
 * DEFAULT_MODEL_FAMILY_SPEC 那种「多族 × -max/-xhigh」生成的。
 */
function isSelfGeneratedSpec(spec) {
  if (!spec) return false;
  const t = String(spec);
  // 我们的族规则特征：同时出现多个族的 -max_effort,-xhigh_effort
  const familyHits = THREE_LEVEL_FAMILY_PREFIXES.filter(p => t.includes(p + '*=')).length;
  if (familyHits >= 2) return true;
  // 单族精确规则（buildMeasuredCapabilityEnv 的产物）：形如 `xxx=-xhigh_effort,-max_effort`
  if (/^[a-z0-9.\-_\[\]]+=(-xhigh_effort,-max_effort|-xhigh_effort)$/i.test(t.trim())) return true;
  return false;
}

/** 只有在「用户真的写了配置」时才返回该值。 */
function userCapabilitySpec(env) {
  const fromSettings = env && env.CLAUDE_CODE_MODEL_CAPABILITIES;
  const fromProcess = typeof process !== 'undefined' && process.env && process.env.CLAUDE_CODE_MODEL_CAPABILITIES;
  const candidate = fromSettings || fromProcess;
  if (!candidate) return null;
  if (isSelfGeneratedSpec(candidate)) return null; // 是我们自己写的，不算用户配置
  return candidate;
}

/** 是否是 Anthropic 官方端点（官方模型自己的能力元数据是准的，不要干预）。 */
function isOfficialAnthropic(env) {
  const base = String((env && env.ANTHROPIC_BASE_URL) || '').toLowerCase();
  if (!base) return true; // 没配 base_url = 直连官方
  return base.includes('api.anthropic.com') || base.includes('anthropic.com');
}

/**
 * 解析 `CLAUDE_CODE_MODEL_CAPABILITIES` 文本为 { glob: Set<level> } 形式。
 * 语法：`glob=cap1,cap2,...;glob2=...`，`-cap` 表示移除；
 * 不带 `=` 的一段对所有模型生效。
 */
function parseCapabilitySpec(spec) {
  const rules = [];
  if (!spec || typeof spec !== 'string') return rules;
  const all = new Set(ALL_EFFORT_LEVELS);
  for (const chunk of spec.split(';')) {
    const part = chunk.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    const glob = eq === -1 ? '*' : part.slice(0, eq).trim();
    const caps = (eq === -1 ? part : part.slice(eq + 1)).split(',').map(s => s.trim()).filter(Boolean);
    for (const cap of caps) {
      // '-max_effort' → 禁用 max；'max_effort' → 显式启用
      const enable = !cap.startsWith('-');
      const name = enable ? cap : cap.slice(1);
      const level = Object.keys(EFFORT_CAPABILITY_BY_LEVEL).find(k => EFFORT_CAPABILITY_BY_LEVEL[k] === name);
      if (!level) continue;
      rules.push({ glob: glob.toLowerCase(), level, enable });
    }
  }
  return { rules, base: all };
}

/** 把 glob 规则套到一个模型名上，得到它实际可用的档位。 */
function levelsFromRules(modelValue, parsed) {
  if (!parsed || !parsed.rules?.length) return ALL_EFFORT_LEVELS.slice();
  const name = String(modelValue || '').toLowerCase();
  const enabled = new Set(ALL_EFFORT_LEVELS);
  for (const rule of parsed.rules) {
    const g = rule.glob;
    const hit = g === '*' || (g.endsWith('*') ? name.startsWith(g.slice(0, -1)) : name === g);
    if (!hit) continue;
    if (rule.enable) enabled.add(rule.level); else enabled.delete(rule.level);
  }
  return ALL_EFFORT_LEVELS.filter(l => enabled.has(l));
}

/**
 * 计算「这个模型到底支持哪些档位」——前端显示与后端执行共用这一份。
 *
 * 优先级（从强到弱）：
 *  1. 用户显式配置 CLAUDE_CODE_MODEL_CAPABILITIES → 完全尊重
 *  2. 官方 Anthropic 端点 → null（交给内核模型目录，最准）
 *  3. **实测缓存**（探测/内核明确结论，未过期）→ 用它
 *  4. 模型族猜测（deepseek/glm/kimi… 三档；其余五档）
 *
 * 第 3 层是「未来自适应」的关键：DS 哪天出了 5 档，探测会把它写进缓存，
 * 前端下一轮就自动变成 5 档——不需要改代码。
 *
 * @param {string} modelValue 模型标识（可能是别名 opus/sonnet，也可能是具体 id）
 * @param {string} [resolvedModel] 别名解析后指向的真实模型（SDK 的 resolvedModel）
 */
export function getEffortPolicy(modelValue, resolvedModel) {
  const env = readSettingsEnv();
  const userSpec = userCapabilitySpec(env);
  if (userSpec) {
    const parsed = parseCapabilitySpec(userSpec);
    return { levels: levelsFromRules(modelValue, parsed), source: 'user-config' };
  }
  if (isOfficialAnthropic(env)) {
    return { levels: null, source: 'sdk' }; // null = 交给 SDK/内核，不覆盖
  }
  // ① 别名（opus/sonnet/haiku/fable/default）优先按它实际指向的模型判断。
  //    必须放在缓存查找**之前**：别名本身不应该有缓存（它指向哪个真实模型
  //    取决于供应商配置），若先查缓存，残留的旧别名条目会盖掉正确结论。
  if (resolvedModel && !sameModelId(modelValue, resolvedModel)) {
    const inner = getEffortPolicy(resolvedModel, null);
    return { ...inner, source: inner.source + '+alias', alias: modelValue, resolved: resolvedModel };
  }
  // ② 实测缓存优先（别名已在上面返回，这里只查具体模型 id）
  const cached = getFreshCapability(modelValue);
  if (cached) {
    return { levels: cached.levels.slice(), source: 'measured', family: modelFamily(modelValue), checkedAt: cached.checkedAt };
  }
  // ③ 内核模型目录认识的官方模型：它自己知道得最准
  if (isKernelKnownModel(modelValue)) {
    return { levels: null, source: 'kernel-catalog' };
  }
  // ④ 模型族猜测
  const family = modelFamily(modelValue);
  if (THREE_LEVEL_FAMILY_PREFIXES.some(p => String(modelValue || '').toLowerCase().startsWith(p))) {
    return { levels: ALL_EFFORT_LEVELS.slice(0, 3), source: 'family-default', family };
  }
  const parsed = parseCapabilitySpec(DEFAULT_MODEL_FAMILY_SPEC);
  return { levels: levelsFromRules(modelValue, parsed), source: 'family-default', family };
}

/** 两个模型 id 是否等价（忽略大小写与 [1M] 后缀）。 */
function sameModelId(a, b) {
  const norm = s => String(s || '').toLowerCase().replace(/\[1m\]/gi, '').trim();
  return norm(a) === norm(b);
}

/**
 * 内核模型目录里是否有这个模型（原样 / 去掉 [1m] 后缀后）。
 * 只用来决定「要不要用我们的族规则覆盖」，不参与档位计算。
 */
function isKernelKnownModel(modelValue) {
  const norm = String(modelValue || '').toLowerCase().replace(/\[1m\]/gi, '');
  // 内核目录里的官方模型（这些名字不带中转站前缀，且不在用户自定义列表里）
  const KNOWN = [
    'sonnet', 'opus', 'haiku', 'fable', 'default', 'sonnet[1m]',
    'claude-sonnet-4-0', 'claude-sonnet-4-5', 'claude-sonnet-4-6',
    'claude-opus-4-0', 'claude-opus-4-1', 'claude-opus-4-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8',
    'claude-haiku-4-5', 'claude-3-5-haiku', 'claude-3-5-haiku-20241022',
  ];
  return KNOWN.includes(norm);
}

/**
 * 生成要注入给内核的 CLAUDE_CODE_MODEL_CAPABILITIES 文本。
 * 返回 null 表示不注入（官方端点交回内核自己判断）。
 *
 * 注意：env 是进程级生效的，而 supportedModels() 会一次列出全部模型。
 * 所以这里只写「中转站自定义模型」的族规则，**不写 `*` 通配**——
 * 否则会把内核自己判定的官方模型（如 Sonnet 4.5 无 effort）一起改掉。
 *
 * 中转站自定义模型名不一定全是 deepseek/glm/kimi：为了让没枚举到的模型
 * 也拿到保守三档，这里对已知族逐个写显式规则。
 */
export function buildCapabilitiesEnvValue() {
  const env = readSettingsEnv();
  const userSpec = userCapabilitySpec(env);
  if (userSpec) return userSpec; // 用户显式配置优先，原样透传
  if (isOfficialAnthropic(env)) return null; // 官方端点不需要干预
  return DEFAULT_MODEL_FAMILY_SPEC;
}

/**
 * 把「某个模型的实测结论」写成内核的能力表达式。
 *
 * 关键：内核的能力表达式是进程级的，一次只能表达一套档位。
 * 但每次 createQuery 都是一次新进程，所以只要在启动前把**当前模型**的结论
 * 写进去即可 —— 这正是「自适应」能落地的地方：
 *   探测到 deepseek 支持 5 档 → 这里写成 5 档 → 内核显示 5 档、实际也发 5 档。
 *
 * @param {string} model 模型名
 * @param {string[]} levels 该模型支持的档位
 * @returns {string|null} 要写入 env 的表达式；null 表示不需要干预
 */
export function buildMeasuredCapabilityEnv(model, levels) {
  if (!Array.isArray(levels)) return null;
  if (isOfficialAnthropic(readSettingsEnv())) return null;
  const disabled = ALL_EFFORT_LEVELS.filter(l => !levels.includes(l))
    .map(l => EFFORT_CAPABILITY_BY_LEVEL[l])
    .filter(Boolean);
  const enabled = ALL_EFFORT_LEVELS.filter(l => levels.includes(l))
    .map(l => EFFORT_CAPABILITY_BY_LEVEL[l])
    .filter(Boolean);
  if (!disabled.length && !enabled.length) return null;
  // 用该模型自己的 glob，避免影响同进程内其他模型
  const glob = escapeGlob(model);
  return [enabled.length ? `${glob}=${enabled.join(',')}` : '', disabled.length ? `${glob}=${disabled.map(d => '-' + d).join(',')}` : '']
    .filter(Boolean).join(';');
}

/** 把模型名转成能力规则里的匹配模式。
 *
 * 内核的写法是「前缀 glob」，`deepseek-v4.1-flash*` 会连带匹配
 * `deepseek-v4.1-flash-vision` 这类同前缀模型 —— 如果它们能力不同就会误伤。
 * 所以这里用**去掉尾部 `*` 的精确名**；只有确定要覆盖一整族时才加 `*`。
 */
function escapeGlob(model) {
  return String(model || '').toLowerCase().replace(/\[1m\]/gi, '').trim();
}

/** 探测当前模型并写入缓存（不阻塞主流程，失败静默）。 */
export async function probeAndLearnModel(model) {
  const env = readSettingsEnv();
  if (isOfficialAnthropic(env)) return null;
  const cached = getFreshCapability(model);
  if (cached) return cached.levels;
  // 最近刚试过且无结论（站点不校验 effort）→ 别每条消息都重试
  if (recentlyInconclusive(model)) return null;
  const baseUrl = env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL;
  const token = env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN;
  const r = await probeModelEfforts(baseUrl, token, model).catch(() => null);
  if (!r) return null;
  if (r.probed && Array.isArray(r.levels)) {
    rememberCapability(model, r.levels, 'probe', r.detail);
    return r.levels;
  }
  // 探测没有区分度/判断不了 → 记负缓存，6 小时内不再重试
  rememberInconclusive(model, r.reason || 'inconclusive');
  return null;
}

// ── 手动确认（用户/诊断用）────────────────────────────────────────────────

/** 列出所有已知能力（缓存 + 当前策略），供诊断/UI 展示。 */
export function describeEffortPolicy(modelValue) {
  const policy = getEffortPolicy(modelValue);
  const cached = getFreshCapability(modelValue);
  return {
    model: modelValue,
    levels: policy.levels,
    source: policy.source,
    family: policy.family || modelFamily(modelValue),
    cached: cached ? { levels: cached.levels, source: cached.source, checkedAt: cached.checkedAt } : null,
    // 当前会注入给内核的能力表达式（决定显示 + 实际发送）
    kernelSpec: Array.isArray(policy.levels) ? buildMeasuredCapabilityEnv(modelValue, policy.levels) : null,
  };
}

/**
 * 手动声明某模型支持哪些档位（写入缓存，source='manual'）。
 * 用于「我知道 DS 升级后支持 5 档，但站点不校验、探测不出来」的情况。
 */
export function setManualCapability(model, levels) {
  const valid = Array.from(new Set((levels || []).filter(l => ALL_EFFORT_LEVELS.includes(l))));
  valid.sort((a, b) => ALL_EFFORT_LEVELS.indexOf(a) - ALL_EFFORT_LEVELS.indexOf(b));
  rememberCapability(model, valid, 'manual', { by: 'user' });
  return describeEffortPolicy(model);
}

/** 清掉某模型的实测结论，回到族规则（下次使用会重新探测）。 */
export function resetCapability(model) {
  forgetCapability(model);
  return describeEffortPolicy(model);
}

export { listCachedCapabilities, verifyEffortEffect } from './effort-capabilities.js';

/**
 * 内核 supportedModels() 给出的能力 → 写进统一的能力缓存（effort-capabilities.js）。
 * 内核认识它自己的官方模型，这类结论优先级最高。
 */
export { getFreshCapability } from './effort-capabilities.js';

export function rememberModelCapabilities(models) {
  if (!Array.isArray(models) || !models.length) return;
  for (const m of models) {
    if (!m || typeof m.value !== 'string') continue;
    if (typeof m.supportsEffort !== 'boolean') continue;
    // 别名（opus/sonnet/…）不写缓存：它们指向哪个真实模型取决于供应商配置，
    // 缓存下来会在换供应商后变成过期结论。别名一律实时按 resolvedModel 判断。
    if (isAliasModel(m.value)) continue;
    const levels = m.supportsEffort ? (m.supportedEffortLevels || []) : [];
    // 内核在第三方下会误报全部 5 档，这种「全档位」结论不可信，不写缓存。
    // 只有它明确说「不支持」或「少于 5 档」才是有信息量的结论。
    const isFullFive = levels.length === ALL_EFFORT_LEVELS.length;
    if (isFullFive && isThirdPartyRelay()) continue;
    rememberCapability(m.value, levels, 'kernel-catalog', { from: 'supportedModels' });
  }
}

/** 是否是模型别名（而非具体模型 id）。 */
const ALIAS_NAMES = new Set(['default', 'opus', 'sonnet', 'haiku', 'fable']);
function isAliasModel(value) {
  return ALIAS_NAMES.has(String(value || '').toLowerCase().replace(/\[1m\]/gi, '').trim());
}

/** 当前是否第三方中转站（非 Anthropic 官方）。 */
function isThirdPartyRelay() {
  return !isOfficialAnthropic(readSettingsEnv());
}

/** 取缓存的档位（没测过 / 已过期 → null）。别名永远不读缓存。 */
function cachedLevels(modelValue) {
  if (isAliasModel(modelValue)) return null;
  const fresh = getFreshCapability(modelValue);
  return fresh ? fresh.levels : null;
}

/**
 * 把用户请求的档位收敛到该模型真正支持的范围内，并报告最终生效值。
 * 这是「显示 = 执行」的最后一环：即使前端缓存了一个过期的档位（比如换模型前
 * 选了 max），这里也会按当前模型的真实能力降级，并把生效值回传前端显示。
 *
 * @param {string} modelValue 当前模型
 * @param {string} [requested] 前端请求的档位
 * @returns {{effort: string|null, requested: string|null, applied: string|null,
 *            supported: string[]|null, downgraded: boolean, source: string}}
 */
export function resolveEffort(modelValue, requested, liveLevels, resolvedModel) {
  const policy = getEffortPolicy(modelValue, resolvedModel);
  // 策略返回 null（内核模型目录 / 官方端点）时，若调用方手里有 SDK 实测的
  // supportedEffortLevels，就用它——那比我们的猜测准得多。
  // 实测：claude-opus-4-5 内核只给 low/medium/high，传 max 会被静默降成 high。
  let supported = policy.levels;
  // liveLevels 是内核实测结果：空数组表示「内核明确判定不支持 effort」，
  // 这与「没有信息（undefined/null）」是两回事，必须区分。
  if (supported === null && Array.isArray(liveLevels)) {
    supported = liveLevels; // 可能是 [] —— 那就是不支持
  }
  // 还没有实测值（首条消息之前 / 刚重启）→ 用上次实测并缓存的能力
  if (supported === null) {
    const cached = cachedLevels(modelValue);
    if (Array.isArray(cached)) supported = cached;
  }

  if (!requested) {
    return { effort: null, requested: null, applied: null, supported, downgraded: false, source: policy.source, verified: true };
  }
  if (supported === null) {
    // 内核模型目录/官方端点：能力由内核判定，我们原样传下去。
    // 注意 applied 仍记为 requested —— 若内核不支持，它会静默忽略（实测：
    // claude-sonnet-4-5 传 max 时请求里根本没有 output_config），
    // 所以这里必须把「未知」标出来，不能谎报为已生效。
    return {
      effort: requested, requested, applied: requested, supported: null,
      downgraded: false, source: policy.source, verified: false,
    };
  }
  if (supported.length === 0) {
    // 该模型不支持思考档位：不传 effort。
    return { effort: null, requested, applied: null, supported, downgraded: true, source: policy.source, verified: true };
  }
  if (supported.includes(requested)) {
    return { effort: requested, requested, applied: requested, supported, downgraded: false, source: policy.source, verified: true };
  }
  // 越界 → 降到范围内最接近的档位（按 low→max 顺序取不超过请求值的最高档）
  const reqIdx = ALL_EFFORT_LEVELS.indexOf(requested);
  const ranked = ALL_EFFORT_LEVELS
    .map((lvl, idx) => ({ lvl, idx }))
    .filter(x => supported.includes(x.lvl));
  const fallback = reqIdx === -1
    ? ranked[ranked.length - 1]
    : (ranked.filter(x => x.idx <= reqIdx).pop() || ranked[0]);
  const applied = fallback ? fallback.lvl : supported[supported.length - 1];
  return { effort: applied, requested, applied, supported, downgraded: applied !== requested, source: policy.source, verified: true };
}

/**
 * 读取 Claude Code 的 OAuth 凭据（官方端点用）。
 * 走 Claude Official 供应商时 settings.json 的 env 是空的，没有 ANTHROPIC_AUTH_TOKEN，
 * 只能从 ~/.claude/.credentials.json 里取 OAuth accessToken。
 * 读不到就返回 null（不抛错，不影响启动）。
 */
function readOauthAccessToken() {
  try {
    // 本文件是 ES 模块，只能用顶部 import 进来的 homedir / join / readFileSync
    const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const raw = readFileSync(join(base, '.credentials.json'), 'utf8');
    const j = JSON.parse(raw);
    const t = j && j.claudeAiOauth && j.claudeAiOauth.accessToken;
    return typeof t === 'string' && t.length > 0 ? t : null;
  } catch {
    return null;
  }
}

/**
 * Fetch the full model list from the endpoint's /v1/models and cache it
 * so any line/route added in ccswitch surfaces automatically in ccgadesktop. Best
 * effort, fire-and-forget, never throws. Re-tried on later getStaticModels
 * calls if the cache is still empty (e.g. endpoint was briefly unreachable).
 *
 * 2026-10-24 修复：原来只处理中转站（必须有 ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN），
 * Claude Official 下两者都为空 → 直接 return → 模型列表只剩兜底的那一个 Sonnet。
 * 现在官方端点走 OAuth：base 回落 api.anthropic.com，token 从 .credentials.json 取，
 * 并按官方要求补 anthropic-beta 头。
 */
async function refreshProxyModels() {
  try {
    const env = readSettingsEnv();
    const baseUrl = (env && env.ANTHROPIC_BASE_URL) || (typeof process !== 'undefined' && process.env && process.env.ANTHROPIC_BASE_URL);
    let token = (env && env.ANTHROPIC_AUTH_TOKEN) || (typeof process !== 'undefined' && process.env && process.env.ANTHROPIC_AUTH_TOKEN);

    // 官方端点：base/token 都缺，用 OAuth 凭据补齐
    const official = !baseUrl || !token;
    if (official) {
      if (!token) token = readOauthAccessToken();
      if (!token) return; // 既没有中转站 token 也没有 OAuth 凭据，无从获取
    }

    const root = baseUrl || 'https://api.anthropic.com';
    const url = new URL('/v1/models', root).toString();
    const headers = { Authorization: `Bearer ${token}` };
    if (official) {
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-beta'] = 'oauth-2025-04-20';
    }

    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(8000), // don't hang
    });
    if (!res.ok) return;
    const body = await res.json();
    const ids = ((body && body.data) || []).map(m => m && m.id).filter(Boolean);
    for (const id of ids) proxyModelsCache.add(id);
  } catch {
    // Ignore — the static baseline is enough if the proxy is unreachable.
  }
}

function maybeRefreshProxyModels() {
  const now = Date.now();
  if (proxyModelsCache.size === 0 && now - lastProxyRefreshAttempt >= PROXY_REFRESH_GAP_MS) {
    lastProxyRefreshAttempt = now;
    refreshProxyModels(); // fire-and-forget
  }
}

/**
 * Static model list — a safe fallback so the UI can show model & effort
 * selectors immediately on connect, BEFORE any query has run (which is the
 * only time supportedModels() is available). Never throws; if anything goes
 * wrong it returns an empty array and the UI falls back to its empty state,
 * which is the same behavior as before. The authoritative list, when the
 * session is running, still comes from the SDK's init/supportedModels flow.
 */
/**
 * 官方模型的思考档位目录（2026-10-24 从内核 claude.exe 的模型目录提取）。
 *
 * 为什么需要这张表：官方端点下 getEffortPolicy() 返回 {levels:null}（把判断交给内核），
 * 而内核的答案只在 supportedModels() 时才到（即会话启动后）。首条消息之前，
 * 静态列表里的条目只有 supportsEffort:true 却没有 supportedEffortLevels，
 * 前端 updateEffortButton() 判定 levels.length===0 就把「思考」按钮隐藏了。
 *
 * 数据来源：内核目录中每个模型的 capabilities 数组——
 *   "effort"       → low / medium / high
 *   "xhigh_effort" → 追加 xhigh
 *   "max_effort"   → 追加 max
 * 例：claude-opus-5-5 的 capabilities 含 effort + xhigh_effort + max_effort → 五档全有。
 *
 * 注意 claude-opus-4-5-20251101 / claude-haiku-4-5-20251001 的内核目录里**没有**
 * effort 能力，所以它们就是空数组（真的不支持，不是没查到）。
 *
 * 这张表只是「首条消息之前的兜底显示」；会话启动后 supportedModels() 的真实结果
 * 会通过 mergeModelLists 覆盖它（live 优先）。
 */
const OFFICIAL_EFFORT_LEVELS = new Map([
  ["claude-sonnet-5", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-haiku-5-5", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-sonnet-5-5", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-5-5", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-fable-5-1", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-5", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-fable-5", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-4-8", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-opus-4-7", ["low", "medium", "high", "xhigh", "max"]],
  ["claude-sonnet-4-6", ["low", "medium", "high", "max"]],
  ["claude-opus-4-6", ["low", "medium", "high", "max"]],
  ["claude-opus-4-5-20251101", []],
  ["claude-haiku-4-5-20251001", []],
  // 内核目录里这两个是**不带日期**的基础 id，capabilities 只有 context_management，
  // 没有 effort —— 也就是真的不支持思考档位。
  ["claude-opus-4-5", []],
  ["claude-sonnet-4-5", []],
]);

/** 去掉 [1m] 后缀并小写，用于查上面的表。 */
function normalizeModelIdForCatalog(value) {
  return String(value || "").toLowerCase().replace(/\[1m\]/gi, "").trim();
}

/**
 * 官方模型的首条消息前档位兜底。查不到返回 undefined（表示「我们不知道」，
 * 而不是「不支持」——两者在前端效果不同，不要混）。
 */
function officialCatalogLevels(modelValue) {
  const id = normalizeModelIdForCatalog(modelValue);
  if (OFFICIAL_EFFORT_LEVELS.has(id)) return OFFICIAL_EFFORT_LEVELS.get(id).slice();
  // 带日期后缀的具体 id 也认（如 claude-opus-4-8-20260101 → claude-opus-4-8）
  for (const [key, levels] of OFFICIAL_EFFORT_LEVELS) {
    if (id.startsWith(key + "-")) {
      // 只有当剩下的部分是纯日期-like 时才回退，避免 opus-5 吃掉 opus-5-5
      const rest = id.slice(key.length + 1);
      if (/^\d{6,8}$/.test(rest)) return levels.slice();
    }
  }
  return undefined;
}

export function getStaticModels() {
  try {
    // Kick off (at most once per gap) an async proxy-model refresh. The first
    // call returns the baseline immediately; later calls include the
    // freshly-fetched models once the proxy responds.
    maybeRefreshProxyModels();

    const env = readSettingsEnv();

    // Pick the "current" model. ccswitch writes ANTHROPIC_MODEL into
    // ~/.claude/settings.json; when ccgadesktop is launched without the same shell
    // environment, process.env is often missing it — so prefer settings.json,
    // which is the single source of truth both for ccgadesktop and Claude Code.
    const current =
      envModel(env) ||
      (typeof process !== 'undefined' && process.env && process.env.ANTHROPIC_MODEL) ||
      (typeof process !== 'undefined' && process.env && process.env.ANTHROPIC_DEFAULT_SONNET_MODEL) ||
      'claude-sonnet-5';

    const all = [...new Set([current, ...STATIC_MODEL_IDS, ...proxyModelsCache])];

    return all.map((value) => {
      // 档位来自单一真值源（getEffortPolicy），与真实请求共用同一份能力表。
      const policy = getEffortPolicy(value);
      let levels = policy.levels ?? cachedLevels(value);
      // 官方端点且我们还不知道档位时，用内核目录提取的那张表兜底，
      // 否则静态列表没有档位 → 前端把「思考」按钮隐藏掉。
      if (levels == null && isOfficialAnthropic(env)) {
        const fromCatalog = officialCatalogLevels(value);
        if (fromCatalog !== undefined) levels = fromCatalog;
      }
      return {
        value,
        displayName: value,
        description: configurableDescription(value),
        // levels === null → 由内核判定（这时代码不给结论，等 supportedModels 覆盖）
        supportsEffort: Array.isArray(levels) ? levels.length > 0 : true,
        ...(Array.isArray(levels) ? { supportedEffortLevels: levels } : {}),
        effortSource: policy.source,
      };
    });
  } catch {
    return [];
  }
}

/** Read the `env` block of ~/.claude/settings.json without throwing. */
function readSettingsEnv() {
  try {
    const p = join(homedir(), '.claude', 'settings.json');
    if (!existsSync(p)) return {};
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return (raw && typeof raw.env === 'object' && raw.env) || {};
  } catch {
    return {};
  }
}

/** Pull the effective model from settings env (ANTHROPIC_MODEL > *_MODEL). */
function envModel(env) {
  return (
    (env && env.ANTHROPIC_MODEL) ||
    (env && env.ANTHROPIC_DEFAULT_SONNET_MODEL) ||
    (env && env.ANTHROPIC_DEFAULT_OPUS_MODEL) ||
    (env && env.ANTHROPIC_DEFAULT_HAIKU_MODEL) ||
    ''
  );
}

function configurableDescription(model) {
  if (model.includes('opus')) return 'Opus — 最强推理';
  if (model.includes('sonnet')) return 'Sonnet — 均衡';
  if (model.includes('haiku')) return 'Haiku — 快速';
  if (model.includes('fable')) return 'Fable — 模型';
  return '模型';
}

/**
 * Run a Claude query and yield SDKMessage objects.
 *
 * @param {Object} params
 * @param {string} params.prompt - User prompt text
 * @param {string} params.cwd - Working directory
 * @param {string} [params.resume] - Session ID to resume
 * @param {string} [params.permissionMode] - Permission mode
 * @param {AbortController} [params.abortController] - For interruption
 * @param {Function} [params.canUseTool] - Permission callback (toolName, input, options) => PermissionResult
 * @returns {AsyncGenerator<SDKMessage>}
 */
/**
 * Build the full MCP server definitions for the Agent SDK, preserving
 * command/args/env/type so tools actually get injected into the agent.
 * Reads the same sources `claude mcp list` reads: ~/.mcp.json,
 * ~/.claude.json (mcpServers) and <cwd>/.mcp.json.
 * Gated by CCGADESKTOP_ENABLE_MCP=1 so normal sessions are unaffected.
 */
const MCP_CONFIG_FILE = join(homedir(), '.mcp.json');
const MCP_DISABLED_BACKUP = join(homedir(), '.mcp-disabled-backup.json');

export function getDisabledMcpServers() {
  try {
    const backup = JSON.parse(readFileSync(MCP_DISABLED_BACKUP, 'utf8'));
    return Object.keys(backup || {});
  } catch {
    return [];
  }
}

export function setMcpServerDisabled(name, disabled) {
  let config = {};
  try { config = JSON.parse(readFileSync(MCP_CONFIG_FILE, 'utf8')); } catch {}
  let backup = {};
  try { backup = JSON.parse(readFileSync(MCP_DISABLED_BACKUP, 'utf8')); } catch {}

  if (!config.mcpServers) config.mcpServers = {};

  if (disabled) {
    if (config.mcpServers[name]) {
      backup[name] = config.mcpServers[name];
      delete config.mcpServers[name];
    }
  } else {
    if (backup[name]) {
      config.mcpServers[name] = backup[name];
      delete backup[name];
    }
  }

  writeFileSync(MCP_CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  writeFileSync(MCP_DISABLED_BACKUP, JSON.stringify(backup, null, 2), 'utf8');
  return getDisabledMcpServers();
}

export function loadMcpConfig(cwd) {
  const servers = {};
  const ingest = (obj) => {
    const mcp = obj && obj.mcpServers;
    if (!mcp || typeof mcp !== 'object') return;
    for (const [name, cfg] of Object.entries(mcp)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const s = { command: cfg.command, args: cfg.args };
      if (cfg.env) s.env = cfg.env;
      if (cfg.type) s.type = cfg.type;
      if (cfg.url) s.url = cfg.url;
      if (cfg.headers) s.headers = cfg.headers;
      servers[name] = s;
    }
  };
  try { ingest(JSON.parse(readFileSync(join(homedir(), '.mcp.json'), 'utf8'))); } catch {}
  try { ingest(JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'))); } catch {}
  if (cwd) { try { ingest(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8'))); } catch {} }
  // Apply persisted disable-list so toggled-off servers stay off across
  // sessions and queries (runtime toggleMcpServer alone resets on re-query).
  for (const name of getDisabledMcpServers()) delete servers[name];
  return servers;
}

// ── 原生浏览工具（进程内 MCP，2026-09-23）──────────────────────────────
// 直接调用桌面应用的本地面板 API（127.0.0.1:9411/panel/*），
// 彻底替代 chrome-devtools MCP + CDP + 过滤代理这条链路。
const PANEL_API = 'http://127.0.0.1:9411';

async function panelFetch(path, body) {
  try {
    const res = await fetch(PANEL_API + path, body === undefined ? undefined : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return text.slice(0, 30000);
  } catch (err) {
    return `面板 API 调用失败: ${(err && err.message) || err}（桌面应用可能没在跑，或端口不是 9411）`;
  }
}

export function createPanelMcpServer() {
  const tools = [
    tool('panel_info', '查看右侧浏览面板的当前状态：当前标签的 URL、标题、已打开的标签列表。',
      {},
      async () => ({ content: [{ type: 'text', text: await panelFetch('/panel/info') }] })),

    tool('panel_navigate', '在右侧浏览面板打开一个网址（http/https/file）。用户能实时看到页面变化。',
      { url: z.string().describe('要打开的完整网址') },
      async (a) => ({ content: [{ type: 'text', text: await panelFetch('/panel/navigate', { url: a.url }) }] })),

    tool('panel_snapshot', '获取右侧面板当前页面的可读快照：页面标题、正文文本、以及可交互元素（链接/按钮/输入框）及其 CSS 选择器。做点击/填表之前先用它。',
      {},
      async () => ({ content: [{ type: 'text', text: await panelFetch('/panel/snapshot') }] })),

    tool('panel_click', '点击面板页面上匹配 CSS 选择器的元素。选择器可从 panel_snapshot 的 elements 列表里取。',
      { selector: z.string().describe('CSS 选择器，例如 a.menu-link 或 button#submit') },
      async (a) => ({ content: [{ type: 'text', text: await panelFetch('/panel/click', { selector: a.selector }) }] })),

    tool('panel_fill', '在面板页面的输入框/文本域里填入内容（自动触发 input/change 事件，兼容 React 等框架）。',
      { selector: z.string(), value: z.string().describe('要填入的文本') },
      async (a) => ({ content: [{ type: 'text', text: await panelFetch('/panel/fill', { selector: a.selector, value: a.value }) }] })),

    tool('panel_eval', '在面板页面里执行一段 JavaScript 并拿回结果（进阶用法：读 DOM、取数据、滚动等）。',
      { code: z.string().describe('要执行的 JS 表达式或语句，返回值会被 JSON 序列化') },
      async (a) => ({ content: [{ type: 'text', text: await panelFetch('/panel/eval', { code: a.code }) }] })),

    tool('panel_screenshot', '给面板当前页面截图（PNG 保存到磁盘并返回路径，可用 Read 工具查看图片）。',
      {},
      async () => ({ content: [{ type: 'text', text: await panelFetch('/panel/screenshot') }] })),
  ];
  return createSdkMcpServer({ name: 'panel', version: '1.0.0', tools });
}

export function createQuery({ prompt, cwd, resume, permissionMode, abortController, canUseTool, model, resolvedModel, effort, images }) {
  const options = {
    cwd,
    permissionMode: permissionMode || 'default',
    includePartialMessages: true,
  };

  // CLAUDE_CODE_SIMPLE=1 (set in the user environment by some installers) puts
  // the CLI into a minimal "simple" mode that exposes only Read/Edit/PowerShell
  // and hides every skill, Task, WebSearch/WebFetch and MCP tool. Strip it for
  // the SDK child process so ccgadesktop gets the full tool/skill surface.
  // Also merge the live settings.json env (what cc-switch writes) OVER the
  // process env so provider switches take effect immediately without
  // restarting ccgadesktop — otherwise the model name changes but the old
  // ANTHROPIC_BASE_URL/token are still used, breaking tool-calling.
  const env = { ...process.env, ...readSettingsEnv() };
  delete env.CLAUDE_CODE_SIMPLE;
  // 思考档位真值：让内核的 supportedModels() 与实际发出的 output_config.effort
  // 共用同一份能力表，避免「前端显示 5 档、后端实际只跑 3 档」。
  // 优先用「当前模型」的实测结论（buildMeasuredCapabilityEnv），
  // 没有实测才退回族规则。
  // 注意：别名（opus/sonnet）要按它在内核里的名字写 glob，同时也要覆盖
  // 它解析到的真实模型名——否则换个入口（直接选 deepseek）就绕过了规则。
  const measuredParts = [];
  if (model) {
    const pol = getEffortPolicy(model, resolvedModel);
    const spec = buildMeasuredCapabilityEnv(model, pol.levels);
    if (spec) measuredParts.push(spec);
    // 别名场景：内核里模型叫 opus，真正请求发的是 deepseek —— 两条规则都要写，
    // 否则从「模型选择器直接选 deepseek」进来就绕过了限制。
    if (resolvedModel && String(resolvedModel).toLowerCase() !== String(model).toLowerCase()) {
      const innerPol = getEffortPolicy(resolvedModel, null);
      const innerSpec = buildMeasuredCapabilityEnv(resolvedModel, innerPol.levels);
      if (innerSpec && !measuredParts.includes(innerSpec)) measuredParts.push(innerSpec);
    }
  }
  const measured = measuredParts.length ? measuredParts.join(';') : null;
  const capValue = measured || buildCapabilitiesEnvValue();
  if (capValue) env.CLAUDE_CODE_MODEL_CAPABILITIES = capValue;
  options.env = env;

  // MCP is enabled by default so tools like gpt-image-2 are available in every
  // session. Set CCGADESKTOP_ENABLE_MCP=0/false to explicitly disable it.
  const disableMcp = process.env.CCGADESKTOP_ENABLE_MCP === '0' || String(process.env.CCGADESKTOP_ENABLE_MCP).toLowerCase() === 'false';
  if (!disableMcp && cwd) {
    const mcp = loadMcpConfig(cwd);
    if (Object.keys(mcp).length) options.mcpServers = mcp;
  }

  // 原生面板工具：进程内 MCP（无外部进程、无 CDP、无代理）—— 始终注册
  try {
    if (!options.mcpServers) options.mcpServers = {};
    options.mcpServers.panel = createPanelMcpServer();
  } catch (err) {
    console.error('[panel] 原生面板工具注册失败:', err && err.message);
  }

  if (resume) options.resume = resume;
  if (abortController) options.abortController = abortController;
  if (canUseTool) options.canUseTool = canUseTool;
  if (model) options.model = model;
  if (effort) options.effort = effort;

  const queryPrompt = (images && images.length) ? imagePromptStream(prompt, images) : prompt;
  return query({ prompt: queryPrompt, options });
}

// ── 遗留后台任务"冲刷"（2026-09-24）──────────────────────────────────────
// 问题：上一轮结束时还有后台任务（run_in_background）在跑 → CLI 进程退出把它杀掉，
//   但"已停止"没写进会话记录 → 下一轮新 CLI 进程一启动就先处理这条遗留 task-notification，
//   抢在进程内 MCP（panel_*）连接之前开跑 → 整个进程里 init.mcp_servers=[]，
//   模型调 panel_* 全部"completed with no output"。（D:\tmp\sdk-repro 可复现）
// 修法：这种情况下，正式查询前先起一个"不发任何消息"的进程：CLI 自己消化遗留通知（一轮 turns=0，
//   不调模型，约 3 秒）→ 结束输入退出。之后的正式查询就是干净的。
export async function flushOrphanTaskNotifications({ cwd, resume, timeoutMs = 10000 }) {
  if (!resume) return { ok: false, reason: 'no-session' };
  const env = { ...process.env, ...readSettingsEnv() };
  delete env.CLAUDE_CODE_SIMPLE;
  const abortController = new AbortController();
  let end;
  const ended = new Promise((r) => { end = r; });
  const timer = setTimeout(() => end(), timeoutMs); // 兜底：没等到遗留通知那一轮也按时结束
  const hardTimer = setTimeout(() => { try { abortController.abort(); } catch {} }, timeoutMs + 15000);
  const t0 = Date.now();
  let consumed = false;
  try {
    const q = query({
      prompt: (async function* () { await ended; })(), // 不发任何消息
      options: { cwd, resume, env, abortController, permissionMode: 'default', includePartialMessages: false },
    });
    for await (const msg of q) {
      if (msg.type === 'result') { consumed = true; end(); }
    }
  } catch (err) {
    if (!abortController.signal.aborted) console.error('[flush] 冲刷遗留后台任务通知失败:', err && err.message);
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
  }
  console.log(`[flush] 会话 ${resume.slice(0, 8)} 遗留后台任务通知${consumed ? '已消化' : '未见（超时结束）'}，耗时 ${Date.now() - t0}ms`);
  return { ok: true, consumed };
}

function imagePromptStream(text, images) {
  return (async function* () {
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [
          ...images.map(img => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.media_type || 'image/png',
              data: img.data,
            },
          })),
          { type: 'text', text: text || '' },
        ],
      },
      parent_tool_use_id: null,
    };
  })();
}

/**
 * List sessions, optionally filtered by directory.
 * @param {string} [dir]
 * @param {number} [limit]
 * @returns {Promise<SDKSessionInfo[]>}
 */
export async function listSessionsForDir(dir, limit) {
  const opts = {};
  if (dir) opts.dir = dir;
  if (limit) opts.limit = limit;
  return listSessions(opts);
}

/**
 * Get message history for a session.
 * @param {string} sessionId
 * @param {string} [dir]
 * @returns {Promise<SessionMessage[]>}
 */
export async function getSessionHistory(sessionId, dir) {
  const opts = {};
  if (dir) opts.dir = dir;
  return getSessionMessages(sessionId, opts);
}

/**
 * Rename a session.
 * @param {string} sessionId
 * @param {string} title
 * @param {string} [dir]
 */
export async function renameSessionTitle(sessionId, title, dir) {
  const opts = {};
  if (dir) opts.dir = dir;
  return renameSession(sessionId, title, opts);
}

/**
 * Delete a session.
 * @param {string} sessionId
 * @param {string} [dir]
 */
export async function deleteSessionForId(sessionId, dir) {
  const opts = {};
  if (dir) opts.dir = dir;
  return deleteSession(sessionId, opts);
}

/**
 * Delete all sessions whose cwd matches the given directory.
 * Returns the number of sessions actually deleted.
 */
export async function deleteSessionsInDir(dir) {
  const sessions = await listSessionsForDir(dir);
  let deleted = 0;
  for (const s of sessions) {
    try {
      await deleteSessionForId(s.sessionId, dir);
      deleted++;
    } catch {
      // Skip sessions that fail to delete
    }
  }
  return deleted;
}
