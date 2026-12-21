import { checkFailure } from './checkFailure.js';
import { newestModel } from './newestModel.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { DATA_DIR, TMP_DIR } from '../paths.js';
import { SERVER_MODE } from '../serverMode.js';
import { JsonRpcConnection } from './jsonrpc.js';
import { killTree } from './processes.js';
import { statusCache } from './statusCache.js';

const execFileAsync = promisify(execFile);
const CLI_DIR = 'antigravity-cli';
const TOKEN = 'antigravity-oauth-token';
const BACKUP = TOKEN + '.runner-backup';

export const ANTIGRAVITY_SIGN_IN = 'Antigravity is not signed in. Open Settings → Antigravity and press Sign in.';
export const ANTIGRAVITY_MISSING = 'Antigravity CLI is not installed. Open Settings → Antigravity for setup.';
export const antigravityHome = () => path.resolve(process.env.RUNNER_ANTIGRAVITY_HOME || path.join(DATA_DIR, 'antigravity'));
export const requiresAntigravityToken = (home) => SERVER_MODE || process.platform === 'linux' || home !== antigravityHome();

export function antigravityCommand() {
  if (process.env.RUNNER_ANTIGRAVITY_COMMAND) {
    const [command, ...args] = JSON.parse(process.env.RUNNER_ANTIGRAVITY_COMMAND);
    return { command, args };
  }
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir.replace(/^"(.*)"$/, '$1'), name);
    if (fs.existsSync(candidate)) return { command: candidate, args: [] };
  }
  return null;
}

export function antigravityEnv() {
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  for (const key of Object.keys(env)) {
    if (/^(?:DISPLAY$|WAYLAND_DISPLAY$|SSH_CONNECTION$|SSH_CLIENT$|SSH_TTY$|GEMINI_API_KEY$|GOOGLE_|AGY_ACP_)/i.test(key)) delete env[key];
  }
  return env;
}

export const antigravityHomeArgs = (home) => ['--gemini-dir', home, '--app-data-dir', CLI_DIR];
export const antigravityLoginArgs = (home) => ['acp', '--login', ...antigravityHomeArgs(home)];

export function antigravityLoginCommand(home, serverMode) {
  const windows = !serverMode && process.platform === 'win32';
  const quote = (arg) => /^[\w./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const executable = serverMode ? 'agy' : antigravityCommand()?.command ?? 'agy';
  return (serverMode ? 'docker exec -it agent-runner ' : windows ? '& ' : '') +
    [executable, ...antigravityLoginArgs(home)].map(quote).join(' ');
}

export function isAntigravityAuthError(err) {
  return err?.code === -32000 || (err?.code === -32603 && /^No browser is available here/i.test(err.message));
}

function validTokenFile(file) {
  try {
    const bytes = fs.readFileSync(file);
    const token = JSON.parse(bytes.toString('utf8'))?.token;
    if (token && typeof token === 'object' && !Array.isArray(token) && Object.keys(token).length) return bytes;
  } catch { /* Missing or damaged credentials. */ }
  return null;
}

function writePrivateFile(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const cliFile = (home, file) => path.join(home, CLI_DIR, file);
const liveToken = (home) => validTokenFile(cliFile(home, TOKEN));
const savedToken = (home) => validTokenFile(cliFile(home, BACKUP));
const copyToken = (home, bytes) => writePrivateFile(cliFile(home, TOKEN), bytes);

export function restoreAntigravityToken(home) {
  const current = liveToken(home);
  const bytes = savedToken(home);
  if (current) {
    // A terminal sign-in can be the first valid login the app sees.
    if (!bytes) writePrivateFile(cliFile(home, BACKUP), current);
    return false;
  }
  if (!bytes) return false;
  copyToken(home, bytes);
  return true;
}

export function saveAntigravityToken(home) {
  const bytes = liveToken(home);
  if (bytes) writePrivateFile(cliFile(home, BACKUP), bytes);
}

export function installAntigravityLogin(home, stagedHome) {
  const bytes = liveToken(stagedHome);
  if (!bytes) return !requiresAntigravityToken(home);
  copyToken(home, bytes);
  try {
    writePrivateFile(cliFile(home, BACKUP), bytes);
  } catch {
    console.warn('Could not save the Antigravity sign-in recovery copy.');
  }
  return true;
}

export function openAntigravity(cmd, home, cwd, handlers = {}, pictures = false) {
  const env = antigravityEnv();
  if (pictures) {
    for (const key of Object.keys(env)) if (/API_KEY|AUTH_TOKEN/i.test(key)) delete env[key];
  }
  // ACP permission requests alone cannot block implicit workspace access. The
  // global --settings flag must precede acp. Each picture has its own process.
  const mode = pictures ? [
    '--settings', JSON.stringify({ permissions: { deny: [
      'read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)',
    ] } }),
    'acp', '--include-default-customizations=false',
  ] : ['acp', '--process-per-session', '--dangerously-skip-permissions'];
  const child = spawn(cmd.command, [...cmd.args, ...mode,
    '--disable-telemetry', '--log-file', os.devNull, ...antigravityHomeArgs(home)], {
    cwd, env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderrTail = [];
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderrTail.push(chunk);
    if (stderrTail.length > 30) stderrTail.shift();
  });
  const rpc = new JsonRpcConnection(child, { ...handlers, name: 'Antigravity CLI' });
  return { rpc, child, stderrTail };
}

export async function initializeAntigravity(rpc, timeout) {
  const reply = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false }, terminal: false,
  } }, timeout);
  if (reply?.protocolVersion !== 1) throw new Error('Antigravity CLI must support ACP version 1.');
  const caps = reply.agentCapabilities;
  if (caps?.mcpCapabilities?.http !== true) throw new Error('Antigravity CLI does not support the HTTP connection for project memory. Update the CLI.');
  return reply;
}

