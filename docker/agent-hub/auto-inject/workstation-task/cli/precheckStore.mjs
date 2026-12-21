import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CliError } from './config.mjs';

const PRECHECK_STORE_FILENAME = 'prechecks.json';
const AUTH_STORE_FILENAME = 'auth.json';
const MAX_STORED_RECORDS = 100;

/**
 * @param {string} stateDir
 * @param {string} filename
 * @returns {string}
 */
function storeFilePath(stateDir, filename) {
  return path.join(stateDir, filename);
}

/**
 * @param {string} stateDir
 * @param {string} filename
 * @returns {Record<string, unknown>}
 */
function readJsonFile(stateDir, filename) {
  const filePath = storeFilePath(stateDir, filename);
  if (!fs.existsSync(filePath)) {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return /** @type {Record<string, unknown>} */ (parsed);
    }
  } catch {
    // Corrupted state is treated as empty so stale or tampered data never unlocks submission.
  }
  return {};
}

/**
 * Atomically writes a JSON file inside stateDir with restrictive permissions.
 * @param {string} stateDir
 * @param {string} filename
 * @param {unknown} data
 */
function writeJsonFile(stateDir, filename, data) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const filePath = storeFilePath(stateDir, filename);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Caches an access token acquired via AIO SSO login, keyed by Workstation base URL.
 * @param {string} stateDir
 * @param {string} baseUrl
 * @param {string} accessToken
 * @param {number} [nowMs]
 */
export function saveAuthToken(stateDir, baseUrl, accessToken, nowMs = Date.now()) {
  const store = readJsonFile(stateDir, AUTH_STORE_FILENAME);
  const tokens =
    store.tokens && typeof store.tokens === 'object' && !Array.isArray(store.tokens)
      ? { /** @type {Record<string, unknown>} */ ...store.tokens }
      : {};
  tokens[baseUrl] = {
    access_token: accessToken,
    obtained_at: nowMs,
  };
  writeJsonFile(stateDir, AUTH_STORE_FILENAME, { tokens });
}

/**
 * Reads a cached access token for the given Workstation base URL.
 * @param {string} stateDir
 * @param {string} baseUrl
 * @returns {string}
 */
export function loadAuthToken(stateDir, baseUrl) {
  const store = readJsonFile(stateDir, AUTH_STORE_FILENAME);
  if (!store.tokens || typeof store.tokens !== 'object' || Array.isArray(store.tokens)) {
    return '';
  }
  const entry = /** @type {Record<string, unknown>} */ (store.tokens)[baseUrl];
  if (
    entry &&
    typeof entry === 'object' &&
    typeof (/** @type {Record<string, unknown>} */ (entry).access_token) === 'string'
  ) {
    return /** @type {string} */ (/** @type {Record<string, unknown>} */ (entry).access_token).trim();
  }
  return '';
}

/**
 * Removes a cached access token for the given Workstation base URL.
 * @param {string} stateDir
 * @param {string} baseUrl
 */
export function clearAuthToken(stateDir, baseUrl) {
  const store = readJsonFile(stateDir, AUTH_STORE_FILENAME);
  if (!store.tokens || typeof store.tokens !== 'object' || Array.isArray(store.tokens)) {
    return;
  }
  const tokens = { /** @type {Record<string, unknown>} */ ...store.tokens };
  delete tokens[baseUrl];
  writeJsonFile(stateDir, AUTH_STORE_FILENAME, { tokens });
}

/**
 * @param {string} stateDir
 * @returns {{ records: Record<string, Record<string, unknown>> }}
 */
function readPrecheckStore(stateDir) {
  const parsed = readJsonFile(stateDir, PRECHECK_STORE_FILENAME);
  if (parsed.records && typeof parsed.records === 'object' && !Array.isArray(parsed.records)) {
    return { records: /** @type {Record<string, Record<string, unknown>>} */ (parsed.records) };
  }
  return { records: {} };
}

/**
 * @param {string} stateDir
 * @param {{ records: Record<string, Record<string, unknown>> }} data
 */
function writePrecheckStore(stateDir, data) {
  const entries = Object.entries(data.records);
  if (entries.length > MAX_STORED_RECORDS) {
    entries.sort((a, b) => Number(b[1]?.created_at || 0) - Number(a[1]?.created_at || 0));
    data = { records: Object.fromEntries(entries.slice(0, MAX_STORED_RECORDS)) };
  }
  writeJsonFile(stateDir, PRECHECK_STORE_FILENAME, data);
}

