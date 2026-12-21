/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDraft,
  getTaskStatus,
  loginDraftScope,
} from '../../../docker/agent-hub/auto-inject/workstation-draft/scripts/client.mjs';

const CLI_PATH = path.resolve(
  process.cwd(),
  'docker/agent-hub/auto-inject/workstation-draft/scripts/workstation-cli.mjs'
);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('workstation-cli client', () => {
  it('authenticates via /api/v1/auth/login/sso with timestamped st and scope=draft', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok', data: { access_token: 'jwt-draft-token' } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-logid': 'log-auth-1' },
      })
    );

    const result = await loginDraftScope({
      baseUrl: 'https://workstation.example.com/',
      serialNumber: 'SN-TEST-001',
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowMs: () => 1700000000000,
    });

    expect(result.token).toBe('jwt-draft-token');
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(calledUrl);
    expect(parsed.pathname).toBe('/api/v1/auth/login/sso');
    expect(parsed.searchParams.get('scope')).toBe('draft');
    expect(Buffer.from(parsed.searchParams.get('st') || '', 'base64').toString('utf8')).toBe(
      'SN-TEST-001|1700000000000'
    );
    expect(init.method).toBe('POST');
  });

  it('treats Workstation HTTP 200 business errors as failures and preserves X-Logid', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'error', code: 40102, msg: 'Timestamp expired', data: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Logid': 'log-err-42' },
      })
    );

    await expect(
      loginDraftScope({
        baseUrl: 'https://workstation.example.com',
        serialNumber: 'SN-TEST-001',
        fetchImpl: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({
      code: '40102',
      message: 'Timestamp expired',
      logId: 'log-err-42',
    });
  });

  it('creates a draft with Idempotency-Key and uploads validated workspace attachments', async () => {
    const workspace = makeTempDir('ws-create-');
    const notePath = path.join(workspace, 'outline.md');
    fs.writeFileSync(notePath, '# Outline\nKey points');

    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method || 'GET', headers });

      if (url.includes('/api/v1/auth/login/sso')) {
        return new Response(JSON.stringify({ data: { access_token: 'tok-draft' } }), { status: 200 });
      }
      if (url.endsWith('/api/v1/writing/drafts')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: {
              draft_id: 'draft_99',
              status: 'DRAFT',
              title: 'Quarterly Draft',
              summary: 'Ready for review',
            },
          }),
          { status: 200, headers: { 'x-logid': 'log-create-99' } }
        );
      }
      if (url.endsWith('/api/v1/writing/drafts/draft_99/attachments')) {
        return new Response(JSON.stringify({ status: 'ok', data: { file_id: 'att_1' } }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const envelope = await createDraft({
      baseUrl: 'https://workstation.example.com',
      serialNumber: 'SN-123',
      title: 'Quarterly Draft',
      summary: 'Ready for review',
      files: [notePath],
      idempotencyKey: 'idem-001',
      cwd: workspace,
      env: {},
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(envelope.__aion_workstation_task__).toBe(1);
    expect(envelope.status).toBe('created');
    expect(envelope.draft_id).toBe('draft_99');
    expect(envelope.attachments).toHaveLength(1);
    expect(calls[1].headers.get('idempotency-key')).toBe('idem-001');
    expect(calls[1].headers.get('authorization')).toBe('Bearer tok-draft');
    expect(calls[2].url).toContain('/draft_99/attachments');
  });

  it('downloads completed PDF and Word deliverables locally and strips Bearer auth on cross-origin URLs', async () => {
    const workspace = makeTempDir('ws-status-');
    const authHeadersSeen: Record<string, string | null> = {};

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      authHeadersSeen[url] = headers.get('authorization');

      if (url.includes('/api/v1/auth/login/sso')) {
        return new Response(JSON.stringify({ data: { access_token: 'tok-secret' } }), { status: 200 });
      }
      if (url.endsWith('/api/v1/writing/drafts/draft_done')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            data: {
              draft_id: 'draft_done',
              status: 'COMPLETED',
              title: 'Final Package',
              summary: 'Report and document generated.',
              deliverables: [
                {
                  id: 'del_pdf',
                  name: 'report.pdf',
                  download_url: '/api/v1/files/report.pdf',
                  preview_excerpt: 'Executive summary page 1',
                },
                {
                  id: 'del_docx',
                  name: 'report.docx',
                  download_url: 'https://cdn.other-origin.example/report.docx?sig=abc',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url === 'https://workstation.example.com/api/v1/files/report.pdf') {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      if (url === 'https://cdn.other-origin.example/report.docx?sig=abc') {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
          status: 200,
          headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const envelope = await getTaskStatus({
      baseUrl: 'https://workstation.example.com',
      serialNumber: 'SN-123',
      draftId: 'draft_done',
      cwd: workspace,
      env: {},
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(envelope.status).toBe('completed');
    expect(envelope.deliverables).toHaveLength(2);
    expect(envelope.deliverables[0].local_path).toBe(
      path.join(fs.realpathSync(workspace), 'workstation-outputs', 'draft_done', 'report.pdf')
    );
    expect(fs.existsSync(envelope.deliverables[0].local_path!)).toBe(true);
    expect(fs.existsSync(envelope.deliverables[1].local_path!)).toBe(true);
    expect(authHeadersSeen['https://workstation.example.com/api/v1/files/report.pdf']).toBe('Bearer tok-secret');
    expect(authHeadersSeen['https://cdn.other-origin.example/report.docx?sig=abc']).toBeNull();
  });

  it('executes as a standalone CLI subprocess and emits structured JSON envelopes on both success and failure', async () => {
    const workspace = makeTempDir('ws-cli-e2e-');
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/auth/login/sso')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', data: { access_token: 'tok-e2e' } }));
        return;
      }
      if (req.url === '/api/v1/writing/drafts' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-logid': 'log-e2e-1' });
        res.end(
          JSON.stringify({
            status: 'ok',
            data: { draft_id: 'draft_e2e_1', status: 'DRAFT', title: 'CLI Subprocess Draft' },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'create-draft', '--title', 'CLI Subprocess Draft', '--base-url', `http://127.0.0.1:${port}`],
        {
          cwd: workspace,
          env: { ...process.env, AIONUI_SERIAL_NUMBER: 'SN-SUBPROCESS-99' },
          encoding: 'utf8',
        }
      );

      const okEnvelope = JSON.parse(stdout.trim());
      expect(okEnvelope.__aion_workstation_task__).toBe(1);
      expect(okEnvelope.status).toBe('created');
      expect(okEnvelope.draft_id).toBe('draft_e2e_1');
      expect(stdout).not.toContain('SN-SUBPROCESS-99');
      expect(stdout).not.toContain('tok-e2e');

      // Failure path: missing serial number still emits a parseable failed envelope.
      let failedStdout = '';
      try {
        await execFileAsync(process.execPath, [CLI_PATH, 'create-draft', '--title', 'No Auth'], {
          cwd: workspace,
          env: { PATH: process.env.PATH || '' },
          encoding: 'utf8',
        });
      } catch (err) {
        failedStdout = (err as { stdout?: string }).stdout || '';
      }
      const errEnvelope = JSON.parse(failedStdout.trim());
      expect(errEnvelope.__aion_workstation_task__).toBe(1);
      expect(errEnvelope.status).toBe('failed');
      expect(errEnvelope.error.code).toBe('MISSING_SERIAL_NUMBER');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
