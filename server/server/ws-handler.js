import { createQuery, flushOrphanTaskNotifications, listSessionsForDir, getSessionHistory, renameSessionTitle, deleteSessionForId, deleteSessionsInDir, getCachedSessionUsage, getSessionUsage, getConfiguredMcpServers, getMcpStatusMerged, setMcpServerDisabled, getDisabledMcpServers, getLocalSkills, loadCachedSkills, saveCachedSkills, mergeSkillsByName, getStaticModels, getEffortPolicy, resolveEffort, rememberModelCapabilities, probeAndLearnModel, getFreshCapability } from './claude-service.js';
import { execFile, exec } from 'node:child_process';
import { platform } from 'node:os';
import { existsSync, statSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractArtifactPath } from './artifact-path.js';

// ── 工具事件总线（原生实时监视数据源，2026-09-23）────────────────────
// 从 SDK 消息流里提取 tool_use / tool_result，推给 /tool-events 的 SSE 订阅者。
// 相比 Claude Code 钩子方案：毫秒级、带结果、零额外进程开销。
const toolEvents = [];            // 最近 200 条（供新订阅者补发）
const toolEventSubs = new Set();  // SSE 订阅者
const TOOL_EVENT_MAX = 200;
// tool_use_id → 工具名：end 事件只有 tool_use_id，桌面路由需要工具名来排除 panel_* 等。
const toolNameByUseId = new Map();

export function subscribeToolEvents(fn) {
  toolEventSubs.add(fn);
  return () => toolEventSubs.delete(fn);
}
export function getRecentToolEvents() { return toolEvents.slice(-50); }

function emitToolEvent(ev) {
  toolEvents.push(ev);
  if (toolEvents.length > TOOL_EVENT_MAX) toolEvents.shift();
  for (const fn of toolEventSubs) { try { fn(ev); } catch { /* ignore */ } }
}

// ── 轮次事件（桌面通知数据源，2026-09-24）──────────────────────────────
// 同一条 SSE 流里用具名事件 `event: turn` 推送（监视器页的 onmessage 只收无名事件，不受影响）；
// 不进历史缓冲 → 重连补发时不会重复弹通知。
//   kind: start | done | error | attention（等你批准权限 / 回答问题）
export function emitTurnEvent(state, ev) {
  const cwd = (state && state.cwd) || '';
  const full = {
    ...ev,
    project: cwd.split(/[/\\]/).filter(Boolean).pop() || '',
    sessionId: (state && state.sessionId) || null,
    sessionTitle: (state && state.title) || '',
    background: !!(state && state.conn && state.conn.view !== state),
    ts: Date.now(),
  };
  for (const fn of toolEventSubs) { try { fn(full, 'turn'); } catch { /* ignore */ } }
}

function oneLine(text, max = 90) {
  const s = String(text || '').replace(/[`*#>_~]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

const TOOL_LABELS = {
  Bash: '执行命令', PowerShell: '执行命令', Edit: '修改文件', Write: '写入文件', MultiEdit: '批量修改',
  Read: '读取文件', Glob: '查找文件', Grep: '搜索内容', WebFetch: '抓取网页', WebSearch: '联网搜索',
  Task: '派发子任务', TodoWrite: '更新任务', NotebookEdit: '改 Notebook', AskUserQuestion: '向用户提问',
};
function toolLabel(name) {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  const m = /^mcp__([^_]+)__(.+)$/.exec(name || '');
  return m ? m[1] + ':' + m[2] : String(name || '?');
}
function summarizeInput(input) {
  const i = input || {};
  if (i.file_path) return String(i.file_path);
  if (i.notebook_path) return String(i.notebook_path);
  if (i.command) return String(i.command).replace(/\s+/g, ' ').slice(0, 300);
  if (i.pattern) return String(i.pattern).slice(0, 160);
  if (i.url) return String(i.url).slice(0, 200);
  if (i.prompt) return String(i.prompt).replace(/\s+/g, ' ').slice(0, 160);
  if (i.description) return String(i.description).slice(0, 160);
  if (Array.isArray(i.questions)) return `（选择题 ${i.questions.length} 题）`;
  const s = JSON.stringify(i);
  return s === '{}' ? '' : s.slice(0, 200);
}
function summarizeResult(content) {
  try {
    const t = typeof content === 'string' ? content : JSON.stringify(content);
    return String(t || '').replace(/\s+/g, ' ').slice(0, 200);
  } catch { return ''; }
}

// ── 工具调用 → 对应的真实网页 URL（2026-09-23）──────────────────────────
// 模型常用 API（GitHub MCP、WebFetch、Tavily…）"看"网站，面板里什么都不会出现。
// 这里把这类调用映射成人能看的网页地址，桌面外壳据此在面板里打开 —— 不依赖模型知道面板存在。
// 返回 '' 表示没有可展示的网页（包括 mcp__panel__*：它自己就在操作面板）。
function deriveWebUrl(name, input) {
  const i = input || {};
  const enc = encodeURIComponent;
  const ok = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : '');
  const t = String(name || '');
  if (t.startsWith('mcp__panel__')) return '';
  if (t === 'WebFetch') return ok(i.url);
  if (t === 'WebSearch' || t === 'mcp__tavily__tavily_search') return i.query ? 'https://www.bing.com/search?q=' + enc(String(i.query)) : '';
  if (t === 'mcp__tavily__tavily_extract') return ok(Array.isArray(i.urls) ? i.urls[0] : '');
  if (t === 'mcp__tavily__tavily_crawl' || t === 'mcp__tavily__tavily_map') return ok(i.url);
  if (t === 'mcp__playwright__browser_navigate') return ok(i.url);
  const gh = /^mcp__github__(.+)$/.exec(t);
  if (gh) {
    const op = gh[1];
    const repo = i.owner && i.repo ? `https://github.com/${enc(i.owner)}/${enc(i.repo)}` : '';
    const ref = i.branch || i.sha || '';
    const path = String(i.path || '').replace(/^\/+/, '').split('/').map(enc).join('/');
    switch (op) {
      case 'get_file_contents':
        if (!repo) return '';
        if (!path) return ref ? `${repo}/tree/${enc(ref)}` : repo;
        return `${repo}/blob/${enc(ref || 'HEAD')}/${path}`; // GitHub 对目录会自动跳到 /tree/
      case 'list_commits': return repo ? `${repo}/commits/${enc(ref || 'HEAD')}` : '';
      case 'list_issues': return repo ? `${repo}/issues` : '';
      case 'list_pull_requests': return repo ? `${repo}/pulls` : '';
      case 'get_issue': case 'add_issue_comment': case 'update_issue':
        return repo && i.issue_number ? `${repo}/issues/${enc(i.issue_number)}` : '';
      case 'get_pull_request': case 'get_pull_request_comments': case 'get_pull_request_reviews':
      case 'get_pull_request_status': case 'create_pull_request_review': case 'merge_pull_request':
        return repo && i.pull_number ? `${repo}/pull/${enc(i.pull_number)}` : '';
      case 'get_pull_request_files': return repo && i.pull_number ? `${repo}/pull/${enc(i.pull_number)}/files` : '';
      case 'search_repositories': return i.query ? `https://github.com/search?type=repositories&q=${enc(i.query)}` : '';
      case 'search_code': return i.q ? `https://github.com/search?type=code&q=${enc(i.q)}` : '';
      case 'search_issues': return i.q ? `https://github.com/search?type=issues&q=${enc(i.q)}` : '';
      case 'search_users': return i.q ? `https://github.com/search?type=users&q=${enc(i.q)}` : '';
      default: return repo; // 其它仓库级操作：至少打开仓库首页
    }
  }
  return '';
}
function extractToolEvents(msg, run) {
  const tag = { sessionId: (run && run.sessionId) || null, sessionTitle: (run && run.title) || '' };
  const c = msg && msg.message && Array.isArray(msg.message.content) ? msg.message.content : null;
  if (!c) return;
  if (msg.type === 'assistant') {
    for (const b of c) {
      if (b && b.type === 'tool_use') {
        let webUrl = '';
        try { webUrl = deriveWebUrl(b.name, b.input); } catch { /* ignore */ }
        if (toolNameByUseId.size > 500) toolNameByUseId.clear(); // 防止异常会话无限增长
        toolNameByUseId.set(b.id, b.name);
        emitToolEvent({ ...tag, phase: 'start', id: b.id, tool: b.name, label: toolLabel(b.name), detail: summarizeInput(b.input), webUrl, ts: Date.now() });
      }
    }
  } else if (msg.type === 'user') {
    for (const b of c) {
      if (b && b.type === 'tool_result') {
        const toolName = toolNameByUseId.get(b.tool_use_id) || '';
        toolNameByUseId.delete(b.tool_use_id);
        emitToolEvent({
          ...tag,
          phase: 'end',
          id: b.tool_use_id,
          tool: toolName,
          ok: !b.is_error,
          result: summarizeResult(b.content),
          artifactPath: b.is_error ? '' : extractArtifactPath(b.content),
          ts: Date.now(),
        });
      }
    }
  }
}

const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
// AskUserQuestion cards: give people time to read and answer several questions.
const QUESTION_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Handle a new WebSocket connection.
 * @param {import('ws').WebSocket} ws
 */
export function handleConnection(ws) {
  const conn = { ws, runs: new Map(), view: null, switchRevision: 0, closed: false };
  conn.view = createRun(conn);

  console.log('[ws] 新连接');

  rawSend(ws, { type: 'status', status: 'connected' });

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      rawSend(ws, { type: 'error', message: '无效的 JSON' });
      return;
    }

    handleMessage(conn, data).catch((err) => {
      console.error('[ws] 消息处理错误:', err);
      rawSend(ws, { type: 'error', message: err.message || '服务器内部错误' });
    });
  });

  ws.on('close', () => {
    console.log('[ws] 连接关闭');
    cleanup(conn);
  });

  ws.on('error', (err) => {
    console.error('[ws] 连接错误:', err.message);
    cleanup(conn);
  });
}

