/**
 * Robust OfficeCLI installer for the Agent Hub image.
 *
 * The vendor's own install.sh downloads with `curl`. On some networks the
 * OfficeCLI mirror (d.officecli.ai) resets curl's TLS handshake — the download
 * path fails with `error:0A000126:SSL routines::unexpected eof while reading`
 * while Node's fetch to the exact same URL succeeds. This script keeps the
 * same mirror-first / GitHub-fallback policy and SHA-256 verification as the
 * vendor script, but downloads through Node so the build is not tied to the
 * broken curl TLS stack.
 *
 * Usage: node install-officecli.mjs <dest-path>
 */

import { createHash } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const REPO = 'iOfficeAI/OfficeCLI';
const MIRROR_BASE = 'https://d.officecli.ai';
const GITHUB_BASE = `https://github.com/${REPO}`;

const destPath = process.argv[2];
if (!destPath) {
  console.error('usage: install-officecli.mjs <dest-path>');
  process.exit(2);
}

const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const ASSET = `officecli-linux-${arch}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, { attempts = 3, timeoutMs = 120000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(2000 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error(`fetch failed: ${url}`);
}

/** Mirror first, GitHub as the safety net. */
async function download(pathSuffix) {
  const errors = [];
  for (const base of [MIRROR_BASE, GITHUB_BASE]) {
    try {
      return await fetchWithRetry(`${base}${pathSuffix}`);
    } catch (error) {
      errors.push(`${base}${pathSuffix}: ${error.message}`);
    }
  }
  throw new Error(`all sources failed:\n  ${errors.join('\n  ')}`);
}

/** Resolve the immutable versioned tag so a release never mismatches its checksums. */
async function resolveVersion() {
  const res = await fetch(`${GITHUB_BASE}/releases/latest`, { redirect: 'manual' });
  const location = res.headers.get('location') ?? '';
  const match = /\/releases\/tag\/(v[^/]+)$/.exec(location);
  return match ? match[1] : null;
}

const version = await resolveVersion();
if (!version) throw new Error('could not resolve the latest OfficeCLI release tag');
console.log(`Installing OfficeCLI ${version} (${ASSET})`);

const binary = await download(`/releases/download/${version}/${ASSET}`);
const sums = await download(`/releases/download/${version}/SHA256SUMS`);

// Match the exact filename column (field 2), never a substring — one asset
// name can prefix another.
const expected = sums
  .toString('utf8')
  .split('\n')
  .map((line) => line.trim().split(/\s+/))
  .find((cols) => cols[1] === ASSET)?.[0];
if (!expected) throw new Error(`SHA256SUMS has no entry for ${ASSET}`);

const actual = createHash('sha256').update(binary).digest('hex');
if (actual !== expected) {
  throw new Error(`checksum mismatch for ${ASSET}: expected ${expected}, got ${actual}`);
}

writeFileSync(destPath, binary);
chmodSync(destPath, 0o755);

console.log(execFileSync(destPath, ['--version'], { encoding: 'utf8' }).trim());
