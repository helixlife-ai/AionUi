import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AttachmentBoundaryError,
  ensureSafeDownloadDir,
  getMimeTypeForFilename,
  resolveAttachmentPolicy,
  resolveSafeDeliverablePath,
  sanitizePathSegment,
  validateUploadFiles,
} from './attachments.mjs';

export const ENVELOPE_VERSION = 1;
export const DEFAULT_WORKSTATION_BASE_URL = 'https://workstation.newidea.pro';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_SUMMARY_CHARS = 800;
const MAX_EXCERPT_CHARS = 600;
const MAX_PREVIEW_MARKDOWN_CHARS = 1800;

export class WorkstationApiError extends Error {
  /**
   * @param {{ code: string; message: string; httpStatus?: number; logId?: string | null }} details
   */
  constructor({ code, message, httpStatus, logId = null }) {
    super(message);
    this.name = 'WorkstationApiError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.logId = logId;
  }
}

/**
 * Truncate text safely to keep the stdout JSON envelope compact for session history.
 * @param {unknown} value
 * @param {number} limit
 */
function clampText(value, limit) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * Remove trailing slash from base URL and verify http(s) scheme.
 * @param {string} rawUrl
 */
export function normalizeBaseUrl(rawUrl) {
  const candidate = (rawUrl || DEFAULT_WORKSTATION_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new WorkstationApiError({
      code: 'INVALID_BASE_URL',
      message: `Invalid Workstation base URL: ${candidate}`,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WorkstationApiError({
      code: 'INVALID_BASE_URL',
      message: `Workstation base URL must use http or https: ${candidate}`,
    });
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Parse a Workstation JSON response with dual HTTP-status and business-body error checks.
 * Workstation `BaseApiException` handlers return HTTP 200 with `{ status: "error", code, msg }`.
 *
 * @param {Response} response
 * @param {string} contextLabel
 */
export async function parseWorkstationResponse(response, contextLabel) {
  const logId = response.headers?.get('x-logid') || response.headers?.get('X-Logid') || null;
  const rawText = await response.text();
  let body = null;
  if (rawText) {
    try {
      body = JSON.parse(rawText);
    } catch {
      if (!response.ok) {
        throw new WorkstationApiError({
          code: `HTTP_${response.status}`,
          message: `${contextLabel} failed with HTTP ${response.status}`,
          httpStatus: response.status,
          logId,
        });
      }
      throw new WorkstationApiError({
        code: 'INVALID_JSON_RESPONSE',
        message: `${contextLabel} returned a non-JSON response.`,
        httpStatus: response.status,
        logId,
      });
    }
  }

  const isBusinessError =
    body &&
    typeof body === 'object' &&
    (body.status === 'error' ||
      body.status === 'fail' ||
      (typeof body.code === 'number' &&
        body.code !== 0 &&
        body.code !== 200 &&
        body.status !== 'ok' &&
        body.status !== 'success'));

  if (!response.ok || isBusinessError) {
    const code = body && typeof body === 'object' && body.code != null ? String(body.code) : `HTTP_${response.status}`;
    const message =
      (body && typeof body === 'object' && (body.msg || body.message || body.detail)) ||
      `${contextLabel} failed (HTTP ${response.status})`;
    throw new WorkstationApiError({
      code,
      message: typeof message === 'string' ? message : JSON.stringify(message),
      httpStatus: response.status,
      logId,
    });
  }

  const data =
    body && typeof body === 'object' && 'data' in body && body.data !== undefined && body.data !== ''
      ? body.data
      : body;

  return { data, raw: body, logId };
}

/**
 * Exchange device serial number for a restricted `draft`-scoped JWT via `/api/v1/auth/login/sso`.
 *
 * @param {{
 *   baseUrl: string;
 *   serialNumber: string;
 *   fetchImpl?: typeof fetch;
 *   nowMs?: () => number;
 *   timeoutMs?: number;
 * }} options
 */
export async function loginDraftScope({
  baseUrl,
  serialNumber,
  fetchImpl = globalThis.fetch,
  nowMs = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const sn = typeof serialNumber === 'string' ? serialNumber.trim() : '';
  if (!sn) {
    throw new WorkstationApiError({
      code: 'MISSING_SERIAL_NUMBER',
      message: 'AIONUI_SERIAL_NUMBER is required to authenticate with Workstation.',
    });
  }

  const normalizedBase = normalizeBaseUrl(baseUrl);
  const st = Buffer.from(`${sn}|${nowMs()}`, 'utf8').toString('base64');
  const url = `${normalizedBase}/api/v1/auth/login/sso?st=${encodeURIComponent(st)}&scope=draft`;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const { data, raw, logId } = await parseWorkstationResponse(response, 'SSO login');
  const token =
    (data && typeof data === 'object' && (data.access_token || data.token)) ||
    (raw && typeof raw === 'object' && (raw.access_token || raw.token)) ||
    null;

  if (typeof token !== 'string' || !token.trim()) {
    throw new WorkstationApiError({
      code: 'MISSING_ACCESS_TOKEN',
      message: 'SSO login succeeded but did not return an access token.',
      logId,
    });
  }

  return { token: token.trim(), logId };
}

/**
 * Normalize backend task status into card status + canonical task_status.
 * @param {unknown} rawStatus
 */
export function normalizeTaskStatus(rawStatus) {
  const upper = String(rawStatus || 'DRAFT')
    .trim()
    .toUpperCase();
  if (upper === 'DRAFT' || upper === 'CREATED') {
    return { status: 'created', taskStatus: upper };
  }
  if (['COMPLETED', 'DONE', 'SUCCESS', 'FINISHED'].includes(upper)) {
    return { status: 'completed', taskStatus: 'COMPLETED' };
  }
  if (['FAILED', 'ERROR', 'CANCELED', 'CANCELLED', 'REJECTED'].includes(upper)) {
    return { status: 'failed', taskStatus: upper };
  }
  if (['STAGING', 'QUEUED', 'PENDING', 'RUNNING', 'PROCESSING', 'IN_PROGRESS'].includes(upper)) {
    return { status: 'running', taskStatus: upper };
  }
  return { status: 'running', taskStatus: upper };
}

/**
 * Normalize raw deliverable items returned by Workstation status endpoint.
 * @param {unknown} rawData
 */
function extractDeliverables(rawData) {
  if (!rawData || typeof rawData !== 'object') return [];
  const list =
    (Array.isArray(rawData.deliverables) && rawData.deliverables) ||
    (Array.isArray(rawData.files) && rawData.files) ||
    (Array.isArray(rawData.outputs) && rawData.outputs) ||
    [];

  return list
    .filter((item) => item && typeof item === 'object')
    .map((item, index) => {
      const name = String(item.name || item.file_name || item.filename || `deliverable-${index + 1}`);
      const ext = path.extname(name).toLowerCase();
      const format = String(item.format || (ext ? ext.slice(1) : 'file')).toLowerCase();
      const downloadUrl = item.download_url || item.url || null;
      const sizeBytes =
        typeof item.size_bytes === 'number' ? item.size_bytes : typeof item.size === 'number' ? item.size : undefined;
      return {
        id: String(item.id || item.file_id || `deliverable-${index + 1}`),
        name,
        format,
        mime_type: String(item.mime_type || item.content_type || getMimeTypeForFilename(name)),
        ...(sizeBytes != null ? { size_bytes: sizeBytes } : {}),
        ...(typeof item.local_path === 'string' && item.local_path ? { local_path: item.local_path } : {}),
        ...(typeof item.preview_excerpt === 'string' && item.preview_excerpt
          ? { preview_excerpt: clampText(item.preview_excerpt, MAX_EXCERPT_CHARS) }
          : typeof item.excerpt === 'string' && item.excerpt
            ? { preview_excerpt: clampText(item.excerpt, MAX_EXCERPT_CHARS) }
            : {}),
        _downloadUrl: typeof downloadUrl === 'string' && downloadUrl.trim() ? downloadUrl.trim() : null,
      };
    });
}

/**
 * Stream a remote deliverable file to disk with size ceiling and safe origin-scoped auth.
 *
 * @param {{
 *   downloadUrl: string;
 *   baseUrl: string;
 *   token: string;
 *   targetPath: string;
 *   maxBytes: number;
 *   fetchImpl?: typeof fetch;
 *   timeoutMs?: number;
 * }} options
 */
async function downloadFileSafely({
  downloadUrl,
  baseUrl,
  token,
  targetPath,
  maxBytes,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const resolvedUrl = new URL(downloadUrl, baseUrl);
  if (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') {
    throw new AttachmentBoundaryError('DELIVERABLE_INVALID_URL', 'Deliverable URL must use http or https.');
  }

  const baseOrigin = new URL(baseUrl).origin;
  const headers = {};
  // Never leak Bearer token to third-party presigned storage origins.
  if (resolvedUrl.origin === baseOrigin && token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetchImpl(resolvedUrl.toString(), {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new WorkstationApiError({
      code: `HTTP_${response.status}`,
      message: `Failed to download deliverable (HTTP ${response.status}).`,
      httpStatus: response.status,
      logId: response.headers?.get('x-logid') || null,
    });
  }

  const contentLength = Number.parseInt(response.headers?.get('content-length') || '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AttachmentBoundaryError(
      'DELIVERABLE_TOO_LARGE',
      `Deliverable size (${contentLength} bytes) exceeds the ${maxBytes}-byte download limit.`
    );
  }

  const tempPath = `${targetPath}.part-${crypto.randomUUID()}`;
  const writer = fs.createWriteStream(tempPath);
  let totalBytes = 0;

  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new AttachmentBoundaryError(
            'DELIVERABLE_TOO_LARGE',
            `Deliverable exceeded the ${maxBytes}-byte download limit while streaming.`
          );
        }
        if (!writer.write(Buffer.from(value))) {
          await new Promise((resolve) => writer.once('drain', resolve));
        }
      }
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      totalBytes = buffer.byteLength;
      if (totalBytes > maxBytes) {
        throw new AttachmentBoundaryError(
          'DELIVERABLE_TOO_LARGE',
          `Deliverable size (${totalBytes} bytes) exceeds the ${maxBytes}-byte download limit.`
        );
      }
      writer.write(buffer);
    }

    await new Promise((resolve, reject) => {
      writer.on('error', reject);
      writer.end(resolve);
    });
    fs.renameSync(tempPath, targetPath);
    return totalBytes;
  } catch (error) {
    writer.destroy();
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Create a non-executable Workstation task draft and upload validated attachments.
 *
 * @param {{
 *   baseUrl?: string;
 *   serialNumber?: string;
 *   title: string;
 *   summary?: string;
 *   description?: string;
 *   metadata?: Record<string, unknown>;
 *   files?: string[];
 *   idempotencyKey?: string;
 *   cwd?: string;
 *   fsRoot?: string | null;
 *   env?: Record<string, string | undefined>;
 *   fetchImpl?: typeof fetch;
 *   nowMs?: () => number;
 *   timeoutMs?: number;
 * }} options
 */
export async function createDraft(options) {
  const env = options.env || process.env;
  const title = typeof options.title === 'string' ? options.title.trim() : '';
  if (!title) {
    throw new WorkstationApiError({
      code: 'INVALID_ARGUMENT',
      message: 'A non-empty --title is required to create a draft.',
    });
  }
  if (title.length > 200) {
    throw new WorkstationApiError({
      code: 'INVALID_ARGUMENT',
      message: 'Draft title must be 200 characters or fewer.',
    });
  }

  // Validate attachment boundaries locally before touching the network.
  const validatedFiles = await validateUploadFiles(options.files || [], {
    cwd: options.cwd,
    fsRoot: options.fsRoot,
    env,
  });

  const baseUrl = normalizeBaseUrl(options.baseUrl || env.WORKSTATION_API_BASE_URL || DEFAULT_WORKSTATION_BASE_URL);
  const serialNumber = options.serialNumber ?? env.AIONUI_SERIAL_NUMBER ?? '';
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const { token } = await loginDraftScope({
    baseUrl,
    serialNumber,
    fetchImpl,
    nowMs: options.nowMs,
    timeoutMs,
  });

  const idempotencyKey = (options.idempotencyKey || crypto.randomUUID()).trim();
  const payload = {
    title,
    ...(options.summary ? { summary: options.summary.trim() } : {}),
    ...(options.description ? { description: options.description.trim() } : {}),
    ...(options.metadata && typeof options.metadata === 'object' ? { metadata: options.metadata } : {}),
  };

  const createResponse = await fetchImpl(`${baseUrl}/api/v1/writing/drafts`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const { data: created, logId } = await parseWorkstationResponse(createResponse, 'Create draft');
  const draftId = String(created?.draft_id || created?.id || created?.task_id || '').trim();
  if (!draftId) {
    throw new WorkstationApiError({
      code: 'MISSING_DRAFT_ID',
      message: 'Workstation created the draft but did not return a draft_id.',
      logId,
    });
  }

  const uploadedAttachments = [];
  for (const file of validatedFiles) {
    const form = new FormData();
    const bytes = fs.readFileSync(file.local_path);
    form.append('file', new Blob([bytes], { type: file.mime_type }), file.name);
    form.append('sha256', file.sha256);
    form.append('size_bytes', String(file.size_bytes));
    form.append('mime_type', file.mime_type);

    const uploadResponse = await fetchImpl(
      `${baseUrl}/api/v1/writing/drafts/${encodeURIComponent(draftId)}/attachments`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    await parseWorkstationResponse(uploadResponse, `Upload attachment "${file.name}"`);
    uploadedAttachments.push({
      name: file.name,
      size_bytes: file.size_bytes,
      mime_type: file.mime_type,
      local_path: file.local_path,
    });
  }

  const summaryText = clampText(created?.summary || options.summary || options.description || '', MAX_SUMMARY_CHARS);
  const previewMarkdown = clampText(
    created?.preview?.markdown || created?.preview_markdown || summaryText,
    MAX_PREVIEW_MARKDOWN_CHARS
  );

  return {
    __aion_workstation_task__: ENVELOPE_VERSION,
    action: 'create_draft',
    status: 'created',
    task_status: String(created?.status || 'DRAFT').toUpperCase(),
    draft_id: draftId,
    title: String(created?.title || title),
    ...(summaryText ? { summary: summaryText } : {}),
    created_at: String(created?.created_at || new Date().toISOString()),
    attachments: uploadedAttachments,
    deliverables: [],
    ...(previewMarkdown
      ? {
          preview: {
            markdown: previewMarkdown,
            excerpt: clampText(created?.preview?.excerpt || summaryText, MAX_EXCERPT_CHARS),
          },
        }
      : {}),
    ...(logId ? { log_id: logId } : {}),
  };
}

/**
 * Query a Workstation draft/task status and optionally download completed deliverable files
 * (such as PDF or Word .docx) into a workspace-bounded directory for in-session preview.
 *
 * @param {{
 *   baseUrl?: string;
 *   serialNumber?: string;
 *   draftId: string;
 *   downloadDir?: string;
 *   downloadDeliverables?: boolean;
 *   cwd?: string;
 *   fsRoot?: string | null;
 *   env?: Record<string, string | undefined>;
 *   fetchImpl?: typeof fetch;
 *   nowMs?: () => number;
 *   timeoutMs?: number;
 * }} options
 */
export async function getTaskStatus(options) {
  const env = options.env || process.env;
  const draftId = typeof options.draftId === 'string' ? options.draftId.trim() : '';
  if (!draftId || draftId.includes('/') || draftId.includes('\\') || draftId.includes('..')) {
    throw new WorkstationApiError({
      code: 'INVALID_ARGUMENT',
      message: 'A valid draft_id is required.',
    });
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl || env.WORKSTATION_API_BASE_URL || DEFAULT_WORKSTATION_BASE_URL);
  const serialNumber = options.serialNumber ?? env.AIONUI_SERIAL_NUMBER ?? '';
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cwd = options.cwd || process.cwd();
  const policy = resolveAttachmentPolicy(env);

  const { token } = await loginDraftScope({
    baseUrl,
    serialNumber,
    fetchImpl,
    nowMs: options.nowMs,
    timeoutMs,
  });

  const response = await fetchImpl(`${baseUrl}/api/v1/writing/drafts/${encodeURIComponent(draftId)}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const { data, logId } = await parseWorkstationResponse(response, 'Query task status');
  const { status, taskStatus } = normalizeTaskStatus(data?.status);
  const rawDeliverables = extractDeliverables(data);
  const shouldDownload = options.downloadDeliverables !== false && status === 'completed';

  let safeDir = null;
  if (shouldDownload && rawDeliverables.some((item) => item._downloadUrl)) {
    const requestedDir = options.downloadDir || path.join(cwd, 'workstation-outputs', sanitizePathSegment(draftId));
    safeDir = ensureSafeDownloadDir(requestedDir, {
      cwd,
      fsRoot: options.fsRoot,
      env,
    });
  }

  const deliverables = [];
  for (const item of rawDeliverables) {
    const { _downloadUrl, ...publicItem } = item;
    if (shouldDownload && _downloadUrl && safeDir) {
      try {
        const safeTarget = resolveSafeDeliverablePath(safeDir, publicItem.name, { env });
        const downloadedBytes = await downloadFileSafely({
          downloadUrl: _downloadUrl,
          baseUrl,
          token,
          targetPath: safeTarget.localPath,
          maxBytes: policy.maxDeliverableBytes,
          fetchImpl,
          timeoutMs,
        });
        deliverables.push({
          ...publicItem,
          name: safeTarget.fileName,
          format: safeTarget.format,
          mime_type: safeTarget.mimeType,
          size_bytes: downloadedBytes,
          local_path: safeTarget.localPath,
        });
      } catch (error) {
        deliverables.push({
          ...publicItem,
          download_error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      deliverables.push(publicItem);
    }
  }

  const attachments = Array.isArray(data?.attachments)
    ? data.attachments
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          name: String(item.name || item.file_name || 'attachment'),
          ...(typeof item.size_bytes === 'number'
            ? { size_bytes: item.size_bytes }
            : typeof item.size === 'number'
              ? { size_bytes: item.size }
              : {}),
          ...(typeof item.mime_type === 'string' ? { mime_type: item.mime_type } : {}),
        }))
    : [];

  const summaryText = clampText(data?.summary || data?.description || '', MAX_SUMMARY_CHARS);
  const previewMarkdown = clampText(
    data?.preview?.markdown || data?.preview_markdown || summaryText,
    MAX_PREVIEW_MARKDOWN_CHARS
  );
  const previewExcerpt = clampText(data?.preview?.excerpt || data?.preview_excerpt || summaryText, MAX_EXCERPT_CHARS);

  return {
    __aion_workstation_task__: ENVELOPE_VERSION,
    action: 'status',
    status,
    task_status: taskStatus,
    draft_id: String(data?.draft_id || data?.id || draftId),
    title: String(data?.title || draftId),
    ...(summaryText ? { summary: summaryText } : {}),
    ...(data?.created_at ? { created_at: String(data.created_at) } : {}),
    ...(data?.updated_at ? { updated_at: String(data.updated_at) } : {}),
    attachments,
    deliverables,
    ...(previewMarkdown || previewExcerpt
      ? {
          preview: {
            ...(previewMarkdown ? { markdown: previewMarkdown } : {}),
            ...(previewExcerpt ? { excerpt: previewExcerpt } : {}),
          },
        }
      : {}),
    ...(status === 'failed' && (data?.error_message || data?.error)
      ? {
          error: {
            code: String(data?.error_code || 'TASK_FAILED'),
            message: clampText(
              typeof data?.error_message === 'string'
                ? data.error_message
                : typeof data?.error === 'string'
                  ? data.error
                  : 'Task failed in Workstation.',
              MAX_EXCERPT_CHARS
            ),
            ...(logId ? { log_id: logId } : {}),
          },
        }
      : {}),
    ...(logId ? { log_id: logId } : {}),
  };
}

/**
 * Format any thrown CLI error into the same versioned envelope so the Studio UI card
 * always renders structured failure state instead of falling back to raw terminal text.
 *
 * @param {unknown} error
 * @param {{ action: 'create_draft' | 'status'; draftId?: string; title?: string }} context
 */
export function formatErrorEnvelope(error, context) {
  const code =
    error instanceof WorkstationApiError || error instanceof AttachmentBoundaryError ? error.code : 'CLI_ERROR';
  const logId = error instanceof WorkstationApiError ? error.logId : null;
  const message = error instanceof Error ? error.message : String(error);

  return {
    __aion_workstation_task__: ENVELOPE_VERSION,
    action: context.action,
    status: 'failed',
    task_status: 'FAILED',
    ...(context.draftId ? { draft_id: context.draftId } : {}),
    ...(context.title ? { title: context.title } : {}),
    attachments: [],
    deliverables: [],
    error: {
      code,
      message: clampText(message, MAX_EXCERPT_CHARS),
      ...(logId ? { log_id: logId } : {}),
    },
  };
}