// ── 会话运行层（2026-11-01）────────────────────────────
// 一个连接可以同时有多个会话在跑。每个会话一份 run，字段就是原来连接上的 state，
// 所以各处理函数继续收 (ws, state)，只是 ws 换成 run.channel、state 换成 run：
//   正在查看的 run 才把消息发给真实 WebSocket；所有 run 都把本轮消息记进 log，
//   切回来时按“历史 + 重放”恢复。
const LOG_MAX_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_RUNS = 3; // 每个任务是一个 CLI 进程加一套 MCP 进程
// 这些消息不属于某一轮对话：不记录、不重放、不打 runId。
const NON_RUN_TYPES = new Set(['session_list', 'session_usage', 'mcp_list', 'skills_list', 'cmds_list', 'models_list',
  'directory_picked', 'directory_created', 'directory_pick_cancelled', 'directory_pick_fallback',
  'session_renamed', 'session_deleted', 'sessions_deleted_in_dir']);
let nextRunId = 0;

function createRun(conn, inherit = null) {
  const run = {
    conn,
    runId: 'run-' + (++nextRunId),
    cwd: null,
    sessionId: null,
    abortController: null,
    activeQuery: null,
    turn: null,          // 当前一轮（进程）的状态，见 handleUserInput
    seenClientIds: null, // 收到过的消息 id（被退回重试时去重）
    permissionMode: inherit?.permissionMode || 'default',
    currentModel: inherit?.currentModel || null,
    currentEffort: inherit?.currentEffort || null,
    _lastModels: inherit?._lastModels,
    allowedTools: new Set(), // tools the user has permanently allowed
    pendingPrompts: new Map(), // requestId → permission/question lifecycle (in arrival order)
    operationRevision: 0, // invalidates asynchronous session changes / pending input starts
    switchingSession: false,
    closed: false,
    log: [],             // 本轮已发出的消息，切回时重放
    logBytes: 0,
    notices: [],         // 后台结束的一轮里的错误，切回时补给用户
    replaying: false,    // 正在恢复视图：消息只记录、不转发
    activity: 'idle',
    title: null,
  };
  run.channel = { isRunChannel: true, deliver: msg => deliverFromRun(run, msg) };
  conn.runs.set(run.runId, run);
  return run;
}

function isRunLive(run) { return !!(run.turn && !run.turn.finished); }

function deliverFromRun(run, msg) {
  const conn = run.conn;
  const scoped = !NON_RUN_TYPES.has(msg.type);
  const out = scoped ? { ...msg, runId: run.runId } : msg;
  if (scoped && isRunLive(run)) logRunMessage(run, out);
  // 后台队列也要知道被退回
  const bounced = msg.type === 'run_limit' || (msg.type === 'status' && msg.status === 'busy');
  if (bounced || (conn.view === run && (!run.replaying || !scoped))) rawSend(conn.ws, out);
  updateActivity(run, msg);
}

function logRunMessage(run, out) {
  run.log.push(out);
  run.logBytes += JSON.stringify(out).length;
  if (run.logBytes <= LOG_MAX_BYTES) return;
  // 超限：已有完整 assistant 的流式片段可以丢，完成的回复不能丢
  let last = -1;
  for (let i = run.log.length - 1; i >= 0; i--) if (run.log[i].type === 'assistant') { last = i; break; }
  if (last < 0) return;
  run.log = run.log.filter((m, i) => i > last || m.type !== 'stream_event');
  run.logBytes = run.log.reduce((n, m) => n + JSON.stringify(m).length, 0);
}

function updateActivity(run, msg) {
  let next = null;
  if (msg.type === 'user_echo') next = 'running';
  else if (msg.type === 'status') next = { thinking: 'running', idle: 'idle', error: 'error', cancelled: 'cancelled' }[msg.status] || null;
  else if (msg.type === 'permission_request' || msg.type === 'question_request') next = 'waiting';
  else if (/^(permission|question)_(closed|timeout)$/.test(msg.type) && run.pendingPrompts.size === 0 && isRunLive(run)) next = 'running';
  if (next && next !== run.activity) { run.activity = next; sendActivity(run); }
}

function sendActivity(run) {
  rawSend(run.conn.ws, { type: 'session_activity', runId: run.runId, sessionId: run.sessionId, activity: run.activity });
}

/** 切走时收拾旧视图：从未用过的空 run 直接丢弃。 */
function leaveView(conn) {
  const prev = conn.view;
  if (!prev) return;
  prev.replaying = false;
  prev.switchingSession = false;
  // 已显示的卡暂停计时，切回时重新给完整窗口
  for (const pending of prev.pendingPrompts.values()) { clearTimeout(pending.timer); pending.timer = null; }
  if (!prev.sessionId && !isRunLive(prev)) conn.runs.delete(prev.runId);
}

function findRunBySession(conn, sessionId) {
  for (const run of conn.runs.values()) if (run.sessionId === sessionId) return run;
  return null;
}

function promptTextOf(message) {
  const content = message?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.find(b => b?.type === 'text')?.text || '';
  return '';
}

/** 运行中的会话：磁盘历史只保留本轮之前的部分，本轮内容由 log 重放，避免重复。 */
function historyBeforeTurn(messages, run) {
  if (!isRunLive(run)) return messages;
  let out = messages;
  const prompt = String(run.turn.prompt || '').trim();
  if (prompt) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.type === 'user' && promptTextOf(messages[i]).trim() === prompt) { out = messages.slice(0, i); break; }
    }
  }
  const seen = new Set(run.log.map(m => m.uuid).filter(Boolean));
  return out.filter(m => !m?.uuid || !seen.has(m.uuid));
}

function rawSend(ws, msg) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function send(ws, msg) {
  if (ws.isRunChannel) { ws.deliver(msg); return; }
  rawSend(ws, msg);
}

function cleanupRun(state) {
  state.closed = true;
  if (state.turn) state.turn.cancelReason = 'disconnected';
  closePendingPrompts(state, 'disconnected');

  // Interrupt and abort active query
  if (state.activeQuery) {
    safeInterrupt(state.activeQuery);
  }
  if (state.abortController) {
    try { state.abortController.abort(); } catch {}
  }
  state.activeQuery = null;
  state.abortController = null;
}

function cleanup(conn) {
  if (conn.closed) return;
  conn.closed = true;
  for (const run of conn.runs.values()) cleanupRun(run);
}

async function handleMessage(conn, data) {
  // 明确带 runId 的消息（后台队列、卡片回复）发给对应会话；其余发给正在查看的会话
  // 对应的会话已经没了（被删除、刚退出）就丢弃，绝不能落到正在查看的会话上
  if (data.runId && !conn.runs.has(data.runId)) return;
  const state = data.runId ? conn.runs.get(data.runId) : conn.view;
  const ws = state.channel;
  switch (data.type) {
    case 'get_sessions':
      await handleGetSessions(ws, state, data);
      break;

    case 'create_session':
      await handleCreateSession(conn, data);
      break;

    case 'resume_session':
      await handleResumeSession(conn, data);
      break;

    case 'user_input':
      await handleUserInput(ws, state, data);
      break;

    case 'interrupt':
      handleInterrupt(ws, state);
      break;

    case 'user_steer':
      handleUserSteer(ws, state, data);
      break;

    case 'permission_response':
      handlePermissionResponse(ws, state, data);
      break;

    case 'prompt_shown':
      handlePromptShown(state, data);
      break;

    case 'question_response':
      handleQuestionResponse(ws, state, data);
      break;

    case 'rename_session':
      await handleRenameSession(ws, state, data);
      break;

    case 'delete_session':
      await handleDeleteSession(ws, state, data);
      break;

    case 'delete_sessions_in_dir':
      await handleDeleteSessionsInDir(ws, state, data);
      break;

    case 'pick_directory':
      await handlePickDirectory(ws, state);
      break;

    case 'create_directory':
      await handleCreateDirectory(ws, state, data);
      break;

    case 'mcp_status':
      await handleMcpStatus(ws, state);
      break;

    case 'mcp_toggle':
      await handleMcpToggle(ws, state, data);
      break;

    case 'mcp_reconnect':
      await handleMcpReconnect(ws, state, data);
      break;

    case 'permission_mode_set':
      if (data.mode && ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions'].includes(data.mode)) {
        state.permissionMode = data.mode;
      }
      break;

    case 'model_set':
      await handleModelSet(ws, state, data);
      break;

    default:
      send(ws, { type: 'error', message: `未知消息类型: ${data.type}` });
  }
}

