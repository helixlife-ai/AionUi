import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MAX_ATTACHMENTS = 10;
export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_MAX_DELIVERABLE_BYTES = 100 * 1024 * 1024; // 100 MiB

export const DEFAULT_UPLOAD_EXTENSIONS = Object.freeze([
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.csv',
  '.tsv',
  '.pptx',
  '.ppt',
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
]);

export const DEFAULT_DELIVERABLE_EXTENSIONS = Object.freeze([
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.json',
  '.html',
  '.htm',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
]);

const MIME_BY_EXTENSION = Object.freeze({
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
});

const BLOCKED_SYSTEM_ROOTS = Object.freeze([
  '/etc',
  '/root',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/sbin',
  '/usr/sbin',
  '/run',
  '/var/run',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.db-wal',
  '.db-shm',
]);

const SENSITIVE_FILENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^config\.toml$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  /credentials/i,
  /secret/i,
  /aionui-backend/i,
];

export class AttachmentBoundaryError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'AttachmentBoundaryError';
    this.code = code;
  }
}

/**
 * Parse a positive integer from env or return fallback.
 * @param {string | undefined} raw
 * @param {number} fallback
 */
function parsePositiveInt(raw, fallback) {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parse comma-separated extension allowlist from env.
 * @param {string | undefined} raw
 * @param {readonly string[]} fallback
 */
export function resolveAllowedExtensions(raw, fallback) {
  if (!raw || !raw.trim()) {
    return new Set(fallback);
  }
  const normalized = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .map((item) => (item.startsWith('.') ? item : `.${item}`));
  return new Set(normalized.length > 0 ? normalized : fallback);
}

/**
 * Read upload/download policy bounds from environment overrides.
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveAttachmentPolicy(env = process.env) {
  return {
    maxAttachments: parsePositiveInt(env.WORKSTATION_MAX_ATTACHMENTS, DEFAULT_MAX_ATTACHMENTS),
    maxFileBytes: parsePositiveInt(env.WORKSTATION_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES),
    maxTotalBytes: parsePositiveInt(env.WORKSTATION_MAX_TOTAL_BYTES, DEFAULT_MAX_TOTAL_BYTES),
    maxDeliverableBytes: parsePositiveInt(env.WORKSTATION_MAX_DELIVERABLE_BYTES, DEFAULT_MAX_DELIVERABLE_BYTES),
    allowedUploadExtensions: resolveAllowedExtensions(env.WORKSTATION_ALLOWED_EXTENSIONS, DEFAULT_UPLOAD_EXTENSIONS),
    allowedDeliverableExtensions: resolveAllowedExtensions(
      env.WORKSTATION_ALLOWED_DELIVERABLE_EXTENSIONS,
      DEFAULT_DELIVERABLE_EXTENSIONS
    ),
  };
}

/**
 * @param {string} targetPath
 * @returns {string}
 */
function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Check whether candidate is strictly equal to or inside root.
 * @param {string} candidatePath
 * @param {string} rootPath
 */
export function isPathInsideRoot(candidatePath, rootPath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Build normalized list of allowed workspace roots.
 * @param {{ cwd?: string; fsRoot?: string | null }} options
 * @returns {string[]}
 */
export function resolveAllowedRoots({ cwd = process.cwd(), fsRoot } = {}) {
  const candidates = [cwd, fsRoot].filter((value) => typeof value === 'string' && value.trim().length > 0);
  const seen = new Set();
  const roots = [];
  for (const dir of candidates) {
    const resolved = safeRealpath(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

/**
 * Check whether a resolved path falls inside a blocked system/credential root.
 * @param {string} resolvedPath
 */
function isBlockedSystemPath(resolvedPath) {
  for (const blocked of BLOCKED_SYSTEM_ROOTS) {
    if (isPathInsideRoot(resolvedPath, blocked)) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a filename looks like a credential/secret/database file.
 * @param {string} fileName
 */
export function isSensitiveFilename(fileName) {
  const base = path.basename(fileName);
  const ext = path.extname(base).toLowerCase();
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  return SENSITIVE_FILENAME_PATTERNS.some((pattern) => pattern.test(base));
}

/**
 * Look up MIME type from file extension.
 * @param {string} fileName
 */
export function getMimeTypeForFilename(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  return MIME_BY_EXTENSION[ext] || 'application/octet-stream';
}

/**
 * Compute SHA-256 hex digest of a file.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Validate explicit attachment file paths against upload boundary rules.
 *
 * Enforces:
 * - Path confinement to allowed workspace roots (`cwd`, `fsRoot`) after `realpath`
 * - Rejection of system/credential directories and sensitive filenames
 * - Regular files only (no directories)
 * - Extension allowlist
 * - Per-file size (> 0, <= maxFileBytes), total size (<= maxTotalBytes), count (<= maxAttachments)
 *
 * @param {string[]} filePaths
 * @param {{ cwd?: string; fsRoot?: string | null; env?: Record<string, string | undefined> }} [options]
 */
export async function validateUploadFiles(filePaths, options = {}) {
  const list = Array.isArray(filePaths) ? filePaths.filter((item) => typeof item === 'string' && item.trim()) : [];
  if (list.length === 0) {
    return [];
  }

  const cwd = options.cwd || process.cwd();
  const fsRoot = options.fsRoot ?? options.env?.AIONUI_FS_ROOT ?? process.env.AIONUI_FS_ROOT ?? null;
  const policy = resolveAttachmentPolicy(options.env);
  const allowedRoots = resolveAllowedRoots({ cwd, fsRoot });

  if (list.length > policy.maxAttachments) {
    throw new AttachmentBoundaryError(
      'ATTACHMENT_COUNT_EXCEEDED',
      `Too many attachments (${list.length}); maximum allowed is ${policy.maxAttachments}.`
    );
  }

  const seenRealPaths = new Set();
  const validated = [];
  let totalBytes = 0;

  for (const rawPath of list) {
    const absoluteCandidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    let realPath;
    try {
      realPath = fs.realpathSync(absoluteCandidate);
    } catch {
      throw new AttachmentBoundaryError('ATTACHMENT_NOT_FOUND', `Attachment file does not exist: ${rawPath}`);
    }

    if (isBlockedSystemPath(realPath)) {
      throw new AttachmentBoundaryError(
        'ATTACHMENT_PATH_FORBIDDEN',
        `Attachment path is inside a restricted system directory: ${rawPath}`
      );
    }

    const insideAllowed = allowedRoots.some((root) => isPathInsideRoot(realPath, root));
    if (!insideAllowed) {
      throw new AttachmentBoundaryError(
        'ATTACHMENT_OUTSIDE_WORKSPACE',
        `Attachment path escapes the allowed workspace root: ${rawPath}`
      );
    }

    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      throw new AttachmentBoundaryError(
        'ATTACHMENT_NOT_A_FILE',
        `Attachment must be a regular file (directories are not allowed): ${rawPath}`
      );
    }

    const fileName = path.basename(realPath);
    if (isSensitiveFilename(fileName)) {
      throw new AttachmentBoundaryError('ATTACHMENT_SENSITIVE_FILE', `Refusing to upload sensitive file: ${fileName}`);
    }

    const ext = path.extname(fileName).toLowerCase();
    if (!ext || !policy.allowedUploadExtensions.has(ext)) {
      throw new AttachmentBoundaryError(
        'ATTACHMENT_TYPE_NOT_ALLOWED',
        `File type "${ext || '(none)'}" is not in the allowed upload list for "${fileName}".`
      );
    }

    if (stat.size <= 0) {
      throw new AttachmentBoundaryError('ATTACHMENT_EMPTY', `Attachment file is empty: ${fileName}`);
    }

    if (stat.size > policy.maxFileBytes) {
      throw new AttachmentBoundaryError(
        'ATTACHMENT_TOO_LARGE',
        `Attachment "${fileName}" (${stat.size} bytes) exceeds the ${policy.maxFileBytes}-byte limit.`
      );
    }

    if (seenRealPaths.has(realPath)) {
      continue;
    }
    seenRealPaths.add(realPath);

    totalBytes += stat.size;
    if (totalBytes > policy.maxTotalBytes) {
      throw new AttachmentBoundaryError(
        'ATTACHMENT_TOTAL_SIZE_EXCEEDED',
        `Total attachment size (${totalBytes} bytes) exceeds the ${policy.maxTotalBytes}-byte limit.`
      );
    }

    const sha256 = await hashFileSha256(realPath);
    validated.push({
      name: fileName,
      local_path: realPath,
      size_bytes: stat.size,
      mime_type: getMimeTypeForFilename(fileName),
      sha256,
    });
  }

  return validated;
}

/**
 * Sanitize a path segment (such as a draft_id) for safe local subdirectory naming.
 * @param {string} segment
 */
export function sanitizePathSegment(segment) {
  const cleaned = String(segment || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'task';
}

/**
 * Resolve and validate a target download directory inside allowed workspace roots.
 * Creates the directory only after verifying its nearest existing ancestor is inside allowed roots.
 *
 * @param {string} targetDir
 * @param {{ cwd?: string; fsRoot?: string | null; env?: Record<string, string | undefined> }} [options]
 */
export function ensureSafeDownloadDir(targetDir, options = {}) {
  const cwd = options.cwd || process.cwd();
  const fsRoot = options.fsRoot ?? options.env?.AIONUI_FS_ROOT ?? process.env.AIONUI_FS_ROOT ?? null;
  const allowedRoots = resolveAllowedRoots({ cwd, fsRoot });

  const resolvedTarget = path.isAbsolute(targetDir) ? path.resolve(targetDir) : path.resolve(cwd, targetDir);

  // Walk upward to the nearest existing ancestor so symlinks cannot escape allowed roots.
  let probe = resolvedTarget;
  const missingSegments = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missingSegments.unshift(path.basename(probe));
    probe = parent;
  }

  const realAncestor = safeRealpath(probe);
  const candidateReal = path.join(realAncestor, ...missingSegments);

  if (isBlockedSystemPath(candidateReal)) {
    throw new AttachmentBoundaryError(
      'DOWNLOAD_DIR_FORBIDDEN',
      `Download directory is inside a restricted system directory: ${targetDir}`
    );
  }

  const insideAllowed = allowedRoots.some((root) => isPathInsideRoot(candidateReal, root));
  if (!insideAllowed) {
    throw new AttachmentBoundaryError(
      'DOWNLOAD_DIR_OUTSIDE_WORKSPACE',
      `Download directory escapes the allowed workspace root: ${targetDir}`
    );
  }

  fs.mkdirSync(candidateReal, { recursive: true });
  return fs.realpathSync(candidateReal);
}

/**
 * Sanitize a remote deliverable filename and ensure its destination path stays inside downloadDir.
 *
 * @param {string} downloadDir
 * @param {string} remoteFileName
 * @param {{ env?: Record<string, string | undefined> }} [options]
 */
export function resolveSafeDeliverablePath(downloadDir, remoteFileName, options = {}) {
  const policy = resolveAttachmentPolicy(options.env);
  const rawBase = path.basename(String(remoteFileName || '').replace(/\\/g, '/'));
  const cleaned = rawBase
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new AttachmentBoundaryError(
      'DELIVERABLE_INVALID_NAME',
      `Deliverable has an invalid filename: "${remoteFileName}"`
    );
  }

  const ext = path.extname(cleaned).toLowerCase();
  if (!ext || !policy.allowedDeliverableExtensions.has(ext)) {
    throw new AttachmentBoundaryError(
      'DELIVERABLE_TYPE_NOT_ALLOWED',
      `Deliverable file type "${ext || '(none)'}" is not allowed for "${cleaned}".`
    );
  }

  const realDir = safeRealpath(downloadDir);
  const targetPath = path.resolve(realDir, cleaned);
  if (!isPathInsideRoot(targetPath, realDir) || targetPath === realDir) {
    throw new AttachmentBoundaryError(
      'DELIVERABLE_PATH_TRAVERSAL',
      `Deliverable path escapes target download directory: "${remoteFileName}"`
    );
  }

  return {
    fileName: cleaned,
    localPath: targetPath,
    format: ext.slice(1),
    mimeType: getMimeTypeForFilename(cleaned),
  };
}
