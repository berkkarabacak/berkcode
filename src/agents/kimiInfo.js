// Finds Kimi Code CLI and checks it is ready (installed, logged in, which models it offers).
// The check opens a session without sending a prompt, so it does not use any subscription quota.
import { checkFailure } from './checkFailure.js';
import { newestModel, newestNumbered } from './newestModel.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR } from '../paths.js';
import { JsonRpcConnection } from './jsonrpc.js';
import { killTree } from './processes.js';
import { statusCache } from './statusCache.js';
import { MODELS_EVERY_MS, MODELS_RETRY_MS, updateKimiModels } from './kimiModels.js';

const execFileAsync = promisify(execFile);

export const ACP_CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };

/** How to start Kimi Code CLI. RUNNER_KIMI_COMMAND (a JSON array) overrides it, which the tests use. */
export function kimiCommand() {
  if (process.env.RUNNER_KIMI_COMMAND) {
    const [command, ...args] = JSON.parse(process.env.RUNNER_KIMI_COMMAND);
    return { command, args };
  }
  const exe = process.platform === 'win32' ? 'kimi.exe' : 'kimi';
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir.replace(/^"(.*)"$/, '$1'), exe);
    if (fs.existsSync(candidate)) return { command: candidate, args: [] };
  }
  const fallback = path.join(os.homedir(), '.kimi-code', 'bin', exe);
  return fs.existsSync(fallback) ? { command: fallback, args: [] } : null;
}

/**
 * The desktop installation window and the older setup route's terminal sign-in.
 */
export function kimiSetupScript(action, kimiPath = null) {
  const lines = ["$kimi = Join-Path $env:USERPROFILE '.kimi-code\\bin\\kimi.exe'"];
  if (kimiPath) lines.push(`$kimi = '${kimiPath.replace(/'/g, "''")}'`);
  if (action === 'install') {
    lines.push(
      "Write-Host 'Installing Kimi Code CLI with the official installer from code.kimi.com ...' -ForegroundColor Cyan",
      // A separate process, because the installer ends with "exit", which would close this window.
      'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://code.kimi.com/kimi-code/install.ps1 | iex"',
      "if ($LASTEXITCODE -eq 0) { Write-Host 'Finished. Press Check again and Sign in in Settings → Kimi.' -ForegroundColor Green }"
    );
    return lines.join('\n');
  }
  lines.push(
    'if (Test-Path $kimi) {',
    "  Write-Host ''",
    "  Write-Host 'Log in with your Kimi account: open the web page shown below (it may open by itself) and confirm the code.' -ForegroundColor Cyan",
    '  & $kimi login',
    "  Write-Host ''",
    "  Write-Host 'Finished. Close this window and press \"Check again\" in the app (Settings, Kimi Code CLI).' -ForegroundColor Green",
    '} else {',
    "  Write-Host ''",
    "  Write-Host 'Kimi Code CLI is not installed. Check the internet connection, then press \"Install Kimi Code CLI\" in the app again.' -ForegroundColor Red",
    '}'
  );
  return lines.join('\n');
}

/**
 * Kimi's own default, "kimi-for-coding", is an older model (K2.8) without a version number, so the newest rule could
 * never move past it. Start from Kimi's newest numbered model instead (today "k3.1-pro"); a numbered default keeps
 * the usual rule.
 */
export function pickKimiModel(available, current) {
  const numbered = /\d/.test(String(current ?? '').slice(String(current ?? '').lastIndexOf('/') + 1));
  const provider = current?.includes('/') ? current.slice(0, current.lastIndexOf('/') + 1) : '';
  const start = numbered ? current : newestNumbered(available, provider) ?? current;
  return newestModel(available, start);
}

export function modelOptionsFrom(configOptions) {
  const option = (configOptions ?? []).find((o) => o.id === 'model');
  return (option?.options ?? [])
    .map((v) => ({ id: v.value ?? v.id, name: v.name ?? v.label ?? v.value ?? v.id }))
    .filter((m) => m.id);
}

export function currentOptionValue(configOptions, id) {
  return (configOptions ?? []).find((o) => o.id === id)?.currentValue ?? null;
}

export function isAuthError(err) {
  return err?.code === -32000 || /auth(entication)? required|not logged in|no credential/i.test(String(err?.message ?? ''));
}

export { killTree };