// ── Session listing ────────────────────────────────────────────────────

function groupSessions(sessions) {
  const grouped = new Map();
  for (const s of sessions) {
    const dir = s.cwd || '(未知目录)';
    if (!grouped.has(dir)) grouped.set(dir, []);
    grouped.get(dir).push({
      sessionId: s.sessionId,
      summary: s.summary || s.customTitle || s.firstPrompt || '(无标题)',
      customTitle: s.customTitle,
      lastModified: s.lastModified,
      firstPrompt: s.firstPrompt,
      gitBranch: s.gitBranch,
      cwd: s.cwd,
      // Fast path: attach usage only when it's already cached (no parsing here)
      usage: getCachedSessionUsage(s.sessionId),
    });
  }

  const groups = [];
  for (const [dir, items] of grouped) {
    groups.push({ directory: dir, sessions: items });
  }
  return groups;
}

/** Compute usage for sessions that aren't cached yet, then push a lightweight update. */
function enrichSessionsUsage(ws, sessions) {
  const missing = sessions.filter(s => getCachedSessionUsage(s.sessionId) == null);
  if (missing.length === 0) return;

  (async () => {
    const items = {};
    await Promise.all(missing.map(async (s) => {
      try {
        const usage = await getSessionUsage(s.sessionId);
        if (usage) items[s.sessionId] = usage;
      } catch {
        // Skip unreadable transcripts
      }
    }));
    if (Object.keys(items).length > 0) {
      send(ws, { type: 'session_usage', items });
    }
  })();
}

/**
 * Merge the SDK's authoritative model list with the static fallback list so
 * the selector never loses entries. Live entries (from supportedModels) take
 * priority; anything missing is backfilled from the static config. This is why
 * a single query no longer wipes the dropdown down to one model.
 */
function mergeModelLists(live, fallback) {
  const byValue = new Map();
  // live（SDK 实测）优先；档位按当前策略收敛一次，但遵守两条边界：
  //  - 策略返回 null（内核模型目录认识的官方模型 / 官方端点）→ 用内核给的值
  //  - 内核明确说 supportsEffort=false（如 Sonnet 4.5）→ 保持不支持，不要提档
  // 注意要传 resolvedModel：别名（opus/sonnet）在中转站下常指向 deepseek，
  // 档位必须按真实模型算，否则会出现「显示 5 档、实际只跑 3 档」。
  for (const m of live || []) {
    const policy = getEffortPolicy(m.value, m.resolvedModel);
    let levels, supports;
    if (Array.isArray(policy.levels)) {
      levels = policy.levels;
      supports = levels.length > 0;
    } else {
      // 内核判定优先
      levels = m.supportedEffortLevels || [];
      supports = !!m.supportsEffort;
    }
    byValue.set(m.value, {
      ...m,
      supportsEffort: supports,
      supportedEffortLevels: levels,
      effortSource: policy.source,
    });
  }
  for (const m of fallback || []) {
    if (!byValue.has(m.value)) byValue.set(m.value, m);
  }
  return Array.from(byValue.values());
}

/**
 * Send the static model / effort list to the client. Called on connect AND on
 * every enter-session (create/resume) so the selectors are always available in
 * any window, not just the first page load. The "current" default comes from
 * ccswitch's ~/.claude/settings.json (via getStaticModels), so it stays correct
 * no matter how ccgadesktop is launched.
 */
function sendStaticModels(ws, state) {
  try {
    const fallbackModels = getStaticModels();
    if (!fallbackModels.length) return;
    const merged = mergeModelLists(state._lastModels, fallbackModels);
    const preference = fallbackModels[0] && fallbackModels[0].value;
    let cur = state.currentModel;
    // If the currently-selected model is not in the configured list, prefer the
    // configured default so the highlighted model matches what Claude Code is
    // actually using.
    if (!cur || !merged.some(m => m.value === cur)) cur = preference;
    send(ws, { type: 'models_list', models: merged, current: cur });
  } catch {
    // Never let a model-list refresh break the connection.
  }
}

async function handleGetSessions(ws, state, data) {
  try {
    const sessions = await listSessionsForDir(data.directory);
    send(ws, { type: 'session_list', groups: groupSessions(sessions) });

    // Fill in missing token usage in the background and notify the client.
    enrichSessionsUsage(ws, sessions);

    // Populate the MCP / Skills dropdowns immediately from local config so
    // they show up even before (or without) a live query init message.
    send(ws, { type: 'mcp_list', servers: getConfiguredMcpServers(state.cwd) });
    send(ws, { type: 'skills_list', skills: mergeSkillsByName(getLocalSkills(), loadCachedSkills()) });

    // Populate the model / effort selectors immediately from a static fallback
    // list. Without this, the model & effort dropdowns stay empty until the
    // first message triggers the SDK's supportedModels() — which is why the UI
    // used to require "send a message first". This is purely additive; the
    // authoritative list from the running query still replaces it later.
    sendStaticModels(ws, state);

    // Refresh MCP status with live CLI health in the background (cached 20s).
    getMcpStatusMerged(state.cwd).then(servers => {
      if (servers && servers.length) send(ws, { type: 'mcp_list', servers });
    }).catch(() => {});
  } catch (err) {
    console.error('[ws] 获取会话列表失败:', err);
    send(ws, { type: 'error', message: '获取会话列表失败: ' + err.message });
  }
}

// ── Session creation / resume ──────────────────────────────────────────

async function handleCreateSession(conn, data) {
  // Validate directory
  const { directory } = data;
  if (!directory) {
    rawSend(conn.ws, { type: 'error', message: '请指定工作目录' });
    return;
  }

  // 其它会话继续在后台跑，这里只换视图
  ++conn.switchRevision;
  const prev = conn.view;
  const run = createRun(conn, prev);
  leaveView(conn);
  conn.view = run;
  run.cwd = directory;
  run.permissionMode = data.permissionMode || 'default';
  run.title = data.title || null;

  rawSend(conn.ws, { type: 'run_view', runId: run.runId, sessionId: null });
  rawSend(conn.ws, { type: 'status', status: 'ready', cwd: directory, sessionId: null, runId: run.runId });
  rawSend(conn.ws, { type: 'run_resumed', runId: run.runId, running: false, activity: 'idle' });
  // Refresh model / effort selectors for the newly-opened window.
  sendStaticModels(run.channel, run);
}

async function handleResumeSession(conn, data) {
  const { sessionId, directory } = data;
  if (!sessionId) {
    rawSend(conn.ws, { type: 'error', message: '未指定会话 ID' });
    return;
  }

  const revision = ++conn.switchRevision;
  const prev = conn.view;
  let run = findRunBySession(conn, sessionId);
  if (!run) {
    run = createRun(conn, prev);
    run.sessionId = sessionId;
  }
  if (prev !== run) leaveView(conn);
  conn.view = run;
  run.replaying = true;
  run.switchingSession = true;
  if (data.title) run.title = data.title;
  if (!isRunLive(run)) {
    run.cwd = directory || run.cwd || prev?.cwd || null;
    run.allowedTools.clear();
    run.permissionMode = data.permissionMode || run.permissionMode;
  }
  rawSend(conn.ws, { type: 'run_view', runId: run.runId, sessionId });

  const stale = () => run.closed || conn.closed || conn.switchRevision !== revision;
  // Load history
  try {
    const wasLive = isRunLive(run);
    let messages = await getSessionHistory(run.sessionId, run.cwd);
    if (stale()) return;
    // 读历史期间这一轮结束了：log 已清空，要重读才能拿到最后的回复
    if (wasLive && !isRunLive(run)) {
      messages = await getSessionHistory(run.sessionId, run.cwd);
      if (stale()) return;
    }
    rawSend(conn.ws, { type: 'history', sessionId: run.sessionId, messages: historyBeforeTurn(messages, run), runId: run.runId });
  } catch (err) {
    console.error('[ws] 加载历史失败:', err);
  }

  if (stale()) return;
  run.switchingSession = false;
  // Backfill the session's historical token usage for the topbar.
  getSessionUsage(run.sessionId).then(usage => {
    if (usage) rawSend(conn.ws, { type: 'session_usage', items: { [run.sessionId]: usage } });
  }).catch(() => {});

  rawSend(conn.ws, { type: 'status', status: 'ready', cwd: run.cwd, sessionId: run.sessionId, runId: run.runId });
  // Refresh model / effort selectors for the entered session window.
  sendStaticModels(run.channel, run);

  // 从这里到 replaying=false 全是同步的，不会漏消息也不会乱序
  const running = isRunLive(run);
  rawSend(conn.ws, { type: 'run_resumed', runId: run.runId, running, activity: run.activity });
  for (const msg of run.notices) rawSend(conn.ws, msg);
  run.notices = [];
  for (const msg of run.log) rawSend(conn.ws, msg);
  run.replaying = false;
  armFirstPrompt(run);
}

