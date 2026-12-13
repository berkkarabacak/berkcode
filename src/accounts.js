import os from 'node:os';
import path from 'node:path';
import { db, transaction } from './db.js';
import { DATA_DIR } from './paths.js';
import { SERVER_MODE } from './serverMode.js';
import { codexHome, codexStatus, invalidateCodexStatus } from './agents/codexInfo.js';
import { kimiStatus, invalidateKimiStatus } from './agents/kimiInfo.js';
import { antigravityHome, antigravityLoginCommand, antigravityStatus, invalidateAntigravityStatus } from './agents/antigravityInfo.js';
// feat/agent-stand-in: the event history (usage_limit).
import { recordAgentEvent } from './agentEvents.js';

const checks = new Map([
  ['codex', { status: codexStatus, invalidate: invalidateCodexStatus }],
  ['kimi', { status: kimiStatus, invalidate: invalidateKimiStatus }],
  ['antigravity', { status: antigravityStatus, invalidate: invalidateAntigravityStatus }],
]);
export const isAccountAgent = (agent) => checks.has(agent);

const list = db.prepare('SELECT * FROM agent_accounts WHERE agent = ? ORDER BY position, id');
const find = db.prepare('SELECT * FROM agent_accounts WHERE agent = ? AND id = ?');
export const accountsFor = (agent) => isAccountAgent(agent) ? list.all(agent) : [];
export const getAccount = (agent, id) => isAccountAgent(agent) ? find.get(agent, id) : undefined;
export const extraAccountHome = (account) => account.is_main ? undefined : path.join(DATA_DIR, 'accounts', account.agent, String(account.id));
export const isResting = (account, at = Date.now()) => account.rest_until > at;

const accountError = (status, message) => Object.assign(new Error(message), { status });
const labelLimit = 60;

export function addAccount(agent, rawLabel) {
  if (!isAccountAgent(agent)) throw accountError(404, 'This agent has no subscription accounts.');
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (!label || label.length > labelLimit || /[\p{Cc}]/u.test(label)) {
    throw accountError(400, `Enter an account name of 1 to ${labelLimit} characters.`);
  }
  const result = db.prepare(`
    INSERT INTO agent_accounts (agent, label, position)
    SELECT ?, ?, COALESCE(MAX(position), -1) + 1 FROM agent_accounts WHERE agent = ?
    ON CONFLICT (agent, label) DO NOTHING
  `).run(agent, label, agent);
  if (!result.changes) throw accountError(409, 'An account already uses that name.');
  return getAccount(agent, Number(result.lastInsertRowid));
}

export function removeAccount(account) {
  if (account.is_main) throw accountError(400, 'Main is the original account and cannot be removed.');
  db.prepare('DELETE FROM agent_accounts WHERE id = ?').run(account.id);
  checks.get(account.agent).invalidate(extraAccountHome(account));
  // The folder may still be in use by a run. Removing a record never deletes credentials or session files.
}

export function orderAccounts(agent, ids) {
  const accounts = accountsFor(agent);
  if (!Array.isArray(ids) || ids.length !== accounts.length || new Set(ids).size !== ids.length ||
      accounts.some((account) => !ids.includes(account.id))) {
    throw accountError(400, 'Send each account once in the new order.');
  }
  const move = db.prepare('UPDATE agent_accounts SET position = ? WHERE id = ?');
  transaction(() => ids.forEach((id, index) => move.run(index, id)));
}

// feat/agent-stand-in: a rest with an unknown reset time lasts 60 minutes, doubling (up to 24 hours) while the same
// account keeps running out soon after its previous unknown rest ended. A known reset time always wins.
const UNKNOWN_REST_MINUTES = 60;
const MAX_UNKNOWN_REST_MINUTES = 1440;
const BACK_OFF_WINDOW_MS = 3 * 60 * 60_000;

function unknownRestMinutes(current, at) {
  const previous = Number(current?.rest_minutes) || 0;
  if (!previous || current.reset_known || !current.rest_until) return UNKNOWN_REST_MINUTES;
  if (current.rest_until > at) return previous; // still resting: no doubling
  return at - current.rest_until < BACK_OFF_WINDOW_MS ? Math.min(MAX_UNKNOWN_REST_MINUTES, previous * 2) : UNKNOWN_REST_MINUTES;
}

export function restAccount(account, resetAt, at = Date.now()) {
  const known = Number.isFinite(resetAt) && resetAt > at;
  const current = getAccount(account.agent, account.id) ?? account;
  const minutes = known ? null : unknownRestMinutes(current, at);
  const until = known ? resetAt : at + minutes * 60_000;
  const res = db.prepare(`
    UPDATE agent_accounts SET rest_until = ?, reset_known = ?, rest_minutes = ?
    WHERE id = ? AND (rest_until IS NULL OR rest_until <= ?
      OR (reset_known = 0 AND ? = 1) OR (reset_known = ? AND rest_until < ?))
  `).run(until, Number(known), minutes, account.id, at, Number(known), Number(known), until);
  if (res.changes) recordAgentEvent('usage_limit', account.agent, { accountLabel: account.label ?? current.label, until, at, detail: known ? null : `reset time unknown, resting ${minutes} minutes` });
  return getAccount(account.agent, account.id) ?? { ...account, rest_until: until, reset_known: Number(known), rest_minutes: minutes };
}

