// 纯内存测试替身：不导入真 service/SDK、不读取用户配置、不启动 CLI/模型。
let sessionList = [];
export function defineSessions(list) { sessionList = list; }
export const listSessionsForDir = async () => sessionList;
const historyScenarios = new Map();
export function defineHistory(sessionId, load) { historyScenarios.set(sessionId, load); }
export const getSessionHistory = async sessionId => historyScenarios.has(sessionId) ? historyScenarios.get(sessionId)() : [];
export const renameSessionTitle = async () => {};
export const deleteSessionForId = async () => {};
export const deleteSessionsInDir = async () => [];
export const getCachedSessionUsage = () => null;
export const getSessionUsage = async () => null;
export const getConfiguredMcpServers = () => [];
export const getMcpStatusMerged = async () => [];
export const setMcpServerDisabled = () => {};
export const getDisabledMcpServers = () => [];
export const getLocalSkills = () => [];
export const loadCachedSkills = () => [];
export const saveCachedSkills = () => {};
export const getStaticModels = () => [];
// 思考档位策略：测试替身保持「全档位、不降级」，让既有断言不受影响。
export const getEffortPolicy = () => ({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], source: 'test-stub' });
export const buildCapabilitiesEnvValue = () => null;
export const buildMeasuredCapabilityEnv = () => null;
export const rememberModelCapabilities = () => {};
export const getFreshCapability = () => null;
export const probeAndLearnModel = async () => null;
export const describeEffortPolicy = (model) => ({ model, levels: ['low', 'medium', 'high', 'xhigh', 'max'], source: 'test-stub', cached: null, kernelSpec: null });
export const setManualCapability = (model) => describeEffortPolicy(model);
export const resetCapability = (model) => describeEffortPolicy(model);
export const listCachedCapabilities = () => ({});
export const verifyEffortEffect = async () => ({ effective: null });
export const resolveEffort = (model, requested, liveLevels) => ({
  effort: requested || null,
  requested: requested || null,
  applied: requested || null,
  supported: Array.isArray(liveLevels) ? liveLevels : ['low', 'medium', 'high', 'xhigh', 'max'],
  downgraded: false,
  source: 'test-stub',
  verified: true,
});
export const orphanFlushCalls = [];
export const flushOrphanTaskNotifications = async options => { orphanFlushCalls.push(options); };
export function mergeSkillsByName(...lists) {
  const byName = new Map();
  for (const item of lists.flat()) if (item?.name && !byName.has(item.name)) byName.set(item.name, item);
  return [...byName.values()];
}
export const streamedInputs = []; // 插话：streamInput 收到的消息
const scenarios = new Map();
export function defineScenario(prompt, script) { scenarios.set(prompt, script); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 脚本由提示词选择：
//   "multi:<id>"  → 遗留通知先出一个 result（中途的小 result），然后本轮真正干活 2.5 秒，再出最终 result
//   "quick:<id>"  → 直接出 result
export function createQuery({ prompt, abortController, canUseTool }) {
  const text = String(prompt);
  const scenario = scenarios.get(text);
  async function* gen() {
    const abort = () => { if (abortController.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } };
    if (scenario) {
      try {
        for (const step of scenario.steps) {
          if (step.delay) { await sleep(step.delay); if (!scenario.allowBufferedAfterAbort) abort(); }
          if (step.error) throw new Error(step.error);
          if (step.run) await step.run({ canUseTool, abortController });
          if (step.message) yield step.message;
        }
      } finally { scenario.onFinished?.(); }
      return;
    }
    yield { type: 'system', subtype: 'init', session_id: 'fake-session', cwd: 'D:/tmp/queue-test', model: 'fake', skills: [], slash_commands: [] };
    if (text.startsWith('multi:')) {
      yield { type: 'result', subtype: 'success', result: '(遗留后台任务通知)', duration_ms: 300, is_error: false };
      await sleep(200); abort();
      yield { type: 'assistant', message: { content: [{ type: 'text', text: '正在干活…' }] } };
      for (let i = 0; i < 5; i++) { await sleep(500); abort(); }
      yield { type: 'result', subtype: 'success', result: '真正的结果 ' + text, duration_ms: 2700, is_error: false };
    } else {
      await sleep(100); abort();
      yield { type: 'result', subtype: 'success', result: '快速结果 ' + text, duration_ms: 100, is_error: false };
    }
    await sleep(300); // 进程收尾
  }
  const it = gen();
  // 真实 SDK 的 interrupt() 是异步的：查询已结束时它会返回一个失败的 Promise。
  // 这里刻意复现这个失败，用来验证服务端接得住（同步 try/catch 接不住 → 以前会让服务进程退出）
  it.interrupt = () => { try { abortController.abort(); } catch {} return Promise.reject(new Error('模拟：SDK 打断时异步失败')); };
  it.supportedCommands = async () => {
    if (scenario?.catalogDelay) await sleep(scenario.catalogDelay);
    return scenario?.commands || [];
  };
  it.mcpServerStatus = async () => [];
  it.supportedModels = async () => [];
  it.streamInput = async (stream) => {
    if (scenario?.streamInputError) throw new Error(scenario.streamInputError);
    for await (const message of stream) streamedInputs.push({ prompt: text, message });
  };
  return it;
}
