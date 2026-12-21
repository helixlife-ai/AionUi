#!/usr/bin/env node
import fs from 'node:fs';
import { createDraft, formatErrorEnvelope, getTaskStatus } from './client.mjs';

const HELP_TEXT = `workstation-cli - Create non-executable Workstation task drafts and check task deliverables

Usage:
  workstation-cli create-draft --title <title> [options]
  workstation-cli status <draft_id> [options]

Commands:
  create-draft
    --title <text>              Draft title (required unless supplied via --stdin)
    --summary <text>            Short summary for the session preview card
    --description <text>        Detailed task description
    --file <path>               Local attachment path (repeatable; bounded to workspace)
    --idempotency-key <key>     Idempotency-Key header value (auto-generated if omitted)
    --stdin                     Read JSON payload { title, summary, description, files, metadata, idempotency_key } from stdin
    --base-url <url>            Override WORKSTATION_API_BASE_URL

  status <draft_id>
    --download-dir <dir>        Workspace directory for completed deliverables (default: ./workstation-outputs/<draft_id>)
    --no-download               Skip downloading deliverable files
    --base-url <url>            Override WORKSTATION_API_BASE_URL

Environment:
  AIONUI_SERIAL_NUMBER          Device serial number for draft-scoped SSO login (never printed)
  WORKSTATION_API_BASE_URL      Workstation API origin (default: https://workstation.newidea.pro)
  AIONUI_FS_ROOT                Optional allowed workspace root for attachments/downloads
`;

/**
 * Parse CLI flags without external dependencies.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const args = [...argv];
  const subcommand = args.shift();
  const options = {
    files: [],
    positional: [],
    stdin: false,
    downloadDeliverables: true,
  };

  while (args.length > 0) {
    const token = args.shift();
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--stdin') {
      options.stdin = true;
      continue;
    }
    if (token === '--no-download') {
      options.downloadDeliverables = false;
      continue;
    }
    const takeValue = (flag) => {
      if (args.length === 0) {
        throw new Error(`Missing value for ${flag}`);
      }
      return args.shift();
    };
    if (token === '--title') {
      options.title = takeValue('--title');
    } else if (token === '--summary') {
      options.summary = takeValue('--summary');
    } else if (token === '--description') {
      options.description = takeValue('--description');
    } else if (token === '--file' || token === '-f') {
      options.files.push(takeValue(token));
    } else if (token === '--idempotency-key') {
      options.idempotencyKey = takeValue('--idempotency-key');
    } else if (token === '--download-dir') {
      options.downloadDir = takeValue('--download-dir');
    } else if (token === '--base-url') {
      options.baseUrl = takeValue('--base-url');
    } else if (token.startsWith('--')) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      options.positional.push(token);
    }
  }

  return { subcommand, options };
}

/**
 * Read optional JSON payload from stdin when `--stdin` is passed.
 */
function readStdinJson() {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stdin payload must be a JSON object.');
  }
  return parsed;
}

/**
 * Run CLI command and return `{ exitCode, output }`.
 * @param {string[]} argv
 * @param {{ cwd?: string; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch }} [runtime]
 */
export async function runCli(argv, runtime = {}) {
  const cwd = runtime.cwd || process.cwd();
  const env = runtime.env || process.env;
  const fetchImpl = runtime.fetchImpl || globalThis.fetch;

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { exitCode: 0, output: HELP_TEXT, isHelp: true };
  }

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    return {
      exitCode: 1,
      output: JSON.stringify(formatErrorEnvelope(error, { action: 'create_draft' })),
    };
  }

  const { subcommand, options } = parsed;
  if (options.help) {
    return { exitCode: 0, output: HELP_TEXT, isHelp: true };
  }

  if (subcommand === 'create-draft') {
    let stdinPayload = {};
    try {
      if (options.stdin) {
        stdinPayload = readStdinJson();
      }
      const title = options.title ?? stdinPayload.title;
      const summary = options.summary ?? stdinPayload.summary;
      const description = options.description ?? stdinPayload.description;
      const stdinFiles = Array.isArray(stdinPayload.files) ? stdinPayload.files : [];
      const files = [...stdinFiles, ...options.files];
      const idempotencyKey = options.idempotencyKey ?? stdinPayload.idempotency_key ?? stdinPayload.idempotencyKey;
      const metadata =
        stdinPayload.metadata && typeof stdinPayload.metadata === 'object' ? stdinPayload.metadata : undefined;

      const result = await createDraft({
        baseUrl: options.baseUrl,
        title,
        summary,
        description,
        metadata,
        files,
        idempotencyKey,
        cwd,
        env,
        fetchImpl,
      });
      return { exitCode: 0, output: JSON.stringify(result) };
    } catch (error) {
      return {
        exitCode: 1,
        output: JSON.stringify(
          formatErrorEnvelope(error, {
            action: 'create_draft',
            title: options.title ?? stdinPayload.title,
          })
        ),
      };
    }
  }

  if (subcommand === 'status') {
    const draftId = options.positional[0] || '';
    try {
      const result = await getTaskStatus({
        baseUrl: options.baseUrl,
        draftId,
        downloadDir: options.downloadDir,
        downloadDeliverables: options.downloadDeliverables,
        cwd,
        env,
        fetchImpl,
      });
      return { exitCode: 0, output: JSON.stringify(result) };
    } catch (error) {
      return {
        exitCode: 1,
        output: JSON.stringify(
          formatErrorEnvelope(error, {
            action: 'status',
            draftId,
          })
        ),
      };
    }
  }

  return {
    exitCode: 1,
    output: JSON.stringify(
      formatErrorEnvelope(new Error(`Unknown subcommand "${subcommand}". Run "workstation-cli --help".`), {
        action: 'create_draft',
      })
    ),
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname);

if (isDirectExecution) {
  runCli(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      process.stdout.write(`${output}\n`);
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stdout.write(`${JSON.stringify(formatErrorEnvelope(error, { action: 'create_draft' }))}\n`);
      process.exitCode = 1;
    });
}
