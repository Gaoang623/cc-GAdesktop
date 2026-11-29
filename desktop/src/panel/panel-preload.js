'use strict';
// 面板身份标记：给每个加载的页面打 data-ccgadesktop-panel="1"（DOM 共享，主世界可读）。
// 这是 AI 在多个 CDP target 中确认“哪一个是面板”的稳定凭证（不依赖标题/URL）。
function mark() {
  try {
    if (document && document.documentElement) {
      document.documentElement.setAttribute('data-ccgadesktop-panel', '1');
    }
  } catch { /* ignore */ }
}
mark();
document.addEventListener('DOMContentLoaded', mark, { once: true });
