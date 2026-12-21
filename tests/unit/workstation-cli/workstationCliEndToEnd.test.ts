import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BASE_URL,
  DEFAULT_SOURCE_HEADER_VALUE,
  DEFAULT_USER_AGENT,
} from '../../../docker/agent-hub/auto-inject/workstation-task/cli/config.mjs';
import { startMockWorkstationServer } from '../../../docker/agent-hub/auto-inject/workstation-task/cli/mockServer.mjs';
import { saveAuthToken } from '../../../docker/agent-hub/auto-inject/workstation-task/cli/precheckStore.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), 'docker/agent-hub/auto-inject/workstation-task/cli/workstation-cli.mjs');

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await Promise.all(
    cleanups
      .splice(0)
      .toReversed()
      .map((fn) => fn())
  );
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockAgentHubIdentityServer(sn: string | null) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url || '');
    if (req.method === 'GET' && (req.url === '/api/identity' || req.url === '/api/identity/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, sn, fsRoot: '/agent_hub' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Mock Agent Hub identity server failed to bind port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runWorkstationCli(args: string[], envOverrides: Record<string, string> = {}) {
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  delete baseEnv.WORKSTATION_BASE_URL;
  delete baseEnv.NEXT_PUBLIC_API_PREFIX;
  delete baseEnv.WORKSTATION_TOKEN;
  delete baseEnv.AIONUI_SERIAL_NUMBER;
  delete baseEnv.SERIAL_NUMBER;
  delete baseEnv.NUI_SERIAL_NUMBER;
  delete baseEnv.AIONUI_SN;
  delete baseEnv.AGENT_HUB_URL;
  delete baseEnv.AIONUI_WEBUI_URL;
  delete baseEnv.AIONUI_PORT;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...baseEnv,
        WORKSTATION_DISABLE_AGENT_HUB_IDENTITY: '1',
        ...envOverrides,
      },
    });
    return { exitCode: 0, stdout: JSON.parse(stdout), stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ? JSON.parse(err.stdout) : null,
      stderr: err.stderr ? JSON.parse(err.stderr) : null,
    };
  }
}

