import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, TMP_DIR } from '../paths.js';
import { MEMORY_SERVER } from '../memoryTools.js';
import { statusCache } from './statusCache.js';

const execFileAsync = promisify(execFile);
const GOOGLE_LOGIN = 'oauth-personal';
const AUTH_VARS = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENAI_USE_GCA', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL', 'CLOUD_SHELL',
];

export const GEMINI_INSTALL = 'npm install -g @google/gemini-cli@0.71.1';
export const GEMINI_SIGN_IN = 'Gemini CLI is not signed in with Google. Open Settings → Gemini CLI for the sign-in command.';
export const GEMINI_UNAVAILABLE = 'Gemini CLI could not check the Google sign-in. Try Check again in Settings.';

export function geminiHome() {
  return path.resolve(process.env.RUNNER_GEMINI_HOME || process.env.GEMINI_CLI_HOME || path.join(DATA_DIR, 'gemini'));
}

export function geminiLoginCommand(home, serverMode) {
  if (!serverMode && process.platform === 'win32') {
    const quoted = "'" + home.replaceAll("'", "''") + "'";
    return `$env:GEMINI_CLI_HOME = ${quoted}; $env:NO_BROWSER = 'true'; $env:GEMINI_FORCE_ENCRYPTED_FILE_STORAGE = 'false'; gemini`;
  }
  const quoted = "'" + home.replaceAll("'", "'\\''") + "'";
  const vars = [`GEMINI_CLI_HOME=${quoted}`, 'NO_BROWSER=true', 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=false'];
  return serverMode ? `docker exec -it -e ${vars.join(' -e ')} agent-runner gemini` : `${vars.join(' ')} gemini`;
}

/** Start npm's JavaScript entry point directly on Windows, where npm's .cmd shim needs a shell. */
export function geminiCommand() {
  if (process.env.RUNNER_GEMINI_COMMAND) {
    const [command, ...args] = JSON.parse(process.env.RUNNER_GEMINI_COMMAND);
    return { command, args };
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const windows = process.platform === 'win32';
    const candidate = path.join(dir, windows ? 'gemini.exe' : 'gemini');
    const launcher = path.join(dir, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');
    if (windows && fs.existsSync(launcher)) return { command: process.execPath, args: [launcher] };
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return { command: candidate, args: [] };
    } catch (err) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(err.code)) throw err;
    }
  }
  return null;
}

/** A private settings file per invocation group keeps concurrent projects on the same account separate. */
export function geminiConfig(home = geminiHome(), { memoryUrl, checkWithoutLogin = false } = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(TMP_DIR, 'gemini-'));
  const settings = path.join(dir, 'settings.json');
  const env = {
    ...process.env,
    GEMINI_CLI_HOME: home,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings,
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: path.join(dir, 'system-defaults.json'),
    GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
    NO_BROWSER: 'true',
  };
  // An empty value also prevents the CLI from filling it from a project's .gemini/.env file.
  for (const key of AUTH_VARS) env[key] = '';
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.writeFileSync(settings, JSON.stringify({
      general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
      security: { auth: { selectedType: GOOGLE_LOGIN, enforcedType: GOOGLE_LOGIN, useExternal: checkWithoutLogin } },
      advanced: { ignoreLocalEnv: true },
      experimental: { autoMemory: false },
      model: { maxSessionTurns: -1 },
      ...(memoryUrl ? { mcp: { enabled: true }, mcpServers: { [MEMORY_SERVER]: { httpUrl: memoryUrl, trust: true } } } : {}),
    }), { mode: 0o600 });
  } catch (err) {
    cleanup();
    throw err;
  }
  return { env, cleanup };
}

function hasGoogleLogin(home) {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'oauth_creds.json'), 'utf8'));
    return Boolean(creds && (!creds.type || creds.type === 'authorized_user') && (
      (typeof creds.refresh_token === 'string' && creds.refresh_token) ||
      (typeof creds.access_token === 'string' && creds.access_token && creds.expiry_date > Date.now())
    ));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return false;
    throw err;
  }
}

export const isGeminiAuthError = (text) => /invalid_grant|UNAUTHENTICATED|FatalAuthenticationError|manual authori[sz]ation is required|(?:authentication|sign.in) (?:failed|required)|please (?:re-authenticate|sign in)|please set an auth method/i.test(String(text ?? ''));

export const { status: geminiStatus, invalidate: invalidateGeminiStatus, peek: peekGeminiStatus, age: geminiStatusAge } = statusCache(check);

async function check(home = geminiHome()) {
  const cmd = geminiCommand();
  const result = {
    installed: Boolean(cmd), path: cmd?.args[0] ?? cmd?.command ?? null, version: null,
    loggedIn: false, models: [], preferredModel: null,
    message: cmd ? GEMINI_SIGN_IN : 'Gemini CLI is not installed. Open Settings → Gemini CLI for setup.',
  };
  if (!cmd) return result;

  const cachedLogin = hasGoogleLogin(home);
  const config = geminiConfig(home, { checkWithoutLogin: !cachedLogin });
  const run = (...args) => execFileAsync(cmd.command, [...cmd.args, ...args], {
    env: config.env, cwd: home, timeout: 20_000, windowsHide: true,
  });
  try {
    const [version, models] = await Promise.allSettled([run('--version'), run('models', '--output-format', 'json')]);
    if (version.status === 'fulfilled') result.version = version.value.stdout.trim().split('\n').at(-1) || null;
    if (models.status === 'fulfilled') {
      try {
        result.models = JSON.parse(models.value.stdout).filter((model) => typeof model?.id === 'string')
          .map(({ id, name }) => ({ id, name: typeof name === 'string' ? name : id }));
        result.preferredModel = result.models.find((m) => m.id === 'auto')?.id ?? result.models[0]?.id ?? null;
        result.loggedIn = cachedLogin;
        if (cachedLogin) result.message = 'Ready.';
      } catch {
        if (cachedLogin) result.message = GEMINI_UNAVAILABLE;
      }
    } else if (cachedLogin && !isGeminiAuthError(models.reason.stderr)) {
      result.message = GEMINI_UNAVAILABLE;
    }
    return result;
  } finally {
    config.cleanup();
  }
}
