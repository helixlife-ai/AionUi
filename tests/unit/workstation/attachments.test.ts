/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AttachmentBoundaryError,
  ensureSafeDownloadDir,
  resolveSafeDeliverablePath,
  validateUploadFiles,
} from '../../../docker/agent-hub/auto-inject/workstation-draft/scripts/attachments.mjs';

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

describe('workstation-cli attachment upload boundaries', () => {
  it('accepts valid workspace files and computes SHA-256 and MIME metadata', async () => {
    const workspace = makeTempDir('ws-upload-ok-');
    const pdfPath = path.join(workspace, 'brief.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4 sample payload');

    const result = await validateUploadFiles([pdfPath], { cwd: workspace, env: {} });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      name: 'brief.pdf',
      mime_type: 'application/pdf',
      size_bytes: Buffer.byteLength('%PDF-1.4 sample payload'),
    });
    expect(result[0].sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects files outside the allowed workspace root', async () => {
    const workspace = makeTempDir('ws-root-');
    const outside = makeTempDir('ws-outside-');
    const outsideFile = path.join(outside, 'notes.md');
    fs.writeFileSync(outsideFile, 'outside workspace');

    await expect(validateUploadFiles([outsideFile], { cwd: workspace, fsRoot: null, env: {} })).rejects.toMatchObject({
      name: 'AttachmentBoundaryError',
      code: 'ATTACHMENT_OUTSIDE_WORKSPACE',
    });
  });

  it('blocks symlink escapes pointing outside the workspace', async () => {
    const workspace = makeTempDir('ws-symlink-');
    const outside = makeTempDir('ws-target-');
    const targetFile = path.join(outside, 'leak.txt');
    fs.writeFileSync(targetFile, 'secret data');
    const linkPath = path.join(workspace, 'harmless.txt');
    fs.symlinkSync(targetFile, linkPath);

    await expect(validateUploadFiles([linkPath], { cwd: workspace, fsRoot: null, env: {} })).rejects.toMatchObject({
      code: 'ATTACHMENT_OUTSIDE_WORKSPACE',
    });
  });

  it('blocks sensitive filenames such as .env, keys, and databases even inside workspace', async () => {
    const workspace = makeTempDir('ws-sensitive-');
    const envFile = path.join(workspace, '.env');
    const credFile = path.join(workspace, 'my-credentials.json');
    fs.writeFileSync(envFile, 'TOKEN=123');
    fs.writeFileSync(credFile, '{"key":"secret"}');

    await expect(validateUploadFiles([envFile], { cwd: workspace, env: {} })).rejects.toMatchObject({
      code: 'ATTACHMENT_SENSITIVE_FILE',
    });
    await expect(validateUploadFiles([credFile], { cwd: workspace, env: {} })).rejects.toMatchObject({
      code: 'ATTACHMENT_SENSITIVE_FILE',
    });
  });

  it('rejects directories and disallowed executable or archive extensions', async () => {
    const workspace = makeTempDir('ws-types-');
    const subDir = path.join(workspace, 'nested');
    const scriptFile = path.join(workspace, 'run.sh');
    fs.mkdirSync(subDir);
    fs.writeFileSync(scriptFile, '#!/bin/sh\necho hi\n');

    await expect(validateUploadFiles([subDir], { cwd: workspace, env: {} })).rejects.toMatchObject({
      code: 'ATTACHMENT_NOT_A_FILE',
    });
    await expect(validateUploadFiles([scriptFile], { cwd: workspace, env: {} })).rejects.toMatchObject({
      code: 'ATTACHMENT_TYPE_NOT_ALLOWED',
    });
  });

  it('enforces empty-file, per-file size, total size, and max-count limits', async () => {
    const workspace = makeTempDir('ws-limits-');
    const emptyFile = path.join(workspace, 'empty.txt');
    const bigFile = path.join(workspace, 'big.txt');
    const a = path.join(workspace, 'a.txt');
    const b = path.join(workspace, 'b.txt');
    const c = path.join(workspace, 'c.txt');
    fs.writeFileSync(emptyFile, '');
    fs.writeFileSync(bigFile, 'x'.repeat(200));
    fs.writeFileSync(a, 'a'.repeat(80));
    fs.writeFileSync(b, 'b'.repeat(80));
    fs.writeFileSync(c, 'c'.repeat(10));

    await expect(validateUploadFiles([emptyFile], { cwd: workspace, env: {} })).rejects.toMatchObject({
      code: 'ATTACHMENT_EMPTY',
    });
    await expect(
      validateUploadFiles([bigFile], { cwd: workspace, env: { WORKSTATION_MAX_FILE_BYTES: '100' } })
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    await expect(
      validateUploadFiles([a, b], { cwd: workspace, env: { WORKSTATION_MAX_TOTAL_BYTES: '120' } })
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOTAL_SIZE_EXCEEDED' });
    await expect(
      validateUploadFiles([a, b, c], { cwd: workspace, env: { WORKSTATION_MAX_ATTACHMENTS: '2' } })
    ).rejects.toMatchObject({ code: 'ATTACHMENT_COUNT_EXCEEDED' });
  });
});

describe('workstation-cli deliverable download boundaries', () => {
  it('sanitizes remote deliverable filenames and rejects disallowed extensions', () => {
    const workspace = makeTempDir('ws-dl-');
    const safeDir = ensureSafeDownloadDir(path.join(workspace, 'outputs', 'draft-1'), { cwd: workspace, env: {} });

    const pdf = resolveSafeDeliverablePath(safeDir, '../../final-report.pdf', { env: {} });
    expect(pdf.fileName).toBe('final-report.pdf');
    expect(path.dirname(pdf.localPath)).toBe(safeDir);
    expect(pdf.format).toBe('pdf');

    const docx = resolveSafeDeliverablePath(safeDir, 'summary.docx', { env: {} });
    expect(docx.format).toBe('docx');

    expect(() => resolveSafeDeliverablePath(safeDir, 'malware.exe', { env: {} })).toThrow(AttachmentBoundaryError);
  });

  it('rejects download directories outside allowed workspace roots', () => {
    const workspace = makeTempDir('ws-dl-root-');
    const outside = makeTempDir('ws-dl-outside-');

    expect(() => ensureSafeDownloadDir(path.join(outside, 'drop'), { cwd: workspace, fsRoot: null, env: {} })).toThrow(
      AttachmentBoundaryError
    );
  });
});
