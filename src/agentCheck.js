// Run subscription adapters directly. No project, runner, memory server or billing key.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, TMP_DIR } from './paths.js';
import { accountsFor, extraAccountHome, isResting, refreshAccountStatus } from './accounts.js';
import { agentHold } from './availability.js';
import { AGENTS } from './projects.js';
import { codexCommand, codexEnv } from './agents/codexInfo.js';
import { kimiCommand, kimiEnv } from './agents/kimiInfo.js';
import { antigravityCommand, antigravityEnv } from './agents/antigravityInfo.js';
import { runCodexConversation } from './agents/codex.js';
import { runKimiConversation } from './agents/kimi.js';
import { runAntigravityConversation } from './agents/antigravity.js';

const adapters = new Map([
  ['codex', { command: codexCommand, env: codexEnv, run: runCodexConversation }],
  ['kimi', { command: kimiCommand, env: kimiEnv, run: runKimiConversation }],
  ['antigravity', { command: antigravityCommand, env: antigravityEnv, run: runAntigravityConversation }],
]);
const file = path.join(DATA_DIR, 'agent-checked.json');

// Avoid opening ACP sessions and probing logins for unchanged binaries.
async function programVersion(adapter) {
  const cmd = adapter.command();
  if (!cmd) return null;
  try {
    const { stdout, stderr } = await promisify(execFile)(cmd.command, [...cmd.args, '--version'], {
      env: adapter.env(), cwd: TMP_DIR, timeout: 15_000, windowsHide: true,
    });
    return `${stdout}\n${stderr}`.match(/\bv?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\b/)?.[0] ?? null;
  } catch {
    return null;
  }
}

function readVersions() {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.fromEntries([...adapters.keys()].filter(a => typeof saved[a] === 'string').map(a => [a, saved[a]]));
  } catch {
    return {};
  }
}

function record(agent, version) {
  const temp = file + '.' + process.pid;
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...readVersions(), [agent]: version }), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function session(agent, home) {
  const folder = fs.mkdtempSync(path.join(TMP_DIR, 'agent-check-'));
  const ctx = { abort: new AbortController() };
  const timer = setTimeout(() => {
    ctx.stopReason = 'timeout';
    ctx.abort.abort();
  }, 120_000);
  try {
    const result = await adapters.get(agent).run({
      ctx, checkOnly: true, home, folder, prompt: 'Reply with exactly: OK',
      limits: { maxTurns: 3, maxMinutes: 2 }, log() {}, onTurnEnd: () => null,
    });
    if (result.usageLimit) return 'skipped (out of usage)';
    if (ctx.stopReason) return 'failed (timed out)';
    if (result.outcomes[0] !== 'success' || result.error) return 'failed (session error)';
    return result.summary?.trim() === 'OK' ? 'OK' : 'failed (expected OK)';
  } finally {
    clearTimeout(timer);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function check(agent, changed) {
  const hold = agentHold(agent);
  if (hold && (hold.until == null || hold.until > Date.now())) return 'skipped (held)';
  const previous = readVersions()[agent];
  const version = changed && previous ? await programVersion(adapters.get(agent)) : null;
  if (version && previous === version) return 'skipped (version unchanged)';
  let reason = 'skipped (not signed in)';
  for (const account of accountsFor(agent)) {
    if (isResting(account)) {
      reason = 'skipped (out of usage)';
      continue;
    }
    const status = await refreshAccountStatus(account);
    if (!status.loggedIn) {
      if (/did not respond|could not be checked/i.test(status.message) || (!status.installed && previous)) {
        return 'failed (program or sign-in check failed)';
      }
      continue;
    }
    const current = version ?? status.version;
    if (changed && current && previous === current) return 'skipped (version unchanged)';
    const result = await session(agent, extraAccountHome(account));
    if (result === 'OK' && current) record(agent, current);
    return result;
  }
  return reason;
}

export async function checkAgents(args) {
  const names = args.filter(a => a !== '--changed').map(a => a.toLowerCase() === 'chatgpt' ? 'codex' : a.toLowerCase());
  const selected = names.length ? new Set(names) : adapters.keys();
  let exit = 2;
  for (const agent of selected) {
    if (['claude', 'openai', 'openrouter'].includes(agent)) continue;
    if (!adapters.has(agent)) {
      console.error('Unknown agent. Choose chatgpt, kimi or antigravity.');
      return 1;
    }
    let result;
    try {
      result = await check(agent, args.includes('--changed'));
    } catch {
      // Never print raw CLI output, login details or paths in deploy logs.
      result = 'failed (could not complete check)';
    }
    console.log(`${AGENTS[agent].label}: ${result}`);
    if (result.startsWith('failed')) exit = 1;
    else if (result === 'OK' && exit === 2) exit = 0;
  }
  return exit;
}
