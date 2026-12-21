import { mountPictureApi } from './pictureApi.js';
import { pictureStatus } from './pictureStore.js';
import { db } from './db.js';
import { appVersion } from './paths.js';
import { getSetting } from './settings.js';
import { AGENTS, listProjects, monthCost, openRouterMonthCost, openAiMonthCost, budgetPaused, isSubscription } from './projects.js';
import { checkOpenRouterKey, listOpenRouterModels } from './openrouterApi.js';
import { checkOpenAiKey } from './openaiApi.js';
import { openAiStatus } from './agents/codexInfo.js';
import { listModels, claudeDefaultModel } from './anthropicApi.js';
import { subscriptionStatus } from './accounts.js';
import { usageReport, workingNow } from './usage.js';
import { queuedMessages } from './runner.js';
import { getEntry, ensureStandardEntries, parsePlan } from './memory.js';
import { recentConversations } from './conversations.js';
import { repeatLimit } from './stuck.js';
import { SERVER_MODE } from './serverMode.js';
import { getTaskLevels, paidAgentStatus, taskLevelFacts } from './taskLevels.js';
// feat/agent-stand-in: agents out of usage or credit, and the projects another agent works on meanwhile.
import { availabilityFacts, outageText, projectsOnStandIn, reasonWords, standInText } from './availability.js';
// feat/idle-projects: projects with nothing to do now, since when and why.
import { idleProjects } from './idle.js';
// feat/activity-log: the activity report.
import { activityReport, activityQuery } from './dailyStats.js';
// feat/agent-credits: what each agent has left, and the suggested agents per task level.
import { agentCredits, agentProblems, levelSuggestions, recordOpenRouterKey } from './credits.js';

export const drop = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
export const clip = (s, max) => (s && s.length > max ? `${s.slice(0, max)}… (${s.length - max} more characters)` : s);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const scheduleText = (s) => `${s.schedule_text}${s.enabled ? '' : ' (off)'}`;
const OUTCOMES = { success: 'done', running: 'working' };
export const outcome = (status) => OUTCOMES[status] ?? status;
export const queueItem = (m) => drop({ id: m.id, text: clip(m.text, 300), starts_new_chat: m.new_conversation || undefined, held: m.held_reason });
const NO_LIMIT = 'no limit';
export const limitsOf = (agent, limits) =>
  drop({ steps: limits.maxTurns ?? NO_LIMIT, minutes: limits.maxMinutes ?? NO_LIMIT, budget_usd: isSubscription(agent) ? undefined : limits.budgetUsd ?? NO_LIMIT });

export function filesChanged(changed) {
  if (!changed) return undefined;
  const list = (k) => (changed[k]?.length ? changed[k].slice(0, 50) : undefined);
  const out = drop({ added: list('added'), changed: list('changed'), removed: list('removed') });
  return Object.keys(out).length ? out : 'none';
}

/**
 * feat/agent-stand-in: whether the agent takes new work now. When it does not: why, when it is back, and which agent
 * takes the new work of its projects meanwhile (none: their messages wait).
 */
function availabilityOf(fact) {
  if (!fact || fact.available) return { available: true };
  return drop({
    available: false,
    unavailable_reason: reasonWords(fact.reason),
    available_again_at: fact.until,
    takes_new_work_instead: fact.takes_new_work_instead,
  });
}
const outProblem = (agent, fact) =>
  fact && !fact.available ? `${outageText(agent, { ...fact, until: fact.until && Date.parse(fact.until) }, null)}.` : undefined;

const readiness = (agent, s, fact) => {
  if (!s) return { ready: false, ...availabilityOf(fact) };
  const signedIn = Boolean(s.installed && s.loggedIn);
  return drop({
    ready: signedIn && (fact?.available ?? true),
    default_model: s.preferredModel,
    models: s.models?.map((m) => m.id),
    problem: signedIn ? outProblem(agent, fact) : s.message,
    ...availabilityOf(fact),
  });
};