export async function closeAntigravity({ rpc, child }, caps, sessionId, { quick = false } = {}) {
  try {
    if (sessionId && caps?.sessionCapabilities?.close) await rpc.request('session/close', { sessionId }, 2500).catch(() => {});
  } finally {
    child.stdin.end();
    if (!quick && child.pid && child.exitCode === null && child.signalCode === null) {
      // Wait for agy to save the session. Workers can keep the pipes open after agy exits.
      await once(child, 'exit', { signal: AbortSignal.timeout(3000) }).catch(() => {});
    }
    const drained = child.pid && !(child.stdout.closed && child.stderr.closed)
      ? once(child, 'close', { signal: AbortSignal.timeout(3000) }).catch(() => {})
      : null;
    killTree(child, { group: true });
    await drained;
  }
}

export const antigravityOption = (options, category) =>
  options?.find((o) => o.type === 'select' && o.category === category) ??
  options?.find((o) => o.type === 'select' && o.id === category);

export function preferredAntigravityModel(option) {
  return newestModel(antigravityChoices(option), option?.currentValue) ?? option?.currentValue ?? null;
}

export function antigravityChoices(option) {
  return (option?.options ?? []).flatMap((entry) => entry.options ?? [entry])
    .filter((entry) => typeof entry.value === 'string').map(({ value, name }) => ({ id: value, name: name ?? value }));
}

export const {
  status: antigravityStatus, invalidate: invalidateAntigravityStatus,
  peek: peekAntigravityStatus, age: antigravityStatusAge,
} = statusCache(check);

const cliVersion = text => typeof text === 'string' ? text.match(/v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?/)?.[0] ?? null : null;

async function check(home = antigravityHome()) {
  const cmd = antigravityCommand();
  const status = {
    installed: Boolean(cmd), path: cmd?.command ?? null, version: null,
    loggedIn: false, models: [], thinkingLevels: [], preferredModel: null, defaultEffort: null,
    message: cmd ? ANTIGRAVITY_SIGN_IN : ANTIGRAVITY_MISSING,
  };
  if (!cmd) return status;
  try {
    const { stdout } = await execFileAsync(cmd.command, [...cmd.args, '--version'], {
      env: antigravityEnv(), cwd: TMP_DIR, windowsHide: true, timeout: 5000,
    });
    status.version = cliVersion(stdout);
  } catch { /* A missing version alone does not determine readiness. */ }

  const bytes = liveToken(home) ?? savedToken(home);
  if (!bytes && requiresAntigravityToken(home)) return status;

  let probe, connection, caps, sessionId;
  try {
    probe = fs.mkdtempSync(path.join(TMP_DIR, 'antigravity-check-'));
    const cwd = fs.mkdtempSync(path.join(probe, 'workspace-'));
    if (bytes) copyToken(probe, bytes);
    for (const file of ['settings.json', 'cache/antigravity-keyring-unavailable']) {
      if (!fs.existsSync(cliFile(home, file))) continue;
      const target = cliFile(probe, file);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.copyFileSync(cliFile(home, file), target);
    }
    connection = openAntigravity(cmd, probe, cwd);
    const handshake = await initializeAntigravity(connection.rpc, 30_000);
    caps = handshake.agentCapabilities;
    // The short --version probe can time out under load even when ACP starts successfully.
    status.version ??= cliVersion(handshake.agentInfo?.version);
    const session = await connection.rpc.request('session/new', { cwd, mcpServers: [] }, 30_000);
    sessionId = session?.sessionId;
    if (!sessionId) throw new Error('Antigravity did not open a session.');
    const model = antigravityOption(session.configOptions, 'model');
    const thinking = antigravityOption(session.configOptions, 'thought_level');
    return { ...status, loggedIn: true, models: antigravityChoices(model), thinkingLevels: antigravityChoices(thinking),
      preferredModel: preferredAntigravityModel(model), defaultEffort: thinking?.currentValue ?? null, message: 'Ready.' };
  } catch (err) {
    return isAntigravityAuthError(err) ? status : {
      ...status, probeFailure: checkFailure(err, Boolean(connection && !caps)), message: 'Antigravity sign-in could not be checked. Check the CLI installation and press Check again.',
    };
  } finally {
    if (connection) await closeAntigravity(connection, caps, sessionId, { quick: true });
    if (probe) {
      try { fs.rmSync(probe, { recursive: true, force: true, maxRetries: 2 }); } catch { /* The probe directory is private. */ }
    }
  }
}