// ── User input / query execution ──────────────────────────────────────

// 遗留后台任务（2026-09-24）：本轮结束时还在跑、或在 result 之后才被停掉的后台任务
//   → 下一轮 CLI 启动会先处理它的遗留通知并抢在进程内 MCP 连接前开跑（panel_* 全部空返回）。
//   记下这类会话，下一轮正式查询前先冲刷（见 claude-service.js flushOrphanTaskNotifications）。
const orphanTaskSessions = new Set();
const orphanFlushes = new Map(); // sessionId → 进行中的冲刷
/** 正在后台探测能力模型的集合（防止同模型并发重复探测）。 */
const pendingProbes = new Set();
export function trackBackgroundTasks(tracker, msg) {
  if (!msg || msg.type !== 'system') {
    if (msg && msg.type === 'result') tracker.sawResult = true;
    return;
  }
  if (msg.subtype === 'task_started' && msg.task_id) tracker.running.add(msg.task_id);
  if (msg.subtype === 'task_notification' && msg.task_id) {
    tracker.running.delete(msg.task_id);
    if (tracker.sawResult) tracker.orphaned = true; // result 之后才停 = 随进程退出被杀
  }
}

function rememberRunTitle(run, data, content) {
  if (data.title) run.title = String(data.title);
  else if (!run.title) run.title = oneLine(content, 24);
}

function resetRunLog(run) { run.log = []; run.logBytes = 0; run.notices = []; }