// feat/agent-credits: what each agent has left, and the agents suggested for each task level.
const CREDIT_COMPACT = ['kind', 'held', 'left_percent', 'left_usd', 'cap_usd', 'resets_at', 'available_again_at', 'confidence', 'source', 'updated_at'];
const creditView = (credit, detail) => (detail ? credit : Object.fromEntries(CREDIT_COMPACT.filter((key) => credit?.[key] != null).map((key) => [key, credit[key]])));

/** feat/agent-credits: status without the model lists (detail: false): what an agent needs to choose, and little more. */
function compactAgent(block, { models }) {
  return drop({
    ready: block.ready,
    available: block.available,
    problem: block.problem,
    unavailable_reason: block.unavailable_reason,
    available_again_at: block.available_again_at,
    takes_new_work_instead: block.takes_new_work_instead,
    default_model: block.default_model,
    model_count: block.models?.length,
    models: models ? block.models : undefined,
    thinking_levels: models ? block.thinking_levels : undefined,
    default_effort: block.default_effort,
    credits: block.credits,
  });
}

/**
 * The read model behind the MCP status tool. `detail` (the default here; MCP's status is compact unless asked): every
 * agent's model list, the idle projects and the stuck check, as before. Without it: per agent ready, available,
 * problem, default_model, model_count and credits; working_now; projects_on_stand_in; the task levels with their
 * suggestions; and the number of idle projects. `models`: the model lists in the compact form too.
 */
