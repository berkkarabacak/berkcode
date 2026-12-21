// Finds OpenAI's Codex CLI and checks that it is ready: installed, signed in with a ChatGPT account (then it is the
// "ChatGPT" agent, covered by the ChatGPT subscription), and which models it offers. The check talks to
// "codex app-server" without starting a conversation, so it uses none of the subscription's quota.
import { checkFailure } from './checkFailure.js';
import { newestModel } from './newestModel.js';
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
import { statusCache } from './statusCache.js';
import { getSetting } from '../settings.js';
import { OPENAI_NO_KEY, OPENAI_AUTH_ERROR, OPENAI_CREDIT_ERROR, OPENAI_CODEX_REFUSED } from '../openaiApi.js';

const execFileAsync = promisify(execFile);

const MESSAGES = {
  notInstalled: SERVER_MODE
    ? 'Codex CLI (for ChatGPT) is not installed on the server.'
    : 'Codex CLI (for ChatGPT) is not installed on this computer. Under Settings → ChatGPT, press "Install Codex CLI".',
  notLoggedIn: 'Codex CLI is installed but not signed in with ChatGPT. Under Settings → ChatGPT, press "Sign in".',
  apiKey: 'Codex CLI is signed in with an OpenAI API key, which is billed per use. Under Settings → ChatGPT, press "Sign in" to use your ChatGPT subscription.',
};

/**
 * Settings for every start of Codex. The login is kept as a file in the app's Codex home (data/codex/auth.json), so it
 * moves along with the app folder. The apps connected to the ChatGPT account (for example Gmail or Google Drive),
 * plugins, and control of the desktop or a browser are off: everybody who uses the app shares the owner's ChatGPT
 * account, and an agent only works on its project folder. CI verifies these keys with the pinned CLI's exec parser.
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

/** The separate home used only by the paid OpenAI API agent. */
export function openAiCodexHome() {
  return process.env.RUNNER_CODEX_API_HOME ? path.resolve(process.env.RUNNER_CODEX_API_HOME) : path.join(DATA_DIR, 'codex-api');
}

/**
 * The environment for Codex: the selected app-owned home, and never an API key from the parent process. The OpenAI
 * API agent signs in explicitly with codex login --with-api-key; ChatGPT can therefore never bill per use by accident.
 */
export function codexEnv(home, { apiKey = false } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL|CODEX_HOME)$/i.test(k)) continue;
    env[k] = v;
  }
  const dir = home ?? (apiKey ? openAiCodexHome() : codexHome());
  // The API home holds the key in auth.json: only the app may read it.
  fs.mkdirSync(dir, { recursive: true, ...(home || apiKey ? { mode: 0o700 } : {}) });
  return { ...env, CODEX_HOME: dir, NO_COLOR: '1' };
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
 * The desktop installation window and the older setup route's terminal sign-in. Installation uses the npm that
 * comes with Node. The terminal sign-in uses the app's own Codex home.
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
      '& $npm install -g @openai/codex@latest'
    );
    if (action === 'install') {
      lines.push("if ($LASTEXITCODE -eq 0) { Write-Host 'Finished. Press Check again and Sign in in Settings → ChatGPT.' -ForegroundColor Green }");
      return lines.join('\n');
    }
    lines.push(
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
export function explainOpenAiCodexError(message, model = null) {
  const msg = String(message ?? 'unknown error');
  // First: OpenAI refuses coding agents on this organization (while it gets the monthly API credits of a ChatGPT
  // subscription). Neither out of credit nor a key problem: the agent rests like one out of credit, in its own words.
  if (/codex_byok_restricted|cannot be used for codex usage/i.test(msg)) {
    return { code: 'refused', errorKind: 'refused', fatal: true, text: OPENAI_CODEX_REFUSED };
  }
  if (/insufficient_quota|exceeded your current quota|quota exceeded|check your plan and billing details/i.test(msg)) {
    return { code: 'credit', errorKind: 'credit', fatal: true, text: OPENAI_CREDIT_ERROR };
  }
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|not logged in|please (log|sign) ?in|login again|sign in again|invalid api key|api key.{0,40}(revoked|expired|invalid)/i.test(msg)) {
    return { code: 'auth', errorKind: 'auth', fatal: true, text: OPENAI_AUTH_ERROR };
  }
  if (/\b429\b|rate_limit_exceeded|rate limit reached|too many requests/i.test(msg)) {
    return { code: 'rate_limit', fatal: false, text: 'OpenAI is limiting requests right now. This is a rate limit, not a credit problem. Try again later.' };
  }
  if (model && /model\b.{0,80}\b(not (supported|available|found)|does not exist|unsupported|not have access)|unknown model|invalid model/i.test(msg)) {
    return { code: 'model', fatal: true, text: `The saved OpenAI API key cannot use the model "${model}". Choose another model in the project's Setup tab.` };
  }
  return { code: 'error', fatal: false, text: `Codex CLI reported a problem: ${redact(msg)}` };
}

