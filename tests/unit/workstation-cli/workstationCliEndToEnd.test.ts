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
    expect(server.tasks[2].form).toMatchObject({
      attachments: [{ upload_file_id: uploadRes.stdout.data.id, type: 'document' }],
    });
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

    // doctor still reports the default base_url even when no WORKSTATION_BASE_URL env is set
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

  it('lists tasks, reports TASK_NOT_FINISHED with progress before completion, and fetches Markdown + DOCX after completion', async () => {
    const server = await startMockWorkstationServer();
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-result-state-');

    const baseEnv = {
      WORKSTATION_BASE_URL: server.baseUrl,
      WORKSTATION_STATE_DIR: stateDir,
      AIONUI_SERIAL_NUMBER: 'SN-RESULT-01',
    };

    const inputJson = JSON.stringify({ title: '2026 研究综述', language: 'zh' });
    const precheck = await runWorkstationCli(
      ['precheck', '--task-kind', 'GenericReport', '--input-json', inputJson],
      baseEnv
    );
    expect(precheck.exitCode).toBe(0);

    const created = await runWorkstationCli(
      [
        'task',
        'create',
        '--task-kind',
        'GenericReport',
        '--precheck-id',
        precheck.stdout.data.precheck_id,
        '--input-json',
        inputJson,
      ],
      baseEnv
    );
    expect(created.exitCode).toBe(0);
    const taskId = created.stdout.data.task_id;

    // 1. task list shows the running task
    const listed = await runWorkstationCli(['task', 'list', '--kind', 'GenericReport', '--limit', '5'], baseEnv);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.data.count).toBe(1);
    expect(listed.stdout.data.tasks[0]).toMatchObject({
      task_id: taskId,
      name: '2026 研究综述',
      task_kind: 'GenericReport',
      status: 'running',
      running_rate: 45,
    });

    // 2. task result before completion returns TASK_NOT_FINISHED with enriched task progress
    const pendingResult = await runWorkstationCli(['task', 'result', '--task-id', taskId], baseEnv);
    expect(pendingResult.exitCode).toBe(1);
    expect(pendingResult.stderr.error.code).toBe('TASK_NOT_FINISHED');
    expect(pendingResult.stderr.error.details.task).toMatchObject({
      task_id: taskId,
      status: 'running',
      running_rate: 45,
      running_remaining: 180,
    });

    // 3. task result for non-existent task returns TASK_NOT_FOUND
    const missingResult = await runWorkstationCli(
      ['task', 'result', '--task-id', '00000000-0000-0000-0000-000000000000'],
      baseEnv
    );
    expect(missingResult.exitCode).toBe(1);
    expect(missingResult.stderr.error.code).toBe('TASK_NOT_FOUND');

    // 4. Complete the task and fetch inline Markdown (without --output)
    server.completeTask(taskId, {
      text: '# 2026 研究综述\n\n这里是完整的 Markdown 正文。',
      reference: ['[1] Smith et al. 2025', '[2] Chen et al. 2026'],
      files: [{ variable: 'report', filename: 'summary.pdf', url: 'https://oss.example/summary.pdf' }],
    });

    const inlineResult = await runWorkstationCli(['task', 'result', '--task-id', taskId], baseEnv);
    expect(inlineResult.exitCode).toBe(0);
    expect(inlineResult.stdout.data.status).toBe('finished');
    expect(inlineResult.stdout.data.reference_count).toBe(2);
    expect(inlineResult.stdout.data.markdown).toContain('# 2026 研究综述');
    expect(inlineResult.stdout.data.markdown).toContain('## 参考文献');
    expect(inlineResult.stdout.data.markdown).toContain('[2] Chen et al. 2026');
    expect(inlineResult.stdout.data.files).toHaveLength(1);

    // 5. Save Markdown to --output and export DOCX via --export-docx
    const outDir = makeTempDir('ws-cli-result-out-');
    const mdPath = path.join(outDir, 'nested', 'report.md');
    const docxPath = path.join(outDir, 'nested', 'report.docx');
    const savedResult = await runWorkstationCli(
      ['task', 'result', '--task-id', taskId, '--output', mdPath, '--export-docx', docxPath],
      baseEnv
    );
    expect(savedResult.exitCode).toBe(0);
    expect(savedResult.stdout.data.output_path).toBe(mdPath);
    expect(savedResult.stdout.data.markdown).toBeUndefined();
    expect(savedResult.stdout.data.markdown_preview).toContain('# 2026 研究综述');
    expect(savedResult.stdout.data.docx_export).toMatchObject({
      output_path: docxPath,
    });
    expect(fs.readFileSync(mdPath, 'utf8')).toContain('## 参考文献\n[1] Smith et al. 2025\n[2] Chen et al. 2026');
    expect(fs.readFileSync(docxPath).toString('utf8')).toContain('mock-docx-content');
  });

  it('skips precheck for PPT tasks and creates directly via POST /api/v1/writing after local schema validation', async () => {
    const pptTaskType = {
      task_kind: 'PPT',
      label: { zh_Hans: 'PPT 生成', en_US: 'PPT Generation' },
      order: 1,
      disable: false,
      cooldown_seconds: 0,
      enable_batch_download: false,
      form: {
        body: [
          {
            variable: 'File',
            label: { zh_Hans: '参考文档', en_US: 'Source Document' },
            type: 'upload',
            required: true,
            max_length: 1,
            support_types: ['.pdf', '.docx'],
            ifs: [],
            hidden: false,
            disable: false,
          },
        ],
        ifs: {},
      },
      precheck_options: null,
    };

    const server = await startMockWorkstationServer({ taskTypes: [pptTaskType] });
    cleanups.push(() => server.close());
    const stateDir = makeTempDir('ws-cli-ppt-state-');
    const fixtureDir = makeTempDir('ws-cli-ppt-files-');
    const sampleFile = path.join(fixtureDir, 'deck-source.pdf');
    fs.writeFileSync(sampleFile, '%PDF-1.4 mock ppt source');

    const baseEnv = {
      WORKSTATION_BASE_URL: server.baseUrl,
      WORKSTATION_STATE_DIR: stateDir,
      AIONUI_SERIAL_NUMBER: 'SN-PPT-01',
    };

    // 1. forms list & forms inspect advertise requires_precheck: false for PPT
    const listRes = await runWorkstationCli(['forms', 'list'], baseEnv);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout.data.forms[0]).toMatchObject({
      task_kind: 'PPT',
      requires_precheck: false,
    });

    const inspectRes = await runWorkstationCli(['forms', 'inspect', '--task-kind', 'PPT'], baseEnv);
    expect(inspectRes.exitCode).toBe(0);
    expect(inspectRes.stdout.data.requires_precheck).toBe(false);

    // 2. Upload file and confirm calling precheck on PPT is rejected without calling remote precheck
    const uploadRes = await runWorkstationCli(['files', 'upload', '--file', sampleFile], baseEnv);
    expect(uploadRes.exitCode).toBe(0);
    const validInput = JSON.stringify({ File: [uploadRes.stdout.data] });

    const precheckRes = await runWorkstationCli(
      ['precheck', '--task-kind', 'PPT', '--input-json', validInput],
      baseEnv
    );
    expect(precheckRes.exitCode).toBe(1);
    expect(precheckRes.stderr.error.code).toBe('PRECHECK_NOT_SUPPORTED');
    expect(server.requests.filter((r) => r.path === '/api/v1/writing/precheck')).toHaveLength(0);

    // 3. Direct task create still enforces local schema validation
    const invalidCreate = await runWorkstationCli(
      ['task', 'create', '--task-kind', 'PPT', '--input-json', JSON.stringify({})],
      baseEnv
    );
    expect(invalidCreate.exitCode).toBe(1);
    expect(invalidCreate.stderr.error.code).toBe('SCHEMA_VALIDATION_FAILED');
    expect(server.tasks).toHaveLength(0);

    // 4. Direct task create without --precheck-id succeeds and never hits remote precheck
    const created = await runWorkstationCli(
      ['task', 'create', '--task-kind', 'PPT', '--input-json', validInput],
      baseEnv
    );
    expect(created.exitCode).toBe(0);
    expect(created.stdout.data).toMatchObject({
      task_kind: 'PPT',
      precheck_id: null,
      endpoint: '/api/v1/writing',
    });
    expect(created.stdout.data.task_id).toBeTruthy();
    expect(server.tasks).toHaveLength(1);
    expect(server.tasks[0].form).toEqual({
      File: [{ upload_file_id: uploadRes.stdout.data.id, type: 'document' }],
    });
    expect(server.requests.filter((r) => r.path === '/api/v1/writing/precheck')).toHaveLength(0);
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
    expect(skillContent).toContain('--task-kind PPT');
    expect(skillContent).toContain('workstation-cli task list');
    expect(skillContent).toContain('workstation-cli task result');
    expect(skillContent).toContain('[AIONUI_CHANNEL_SEND]');
    expect(skillContent).toContain('config cron jobs delete');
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
    expect(dockerfile).not.toContain('ENV WORKSTATION_BASE_URL=');

    const compose = fs.readFileSync(path.resolve('aio_deploy/docker-compose.yaml'), 'utf8');
    expect(compose).toContain('WORKSTATION_BASE_URL=${WORKSTATION_BASE_URL:-https://workstation.newidea.pro}');
  });
});