export async function statusFacts({ includeTaskLevels = false, detail = true, models = false } = {}) {
  const levels = includeTaskLevels ? getTaskLevels() : null;
  const needsOpenRouterModels = getSetting('openrouter_key') || (levels && Object.values(levels).some(({ agent }) => agent === 'openrouter'));
  const [codex, kimi, antigravity, claudeModels, openrouter, openRouterModels, openai, openAiKey] = await Promise.all([
    ...['codex', 'kimi', 'antigravity'].map((agent) => subscriptionStatus(agent).catch(() => null)), listModels().catch(() => null),
    checkOpenRouterKey(), needsOpenRouterModels ? listOpenRouterModels().catch(() => null) : null,
    openAiStatus().catch(() => null), checkOpenAiKey(),
  ]);
  const projects = listProjects();
  const facts = Object.fromEntries(availabilityFacts().map((fact) => [fact.agent, fact]));
  // feat/agent-credits: the key's own limit is kept, so the pages and create_project can use it without asking again.
  recordOpenRouterKey(openrouter);
  const now = Date.now();
  const credits = agentCredits({ now });
  const agents = {
    codex: readiness('codex', codex, facts.codex),
    kimi: readiness('kimi', kimi, facts.kimi),
    antigravity: { ...readiness('antigravity', antigravity, facts.antigravity), ...drop({ thinking_levels: antigravity?.thinkingLevels?.map(({ id }) => id), default_effort: antigravity?.defaultEffort }) },
    claude: drop({
      ready: Boolean(getSetting('api_key')) && facts.claude.available,
      problem: outProblem('claude', facts.claude),
      ...availabilityOf(facts.claude),
      default_model: claudeDefaultModel(),
      models: claudeModels?.models?.map((m) => m.id),
      spent_this_month_usd: round2(monthCost()),
      monthly_cap_usd: getSetting('monthly_cap_usd'),
      paused_by_cap: budgetPaused() || undefined,
    }),
    openrouter: drop({
      ready: openrouter.ok && !budgetPaused('openrouter') && facts.openrouter.available,
      problem: openrouter.ok ? outProblem('openrouter', facts.openrouter) : openrouter.message,
      ...availabilityOf(facts.openrouter),
      default_model: openRouterModels?.default_model,
      models: openRouterModels?.models.map((m) => m.id),
      spent_this_month_usd: openRouterMonthCost(),
      monthly_cap_usd: getSetting('openrouter_monthly_cap_usd'),
      paused_by_cap: budgetPaused('openrouter') || undefined,
      key_limit_remaining_usd: openrouter.remaining,
    }),
    openai: drop({
      ready: Boolean(openAiKey.ok && openai?.installed && openai.loggedIn && facts.openai.available),
      available: facts.openai.available,
      problem: openAiKey.ok ? outProblem('openai', facts.openai) : openAiKey.message,
      ...availabilityOf(facts.openai),
      default_model: openai?.preferredModel,
      models: openai?.models?.map((model) => model.id),
      spent_this_month_usd: openAiMonthCost(),
      monthly_cap_usd: getSetting('openai_monthly_cap_usd'),
      paused_by_cap: budgetPaused('openai') || undefined,
    }),
  };
  for (const agent of Object.keys(agents)) agents[agent].credits = creditView(credits[agent], detail);
  let taskLevels;
  let notSuggested;
  if (levels) {
    const info = {
      codex, kimi, antigravity, claude: paidAgentStatus('claude'), openrouter: { ...paidAgentStatus('openrouter'), default_model: openRouterModels?.default_model },
      openai: { ...openai, ...paidAgentStatus('openai'), ready: Boolean(openai?.installed && openai.loggedIn && getSetting('openai_key')) },
    };
    const { byLevel, notSuggested: skipped } = levelSuggestions({ levels, credits, problems: agentProblems(info, now), now });
    const plain = taskLevelFacts(levels, info, now);
    taskLevels = Object.fromEntries(Object.entries(plain).map(([level, fact]) => [level, { ...fact, suggested_order: byLevel[level] }]));
    notSuggested = skipped;
  }
  const working = workingNow().filter((w) => w.run_id != null).map((w) => ({
    id: w.project_id,
    name: w.project,
    started_at: w.since,
    started_by: w.started_by_label,
  }));
  const idle = idleProjects(projects);
  if (!detail) {
    const keepGoing = keepGoingList(projects);
    const compact = drop({
      app: `Claude Agent Runner ${appVersion()}${SERVER_MODE ? ' (web version)' : ''}`,
      ...Object.fromEntries(Object.entries(agents).map(([agent, block]) => [agent, compactAgent(block, { models })])),
      task_levels: taskLevels,
      not_suggested: notSuggested,
      projects: projects.length,
      idle_projects_count: idle.length,
      keep_going_count: keepGoing?.length,
      more: 'status with detail: true adds every model list, the idle projects with their reasons, the projects that keep going and the stuck check (models: true adds only the model lists).',
    });
    // Always there, even when empty, as in the detailed answer.
    return { ...compact, picture_jobs: pictureStatus(), working_now: working, projects_on_stand_in: projectsOnStandIn() };
  }
  return {
    app: `Claude Agent Runner ${appVersion()}${SERVER_MODE ? ' (web version)' : ''}`,
    ...agents,
    ...(levels && { task_levels: taskLevels, not_suggested: notSuggested }),
    stuck_check: {
      minutes_without_work: getSetting('stuck_minutes') || 'off',
      same_step_times_in_a_row: repeatLimit() || 'off',
    },
    projects: projects.length,
    // feat/agent-stand-in: the projects whose own agent is out, with the agent that does their work meanwhile.
    projects_on_stand_in: projectsOnStandIn(),
    working_now: working,
    // feat/idle-projects: projects that worked in the last 14 days (or keep going) and have nothing to do now, longest
    // idle first: give them their next job.
    idle_projects: idle.map(idleEntry),
    // The projects that continue their plan by itself when nothing waits, and why one does not now.
    keep_going: keepGoingList(projects),
  };
}

/** feat/idle-projects: the projects with "keep going" on (left out when there are none). */
function keepGoingList(projects) {
  const list = projects.filter((p) => p.keep_going).map((p) => drop({ id: p.id, name: p.name, note: p.keep_going_note || undefined }));
  return list.length ? list : undefined;
}

/** feat/idle-projects: a project's idle facts for Claude Code (the zero counts and the yes/no flags left out). */
export const idleEntry = (f) => drop({
  id: f.id,
  name: f.name,
  idle_since: f.idle_since,
  idle_minutes: f.idle_minutes,
  idle_reason: f.idle_reason,
  open_plan_steps: f.open_plan_steps,
  blocked_plan_steps: f.blocked_plan_steps || undefined,
  held_messages: f.held_messages || undefined,
  waiting_messages: f.waiting_messages || undefined,
  keep_going: f.keep_going || undefined,
  keep_going_note: f.keep_going_note || undefined,
});

