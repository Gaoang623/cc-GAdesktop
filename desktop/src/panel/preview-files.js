'use strict';
/**
 * 本地文件预览：允许目录、MIME、类型判断。
 *
 * 只允许预览白名单目录下的文件（防止任意文件读取）。默认包含
 * D:\cc-images（codex-image）、D:\ccgadesktop截图、D:\blender_results、D:\tmp
 * 和用户 Pictures；可用环境变量 CCGADESKTOP_PREVIEW_DIRS 追加（分号分隔）。
 */

const path = require('node:path');
const os = require('node:os');

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);
const VIDEO_EXT = new Set(['.mp4', '.webm']);
// 自动抢面板预览的类型；普通源码/文本不在此列。
const PREVIEWABLE_EXT = new Set([
  ...IMAGE_EXT,
  ...VIDEO_EXT,
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx',
]);

// 只有生成/导出/渲染类工具的结果才自动开预览；Get-ChildItem / Write 等不抢面板。
const ARTIFACT_TOOL_RE =
  /(image|img|render|draw|export|save|screenshot|document|pptx?|docx?|xlsx?|pdf|video|comfy|blender|canvas)/i;

function isArtifactTool(toolName) {
  return ARTIFACT_TOOL_RE.test(String(toolName || ''));
}

function normalizeDir(dir) {
  try {
    return path.resolve(String(dir));
  } catch {
    return '';
  }
}

function defaultPreviewDirs() {
  const dirs = [];
  const env = process.env.CCGADESKTOP_PREVIEW_DIRS;
  if (env) {
    for (const part of String(env).split(';')) {
      if (part.trim()) dirs.push(part.trim());
    }
  }
  dirs.push(
    'D:\\cc-images',
    'D:\\ccgadesktop截图',
    'D:\\blender_results',
    'D:\\tmp',
    path.join(os.homedir(), 'Pictures'),
  );
  return [...new Set(dirs.map(normalizeDir).filter(Boolean))];
}

/**
 * 路径是否落在允许目录内。大小写不敏感（Windows），并拒绝 ../ 逃逸。
 * @param {string} filePath
 * @param {string[]} allowedDirs
 */
function isUnderDirectory(filePath, dir) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return false;
  let resolved;
  let normalized;
  try {
    resolved = path.resolve(filePath).toLowerCase();
    normalized = normalizeDir(dir).toLowerCase();
  } catch {
    return false;
  }
  if (!normalized) return false;
  const prefix = normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
  return resolved === normalized || resolved.startsWith(prefix);
}

function isAllowedPreviewPath(filePath, allowedDirs) {
  return (allowedDirs || []).some((dir) => isUnderDirectory(filePath, dir));
}

function extensionOf(filePath) {
  return path.extname(String(filePath || '')).toLowerCase();
}

function mimeForPath(filePath) {
  return MIME_BY_EXT[extensionOf(filePath)] || 'application/octet-stream';
}

function isImagePath(filePath) {
  return IMAGE_EXT.has(extensionOf(filePath));
}

function isVideoPath(filePath) {
  return VIDEO_EXT.has(extensionOf(filePath));
}

function isPdfPath(filePath) {
  return extensionOf(filePath) === '.pdf';
}

/** 只对媒体/文档类结果自动打开面板；普通源码/文本不抢面板。 */
function isPreviewableArtifact(filePath) {
  return PREVIEWABLE_EXT.has(extensionOf(filePath));
}

module.exports = {
  MIME_BY_EXT,
  defaultPreviewDirs,
  isUnderDirectory,
  isAllowedPreviewPath,
  mimeForPath,
  isImagePath,
  isVideoPath,
  isPdfPath,
  isPreviewableArtifact,
  isArtifactTool,
};
