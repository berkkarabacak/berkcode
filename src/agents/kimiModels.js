// Kimi Code CLI saves the list of models at sign-in and "kimi acp" never asks for a newer one, so a new Kimi model
// would stay unknown until the next sign-in. Its own local server can update the list (it keeps the default model and
// every other setting): start it for a moment, on this computer only and with a one-time token, ask, and stop it.
// No prompt is sent, so this uses no subscription quota.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { killTree } from './processes.js';

const START_MS = 45_000;
const REQUEST_MS = 30_000;

/** How often the list is updated, and how soon to try again after a failure. */
export const MODELS_EVERY_MS = 6 * 60 * 60_000;
export const MODELS_RETRY_MS = 60 * 60_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** The first JSON line the server prints: its address and its one-time token. */
function whenReady(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('The Kimi server did not start in time.')), START_MS);
    const fail = (message) => { clearTimeout(timer); reject(new Error(message)); };
    child.once('error', (error) => fail(error.message));
    child.once('exit', (code) => fail(`The Kimi server stopped (code ${code}).`));
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const lines = output.split('\n');
      output = lines.pop();
      for (const line of lines) {
        let ready;
        try { ready = JSON.parse(line); } catch { continue; }
        if (!ready?.origin || !ready.token) continue;
        clearTimeout(timer);
        resolve(ready);
        return;
      }
    });
  });
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const ended = new Promise((resolve) => child.once('exit', resolve));
  if (process.platform === 'win32') killTree(child);
  else child.kill('SIGTERM');
  const timer = setTimeout(() => killTree(child), 3000);
  await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 8000).unref())]);
  clearTimeout(timer);
}

function savedModels(env) {
  try {
    const config = fs.readFileSync(path.join(env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code'), 'config.toml'), 'utf8');
    return (config.match(/^\[models\..+\]/gm) ?? []).sort().join('\n');
  } catch {
    return '';
  }
}

/** Update the saved model list of one Kimi home. Answers whether the list changed; throws when it could not. */
export async function updateKimiModels(cmd, { cwd, env }) {
  fs.mkdirSync(cwd, { recursive: true });
  const before = savedModels(env);
  const child = spawn(cmd.command, [...cmd.args, 'web', '--json', '--port', String(await freePort())], {
    cwd, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  try {
    const { origin, token } = await whenReady(child);
    if (new URL(origin).hostname !== '127.0.0.1') throw new Error('The Kimi server gave an unexpected address.');
    const response = await fetch(new URL('/api/v1/providers:refresh_oauth', origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    const reply = await response.json().catch(() => null);
    if (!response.ok || reply?.code !== 0) throw new Error(`Kimi did not update its model list (HTTP ${response.status}).`);
    if (reply.data?.failed?.length) throw new Error(`Kimi could not read its model list: ${reply.data.failed[0].reason ?? 'no reason given'}`);
    // The server may already have updated the list while it started; then it answers that nothing changed.
    return (reply.data?.changed?.length ?? 0) > 0 || savedModels(env) !== before;
  } finally {
    await stop(child);
  }
}
