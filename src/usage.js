// The Usage page. Aggregates stay in SQLite: one GROUP BY query for people, one for agents and models, and one for
// projects. Only the newest 50 session rows are read individually.
import { db } from './db.js';
import { attributionText } from './attribution.js';
import { claudeDefaultModel } from './anthropicApi.js';

// feat/activity-log: 90days is for the activity report (src/dailyStats.js).
export const USAGE_PERIODS = new Set(['today', '7days', '30days', '90days']);
const PERIOD_DAYS = { today: 1, '7days': 7, '30days': 30, '90days': 90 };

export function usageRange(period = 'today', at = new Date()) {
  if (!USAGE_PERIODS.has(period)) throw Object.assign(new Error('Choose Today, 7 days, 30 days or 90 days.'), { status: 400 });
  const start = new Date(at);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (PERIOD_DAYS[period] - 1));
  return { start: start.toISOString(), end: new Date(at).toISOString() };
}

// Older databases may have start/end times but no duration_ms. An active session counts its time so far.
const elapsed = `COALESCE(r.duration_ms, CASE
  WHEN r.ended_at IS NOT NULL THEN MAX(0, ROUND((julianday(r.ended_at) - julianday(r.started_at)) * 86400000))
  WHEN r.status = 'running' THEN MAX(0, ROUND((julianday(?) - julianday(r.started_at)) * 86400000))
  ELSE 0 END)`;
const inPeriod = `r.status != 'skipped' AND COALESCE(r.agent, p.agent) != 'gemini'
  AND r.started_at >= ? AND r.started_at <= ?`;

const withAttribution = (row) => ({
  started_by_kind: row.started_by_kind || null,
  started_by: row.started_by ?? null,
  started_by_id: row.started_by_id ?? null,
  started_by_label: attributionText(row),
});
const totals = (row) => ({ sessions: Number(row.sessions), total_ms: Math.round(Number(row.total_ms) || 0), cost_usd: row.cost_usd ?? null });

/** Active projects and projects with messages still waiting. A queued-only project takes its first sender's name. */
export function workingNow() {
  const rows = db.prepare(`
    SELECT p.id AS project_id, p.name AS project, p.agent AS project_agent, p.model AS project_model,
           r.id AS run_id, r.started_at AS run_started_at, r.agent AS run_agent, r.model AS run_model,
           r.started_by_kind AS run_started_by_kind, r.started_by AS run_started_by, r.started_by_id AS run_started_by_id,
           q.created_at AS queue_started_at,
           q.started_by_kind AS queue_started_by_kind, q.started_by AS queue_started_by, q.started_by_id AS queue_started_by_id,
           (SELECT COUNT(*) FROM chat_queue q2 WHERE q2.project_id = p.id) AS queued
    FROM projects p
    LEFT JOIN runs r ON r.id = (SELECT r2.id FROM runs r2 WHERE r2.project_id = p.id AND r2.status = 'running' ORDER BY r2.id DESC LIMIT 1)
    LEFT JOIN chat_queue q ON q.id = (SELECT q3.id FROM chat_queue q3 WHERE q3.project_id = p.id ORDER BY q3.front DESC, q3.id LIMIT 1)
    WHERE (r.id IS NOT NULL OR q.id IS NOT NULL) AND p.agent != 'gemini'
    ORDER BY r.id IS NULL, COALESCE(r.started_at, q.created_at)
  `).all();
  const defaultClaudeModel = claudeDefaultModel();
  return rows.map((row) => {
    const running = row.run_id != null;
    const agent = row.run_agent ?? row.project_agent;
    const by = running ? {
      started_by_kind: row.run_started_by_kind,
      started_by: row.run_started_by,
      started_by_id: row.run_started_by_id,
    } : {
      started_by_kind: row.queue_started_by_kind,
      started_by: row.queue_started_by,
      started_by_id: row.queue_started_by_id,
    };
    return {
      project_id: row.project_id,
      project: row.project,
      agent,
      model: row.run_model ?? row.project_model ?? (agent === 'claude' ? defaultClaudeModel : null),
      run_id: row.run_id,
      status: running ? 'running' : 'queued',
      queued: Number(row.queued),
      since: running ? row.run_started_at : row.queue_started_at,
      ...withAttribution(by),
    };
  });
}