async function handleUserInput(ws, state, data) {
  const { content, effort, images, clientId, queueIfBusy } = data;
  if (state.switchingSession) {
    send(ws, { type: 'status', status: 'busy', clientId });
    return;
  }
  // 没真正开始一轮也要回 idle，否则前端的待发送队列会一直等下去
  if (!content || !content.trim()) { if (!state.activeQuery) send(ws, { type: 'status', status: 'idle' }); return; }

  if (!state.cwd) {
    send(ws, { type: 'error', message: '请先选择一个工作目录' });
    send(ws, { type: 'status', status: 'idle' });
    return;
  }

  // 同时运行上限：退回给前端，有空位时它会重发（放在 seenClientIds 之前，重试才不会被当成重复）
  if (!isRunLive(state) && [...state.conn.runs.values()].filter(isRunLive).length >= MAX_CONCURRENT_RUNS) {
    send(ws, { type: 'run_limit', limit: MAX_CONCURRENT_RUNS, clientId });
    send(ws, { type: 'status', status: 'busy', clientId });
    return;
  }

  // 忙碌护栏（2026-09-24）：前端以为空闲、后端其实还在跑（状态不同步）时，普通发送一律退回让前端排队，
  //   绝不打断正在干活的一轮。前端收到 status:'busy' 会把这条放回待发送队列。
  //   "立即发送"会显式带 queueIfBusy:false，仍然走下面的打断逻辑（那是用户明确要打断）
  if (queueIfBusy !== false && state.turn && !state.turn.finished) {
    send(ws, { type: 'status', status: 'busy', clientId });
    return;
  }

  // 同一条消息重试（被退回后前端会隔几秒重发）→ 认准 clientId，收过一次就不再收
  if (clientId) {
    state.seenClientIds = state.seenClientIds || new Set();
    if (state.seenClientIds.has(clientId)) return;
    state.seenClientIds.add(clientId);
    if (state.seenClientIds.size > 500) {
      const first = state.seenClientIds.values().next().value;
      state.seenClientIds.delete(first);
    }
  }

  // 上一轮已经出了结果、CLI 进程只是在收尾 → 等它自然结束（最多 5 秒），不去打断它：
  //   打断收尾中的进程会误报"已中断"，还会让它的收尾代码把新一轮的 activeQuery 清掉（中断按钮失灵）。
  // ⚠ 一轮里可能有多个 result（遗留后台任务通知、后台代理完成都会单独跑成一小轮并出 result），
  //   所以看的是"最后一条消息是不是 result"（lastWasResult），而不是"出过 result"。
  //   2026-09-24 实测踩坑：重启后遗留通知先出了一个 result → 前端以为本轮结束 → 用户插话直接把正在干活的一轮打断了
  const revision = ++state.operationRevision;
  const prevTurn = state.turn;
  if (prevTurn && prevTurn.lastWasResult && !prevTurn.finished) {
    await Promise.race([prevTurn.done, new Promise(r => setTimeout(r, 5000))]);
    if (state.closed || state.operationRevision !== revision) return;
  }

  // 先登记本轮，再打断旧的：旧一轮的收尾代码看到 state.turn 已换人，就不会再发 cancelled/idle
  //   （否则前端会在新一轮刚开始时收到旧一轮的 idle，误以为空闲而把队列里的下一条发出来）
  // 本轮的收尾状态：lastWasResult（最后一条消息是 result = 正在收尾）/ lastResult / finished（循环已退出）/ done（循环退出时 resolve）
  let finishTurn;
  resetRunLog(state);
  rememberRunTitle(state, data, content);
  const turn = { prompt: content, lastWasResult: false, lastResult: null, finished: false, done: new Promise(r => { finishTurn = r; }), startedAt: Date.now() };
  state.turn = turn;

  // Interrupt any active query before starting a new one
  await interruptActive(state, 'replaced');
  if (state.turn !== turn || state.closed || state.operationRevision !== revision || turn.cancelReason) {
    turn.finished = true; finishTurn();
    if (!state.closed && state.turn === turn) send(ws, { type: 'status', status: 'idle' });
    return;
  }

  state.abortController = new AbortController();

  const canUseTool = createPermissionHandler(ws, state, turn);

  emitTurnEvent(state, { kind: 'start' });

  // Echo user message back to frontend
  send(ws, { type: 'user_echo', content, images, clientId });

  // 该模型从没测过 → 先探一次（最多 2 个小请求），把真实档位写进缓存。
  // 这是「未来 DS 出了 5 档，前端自动跟上」的机制：不需要改代码。
  // 别名（opus/sonnet）用 resolvedModel 去探真实模型，否则会探到内核的假数据。
  const curEntry = (state._lastModels || []).find(
    m => String(m.value).toLowerCase() === String(state.currentModel || '').toLowerCase()
      || (m.resolvedModel && String(m.resolvedModel).toLowerCase() === String(state.currentModel || '').toLowerCase()),
  );
  const resolvedForEffort = curEntry?.resolvedModel || null;
  const probeTarget = resolvedForEffort || state.currentModel;
  // 该模型从没测过 → 后台探一次（最多 2 个小请求），把真实档位写进缓存。
  // 这是「未来 DS 出了 5 档，前端自动跟上」的机制：不需要改代码。
  //
  // 关键：**绝不能 await**。探测要发真实 HTTP 请求（超时 20s × 2），
  // 阻塞在这里会让用户每轮多等最多 40 秒。本轮先用族规则/缓存值跑，
  // 探测完成后把新结论推给前端，下一条消息生效。
  if (probeTarget && !getFreshCapability(probeTarget) && !pendingProbes.has(probeTarget)) {
    pendingProbes.add(probeTarget);
    probeAndLearnModel(probeTarget)
      .then((learned) => {
        if (!Array.isArray(learned)) return;
        const policy = getEffortPolicy(state.currentModel, resolvedForEffort);
        if (!state.closed) {
          send(ws, {
            type: 'effort_applied',
            requested: state.currentEffort || null,
            applied: state.currentEffort || null,
            supported: policy.levels,
            downgraded: false,
            source: policy.source,
            model: state.currentModel,
          });
        }
      })
      .catch(() => {})
      .finally(() => pendingProbes.delete(probeTarget));
  }

  // 思考档位收敛：把前端请求的档位按「当前模型真实能力」降级，
  // 并把生效值回传 —— 前端显示的就是后端真正发出去的值。
  // 若内核已给出该模型的 supportedEffortLevels（state._lastModels），用它做准。
  const effortResolution = resolveEffort(
    state.currentModel, effort, curEntry?.supportsEffort ? curEntry.supportedEffortLevels : null, resolvedForEffort,
  );
  if (effort) {
    state.currentEffort = effortResolution.applied;
    send(ws, {
      type: 'effort_applied',
      requested: effortResolution.requested,
      applied: effortResolution.applied,
      supported: effortResolution.supported,
      downgraded: effortResolution.downgraded,
      source: effortResolution.source,
      model: state.currentModel,
    });
  }

  // 上一轮留下了被杀的后台任务 → 先冲刷遗留通知，否则本轮 panel_* 等进程内工具不可用
  const myAbort = state.abortController;
  if (state.sessionId && (orphanTaskSessions.has(state.sessionId) || orphanFlushes.has(state.sessionId))) {
    const sid = state.sessionId;
    let p = orphanFlushes.get(sid);
    if (!p) {                                   // 同一会话只冲刷一次；冲刷中又来的消息等它结束
      orphanTaskSessions.delete(sid);
      p = flushOrphanTaskNotifications({ cwd: state.cwd, resume: sid })
        .catch((err) => console.error('[ws] 冲刷遗留后台任务失败:', err && err.message))
        .finally(() => orphanFlushes.delete(sid));
      orphanFlushes.set(sid, p);
    }
    send(ws, { type: 'status', status: 'thinking' });
    await p;
    if (state.abortController !== myAbort || myAbort.signal.aborted) { // 冲刷期间用户又发了新消息/中断
      turn.finished = true; finishTurn();
      if (state.turn === turn) send(ws, { type: 'status', status: 'idle' });
      return;
    }
  }

  const bgTracker = { running: new Set(), sawResult: false, orphaned: false };
  const catalog = { skillNames: new Set(), commandNames: new Set(), revision: 0 };
  let querySessionId = state.sessionId;
  let q = null;
  try {
    q = createQuery({
      prompt: content,
      cwd: state.cwd,
      resume: state.sessionId,
      permissionMode: state.permissionMode,
      abortController: state.abortController,
      canUseTool,
      model: state.currentModel,
      resolvedModel: resolvedForEffort,
      effort: effortResolution.effort,
      images,
    });

    state.activeQuery = q;

    send(ws, { type: 'status', status: 'thinking' });

    for await (const msg of q) {
      // A replaced/interrupted CLI may still yield a buffered message. Do not
      // let its tasks, catalog or result mutate the replacement turn's UI.
      if (state.turn !== turn) break;
      // Capture session info from init message
      if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
        querySessionId = msg.session_id;
        state.sessionId = msg.session_id;
        // The init message carries the session's authoritative project
        // directory; keep the server's cwd in sync so session renames/deletes
        // target the same directory the agent actually used.
        if (msg.cwd) state.cwd = msg.cwd;
        send(ws, { type: 'session_info', sessionId: msg.session_id, cwd: msg.cwd, model: msg.model });
        sendActivity(state); // 后台新会话也要让前端知道它的 ID

        catalog.skillNames = new Set(msg.skills || []);
        const slashCommands = normalizeCommandList(msg.slash_commands, catalog.skillNames);
        catalog.commandNames = new Set(slashCommands.map(cmd => cmd.name));
        send(ws, { type: 'cmds_list', commands: slashCommands });
        const revision = ++catalog.revision;
        q.supportedCommands().then(commands => {
          // A late init response must not overwrite a newer dynamic catalog,
          // or the catalog of a replacement query/session.
          if (state.turn !== turn || state.activeQuery !== q || revision !== catalog.revision) return;
          sendCommandCatalog(ws, commands, catalog);
        }).catch(() => {
          if (state.turn !== turn || state.activeQuery !== q || revision !== catalog.revision) return;
          send(ws, { type: 'skills_list', skills: mergeSkillsByName(getLocalSkills(), loadCachedSkills()) });
        });

        // Get MCP server status — fall back to config-file parsing because
        // mcpServerStatus() returns an empty list in this environment.
        q.mcpServerStatus().then(servers => {
          const list = (servers && servers.length) ? servers : getConfiguredMcpServers(state.cwd);
          send(ws, { type: 'mcp_list', servers: list });
        }).catch(() => {
          send(ws, { type: 'mcp_list', servers: getConfiguredMcpServers(state.cwd) });
        });

        // Get available models
        q.supportedModels().then(models => {
          // 内核实测能力 → 存内存 + 磁盘缓存，供首条消息前/重启后使用
          rememberModelCapabilities(models);
          state._lastModels = models;
          const merged = mergeModelLists(models, getStaticModels());
          send(ws, { type: 'models_list', models: merged, current: msg.model });
        }).catch(() => {
          // If supportedModels fails, fall back to the static list so the
          // selector is not wiped down to nothing.
          const merged = mergeModelLists(null, getStaticModels());
          if (merged.length) {
            send(ws, { type: 'models_list', models: merged, current: state.currentModel || (merged[0] && merged[0].value) });
          }
        });
      }

      trackBackgroundTasks(bgTracker, msg);
      extractToolEvents(msg, state); // 原生监视器：工具事件 → /tool-events 订阅者
      if (msg.type === 'result') {
        turn.lastWasResult = true;
        turn.lastResult = msg;
      } else if (msg.type === 'assistant' || msg.type === 'stream_event' || msg.type === 'user') {
        turn.lastWasResult = false; // result 之后又有新活动 → 上一个 result 不是本轮的终点
      }
      if (msg.type === 'system' && msg.subtype === 'commands_changed') {
        ++catalog.revision;
        if (state.turn === turn) sendCommandCatalog(ws, msg.commands, catalog);
      } else {
        forwardMessage(ws, msg, turn);
      }
    }

    if (state.activeQuery === q) state.activeQuery = null;
  } catch (err) {
    if (err.name === 'AbortError' || myAbort.signal.aborted) {
      // 已出结果后的收尾被打断 = 本轮其实正常完成，不报"已中断"
      if (!turn.lastWasResult && state.turn === turn) send(ws, { type: 'status', status: 'cancelled' });
    } else if (turn.lastWasResult && turn.lastResult && err.message?.includes('[ede_diagnostic]')) {
      // SDK diagnostic — CLI ended a turn normally but flagged is_error=true.
      // The result message was already forwarded; treat this as normal completion.
      console.log('[ws] SDK diagnostic (normal):', err.message);
      send(ws, { type: 'status', status: 'done' });
    } else if (turn.lastWasResult && isErrorResult(turn.lastResult)) {
      // The SDK already emitted and forwarded the authoritative error result.
      // Do not add a second generic error card when the iterator fails while
      // closing that same turn.
      console.error('[ws] query 收尾错误（result 已报告）:', err);
    } else {
      console.error('[ws] query 错误:', err);
      send(ws, { type: 'error', message: err.message || '执行出错' });
      send(ws, { type: 'status', status: 'error' });
      turn.errorEmitted = true;
      if (state.turn === turn) emitTurnEvent(state, { kind: 'error', durationMs: Date.now() - turn.startedAt, summary: oneLine(err.message || '执行出错') });
    }
    if (state.activeQuery === q) state.activeQuery = null;
  } finally {
    // 本轮结束时还有后台任务在跑（进程退出会杀掉），或 result 后才被停掉 → 标记，下一轮先冲刷
    if (querySessionId && (bgTracker.running.size > 0 || bgTracker.orphaned)) {
      orphanTaskSessions.add(querySessionId);
      console.log(`[ws] 会话 ${querySessionId.slice(0, 8)} 留下被杀的后台任务 → 下一轮前冲刷遗留通知`);
    }
    turn.finished = true;
    closePendingPrompts(state, turn.cancelReason || 'turn_ended', turn);
    finishTurn();
    // 桌面通知：整轮（进程）结束时按最后一个 result 报 done/error —— 不在每个 result 上报（中途的小 result 不是终点）
    //   被用户中断、被新一轮取代的不报
    const r = turn.lastResult;
    if (r && turn.lastWasResult && !turn.errorEmitted && state.turn === turn) {
      emitTurnEvent(state, {
        kind: isErrorResult(r) ? 'error' : 'done',
        durationMs: Date.now() - turn.startedAt,
        summary: oneLine(isErrorResult(r) ? resultErrorSummary(r) : r.result),
      });
    }
    // 进程彻底收尾 → 告诉前端"可以发下一条了"（待发送队列据此自动发送）；已被新一轮取代则不发
    if (state.turn === turn) {
      send(ws, { type: 'status', status: 'idle' });
      if (state.conn.view !== state || state.replaying) state.notices = state.log.filter(m => m.type === 'error');
      resetRunLogKeepNotices(state);
    }
  }
}

function resetRunLogKeepNotices(run) { run.log = []; run.logBytes = 0; }

// ── Interrupt ──────────────────────────────────────────────────────────

// 打断一个可能已经结束的查询：interrupt() 是异步的，失败必须显式吃掉，
//   否则"未处理的 Promise 失败"会让整个服务进程退出（前端表现为断联、要重启）
function safeInterrupt(q) {
  try {
    const p = q && q.interrupt();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
}

// ── 运行中插话（2026-11-02）───────────────────────────────
// 交给 CLI 自己的“运行中来消息”机制：priority 'next' 不打断当前工具，
// 模型在下一步（通常随下一个工具结果）看到“用户在你工作时发来新消息”。
// 实测：工具照常跑完；模型正在纯文字输出时，说完再单独回应一小轮；
// 这一轮已出结果在收尾时，进程可能马上退出，退回前端改为完成后发送。
function steerUserMessage(state, text, images) {
  const content = Array.isArray(images) && images.length
    ? [...images.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.media_type || 'image/png', data: img.data } })), { type: 'text', text }]
    : text;
  return { type: 'user', session_id: state.sessionId || '', parent_tool_use_id: null, priority: 'next', message: { role: 'user', content } };
}

