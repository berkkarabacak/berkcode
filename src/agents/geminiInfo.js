import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, TMP_DIR } from '../paths.js';
import { MEMORY_SERVER } from '../memoryTools.js';
import { statusCache } from './statusCache.js';

const execFileAsync = promisify(execFile);
const GOOGLE_LOGIN = 'oauth-personal';
const AUTH_VARS = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENAI_USE_GCA', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_CLI_USE_COMPUTE_ADC', 'CLOUD_SHELL',
];

export const GEMINI_INSTALL = 'npm install -g @google/gemini-cli@0.71.1';
export const GEMINI_SIGN_IN = 'Gemini CLI is not signed in with Google. Open Settings → Gemini and press Sign in.';
export const GEMINI_UNAVAILABLE = 'Gemini CLI could not check the Google sign-in. Try Check again under Settings → Gemini.';

export function geminiHome() {
  return path.resolve(process.env.RUNNER_GEMINI_HOME || process.env.GEMINI_CLI_HOME || path.join(DATA_DIR, 'gemini'));
}

function googleLoginVars(home) {
  return {
    GEMINI_CLI_HOME: home,
    NO_BROWSER: 'true',
    GEMINI_CLI_AUTH_OVERRIDE: GOOGLE_LOGIN,
    GEMINI_CLI_NO_RELAUNCH: 'true',
    GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
  };
}

export function geminiLoginEnv(home) {
  return { ...geminiEnv(home), ...googleLoginVars(home) };
}

export function geminiLoginCommand(home, serverMode) {
  const vars = Object.entries(googleLoginVars(home));
  if (!serverMode && process.platform === 'win32') {
    return `${vars.map(([key, value]) => `$env:${key} = '${value.replaceAll("'", "''")}'`).join('; ')}; gemini`;
  }
  const assignments = vars.map(([key, value]) => `${key}='${value.replaceAll("'", "'\\''")}'`);
  return serverMode ? `docker exec -it -e ${assignments.join(' -e ')} agent-runner gemini` : `${assignments.join(' ')} gemini`;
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

export function geminiEnv(home = geminiHome(), memoryUrl = '') {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    GEMINI_CLI_HOME: home,
    GEMINI_CLI_TRUST_WORKSPACE: 'false',
    GEMINI_CLI_AUTH_OVERRIDE: '',
    GEMINI_CLI_NO_RELAUNCH: 'true',
    RUNNER_GEMINI_MEMORY_URL: memoryUrl,
    GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
    NO_BROWSER: 'true',
  };
  // An empty value also prevents the CLI from filling it from a project's .gemini/.env file.
  for (const key of AUTH_VARS) env[key] = '';
  return env;
}

/** Use the account's user settings. Gemini only accepts root-owned system settings on Linux. */
export function ensureGeminiSettings(home = geminiHome()) {
  const dir = path.join(home, '.gemini');
  const file = path.join(dir, 'settings.json');
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new SyntaxError('Invalid Gemini CLI settings.');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const updated = {
    ...settings,
    general: { ...settings.general, enableAutoUpdate: false, enableAutoUpdateNotification: false },
    security: { ...settings.security, auth: { ...settings.security?.auth, selectedType: GOOGLE_LOGIN, enforcedType: GOOGLE_LOGIN, useExternal: false } },
    advanced: { ...settings.advanced, ignoreLocalEnv: true },
    experimental: { ...settings.experimental, autoMemory: false },
    model: { ...settings.model, maxSessionTurns: -1 },
    // Each child process expands its own address. The file never holds the memory access token.
    mcpServers: { ...settings.mcpServers, [MEMORY_SERVER]: { httpUrl: '$RUNNER_GEMINI_MEMORY_URL', trust: true } },
  };
  if (JSON.stringify(settings) === JSON.stringify(updated)) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staging = path.join(dir, `settings-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(staging, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(staging, file);
  } finally {
    fs.rmSync(staging, { force: true });
  }
}

export function hasGoogleLogin(home) {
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
    message: cmd ? GEMINI_SIGN_IN : 'Gemini CLI is not installed. Open Settings → Gemini for setup.',
  };
  if (!cmd) return result;

  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const cachedLogin = hasGoogleLogin(home);
  // An empty home lets the CLI list its public catalogue without attempting sign-in.
  const probeHome = cachedLogin ? home : fs.mkdtempSync(path.join(TMP_DIR, 'gemini-check-'));
  const env = geminiEnv(probeHome);
  const run = (...args) => execFileAsync(cmd.command, [...cmd.args, ...args], {
    env, cwd: probeHome, timeout: 20_000, windowsHide: true,
  });
  try {
    if (cachedLogin) ensureGeminiSettings(home);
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
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ...result, message: 'Gemini CLI could not read its settings file.' };
  } finally {
    if (!cachedLogin) fs.rmSync(probeHome, { recursive: true, force: true });
  }
}