/** feat/agent-stand-in: a session that worked on the account ends its back-off: the next unknown rest is an hour again. */
export function endRestBackOff(accountId, at = Date.now()) {
  db.prepare('UPDATE agent_accounts SET rest_minutes = NULL, rest_until = NULL, reset_known = 0 WHERE id = ? AND (rest_minutes IS NOT NULL OR rest_until IS NOT NULL) AND (rest_until IS NULL OR rest_until <= ?)').run(accountId, at);
}

function checkAccount(account, refresh = false) {
  return checks.get(account.agent).status({ refresh, home: extraAccountHome(account) });
}

export function sessionAccountStatus(account) {
  return checks.get(account.agent).status({ home: extraAccountHome(account), waitForFresh: true });
}

export function refreshAccountStatus(account) {
  // After login, readers must await the shared check instead of seeing the old sign-in state.
  checks.get(account.agent).invalidate(extraAccountHome(account));
  return checkAccount(account, true);
}

/** Report the first signed-in account that has usage left, or why none is available. */
export async function subscriptionStatus(agent, { refresh = false } = {}) {
  const accounts = accountsFor(agent);
  const main = accounts.find((account) => account.is_main);
  if (accounts.length === 1) {
    const status = await checkAccount(main, refresh);
    return { ...status, outOfUsage: Boolean(status.loggedIn && isResting(getAccount(agent, main.id) ?? main)) };
  }
  let firstSignedIn = null;
  for (const account of accounts) {
    const status = await checkAccount(account, refresh).catch(() => null);
    if (!status?.loggedIn) continue;
    const current = getAccount(agent, account.id);
    if (!current) continue;
    if (!isResting(current)) return { ...status, outOfUsage: false };
    firstSignedIn ??= status;
  }
  return firstSignedIn ? { ...firstSignedIn, outOfUsage: true } : checkAccount(main);
}

export async function selectAccount(agent, { attempted, stopped, preferredId }) {
  const accounts = accountsFor(agent);
  const preferred = accounts.findIndex((account) => account.id === preferredId);
  if (preferred > 0) accounts.unshift(...accounts.splice(preferred, 1));
  for (const account of accounts) {
    if (stopped()) break;
    if (attempted.has(account.id) || isResting(account)) continue;
    // Let the adapter handle setup errors exactly as before when only Main is configured.
    if (accounts.length === 1 && attempted.size === 0) return account;
    const status = await checkAccount(account).catch(() => null);
    if (!status?.loggedIn) continue;
    const current = getAccount(agent, account.id);
    if (current && !isResting(current) && !stopped()) return current;
  }
  return null;
}

function loginCommand(account) {
  if (account.agent === 'antigravity') return antigravityLoginCommand(extraAccountHome(account) ?? antigravityHome(), SERVER_MODE);
  const codex = account.agent === 'codex';
  const key = codex ? 'CODEX_HOME' : 'KIMI_CODE_HOME';
  const home = extraAccountHome(account) ??
    (codex ? codexHome() : process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code'));
  const command = codex ? "codex -c 'cli_auth_credentials_store=\"file\"' login" : 'kimi login';
  if (SERVER_MODE || process.platform !== 'win32') {
    const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
    const login = command + (codex ? ' --device-auth' : '');
    const env = `${key}=${quote(home)}`;
    return SERVER_MODE ? `docker exec -it -e ${env} agent-runner ${login}` : `${env} ${login}`;
  }
  const quote = (s) => "'" + s.replaceAll("'", "''") + "'";
  return `$env:${key} = ${quote(home)}; ${command}${codex ? ' --device-auth' : ''}`;
}

export function mainLoginCommand(agent) {
  const main = accountsFor(agent).find((account) => account.is_main);
  return main ? loginCommand(main) : null;
}

export async function accountDetails(account, { refresh = false } = {}) {
  const status = await checkAccount(account, refresh).catch(() => null);
  const current = getAccount(account.agent, account.id) ?? account;
  const resting = isResting(current);
  return {
    id: current.id,
    label: current.label,
    main: Boolean(current.is_main),
    signed_in: Boolean(status?.loggedIn),
    state: resting ? 'resting' : status?.loggedIn ? 'ready' : 'signed_out',
    reset_at: resting && current.reset_known ? new Date(current.rest_until).toISOString() : null,
    login_command: loginCommand(current),
  };
}
