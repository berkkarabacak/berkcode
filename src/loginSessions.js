import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { extraAccountHome, refreshAccountStatus } from './accounts.js';
import { codexCommand, codexEnv, codexBaseArgs } from './agents/codexInfo.js';
import { kimiCommand, kimiEnv } from './agents/kimiInfo.js';
import { ensureGeminiSettings, geminiCommand, geminiHome, geminiLoginEnv, hasGoogleLogin } from './agents/geminiInfo.js';
import { killTree } from './agents/processes.js';
import { TMP_DIR } from './paths.js';
import { redact } from './redact.js';

const require = createRequire(import.meta.url);
const sessions = new Map();
const tenMinutes = 10 * 60_000;
const timeoutMs = Math.min(tenMinutes, Number(process.env.RUNNER_LOGIN_TIMEOUT_MS) || tenMinutes);
const terminalStates = new Set(['done', 'failed', 'cancelled']);
const loginError = (status, message) => Object.assign(new Error(message), { status });
const deviceCode = /^([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8}){1,2}|[A-Z0-9]{6,12})$/;
const googlePrompt = /Enter the authorization code:/i;
const maxLine = 8192;
const providers = {
  codex: { command: codexCommand, instructions: 'Sign in with ChatGPT and enter the one-time code.' },
  kimi: { command: kimiCommand, instructions: 'Sign in with Kimi and confirm the one-time code.' },
  gemini: { command: geminiCommand, instructions: 'Sign in with Google and paste the authorization code here.' },
};
let stopping = false;

function signInLink(agent, line) {
  const match = line.match(/https:\/\/[^\s<>"']+/);
  if (!match) return;
  let url;
  try { url = new URL(match[0]); } catch { return; }
  if (url.username || url.password || url.port || url.hash) return;
  if (agent === 'codex' && url.hostname === 'auth.openai.com' && url.pathname === '/codex/device') {
    return url.origin + url.pathname;
  }
  if (agent === 'kimi' && /^(?:www\.)?kimi\.(?:ai|com)$/.test(url.hostname) && url.pathname === '/code/authorize_device') {
    const code = url.searchParams.get('user_code');
    return url.origin + url.pathname + (deviceCode.test(code ?? '') ? '?user_code=' + code : '');
  }
  if (agent === 'gemini' && url.hostname === 'accounts.google.com' && /^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname)) {
    const fields = new Set(['access_type', 'client_id', 'code_challenge', 'code_challenge_method', 'prompt',
      'redirect_uri', 'response_type', 'scope', 'state']);
    for (const key of url.searchParams.keys()) {
      if (!fields.has(key)) return;
    }
    return url.href;
  }
}

function identityOf(text) {
  const name = text?.trim().replace(/\.$/, '');
  return name && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._'@+()-]{0,159}$/u.test(name) ? name : undefined;
}

function readLine(session, line) {
  if (!line) return;
  session.lines.push(line);
  if (session.lines.length > 20) session.lines.shift();
  const agent = session.account.agent;
  const link = signInLink(agent, line);
  if (link) {
    session.link = link;
    if (agent === 'kimi') session.code = new URL(link).searchParams.get('user_code') ?? session.code;
  }
  if (agent !== 'gemini') {
    const code = line.match(/\b(?:enter (?:the )?|user |device |one-time )?code\s*:\s*([A-Z0-9-]+)\s*$/i)?.[1] ??
      (session.expectCode ? line : '');
    if (deviceCode.test(code ?? '')) session.code = code;
    session.expectCode = /enter this one-time code/i.test(line);
  }
  const who = identityOf(line.match(/\b(?:signed|logged) in as\s+(.+)$/i)?.[1]);
  if (who && !session.pastedCodes.some((code) => who.includes(code))) session.identity = who;
  if (session.link && (agent === 'gemini' || session.code) && session.state === 'starting') session.state = 'waiting_for_user';
}

function outputReader(session) {
  let partial = '';
  let tooLong = false;
  const cleaned = (line) => stripVTControlCharacters(line).replace(/[\p{Cc}]/gu, '').trim();
  return {
    write(chunk) {
      if (terminalStates.has(session.state)) return;
      const parts = chunk.split(/[\r\n]/);
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        if (!tooLong && partial.length + part.length <= maxLine) partial += part;
        else tooLong = true;
        const line = tooLong ? '[Output line too long]' : cleaned(partial);
        if (session.account.agent === 'gemini' && session.link && googlePrompt.test(line)) session.state = 'needs_code';
        if (index < parts.length - 1) {
          readLine(session, line);
          partial = '';
          tooLong = false;
        }
      }
    },
    end() {
      if (!tooLong) readLine(session, cleaned(partial));
    },
  };
}

