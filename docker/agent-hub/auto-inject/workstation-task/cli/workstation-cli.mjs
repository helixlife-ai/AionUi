#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI_VERSION, CliError, resolveConfig } from './config.mjs';
import {
  evaluateForm,
  resolveLabel,
  resolveRequiredPrecheckOptions,
  validatePrecheckOptionSelections,
} from './formEngine.mjs';
import { createWorkstationClient } from './httpClient.mjs';
import { loadAuthToken, savePrecheckRecord, verifyPrecheckForTask } from './precheckStore.mjs';

const HELP_TEXT = `workstation-cli ${CLI_VERSION} — Generic NewIdea Workstation task CLI

Usage:
  workstation-cli doctor [--base-url URL]
  workstation-cli auth login [--sn SN] [--base-url URL]
  workstation-cli forms list [--base-url URL]
  workstation-cli forms inspect --task-kind KIND [--input-json JSON | --input-file PATH]
  workstation-cli forms options --task-kind KIND [--group GROUP] [--path PATH] [--query Q]
  workstation-cli files upload --file PATH
  workstation-cli precheck --task-kind KIND (--input-json JSON | --input-file PATH | --input-stdin)
  workstation-cli task create --task-kind KIND [--precheck-id ID] (--input-json JSON | --input-file PATH | --input-stdin) [--precheck-options-json JSON]
  workstation-cli task list [--kind KIND] [--page N] [--limit N] [--start-date YYYY-MM-DD] [--end-date YYYY-MM-DD]
  workstation-cli task result --task-id ID [--output PATH.md] [--export-docx PATH.docx]

Global options:
  --base-url URL          Workstation API base URL (default: https://workstation.newidea.pro; env: WORKSTATION_BASE_URL)
  --agent-hub-url URL     Agent Hub WebUI URL for /api/identity SN lookup (env: AGENT_HUB_URL / AIONUI_WEBUI_URL)
  --source-header NAME    CLI source header name (default: X-Client-Source; env: WORKSTATION_SOURCE_HEADER)
  --source VALUE          CLI source header value (default: aionui-workstation-cli; env: WORKSTATION_CLIENT_SOURCE)
  --token TOKEN           Bearer token (env: WORKSTATION_TOKEN)
  --sn SERIAL             AIO serial number override (auto-resolved from AIONUI_SERIAL_NUMBER or Agent Hub /api/identity)
  --state-dir DIR         Auth & precheck state directory (env: WORKSTATION_STATE_DIR)
  --timeout-ms MS         HTTP request timeout in ms (default: 30000)
  --help                  Show this help
  --version               Show version

Workflow invariants:
  - Resolve AIO SN automatically from Agent Hub (env or GET /api/identity) and exchange for Bearer token via POST /api/v1/auth/login/sso.
  - Every request includes the CLI source header (default X-Client-Source: aionui-workstation-cli).
  - Task creation (POST /api/v1/writing) requires a passing precheck whose input hash matches the exact submitted input (except precheck-exempt task kinds such as PPT, which create directly after local schema validation).
  - Any input change after precheck invalidates the receipt and requires re-running precheck.
`;

const PRECHECK_EXEMPT_TASK_KINDS = new Set(['PPT']);

/**
 * Returns whether the given task kind requires remote precheck before task creation.
 * @param {string} taskKind
 * @returns {boolean}
 */
function isPrecheckRequired(taskKind) {
  return !PRECHECK_EXEMPT_TASK_KINDS.has(taskKind.trim().toUpperCase());
}

/**
 * Parses CLI argv into positional arguments and `--key value` / `--flag` options.
 * @param {string[]} argv
 */