/** feat/idle-projects: the idle fields of list_projects and get_project, from projectSummary. */
const idleFields = (p, s) => ({
  idle_since: s.idle_since ?? undefined,
  idle_reason: s.idle_reason ?? undefined,
  open_plan_steps: s.open_plan_steps,
  keep_going: p.keep_going ? true : undefined,
  // Why keep going does not continue now (also after it switched itself off).
  keep_going_note: p.keep_going_note || undefined,
});

/** feat/agent-stand-in: the project's own agent, when another agent does its work now. */
const homeAgent = (p) => (p.home_agent && p.home_agent !== p.agent ? p.home_agent : undefined);

/** The read model behind the MCP list_projects tool. */
export function projectListFacts(helpers) {
  return listProjects().map((p) => {
    const s = helpers.projectSummary(p);
    return drop({
      id: p.id,
      name: p.name,
      agent: p.agent,
      home_agent: homeAgent(p),
      model: ['openrouter', 'openai'].includes(p.agent) ? p.model || s.last_run?.model : undefined,
      github_repo: p.github_repo ?? undefined,
      github_base: p.github_base ?? undefined,
      working: Boolean(s.active_run_id),
      queued_messages: s.queued.length || undefined,
      schedule: scheduleText(s),
      run_blocked_reason: s.run_blocked_reason,
      next_scheduled_session: p.enabled ? s.next_run : undefined,
      last_session: s.last_run ? drop({ id: s.last_run.id, status: outcome(s.last_run.status), started_at: s.last_run.started_at, ended_at: s.last_run.ended_at }) : undefined,
      ...idleFields(p, s),
    });
  });
}

/** The read model behind the MCP get_project tool. REST leaves queued message text out. */
export function projectFacts(p, helpers, { includeQueueText = true, initializeMemory = true } = {}) {
  if (initializeMemory) ensureStandardEntries(p.id);
  const s = helpers.projectSummary(p);
  const queue = s.queued.map(queueItem);
  return drop({
    id: p.id,
    name: p.name,
    agent: p.agent,
    home_agent: homeAgent(p),
    agent_note: standInText(p) ?? undefined,
    // feat/agent-stand-in: the task level it was made for (its agent and backup take its work first when it is out).
    task_level: p.task_level || undefined,
    model: p.model || (['openrouter', 'openai'].includes(p.agent) ? s.last_run?.model : undefined),
    effort: p.effort || undefined,
    github_repo: p.github_repo ?? undefined,
    github_base: p.github_base ?? undefined,
    folder: p.folder,
    working: Boolean(s.active_run_id),
    active_session: s.active_run_id ?? undefined,
    ...idleFields(p, s),
    schedule: scheduleText(s),
    run_blocked_reason: s.run_blocked_reason,
    paused_reason: p.paused_reason || undefined,
    limits_per_session: limitsOf(p.agent, s.limits),
    spent_this_month_usd: isSubscription(p.agent) ? undefined : round2(s.month_cost),
    plan: parsePlan(getEntry(p.id, '/memories/plan.md')?.content).map((x) => `[${x.status}] ${x.text}`),
    queue: includeQueueText ? queue : queue.map(({ text, ...item }) => item),
    current_conversation_id: p.conversation_id ?? undefined,
    conversations: recentConversations(p.id, 8).map((c) => ({ id: c.id, title: c.title, sessions: c.runs, last_active: c.last_active })),
  });
}

