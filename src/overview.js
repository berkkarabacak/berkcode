// The start page ("Control room"): what the agents did in the last 30 days, who works now, and the latest results.
// Everything here is counted from the sessions table; nothing is estimated or made up. The same facts are shown to a
// demo guest, so there is no credit reading in it (src/credits.js stays the owner's).
import { db } from './db.js';
import { AGENTS, listProjects } from './projects.js';
import { workingNow, usageRange } from './usage.js';
import { availabilityFacts } from './availability.js';
import { conversationTitle } from './conversations.js';
import { dayKey } from './dailyStats.js';
import { redact } from './redact.js';

const OVERVIEW_DAYS = 30;
const LATEST = 6;
const HOUR = 3_600_000;

const round = (value, digits = 2) => Number(value.toFixed(digits));

/** The first sentence of an agent's closing words (with the next ones while it says too little), without Markdown marks. */
export function firstSentence(text, max = 170) {
  const plain = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:[#>*+-]+|\d+\.)\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let sentence = '';
  for (const part of plain.split(/(?<=[.!?])\s+(?=[\p{Lu}\d"'(])/u)) {
    sentence = `${sentence} ${part}`.trim();
    if (sentence.length >= 25) break;
  }
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

const changedFiles = (json) => {
  try {
    const list = JSON.parse(json || '[]');
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
};

export function overview(at = new Date()) {
  const { start, end } = usageRange('30days', at);
  const rows = db.prepare(`
    SELECT r.started_at, r.ended_at, r.status, r.duration_ms, r.turns, r.cost_usd, r.project_id, COALESCE(r.agent, p.agent) AS agent
    FROM runs r JOIN projects p ON p.id = r.project_id
    WHERE r.status != 'skipped' AND r.started_at >= ? AND r.started_at <= ?
  `).all(start, end);

  // Every day of the period, also the quiet ones, so the chart has no holes.
  const days = new Map();
  const day = new Date(start);
  for (let i = 0; i < OVERVIEW_DAYS; i += 1) {
    days.set(dayKey(day), { day: dayKey(day), sessions: 0, ms: 0 });
    day.setDate(day.getDate() + 1);
  }

  const perAgent = new Map(Object.keys(AGENTS).map((agent) => [agent, { sessions: 0, ms: 0 }]));
  const projects = new Set();
  const totals = { sessions: 0, finished: 0, steps: 0, ms: 0, cost: 0 };
  for (const run of rows) {
    const ms = run.duration_ms ?? Math.max(0, Date.parse(run.ended_at ?? end) - Date.parse(run.started_at));
    totals.sessions += 1;
    totals.finished += run.status === 'success' ? 1 : 0;
    totals.steps += Number(run.turns) || 0;
    totals.ms += ms;
    totals.cost += Number(run.cost_usd) || 0;
    projects.add(run.project_id);
    for (const sum of [perAgent.get(run.agent), days.get(dayKey(run.started_at))]) {
      if (!sum) continue;
      sum.sessions += 1;
      sum.ms += ms;
    }
  }

  const facts = new Map(availabilityFacts(at.getTime()).map((fact) => [fact.agent, fact]));
  const agents = Object.entries(AGENTS).map(([agent, { label, billing }]) => {
    const { sessions, ms } = perAgent.get(agent);
    const fact = facts.get(agent);
    return {
      agent,
      label,
      billing,
      sessions,
      hours: round(ms / HOUR),
      available: fact?.available ?? true,
      reason: fact?.reason ?? null,
      until: fact?.until ?? null,
    };
  });

  const working = workingNow().filter((w) => w.run_id != null).map((w) => ({
    project_id: w.project_id,
    project: w.project,
    agent: w.agent,
    since: w.since,
    queued: w.queued,
  }));

  // One row per project, its newest result: SQLite takes the other columns from the row that has the MAX.
  const latest = db.prepare(`
    SELECT MAX(r.id) AS id, r.project_id, p.name AS project, COALESCE(r.agent, p.agent) AS agent, r.conversation_id, r.ended_at,
           r.duration_ms, r.summary, r.changed_files
    FROM runs r JOIN projects p ON p.id = r.project_id
    LEFT JOIN conversation_meta m ON m.conversation_id = r.conversation_id AND m.project_id = r.project_id
    WHERE r.status = 'success' AND r.ended_at IS NOT NULL AND m.deleted_at IS NULL
    GROUP BY r.project_id ORDER BY MAX(r.id) DESC LIMIT ?
  `).all(LATEST).map((run) => ({
    id: run.id,
    project_id: run.project_id,
    project: run.project,
    agent: run.agent,
    conversation_id: run.conversation_id,
    title: run.conversation_id == null ? run.project : conversationTitle(run.conversation_id),
    ended_at: run.ended_at,
    duration_ms: run.duration_ms,
    files: changedFiles(run.changed_files),
    summary: redact(firstSentence(run.summary)),
  }));

  return {
    days: [...days.values()].map(({ day: key, sessions, ms }) => ({ day: key, sessions, hours: round(ms / HOUR) })),
    totals: {
      sessions: totals.sessions,
      finished: totals.finished,
      steps: totals.steps,
      hours: round(totals.ms / HOUR, 1),
      cost_usd: round(totals.cost),
      projects: projects.size,
      all_projects: listProjects().length,
    },
    agents,
    working,
    latest,
  };
}
