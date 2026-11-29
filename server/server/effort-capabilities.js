/**
 * 思考档位（effort）能力探测与自适应模块（2026-10-22）
 *
 * 为什么单独拆一个文件：
 *   中转站 /v1/models 不返回任何能力元数据；内核在第三方下又把所有模型判成
 *   firstParty（全部 5 档）。所以「这个模型到底支持几档」只能靠实测 + 学习。
 *
 * 本模块的职责：
 *   1. 探测（probe）：真发一次极小的请求，看服务端如何响应某个档位
 *   2. 学习（learn）：把探测/真实使用的结论写进能力缓存
 *   3. 自适应：缓存过期或模型版本变化时自动重探
 *
 * 设计原则：
 *   - 探测是**被动**的：只在用户真正用到该模型时才做，不后台扫全部模型（省钱）
 *   - 探测结果可被用户配置覆盖（settings.json 的 CLAUDE_CODE_MODEL_CAPABILITIES）
 *   - 缓存带 checkedAt，超过 TTL 自动失效重探
 *   - 任何探测失败都不改变现有行为（保守）
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const ALL_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** 内核能力开关只覆盖这两个档；low/medium/high 始终可用。 */
export const EFFORT_CAPABILITY_BY_LEVEL = { xhigh: 'xhigh_effort', max: 'max_effort' };

const CACHE_PATH = join(homedir(), '.ccgadesktop', 'effort-capabilities.json');
/** 缓存有效期：30 天。模型版本升级（如 v4.1→v4.2）会因名字变化自动重探。 */
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 探测请求的最大输出，够判断是否被接受即可。 */
const PROBE_MAX_TOKENS = 16;

// ── 缓存 ─────────────────────────────────────────────────────────────────

let cache = new Map();       // modelKeyLower -> { levels, checkedAt, source, evidence }
let cacheLoaded = false;

function loadCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    if (!existsSync(CACHE_PATH)) return;
    const raw = JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
    for (const [k, v] of Object.entries(raw || {})) {
      if (v && Array.isArray(v.levels)) cache.set(k, v);
    }
  } catch { /* 坏了就当空缓存 */ }
}

function saveCache() {
  try {
    mkdirSync(dirname(CACHE_PATH), { recursive: true });
    writeFileSync(CACHE_PATH, JSON.stringify(Object.fromEntries(cache), null, 2));
  } catch { /* 写不了就退化为内存态 */ }
}

function modelKey(model) {
  return String(model || '').toLowerCase().replace(/\[1m\]/gi, '').trim();
}

/** 取缓存（不看 TTL）。 */
export function getCachedCapability(model) {
  loadCache();
  return cache.get(modelKey(model)) || null;
}

/** 取缓存，且未过期。只返回「有档位结论」的记录（inconclusive 不算）。 */
export function getFreshCapability(model) {
  const hit = getCachedCapability(model);
  if (!hit) return null;
  if (!Array.isArray(hit.levels)) return null; // inconclusive 记录不当作结论
  const age = Date.now() - Date.parse(hit.checkedAt || 0);
  if (!Number.isFinite(age) || age > CACHE_TTL_MS) return null;
  return hit;
}

/** 记录一次结论。levels=[] 表示确认不支持。 */
export function rememberCapability(model, levels, source = 'probe', evidence = null) {
  loadCache();
  const key = modelKey(model);
  if (!key) return;
  const prev = cache.get(key);
  const next = {
    levels: Array.isArray(levels) ? levels.slice() : [],
    checkedAt: new Date().toISOString(),
    source,
    ...(evidence ? { evidence } : {}),
  };
  // 同结论不重复写盘
  if (prev && JSON.stringify(prev.levels) === JSON.stringify(next.levels) && prev.source === next.source) {
    prev.checkedAt = next.checkedAt;
    saveCache();
    return;
  }
  cache.set(key, next);
  saveCache();
}

/**
 * 记录「探测失败/无区分度」这件事，避免每条消息都重复探测。
 *
 * 这和「确认档位」是两回事：inconclusive 不给出档位结论，
 * 只是标记「最近试过了，别马上再试」。下次使用时会先用族规则，
 * 等 TTL 到期（默认 6 小时）再试一次。
 */
