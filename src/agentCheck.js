// Run subscription adapters directly. No project, runner, memory server or billing key.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, TMP_DIR } from './paths.js';
import { accountsFor, extraAccountHome, getAccount, refreshAccountStatus } from './accounts.js';
import { recentlyRefused, rememberRefusal } from './agents/modelRefusal.js';
import { checkFailure } from './agents/checkFailure.js';
import { agentAvailability, agentHold } from './availability.js';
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
  if (!cmd) throw new Error('Program not installed');
  try {
    const { stdout, stderr } = await promisify(execFile)(cmd.command, [...cmd.args, '--version'], {
      env: adapter.env(), cwd: TMP_DIR, timeout: 15_000, windowsHide: true,
    });
    return `${stdout}\n${stderr}`.match(/\bv?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\b/)?.[0] ?? null;
  } catch (error) {
    if (['EACCES', 'ENOENT', 'ENOEXEC'].includes(error.code)) throw error;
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

async function session(agent, home, preferredModel) {
  const folder = fs.mkdtempSync(path.join(TMP_DIR, 'agent-check-'));
  const ctx = { abort: new AbortController() };
  const timer = setTimeout(() => {
    ctx.stopReason = 'timeout';
    ctx.abort.abort();
  }, 120_000);
  try {
    // Codex already retries inside its adapter. ACP needs a fresh session to
    // use its own default, without sending a model selection at all.
    const key = agent !== 'codex' && preferredModel && `${agent}_refused:${home ?? 'main'}:${preferredModel}`;
    const run = useCliDefault => adapters.get(agent).run({
      ctx, checkOnly: true, useCliDefault, home, folder, prompt: 'Reply with exactly: OK',
      limits: { maxTurns: 3, maxMinutes: 2 }, log() {}, onTurnEnd: () => null,
    });
    let fallback = Boolean(key && recentlyRefused(key));
    let result = await run(fallback);
    if (!ctx.stopReason && key && !fallback && result.checkFailure === 'model refused') {
      try { rememberRefusal(key, true); } catch { /* Still try the default if the record is unavailable. */ }
      fallback = true;
      result = await run(true);
    }
    if (ctx.stopReason) return 'temporary';
    if (result.outcomes[0] === 'success' && !result.error) {
      if (!/^\W*ok\W*$/i.test(result.summary ?? '')) return 'inconclusive';
      return fallback || result.usedDefaultAfterRefusal ? 'OK (warning: model refused, CLI default worked)' : 'OK';
    }
    const failure = result.checkFailure ?? checkFailure(result.error);
    return result.usageLimit && failure !== 'temporary' ? 'out of usage' : failure;
  } catch (error) {
    return checkFailure(error);
  } finally {
    clearTimeout(timer);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

function outcome(reason) {
  if (reason === 'temporary') return 'skipped (temporary provider problem)';
  if (reason === 'inconclusive') return 'skipped (inconclusive check)';
  if (reason === 'out of usage') return 'skipped (out of usage)';
  return `failed (${reason})`;
}

async function check(agent, changed) {
  const hold = agentHold(agent);
  if (hold && (hold.until == null || hold.until > Date.now())) return 'skipped (held)';
  // A real successful session clears the rest marker. A deploy must never be its first trial.
  const available = account => agentAvailability(agent).available && getAccount(agent, account.id)?.rest_until === null;
  const accounts = accountsFor(agent).filter(available);
  if (!accounts.length) return outcome('out of usage');
  const version = await programVersion(adapters.get(agent));
  if (!version) return 'warning (unreadable version, skipped)';
  if (changed && readVersions()[agent] === version) return 'skipped (version unchanged)';
  let reason = 'skipped (not signed in)';
  for (const account of accounts) {
    let status = await refreshAccountStatus(account);
    if (status.probeFailure === 'temporary') status = await refreshAccountStatus(account);
    if (status.probeFailure) {
      reason = outcome(status.probeFailure);
      if (reason.startsWith('failed')) return reason;
      continue;
    }
    if (!status.loggedIn || !available(account)) continue;
    const home = extraAccountHome(account);
    let result = await session(agent, home, status.preferredModel);
    if (result === 'temporary' && available(account)) result = await session(agent, home, status.preferredModel);
    if (!result.startsWith('OK')) return outcome(result);
    try {
      record(agent, version);
    } catch {
      return result + ' (warning: could not save version)';
    }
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
    } catch (error) {
      // Never print raw CLI output, login details or paths in deploy logs.
      result = outcome(checkFailure(error));
    }
    console.log(`${AGENTS[agent].label}: ${result}`);
    if (result.startsWith('failed')) exit = 1;
    else if (result.startsWith('OK') && exit === 2) exit = 0;
  }
  return exit;
}
