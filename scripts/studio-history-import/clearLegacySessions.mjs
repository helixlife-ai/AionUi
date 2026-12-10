// Run on the appliance after reset authorization and before removing the CLI home.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

async function main() {
  const root = process.env.APP_STORAGE_DIR;
  const origin = process.env.HAPPY_SERVER_URL;
  if (!root || !path.isAbsolute(root)) throw new Error('An absolute APP_STORAGE_DIR is required');
  if (!['https://studio-server.newidea.pro', 'https://studio-server.newidea.bio'].includes(origin)) {
    throw new Error('Set HAPPY_SERVER_URL to the deployed Studio origin');
  }
  const file = path.join(root, 'studio/studio_cli/happy-coder/access.key');
  const { token } = JSON.parse(await readFile(file, 'utf8'));
  if (typeof token !== 'string' || !token.trim()) throw new Error('Missing Studio token');

  async function request(method, route) {
    const response = await fetch(new URL(route, origin), {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-store' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Studio ${method} failed with HTTP ${response.status}`);
    return response.json();
  }

  let deleted = 0;
  let previous = new Set();
  while (true) {
    const { sessions, hasNext } = await request('GET', '/v2/sessions?limit=200');
    if (!Array.isArray(sessions) || typeof hasNext !== 'boolean' || (!sessions.length && hasNext)) {
      throw new Error('Invalid Studio session list');
    }
    if (!sessions.length) {
      console.log(JSON.stringify({ success: true, deleted, remaining: 0 }));
      return;
    }
    const ids = sessions.map((session) => session?.id);
    if (ids.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || previous.has(id))) {
      throw new Error('Invalid session ID or deletion not reflected in list');
    }
    previous = new Set(ids);
    for (const id of previous) {
      const result = await request('DELETE', `/v1/sessions/${id}`);
      if (result?.success !== true) throw new Error('Studio did not confirm deletion');
      deleted++;
    }
  }
}

main().catch((error) => {
  // JSON parse errors may quote credential file contents. Keep those out of reset logs.
  console.error(error instanceof SyntaxError ? 'Invalid Studio JSON' : error.message);
  process.exitCode = 1;
});
