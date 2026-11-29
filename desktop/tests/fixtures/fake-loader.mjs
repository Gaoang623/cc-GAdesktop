// ESM 加载钩子：ws-handler.js 里 import './claude-service.js' → 换成测试替身
export async function resolve(specifier, context, next) {
  if (specifier === './claude-service.js' && context.parentURL && context.parentURL.includes('ws-handler.js')) {
    return { url: new URL('./fake-claude-service.mjs', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