function handleUserSteer(ws, state, data) {
  const { images, clientId } = data;
  const text = String(data.content || '').trim();
  if (!text) return;
  if (clientId) {
    state.seenClientIds = state.seenClientIds || new Set();
    const key = 'steer:' + clientId;
    if (state.seenClientIds.has(key)) return;
    state.seenClientIds.add(key);
  }
  const turn = state.turn, q = state.activeQuery;
  if (!turn || turn.finished || turn.lastWasResult || turn.cancelReason || !q || typeof q.streamInput !== 'function') {
    send(ws, { type: 'steer_rejected', clientId });
    return;
  }
  send(ws, { type: 'steer_echo', content: text, images, clientId });
  const message = steerUserMessage(state, text, images);
  // streamInput 要等这一轮结束才返回，不能 await；失败（管道已关）才需要处理
  Promise.resolve()
    .then(() => q.streamInput((async function* () { yield message; })()))
    .catch((err) => {
      console.error('[ws] 插话没送到:', err && err.message);
      if (state.turn === turn && !turn.finished) send(ws, { type: 'steer_failed', clientId });
    });
}

function handleInterrupt(ws, state) {
  if (state.turn && !state.turn.finished) {
    ++state.operationRevision; // also cancel an input still awaiting prevTurn.done
    state.turn.cancelReason = 'user_interrupt';
    closePendingPrompts(state, 'user_interrupt', state.turn);
    if (state.activeQuery) safeInterrupt(state.activeQuery);
    else { try { state.abortController?.abort(); } catch {} }
    send(ws, { type: 'status', status: 'interrupting' });
  }
}

async function interruptActive(state, reason = 'session_switched') {
  const query = state.activeQuery;
  const controller = state.abortController;
  // Settle BEFORE SDK abort signals, so a session switch is not called a user stop.
  closePendingPrompts(state, reason);
  if (query) {
    safeInterrupt(query);
    try { controller?.abort(); } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  if (state.activeQuery === query) state.activeQuery = null;
  if (state.abortController === controller) state.abortController = null;
}

// ── Permission handling ────────────────────────────────────────────────

const PROMPT_CANCEL_MESSAGES = {
  disconnected: '连接已断开',
  session_switched: '会话已切换',
  replaced: '请求已被新一轮替换',
  user_interrupt: '用户已停止本轮请求',
  sdk_cancelled: 'SDK 已取消该请求',
  turn_ended: '本轮已结束',
};

function tracePrompt(state, pending, phase, reason) {
  // Only lifecycle metadata. Never log tool input, paths, questions or credentials.
  console.info('[permission]', { requestId: pending.requestId, kind: pending.kind, phase, reason, pending: state.pendingPrompts.size });
}

function armFirstPrompt(state) {
  // 用户不在这个会话时不计时：等他切回来再给完整的 5/10 分钟
  if (state.conn.view !== state) return;
  // Only the displayed/first prompt owns a deadline; queued cards get their full
  // unchanged 5/10-minute window when they reach the front. No automatic allow.
  const pending = state.pendingPrompts.values().next().value;
  if (!pending || pending.timer !== null) return;
  pending.timer = setTimeout(() => pending.finish('timeout', {
    behavior: 'deny', message: pending.kind === 'question' ? '问题请求超时' : '权限请求超时',
  }), pending.kind === 'question' ? QUESTION_TIMEOUT_MS : PERMISSION_TIMEOUT_MS);
  tracePrompt(state, pending, 'waiting');
}

function closePendingPrompts(state, reason, turn) {
  for (const pending of [...state.pendingPrompts.values()]) {
    if (turn && pending.turn !== turn) continue;
    pending.finish(reason, { behavior: 'deny', message: PROMPT_CANCEL_MESSAGES[reason] }, false);
  }
  armFirstPrompt(state);
}

function matchingPrompt(state, data, kind) {
  if (data.requestId) {
    const pending = state.pendingPrompts.get(data.requestId);
    return pending?.kind === kind && pending.toolUseID === data.toolUseID ? pending : null;
  }
  // Never guess a late response by toolUseID: it can belong to an older request.
  return null;
}

function handlePromptShown(state, data) {
  const pending = matchingPrompt(state, data, data.kind);
  if (!pending || pending.shown) return;
  pending.shown = true;
  tracePrompt(state, pending, 'shown');
}

function createPermissionHandler(ws, state, turn) {
  return async (toolName, input, options) => {
    const reason = state.closed ? 'disconnected' : state.turn !== turn ? 'replaced'
      : turn.cancelReason || (turn.finished ? 'turn_ended' : options.signal?.aborted ? 'sdk_cancelled' : null);
    if (reason) return { behavior: 'deny', message: PROMPT_CANCEL_MESSAGES[reason] };

    // 「允许所有」：宿主侧自动放行普通权限请求。内核侧没开 allowDangerouslySkipPermissions，
    // 真 bypass 进不去，所以在这里兜住；问答与"必须人工交互"的卡不受影响。
    // 例外：requiresUserInteraction 是 SDK 运行期字段（不在公开 CanUseTool 类型里，勿删）；
    //   matchedAskRule 是 permissions.ask 规则强制的人工确认（sdk.d.ts 要求 host-side
    //   auto-approval 视为 rule-forced）；defaultToNo/suppressAlwaysAllowRule 不排除——
    //   它们只是"防误触/防记住"的 UI 保护，内核真 bypass 语义下本就不弹卡。
    if (state.permissionMode === 'bypassPermissions'
        && toolName !== 'AskUserQuestion'
        && options.requiresUserInteraction !== true
        && !options.matchedAskRule) {
      console.info('[permission]', { requestId: options.requestId || null, toolName, kind: 'permission', phase: 'auto_allowed', pending: state.pendingPrompts.size });
      return { behavior: 'allow' };
    }

    // AskUserQuestion always needs an answer, even if previously remembered.
    // A forced ask/safety check must not be bypassed by a remembered broad allow.
    const canRemember = !options.defaultToNo && !options.suppressAlwaysAllowRule && !options.matchedAskRule;
    if (toolName !== 'AskUserQuestion' && canRemember && state.allowedTools.has(toolName)) return { behavior: 'allow' };

    const kind = toolName === 'AskUserQuestion' ? 'question' : 'permission';
    const requestId = options.requestId || randomUUID();
    if (state.pendingPrompts.has(requestId)) return { behavior: 'deny', message: '重复的权限请求编号' };
    return new Promise((resolve) => {
      const pending = { requestId, toolUseID: options.toolUseID, toolName, kind, turn, input, canRemember, timer: null, shown: false };
      let settled = false;
      const onAbort = () => pending.finish('sdk_cancelled', { behavior: 'deny', message: PROMPT_CANCEL_MESSAGES.sdk_cancelled });
      pending.finish = (reason, result, advance = true) => {
        if (settled) return;
        settled = true;
        clearTimeout(pending.timer);
        options.signal?.removeEventListener('abort', onAbort);
        state.pendingPrompts.delete(requestId);
        send(ws, { type: `${kind}_${reason === 'timeout' ? 'timeout' : 'closed'}`, requestId, toolUseID: pending.toolUseID, reason, shown: pending.shown });
        tracePrompt(state, pending, 'closed', reason);
        resolve(result);
        if (advance) armFirstPrompt(state);
      };
      state.pendingPrompts.set(requestId, pending);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) { onAbort(); return; }
      tracePrompt(state, pending, 'queued');
      const questions = Array.isArray(input?.questions) ? input.questions : [];
      send(ws, kind === 'question' ? { type: 'question_request', requestId, toolUseID: pending.toolUseID, questions } : {
        type: 'permission_request', requestId, toolUseID: pending.toolUseID, toolName, input,
        title: options.title, displayName: options.displayName, description: options.description,
        decisionReason: options.decisionReason, blockedPath: options.blockedPath,
        suggestions: options.suggestions, agentID: options.agentID,
        defaultToNo: options.defaultToNo === true,
        suppressAlwaysAllowRule: !canRemember,
      });
      armFirstPrompt(state);
      emitTurnEvent(state, { kind: 'attention', what: kind, summary: kind === 'question'
        ? oneLine(questions[0]?.question || questions[0]?.header || 'AI 在等你回答问题')
        : oneLine(`${toolLabel(toolName)}：${options.title || options.description || summarizeInput(input) || toolName}`) });
    });
  };
}

function handleQuestionResponse(ws, state, data) {
  if (!data.requestId) { send(ws, { type: 'error', message: '界面版本过旧，回答未生效；请刷新后重新发起请求' }); return; }
  const pending = matchingPrompt(state, data, 'question');
  if (!pending) return;
  if (data.cancelled === true) {
    pending.finish('user_skipped', { behavior: 'deny', message: '用户跳过了问题' });
  } else {
    pending.finish('user_answered', { behavior: 'allow', updatedInput: { ...pending.input, answers: data.answers || {} } });
  }
}