export function parseArgv(argv) {
  /** @type {string[]} */
  const positionals = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      flags.version = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

/**
 * Reads JSON object input from `--input-json`, `--input-file`, or stdin.
 * @param {Record<string, string | boolean>} flags
 * @param {boolean} required
 * @returns {Promise<Record<string, unknown>>}
 */
async function readFormInput(flags, required) {
  let raw = '';
  if (typeof flags['input-json'] === 'string') {
    raw = flags['input-json'];
  } else if (typeof flags['input-file'] === 'string') {
    const resolved = path.resolve(flags['input-file']);
    if (!fs.existsSync(resolved)) {
      throw new CliError('INVALID_ARGS', `Input file not found: ${resolved}`);
    }
    raw = fs.readFileSync(resolved, 'utf8');
  } else if (flags['input-stdin'] === true || (!process.stdin.isTTY && required)) {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }

  if (!raw.trim()) {
    if (required) {
      throw new CliError(
        'INVALID_ARGS',
        'Missing form input JSON. Provide --input-json, --input-file, or pipe JSON on stdin.'
      );
    }
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      'INVALID_ARGS',
      `Invalid JSON form input: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('INVALID_ARGS', 'Form input must be a JSON object mapping field variables to values.');
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * @param {Record<string, string | boolean>} flags
 * @param {string} flagName
 * @returns {Record<string, unknown>}
 */
function readOptionalJsonFlag(flags, flagName) {
  const raw = flags[flagName];
  if (raw === undefined || raw === false) return {};
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new CliError('INVALID_ARGS', `Flag --${flagName} requires a JSON object value.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      'INVALID_ARGS',
      `Invalid JSON for --${flagName}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('INVALID_ARGS', `Flag --${flagName} must be a JSON object.`);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * @param {Array<Record<string, unknown>>} taskTypes
 * @param {string} taskKind
 */
function findTaskType(taskTypes, taskKind) {
  const kind = taskKind.trim();
  if (!kind) {
    throw new CliError('INVALID_ARGS', 'Missing required --task-kind option.');
  }
  const matched = taskTypes.find((item) => item && item.task_kind === kind);
  if (!matched) {
    throw new CliError(
      'TASK_KIND_NOT_FOUND',
      `Unknown task kind '${kind}'. Run \`workstation-cli forms list\` first.`,
      {
        task_kind: kind,
        available_task_kinds: taskTypes.map((item) => item?.task_kind).filter(Boolean),
      }
    );
  }
  return matched;
}

/**
 * Parses an optional positive integer CLI flag.
 * @param {Record<string, string | boolean>} flags
 * @param {string} flagName
 * @param {number} defaultValue
 * @param {number} [maxValue]
 */