describe('workstation-cli end-to-end against local mock Workstation server', () => {
  it('authenticates via SN SSO, reuses cached token across forms, attaches CLI headers, and creates tasks via POST /api/v1/writing', async () => {
    const server = await startMockWorkstationServer();
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-state-');
    const fixtureDir = makeTempDir('ws-cli-files-');
    const sampleFile = path.join(fixtureDir, 'brief.pdf');
    fs.writeFileSync(sampleFile, '%PDF-1.4 mock content');

    const baseEnv = {
      WORKSTATION_BASE_URL: server.baseUrl,
      WORKSTATION_STATE_DIR: stateDir,
      AIONUI_SERIAL_NUMBER: 'SN-AIO-9001',
    };

    // 1. Authenticate using device SN -> obtains & caches Bearer token without echoing secret
    const loginRes = await runWorkstationCli(['auth', 'login'], baseEnv);
    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stdout.data).toMatchObject({
      authenticated: true,
      auth_mode: 'aio_sso',
      token_cached: true,
    });
    expect(JSON.stringify(loginRes.stdout)).not.toContain('mock-jwt-');
    expect(server.issuedTokens.size).toBe(1);

    // 2. Discover available task types
    const listRes = await runWorkstationCli(['forms', 'list'], baseEnv);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout.data.forms.map((f: { task_kind: string }) => f.task_kind)).toEqual([
      'GenericReport',
      'ConditionalBrief',
      'AttachmentReview',
    ]);

    // 3. Form 1: GenericReport -> precheck -> task create (POST /api/v1/writing)
    const reportInput = JSON.stringify({ title: 'Q4 交付周报', language: 'zh', notes: '正常创建任务' });
    const reportPrecheck = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', reportInput],
      baseEnv
    );
    expect(reportPrecheck.exitCode).toBe(0);
    expect(reportPrecheck.stdout.data.passed).toBe(true);

    const reportTask = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'GenericReport',
        '--precheck-id',
        reportPrecheck.stdout.data.precheck_id,
        '--input-json',
        reportInput,
      ],
      baseEnv
    );
    expect(reportTask.exitCode).toBe(0);
    expect(reportTask.stdout.data.endpoint).toBe('/api/v1/writing');
    expect(reportTask.stdout.data.task_id).toBeTruthy();

    // 4. Form 2: ConditionalBrief -> cascading options + ifs + _entrance + set_fields -> task create
    const subOptions = await runWorkstationCli(
      ['forms', 'options', '--task-kind', 'ConditionalBrief', '--path', 'eng'],
      baseEnv
    );
    expect(subOptions.exitCode).toBe(0);
    expect(subOptions.stdout.data.items.map((item: { value: string }) => item.value)).toEqual([
      'eng-rfc',
      'eng-postmortem',
    ]);

    const conditionalInput = JSON.stringify({
      mode: 'compare',
      primary_topic: '方案 A',
      secondary_topic: '方案 B',
      category: 'eng',
      subcategory: 'eng-rfc',
    });
    const conditionalPrecheck = await runWorkstationCli(
      ['precheck', '--task-kind', 'ConditionalBrief', '--input-json', conditionalInput],
      baseEnv
    );
    expect(conditionalPrecheck.exitCode).toBe(0);

    const conditionalTask = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'ConditionalBrief',
        '--precheck-id',
        conditionalPrecheck.stdout.data.precheck_id,
        '--input-json',
        conditionalInput,
      ],
      baseEnv
    );
    expect(conditionalTask.exitCode).toBe(0);
    expect(server.tasks[1].form).toMatchObject({
      _entrance: 'compare-entry',
      _preset_tier: 'dual',
    });

    // 5. Form 3: AttachmentReview -> file upload + Yellow precheck_options gate -> task create
    const uploadRes = await runWorkstationCli(['files', 'upload', '--file', sampleFile], baseEnv);
    expect(uploadRes.exitCode).toBe(0);
    const attachmentInput = JSON.stringify({
      summary: 'NEEDS_CONFIRM 合同审查',
      attachments: [uploadRes.stdout.data],
    });
    const attachmentPrecheck = await runWorkstationCli(
      ['precheck', '--task-kind', 'AttachmentReview', '--input-json', attachmentInput],
      baseEnv
    );
    expect(attachmentPrecheck.exitCode).toBe(0);
    expect(attachmentPrecheck.stdout.data.level).toBe('Yellow');
    expect(attachmentPrecheck.stdout.data.required_precheck_options).toHaveLength(1);

    // Missing required precheck option blocks task creation
    const missingPrecheckOpt = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'AttachmentReview',
        '--precheck-id',
        attachmentPrecheck.stdout.data.precheck_id,
        '--input-json',
        attachmentInput,
      ],
      baseEnv
    );
    expect(missingPrecheckOpt.exitCode).toBe(1);
    expect(missingPrecheckOpt.stderr.error.code).toBe('PRECHECK_OPTIONS_INVALID');

    // Supplying the required precheck option creates the task
    const attachmentTask = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'AttachmentReview',
        '--precheck-id',
        attachmentPrecheck.stdout.data.precheck_id,
        '--input-json',
        attachmentInput,
        '--precheck-options-json',
        JSON.stringify({ confirm_incomplete: true }),
      ],
      baseEnv
    );
    expect(attachmentTask.exitCode).toBe(0);
    expect(server.tasks).toHaveLength(3);
    // Token was cached on `auth login` and reused without re-logging in on every command
    expect(server.requests.filter((r) => r.path.startsWith('/api/v1/auth/login/sso'))).toHaveLength(1);

    // Every outbound HTTP request must carry the CLI source header & User-Agent
    expect(server.requests.length).toBeGreaterThan(0);
    for (const req of server.requests) {
      expect(req.headers['x-client-source']).toBe(DEFAULT_SOURCE_HEADER_VALUE);
      expect(req.headers['user-agent']).toBe(DEFAULT_USER_AGENT);
    }
    // Every created task was authenticated with the SSO-issued Bearer token
    for (const task of server.tasks) {
      expect(String(task.authorization)).toMatch(/^Bearer mock-jwt-SN-AIO-9001-/);
    }
  });

  it('auto-fetches device SN from Agent Hub /api/identity and logs in via SSO without env SN', async () => {
    const workstation = await startMockWorkstationServer();
    cleanups.push(() => workstation.close());
    const agentHub = await startMockAgentHubIdentityServer('SN-AGENT-HUB-42');
    cleanups.push(() => agentHub.close());
    const stateDir = makeTempDir('ws-cli-hub-identity-');

    const env = {
      WORKSTATION_BASE_URL: workstation.baseUrl,
      WORKSTATION_STATE_DIR: stateDir,
      WORKSTATION_DISABLE_AGENT_HUB_IDENTITY: '0',
      AGENT_HUB_URL: agentHub.baseUrl,
    };

    // 1. doctor resolves SN from Agent Hub /api/identity without leaking the SN string
    const doctorRes = await runWorkstationCli(['doctor'], env);
    expect(doctorRes.exitCode).toBe(0);
    expect(doctorRes.stdout.data).toMatchObject({
      base_url: workstation.baseUrl,
      sn_configured: true,
      sn_source: 'agent_hub_identity',
      agent_hub_identity_url: `${agentHub.baseUrl}/api/identity`,
      auth_mode: 'aio_sso',
    });
    expect(JSON.stringify(doctorRes.stdout)).not.toContain('SN-AGENT-HUB-42');

    // 2. auth login exchanges the Agent Hub SN via POST /api/v1/auth/login/sso
    const loginRes = await runWorkstationCli(['auth', 'login'], env);
    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stdout.data).toMatchObject({
      authenticated: true,
      sn_source: 'agent_hub_identity',
      token_cached: true,
    });

    // 3. precheck + task create succeed using the SSO token derived from Agent Hub SN
    const input = JSON.stringify({ title: 'Agent Hub 自动鉴权任务', language: 'zh' });
    const precheckRes = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', input],
      env
    );
    expect(precheckRes.exitCode).toBe(0);

    const taskRes = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'GenericReport',
        '--precheck-id',
        precheckRes.stdout.data.precheck_id,
        '--input-json',
        input,
      ],
      env
    );
    expect(taskRes.exitCode).toBe(0);
    expect(String(workstation.tasks[0].authorization)).toMatch(/^Bearer mock-jwt-SN-AGENT-HUB-42-/);
  });

  it('reports AUTH_REQUIRED cleanly when Agent Hub /api/identity returns null SN and defaults base_url', async () => {
    const agentHub = await startMockAgentHubIdentityServer(null);
    cleanups.push(() => agentHub.close());
    const stateDir = makeTempDir('ws-cli-null-sn-');

    const env = {
      WORKSTATION_STATE_DIR: stateDir,
      WORKSTATION_DISABLE_AGENT_HUB_IDENTITY: '0',
      AGENT_HUB_URL: agentHub.baseUrl,
      WORKSTATION_IDENTITY_TIMEOUT_MS: '200',
    };

    const loginRes = await runWorkstationCli(['auth', 'login'], env);
    expect(loginRes.exitCode).toBe(1);
    expect(loginRes.stderr.error.code).toBe('AUTH_REQUIRED');
    expect(agentHub.requests).toContain('/api/identity');

    // doctor still reports the default test base_url even when no WORKSTATION_BASE_URL env is set
    const doctorRes = await runWorkstationCli(['doctor', '--timeout-ms', '200'], {
      WORKSTATION_STATE_DIR: stateDir,
      WORKSTATION_DISABLE_AGENT_HUB_IDENTITY: '1',
    });
    expect(doctorRes.exitCode).toBe(0);
    expect(doctorRes.stdout.data.base_url).toBe(DEFAULT_BASE_URL);
  });

  it('requires authentication for protected endpoints and auto-refreshes a stale cached token via SN SSO', async () => {
    const server = await startMockWorkstationServer();
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-auth-');

    // 1. Without SN or token, protected precheck fails with AUTH_REQUIRED
    const noAuth = await runWorkstationCli(
      [
        'precheck',
        '--task-kind',
        'GenericReport',
        '--input-json',
        JSON.stringify({ title: 'No auth', language: 'zh' }),
      ],
      {
        WORKSTATION_BASE_URL: server.baseUrl,
        WORKSTATION_STATE_DIR: stateDir,
      }
    );
    expect(noAuth.exitCode).toBe(1);
    expect(noAuth.stderr.error.code).toBe('AUTH_REQUIRED');

    // 2. Seed an invalid cached token + provide SN -> CLI refreshes via SSO and succeeds
    saveAuthToken(stateDir, server.baseUrl, 'stale-expired-token');
    const refreshed = await runWorkstationCli(
      [
        'precheck',
        '--task-kind',
        'GenericReport',
        '--input-json',
        JSON.stringify({ title: 'Auto refresh', language: 'zh' }),
      ],
      {
        WORKSTATION_BASE_URL: server.baseUrl,
        WORKSTATION_STATE_DIR: stateDir,
        AIONUI_SERIAL_NUMBER: 'SN-REFRESH-77',
      }
    );
    expect(refreshed.exitCode).toBe(0);
    expect(refreshed.stdout.data.passed).toBe(true);
    expect(server.requests.filter((r) => r.path.startsWith('/api/v1/auth/login/sso'))).toHaveLength(1);
  });

  it('supports overriding the CLI source header name and value', async () => {
    const server = await startMockWorkstationServer();
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-header-');

    const res = await runWorkstationCli(
      ['forms', 'list', '--source-header', 'X-Workstation-Origin', '--source', 'agent-hub-cli-test'],
      {
        WORKSTATION_BASE_URL: server.baseUrl,
        WORKSTATION_STATE_DIR: stateDir,
      }
    );
    expect(res.exitCode).toBe(0);
    expect(server.requests[0].headers['x-workstation-origin']).toBe('agent-hub-cli-test');
  });

  it('blocks task creation without precheck and never submits to POST /api/v1/writing when precheck fails', async () => {
    const server = await startMockWorkstationServer();
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-fail-');
    const baseEnv = {
      WORKSTATION_BASE_URL: server.baseUrl,
      WORKSTATION_STATE_DIR: stateDir,
      AIONUI_SERIAL_NUMBER: 'SN-FAIL-01',
    };

    // 1. Direct task create without --precheck-id
    const noPrecheck = await runWorkstationCli(
      ['task', 'create', '--task-kind', 'GenericReport', '--input-json', JSON.stringify({ title: 'No precheck' })],
      baseEnv
    );
    expect(noPrecheck.exitCode).toBe(1);
    expect(noPrecheck.stderr.error.code).toBe('PRECHECK_REQUIRED');
    expect(server.tasks).toHaveLength(0);

    // 2. Local schema validation failure during precheck (missing required field)
    const schemaFail = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', JSON.stringify({ language: 'zh' })],
      baseEnv
    );
    expect(schemaFail.exitCode).toBe(1);
    expect(schemaFail.stderr.error.code).toBe('SCHEMA_VALIDATION_FAILED');
    expect(server.requests.filter((r) => r.path === '/api/v1/writing/precheck')).toHaveLength(0);

    // 3. Remote SSE precheck failure
    const badInput = JSON.stringify({ title: 'INVALID_PRECHECK 违规内容', language: 'zh' });
    const remoteFail = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', badInput],
      baseEnv
    );
    expect(remoteFail.exitCode).toBe(1);
    expect(remoteFail.stderr.error.code).toBe('PRECHECK_FAILED');

    // Attempting task create with the failed precheck_id must be rejected locally without hitting POST /api/v1/writing
    const failedPrecheckId = remoteFail.stderr.error.details.precheck_id;
    const blockedTask = await runWorkstationCli(
      ['task', 'create', '--task-kind', 'GenericReport', '--precheck-id', failedPrecheckId, '--input-json', badInput],
      baseEnv
    );
    expect(blockedTask.exitCode).toBe(1);
    expect(blockedTask.stderr.error.code).toBe('PRECHECK_NOT_PASSED');
    expect(server.tasks).toHaveLength(0);
  });

  it('invalidates precheck when input changes and requires re-running precheck before submission', async () => {
    const server = await startMockWorkstationServer();
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-mutate-');
    const baseEnv = {
      WORKSTATION_BASE_URL: server.baseUrl,
      WORKSTATION_STATE_DIR: stateDir,
      AIONUI_SERIAL_NUMBER: 'SN-MUTATE-01',
    };

    const originalInput = JSON.stringify({ title: '初版标题', language: 'zh' });
    const firstPrecheck = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', originalInput],
      baseEnv
    );
    expect(firstPrecheck.exitCode).toBe(0);
    const firstPrecheckId = firstPrecheck.stdout.data.precheck_id;

    // Modify input after precheck -> task create MUST reject without calling POST /api/v1/writing
    const modifiedInput = JSON.stringify({ title: '修改后的标题', language: 'zh' });
    const staleAttempt = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'GenericReport',
        '--precheck-id',
        firstPrecheckId,
        '--input-json',
        modifiedInput,
      ],
      baseEnv
    );
    expect(staleAttempt.exitCode).toBe(1);
    expect(staleAttempt.stderr.error.code).toBe('PRECHECK_STALE_INPUT_CHANGED');
    expect(server.tasks).toHaveLength(0);

    // Re-run precheck with modified input -> fresh precheck_id allows task creation
    const secondPrecheck = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', modifiedInput],
      baseEnv
    );
    expect(secondPrecheck.exitCode).toBe(0);
    expect(secondPrecheck.stdout.data.precheck_id).not.toBe(firstPrecheckId);

    const createdTask = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'GenericReport',
        '--precheck-id',
        secondPrecheck.stdout.data.precheck_id,
        '--input-json',
        modifiedInput,
      ],
      baseEnv
    );
    expect(createdTask.exitCode).toBe(0);
    expect(server.tasks).toHaveLength(1);
    expect(createdTask.stdout.data.task_id).toBe(server.tasks[0].task_id);
  });
});

