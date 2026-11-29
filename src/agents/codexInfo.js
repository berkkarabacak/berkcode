// Finds OpenAI's Codex CLI and checks that it is ready: installed, signed in with a ChatGPT account (then it is the
// "ChatGPT" agent, covered by the ChatGPT subscription), and which models it offers. The check talks to
// "codex app-server" without starting a conversation, so it uses none of the subscription's quota.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, appVersion } from '../paths.js';
import { SERVER_MODE } from '../serverMode.js';
import { redact } from '../redact.js';
import { JsonRpcConnection } from './jsonrpc.js';
import { killTree } from './processes.js';

const execFileAsync = promisify(execFile);

/** The server administrator signs Codex in once, with a code (the server has no browser). */
export const CODEX_SERVER_LOGIN = 'docker exec -it agent-runner codex login --device-auth';

const MESSAGES = {
  notInstalled: SERVER_MODE
    ? 'Codex CLI (for ChatGPT) is not installed on the server.'
    : 'Codex CLI (for ChatGPT) is not installed on this computer. In Settings, press "Install Codex CLI".',
  notLoggedIn: SERVER_MODE
    ? `ChatGPT is not signed in on the server yet. Its administrator signs it in once, with: ${CODEX_SERVER_LOGIN}`
    : 'Codex CLI is installed but not signed in with ChatGPT. In Settings, press "Log in with ChatGPT".',
  apiKey: SERVER_MODE
    ? `Codex CLI on the server is signed in with an OpenAI API key (billed per use), not with ChatGPT. Its administrator signs it in with ChatGPT: ${CODEX_SERVER_LOGIN}`
    : 'Codex CLI is signed in with an OpenAI API key, which is billed per use. In Settings, press "Log in with ChatGPT" to use your ChatGPT subscription instead.',
};

/**
 * Settings for every start of Codex. The login is kept as a file in the app's Codex home (data/codex/auth.json), so it
 * moves along with the app folder. The apps connected to the ChatGPT account (for example Gmail or Google Drive),
 * plugins, and control of the desktop or a browser are off: everybody who uses the app shares the owner's ChatGPT
 * account, and an agent only works on its project folder. Codex ignores settings it does not know, so older and newer
 * versions accept these.
 */
export const CODEX_BASE_CONFIG = [
  'cli_auth_credentials_store="file"',
  'check_for_update_on_startup=false',
  'features.apps=false',
  'apps._default.enabled=false',
  'features.plugins=false',
  'features.computer_use=false',
  'features.browser_use=false',
  'features.browser_use_external=false',
  'features.in_app_browser=false',
];
/** CODEX_BASE_CONFIG as command-line arguments. */
export const codexBaseArgs = () => CODEX_BASE_CONFIG.flatMap((setting) => ['-c', setting]);

/**
 * Codex keeps its login, settings and sessions in CODEX_HOME. The app gives it a home of its own (not the owner's
 * ~/.codex), so app projects get neither the owner's personal Codex settings, memories and plugins, nor a place in the
 * owner's own Codex history. RUNNER_CODEX_HOME overrides it.
 */
export function codexHome() {
  return process.env.RUNNER_CODEX_HOME ? path.resolve(process.env.RUNNER_CODEX_HOME) : path.join(DATA_DIR, 'codex');
}

/**
 * The environment for Codex: the app's Codex home, and never an OpenAI API key, with which Codex would bill per use
 * instead of using the ChatGPT subscription.
 */
export function codexEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL|CODEX_HOME)$/i.test(k)) continue;
    env[k] = v;
  }
  fs.mkdirSync(codexHome(), { recursive: true });
  return { ...env, CODEX_HOME: codexHome(), NO_COLOR: '1' };
}

