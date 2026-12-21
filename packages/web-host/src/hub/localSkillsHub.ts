/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Prepares the local Agent Hub builtin-skills hub and CLI PATH shim for
 * `bun run webui` / `bun run dev:webui`, matching the Docker container layout
 * so fork-owned `auto-inject` skills (such as `workstation-task`) are loaded
 * with `source: 'builtin'` and `is_auto_inject: true` and auto-selected on the
 * Guid page without manual skill import or `/usr/local/bin` symlinks.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type PrepareLocalAgentHubSkillsOptions = {
  repoRoot: string;
  workDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extractOfficialArchive?: boolean;
};

export type PrepareLocalAgentHubSkillsResult = {
  skillsHubDir: string | null;
  binDir: string | null;
};

function syncDirectory(srcDir: string, destDir: string): void {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true, dereference: true });
}

function ensureOfficialArchiveExtracted(tarPath: string, hubDir: string, stampPath: string): void {
  if (!fs.existsSync(tarPath)) return;
  const stat = fs.statSync(tarPath);
  const expectedStamp = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  const existingStamp = fs.existsSync(stampPath) ? fs.readFileSync(stampPath, 'utf8').trim() : '';
  if (existingStamp === expectedStamp && fs.existsSync(hubDir)) {
    return;
  }

  fs.mkdirSync(hubDir, { recursive: true });
  try {
    execFileSync('tar', ['-xJf', tarPath, '-C', hubDir], { stdio: 'ignore', timeout: 30_000 });
    fs.writeFileSync(stampPath, `${expectedStamp}\n`, 'utf8');
  } catch {
    // Best-effort: hosts without xz-capable tar still get all fork-owned auto-inject skills.
  }
}

function installWorkstationCliShim(
  cliScriptPath: string,
  binDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string | null {
  if (!fs.existsSync(cliScriptPath)) return null;
  fs.mkdirSync(binDir, { recursive: true });

  if (platform === 'win32') {
    const cmdPath = path.join(binDir, 'workstation-cli.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\nnode "${cliScriptPath}" %*\r\n`, 'utf8');
  } else {
    const binPath = path.join(binDir, 'workstation-cli');
    const escapedPath = cliScriptPath.replace(/'/g, `'\\''`);
    fs.writeFileSync(binPath, `#!/bin/sh\nexec node '${escapedPath}' "$@"\n`, { mode: 0o755 });
    fs.chmodSync(binPath, 0o755);
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  const currentPath = env.PATH || '';
  const segments = currentPath ? currentPath.split(delimiter) : [];
  if (!segments.includes(binDir)) {
    env.PATH = currentPath ? `${binDir}${delimiter}${currentPath}` : binDir;
  }
  return binDir;
}

/**
 * Materializes `{workDir}/dev-builtin-skills-hub` (when `AIONUI_BUILTIN_SKILLS_PATH`
 * is unset) and `{workDir}/dev-bin/workstation-cli` (prepended to `PATH`).
 */
export function prepareLocalAgentHubSkills(
  options: PrepareLocalAgentHubSkillsOptions
): PrepareLocalAgentHubSkillsResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const agentHubDir = path.join(options.repoRoot, 'docker', 'agent-hub');
  const autoInjectSrc = path.join(agentHubDir, 'auto-inject');
  if (!fs.existsSync(autoInjectSrc)) {
    return { skillsHubDir: null, binDir: null };
  }

  const cliScriptPath = path.join(autoInjectSrc, 'workstation-task', 'cli', 'workstation-cli.mjs');
  const binDir = installWorkstationCliShim(cliScriptPath, path.join(options.workDir, 'dev-bin'), env, platform);

  const existingHubPath = (env.AIONUI_BUILTIN_SKILLS_PATH || '').trim();
  if (existingHubPath) {
    return { skillsHubDir: existingHubPath, binDir };
  }

  const hubDir = path.join(options.workDir, 'dev-builtin-skills-hub');
  const stampPath = path.join(options.workDir, '.dev-builtin-skills-hub.stamp');
  fs.mkdirSync(hubDir, { recursive: true });

  if (options.extractOfficialArchive !== false) {
    ensureOfficialArchiveExtracted(path.join(agentHubDir, 'official-skills.tar.xz'), hubDir, stampPath);
  }

  syncDirectory(autoInjectSrc, path.join(hubDir, 'auto-inject'));

  const channelSkillSrc = path.join(agentHubDir, 'channel-file-send');
  if (fs.existsSync(channelSkillSrc)) {
    syncDirectory(channelSkillSrc, path.join(hubDir, 'channel-file-send'));
  }

  env.AIONUI_BUILTIN_SKILLS_PATH = hubDir;
  return { skillsHubDir: hubDir, binDir };
}