/** Turns a problem Codex reported into a plain-language message. */
export function explainCodexError(message, model = null) {
  const msg = String(message ?? 'unknown error');
  if (/\b401\b|unauthori[sz]ed|not logged in|please (log|sign) ?in|login again|sign in again|refresh token|token (has )?(expired|is invalid|was revoked)/i.test(msg)) {
    return { code: 'auth', fatal: true, text: `${MESSAGES.notLoggedIn} Then start the run again.` };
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
async function probe(cmd, env, pictures = false) {
  const child = spawn(cmd.command, [...cmd.args, ...codexBaseArgs(), 'app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const rpc = new JsonRpcConnection(child, { name: 'Codex CLI' });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'claude-agent-runner', title: 'Claude Agent Runner', version: appVersion() } }, 45_000);
    rpc.notify('initialized');
    const account = await rpc.request('account/read', {}, 45_000);
    if (pictures) {
      // Only a positive account/read answer from the selected home authorizes a picture session.
      if (account?.account?.type !== 'chatgpt') return null;
      const limits = await rpc.request('account/rateLimits/read', {}, 5000).catch(() => null);
      return { at: Date.now(), type: account.account.type, home: env.CODEX_HOME, rateLimits: limits?.rateLimits ?? limits?.rate_limits };
    }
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

const pictureChecks = statusCache(async home => {
  const cmd = codexCommand();
  if (!cmd) return null;
  return probe(cmd, codexEnv(home), true).catch(() => null);
}, 60_000);

export const pictureLogin = home => pictureChecks.status({ home, waitForFresh: true });
export function invalidateCodexStatus(home) {
  invalidateStatus(home);
  pictureChecks.invalidate(home);
}

/** "codex login status", for Codex versions without the app server: true, false, or null when it cannot tell. */
async function loginStatus(cmd, env, apiKey = false) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd.command, [...cmd.args, ...codexBaseArgs(), 'login', 'status'], { timeout: 20_000, windowsHide: true, env });
    return apiKey ? /api key/i.test(`${stdout}${stderr}`) : /chatgpt/i.test(`${stdout}${stderr}`);
  } catch (err) {
    return /not logged in/i.test(`${err.stdout ?? ''}${err.stderr ?? ''}`) ? false : null;
  }
}

export const { status: codexStatus, invalidate: invalidateStatus, peek: peekCodexStatus, age: codexStatusAge } = statusCache((home) => check(home, false));
export const { status: openAiStatus, invalidate: invalidateOpenAiStatus, peek: peekOpenAiStatus, age: openAiStatusAge } = statusCache((home) => check(home, true));

async function check(home, apiKey) {
  const cmd = codexCommand();
  const notInstalled = apiKey
    ? 'Codex CLI is not installed. Under Settings → ChatGPT, press "Install Codex CLI", then save the key under Settings → OpenAI API.'
    : MESSAGES.notInstalled;
  if (!cmd) return { installed: false, loggedIn: false, models: [], preferredModel: null, message: notInstalled };
  const env = codexEnv(home, { apiKey });
  let version = null;
  try {
    const { stdout } = await execFileAsync(cmd.command, [...cmd.args, '--version'], { timeout: 20_000, windowsHide: true, env });
    version = stdout.trim().split('\n')[0].replace(/^codex(-cli)?\s+/i, '') || null;
  } catch {
    /* still try the handshake */
  }
  const base = { installed: true, path: [cmd.command, ...cmd.args].join(' '), version };
  const notLoggedIn = apiKey ? OPENAI_NO_KEY : MESSAGES.notLoggedIn;
  if (apiKey && !getSetting('openai_key')) return { ...base, loggedIn: false, models: [], preferredModel: null, message: notLoggedIn };
  try {
    const { account, models } = await probe(cmd, env);
    const preferredModel = newestModel(models, models.find((m) => m.isDefault)?.id);
    if ((!apiKey && account?.type === 'chatgpt') || (apiKey && account?.type === 'apiKey')) {
      return { ...base, loggedIn: true, plan: account.planType ?? null, models, preferredModel, message: 'Ready.' };
    }
    const message = apiKey
      ? 'Codex CLI is not signed in with the saved OpenAI API key. Save the key again under Settings → OpenAI API.'
      : account?.type === 'apiKey' ? MESSAGES.apiKey : MESSAGES.notLoggedIn;
    return { ...base, loggedIn: false, models, preferredModel, message };
  } catch (err) {
    const signedIn = await loginStatus(cmd, env, apiKey);
    if (signedIn !== null) return { ...base, ...(checkFailure(err) === 'temporary' && { probeFailure: 'temporary' }), loggedIn: signedIn, models: [], preferredModel: null, message: signedIn ? 'Ready.' : notLoggedIn };
    return { ...base, probeFailure: checkFailure(err), loggedIn: false, models: [], preferredModel: null, message: `Codex CLI did not respond: ${err.message}` };
  }
}

/** Signs in only the paid agent's isolated Codex home. The key is passed on stdin, never in argv or the environment. */
export async function codexLoginWithApiKey(key, home = openAiCodexHome()) {
  const cmd = codexCommand();
  if (!cmd) throw new Error('Codex CLI is not installed. Under Settings → ChatGPT, press "Install Codex CLI" first.');
  const child = spawn(cmd.command, [...cmd.args, ...codexBaseArgs(), 'login', '--with-api-key'], {
    env: codexEnv(home, { apiKey: true }), stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-8000); });
  child.stdin.on('error', () => {});
  const ended = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error('Codex CLI did not finish the OpenAI API sign-in in time.'));
    }, 20_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start Codex CLI: ${redact(error.message)}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const detail = stderr.trim().split('\n').filter(Boolean).at(-1) ?? `exit code ${code ?? 'unknown'}`;
      reject(new Error(`Codex CLI could not save the OpenAI API sign-in: ${redact(detail).slice(0, 500)}`));
    });
  });
  child.stdin.end(String(key));
  await ended;
  invalidateOpenAiStatus(home);
  invalidateOpenAiStatus();
}

/** Removes the second copy of the key that Codex keeps in its own isolated home. */
export function removeOpenAiLogin(home = openAiCodexHome()) {
  fs.rmSync(path.join(home, 'auth.json'), { force: true });
  invalidateOpenAiStatus(home);
  invalidateOpenAiStatus();
}