function byPerson(range) {
  const rows = db.prepare(`
    SELECT COALESCE(r.started_by_kind, '') AS started_by_kind, r.started_by_id, r.started_by,
           COUNT(*) AS sessions, SUM(${elapsed}) AS total_ms, SUM(r.cost_usd) AS cost_usd, MAX(r.started_at) AS last_used
    FROM runs r JOIN projects p ON p.id = r.project_id
    WHERE ${inPeriod}
    GROUP BY COALESCE(r.started_by_kind, ''), COALESCE(r.started_by_id, '')
    ORDER BY total_ms DESC, r.started_by
  `).all(range.end, range.start, range.end);
  return rows.map((row) => ({ ...withAttribution(row), ...totals(row) }));
}

function byAgent(range) {
  const rows = db.prepare(`
    SELECT COALESCE(r.agent, p.agent, '') AS agent, COALESCE(r.model, '') AS model, r.account_label,
           COUNT(*) AS sessions, SUM(${elapsed}) AS total_ms, SUM(r.cost_usd) AS cost_usd
    FROM runs r JOIN projects p ON p.id = r.project_id
    WHERE ${inPeriod}
    GROUP BY COALESCE(r.agent, p.agent, ''), COALESCE(r.model, ''), r.account_label
    ORDER BY agent, account_label, model
  `).all(range.end, range.start, range.end);
  return rows.map((row) => ({ agent: row.agent || null, model: row.model || null, account_label: row.account_label, ...totals(row) }));
}

function byProject(range) {
  const rows = db.prepare(`
    SELECT p.id AS project_id, p.name AS project, COUNT(*) AS sessions,
           SUM(${elapsed}) AS total_ms, SUM(r.cost_usd) AS cost_usd, MAX(r.started_at) AS last_used
    FROM runs r JOIN projects p ON p.id = r.project_id
    WHERE ${inPeriod}
    GROUP BY p.id
    ORDER BY total_ms DESC, p.name COLLATE NOCASE
  `).all(range.end, range.start, range.end);
  return rows.map((row) => ({ project_id: row.project_id, project: row.project, ...totals(row), last_used: row.last_used }));
}

function latestSessions(range) {
  const rows = db.prepare(`
    SELECT r.id, r.started_at, r.status, r.conversation_id, COALESCE(r.agent, p.agent) AS agent, r.model, r.account_label, r.cost_usd,
           r.started_by_kind, r.started_by, r.started_by_id, ${elapsed} AS duration_ms,
           p.id AS project_id, p.name AS project,
           COALESCE(m.title, (
             SELECT SUBSTR(first.user_message, 1, 200) FROM runs first
             WHERE first.project_id = r.project_id AND first.conversation_id = r.conversation_id AND first.user_message IS NOT NULL
             ORDER BY first.id LIMIT 1
           ), 'Scheduled session') AS chat
    FROM runs r JOIN projects p ON p.id = r.project_id
    LEFT JOIN conversation_meta m ON m.project_id = r.project_id AND m.conversation_id = r.conversation_id
    WHERE ${inPeriod}
    ORDER BY r.id DESC LIMIT 50
  `).all(range.end, range.start, range.end);
  return rows.map((row) => ({
    id: row.id,
    started_at: row.started_at,
    project_id: row.project_id,
    project: row.project,
    conversation_id: row.conversation_id,
    chat: row.chat,
    agent: row.agent,
    model: row.model,
    account_label: row.account_label,
    duration_ms: Math.round(Number(row.duration_ms) || 0),
    cost_usd: row.cost_usd,
    status: row.status,
    ...withAttribution(row),
  }));
}

export function usageReport(period = 'today', at = new Date()) {
  const range = usageRange(period, at);
  return {
    period,
    period_start: range.start,
    working_now: workingNow(),
    by_person: byPerson(range),
    by_agent: byAgent(range),
    by_project: byProject(range),
    latest: latestSessions(range),
  };
}
