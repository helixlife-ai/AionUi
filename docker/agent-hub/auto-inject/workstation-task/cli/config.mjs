import os from 'node:os';
import path from 'node:path';

export const CLI_VERSION = '0.1.0';
export const DEFAULT_SOURCE_HEADER_NAME = 'X-Client-Source';
export const DEFAULT_SOURCE_HEADER_VALUE = 'aionui-workstation-cli';
export const DEFAULT_USER_AGENT = `aionui-workstation-cli/${CLI_VERSION}`;
export const DEFAULT_TASK_CREATE_ENDPOINT = '/api/v1/writing';
export const DEFAULT_PRECHECK_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 30_000;

export class CliError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Normalizes a Workstation base URL and strips trailing slashes.
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
  const value = (rawUrl || '').trim();
  if (!value) {
    throw new CliError('CONFIG_ERROR', 'Missing Workstation base URL. Pass --base-url or set WORKSTATION_BASE_URL.', {
      env: ['WORKSTATION_BASE_URL', 'NEXT_PUBLIC_API_PREFIX'],
    });
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliError('CONFIG_ERROR', `Invalid Workstation base URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError('CONFIG_ERROR', `Unsupported Workstation URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Validates HTTP header name characters to avoid malformed request headers.
 * @param {string} rawName
 * @returns {string}
 */
export function normalizeHeaderName(rawName) {
  const name = (rawName || DEFAULT_SOURCE_HEADER_NAME).trim();
  if (!/^[A-Za-z0-9-]+$/.test(name)) {
    throw new CliError('CONFIG_ERROR', `Invalid source header name: ${name}`);
  }
  return name;
}

/**
 * Resolves effective CLI configuration from flags and environment variables.
 * @param {Record<string, string | boolean | undefined>} flags
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveConfig(flags = {}, env = process.env) {
  const rawBaseUrl =
    (typeof flags['base-url'] === 'string' && flags['base-url']) ||
    env.WORKSTATION_BASE_URL ||
    env.NEXT_PUBLIC_API_PREFIX ||
    '';
  const sourceHeaderName = normalizeHeaderName(
    (typeof flags['source-header'] === 'string' && flags['source-header']) ||
      env.WORKSTATION_SOURCE_HEADER ||
      DEFAULT_SOURCE_HEADER_NAME
  );
  const sourceHeaderValue = (
    (typeof flags.source === 'string' && flags.source) ||
    env.WORKSTATION_CLIENT_SOURCE ||
    DEFAULT_SOURCE_HEADER_VALUE
  ).trim();
  if (!sourceHeaderValue) {
    throw new CliError('CONFIG_ERROR', 'CLI source header value cannot be empty.');
  }

  const token = (typeof flags.token === 'string' && flags.token.trim()) || (env.WORKSTATION_TOKEN || '').trim() || '';
  const serialNumber =
    (typeof flags.sn === 'string' && flags.sn.trim()) ||
    (env.AIONUI_SERIAL_NUMBER || env.SERIAL_NUMBER || '').trim() ||
    '';
  const stateDir =
    (typeof flags['state-dir'] === 'string' && flags['state-dir'].trim()) ||
    (env.WORKSTATION_STATE_DIR || '').trim() ||
    path.join(os.homedir() || os.tmpdir(), '.workstation-cli');

  const rawTtl =
    (typeof flags['precheck-ttl-ms'] === 'string' && flags['precheck-ttl-ms']) || env.WORKSTATION_PRECHECK_TTL_MS;
  const precheckTtlMs = rawTtl ? Number(rawTtl) : DEFAULT_PRECHECK_TTL_MS;
  if (!Number.isFinite(precheckTtlMs) || precheckTtlMs <= 0) {
    throw new CliError('CONFIG_ERROR', `Invalid precheck TTL (ms): ${rawTtl}`);
  }

  const rawTimeout = (typeof flags['timeout-ms'] === 'string' && flags['timeout-ms']) || env.WORKSTATION_TIMEOUT_MS;
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CliError('CONFIG_ERROR', `Invalid timeout (ms): ${rawTimeout}`);
  }

  const baseUrl = rawBaseUrl ? normalizeBaseUrl(rawBaseUrl) : '';

  return {
    baseUrl,
    taskCreateEndpoint: DEFAULT_TASK_CREATE_ENDPOINT,
    sourceHeaderName,
    sourceHeaderValue,
    userAgent: DEFAULT_USER_AGENT,
    token,
    serialNumber,
    stateDir,
    precheckTtlMs,
    timeoutMs,
  };
}