export function rememberInconclusive(model, reason = 'no-discrimination') {
  loadCache();
  const key = modelKey(model);
  if (!key) return;
  const prev = cache.get(key);
  // 已有确定的档位结论 → 不要用 inconclusive 覆盖
  if (prev && prev.source !== 'inconclusive') return;
  cache.set(key, {
    levels: null,
    checkedAt: new Date().toISOString(),
    source: 'inconclusive',
    reason,
  });
  saveCache();
}

/** 最近的探测是否刚刚失败过（避免每次消息都重试）。 */
const INCONCLUSIVE_TTL_MS = 6 * 60 * 60 * 1000;
export function recentlyInconclusive(model) {
  loadCache();
  const hit = cache.get(modelKey(model));
  if (!hit || hit.source !== 'inconclusive') return false;
  const age = Date.now() - Date.parse(hit.checkedAt || 0);
  return Number.isFinite(age) && age < INCONCLUSIVE_TTL_MS;
}

/** 手动遗忘某个模型（模型升级后想立刻重探）。 */
export function forgetCapability(model) {
  loadCache();
  const key = modelKey(model);
  if (cache.delete(key)) saveCache();
}

/** 导出全部缓存（诊断/UI 用）。 */
export function listCachedCapabilities() {
  loadCache();
  return Object.fromEntries(cache);
}

// ── 探测 ─────────────────────────────────────────────────────────────────

/** 什么算「明确拒绝该档位」。中转站五花八门，这里覆盖常见几种。 */
function isEffortRejection(status, bodyText) {
  if (status === 400 || status === 422) return true;
  const t = String(bodyText || '').toLowerCase();
  return /(effort|reasoning[_\s-]?effort|xhigh|max_effort)[^.]{0,80}(not\s*support|unsupported|invalid|unknown|not\s*allowed)/.test(t)
    || /(unsupported|invalid)[^.]{0,40}(effort|xhigh|max)/.test(t);
}

/** 什么算「模型根本不存在」。 */
function isModelMissing(status, bodyText) {
  if (status === 404) return true;
  const t = String(bodyText || '').toLowerCase();
  return /(model)[^.]{0,60}(not\s*found|does\s*not\s*exist|unknown)/.test(t) && status >= 400;
}

/**
 * 探测单个档位是否被接受。
 *
 * 策略：发一个 max_tokens=16 的最小请求，带 thinking + output_config.effort。
 * 只看「是否被明确拒绝」，不看输出内容 —— 便宜且稳。
 *
 * @returns {{accepted: boolean|null, status: number, detail: string}}
 *   accepted=null 表示无法判断（网络错误、鉴权失败等）
 */
export async function probeEffort(baseUrl, token, model, level, { timeoutMs = 20000 } = {}) {
  if (!baseUrl || !token) return { accepted: null, status: 0, detail: 'no-credentials' };
  const url = String(baseUrl).replace(/\/+$/, '') + '/v1/messages';
  const body = {
    model,
    max_tokens: PROBE_MAX_TOKENS,
    messages: [{ role: 'user', content: 'ok' }],
    thinking: { type: 'adaptive' },
    output_config: { effort: level },
  };
  let res, text;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': token,
        authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    return { accepted: null, status: 0, detail: 'network:' + (e && e.message) };
  }
  const snippet = String(text || '').slice(0, 300).replace(/\s+/g, ' ');
  if (res.ok) return { accepted: true, status: res.status, detail: snippet };
  if (isModelMissing(res.status, text)) return { accepted: null, status: res.status, detail: 'model-missing: ' + snippet };
  if (isEffortRejection(res.status, text)) return { accepted: false, status: res.status, detail: snippet };
  // 鉴权/限流/服务端错误：不能据此判断能力
  return { accepted: null, status: res.status, detail: 'inconclusive: ' + snippet };
}

/**
 * 探测一个模型的完整档位集合。
 *
 * 重要限制（2026-10-22 实测）：部分中转站对**任何** effort 都返回 200，
 * 不做校验。此时探测会得出「全 5 档」的结论——这不是真的，是把谎话当真。
 *
 * 所以本函数只在「探测有区分度」时才给结论：
 *   - 至少有一个档位被明确拒绝 → 有区分度，结论可信
 *   - 全部被接受 → **无法判断**，返回 probed=false，交给上层用已知事实/族规则
 *
 * @returns {{levels: string[]|null, probed: boolean, detail: object[], reason?: string}}
 */