describe('Agent Hub skill & CLI packaging', () => {
  it('bundles workstation-task auto-inject skill for real task creation and exposes workstation-cli in Dockerfile', () => {
    const skillPath = path.resolve('docker/agent-hub/auto-inject/workstation-task/SKILL.md');
    expect(fs.existsSync(skillPath)).toBe(true);
    const skillContent = fs.readFileSync(skillPath, 'utf8');
    expect(skillContent).toContain('name: workstation-task');
    expect(skillContent).toContain('workstation-cli auth login');
    expect(skillContent).toContain('workstation-cli forms list');
    expect(skillContent).toContain('workstation-cli precheck');
    expect(skillContent).toContain('workstation-cli task create');
    expect(skillContent).not.toContain('draft create');

    const autoInjectDirs = fs
      .readdirSync(path.resolve('docker/agent-hub/auto-inject'), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && fs.existsSync(path.join('docker/agent-hub/auto-inject', entry.name, 'SKILL.md'))
      );
    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
    expect(dockerfile).toContain(
      `test "$(find auto-inject -mindepth 2 -maxdepth 2 -type f -name SKILL.md | wc -l)" -eq ${autoInjectDirs.length};`
    );
    expect(dockerfile).toContain('/usr/local/bin/workstation-cli');
    expect(dockerfile).toContain('ENV WORKSTATION_BASE_URL=https://newidea-workstation-dev.jova.bio');

    const compose = fs.readFileSync(path.resolve('aio_deploy/docker-compose.yaml'), 'utf8');
    expect(compose).toContain('WORKSTATION_BASE_URL=${WORKSTATION_BASE_URL:-https://newidea-workstation-dev.jova.bio}');
  });
});