function handlePermissionResponse(ws, state, data) {
  if (!data.requestId) { send(ws, { type: 'error', message: '界面版本过旧，授权未生效；请刷新后重新发起请求' }); return; }
  const pending = matchingPrompt(state, data, 'permission');
  if (!pending) return;
  if (data.granted === true) {
    // Trust the original server-side tool name, not the response's toolName.
    if (data.persistent === true && pending.canRemember) state.allowedTools.add(pending.toolName);
    // Omit updatedInput: keep the SDK's validated original input.
    pending.finish('user_allowed', { behavior: 'allow' });
  } else {
    pending.finish('user_denied', { behavior: 'deny', message: '用户拒绝' });
  }
}

// ── Directory picker ──────────────────────────────────────────────────

async function handlePickDirectory(ws, state) {
  const os = platform();

  if (os === 'win32') {
    // Use Shell.Application COM — works from Node.js MTA thread
    const ps = "$f=(New-Object -ComObject Shell.Application).BrowseForFolder(0,'Select working directory',0);if($f){$f.Self.Path}";
    exec(`powershell.exe -NoProfile -Command "${ps}"`, { timeout: 120000 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        send(ws, { type: 'directory_pick_cancelled' });
        return;
      }
      const path = stdout.trim().replace(/[/\\]$/, '');
      if (path) {
        send(ws, { type: 'directory_picked', path });
      } else {
        send(ws, { type: 'directory_pick_cancelled' });
      }
    });
    return;
  }

  let command, args;
  if (os === 'darwin') {
    command = 'osascript';
    args = ['-e', 'POSIX path of (choose folder with prompt "选择项目工作目录")'];
  } else if (os === 'linux') {
    command = 'zenity';
    args = ['--file-selection', '--directory', '--title=选择项目工作目录'];
  } else {
    send(ws, { type: 'directory_pick_fallback' });
    return;
  }

  execFile(command, args, { timeout: 120000 }, (err, stdout) => {
    if (err) {
      send(ws, { type: 'directory_pick_cancelled' });
      return;
    }
    const path = stdout.trim().replace(/[/\\]$/, '');
    if (path) {
      send(ws, { type: 'directory_picked', path });
    } else {
      send(ws, { type: 'directory_pick_cancelled' });
    }
  });
}

async function handleCreateDirectory(ws, state, data) {
  const parent = (data.parent || '').trim();
  const name = (data.name || '').trim();

  if (!parent || !name) {
    send(ws, { type: 'error', message: '请填写父目录和目录名' });
    return;
  }

  // Reject illegal characters in a single Windows path segment.
  if (/[<>:"/\\|?*]/.test(name) || name === '.' || name === '..') {
    send(ws, { type: 'error', message: '目录名包含非法字符' });
    return;
  }

  let parentPath;
  try {
    parentPath = resolve(parent);
  } catch {
    send(ws, { type: 'error', message: '父目录路径无效' });
    return;
  }

  if (!existsSync(parentPath) || !statSync(parentPath).isDirectory()) {
    send(ws, { type: 'error', message: '父目录不存在或不是文件夹' });
    return;
  }

  const newPath = join(parentPath, name);
  if (existsSync(newPath)) {
    send(ws, { type: 'error', message: `目录已存在: ${newPath}` });
    return;
  }

  try {
    mkdirSync(newPath, { recursive: true });
    send(ws, { type: 'directory_created', path: newPath });
  } catch (err) {
    console.error('[ws] 创建目录失败:', err);
    send(ws, { type: 'error', message: '创建目录失败: ' + err.message });
  }
}

// ── Rename session ─────────────────────────────────────────────────────

async function handleRenameSession(ws, state, data) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await renameSessionTitle(data.sessionId, data.title, state.cwd);
      const renamed = findRunBySession(state.conn, data.sessionId);
      if (renamed) renamed.title = data.title;
      send(ws, { type: 'session_renamed', sessionId: data.sessionId, title: data.title });
      return;
    } catch (err) {
      lastErr = err;
      // A brand-new session may not be persisted in the project directory yet
      // when the first auto-title arrives; wait a beat and retry before giving up.
      await new Promise(resolve => setTimeout(resolve, 700));
    }
  }
  console.error('[ws] 重命名失败:', lastErr);
  send(ws, { type: 'error', message: '重命名失败: ' + lastErr.message });
}

/** 删除会话前先停掉它的任务；后台的 run 直接移除，当前视图保留为空白会话。 */
async function stopRunForDelete(run) {
  run.turn = null;
  await interruptActive(run);
  resetRunLog(run);
  run.sessionId = null;
  run.allowedTools.clear();
  run.activity = 'idle';
  if (run.conn.view !== run) run.conn.runs.delete(run.runId);
}

async function handleDeleteSession(ws, state, data) {
  const { sessionId, directory } = data;
  if (!sessionId) {
    send(ws, { type: 'error', message: '未指定会话 ID' });
    return;
  }

  const dir = directory || state.cwd;

  try {
    // If we're deleting the session currently open in this connection,
    // stop any active query and reset the session state.
    const target = findRunBySession(state.conn, sessionId);
    if (target) await stopRunForDelete(target);

    await deleteSessionForId(sessionId, dir);
    send(ws, { type: 'session_deleted', sessionId });
  } catch (err) {
    console.error('[ws] 删除会话失败:', err);
    send(ws, { type: 'error', message: '删除会话失败: ' + err.message });
  }
}

async function handleDeleteSessionsInDir(ws, state, data) {
  const { directory } = data;
  if (!directory) {
    send(ws, { type: 'error', message: '未指定目录' });
    return;
  }

  try {
    const count = await deleteSessionsInDir(directory);

    // If we deleted sessions belonging to the current workspace, reset state.
    for (const target of [...state.conn.runs.values()]) {
      if (target.cwd !== directory) continue;
      await stopRunForDelete(target);
      if (target === state) send(ws, { type: 'status', status: 'ready', cwd: state.cwd, sessionId: null });
    }

    send(ws, { type: 'sessions_deleted_in_dir', directory, count });
  } catch (err) {
    console.error('[ws] 删除目录下会话失败:', err);
    send(ws, { type: 'error', message: '删除失败: ' + err.message });
  }
}

// ── Message forwarding ─────────────────────────────────────────────────

function normalizeContentBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string' && content.length > 0) {
    return [{ type: 'text', text: content }];
  }
  return [];
}

function normalizeCommandList(commands, skillNames = new Set()) {
  if (!Array.isArray(commands)) return [];
  const byName = new Map();
  const normalizedSkills = new Set([...skillNames].map(name => String(name).trim().replace(/^\/+/, '')));
  for (const command of commands) {
    const rawName = typeof command === 'string' ? command : command?.name;
    if (typeof rawName !== 'string') continue;
    const name = rawName.trim().replace(/^\/+/, '');
    if (!name) continue;
    const existing = byName.get(name);
    // Canonical built-ins win name collisions, regardless of arrival order.
    if (existing && (existing.builtin || command?.builtin !== true)) continue;
    const item = {
      name,
      description: typeof command === 'object' && command ? String(command.description || '') : '',
      argumentHint: typeof command === 'object' && command ? String(command.argumentHint || '') : '',
      aliases: typeof command === 'object' && command && Array.isArray(command.aliases)
        ? command.aliases.filter(alias => typeof alias === 'string')
        : [],
    };
    if (typeof command === 'object' && command && typeof command.builtin === 'boolean') {
      item.builtin = command.builtin;
    }
    byName.set(name, item);
  }
  // init.skills also includes bundled skills marked builtin:true. Keep those
  // in the Skills picker; builtin is precedence metadata, not a skill flag.
  return [...byName.values()].filter(item => !normalizedSkills.has(item.name));
}

function splitCommandCatalog(commands, skillNames = new Set(), commandNames = new Set()) {
  const normalized = normalizeCommandList(commands);
  const isSkill = cmd => skillNames.has(cmd.name) ||
    (cmd.builtin !== true && !commandNames.has(cmd.name));
  return {
    commands: normalized.filter(cmd => !isSkill(cmd)),
    skills: normalized.filter(isSkill),
  };
}

function sendCommandCatalog(ws, commands, catalog) {
  const split = splitCommandCatalog(commands, catalog.skillNames, catalog.commandNames);
  const commandNames = new Set(split.commands.map(cmd => cmd.name));
  // A successful SDK snapshot replaces prior SDK entries; only on-disk skills
  // are supplemental. Merging the old cache here would resurrect removed rows.
  const skills = mergeSkillsByName(split.skills, getLocalSkills())
    .filter(skill => !commandNames.has(skill.name));
  send(ws, { type: 'cmds_list', commands: split.commands });
  send(ws, { type: 'skills_list', skills });
  saveCachedSkills(skills);
}

