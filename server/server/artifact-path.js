/**
 * 从工具结果里提取"可预览的本地文件路径"（图片 / PDF / Office / 视频）。
 *
 * 用途：工具事件除了给监视器一段摘要，还带一个 artifactPath；
 * 桌面外壳据此在右侧面板打开预览（如 codex-image 生成的图片）。
 *
 * 只认绝对路径 + 媒体后缀，避免把 Write 写出的 .md/.js 之类也当成预览目标。
 */

const MEDIA_EXT_RE =
  /\.(png|jpe?g|webp|gif|bmp|svg|pdf|docx?|pptx?|xlsx?|mp4|webm)$/i;

// 允许单反斜杠、双反斜杠（JSON 转义）和正斜杠三种写法。
// 负向后行断言：不要从 https://... 里把末尾的 "s:/" 当成盘符（会误识别成 s://...）。
const ABS_PATH_RE =
  /(?<![A-Za-z0-9])[A-Za-z]:(?:\\\\|\\|\/)[^"'\r\n<>|?*]+\.(?:png|jpe?g|webp|gif|bmp|svg|pdf|docx?|pptx?|xlsx?|mp4|webm)/i;

function normalizePath(value) {
  return String(value).replace(/\\\\/g, '\\');
}

export function isMediaPath(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    /^[A-Za-z]:[\\/]/.test(value) &&
    !/^[A-Za-z]:\/\//.test(value) && // 排除 s://、https:// 这类 URL 尾巴
    MEDIA_EXT_RE.test(value)
  );
}

/**
 * content 可能是：
 *   - SDK tool_result 的字符串；
 *   - content block 数组（[{type:'text', text:'...'}]）；
 *   - 嵌套 JSON 文本（codex-image 返回 {"path":"D:\\..."}）。
 * 返回第一个媒体文件绝对路径，找不到返回 ''。
 */
export function extractArtifactPath(content) {
  const blocks = Array.isArray(content)
    ? content
    : [{ type: 'text', text: typeof content === 'string' ? content : '' }];

  for (const block of blocks) {
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') continue;

    // 1) 完整 JSON：codex-image 等 MCP 的 {"path": "..."}
    try {
      const obj = JSON.parse(block.text);
      for (const key of ['path', 'file_path', 'output_path', 'savedPath', 'saved_path']) {
        if (obj && typeof obj[key] === 'string' && isMediaPath(obj[key])) return obj[key];
      }
    } catch {
      // 不是 JSON，继续走正则。
    }

    // 2) 普通文本里的绝对路径
    const match = block.text.match(ABS_PATH_RE);
    if (match) {
      const candidate = normalizePath(match[0]);
      if (isMediaPath(candidate)) return candidate;
    }
  }

  // 3) 兜底：把整块内容序列化后再找一次（处理多层转义）
  try {
    const text = JSON.stringify(content);
    const match = text.match(ABS_PATH_RE);
    if (match) {
      const candidate = normalizePath(match[0]);
      if (isMediaPath(candidate)) return candidate;
    }
  } catch {
    // ignore
  }

  return '';
}
