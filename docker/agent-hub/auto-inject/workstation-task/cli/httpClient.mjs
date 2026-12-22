import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_TYPE_HEADER_NAME, CLIENT_TYPE_HEADER_VALUE, CliError, normalizeBaseUrl } from './config.mjs';
import { clearAuthToken, loadAuthToken, saveAuthToken } from './precheckStore.mjs';

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.zip': 'application/zip',
};

/**
 * Parses a Workstation SSE stream (`POST /api/v1/writing/precheck`).
 * @param {string} rawText
 */
export function parsePrecheckSseText(rawText) {
  const lines = rawText.split(/\r?\n/);
  /** @type {string[]} */
  const disText = [];
  /** @type {string[]} */
  const articleText = [];
  /** @type {string[]} */
  const content = [];
  /** @type {Array<Record<string, unknown>>} */
  const events = [];

  let title = '';
  let result = '';
  /** @type {string | null} */
  let level = null;
  /** @type {string | null} */
  let searchFormula = null;
  /** @type {string | null} */
  let researchField = null;
  let done = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;

    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    events.push(event);

    if (typeof event.title === 'string' && event.title) title = event.title;
    if (typeof event.result === 'string' && event.result) result = event.result;
    if (typeof event.level === 'string' && event.level) level = event.level;
    if (typeof event.search_formula === 'string' && event.search_formula) searchFormula = event.search_formula;
    if (typeof event.research_field === 'string' && event.research_field) researchField = event.research_field;
    if (typeof event.dis_text === 'string' && event.dis_text.trim()) disText.push(event.dis_text.trim());
    if (typeof event.article_text === 'string' && event.article_text.trim())
      articleText.push(event.article_text.trim());
    if (typeof event.content === 'string' && event.content.trim()) content.push(event.content.trim());
    if (event.done === true) done = true;
  }

  const normalizedResult = result.toLowerCase();
  const passed =
    done &&
    normalizedResult !== '' &&
    normalizedResult !== 'failed' &&
    normalizedResult !== 'error' &&
    normalizedResult !== 'rejected';

  const summaryParts = [...disText, ...articleText, ...content];
  /** @type {Record<string, unknown>} */
  const extras = {};
  if (searchFormula) extras._search_formula = searchFormula;
  if (researchField) extras._research_field = researchField;

  return {
    passed,
    done,
    title,
    result: result || (passed ? 'success' : 'failed'),
    level,
    summary: summaryParts.join('\n'),
    disText,
    articleText,
    content,
    extras,
    eventCount: events.length,
  };
}

/**
 * Builds common CLI headers attached to every Workstation HTTP request.
 * @param {ReturnType<import('./config.mjs').resolveConfig>} config
 * @param {string} [bearerToken]
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Record<string, string>}
 */
