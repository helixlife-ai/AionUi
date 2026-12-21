import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { prepareAioncore, resolveBackendRepo } = require('../../../packages/shared-scripts/src/prepare-aioncore');

describe('prepare-aioncore backend repo override', () => {
  const withEnv = (value: string | undefined, fn: () => void) => {
    const previous = process.env.AIONUI_BACKEND_REPO;
    if (value === undefined) delete process.env.AIONUI_BACKEND_REPO;
    else process.env.AIONUI_BACKEND_REPO = value;
    try {
      fn();
    } finally {
      if (previous === undefined) delete process.env.AIONUI_BACKEND_REPO;
      else process.env.AIONUI_BACKEND_REPO = previous;
    }
  };

  it('defaults to the helixlife-ai/AionCore fork repo', () => {
    withEnv(undefined, () => {
      expect(resolveBackendRepo()).toEqual({ owner: 'helixlife-ai', repo: 'AionCore' });
    });
  });

  it('honors an explicit AIONUI_BACKEND_REPO override', () => {
    withEnv('helixlife-ai/AionCore', () => {
      expect(resolveBackendRepo()).toEqual({ owner: 'helixlife-ai', repo: 'AionCore' });
    });
  });

  it('trims whitespace around the owner/repo pair', () => {
    withEnv('  helixlife-ai/AionCore  ', () => {
      expect(resolveBackendRepo()).toEqual({ owner: 'helixlife-ai', repo: 'AionCore' });
    });
  });

  it('falls back to the default repo when the value is not owner/repo', () => {
    withEnv('not-a-repo', () => {
      expect(resolveBackendRepo()).toEqual({ owner: 'helixlife-ai', repo: 'AionCore' });
    });
    withEnv('a/b/c', () => {
      expect(resolveBackendRepo()).toEqual({ owner: 'helixlife-ai', repo: 'AionCore' });
    });
  });
});

describe('prepare-aioncore local bundle input', () => {
  it('hard fails local bundle input that lacks managed-resources manifest', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aionui-local-bundle-'));
    const projectRoot = join(tmp, 'project');
    const localBundle = join(tmp, 'bundle');
    mkdirSync(join(localBundle, 'managed-resources'), { recursive: true });
    writeFileSync(join(localBundle, 'aioncore.exe'), '');

    const previous = process.env.AIONUI_BACKEND_LOCAL_BUNDLE_DIR;
    process.env.AIONUI_BACKEND_LOCAL_BUNDLE_DIR = localBundle;
    try {
      expect(() =>
        prepareAioncore({
          projectRoot,
          platform: 'win32',
          arch: 'x64',
          version: 'v0.1.46',
        })
      ).toThrow(/managed-resources\/manifest\.json/);
    } finally {
      if (previous === undefined) delete process.env.AIONUI_BACKEND_LOCAL_BUNDLE_DIR;
      else process.env.AIONUI_BACKEND_LOCAL_BUNDLE_DIR = previous;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