function readPositiveIntFlag(flags, flagName, defaultValue, maxValue) {
  const raw = flags[flagName];
  if (raw === undefined || raw === false) return defaultValue;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new CliError('INVALID_ARGS', `Flag --${flagName} must be a positive integer.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CliError('INVALID_ARGS', `Flag --${flagName} must be >= 1.`);
  }
  if (maxValue !== undefined && value > maxValue) {
    throw new CliError('INVALID_ARGS', `Flag --${flagName} must be <= ${maxValue}.`);
  }
  return value;
}

/**
 * Normalizes a task item returned by `GET /api/v1/writing`.
 * @param {Record<string, unknown>} item
 */
function normalizeTaskSummary(item) {
  return {
    task_id: String(item.id || item.task_id || ''),
    name: typeof item.name === 'string' ? item.name : '',
    description: typeof item.description === 'string' ? item.description : '',
    task_kind: typeof item.kind === 'string' ? item.kind : typeof item.task_kind === 'string' ? item.task_kind : '',
    tag: typeof item.tag === 'string' ? item.tag : '',
    status: item.status ?? null,
    running_rate: typeof item.running_rate === 'number' ? item.running_rate : null,
    running_remaining: typeof item.running_remaining === 'number' ? item.running_remaining : null,
    error_msg: typeof item.error_msg === 'string' && item.error_msg ? item.error_msg : null,
    created_at: item.created_at ?? null,
    start_at: item.start_at ?? null,
    end_at: item.end_at ?? null,
    resource_package_uri:
      typeof item.resource_package_uri === 'string' && item.resource_package_uri ? item.resource_package_uri : null,
  };
}

/**
 * Assembles a full Markdown document from Workstation's `WritingResult` payload,
 * matching `DefaultHandler.build_all_text` on the Workstation backend.
 * @param {Record<string, unknown> | null | undefined} result
 */
export function buildMarkdownDocument(result) {
  if (!result || typeof result !== 'object') {
    return { markdown: '', referenceCount: 0 };
  }
  const body = typeof result.text === 'string' ? result.text : '';
  const references = Array.isArray(result.reference)
    ? result.reference.map((ref) => String(ref || '').trim()).filter(Boolean)
    : [];

  if (references.length === 0) {
    return { markdown: body, referenceCount: 0 };
  }

  const refSection = `## 参考文献\n${references.join('\n')}`;
  const markdown = body.trim() ? `${body.trimEnd()}\n\n${refSection}\n` : `${refSection}\n`;
  return { markdown, referenceCount: references.length };
}

/**
 * Main command dispatcher. Returns structured envelope for stdout/stderr.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function runCli(argv, env = process.env) {
  const { positionals, flags } = parseArgv(argv);

  if (flags.version) {
    return {
      exitCode: 0,
      output: { ok: true, command: 'version', data: { version: CLI_VERSION } },
    };
  }
  if (flags.help || positionals.length === 0) {
    return { exitCode: 0, text: HELP_TEXT };
  }

  const config = resolveConfig(flags, env);
  const client = createWorkstationClient(config);
  const [group, sub] = positionals;

  if (group === 'doctor') {
    let health = null;
    if (config.baseUrl) {
      try {
        health = await client.checkHealth();
      } catch (error) {
        health = {
          reachable: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const resolvedSn = await client.resolveSerialNumber();
    const hasCachedToken = Boolean(config.baseUrl && loadAuthToken(config.stateDir, config.baseUrl));
    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'doctor',
        data: {
          version: CLI_VERSION,
          base_url: config.baseUrl,
          task_create_endpoint: config.taskCreateEndpoint,
          source_header: {
            name: config.sourceHeaderName,
            value: config.sourceHeaderValue,
          },
          user_agent: config.userAgent,
          auth_mode: config.token
            ? 'bearer_token'
            : hasCachedToken
              ? 'cached_sso_token'
              : resolvedSn.sn
                ? 'aio_sso'
                : 'none',
          sn_configured: Boolean(resolvedSn.sn),
          sn_source: resolvedSn.source,
          agent_hub_identity_url: resolvedSn.identityUrl,
          token_cached: hasCachedToken,
          state_dir: config.stateDir,
          health,
          workflow: {
            precheck_enforced: true,
            revalidate_on_input_change: true,
          },
        },
      },
    };
  }

  if (group === 'auth' && sub === 'login') {
    const loginResult = await client.loginWithSso();
    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'auth login',
        data: {
          authenticated: true,
          auth_mode: 'aio_sso',
          sn_source: loginResult.snSource,
          agent_hub_identity_url: loginResult.identityUrl,
          base_url: config.baseUrl,
          token_cached: true,
          source_header: {
            name: config.sourceHeaderName,
            value: config.sourceHeaderValue,
          },
        },
      },
    };
  }

  if (group === 'forms' && sub === 'list') {
    const taskTypes = await client.listTaskTypes();
    const forms = taskTypes.map((item) => ({
      task_kind: item.task_kind,
      label: resolveLabel(item.label, String(item.task_kind || '')),
      label_i18n: item.label || null,
      disable: Boolean(item.disable),
      order: item.order ?? 0,
      cooldown_seconds: item.cooldown_seconds ?? 0,
      field_count: Array.isArray(item.form?.body) ? item.form.body.length : 0,
      has_conditional_fields: Boolean(item.form?.ifs && Object.keys(item.form.ifs).length > 0),
      requires_precheck: isPrecheckRequired(String(item.task_kind || '')),
      has_precheck_options: Array.isArray(item.precheck_options) && item.precheck_options.length > 0,
    }));
    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'forms list',
        data: { count: forms.length, forms },
      },
    };
  }

  if (group === 'forms' && sub === 'inspect') {
    const taskKind = typeof flags['task-kind'] === 'string' ? flags['task-kind'] : '';
    const input = await readFormInput(flags, false);
    const taskTypes = await client.listTaskTypes();
    const schema = findTaskType(taskTypes, taskKind);
    const evaluation = evaluateForm(schema, input);
    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'forms inspect',
        data: {
          task_kind: evaluation.taskKind,
          label: evaluation.label,
          disabled: evaluation.disabled,
          valid: evaluation.valid,
          input_hash: evaluation.inputHash,
          active_conditions: evaluation.activeConditions,
          missing_required: evaluation.missingRequired,
          errors: evaluation.errors,
          visible_fields: evaluation.visibleFields,
          normalized_form: evaluation.normalizedForm,
          requires_precheck: isPrecheckRequired(evaluation.taskKind),
          precheck_options: Array.isArray(schema.precheck_options) ? schema.precheck_options : [],
        },
      },
    };
  }

  if (group === 'forms' && sub === 'options') {
    const taskKind = typeof flags['task-kind'] === 'string' ? flags['task-kind'].trim() : '';
    if (!taskKind) {
      throw new CliError('INVALID_ARGS', 'Missing required --task-kind option.');
    }
    const data = await client.queryCascadingOptions({
      taskKind,
      query: typeof flags.query === 'string' ? flags.query : '',
      group: typeof flags.group === 'string' ? flags.group : 'default',
      path: typeof flags.path === 'string' ? flags.path : '',
      lang: typeof flags.lang === 'string' ? flags.lang : 'zh_Hans',
      page: typeof flags.page === 'string' ? Number(flags.page) : 1,
      limit: typeof flags.limit === 'string' ? Number(flags.limit) : 20,
    });
    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'forms options',
        data,
      },
    };
  }

  if (group === 'files' && sub === 'upload') {
    const filePath = typeof flags.file === 'string' ? flags.file : '';
    if (!filePath) {
      throw new CliError('INVALID_ARGS', 'Missing required --file option.');
    }
    const uploaded = await client.uploadFile(filePath);
    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'files upload',
        data: uploaded,
      },
    };
  }

  if (group === 'precheck') {
    const taskKind = typeof flags['task-kind'] === 'string' ? flags['task-kind'] : '';
    const input = await readFormInput(flags, true);
    const taskTypes = await client.listTaskTypes();
    const schema = findTaskType(taskTypes, taskKind);
    const evaluation = evaluateForm(schema, input);

    if (!isPrecheckRequired(evaluation.taskKind)) {
      throw new CliError(
        'PRECHECK_NOT_SUPPORTED',
        `Precheck is skipped for task kind '${evaluation.taskKind}'. Call \`workstation-cli task create --task-kind ${evaluation.taskKind}\` directly without --precheck-id.`,
        { task_kind: evaluation.taskKind }
      );
    }

    if (!evaluation.valid) {
      throw new CliError(
        'SCHEMA_VALIDATION_FAILED',
        `Form input failed schema validation for '${evaluation.taskKind}'. Fix missing or invalid fields before precheck.`,
        {
          task_kind: evaluation.taskKind,
          input_hash: evaluation.inputHash,
          missing_required: evaluation.missingRequired,
          errors: evaluation.errors,
        }
      );
    }

    const remoteResult = await client.runRemotePrecheck(evaluation.taskKind, evaluation.normalizedForm);
    const requiredPrecheckOptions = resolveRequiredPrecheckOptions(schema, remoteResult.level);

    const record = savePrecheckRecord(config.stateDir, {
      status: remoteResult.passed ? 'passed' : 'failed',
      baseUrl: config.baseUrl,
      taskKind: evaluation.taskKind,
      inputHash: evaluation.inputHash,
      normalizedForm: evaluation.normalizedForm,
      result: remoteResult.result,
      level: remoteResult.level,
      title: remoteResult.title,
      summary: remoteResult.summary,
      extras: remoteResult.extras,
      requiredPrecheckOptions,
      ttlMs: config.precheckTtlMs,
    });

    if (!remoteResult.passed) {
      throw new CliError(
        'PRECHECK_FAILED',
        remoteResult.summary || `Remote precheck failed for '${evaluation.taskKind}' (result=${remoteResult.result}).`,
        {
          precheck_id: record.precheck_id,
          task_kind: evaluation.taskKind,
          input_hash: evaluation.inputHash,
          result: remoteResult.result,
          level: remoteResult.level,
          summary: remoteResult.summary,
        }
      );
    }

    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'precheck',
        data: {
          passed: true,
          precheck_id: record.precheck_id,
          task_kind: evaluation.taskKind,
          input_hash: evaluation.inputHash,
          result: remoteResult.result,
          level: remoteResult.level,
          title: remoteResult.title,
          summary: remoteResult.summary,
          extras: remoteResult.extras,
          required_precheck_options: requiredPrecheckOptions,
          expires_at: record.expires_at,
        },
      },
    };
  }

  if (group === 'task' && sub === 'create') {
    const taskKind = typeof flags['task-kind'] === 'string' ? flags['task-kind'] : '';
    const precheckId = typeof flags['precheck-id'] === 'string' ? flags['precheck-id'] : '';
    const input = await readFormInput(flags, true);
    const precheckOptionSelections = readOptionalJsonFlag(flags, 'precheck-options-json');

    const requiresPrecheck = isPrecheckRequired(taskKind);
    if (requiresPrecheck && !precheckId.trim()) {
      throw new CliError(
        'PRECHECK_REQUIRED',
        'Task creation requires a passed precheck. Run `workstation-cli precheck` first and pass --precheck-id <id>.'
      );
    }

    const taskTypes = await client.listTaskTypes();
    const schema = findTaskType(taskTypes, taskKind);
    const evaluation = evaluateForm(schema, input);
    const taskRequiresPrecheck = isPrecheckRequired(evaluation.taskKind);

    if (!evaluation.valid) {
      throw new CliError(
        'SCHEMA_VALIDATION_FAILED',
        taskRequiresPrecheck
          ? `Form input failed schema validation for '${evaluation.taskKind}'. Fix missing or invalid fields and re-run precheck.`
          : `Form input failed schema validation for '${evaluation.taskKind}'. Fix missing or invalid fields before creating the task.`,
        {
          task_kind: evaluation.taskKind,
          input_hash: evaluation.inputHash,
          missing_required: evaluation.missingRequired,
          errors: evaluation.errors,
        }
      );
    }

    let verifiedRecord = null;
    /** @type {Record<string, unknown>} */
    let normalizedPrecheckOptions = {};

    if (taskRequiresPrecheck) {
      verifiedRecord = verifyPrecheckForTask(config.stateDir, {
        precheckId,
        baseUrl: config.baseUrl,
        taskKind: evaluation.taskKind,
        currentInputHash: evaluation.inputHash,
      });

      const requiredPrecheckOptions = resolveRequiredPrecheckOptions(
        schema,
        typeof verifiedRecord.level === 'string' ? verifiedRecord.level : null
      );
      const optionCheck = validatePrecheckOptionSelections(requiredPrecheckOptions, precheckOptionSelections);
      if (!optionCheck.valid) {
        throw new CliError('PRECHECK_OPTIONS_INVALID', 'Missing or invalid required precheck option selections.', {
          precheck_id: precheckId,
          errors: optionCheck.errors,
          required_precheck_options: requiredPrecheckOptions,
        });
      }
      normalizedPrecheckOptions = optionCheck.normalized;
    }

    const mergedForm = {
      ...evaluation.normalizedForm,
      ...(verifiedRecord?.extras && typeof verifiedRecord.extras === 'object' ? verifiedRecord.extras : {}),
      ...normalizedPrecheckOptions,
    };

    const created = await client.createTask({
      task_kind: evaluation.taskKind,
      form: mergedForm,
    });

    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'task create',
        data: {
          task_id: created.taskId,
          task_kind: evaluation.taskKind,
          precheck_id: verifiedRecord ? verifiedRecord.precheck_id : null,
          input_hash: evaluation.inputHash,
          endpoint: created.endpoint,
          source_header: {
            name: config.sourceHeaderName,
            value: config.sourceHeaderValue,
          },
          log_id: created.logId,
        },
      },
    };
  }

  if (group === 'task' && sub === 'list') {
    const page = readPositiveIntFlag(flags, 'page', 1);
    const limit = readPositiveIntFlag(flags, 'limit', 10, 60);
    const kind = typeof flags.kind === 'string' ? flags.kind.trim() : '';
    const startDate = typeof flags['start-date'] === 'string' ? flags['start-date'].trim() : '';
    const endDate = typeof flags['end-date'] === 'string' ? flags['end-date'].trim() : '';

    const listed = await client.listTasks({ page, limit, kind, startDate, endDate });
    const rawItems = Array.isArray(listed.data?.items)
      ? listed.data.items
      : Array.isArray(listed.data)
        ? listed.data
        : [];
    const tasks = rawItems
      .filter((item) => item && typeof item === 'object')
      .map((item) => normalizeTaskSummary(/** @type {Record<string, unknown>} */ (item)));

    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'task list',
        data: {
          page: typeof listed.data?.page === 'number' ? listed.data.page : page,
          limit: typeof listed.data?.limit === 'number' ? listed.data.limit : limit,
          total: typeof listed.data?.total === 'number' ? listed.data.total : tasks.length,
          has_more: Boolean(listed.data?.has_more),
          count: tasks.length,
          tasks,
          log_id: listed.logId,
        },
      },
    };
  }

  if (group === 'task' && sub === 'result') {
    const taskId = typeof flags['task-id'] === 'string' ? flags['task-id'].trim() : '';
    if (!taskId) {
      throw new CliError('INVALID_ARGS', 'Missing required --task-id option.');
    }
    const outputFlag = typeof flags.output === 'string' ? flags.output.trim() : '';
    const exportDocxFlag = typeof flags['export-docx'] === 'string' ? flags['export-docx'].trim() : '';

    let fetched;
    try {
      fetched = await client.getTaskResult(taskId);
    } catch (error) {
      if (error instanceof CliError && error.code === 'TASK_NOT_FINISHED') {
        let taskSummary = null;
        try {
          const listed = await client.listTasks({ page: 1, limit: 20 });
          const rawItems = Array.isArray(listed.data?.items) ? listed.data.items : [];
          const matched = rawItems.find((item) => item && String(item.id || item.task_id || '') === taskId);
          if (matched && typeof matched === 'object') {
            taskSummary = normalizeTaskSummary(/** @type {Record<string, unknown>} */ (matched));
          }
        } catch {
          // Best-effort status enrichment only; preserve original TASK_NOT_FINISHED error.
        }
        throw new CliError('TASK_NOT_FINISHED', error.message, {
          ...error.details,
          task: taskSummary,
        });
      }
      throw error;
    }

    const payload = fetched.data && typeof fetched.data === 'object' ? fetched.data : {};
    const resultObj =
      payload.result && typeof payload.result === 'object'
        ? /** @type {Record<string, unknown>} */ (payload.result)
        : {};
    const { markdown, referenceCount } = buildMarkdownDocument(resultObj);
    const files = Array.isArray(resultObj.files) ? resultObj.files : [];
    const delivers = Array.isArray(payload.delivers) ? payload.delivers : [];

    let savedPath = null;
    let markdownBytes = Buffer.byteLength(markdown, 'utf8');
    if (outputFlag) {
      savedPath = path.resolve(outputFlag);
      fs.mkdirSync(path.dirname(savedPath), { recursive: true });
      fs.writeFileSync(savedPath, markdown, 'utf8');
      markdownBytes = Buffer.byteLength(markdown, 'utf8');
    }

    let docxExport = null;
    if (exportDocxFlag) {
      const exported = await client.exportTaskDocx(taskId, exportDocxFlag, path.basename(exportDocxFlag));
      docxExport = {
        output_path: exported.outputPath,
        bytes: exported.bytes,
        content_type: exported.contentType,
      };
    }

    const preview = markdown.length > 500 ? `${markdown.slice(0, 500)}...` : markdown;

    return {
      exitCode: 0,
      output: {
        ok: true,
        command: 'task result',
        data: {
          task_id: taskId,
          task_kind: typeof payload.task_kind === 'string' ? payload.task_kind : '',
          label: resolveLabel(payload.label, typeof payload.task_kind === 'string' ? payload.task_kind : ''),
          status: 'finished',
          output_path: savedPath,
          markdown_length: markdown.length,
          markdown_bytes: markdownBytes,
          reference_count: referenceCount,
          ...(savedPath ? { markdown_preview: preview } : { markdown }),
          files,
          delivers,
          docx_export: docxExport,
          log_id: fetched.logId,
        },
      },
    };
  }

  throw new CliError(
    'INVALID_ARGS',
    `Unknown command: '${positionals.join(' ')}'. Run \`workstation-cli --help\` for supported commands.`
  );
}

async function main() {
  try {
    const result = await runCli(process.argv.slice(2), process.env);
    if (result.text !== undefined) {
      process.stdout.write(result.text);
    } else if (result.output !== undefined) {
      process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError('UNEXPECTED_ERROR', error instanceof Error ? error.message : String(error));
    process.stderr.write(
      `${JSON.stringify(
        {
          ok: false,
          error: {
            code: cliError.code,
            message: cliError.message,
            details: cliError.details,
          },
        },
        null,
        2
      )}\n`
    );
    process.exitCode = 1;
  }
}

const isDirectExecution = process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  await main();
}
