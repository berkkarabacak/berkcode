// feat/agent-stand-in: the history of agents running out of usage or credit, and of other agents taking their work.
// Only times, agents, accounts and short reasons: never prompt or thinking text.
import { db, now } from './db.js';
import { redact } from './redact.js';

// usage_limit: one account of a subscription agent rests (src/accounts.js). usage_out, cap_reached, available_again
// and watch_start: the agent as a whole, written by the availability watcher (src/availability.js); credit_out when a
// credit hold is set, refused_out when OpenAI refuses coding agents to the API key (the same hold).
export const AGENT_EVENT_KINDS = ['usage_limit', 'usage_out', 'credit_out', 'refused_out', 'cap_reached', 'available_again', 'stand_in', 'back_home', 'turned_on', 'watch_start'];

const insertEvent = db.prepare(`INSERT INTO agent_events (at, agent, account_label, kind, until, run_id, project_id, detail)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const isoOrNull = (value) => {
  if (value == null) return null;
  const date = new Date(typeof value === 'string' && !/^\d+$/.test(value) ? value : Number(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

/** Writes one event. `until`: epoch ms or an ISO time. */
export function recordAgentEvent(kind, agent, { accountLabel = null, until = null, runId = null, projectId = null, detail = null, at = null } = {}) {
  insertEvent.run(
    isoOrNull(at) ?? now(), String(agent), accountLabel == null ? null : String(accountLabel), kind, isoOrNull(until),
    runId == null ? null : Number(runId), projectId == null ? null : Number(projectId),
    detail == null ? null : redact(String(detail)).slice(0, 500)
  );
}

/** The newest events first, optionally for one agent or kind. */
export function agentEvents({ agent = null, kind = null, limit = 100 } = {}) {
  const where = [];
  const values = [];
  if (agent) where.push('agent = ?') && values.push(agent);
  if (kind) where.push('kind = ?') && values.push(kind);
  return db.prepare(`SELECT * FROM agent_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .all(...values, Math.max(1, Math.min(1000, Number(limit) || 100)));
}