function isErrorResult(msg) {
  return Boolean(msg && msg.type === 'result' && (
    msg.is_error === true || msg.subtype === 'error' || String(msg.subtype || '').startsWith('error_')
  ));
}

function resultErrorSummary(msg) {
  const details = [];
  if (Array.isArray(msg?.errors)) {
    details.push(...msg.errors.filter(Boolean).map(String));
  }
  if (msg?.result) details.push(String(msg.result));
  if (msg?.terminal_reason) details.push(String(msg.terminal_reason));
  if (msg?.stop_reason) details.push(String(msg.stop_reason));
  return [...new Set(details.map(detail => detail.trim()).filter(Boolean))].join('\n') || String(msg?.subtype || '执行出错');
}

function forwardMessage(ws, msg, turn) {
  switch (msg.type) {
    case 'assistant':
      // Full assistant message (complete content blocks)
      send(ws, {
        type: 'assistant',
        content: normalizeContentBlocks(msg.message?.content),
        parent_tool_use_id: msg.parent_tool_use_id,
        uuid: msg.uuid,
        session_id: msg.session_id,
        error: msg.error,
      });
      break;

    case 'stream_event':
      // Partial streaming event
      send(ws, {
        type: 'stream_event',
        event: msg.event,
        parent_tool_use_id: msg.parent_tool_use_id,
        uuid: msg.uuid,
        session_id: msg.session_id,
        ttft_ms: msg.ttft_ms,
      });
      break;

    case 'tool_progress':
      send(ws, {
        type: 'tool_progress',
        tool_use_id: msg.tool_use_id,
        tool_name: msg.tool_name,
        elapsed_time_seconds: msg.elapsed_time_seconds,
        parent_tool_use_id: msg.parent_tool_use_id,
        task_id: msg.task_id,
        uuid: msg.uuid,
        session_id: msg.session_id,
      });
      break;

    case 'result':
      send(ws, {
        type: 'result',
        subtype: msg.subtype,
        duration_ms: msg.duration_ms,
        duration_api_ms: msg.duration_api_ms,
        num_turns: msg.num_turns,
        result: msg.result,
        stop_reason: msg.stop_reason,
        total_cost_usd: msg.total_cost_usd,
        usage: msg.usage,
        modelUsage: msg.modelUsage,
        permission_denials: msg.permission_denials,
        is_error: msg.is_error,
        errors: msg.errors,
        terminal_reason: msg.terminal_reason,
        startup_failure_reason: msg.startup_failure_reason,
        user_message_uuid: msg.user_message_uuid,
        user_message_uuids: msg.user_message_uuids,
        result_index: msg.result_index,
        queued_turn_count: msg.queued_turn_count,
        api_error_status: msg.api_error_status,
        uuid: msg.uuid,
        session_id: msg.session_id,
      });

      send(ws, { type: 'status', status: 'done' });
      break;

    case 'user': {
      // SDK replays user messages during resumed sessions.
      // Interrupt markers are synthetic, show as system messages.
      const blocks = normalizeContentBlocks(typeof msg.message === 'string' ? msg.message : msg.message?.content);
      for (const block of blocks) {
        if (block?.type === 'tool_result') {
          send(ws, { type: 'tool_result', tool_use_id: block.tool_use_id, is_error: block.is_error === true, uuid: msg.uuid, session_id: msg.session_id });
        }
      }
      const userText = blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('\n');
      const isInterrupted = /^\[Request interrupted by user(?: for tool use)?\]$/.test(userText.trim());

      if (isInterrupted) {
        const userStopped = turn?.cancelReason === 'user_interrupt';
        send(ws, { type: 'system', subtype: 'interrupted', reason: userStopped ? 'user_interrupt' : 'sdk_interrupted', message: userStopped ? '请求已被用户中断' : '请求已中断（SDK 标记，未确认用户主动停止）', uuid: msg.uuid, session_id: msg.session_id });
      } else {
        send(ws, { type: 'user', content: userText, uuid: msg.uuid, session_id: msg.session_id });
      }
      break;
    }

    case 'system':
      if (msg.subtype === 'init') {
        // Already handled above, skip
      } else if (msg.subtype === 'status') {
        send(ws, { type: 'status', status: msg.status, permissionMode: msg.permissionMode });
      } else if (msg.subtype === 'permission_denied') {
        send(ws, {
          type: 'permission_denied',
          tool_name: msg.tool_name,
          tool_use_id: msg.tool_use_id,
          message: msg.message,
          decision_reason: msg.decision_reason,
        });
      } else if (['task_started', 'task_updated', 'task_progress', 'task_notification', 'background_tasks_changed'].includes(msg.subtype)) {
        send(ws, {
          type: 'task_event',
          subtype: msg.subtype,
          task_id: msg.task_id,
          description: msg.description,
          status: msg.status,
          patch: msg.patch,
          summary: msg.summary,
          tasks: msg.tasks,
          background_tasks: msg.tasks,
          skip_transcript: msg.skip_transcript,
          uuid: msg.uuid,
          session_id: msg.session_id,
        });
      } else if (msg.subtype === 'compact_boundary') {
        send(ws, { type: 'system', subtype: 'compact_boundary', metadata: msg.compact_metadata });
      } else if (msg.subtype === 'local_command_output') {
        send(ws, {
          type: 'assistant',
          content: normalizeContentBlocks(msg.content),
          uuid: msg.uuid,
          session_id: msg.session_id,
        });
      }
      break;

    default:
      // For any other message types, send as generic
      send(ws, { type: 'unknown', raw: msg });
  }
}

// ── MCP management ────────────────────────────────────────────────────

async function handleMcpStatus(ws, state) {
  if (!state.activeQuery) {
    send(ws, { type: 'error', message: '没有活跃会话' });
    return;
  }
  try {
    const servers = await state.activeQuery.mcpServerStatus();
    send(ws, { type: 'mcp_list', servers });
  } catch (err) {
    send(ws, { type: 'error', message: '获取 MCP 状态失败: ' + err.message });
  }
}

async function handleMcpToggle(ws, state, data) {
  const { serverName, enabled } = data;
  if (!serverName) {
    send(ws, { type: 'error', message: '未指定服务器名称' });
    return;
  }
  // 持久化始终执行（不依赖活跃会话）
  setMcpServerDisabled(serverName, !enabled);

  // 有活跃会话：运行时切换 + 返回实时状态
  if (state.activeQuery) {
    try {
      await state.activeQuery.toggleMcpServer(serverName, enabled);
      const servers = await state.activeQuery.mcpServerStatus();
      send(ws, { type: 'mcp_list', servers });
    } catch (err) {
      send(ws, { type: 'error', message: '切换 MCP 服务器失败: ' + err.message });
    }
    return;
  }

  // 无活跃会话：从配置读取并应用禁用状态
  const disabled = new Set(getDisabledMcpServers());
  const servers = getConfiguredMcpServers(state.cwd).map((s) => {
    if (disabled.has(s.name)) return { ...s, status: 'disabled' };
    return s;
  });
  send(ws, { type: 'mcp_list', servers });
}

async function handleMcpReconnect(ws, state, data) {
  if (!state.activeQuery) {
    send(ws, { type: 'error', message: '没有活跃会话' });
    return;
  }
  const { serverName } = data;
  if (!serverName) {
    send(ws, { type: 'error', message: '未指定服务器名称' });
    return;
  }
  try {
    await state.activeQuery.reconnectMcpServer(serverName);
    const servers = await state.activeQuery.mcpServerStatus();
    send(ws, { type: 'mcp_list', servers });
  } catch (err) {
    send(ws, { type: 'error', message: '重连 MCP 服务器失败: ' + err.message });
  }
}

async function handleModelSet(ws, state, data) {
  const { model } = data;
  if (!model) return;
  state.currentModel = model;
  if (state.activeQuery) {
    try {
      await state.activeQuery.setModel(model);
    } catch {}
  }
  // 换模型后，已记住的档位可能超出新模型能力 → 立刻收敛并告知前端
  const live = (state._lastModels || []).find(
    m => String(m.value).toLowerCase() === String(model).toLowerCase()
      || (m.resolvedModel && String(m.resolvedModel).toLowerCase() === String(model).toLowerCase()),
  );
  const resolved = live?.resolvedModel || null;
  const policy = getEffortPolicy(model, resolved);
  if (Array.isArray(policy.levels) && state.currentEffort) {
    const res = resolveEffort(model, state.currentEffort, live?.supportsEffort ? live.supportedEffortLevels : null, resolved);
    if (res.downgraded) {
      state.currentEffort = res.applied;
      send(ws, {
        type: 'effort_applied',
        requested: res.requested,
        applied: res.applied,
        supported: res.supported,
        downgraded: true,
        source: res.source,
        model,
      });
    }
  }
  // Always respond with a complete (merged) list so the selector never loses
  // entries after a selection.
  const merged = mergeModelLists(state._lastModels, getStaticModels());
  if (merged.length) {
    send(ws, { type: 'models_list', models: merged, current: model });
  } else {
    sendStaticModels(ws, state);
  }
}