export function buildRequestHeaders(config, bearerToken = '', extraHeaders = {}) {
  /** @type {Record<string, string>} */
  const headers = {
    [CLIENT_TYPE_HEADER_NAME]: CLIENT_TYPE_HEADER_VALUE,
    'User-Agent': config.userAgent,
    ...extraHeaders,
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return headers;
}

/**
 * Detects whether a Workstation API error indicates an unauthorized / expired token.
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnauthorizedError(error) {
  if (!(error instanceof CliError)) return false;
  const httpStatus = Number(error.details?.httpStatus || 0);
  const apiCode = Number(error.details?.apiCode || 0);
  const msg = String(error.message || '').toLowerCase();
  return (
    httpStatus === 401 ||
    apiCode === 4001 ||
    apiCode === 4010 ||
    msg.includes('unauthorized') ||
    msg.includes('token expired') ||
    msg.includes('invalid token')
  );
}

/**
 * Creates a Workstation HTTP client bound to a resolved config.
 * @param {ReturnType<import('./config.mjs').resolveConfig>} config
 */
export function createWorkstationClient(config) {
  let cachedToken = config.token;
  /** @type {{ sn: string, source: 'flag' | 'env' | 'agent_hub_identity' | null, identityUrl: string | null } | null} */
  let resolvedIdentityCache = null;

  function requireBaseUrl() {
    return normalizeBaseUrl(config.baseUrl);
  }

  /**
   * @param {string} url
   * @param {RequestInit} init
   */
  async function rawFetch(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError('NETWORK_ERROR', `Failed to reach Workstation API (${url}): ${message}`, { url });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Resolves the device serial number (SN) from explicit flag, environment variables,
   * or Agent Hub's local `/api/identity` endpoint.
   * @param {string} [snOverride]
   * @returns {Promise<{ sn: string, source: 'flag' | 'env' | 'agent_hub_identity' | null, identityUrl: string | null }>}
   */
  async function resolveSerialNumber(snOverride) {
    const override = (snOverride || '').trim();
    if (override) {
      return { sn: override, source: 'flag', identityUrl: null };
    }
    if (config.serialNumber) {
      return {
        sn: config.serialNumber,
        source: config.serialNumberSource || 'env',
        identityUrl: null,
      };
    }
    if (resolvedIdentityCache) {
      return resolvedIdentityCache;
    }

    for (const hubBase of config.agentHubUrls || []) {
      const identityUrl = `${hubBase}/api/identity`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.identityTimeoutMs || 1500);
      try {
        const response = await fetch(identityUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!response.ok) continue;
        const payload = await response.json();
        const sn = payload && typeof payload === 'object' && typeof payload.sn === 'string' ? payload.sn.trim() : '';
        if (sn) {
          resolvedIdentityCache = {
            sn,
            source: 'agent_hub_identity',
            identityUrl,
          };
          return resolvedIdentityCache;
        }
      } catch {
        // Agent Hub not listening on this candidate port or returned non-JSON; try next candidate.
      } finally {
        clearTimeout(timer);
      }
    }

    resolvedIdentityCache = { sn: '', source: null, identityUrl: null };
    return resolvedIdentityCache;
  }

  /**
   * Logs in via AIO SSO (`POST /api/v1/auth/login/sso?st=base64(sn|ts)`) and caches
   * the resulting Bearer JWT in `stateDir/auth.json`.
   * @param {string} [snOverride]
   */
  async function loginWithSso(snOverride) {
    const resolved = await resolveSerialNumber(snOverride);
    const sn = resolved.sn;
    if (!sn) {
      throw new CliError(
        'AUTH_REQUIRED',
        'Could not obtain device serial number (SN) from Agent Hub (/api/identity) or environment (AIONUI_SERIAL_NUMBER / SERIAL_NUMBER).',
        {
          probed_agent_hub_urls: (config.agentHubUrls || []).map((u) => `${u}/api/identity`),
        }
      );
    }
    const baseUrl = requireBaseUrl();
    const st = Buffer.from(`${sn}|${Date.now()}`, 'utf8').toString('base64');
    const url = `${baseUrl}/api/v1/auth/login/sso?st=${encodeURIComponent(st)}`;
    const response = await rawFetch(url, {
      method: 'POST',
      headers: buildRequestHeaders(config, '', { Accept: 'application/json' }),
    });
    const body = await parseJsonResponse(response, url);
    const token =
      body && typeof body === 'object' && body.data && typeof body.data.access_token === 'string'
        ? body.data.access_token.trim()
        : '';
    if (!token) {
      throw new CliError('WORKSTATION_API_ERROR', 'SSO login response did not include access_token.', {
        httpStatus: response.status,
      });
    }
    cachedToken = token;
    saveAuthToken(config.stateDir, baseUrl, token);
    return {
      token,
      snSource: resolved.source,
      identityUrl: resolved.identityUrl,
    };
  }

  /**
   * Resolves a Bearer token from explicit config, persisted auth cache, or AIO SSO login.
   * @param {boolean} required
   * @returns {Promise<string>}
   */
  async function ensureToken(required = true) {
    if (cachedToken) return cachedToken;
    const baseUrl = requireBaseUrl();
    const stored = loadAuthToken(config.stateDir, baseUrl);
    if (stored) {
      cachedToken = stored;
      return cachedToken;
    }
    const resolved = await resolveSerialNumber();
    if (resolved.sn) {
      const result = await loginWithSso(resolved.sn);
      return result.token;
    }
    if (required) {
      throw new CliError(
        'AUTH_REQUIRED',
        'Authentication required. Device SN was not available from Agent Hub (/api/identity) or AIONUI_SERIAL_NUMBER / SERIAL_NUMBER.',
        {
          probed_agent_hub_urls: (config.agentHubUrls || []).map((u) => `${u}/api/identity`),
        }
      );
    }
    return '';
  }

  /**
   * Executes an authenticated operation and retries once after refreshing the SSO token
   * when an expired/invalid cached token is rejected and SN is available.
   * @template T
   * @param {(token: string) => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async function withAuthRetry(operation) {
    const token = await ensureToken(true);
    try {
      return await operation(token);
    } catch (error) {
      if (!isUnauthorizedError(error) || config.token) {
        throw error;
      }
      const resolved = await resolveSerialNumber();
      if (!resolved.sn) {
        throw error;
      }
      const baseUrl = requireBaseUrl();
      cachedToken = '';
      clearAuthToken(config.stateDir, baseUrl);
      const refreshed = await loginWithSso(resolved.sn);
      return await operation(refreshed.token);
    }
  }

  /**
   * Parses JSON and checks Workstation's HTTP 200 `{ status: 'error', code, msg }` convention.
   * @param {Response} response
   * @param {string} url
   */
  async function parseJsonResponse(response, url) {
    const logId = response.headers.get('x-logid') || null;
    const text = await response.text();
    let parsed = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new CliError('WORKSTATION_API_ERROR', `Workstation API returned HTTP ${response.status}: ${text}`, {
            url,
            httpStatus: response.status,
            logId,
          });
        }
        throw new CliError('WORKSTATION_API_ERROR', `Workstation API returned non-JSON body on ${url}.`, {
          url,
          httpStatus: response.status,
          logId,
        });
      }
    }

    if (!response.ok) {
      const msg =
        (parsed && typeof parsed === 'object' && (parsed.msg || parsed.message || parsed.detail)) ||
        `HTTP ${response.status}`;
      throw new CliError('WORKSTATION_API_ERROR', String(msg), {
        url,
        httpStatus: response.status,
        apiCode: parsed && typeof parsed === 'object' ? (parsed.code ?? null) : null,
        logId,
        body: parsed,
      });
    }

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.status === 'error') {
      throw new CliError(
        'WORKSTATION_API_ERROR',
        String(parsed.msg || parsed.message || 'Workstation business error'),
        {
          url,
          httpStatus: response.status,
          apiCode: parsed.code ?? null,
          logId,
          body: parsed,
        }
      );
    }

    return parsed;
  }

  /**
   * Fetches all task form definitions from `GET /api/v1/writing-public/task-types`.
   * Note: Workstation returns a raw array directly (not wrapped in SuccessResponse).
   */
  async function listTaskTypes() {
    const baseUrl = requireBaseUrl();
    const token = await ensureToken(false);
    const url = `${baseUrl}/api/v1/writing-public/task-types`;
    const response = await rawFetch(url, {
      method: 'GET',
      headers: buildRequestHeaders(config, token, { Accept: 'application/json' }),
    });
    const body = await parseJsonResponse(response, url);
    if (Array.isArray(body)) {
      return body;
    }
    if (body && typeof body === 'object' && Array.isArray(body.data)) {
      return body.data;
    }
    throw new CliError('WORKSTATION_API_ERROR', 'Unexpected task-types response format (expected array).', { url });
  }

  /**
   * Queries cascading select options from `GET /api/v1/form/cascading-option`.
   * @param {{ taskKind: string, query?: string, group?: string, path?: string, lang?: string, page?: number, limit?: number }} params
   */
  async function queryCascadingOptions(params) {
    const baseUrl = requireBaseUrl();
    const qs = new URLSearchParams({
      task_kind: params.taskKind,
      query: params.query ?? '',
      group: params.group ?? 'default',
      path: params.path ?? '',
      lang: params.lang ?? 'zh_Hans',
      page: String(params.page ?? 1),
      limit: String(params.limit ?? 20),
    });
    const url = `${baseUrl}/api/v1/form/cascading-option?${qs.toString()}`;
    return await withAuthRetry(async (token) => {
      const response = await rawFetch(url, {
        method: 'GET',
        headers: buildRequestHeaders(config, token, { Accept: 'application/json' }),
      });
      const body = await parseJsonResponse(response, url);
      return body && typeof body === 'object' && 'data' in body ? body.data : body;
    });
  }

  /**
   * Uploads a local file via `POST /api/v1/file`.
   * @param {string} filePath
   */
  async function uploadFile(filePath) {
    const resolvedPath = path.resolve(filePath);
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
      throw new CliError('INVALID_ARGS', `File does not exist: ${resolvedPath}`);
    }
    const stat = fs.statSync(resolvedPath);
    const maxUploadBytes = 15 * 1024 * 1024;
    if (stat.size > maxUploadBytes) {
      throw new CliError(
        'FILE_TOO_LARGE',
        `File exceeds the 15 MB upload limit (${stat.size} bytes): ${resolvedPath}`,
        {
          file_path: resolvedPath,
          size_bytes: stat.size,
          max_bytes: maxUploadBytes,
        }
      );
    }
    const baseUrl = requireBaseUrl();
    const filename = path.basename(resolvedPath);
    const ext = path.extname(filename).toLowerCase();
    const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';
    const bytes = fs.readFileSync(resolvedPath);
    const url = `${baseUrl}/api/v1/file`;

    return await withAuthRetry(async (token) => {
      const formData = new FormData();
      formData.append('file', new Blob([bytes], { type: mimeType }), filename);
      const response = await rawFetch(url, {
        method: 'POST',
        headers: buildRequestHeaders(config, token, { Accept: 'application/json' }),
        body: formData,
      });
      const body = await parseJsonResponse(response, url);
      return body && typeof body === 'object' && 'data' in body ? body.data : body;
    });
  }

  /**
   * Calls `POST /api/v1/writing/precheck` and consumes the SSE response.
   * @param {string} taskKind
   * @param {Record<string, unknown>} taskInput
   */
  async function runRemotePrecheck(taskKind, taskInput) {
    const baseUrl = requireBaseUrl();
    const url = `${baseUrl}/api/v1/writing/precheck`;

    return await withAuthRetry(async (token) => {
      const response = await rawFetch(url, {
        method: 'POST',
        headers: buildRequestHeaders(config, token, {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
        }),
        body: JSON.stringify({
          task_type: taskKind,
          task_input: taskInput,
        }),
      });

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok || contentType.includes('application/json')) {
        const parsed = await parseJsonResponse(response, url);
        if (parsed && typeof parsed === 'object' && typeof parsed.result === 'string') {
          const resultLower = parsed.result.toLowerCase();
          const passed = resultLower !== 'failed' && resultLower !== 'error' && resultLower !== 'rejected';
          return {
            passed,
            done: true,
            title: String(parsed.title || ''),
            result: parsed.result,
            level: typeof parsed.level === 'string' ? parsed.level : null,
            summary: String(parsed.dis_text || parsed.content || ''),
            disText: parsed.dis_text ? [String(parsed.dis_text)] : [],
            articleText: parsed.article_text ? [String(parsed.article_text)] : [],
            content: parsed.content ? [String(parsed.content)] : [],
            extras: {},
            eventCount: 1,
          };
        }
        throw new CliError('PRECHECK_FAILED', 'Unexpected JSON response from precheck endpoint.', {
          url,
          body: parsed,
        });
      }

      const rawText = await response.text();
      const parsed = parsePrecheckSseText(rawText);
      if (parsed.eventCount === 0) {
        throw new CliError('PRECHECK_FAILED', 'Precheck endpoint returned an empty event stream.', { url });
      }
      return parsed;
    });
  }

  /**
   * Creates a Workstation task via `POST /api/v1/writing` using `{ task_kind, form }`.
   * @param {{ task_kind: string, form: Record<string, unknown> }} payload
   */
  async function createTask(payload) {
    const baseUrl = requireBaseUrl();
    const endpoint = config.taskCreateEndpoint;
    const url = `${baseUrl}${endpoint}`;

    return await withAuthRetry(async (token) => {
      const response = await rawFetch(url, {
        method: 'POST',
        headers: buildRequestHeaders(config, token, {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }),
        body: JSON.stringify(payload),
      });
      const body = await parseJsonResponse(response, url);
      const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
      const taskId = data && typeof data === 'object' && 'task_id' in data ? String(data.task_id || '') : '';
      if (!taskId) {
        throw new CliError('WORKSTATION_API_ERROR', 'Task creation response did not include task_id.', {
          url,
          body,
          logId: response.headers.get('x-logid') || null,
        });
      }
      return {
        endpoint,
        url,
        taskId,
        data,
        logId: response.headers.get('x-logid') || null,
      };
    });
  }

  /**
   * Lists Workstation tasks via `GET /api/v1/writing`.
   * @param {{ page?: number, limit?: number, kind?: string, startDate?: string, endDate?: string }} [params]
   */
  async function listTasks(params = {}) {
    const baseUrl = requireBaseUrl();
    const endpoint = config.taskCreateEndpoint;
    const qs = new URLSearchParams({
      page: String(params.page ?? 1),
      limit: String(params.limit ?? 10),
    });
    if (params.kind && params.kind.trim()) {
      qs.set('kind', params.kind.trim());
    }
    if (params.startDate && params.startDate.trim()) {
      qs.set('start_date', params.startDate.trim());
    }
    if (params.endDate && params.endDate.trim()) {
      qs.set('end_date', params.endDate.trim());
    }
    const url = `${baseUrl}${endpoint}?${qs.toString()}`;

    return await withAuthRetry(async (token) => {
      const response = await rawFetch(url, {
        method: 'GET',
        headers: buildRequestHeaders(config, token, { Accept: 'application/json' }),
      });
      const body = await parseJsonResponse(response, url);
      const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
      return {
        endpoint,
        url,
        data,
        logId: response.headers.get('x-logid') || null,
      };
    });
  }

  /**
   * Maps Workstation task-specific error codes (501001 / 501002) to dedicated CliError codes.
   * @param {unknown} error
   * @param {string} taskId
   */
  function mapTaskLookupError(error, taskId) {
    if (!(error instanceof CliError) || error.code !== 'WORKSTATION_API_ERROR') {
      throw error;
    }
    const apiCode = error.details && typeof error.details === 'object' ? Number(error.details.apiCode) : NaN;
    const httpStatus = error.details && typeof error.details === 'object' ? Number(error.details.httpStatus) : NaN;
    const msgLower = error.message.toLowerCase();

    if (apiCode === 501002 || msgLower.includes('task not finished')) {
      throw new CliError('TASK_NOT_FINISHED', `Task '${taskId}' is not finished yet.`, {
        task_id: taskId,
        ...error.details,
      });
    }
    if (apiCode === 501001 || httpStatus === 404 || msgLower.includes('task not found')) {
      throw new CliError('TASK_NOT_FOUND', `Task '${taskId}' was not found.`, {
        task_id: taskId,
        ...error.details,
      });
    }
    throw error;
  }

  /**
   * Fetches a completed Workstation task result via `GET /api/v1/writing/{task_id}`.
   * @param {string} taskId
   */
  async function getTaskResult(taskId) {
    const cleanId = String(taskId || '').trim();
    if (!cleanId) {
      throw new CliError('INVALID_ARGS', 'Missing required --task-id option.');
    }
    const baseUrl = requireBaseUrl();
    const endpoint = `${config.taskCreateEndpoint}/${encodeURIComponent(cleanId)}`;
    const url = `${baseUrl}${endpoint}`;

    try {
      return await withAuthRetry(async (token) => {
        const response = await rawFetch(url, {
          method: 'GET',
          headers: buildRequestHeaders(config, token, { Accept: 'application/json' }),
        });
        const body = await parseJsonResponse(response, url);
        const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
        return {
          endpoint,
          url,
          data,
          logId: response.headers.get('x-logid') || null,
        };
      });
    } catch (error) {
      mapTaskLookupError(error, cleanId);
    }
  }

  /**
   * Downloads a task's exported Word document via `GET /api/v1/writing/{task_id}/text/export`.
   * @param {string} taskId
   * @param {string} outputPath
   * @param {string} [filename]
   */
  async function exportTaskDocx(taskId, outputPath, filename = '') {
    const cleanId = String(taskId || '').trim();
    if (!cleanId) {
      throw new CliError('INVALID_ARGS', 'Missing required --task-id option.');
    }
    const resolvedOutput = path.resolve(outputPath);
    const baseUrl = requireBaseUrl();
    const qs = new URLSearchParams();
    const effectiveFilename = (filename || path.basename(resolvedOutput) || 'output.docx').trim();
    if (effectiveFilename) {
      qs.set('filename', effectiveFilename);
    }
    const endpoint = `${config.taskCreateEndpoint}/${encodeURIComponent(cleanId)}/text/export`;
    const url = `${baseUrl}${endpoint}${qs.toString() ? `?${qs.toString()}` : ''}`;

    try {
      return await withAuthRetry(async (token) => {
        const response = await rawFetch(url, {
          method: 'GET',
          headers: buildRequestHeaders(config, token, {
            Accept:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document, application/octet-stream, application/json',
          }),
        });
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (!response.ok || contentType.includes('application/json')) {
          await parseJsonResponse(response, url);
          throw new CliError('WORKSTATION_API_ERROR', `Unexpected JSON response from DOCX export endpoint ${url}.`, {
            url,
            httpStatus: response.status,
            logId: response.headers.get('x-logid') || null,
          });
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
        fs.writeFileSync(resolvedOutput, bytes);
        return {
          outputPath: resolvedOutput,
          bytes: bytes.length,
          contentType: response.headers.get('content-type') || 'application/octet-stream',
          logId: response.headers.get('x-logid') || null,
        };
      });
    } catch (error) {
      mapTaskLookupError(error, cleanId);
    }
  }

  async function checkHealth() {
    const baseUrl = requireBaseUrl();
    const url = `${baseUrl}/health`;
    const response = await rawFetch(url, {
      method: 'GET',
      headers: buildRequestHeaders(config, ''),
    });
    const text = await response.text();
    return {
      reachable: response.ok,
      httpStatus: response.status,
      body: text.trim(),
    };
  }

  return {
    resolveSerialNumber,
    loginWithSso,
    listTaskTypes,
    queryCascadingOptions,
    uploadFile,
    runRemotePrecheck,
    createTask,
    listTasks,
    getTaskResult,
    exportTaskDocx,
    checkHealth,
  };
}