/**
 * Persists a precheck attempt (passed or failed) and returns its record.
 * @param {string} stateDir
 * @param {{
 *   status: 'passed' | 'failed',
 *   baseUrl: string,
 *   taskKind: string,
 *   inputHash: string,
 *   normalizedForm: Record<string, unknown>,
 *   result: string,
 *   level: string | null,
 *   title: string,
 *   summary: string,
 *   extras: Record<string, unknown>,
 *   requiredPrecheckOptions: Array<Record<string, unknown>>,
 *   ttlMs: number,
 *   nowMs?: number,
 * }} entry
 */
export function savePrecheckRecord(stateDir, entry) {
  const nowMs = entry.nowMs ?? Date.now();
  const precheckId = `pchk_${crypto.randomBytes(12).toString('hex')}`;
  const record = {
    precheck_id: precheckId,
    status: entry.status,
    base_url: entry.baseUrl,
    task_kind: entry.taskKind,
    input_hash: entry.inputHash,
    normalized_form: entry.normalizedForm,
    result: entry.result,
    level: entry.level ?? null,
    title: entry.title || '',
    summary: entry.summary || '',
    extras: entry.extras || {},
    required_precheck_options: entry.requiredPrecheckOptions || [],
    created_at: nowMs,
    expires_at: nowMs + entry.ttlMs,
    invalidated_reason: null,
  };

  const store = readPrecheckStore(stateDir);
  store.records[precheckId] = record;
  writePrecheckStore(stateDir, store);
  return record;
}

/**
 * Enforces all preflight invariants before creating a Workstation task:
 *  - a precheck ID must be provided and exist
 *  - the precheck must have passed
 *  - baseUrl and taskKind must match
 *  - the precheck must not be expired
 *  - the canonical input hash must match identically (any input mutation invalidates it)
 *
 * @param {string} stateDir
 * @param {{
 *   precheckId: string | undefined,
 *   baseUrl: string,
 *   taskKind: string,
 *   currentInputHash: string,
 *   nowMs?: number,
 * }} params
 */
export function verifyPrecheckForTask(stateDir, params) {
  const precheckId = (params.precheckId || '').trim();
  if (!precheckId) {
    throw new CliError(
      'PRECHECK_REQUIRED',
      'Task creation requires a passed precheck. Run `workstation-cli precheck` first and pass --precheck-id <id>.'
    );
  }

  const store = readPrecheckStore(stateDir);
  const record = store.records[precheckId];
  if (!record) {
    throw new CliError(
      'PRECHECK_NOT_FOUND',
      `Precheck record '${precheckId}' was not found. Re-run \`workstation-cli precheck\`.`,
      { precheck_id: precheckId }
    );
  }

  if (record.status !== 'passed') {
    throw new CliError(
      'PRECHECK_NOT_PASSED',
      `Precheck '${precheckId}' did not pass (status: ${String(record.status)}). Fix the input issues and re-run \`workstation-cli precheck\`.`,
      { precheck_id: precheckId, status: record.status, reason: record.invalidated_reason || null }
    );
  }

  if (record.base_url !== params.baseUrl || record.task_kind !== params.taskKind) {
    throw new CliError(
      'PRECHECK_MISMATCH',
      `Precheck '${precheckId}' does not match target task_kind '${params.taskKind}' or base URL '${params.baseUrl}'. Re-run \`workstation-cli precheck\`.`,
      {
        precheck_id: precheckId,
        expected_task_kind: record.task_kind,
        actual_task_kind: params.taskKind,
        expected_base_url: record.base_url,
        actual_base_url: params.baseUrl,
      }
    );
  }

  const nowMs = params.nowMs ?? Date.now();
  if (nowMs > Number(record.expires_at || 0)) {
    record.status = 'expired';
    record.invalidated_reason = 'TTL expired';
    writePrecheckStore(stateDir, store);
    throw new CliError(
      'PRECHECK_EXPIRED',
      `Precheck '${precheckId}' has expired. Re-run \`workstation-cli precheck\` before creating the task.`,
      { precheck_id: precheckId }
    );
  }

  if (record.input_hash !== params.currentInputHash) {
    record.status = 'stale';
    record.invalidated_reason = 'Input changed after precheck';
    writePrecheckStore(stateDir, store);
    throw new CliError(
      'PRECHECK_STALE_INPUT_CHANGED',
      `Form input changed after precheck '${precheckId}'. Re-run \`workstation-cli precheck\` with the updated input before creating the task.`,
      {
        precheck_id: precheckId,
        expected_input_hash: record.input_hash,
        actual_input_hash: params.currentInputHash,
      }
    );
  }

  return record;
}
