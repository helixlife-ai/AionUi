import os from 'node:os';
import path from 'node:path';

export const CLI_VERSION = '0.1.0';
export const DEFAULT_BASE_URL = 'https://newidea-workstation-dev.jova.bio';
export const DEFAULT_AGENT_HUB_PORTS = [25808, 25809, 25810];
export const DEFAULT_IDENTITY_TIMEOUT_MS = 1_500;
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
 * Normalizes an Agent Hub base URL for `/api/identity` lookups.
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
export function normalizeAgentHubUrl(rawUrl) {
  const value = (rawUrl || '').trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliError('CONFIG_ERROR', `Invalid Agent Hub URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliError('CONFIG_ERROR', `Unsupported Agent Hub URL protocol: ${parsed.protocol}`);
  }
  return parsed
    .toString()
    .replace(/\/api\/identity\/?$/i, '')
    .replace(/\/+$/, '');
}

/**
 * Builds the ordered, deduplicated list of Agent Hub base URLs to probe for `/api/identity`.
 * @param {Record<string, string | boolean | undefined>} flags
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function resolveAgentHubUrls(flags, env) {
  if (flags['no-agent-hub-identity'] === true || env.WORKSTATION_DISABLE_AGENT_HUB_IDENTITY === '1') {
    return [];
  }

  /** @type {string[]} */
  const candidates = [];
  const explicit =
    (typeof flags['agent-hub-url'] === 'string' && flags['agent-hub-url']) ||
    env.AGENT_HUB_URL ||
    env.AIONUI_WEBUI_URL ||
    '';
  if (explicit.trim()) {
    candidates.push(normalizeAgentHubUrl(explicit));
  }

  const envPort = (env.AIONUI_PORT || '').trim();
  if (/^\d+$/.test(envPort)) {
    candidates.push(`http://127.0.0.1:${envPort}`);
  }

  for (const port of DEFAULT_AGENT_HUB_PORTS) {
    candidates.push(`http://127.0.0.1:${port}`);
  }

  return Array.from(new Set(candidates.filter(Boolean)));
}

/**
 * Resolves effective CLI configuration from flags and environment variables.
 * @param {Record<string, string | boolean | undefined>} flags
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveConfig(flags = {}, env = process.env) {
  const hasExplicitBaseUrlFlag = typeof flags['base-url'] === 'string';
  const rawBaseUrl = hasExplicitBaseUrlFlag
    ? /** @type {string} */ (flags['base-url'])
    : env.WORKSTATION_BASE_URL || env.NEXT_PUBLIC_API_PREFIX || DEFAULT_BASE_URL;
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
  const flagSn = typeof flags.sn === 'string' ? flags.sn.trim() : '';
  const envSn = (env.AIONUI_SERIAL_NUMBER || env.SERIAL_NUMBER || env.NUI_SERIAL_NUMBER || env.AIONUI_SN || '').trim();
  const serialNumber = flagSn || envSn || '';
  /** @type {'flag' | 'env' | null} */
  const serialNumberSource = flagSn ? 'flag' : envSn ? 'env' : null;
  const agentHubUrls = resolveAgentHubUrls(flags, env);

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

  const rawIdentityTimeout = env.WORKSTATION_IDENTITY_TIMEOUT_MS;
  const identityTimeoutMs = rawIdentityTimeout ? Number(rawIdentityTimeout) : DEFAULT_IDENTITY_TIMEOUT_MS;
  if (!Number.isFinite(identityTimeoutMs) || identityTimeoutMs <= 0) {
    throw new CliError('CONFIG_ERROR', `Invalid identity timeout (ms): ${rawIdentityTimeout}`);
  }

  const baseUrl = normalizeBaseUrl(rawBaseUrl);

  return {
    baseUrl,
    taskCreateEndpoint: DEFAULT_TASK_CREATE_ENDPOINT,
    sourceHeaderName,
    sourceHeaderValue,
    userAgent: DEFAULT_USER_AGENT,
    token,
    serialNumber,
    serialNumberSource,
    agentHubUrls,
    stateDir,
    precheckTtlMs,
    timeoutMs,
    identityTimeoutMs,
  };
}