const TARGETS = {
  'win32-x64': ['@openai/codex-win32-x64', 'x86_64-pc-windows-msvc'],
  'win32-arm64': ['@openai/codex-win32-arm64', 'aarch64-pc-windows-msvc'],
  'linux-x64': ['@openai/codex-linux-x64', 'x86_64-unknown-linux-musl'],
  'linux-arm64': ['@openai/codex-linux-arm64', 'aarch64-unknown-linux-musl'],
  'darwin-x64': ['@openai/codex-darwin-x64', 'x86_64-apple-darwin'],
  'darwin-arm64': ['@openai/codex-darwin-arm64', 'aarch64-apple-darwin'],
};

/** The native program inside an npm installation of @openai/codex (the package's folder), or null. */
function nativeBinary(packageRoot) {
  const target = TARGETS[`${process.platform}-${process.arch}`];
  if (!target) return null;
  const [platformPackage, triple] = target;
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const vendorRoots = [];
  try {
    const req = createRequire(path.join(packageRoot, 'package.json'));
    vendorRoots.push(path.join(path.dirname(req.resolve(`${platformPackage}/package.json`)), 'vendor'));
  } catch {
    /* not installed next to it */
  }
  vendorRoots.push(path.join(packageRoot, 'vendor'));
  for (const root of vendorRoots) {
    // Newer packages keep the program in bin/, older ones in codex/.
    for (const candidate of [path.join(root, triple, 'bin', exe), path.join(root, triple, 'codex', exe)]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const pathDirs = () =>
  String(process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => d.replace(/^"(.*)"$/, '$1'));

/** Folders where npm may have installed @openai/codex for everybody ("npm install -g"). */
function npmGlobalRoots() {
  const roots = new Set();
  if (process.platform === 'win32') {
    if (process.env.APPDATA) roots.add(path.join(process.env.APPDATA, 'npm', 'node_modules'));
    roots.add(path.join(path.dirname(process.execPath), 'node_modules'));
  } else {
    roots.add('/usr/local/lib/node_modules');
    roots.add('/usr/lib/node_modules');
    roots.add(path.join(path.dirname(path.dirname(process.execPath)), 'lib', 'node_modules'));
    roots.add(path.join(os.homedir(), '.npm-global', 'lib', 'node_modules'));
  }
  // Wherever npm's "codex" launcher is on the PATH, the packages are next to it.
  for (const dir of pathDirs()) {
    if (process.platform === 'win32') {
      if (fs.existsSync(path.join(dir, 'codex.cmd'))) roots.add(path.join(dir, 'node_modules'));
      continue;
    }
    try {
      const real = fs.realpathSync(path.join(dir, 'codex'));
      const m = real.match(/^(.*)[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/);
      if (m) roots.add(m[1]);
    } catch {
      /* not there */
    }
  }
  return [...roots];
}

/**
 * How to start Codex CLI: { command, args }, or null when it is not installed. The native program is started
 * directly (not through npm's launcher), so stopping it can end everything it started. RUNNER_CODEX_COMMAND (a JSON
 * array) overrides it, which the tests use.
 */
export function codexCommand() {
  if (process.env.RUNNER_CODEX_COMMAND) {
    const [command, ...args] = JSON.parse(process.env.RUNNER_CODEX_COMMAND);
    return { command, args };
  }
  for (const root of npmGlobalRoots()) {
    const packageRoot = path.join(root, '@openai', 'codex');
    if (!fs.existsSync(path.join(packageRoot, 'package.json'))) continue;
    const exe = nativeBinary(packageRoot);
    if (exe) return { command: exe, args: [] };
    const launcher = path.join(packageRoot, 'bin', 'codex.js');
    if (fs.existsSync(launcher)) return { command: process.execPath, args: [launcher] };
  }
  // Codex installed as a program of its own, not through npm.
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const dir of pathDirs()) {
    const candidate = path.join(dir, exe);
    try {
      if (fs.statSync(candidate).isFile() && !fs.realpathSync(candidate).endsWith('.js')) return { command: candidate, args: [] };
    } catch {
      /* not there */
    }
  }
  return null;
}

/**
 * The PowerShell script for the visible "Install Codex CLI" / "Log in with ChatGPT" window. Installing uses npm (from
 * the Node.js the app runs on); both end with "codex login", which signs in with ChatGPT in the browser. The login is
 * kept in the app's own Codex home.
 */
export function codexSetupScript(action, cmd = null) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const lines = [
    `$env:CODEX_HOME = ${q(codexHome())}`,
    'New-Item -ItemType Directory -Force $env:CODEX_HOME | Out-Null',
    'Remove-Item Env:OPENAI_API_KEY, Env:CODEX_API_KEY, Env:OPENAI_BASE_URL -ErrorAction SilentlyContinue',
    `$node = ${q(process.execPath)}`,
    `$base = @(${codexBaseArgs().map(q).join(', ')})`,
  ];
  if (action === 'install' || !cmd) {
    lines.push(
      `$npm = ${q(path.join(path.dirname(process.execPath), 'npm.cmd'))}`,
      "if (-not (Test-Path $npm)) { $npm = 'npm' }",
      "Write-Host 'Installing Codex CLI (OpenAI) with npm ...' -ForegroundColor Cyan",
      '& $npm install -g @openai/codex@latest',
      '$root = ((& $npm root -g) | Select-Object -Last 1).Trim()',
      "$codex = @($node, (Join-Path $root '@openai\\codex\\bin\\codex.js'))"
    );
  } else {
    lines.push(`$codex = @(${[cmd.command, ...cmd.args].map(q).join(', ')})`);
  }
  lines.push(
    'if (Test-Path $codex[-1]) {',
    "  Write-Host ''",
    "  Write-Host 'Sign in with your ChatGPT account in the browser window that opens (if none opens, open the address shown below).' -ForegroundColor Cyan",
    '  $exe = $codex[0]; $rest = @($codex | Select-Object -Skip 1)',
    '  & $exe @rest @base login',
    "  Write-Host ''",
    "  Write-Host 'Finished. Close this window and press \"Check again\" in the app (Settings, ChatGPT).' -ForegroundColor Green",
    '} else {',
    "  Write-Host ''",
    "  Write-Host 'Codex CLI is not installed. Check the internet connection, then press \"Install Codex CLI\" in the app again.' -ForegroundColor Red",
    '}'
  );
  return lines.join('\n');
}

/** Turns a problem Codex reported into a plain-language message. */
export function explainCodexError(message, model = null) {
  const msg = String(message ?? 'unknown error');
  if (/\b401\b|unauthori[sz]ed|not logged in|please (log|sign) ?in|login again|sign in again|refresh token|token (has )?(expired|is invalid|was revoked)/i.test(msg)) {
    return { code: 'auth', fatal: true, text: `${MESSAGES.notLoggedIn} Then start the run again.` };
  }
  if (/usage limit|rate.?limit|\b429\b|too many requests|quota|purchase more credits/i.test(msg)) {
    return { code: 'usage_limit', fatal: false, text: `Your ChatGPT plan's Codex usage limit is reached for now (${redact(msg).slice(0, 300)}). The next run will try again later.` };
  }
  if (model && /model\b.{0,80}\b(not (supported|available|found)|does not exist|unsupported|not have access)|unknown model|invalid model/i.test(msg)) {
    return { code: 'model', fatal: true, text: `Your ChatGPT plan cannot use the model "${model}". Choose another model in the project's Setup tab.` };
  }
  return { code: 'error', fatal: false, text: `Codex CLI reported a problem: ${redact(msg)}` };
}

const modelFrom = (m) => ({
  id: m.id ?? m.model,
  name: m.displayName ?? m.id ?? m.model,
  isDefault: Boolean(m.isDefault),
  efforts: (m.supportedReasoningEfforts ?? []).map((e) => e?.reasoningEffort ?? e).filter((e) => typeof e === 'string'),
  defaultEffort: m.defaultReasoningEffort ?? null,
});

/** Asks "codex app-server" who is signed in and which models there are. */
async function probe(cmd) {
  const child = spawn(cmd.command, [...cmd.args, ...codexBaseArgs(), 'app-server'], { env: codexEnv(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const rpc = new JsonRpcConnection(child, { name: 'Codex CLI' });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'claude-agent-runner', title: 'Claude Agent Runner', version: appVersion() } }, 45_000);
    rpc.notify('initialized');
    const account = await rpc.request('account/read', {}, 45_000);
    let models = [];
    try {
      const listed = await rpc.request('model/list', {}, 45_000);
      models = (listed?.data ?? []).filter((m) => !m.hidden).map(modelFrom).filter((m) => m.id);
    } catch {
      /* the list is a nice-to-have */
    }
    return { account: account?.account ?? null, models };
  } finally {
    child.stdin.end();
    setTimeout(() => killTree(child), 1500).unref();
  }
}

/** "codex login status", for Codex versions without the app server: true, false, or null when it cannot tell. */
async function loginStatus(cmd) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd.command, [...cmd.args, ...codexBaseArgs(), 'login', 'status'], { timeout: 20_000, windowsHide: true, env: codexEnv() });
    return /chatgpt/i.test(`${stdout}${stderr}`);
  } catch (err) {
    return /not logged in/i.test(`${err.stdout ?? ''}${err.stderr ?? ''}`) ? false : null;
  }
}