function diagnostics(session) {
  return session.lines.map((line) => {
    for (const value of [...session.pastedCodes, session.code]) {
      if (value) line = line.replaceAll(value, '[REDACTED]').replaceAll(encodeURIComponent(value), '[REDACTED]');
    }
    return redact(line)
      .replace(/[\w.+/=-]{8,}/g, (part) => session.pastedCodes.some((code) => code.includes(part)) ? '[REDACTED]' : part)
      .replace(/https?:\/\/[^\s<>"']+/gi, '[URL removed]')
      .replace(/\b(?:bearer|basic)\s+[^\s,;"']+/gi, '[REDACTED]')
      .replace(/\b((?:[\w-]*(?:token|secret|password|credential|api[_ -]?key)|(?:authorization|device|user)[_ -]?code)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[REDACTED]')
      .replace(/\b(?:sk-[\w-]{8,}|AIza[\w-]+|ya29\.[\w.-]+|[\w/+.-]{36,}={0,2})/g, '[REDACTED]')
      .slice(0, 1000);
  });
}

function snapshot(session) {
  const { state, link, code, identity, error, output } = session;
  if (state === 'done') return { state, ...(identity ? { identity } : {}) };
  if (state === 'failed') return { state, error, output };
  if (state === 'starting' || state === 'cancelled') return { state };
  return { state, link, code, instructions: providers[session.account.agent].instructions };
}

function finish(session, state, error) {
  if (terminalStates.has(session.state)) return;
  if (state === 'failed') session.readers?.forEach((reader) => reader.end());
  session.state = state;
  clearTimeout(session.timer);
  clearInterval(session.check);
  if (state === 'failed') {
    session.error = error;
    session.output = diagnostics(session);
  }
  session.lines = [];
  session.pastedCodes = [];
  session.link = session.code = undefined;
  if (state === 'done' && !stopping) refreshAccountStatus(session.account).catch(() => {});
  session.process?.kill();
  if (!session.process) cleanUp(session);
}

function cleanUp(session) {
  if (session.stagedHome) {
    try { fs.rmSync(session.stagedHome, { recursive: true, force: true, maxRetries: 2 }); } catch { /* private account folder */ }
  }
  if (!stopping && !session.removed && session.state !== 'done') refreshAccountStatus(session.account).catch(() => {});
  session.closed();
  const expiry = setTimeout(() => {
    if (sessions.get(session.account.id) === session) sessions.delete(session.account.id);
  }, tenMinutes);
  expiry.unref();
}

function startChild(command, args, env, terminal, readers, onClose) {
  const options = { cwd: TMP_DIR, env };
  if (terminal) {
    const tty = require('@lydell/node-pty').spawn(command, args, { ...options, name: 'xterm-256color', cols: 120, rows: 24 });
    tty.onData(readers[0].write);
    tty.onExit(({ exitCode }) => onClose(exitCode));
    return {
      write: (code) => tty.write(code + '\r'),
      kill: () => {
        try {
          if (process.platform === 'win32') tty.kill();
          else process.kill(-tty.pid, 'SIGKILL');
        } catch { /* The terminal's process group has already ended. */ }
      },
    };
  }
  const child = spawn(command, args, { ...options, detached: process.platform !== 'win32', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] });
  for (const [index, stream] of [child.stdout, child.stderr].entries()) {
    stream.setEncoding('utf8').on('data', readers[index].write);
  }
  child.on('error', () => onClose(null));
  child.on('close', onClose);
  return { kill: () => killTree(child, { group: true }) };
}

const googleFile = (home, file) => path.join(home, '.gemini', file);

function prepareGemini(session, home) {
  session.home = home ?? geminiHome();
  fs.mkdirSync(session.home, { recursive: true, mode: 0o700 });
  // Gemini reuses cached credentials automatically. Stage a replacement alongside the account's existing files so
  // a cancelled or failed sign-in leaves the previous credentials usable and the final rename stays on one volume.
  if (fs.existsSync(googleFile(session.home, 'oauth_creds.json'))) {
    session.stagedHome = fs.mkdtempSync(path.join(session.home, '.runner-login-'));
  }
  const loginHome = session.stagedHome ?? session.home;
  ensureGeminiSettings(loginHome);
  return geminiLoginEnv(loginHome);
}

function checkGeminiLogin(session, closing = false) {
  if (!session.codeSentAt) return false;
  try {
    const loginHome = session.stagedHome ?? session.home;
    if (!hasGoogleLogin(loginHome)) return false;
    session.credentialsSeenAt ??= Date.now();
    const accounts = googleFile(loginHome, 'google_accounts.json');
    let identity;
    try {
      if (fs.statSync(accounts).mtimeMs >= session.codeSentAt - 1) {
        identity = identityOf(JSON.parse(fs.readFileSync(accounts, 'utf8')).active);
      }
    } catch { /* Google may not have returned an email. */ }
    if (!identity && !closing && Date.now() - session.credentialsSeenAt < 5000) return false;
    if (session.stagedHome) {
      ensureGeminiSettings(session.home);
      fs.renameSync(googleFile(loginHome, 'oauth_creds.json'), googleFile(session.home, 'oauth_creds.json'));
      // The email cache is optional. Clear the previous identity if Google did not identify this sign-in.
      const currentAccounts = googleFile(session.home, 'google_accounts.json');
      try {
        if (identity) fs.renameSync(accounts, currentAccounts);
        else fs.rmSync(currentAccounts, { force: true });
      } catch { /* A later readiness check can refresh the email cache. */ }
    }
    session.identity = identity ?? session.identity;
    finish(session, 'done');
  } catch {
    finish(session, 'failed', 'Could not save the Gemini sign-in for this account.');
  }
  return true;
}

export function startLogin(account, owner) {
  if (stopping) throw loginError(503, 'The app is shutting down.');
  const previous = sessions.get(account.id);
  if (previous?.process || (previous && !terminalStates.has(previous.state))) {
    if (previous.owner === owner && !terminalStates.has(previous.state)) return snapshot(previous);
    throw loginError(409, 'A sign-in is already in progress for this account.');
  }

  const session = { account, owner, state: 'starting', lines: [], pastedCodes: [] };
  session.exited = new Promise((resolve) => { session.closed = resolve; });
  sessions.set(account.id, session);
  try {
    const agent = account.agent;
    const cmd = providers[agent].command();
    if (!cmd) {
      finish(session, 'failed', 'Install the CLI for this agent before signing in.');
      return snapshot(session);
    }

    const home = extraAccountHome(account);
    const terminal = agent === 'gemini';
    let args;
    let env;
    if (terminal) {
      args = ['--screen-reader'];
      env = prepareGemini(session, home);
    } else if (agent === 'codex') {
      args = [...codexBaseArgs(), 'login', '--device-auth'];
      env = codexEnv(home);
    } else {
      args = ['login'];
      env = kimiEnv(home);
      // The standalone Kimi login looks up the host's browser opener on PATH. The browser using this panel
      // could be on another computer, so prevent that lookup once we already have the absolute CLI path.
      if (path.isAbsolute(cmd.command) && !process.env.RUNNER_KIMI_COMMAND) {
        for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
        env.PATH = '';
      }
    }

    const readers = session.readers = [outputReader(session), outputReader(session)];
    session.process = startChild(cmd.command, [...cmd.args, ...args], env, terminal, readers, (exitCode) => {
      if (!session.process) return;
      session.process = null;
      if (terminalStates.has(session.state)) return cleanUp(session);
      readers.forEach((reader) => reader.end());
      session.readers = null;
      if (terminal && checkGeminiLogin(session, true)) return;
      if (!terminal && exitCode === 0) finish(session, 'done');
      else finish(session, 'failed', 'The CLI could not finish signing in.');
    });
    session.timer = setTimeout(() => finish(session, 'failed', 'Sign-in timed out. Try again.'), timeoutMs);
    if (terminal) session.check = setInterval(() => checkGeminiLogin(session), 300);
  } catch {
    finish(session, 'failed', 'Could not start the sign-in program. Check the CLI installation.');
  }
  return snapshot(session);
}

function ownedSession(account, owner) {
  const session = sessions.get(account.id);
  if (!session || session.owner !== owner) throw loginError(404, 'No sign-in session for this account.');
  return session;
}

export function loginState(account, owner) {
  return snapshot(ownedSession(account, owner));
}

export function sendLoginCode(account, owner, value) {
  const session = ownedSession(account, owner);
  if (session.state !== 'needs_code') throw loginError(409, 'This sign-in is not waiting for a code.');
  const code = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9._~+/=-]{1,2048}$/.test(code)) throw loginError(400, 'Paste the authorization code Google shows you.');
  session.pastedCodes.push(code);
  session.codeSentAt = Date.now();
  session.link = undefined;
  session.state = 'waiting_for_user';
  try {
    session.process.write(code);
  } catch {
    finish(session, 'failed', 'Could not send the authorization code to Gemini.');
  }
  return snapshot(session);
}

export function cancelLogin(account, owner) {
  const session = ownedSession(account, owner);
  finish(session, 'cancelled');
  return snapshot(session);
}

export function dropAccountLogin(account) {
  const session = sessions.get(account.id);
  if (!session) return;
  session.removed = true;
  finish(session, 'cancelled');
}

export async function stopLogins() {
  stopping = true;
  const active = [...sessions.values()];
  for (const session of active) finish(session, 'cancelled');
  await Promise.race([Promise.all(active.map((session) => session.exited)), delay(2000, undefined, { ref: false })]);
}