export async function probeModelEfforts(baseUrl, token, model, opts = {}) {
  const details = [];
  const accepted = [];
  // 五个档位全部独立探测。不能假设 low/medium/high 一定可用——
  // 有的模型档位集合不是连续前缀（例如 low/high/max）。
  for (const level of ALL_EFFORT_LEVELS) {
    const r = await probeEffort(baseUrl, token, model, level, opts);
    details.push({ level, ...r });
    if (r.accepted === null) {
      return { levels: null, probed: false, detail: details };
    }
    if (r.accepted) accepted.push(level);
  }
  // 全部被接受 = 没有区分度（站点不校验 effort），不能据此断言支持 5 档
  if (accepted.length === ALL_EFFORT_LEVELS.length) {
    return { levels: null, probed: false, detail: details, reason: 'no-discrimination' };
  }
  // 一个都没被接受：可能整个 effort 参数都不支持，也可能站点只回 400。
  // 无法区分，不下结论。
  if (accepted.length === 0) {
    return { levels: null, probed: false, detail: details, reason: 'all-rejected' };
  }
  return { levels: ALL_EFFORT_LEVELS.filter(l => accepted.includes(l)), probed: true, detail: details };
}

/**
 * 深度探测：用「同一问题、不同档位」比较思考量，判断档位是否真的生效。
 *
 * 这是唯一能穿透「中转站不校验 effort」的验证方式：
 * 如果 low 和 max 的 thinking 长度几乎一样，说明档位参数被丢弃了。
 *
 * 代价：2 次真实模型调用（有 token 成本），所以只在用户显式触发时用，
 * 或作为「疑似支持高档位」的确认步骤（低频）。
 *
 * @returns {{effective: boolean|null, lowChars: number, highChars: number, ratio: number, detail: object}}
 */
export async function verifyEffortEffect(baseUrl, token, model, { timeoutMs = 180000, maxTokens = 32000 } = {}) {
  const prompt = '一个密码锁有 4 位数字，每位 0-9。已知：1) 恰好两位数字相同；'
    + '2) 首位与末位之和等于中间两位之和；3) 四位数字之和为 18；4) 该数能被 9 整除且是偶数。'
    + '请给出所有可能的解并说明推理过程。';
  const call = async (effort) => {
    try {
      const res = await fetch(String(baseUrl).replace(/\/+$/, '') + '/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': token,
          authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          // max_tokens 必须给足：不同档位的思考量可能差好几倍，
          // 给小了高档位会被截断，导致「高档位反而更短」的假结论。
          // 实测 glm-5.1 在 max_tokens=12000 时 max 档直接撞上限（stop_reason=max_tokens）。
          model, max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
          thinking: { type: 'adaptive' },
          output_config: { effort },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return { ok: false, chars: 0, err: res.status };
      const j = await res.json();
      let chars = 0;
      for (const b of j.content || []) {
        if (b.type === 'thinking') chars += (b.thinking || '').length;
      }
      return {
        ok: true, chars,
        // 被截断的样本不能用来比较 —— 必须让调用方知道
        truncated: j.stop_reason === 'max_tokens',
        stopReason: j.stop_reason ?? null,
        thinkingTokens: j.usage?.output_tokens_details?.thinking_tokens ?? null,
      };
    } catch (e) {
      return { ok: false, chars: 0, err: e.message };
    }
  };
  const lo = await call('low');
  const hi = await call('max');
  if (!lo.ok || !hi.ok) {
    return { effective: null, lowChars: lo.chars, highChars: hi.chars, ratio: 0, detail: { lo, hi } };
  }
  // 任一档被截断 → 结论无效（宁可说不知道，也不要给错答案）
  if (lo.truncated || hi.truncated) {
    return {
      effective: null, lowChars: lo.chars, highChars: hi.chars, ratio: 0,
      reason: 'truncated',
      detail: { lo, hi },
    };
  }
  // 比值 < 1.15 视为「没有明显差别」
  const ratio = lo.chars > 0 ? hi.chars / lo.chars : (hi.chars > 0 ? Infinity : 1);
  const effective = ratio >= 1.15;
  return { effective, lowChars: lo.chars, highChars: hi.chars, ratio, detail: { lo, hi } };
}
