#!/usr/bin/env node
/**
 * 思考档位诊断 CLI（2026-10-22）
 *
 * 用法（在 D:\ccgadesktop\server 下）：
 *   node scripts/effort.mjs list                     列出所有模型的能力与来源
 *   node scripts/effort.mjs show <model>             看某个模型当前判定
 *   node scripts/effort.mjs set <model> low,medium   手动声明（写缓存，长期有效）
 *   node scripts/effort.mjs reset <model>            清掉实测/手动结论，回到族规则
 *   node scripts/effort.mjs probe <model>            对中转站探测一次（有区分度才下结论）
 *   node scripts/effort.mjs verify <model>           深度验证：比较 low/max 的思考量
 */
import {
  describeEffortPolicy, setManualCapability, resetCapability,
  listCachedCapabilities, getStaticModels,
} from '../server/claude-service.js';
import { probeModelEfforts, verifyEffortEffect } from '../server/effort-capabilities.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const [cmd, modelArg, levelsArg] = process.argv.slice(2);

function readEnv() {
  try {
    const p = join(homedir(), '.claude', 'settings.json');
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return raw.env || {};
  } catch { return {}; }
}

const pad = (s, n) => String(s ?? '').padEnd(n);

switch (cmd) {
  case 'list': {
    // getStaticModels 的 proxy 模型列表是异步填充的（首次要等 /v1/models 返回），
    // 先触发再轮询等待，否则只会看到 settings.json 里的那一个当前模型。
    getStaticModels();
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (getStaticModels().length > 1) break;
    }
    const models = getStaticModels().map(m => m.value);
    const cached = listCachedCapabilities();
    console.log(pad('model', 28), pad('levels', 40), 'source');
    console.log('─'.repeat(90));
    for (const m of models) {
      const d = describeEffortPolicy(m);
      console.log(pad(m, 28), pad(JSON.stringify(d.levels), 40), d.source);
    }
    const extra = Object.keys(cached).filter(k => !models.some(m => m.toLowerCase() === k));
    if (extra.length) {
      console.log('\n缓存中额外记录：');
      for (const k of extra) console.log(' ', pad(k, 28), JSON.stringify(cached[k].levels), cached[k].source);
    }
    break;
  }
  case 'show': {
    if (!modelArg) { console.error('需要模型名'); process.exit(2); }
    console.log(JSON.stringify(describeEffortPolicy(modelArg), null, 2));
    break;
  }
  case 'set': {
    if (!modelArg || !levelsArg) { console.error('用法: set <model> low,medium,high'); process.exit(2); }
    const levels = levelsArg.split(',').map(s => s.trim()).filter(Boolean);
    console.log(JSON.stringify(setManualCapability(modelArg, levels), null, 2));
    break;
  }
  case 'reset': {
    if (!modelArg) { console.error('需要模型名'); process.exit(2); }
    console.log(JSON.stringify(resetCapability(modelArg), null, 2));
    break;
  }
  case 'probe': {
    if (!modelArg) { console.error('需要模型名'); process.exit(2); }
    const env = readEnv();
    const r = await probeModelEfforts(env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN, modelArg, { timeoutMs: 60000 });
    console.log(JSON.stringify(r, null, 2));
    if (!r.probed) {
      console.log('\n⚠ 探测没有区分度（站点可能不校验 effort），未写入结论。');
      console.log('  若你确定该模型支持某些档位，用: node scripts/effort.mjs set ' + modelArg + ' low,medium,high,xhigh,max');
    }
    break;
  }
  case 'verify': {
    if (!modelArg) { console.error('需要模型名'); process.exit(2); }
    const env = readEnv();
    console.log('正在比较 low / max 的思考量（会真实调用模型，约 1-3 分钟）...');
    const r = await verifyEffortEffect(env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN, modelArg);
    console.log(JSON.stringify({
      effective: r.effective, lowChars: r.lowChars, highChars: r.highChars,
      ratio: Number(r.ratio.toFixed(2)), reason: r.reason ?? null,
      lowStop: r.detail?.lo?.stopReason ?? null, highStop: r.detail?.hi?.stopReason ?? null,
    }, null, 2));
    if (r.reason === 'truncated') {
      console.log('⚠ 输出被 max_tokens 截断，本次结论无效。');
      console.log('  max 档思考量大时会被截断，看起来"更短"，会得出错误结论。');
      console.log('  建议只对确定不受限的模型做验证，或改用更小的题目。');
    } else {
      console.log(r.effective === true
        ? '✅ 档位真实生效（max 的思考量明显多于 low）'
        : r.effective === false
          ? '❌ 档位未生效（两者思考量接近，参数可能被丢弃）'
          : '⚠ 无法判断（请求失败）');
    }
    break;
  }
  default:
    console.log(`思考档位诊断工具

  node scripts/effort.mjs list                 列出所有模型的能力与来源
  node scripts/effort.mjs show <model>         看某个模型当前判定
  node scripts/effort.mjs set <model> a,b,c    手动声明档位（长期有效）
  node scripts/effort.mjs reset <model>        清除结论，回到族规则
  node scripts/effort.mjs probe <model>        探测中转站是否校验档位
  node scripts/effort.mjs verify <model>       深度验证档位是否真实生效
`);
}