/** A session allowlist: no messages, logs, model session id, summary or restore data. */
export function runFacts(run, helpers) {
  const row = helpers.runRow(run);
  return {
    id: row.id,
    project_id: row.project_id,
    conversation_id: row.conversation_id ?? null,
    status: row.status,
    started_at: row.started_at,
    ended_at: row.ended_at ?? null,
    cost_usd: isSubscription(row.agent) ? null : row.cost_usd ?? null,
    steps: row.turns ?? null,
    files_changed: filesChanged(row.changed_files) ?? null,
    ...(row.github ? { github: row.github } : {}),
  };
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

function runLimit(raw) {
  if (raw === undefined) return 20;
  const text = String(raw);
  if (!/^\d+$/.test(text) || Number(text) < 1 || !Number.isSafeInteger(Number(text))) {
    throw httpError(400, 'The limit must be a whole number from 1 to 100.');
  }
  return Math.min(100, Number(text));
}

const USAGE_PERIODS = { today: 'today', '7d': '7days', '30d': '30days' };

// feat/agent-credits: what each agent has left, the suggestions and every money figure (spending, caps, costs) are the
// owner's. A demo guest's or a Member's browser cookie also opens /api/v1 and the voice assistant: they get the rest.
const OWNER_ONLY_KEY = /^(picture_jobs|credits|suggested_order|not_suggested|suggested)$|_usd$|^cost/;
/** Whether this request is the owner's: an access token or app grant (the owner makes them), or the owner's session. */
export const ownerRequest = (req) => Boolean(req.accessToken || req.oauthGrant) || !['guest', 'member'].includes(req.session?.role);
/** `value` without the owner-only fields, at any depth. */
export function withoutOwnerFields(value) {
  if (Array.isArray(value)) return value.map(withoutOwnerFields);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !OWNER_ONLY_KEY.test(key)).map(([key, item]) => [key, withoutOwnerFields(item)]));
}
const yes = (value) => ['1', 'true', 'yes'].includes(String(value ?? '').toLowerCase());

async function overview() {
  const status = await statusFacts();
  const agents = Object.fromEntries(Object.keys(AGENTS).map((agent) => [agent, status[agent]]));
  return {
    version: appVersion(),
    mode: SERVER_MODE ? 'web' : 'desktop',
    agents,
    working_now: workingNow().filter((w) => w.run_id != null).map((w) => ({
      id: w.project_id,
      name: w.project,
      agent: w.agent,
      started_at: w.since,
      started_by: w.started_by_label,
      queued_messages: w.queued,
    })),
    projects_on_stand_in: status.projects_on_stand_in,
    queued_messages: Object.fromEntries(listProjects().map((p) => [p.id, queuedMessages(p.id).length])),
  };
}

export function mountPublicApi(app, helpers) {
  const { wrap: wrapOwner, requireProject } = helpers;
  const wrap = (handler) => wrapOwner(async (req, res) => {
    const out = await handler(req, res);
    return ownerRequest(req) ? out : withoutOwnerFields(out);
  });
  mountPictureApi(app);
  app.use('/api/v1', (req, res, next) => {
    if (req.method !== 'GET') return res.status(405).set('Allow', 'GET').json({ error: 'Method not allowed. This API is read-only; use GET.' });
    next();
  });

  app.get('/api/v1/overview', wrap(overview));
  // feat/agent-credits: the MCP status tool's answer (compact; ?detail=true for every model list and the idle
  // projects, ?models=true for only the model lists), with each agent's credits and the suggestions per task level.
  app.get('/api/v1/status', wrap((req) => statusFacts({
    includeTaskLevels: true, detail: yes(req.query.detail), models: yes(req.query.models),
  })));
  app.get('/api/v1/projects', wrap(() => projectListFacts(helpers)));
  app.get('/api/v1/projects/:id', wrap((req) => projectFacts(requireProject(req.params.id), helpers, {
    includeQueueText: false, initializeMemory: !req.oauthGrant,
  })));
  app.get('/api/v1/projects/:id/runs', wrap((req) => {
    const p = requireProject(req.params.id);
    return db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT ?').all(p.id, runLimit(req.query.limit)).map((run) => runFacts(run, helpers));
  }));
  app.get('/api/v1/runs/:id', wrap((req) => {
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(Number(req.params.id));
    if (!run) throw httpError(404, 'Run not found');
    return runFacts(run, helpers);
  }));
  app.get('/api/v1/usage', wrap((req) => {
    const period = String(req.query.period || 'today');
    if (!Object.hasOwn(USAGE_PERIODS, period)) throw httpError(400, 'The period must be today, 7d or 30d.');
    return { ...usageReport(USAGE_PERIODS[period]), period };
  }));
  // feat/activity-log: how the agents spent their time. Steps are only their kind and duration here: their labels are
  // conversation text, which this API leaves out (the owner's /api/activity has them).
  app.get('/api/v1/activity', wrap((req) => activityReport({ ...activityQuery(req.query), labels: 'none', availabilityNow: availabilityFacts() })));
}