export function kimiEnv(home) {
  if (!home) return { ...process.env, KIMI_CODE_NO_AUTO_UPDATE: '1' };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return { ...process.env, KIMI_CODE_HOME: home, KIMI_CODE_NO_AUTO_UPDATE: '1' };
}

export async function initializeKimi(rpc, timeout) {
  try {
    const reply = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES }, timeout);
    if (reply?.protocolVersion !== 1) throw new Error('Unsupported ACP version.');
    return reply;
  } catch (error) {
    error.probeFailure = checkFailure(error, true);
    throw error;
  }
}

const checkFolder = (home) => (home ? path.join(home, 'check') : path.join(DATA_DIR, 'kimi-check'));
const nextModelUpdate = new Map();

/**
 * Now and then, let a signed-in Kimi update its saved model list (see kimiModels.js), in the background: the check
 * does not wait for it, and a new model shows in the next check. A stand-in command (the tests) takes part only
 * when RUNNER_KIMI_MODEL_UPDATES is 1.
 */
function updateModelsWhenDue(cmd, home) {
  if (process.env.RUNNER_KIMI_COMMAND && process.env.RUNNER_KIMI_MODEL_UPDATES !== '1') return;
  if (Date.now() < (nextModelUpdate.get(home) ?? 0)) return;
  nextModelUpdate.set(home, Date.now() + MODELS_EVERY_MS);
  updateKimiModels(cmd, { cwd: checkFolder(home), env: kimiEnv(home) }).then((changed) => {
    if (!changed) return;
    console.log('Kimi has a new model list.');
    invalidateKimiStatus(home);
  }, (error) => {
    nextModelUpdate.set(home, Date.now() + MODELS_RETRY_MS);
    console.warn(`Kimi's model list was not updated: ${error.message}`);
  });
}

async function probe(cmd, home) {
  const dir = checkFolder(home);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(cmd.command, [...cmd.args, 'acp'], {
    cwd: dir,
    env: kimiEnv(home),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const rpc = new JsonRpcConnection(child);
  try {
    const handshake = await initializeKimi(rpc, 45_000);
    const version = kimiVersion(handshake?.agentInfo?.version);
    let session;
    try {
      session = await rpc.request('session/new', { cwd: dir, mcpServers: [] }, 45_000);
    } catch (err) {
      if (isAuthError(err)) return { loggedIn: false, models: [], version };
      throw err;
    }
    const models = modelOptionsFrom(session.configOptions);
    const current = currentOptionValue(session.configOptions, 'model');
    await rpc.request('session/delete', { sessionId: session.sessionId }, 15_000).catch(() => {});
    return { loggedIn: true, models, current, version };
  } finally {
    child.stdin.end();
    setTimeout(() => killTree(child), 1500).unref();
  }
}

export const { status: kimiStatus, invalidate: invalidateKimiStatus, peek: peekKimiStatus, age: kimiStatusAge } = statusCache(check);

function kimiVersion(output) {
  return String(output ?? '').match(/^[ \t]*(?:kimi(?:[ -]code)?(?:[ -]cli)?(?: version)?:?[ \t]+)?(v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)[ \t]*\r?$/im)?.[1] ?? null;
}

async function commandVersion(cmd, home) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd.command, [...cmd.args, '--version'], { timeout: 20_000, windowsHide: true, env: kimiEnv(home) });
    return kimiVersion(stdout) ?? kimiVersion(stderr);
  } catch {
    return null;
  }
}

async function check(home) {
  const cmd = kimiCommand();
  if (!cmd) {
    return { installed: false, loggedIn: false, models: [], message: 'Kimi Code CLI is not installed on this computer. Under Settings → Kimi, press "Install Kimi Code CLI".' };
  }
  try {
    const result = await probe(cmd, home);
    const ids = result.models.map((m) => m.id);
    if (result.loggedIn) updateModelsWhenDue(cmd, home);
    return {
      installed: true,
      path: cmd.command,
      version: result.version ?? await commandVersion(cmd, home),
      loggedIn: result.loggedIn,
      models: result.models,
      currentModel: result.current ?? null,
      preferredModel: pickKimiModel(ids, result.current),
      message: result.loggedIn ? 'Ready.' : 'Kimi Code CLI is installed but not signed in. Under Settings → Kimi, press "Sign in".',
    };
  } catch (err) {
    return { installed: true, path: cmd.command, version: await commandVersion(cmd, home), loggedIn: false, models: [], probeFailure: err.probeFailure ?? checkFailure(err), message: `Kimi Code CLI did not respond: ${err.message}` };
  }
}
