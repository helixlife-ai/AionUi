import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareLocalAgentHubSkills } from './localSkillsHub.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('prepareLocalAgentHubSkills', () => {
  it('materializes auto-inject skills into AIONUI_BUILTIN_SKILLS_PATH and installs an executable workstation-cli PATH shim', () => {
    const repoRoot = path.resolve(process.cwd());
    const workDir = mkTempDir('local-skills-hub-');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH || '' };

    const result = prepareLocalAgentHubSkills({
      repoRoot,
      workDir,
      env,
      extractOfficialArchive: false,
    });

    expect(result.skillsHubDir).toBe(path.join(workDir, 'dev-builtin-skills-hub'));
    expect(env.AIONUI_BUILTIN_SKILLS_PATH).toBe(result.skillsHubDir);
    expect(fs.existsSync(path.join(result.skillsHubDir!, 'auto-inject', 'workstation-task', 'SKILL.md'))).toBe(true);
    expect(result.binDir).toBe(path.join(workDir, 'dev-bin'));
    expect((env.PATH || '').split(path.delimiter)[0]).toBe(result.binDir);

    if (process.platform !== 'win32') {
      const versionOutput = execFileSync(path.join(result.binDir!, 'workstation-cli'), ['--version'], {
        encoding: 'utf8',
      });
      expect(JSON.parse(versionOutput)).toMatchObject({ ok: true, command: 'version' });
    }
  });

  it('preserves an explicit AIONUI_BUILTIN_SKILLS_PATH override without overwriting it', () => {
    const repoRoot = path.resolve(process.cwd());
    const workDir = mkTempDir('local-skills-override-');
    const env: NodeJS.ProcessEnv = {
      AIONUI_BUILTIN_SKILLS_PATH: '/custom/skills/hub',
      PATH: '/usr/bin',
    };

    const result = prepareLocalAgentHubSkills({
      repoRoot,
      workDir,
      env,
      extractOfficialArchive: false,
    });

    expect(result.skillsHubDir).toBe('/custom/skills/hub');
    expect(env.AIONUI_BUILTIN_SKILLS_PATH).toBe('/custom/skills/hub');
    expect(fs.existsSync(path.join(workDir, 'dev-builtin-skills-hub'))).toBe(false);
  });

  it('returns null paths when the repository has no docker/agent-hub/auto-inject directory', () => {
    const emptyRepo = mkTempDir('empty-repo-');
    const workDir = mkTempDir('empty-work-');
    const env: NodeJS.ProcessEnv = {};

    const result = prepareLocalAgentHubSkills({
      repoRoot: emptyRepo,
      workDir,
      env,
    });

    expect(result).toEqual({ skillsHubDir: null, binDir: null });
    expect(env.AIONUI_BUILTIN_SKILLS_PATH).toBeUndefined();
  });
});