let cache = null;
let inflight = null;

export function invalidateCodexStatus() {
  cache = null;
}

/** The last known Codex status, without checking again (null when not known yet). */
export function peekCodexStatus() {
  return cache?.value ?? null;
}

/** How old the last known Codex status is, in milliseconds (Infinity when there is none). */
export function codexStatusAge() {
  return cache ? Date.now() - cache.at : Infinity;
}

/**
 * Returns { installed, path, version, loggedIn, plan, models, preferredModel, message }. The last known answer comes at
 * once, so no page waits for Codex to start; one older than 10 minutes is checked again in the background. `refresh`
 * waits for a new check ("Check again").
 */
export async function codexStatus({ refresh = false } = {}) {
  if (!refresh && cache) {
    if (Date.now() - cache.at >= 10 * 60_000) check().catch(() => {});
    return cache.value;
  }
  return check();
}

/** Checks Codex, one check at a time, and keeps the answer. */
function check() {
  inflight ??= (async () => {
    const cmd = codexCommand();
    if (!cmd) return { installed: false, loggedIn: false, models: [], preferredModel: null, message: MESSAGES.notInstalled };
    let version = null;
    try {
      const { stdout } = await execFileAsync(cmd.command, [...cmd.args, '--version'], { timeout: 20_000, windowsHide: true, env: codexEnv() });
      version = stdout.trim().split('\n')[0].replace(/^codex(-cli)?\s+/i, '') || null;
    } catch {
      /* still try the handshake */
    }
    const base = { installed: true, path: [cmd.command, ...cmd.args].join(' '), version };
    try {
      const { account, models } = await probe(cmd);
      const preferredModel = models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null;
      if (account?.type === 'chatgpt') return { ...base, loggedIn: true, plan: account.planType ?? null, models, preferredModel, message: 'Ready.' };
      return { ...base, loggedIn: false, models, preferredModel, message: account?.type === 'apiKey' ? MESSAGES.apiKey : MESSAGES.notLoggedIn };
    } catch (err) {
      const signedIn = await loginStatus(cmd);
      if (signedIn !== null) return { ...base, loggedIn: signedIn, models: [], preferredModel: null, message: signedIn ? 'Ready.' : MESSAGES.notLoggedIn };
      return { ...base, loggedIn: false, models: [], preferredModel: null, message: `Codex CLI did not respond: ${err.message}` };
    }
  })()
    .then((value) => {
      cache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
