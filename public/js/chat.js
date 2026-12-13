// The conversation view: the runs of one conversation shown as a chat, live while the agent works, with the
// message box. app.js shows it for #/project/:id/chat/:conversation and #/project/:id/chat/new.
import {
  $, $$, esc, md, api, toast, attempt, confirmModal, fmtTime, fmtDuration, fmtCost, agentLabel, agentAvatar, agentBadge, icon, state, isSubscription,
} from './util.js';
// feat/agent-stand-in: another agent may do the project's work while its own is out of usage or credit.
import { answeredNote, onStandIn, ownAgent, waitsForAgent } from './availability.js';
// feat/idle-projects: the standard "Continue the plan" message (the Usage page's button sends it too).
import { CONTINUE_PLAN_MESSAGE } from './idle.js';
// feat/activity-log: step durations, a group's tool time and the live working line.
import { logStepKind, stepTime, stepTimesOf, stepTimeText, stepsTimeSuffix, workingStepText } from './activity.js';
import { modelLabel, modelName } from './modelLabels.js';
import { DRAFT_PREFIX, mayKeepDrafts } from './drafts.js';

/** Log entries that are the agent's working steps; they are folded into an expandable summary. */
const STEP_TYPES = new Set(['tool', 'tool_result', 'tool_error', 'memory']);
/**
 * App notes worth showing in the conversation; the other system lines are bookkeeping. feat/agent-stand-in: another
 * agent does the project's new work, or its own agent takes (or took) the work back.
 */
export const SHOWN_SYSTEM = /^Starting a fresh|^Saved to GitHub:|^The app restarted during this run|plan is done|schedule was paused|does this project's new work|t(?:akes|ook) this project's work back/i;

let view = null;

const isNearBottom = () => !view || view.scroll.scrollHeight - view.scroll.scrollTop - view.scroll.clientHeight < 140;
function scrollToBottom(force = false) {
  if (!view || (!force && !view.stick)) return;
  view.scroll.scrollTop = view.scroll.scrollHeight;
}

/** Turns absolute paths inside the project folder into short relative ones. */
function relativize(text, folder) {
  if (!folder) return text;
  const variants = [folder, folder.replace(/\\/g, '/')].map((f) => f.replace(/[\\/]+$/, ''));
  let out = String(text);
  for (const v of variants) out = out.split(`${v}\\`).join('').split(`${v}/`).join('').split(v).join('.');
  return out;
}

export function closeChat() {
  if (view?.timer) clearInterval(view.timer);
  view?.composerCleanup?.();
  view = null;
}

/** Shows a conversation (a number) or a new, empty one ('new') in `el`. */
export async function renderChat(el, project, conversationId, { stale = () => false, restore = null } = {}) {
  closeChat();
  const isNew = conversationId === 'new';
  const data = isNew ? null : await api('GET', `/api/projects/${project.id}/conversations/${conversationId}`);
  if (stale()) return;
  const writable = !data?.deleted && (isNew || data.current);
  const composer = writable ? composerHtml(project, isNew) : data?.deleted ? '' : readOnlyHtml(project);
  el.innerHTML = `
    <div class="chat${isNew ? ' chat-new' : ''}">
      <div class="chat-scroll" id="chat-scroll">
        <div class="chat-inner">
          ${isNew ? introHtml(project) : ''}
          ${isNew ? composer : ''}
          ${data?.deleted ? `<div class="note info deleted-chat">${icon('trash', 14)}<span>This chat was deleted.</span><button type="button" class="small" id="restore-chat">Bring it back</button></div>` : ''}
          ${data?.earlier ? `<div class="earlier"><button class="linklike" id="load-earlier">Show ${data.earlier} earlier session${data.earlier === 1 ? '' : 's'}</button></div>` : ''}
          <div id="turns"></div>
          <div id="working"></div>
          <div id="moved"></div>
        </div>
      </div>
      ${isNew ? '' : composer}
    </div>`;
  view = {
    projectId: project.id,
    conversationId: isNew ? 'new' : Number(conversationId),
    project,
    el,
    scroll: $('#chat-scroll', el),
    turns: new Map(),
    pending: new Map(),
    timer: null,
    stick: true,
    writable,
    agentInfo: null,
    composerCleanup: null,
    sent: new Set(), // ids of queued messages written (or sent) in this view
  };
  view.scroll.addEventListener('scroll', () => view && (view.stick = isNearBottom()));
  for (const run of data?.runs ?? []) addTurn(run);
  renderQueue();
  renderWorking();
  if (writable) wireComposer(isNew);
  $('#restore-chat', el)?.addEventListener('click', async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    try {
      await restore?.(project.id, Number(conversationId));
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  });
  $('#load-earlier', el)?.addEventListener('click', () => loadEarlier(data.runs[0]?.id));
  $$('[data-suggest]', el).forEach((b) =>
    b.addEventListener('click', () => {
      const input = $('#composer-input');
      input.value = b.dataset.suggest;
      input.dispatchEvent(new Event('input'));
      input.focus();
    })
  );
  if (!isNew) scrollToBottom(true);
  return data;
}

export async function focusChatRun(runId, logId, stale) {
  const shown = view;
  if (!shown) return;
  const focusTarget = () => {
    const turn = shown.turns.get(runId);
    if (!turn) return null;
    return (logId && $(`[data-log="${logId}"]`, turn.el)) || turn.el;
  };
  let target = focusTarget();
  while (!target && $('#load-earlier', shown.el)) {
    const first = Math.min(...shown.turns.keys());
    const loaded = await loadEarlier(first);
    if (!loaded || view !== shown || stale()) return;
    target = focusTarget();
  }
  if (view !== shown || stale()) return;
  if (target) {
    target.scrollIntoView({ block: logId ? 'center' : 'start' });
    target.classList.add('highlight');
    setTimeout(() => target.classList.remove('highlight'), 2500);
    view.stick = isNearBottom();
  }
}

function introHtml(project) {
  const label = agentLabel(project.agent);
  return `<div class="chat-intro">
      <div class="intro-mark">${agentAvatar(project.agent, 26)}</div>
      <h1>What should ${label} do?</h1>
    </div>`;
}

function suggestionsHtml() {
  const suggestions = [
    ['Where are we?', 'What is the current state of the project? Summarise what is done and what comes next, in plain words.'],
    ['Continue the plan', CONTINUE_PLAN_MESSAGE],
    ['Check for problems', 'Check the project for problems and fix the most important one.'],
  ];
  return `<div class="suggestions">${suggestions.map(([t, s]) => `<button type="button" data-suggest="${esc(s)}">${esc(t)}</button>`).join('')}</div>`;
}

const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
const CODEX_EFFORTS = Object.keys(EFFORT_LABELS);

function modelDisplayName(agent, model) {
  const id = String(model?.id ?? '');
  if (agent === 'kimi') return id.split('/').at(-1) || 'Kimi default';
  return model?.display_name ?? model?.name ?? id;
}

function effortDetails(project, info, modelId) {
  const model = info?.models?.find((m) => m.id === modelId);
  let levels;
  if (project.agent === 'kimi') levels = ['low', 'high', 'max'];
  else if (project.agent === 'codex') levels = model?.efforts?.length ? model.efforts.filter((e) => EFFORT_LABELS[e]) : CODEX_EFFORTS;
  else return null;
  if (!levels.length) levels = project.agent === 'kimi' ? ['low', 'high', 'max'] : CODEX_EFFORTS;
  const current = project.effort || project.limits?.effort;
  const selected = levels.includes(current) ? current : levels.includes(model?.defaultEffort) ? model.defaultEffort : levels.includes('high') ? 'high' : levels.at(-1);
  return { levels, selected };
}

export function composerChoicesHtml(project, info = null) {
  const models = (info?.models ?? []).filter((m) => m?.id);
  const current = project.model || project.limits?.model || info?.preferredModel || info?.default_model || models[0]?.id || '';
  if (current && !models.some((m) => m.id === current)) models.unshift({ id: current });
  const options = models.map((m) => `<option value="${esc(m.id)}"${(project.agent === 'openrouter' || project.model) && m.id === current ? ' selected' : ''}>${esc(modelDisplayName(project.agent, m))}</option>`);
  if (project.agent !== 'openrouter') {
    const automatic = info?.preferredModel || info?.default_model || (!project.model && current);
    const label = modelLabel(modelName(models, automatic), info?.claude_default_choice);
    options.unshift(`<option value=""${project.model ? '' : ' selected'}>${esc(label)}</option>`);
  } else if (!current) options.unshift(`<option value="" selected>${esc(agentLabel(project.agent))} default</option>`);
  const effort = effortDetails(project, info, current);
  // feat/agent-stand-in: the choices are for the project's own agent; another agent standing in keeps its own.
  const away = onStandIn(project);
  const awayTitle = away ? `${project.queued?.find(waitsForAgent)?.held_reason ?? `${agentLabel(project.agent)} does this project's work instead of ${agentLabel(ownAgent(project))} for now.`} Choose ${agentLabel(ownAgent(project))}'s model and thinking in Setup.` : '';
  return `<span class="composer-choice model-choice"><select id="composer-model" aria-label="Model" title="${esc(awayTitle || `Choose ${agentLabel(project.agent)} model`)}"${info && !away ? '' : ' disabled'}>${options.join('')}</select>${icon('chevron', 12)}</span>
    ${effort ? `<span class="composer-choice effort-choice"><select id="composer-effort" aria-label="Thinking effort" title="${esc(awayTitle || 'Choose thinking effort')}"${away ? ' disabled' : ''}>${effort.levels.map((level) => `<option value="${level}"${level === effort.selected ? ' selected' : ''}>${EFFORT_LABELS[level]}</option>`).join('')}</select>${icon('chevron', 12)}</span>` : ''}`;
}

function sessionSummary(project) {
  const steps = project.limits ? project.limits.maxTurns : project.turn_limit ?? state.settings?.default_turn_limit ?? 50;
  const minutes = project.limits ? project.limits.maxMinutes : project.max_minutes ?? state.settings?.default_max_minutes ?? 60;
  const stepText = steps ? `${steps} step${Number(steps) === 1 ? '' : 's'}` : 'No step limit';
  const timeText = minutes ? `${minutes} min` : 'No time limit';
  const who = onStandIn(project) ? `${agentLabel(project.agent)} (instead of ${agentLabel(ownAgent(project))} for now)` : agentLabel(project.agent);
  return `${who} · ${stepText} · ${timeText} per session`;
}

export function composerHtml(project, isNew) {
  const label = agentLabel(project.agent);
  return `<div class="composer-wrap">
      <div class="queue" id="queue" hidden></div>
      <div class="github-card-slot" id="github-card" hidden></div>
      <form class="composer" id="composer">
        <textarea id="composer-input" rows="1" placeholder="${isNew ? `Tell ${label} what to do…` : `Reply to ${label}…`}" aria-label="Message for ${label}"></textarea>
        <div class="composer-bar">
          <div class="composer-info">
            <span class="composer-agent">${agentAvatar(project.agent, 16)}</span>
            <span class="composer-choices" id="composer-choices">${composerChoicesHtml(project)}</span>
          </div>
          <div class="composer-actions">
            <button type="submit" class="send-btn" id="composer-send" title="Send (Enter)" aria-label="Send" disabled>${icon('send', 18)}</button>
            <button type="button" class="send-btn stop-btn" id="composer-stop" title="Stop the agent" aria-label="Stop the agent" hidden>${icon('stop', 15)}</button>
          </div>
        </div>
      </form>
      ${isNew ? suggestionsHtml() : ''}
      <a class="composer-hint" id="composer-hint" href="#/project/${project.id}/setup" title="Open project Setup">${esc(sessionSummary(project))}</a>
    </div>`;
}

function readOnlyHtml(project) {
  const current = project.conversation_id;
  return `<div class="composer-wrap"><div class="readonly-bar">${icon('clock', 14)} This is an earlier conversation.
      ${current ? `<a href="#/project/${project.id}/chat/${current}">Go to the current conversation</a> or` : ''}
      <a href="#/project/${project.id}/chat/new">start a new chat</a>.</div></div>`;
}

function branchIcon() {
  return '<svg class="ic github-branch-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10M18 8a9 9 0 0 1-9 9"/></svg>';
}

export function githubCardHtml(runs, project) {
  if (!project?.github_repo) return '';
  const run = [...runs].sort((a, b) => Number(a.id) - Number(b.id)).reverse().find((r) => r.github);
  if (!run) return '';
  const github = run.github;
  const pr = github.pull_request;
  const branch = github.branch || run.github_branch;
  const commit = github.commit || '';
  if (!branch && !commit && !pr) return '';
  const repo = `https://github.com/${project.github_repo}`;
  const prUrl = pr ? pr.url || `${repo}/pull/${encodeURIComponent(pr.number)}` : null;
  const rawState = pr?.draft ? 'draft' : pr?.merged ? 'merged' : String(pr?.state ?? 'open').toLowerCase();
  const state = Object.hasOwn({ open: 1, draft: 1, merged: 1, closed: 1 }, rawState) ? rawState : 'open';
  const stateLabel = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' }[state];
  return `<section class="github-card" aria-label="GitHub summary">
    <div class="github-card-main">
      <div class="github-branch">${branchIcon()}<span>${esc(project.github_base || 'main')} <span class="github-arrow">←</span> ${esc(branch || 'Unknown branch')}</span></div>
      <div class="github-card-facts">
        ${pr ? `<a class="github-pr-number" href="${esc(prUrl)}" target="_blank" rel="noopener">#${esc(pr.number)}</a><span class="github-pr-state ${state}">${stateLabel}</span>` : '<span class="github-no-pr">No pull request yet</span>'}
        ${commit ? `<a class="github-commit mono" href="${esc(repo)}/commit/${encodeURIComponent(commit)}" target="_blank" rel="noopener" title="${esc(commit)}">${esc(commit.slice(0, 7))}</a>` : ''}
      </div>
    </div>
    ${prUrl ? `<a class="btn small github-view-pr" href="${esc(prUrl)}" target="_blank" rel="noopener">View PR</a>` : ''}
  </section>`;
}

function renderGitHubCard() {
  const slot = $('#github-card', view?.el);
  if (!slot || !view) return;
  const html = githubCardHtml([...view.turns.values()].map((turn) => turn.run), view.project);
  slot.innerHTML = html;
  slot.hidden = !html;
}

// ---------- Runs ("turns") ----------

function addTurn(run, { prepend = false } = {}) {
  if (view.turns.has(run.id)) return updateTurn(run);
  const el = document.createElement('section');
  el.className = 'turn';
  el.dataset.run = run.id;
  el.innerHTML = `${run.user_message ? '' : dividerHtml(run)}<div class="turn-body"></div><div class="turn-end"></div>`;
  const turns = $('#turns', view.el);
  if (prepend) turns.prepend(el);
  else turns.append(el);
  const turn = {
    run, el, body: $('.turn-body', el), end: $('.turn-end', el), lastSeq: 0, group: null,
    // feat/activity-log: step records by log line, the step rows shown, the newest step, and the step that waits for
    // the next line to estimate its time.
    steps: stepTimesOf(run), rows: new Map(), live: null, gap: null,
  };
  view.turns.set(run.id, turn);
  for (const e of run.logs ?? []) appendEntry(turn, e);
  for (const e of view.pending.get(run.id) ?? []) appendEntry(turn, e);
  view.pending.delete(run.id);
  if (run.status !== 'running') {
    closeGroup(turn);
    closeStepTimes(turn);
  }
  renderTurnEnd(turn);
  renderGitHubCard();
  return turn;
}

function updateTurn(run) {
  const turn = view.turns.get(run.id);
  turn.run = run;
  for (const [seq, step] of stepTimesOf(run)) turn.steps.set(seq, step);
  for (const e of run.logs ?? []) appendEntry(turn, e);
  const groups = new Set();
  for (const entry of turn.rows.values()) {
    showStepTime(turn, entry, { summary: false });
    groups.add(entry.group);
  }
  for (const g of groups) showGroupSummary(g);
  if (run.status !== 'running') {
    closeGroup(turn);
    closeStepTimes(turn);
  }
  renderTurnEnd(turn);
  renderGitHubCard();
  return turn;
}

function dividerHtml(run) {
  // feat/idle-projects: 'continue' = a session that keep going started.
  const label = run.trigger === 'schedule' ? 'Scheduled session' : run.trigger === 'manual' ? 'Session started with "Run now"'
    : run.trigger === 'continue' ? 'Keep going session' : 'Session';
  return `<div class="turn-divider"><span>${icon('clock', 13)} ${label} · ${esc(fmtTime(run.started_at))} · ${agentBadge(run.agent ?? view.project.agent)} · Started by ${esc(run.started_by_label ?? 'Not recorded')}</span></div>`;
}

function appendEntry(turn, e) {
  if (e.seq <= turn.lastSeq) return;
  turn.lastSeq = e.seq;
  noteNextLine(turn, e);
  if (STEP_TYPES.has(e.type)) {
    addStep(turn, e);
    return;
  }
  const html = entryHtml(turn, e);
  if (!html) return;
  closeGroup(turn);
  turn.body.insertAdjacentHTML('beforeend', html);
}

function entryHtml(turn, e) {
  const agent = turn.run.agent ?? view.project.agent;
  switch (e.type) {
    case 'user':
      return `<div class="msg user" data-log="${e.seq}"><div class="bubble" title="${esc(fmtTime(e.ts))}">${esc(e.content)}</div></div>`;
    case 'assistant':
      return `<div class="msg agent" data-log="${e.seq}">${agentAvatar(agent)}<div class="prose markdown">${md(relativize(e.content, view.project.folder))}</div></div>`;
    case 'prompt':
      return turn.run.user_message ? '' : `<details class="instructions"><summary>Instructions the app gave ${agentLabel(agent)}</summary><pre>${esc(e.content)}</pre></details>`;
    case 'warning':
      return e.content === 'Stopped by the owner.' ? '' : `<div class="note warn">${icon('alert', 14)}<span>${esc(e.content)}</span></div>`;
    case 'system':
      // A new chat is obviously a fresh session; other reasons (a changed model, a long session) are worth showing.
      if (turn.run.user_message && /^Starting a fresh .*\((no previous session|a fresh session was requested)\)/.test(e.content)) return '';
      return SHOWN_SYSTEM.test(e.content) ? `<div class="note">${esc(e.content)}</div>` : '';
    default:
      // "error" and "result" are summed up in the line under the run.
      return '';
  }
}

const SUMMARY_COUNT = { edit: 'edited', command: 'commands', read: 'read', search: 'searches', web: 'searches', memory: 'memory' };
export function summarizeSteps(entries) {
  const counts = { edited: 0, commands: 0, read: 0, searches: 0, memory: 0, other: 0 };
  for (const entry of entries) counts[SUMMARY_COUNT[logStepKind(entry)] ?? 'other']++;
  const parts = [];
  if (counts.edited) parts.push(`edited ${counts.edited} file${counts.edited === 1 ? '' : 's'}`);
  if (counts.commands) parts.push(`ran ${counts.commands} command${counts.commands === 1 ? '' : 's'}`);
  if (counts.read) parts.push(`read ${counts.read} file${counts.read === 1 ? '' : 's'}`);
  if (counts.searches) parts.push(`made ${counts.searches} search${counts.searches === 1 ? '' : 'es'}`);
  if (counts.memory) parts.push(`used ${counts.memory} memory step${counts.memory === 1 ? '' : 's'}`);
  if (counts.other && parts.length) parts.push(`${counts.other} other step${counts.other === 1 ? '' : 's'}`);
  if (!parts.length) return `${counts.other} step${counts.other === 1 ? '' : 's'}`;
  const label = parts.join(', ');
  return label[0].toUpperCase() + label.slice(1);
}

function addStep(turn, e) {
  if (!turn.group) {
    const box = document.createElement('details');
    box.className = 'steps';
    box.open = turn.run.status === 'running';
    box.innerHTML = `<summary>${icon('chevron', 13)}<span class="steps-label"></span></summary><div class="steps-list"></div>`;
    box.addEventListener('toggle', () => {
      if (!box.dataset.auto) box.dataset.touched = '1';
      delete box.dataset.auto;
    });
    turn.body.append(box);
    turn.group = { box, list: $('.steps-list', box), entries: [], last: null };
  }
  const g = turn.group;
  const text = relativize(e.content, view.project.folder);
  if (e.type === 'tool' || e.type === 'memory') {
    const [first, ...rest] = text.split('\n');
    const row = document.createElement('div');
    row.className = `step ${e.type}`;
    row.innerHTML = `<span class="step-dot"></span><span class="step-text">${esc(first)}</span><span class="step-time"></span>${rest.length ? `<pre class="step-more">${esc(rest.join('\n'))}</pre>` : ''}`;
    g.list.append(row);
    g.last = row;
    // feat/activity-log: the step's time comes from its record, else from the gap to the next log line.
    const entry = { type: e.type, content: first, seq: e.seq, startMs: Date.parse(e.ts), endMs: null, ms: null, exact: false, kind: logStepKind({ type: e.type, content: first }), row, group: g };
    g.entries.push(entry);
    turn.rows.set(e.seq, entry);
    turn.live = entry;
    showStepTime(turn, entry, { summary: false });
    if (entry.ms == null && !turn.steps.get(e.seq)) turn.gap = entry;
  } else {
    const long = text.length > 200 || text.split('\n').length > 3;
    const out = document.createElement(long ? 'details' : 'div');
    out.className = `step-out${e.type === 'tool_error' ? ' bad' : ''}`;
    out.innerHTML = long ? `<summary>${esc(text.split('\n')[0].slice(0, 120))} …</summary><pre>${esc(text)}</pre>` : `<pre>${esc(text)}</pre>`;
    (g.last ?? g.list).append(out);
  }
  showGroupSummary(g);
}

/** A steps group's folded summary: what it did and, when known, how long its steps took ("Ran 3 commands · 2m 10s"). */
function showGroupSummary(g) {
  const label = $('.steps-label', g.box);
  if (label) label.textContent = summarizeSteps(g.entries) + stepsTimeSuffix(g.entries);
}

// ---------- Step times (feat/activity-log) ----------

/** Shows a step row's time: its record's duration, else the estimate; refreshes its group's summary. */
function showStepTime(turn, entry, { summary = true } = {}) {
  const step = turn.steps.get(entry.seq);
  if (step) {
    entry.kind = step.kind ?? entry.kind;
    if (step.startMs != null) entry.startMs = step.startMs;
    if (step.ms != null) Object.assign(entry, { ms: step.ms, endMs: step.endMs, exact: true });
  }
  const { text, title } = stepTimeText(entry);
  const cell = $('.step-time', entry.row);
  if (cell && cell.textContent !== text) {
    cell.textContent = text;
    cell.title = title;
  }
  if (summary) showGroupSummary(entry.group);
}

/**
 * A new log line: the step waiting for it gets its estimated time (the gap to this line), and the newest step counts
 * as ended once a line that is not a step comes after it (its output, or the agent's reply).
 */
function noteNextLine(turn, e) {
  const at = Date.parse(e.ts);
  if (!Number.isFinite(at)) return;
  const waiting = turn.gap;
  turn.gap = null;
  if (waiting && !waiting.exact && waiting.ms == null && !turn.steps.get(waiting.seq)) {
    Object.assign(waiting, { ms: Math.max(0, at - waiting.startMs), endMs: at });
    showStepTime(turn, waiting);
  }
  if (turn.live && turn.live.endMs == null && e.type !== 'tool' && e.type !== 'memory') turn.live.endMs = at;
}

/** A finished run: the last step without a record ends when the agent stopped; nothing is live any more. */
function closeStepTimes(turn) {
  const end = Date.parse(turn.run.agent_ended_at ?? turn.run.ended_at ?? '');
  const waiting = turn.gap;
  turn.gap = null;
  turn.live = null;
  if (waiting && waiting.ms == null && Number.isFinite(end)) {
    Object.assign(waiting, { ms: Math.max(0, end - waiting.startMs), endMs: end });
    showStepTime(turn, waiting);
  }
}

/** Ends the current steps group; it folds up unless the owner opened or closed it by hand. */
function closeGroup(turn) {
  const g = turn.group;
  if (!g) return;
  if (!g.box.dataset.touched && g.box.open) {
    g.box.dataset.auto = '1';
    g.box.open = false;
  }
  turn.group = null;
}

function filesHtml(changed) {
  if (!changed) return '';
  const items = [
    ...changed.added.map((f) => `<div class="a">+ ${esc(f)}</div>`),
    ...changed.changed.map((f) => `<div class="m">~ ${esc(f)}</div>`),
    ...changed.removed.map((f) => `<div class="d">− ${esc(f)}</div>`),
  ];
  return `<div class="files">${items.join('')}</div>`;
}

/** feat/agent-stand-in: "Kimi answered because ChatGPT is out of usage." on a turn another agent did. */
function answeredHtml(run) {
  const own = ownAgent(view.project);
  const note = answeredNote(run.agent, own, state.agentsAvailability?.[own], { running: run.status === 'running' });
  return note ? `<div class="end-note">${esc(note)}</div>` : '';
}

function renderTurnEnd(turn) {
  const r = turn.run;
  const starter = r.user_message ? `<span class="end-started">Started by ${esc(r.started_by_label ?? 'Not recorded')}</span>` : '';
  if (r.status === 'running') {
    turn.end.innerHTML = (starter ? `<div class="end-row running">${starter}</div>` : '') + answeredHtml(r);
    return;
  }
  const agent = r.agent ?? view.project.agent;
  const head = {
    success: `${icon('check', 14)} Done`,
    stopped: `${icon('stop', 12)} Stopped`,
    interrupted: `${icon('clock', 14)} Interrupted by restart`,
    limit_reached: `${icon('clock', 14)} ${esc(r.error ?? 'Limit reached')}`,
    skipped: `${icon('clock', 14)} Skipped`,
  }[r.status] ?? `${icon('alert', 14)} Did not finish`;
  const facts = [
    r.duration_ms != null ? fmtDuration(r.duration_ms) : null,
    r.turns ? `${r.turns} step${r.turns === 1 ? '' : 's'}` : null,
    isSubscription(agent) ? null : r.cost_usd != null ? fmtCost(r.cost_usd) : null,
  ].filter(Boolean);
  const changed = r.changed_count ?? 0;
  const canRestore = r.restore_available && !view.project.active_run_id;
  const github = r.github;
  const repo = view.project.github_repo ? `https://github.com/${view.project.github_repo}` : null;
  const githubLinks = repo && github?.commit ? [
    github.pull_request ? `<a href="${esc(github.pull_request.url)}" target="_blank" rel="noopener">pull request #${github.pull_request.number}</a>` : '',
    `<a href="${esc(repo)}/tree/${encodeURIComponent(github.branch)}" target="_blank" rel="noopener">${esc(github.branch)}</a>`,
    `<a href="${esc(repo)}/commit/${esc(github.commit)}" target="_blank" rel="noopener">${esc(github.commit.slice(0, 10))}</a>`,
  ].filter(Boolean) : [];
  turn.end.innerHTML = `
    <div class="end-row ${esc(r.status)}">
      <span class="end-head">${head}</span>
      ${starter}
      ${facts.length ? `<span class="end-facts">${facts.map(esc).join(' · ')}</span>` : ''}
      ${changed ? `<button type="button" class="linklike" data-files>${icon('file', 13)} ${changed} file${changed === 1 ? '' : 's'} changed</button>` : ''}
      ${canRestore && (changed || r.status !== 'success') ? `<button type="button" class="linklike" data-restore>${icon('undo', 13)} Undo: restore the folder to before this</button>` : ''}
    </div>
    ${github?.error ? `<div class="end-error">Not saved to GitHub: ${esc(github.error)}</div>` : githubLinks.length ? `<div class="end-note">Saved to GitHub: ${githubLinks.join(' · ')}</div>` : ''}
    ${r.error && !['success', 'stopped', 'interrupted', 'limit_reached'].includes(r.status) ? `<div class="end-error">${esc(r.error)}</div>` : ''}
    ${answeredHtml(r)}
    ${r.agent_note ? `<div class="end-note">The agent did not write a progress note, so the app added one to the project's memory.</div>` : ''}
    <div class="end-files" hidden>${filesHtml(r.changed_files)}</div>`;
  turn.end.querySelector('[data-files]')?.addEventListener('click', () => {
    const box = turn.end.querySelector('.end-files');
    box.hidden = !box.hidden;
  });
  turn.end.querySelector('[data-restore]')?.addEventListener('click', () => restoreBefore(r));
}

async function restoreBefore(run) {
  const ok = await confirmModal(
    'Restore the project folder?',
    `The folder <b>${esc(view.project.folder)}</b> will be put back exactly as it was before this session started. All changes made since then (by this session, later sessions or yourself) will be lost. The project's memory is not changed.`,
    'Restore folder'
  );
  if (!ok) return;
  const r = await attempt(() => api('POST', `/api/runs/${run.id}/restore`));
  if (!r) return;
  if (r.problems?.length) toast(`Folder restored, but ${r.problems.length} file(s) are open in another program and could not be replaced: ${r.problems.slice(0, 3).join(', ')}`, 'error');
  else if (r.github?.error) toast(`Folder restored. Not saved to GitHub: ${r.github.error}`, 'error');
  else if (r.github?.pushed) toast('Folder restored and saved to GitHub.');
  else toast('The folder was restored.');
}

async function loadEarlier(firstRunId) {
  if (!view || !firstRunId) return null;
  const shown = view;
  const data = await attempt(() => api('GET', `/api/projects/${view.projectId}/conversations/${view.conversationId}?before=${firstRunId}`));
  if (!data || view !== shown) return null;
  const height = view.scroll.scrollHeight;
  for (const run of [...data.runs].reverse()) addTurn(run, { prepend: true });
  view.scroll.scrollTop += view.scroll.scrollHeight - height;
  const box = $('.earlier', view.el);
  if (!data.earlier) box?.remove();
  else {
    box.innerHTML = `<button class="linklike" id="load-earlier">Show ${data.earlier} earlier session${data.earlier === 1 ? '' : 's'}</button>`;
    $('#load-earlier', box).addEventListener('click', () => loadEarlier(data.runs[0]?.id));
  }
  return data;
}

// ---------- Working indicator, waiting messages, message box ----------

function activeTurn() {
  return [...view.turns.values()].find((t) => t.run.status === 'running') ?? null;
}

function renderWorking() {
  if (!view) return;
  const box = $('#working', view.el);
  const turn = activeTurn();
  renderComposerState();
  clearInterval(view.timer);
  view.timer = null;
  if (!turn) {
    box.innerHTML = '';
    return;
  }
  const since = new Date(turn.run.started_at).getTime();
  const tick = () => {
    const el = $('.working-time', box);
    if (el) el.textContent = fmtDuration(Date.now() - since);
    // feat/activity-log: what the newest step is doing, or how long since it ended.
    const step = $('.working-step', box);
    if (step) {
      step.textContent = workingStepText(turn.live);
      step.hidden = !step.textContent;
    }
  };
  box.innerHTML = `<div class="working"><span class="spinner"></span><span>${agentLabel(turn.run.agent ?? view.project.agent)} is working</span><span class="working-time"></span><span class="working-step" hidden></span></div>`;
  tick();
  view.timer = setInterval(tick, 1000);
}

/** The messages waiting for their turn, above the message box (the same queue in every view of the project). */
function renderQueue() {
  if (!view?.writable) return;
  const box = $('#queue', view.el);
  if (!box) return;
  const items = view.project.queued ?? [];
  box.hidden = !items.length;
  if (!items.length) {
    box.innerHTML = '';
    return;
  }
  const label = agentLabel(activeTurn()?.run.agent ?? view.project.agent);
  const held = items.filter((m) => m.held_reason).length;
  const waiting = items.length - held;
  // feat/agent-stand-in: messages that wait for an agent to be back start by themselves.
  const forAgent = items.filter(waitsForAgent).length;
  const sub = !waiting && forAgent === held
    ? `They start by themselves when ${agentLabel(ownAgent(view.project))} is back, or when another agent can take them.`
    : !waiting
    ? 'Not sent yet. Send them when you are ready, or remove them.'
    : view.project.active_run_id
      ? `${label} gets them one at a time, each when it finishes its current reply.`
      : `Sending to ${label}…`;
  box.innerHTML = `
    <div class="queue-head">
      <span class="queue-title">${icon('list', 14)} ${items.length === 1 ? '1 message' : `${items.length} messages`} in the queue</span>
      <span class="queue-sub">${esc(sub)}</span>
      <span class="queue-head-actions">
        ${held > 1 ? '<button type="button" class="linklike" data-q-send-all>Send all</button>' : ''}
        ${items.length > 1 ? '<button type="button" class="linklike" data-q-clear>Remove all</button>' : ''}
      </span>
    </div>
    <ol class="queue-list">${items
      .map(
        (m, i) => `<li class="queue-item${m.held_reason ? ' held' : ''}" data-q="${m.id}">
          <span class="queue-num">${i + 1}</span>
          <div class="queue-body">
            ${m.new_conversation ? `<span class="queue-tag">${icon('plus', 11)} Starts a new chat</span>` : ''}
            <div class="queue-text">${esc(m.text)}</div>
            ${m.held_reason ? `<div class="queue-held">${icon('alert', 12)}<span>${esc(m.held_reason)}</span></div>` : ''}
          </div>
          <div class="queue-actions">
            ${m.held_reason ? `<button type="button" class="small" data-q-send title="Give this message to ${label} now">${icon('send', 12)} Send</button>` : ''}
            <button type="button" class="icon-btn" data-q-edit title="Edit: take this message back into the message box" aria-label="Edit">${icon('edit', 14)}</button>
            <button type="button" class="icon-btn" data-q-remove title="Remove it from the queue" aria-label="Remove">${icon('x', 14)}</button>
          </div>
        </li>`
      )
      .join('')}</ol>`;
  const itemOf = (el) => items.find((m) => m.id === Number(el.closest('[data-q]').dataset.q));
  box.querySelectorAll('[data-q-remove]').forEach((b) => b.addEventListener('click', () => takeOutOfQueue(itemOf(b))));
  box.querySelectorAll('[data-q-edit]').forEach((b) => b.addEventListener('click', () => takeOutOfQueue(itemOf(b), { edit: true })));
  box.querySelectorAll('[data-q-send]').forEach((b) => b.addEventListener('click', () => sendHeld(itemOf(b))));
  $('[data-q-send-all]', box)?.addEventListener('click', () => sendHeld(null));
  $('[data-q-clear]', box)?.addEventListener('click', clearQueueAll);
}

/** "Remove", or "Edit": the message leaves the queue and goes back into the message box. */
async function takeOutOfQueue(item, { edit = false } = {}) {
  if (!view || !item) return;
  const projectId = view.projectId;
  if (!(await attempt(() => api('DELETE', `/api/projects/${projectId}/queue/${item.id}`)))) return;
  if (!view || view.projectId !== projectId) return;
  view.project.queued = (view.project.queued ?? []).filter((m) => m.id !== item.id);
  renderQueue();
  const input = $('#composer-input', view.el);
  if (edit && input) {
    input.value = input.value.trim() ? `${input.value.replace(/\s+$/, '')}\n\n${item.text}` : item.text;
    input.dispatchEvent(new Event('input'));
    input.focus();
  }
}

/** "Send" for held messages (one, or all with `item` null). The queue and the chat update through server events. */
async function sendHeld(item) {
  if (!view) return;
  const projectId = view.projectId;
  const held = item ? [item] : (view.project.queued ?? []).filter((m) => m.held_reason);
  held.forEach((m) => view.sent.add(m.id));
  await attempt(() => api('POST', item ? `/api/projects/${projectId}/queue/${item.id}/send` : `/api/projects/${projectId}/queue/send`));
}

async function clearQueueAll() {
  if (!view) return;
  const projectId = view.projectId;
  const count = (view.project.queued ?? []).length;
  if (!(await confirmModal('Remove all queued messages?', `The ${count} messages in the queue will not be sent to ${esc(agentLabel(view.project.agent))}.`, 'Remove all'))) return;
  if (!(await attempt(() => api('DELETE', `/api/projects/${projectId}/queue`)))) return;
  if (view?.projectId !== projectId) return;
  view.project.queued = [];
  renderQueue();
}

/** The message box tells whether a message starts the agent now or waits in the queue. */
function renderComposerState() {
  if (!view?.writable) return;
  const input = $('#composer-input', view.el);
  if (!input) return;
  const label = agentLabel(activeTurn()?.run.agent ?? view.project.agent);
  const busy = Boolean(view.project.active_run_id);
  const isNew = view.conversationId === 'new';
  input.placeholder = busy ? `${label} is working. Add a message to the queue…` : isNew ? `Tell ${label} what to do…` : `Reply to ${label}…`;
  const send = $('#composer-send', view.el);
  send.hidden = busy;
  send.title = 'Send (Enter)';
  send.setAttribute('aria-label', busy ? 'Add to the queue with Enter' : 'Send');
  const stop = $('#composer-stop', view.el);
  if (stop) stop.hidden = !busy;
}

function renderComposerHint() {
  const hint = $('#composer-hint', view?.el);
  if (hint && view) hint.textContent = sessionSummary(view.project);
}

export async function saveComposerChoice(project, field, value) {
  if (!['model', 'effort'].includes(field)) throw new Error('Unknown project option.');
  return api('PUT', `/api/projects/${project.id}`, { [field]: value });
}

export function wireComposerChoices(root, project, info = null, onSaved = () => {}) {
  const wire = (selector, field) => {
    const select = $(selector, root);
    if (!select) return;
    let saved = select.value;
    let saving = false;
    select.addEventListener('change', async () => {
      const value = select.value;
      if (saving || value === saved) return;
      saving = true;
      select.disabled = true;
      try {
        const updated = await saveComposerChoice(project, field, value);
        saved = value;
        project[field] = updated[field];
        onSaved(updated, field);
      } catch (err) {
        select.value = saved;
        toast(err.message, 'error');
      } finally {
        saving = false;
        select.disabled = false;
      }
    });
  };
  wire('#composer-model', 'model');
  wire('#composer-effort', 'effort');
}

function mountComposerChoices() {
  const box = $('#composer-choices', view?.el);
  if (!box || !view) return;
  box.innerHTML = composerChoicesHtml(view.project, view.agentInfo);
  wireComposerChoices(box, view.project, view.agentInfo, (updated) => {
    if (!view || updated.id !== view.projectId) return;
    view.project = updated;
    if (state.project?.id === updated.id) state.project = updated;
    renderComposerHint();
    mountComposerChoices();
  });
}

async function loadComposerChoices() {
  const shown = view;
  const project = shown?.project;
  if (!project) return;
  try {
    let info;
    if (project.agent === 'claude') {
      state.models ??= await api('GET', '/api/models');
      info = { ...state.models, default_model: state.settings?.default_model, claude_default_choice: state.settings?.claude_default_choice };
    } else if (project.agent === 'openrouter') {
      info = await api('GET', '/api/agents/openrouter/models');
    } else {
      const data = await api('GET', project.agent === 'openai' ? '/api/agents' : `/api/agents?agent=${encodeURIComponent(project.agent)}`);
      info = data?.[project.agent] ?? null;
    }
    if (view !== shown) return;
    view.agentInfo = info;
    mountComposerChoices();
  } catch {
    // The saved model still appears in the chip; Setup remains available if the model list cannot be loaded.
  }
}

// Unsent text in the message box is kept in this browser, so a reload or a crash of the browser does not lose it. In the
// web version only for the person signed in (drafts.js): signing out removes it.
function loadDraft(key) {
  if (key in state.drafts) return state.drafts[key];
  // The web version reads kept text only once this page knows it is this person's (not when /api/state failed).
  if (state.serverMode !== false && !mayKeepDrafts()) return '';
  try {
    return localStorage.getItem(DRAFT_PREFIX + key) ?? '';
  } catch {
    return '';
  }
}

function saveDraft(key, text) {
  state.drafts[key] = text;
  // ...and saves it only then: before that, or once someone else is signed in, it stays in this page only.
  if (state.serverMode !== false && !mayKeepDrafts()) return;
  try {
    if (text.trim()) localStorage.setItem(DRAFT_PREFIX + key, text);
    else localStorage.removeItem(DRAFT_PREFIX + key);
  } catch {
    /* storage blocked or full: the draft stays in this page only */
  }
}

function wireComposer(isNew) {
  const form = $('#composer', view.el);
  const input = $('#composer-input', view.el);
  const send = $('#composer-send', view.el);
  const key = `${view.projectId}:${view.conversationId}`;
  const resize = () => {
    input.style.height = 'auto';
    const contentHeight = input.scrollHeight;
    const maxHeight = Math.max(1, Math.round(window.innerHeight * 0.4));
    input.style.height = `${Math.min(contentHeight, maxHeight)}px`;
    input.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
    send.disabled = !input.value.trim();
  };
  const resizeWithWindow = () => resize();
  window.addEventListener('resize', resizeWithWindow);
  view.composerCleanup = () => window.removeEventListener('resize', resizeWithWindow);
  input.value = loadDraft(key);
  resize();
  input.addEventListener('input', () => {
    saveDraft(key, input.value);
    resize();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = input.value.trim();
    if (!message || send.disabled) return;
    send.disabled = true;
    const projectId = view.projectId;
    const conversation = view.conversationId;
    try {
      const r = await api('POST', `/api/projects/${projectId}/chat`, { message, new_conversation: isNew });
      saveDraft(key, '');
      if (!view || view.projectId !== projectId || view.conversationId !== conversation) return;
      input.value = '';
      resize();
      if (r.queued) {
        view.sent.add(r.item.id);
        if (!(view.project.queued ?? []).some((m) => m.id === r.item.id)) view.project.queued = [...(view.project.queued ?? []), r.item];
        renderQueue();
      } else if (isNew || r.conversationId !== conversation) {
        location.hash = `#/project/${projectId}/chat/${r.conversationId}`;
      } else {
        view.project.active_run_id = r.runId;
        const run = await api('GET', `/api/runs/${r.runId}`);
        if (!view || view.conversationId !== conversation) return;
        addTurn(run);
        renderWorking();
        scrollToBottom(true);
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      resize();
    }
  });
  $('#composer-stop', view.el).addEventListener('click', async () => {
    if (!(await confirmModal('Stop the agent?', 'It stops right away. Changes it already made stay in the folder; you can undo the whole session with "Undo" under it.', 'Stop'))) return;
    await attempt(() => api('POST', `/api/projects/${view.projectId}/stop`), 'Stopping…');
  });
  mountComposerChoices();
  loadComposerChoices();
  if (!('ontouchstart' in window)) input.focus();
}

// ---------- Live updates (called by app.js for server events) ----------

export function chatOnLog(entry) {
  if (!view || entry.projectId !== view.projectId) return;
  const turn = view.turns.get(entry.runId);
  if (turn) {
    appendEntry(turn, entry);
    scrollToBottom();
    return;
  }
  // A run of this conversation that is not shown yet (it is being loaded): keep its lines until it is.
  if (entry.conversationId !== view.conversationId) return;
  if (!view.pending.has(entry.runId)) view.pending.set(entry.runId, []);
  const lines = view.pending.get(entry.runId);
  if (lines.length < 5000) lines.push(entry);
}

/** feat/activity-log: a step ended (SSE 'step'): its row shows how long it took, and the working line knows. */
export function chatOnStep(ev) {
  if (!view || ev?.projectId !== view.projectId || ev.step?.log_seq == null) return;
  const turn = view.turns.get(ev.runId);
  if (!turn) return; // a run that is still loading gets its step records with it
  const seq = Number(ev.step.log_seq);
  turn.steps.set(seq, stepTime(ev.step));
  const entry = turn.rows.get(seq);
  if (!entry) return;
  if (turn.gap === entry) turn.gap = null;
  showStepTime(turn, entry);
  const tick = $('.working-step', view.el);
  if (tick && turn.live === entry) {
    tick.textContent = workingStepText(entry);
    tick.hidden = !tick.textContent;
  }
}

export async function chatOnRunUpdated(ev) {
  if (!view || ev.projectId !== view.projectId) return;
  const turn = view.turns.get(ev.runId);
  const mine = turn || (ev.conversationId != null && ev.conversationId === view.conversationId);
  if (!mine && ev.status !== 'running') view.pending.delete(ev.runId);
  if (mine) {
    const shown = view;
    const run = await api('GET', `/api/runs/${ev.runId}`).catch(() => null);
    if (!run || view !== shown) return; // another conversation was opened meanwhile
    if (run.conversation_id !== view.conversationId && view.turns.has(run.id)) {
      // The run moved to a new conversation (the old agent session could not be continued).
      showMoved(run.conversation_id, 'because the previous session could not be continued');
    }
    if (view.turns.has(run.id)) updateTurn(run);
    else addTurn(run);
    renderWorking();
    scrollToBottom();
  } else if (ev.status === 'running' && view.writable && view.conversationId !== 'new' && ev.conversationId && ev.conversationId !== view.conversationId) {
    showMoved(ev.conversationId);
  }
}

/** The project summary changed (active run, waiting messages, current conversation). */
export function chatProjectUpdated(project) {
  if (!view || project.id !== view.projectId) return;
  view.project = project;
  renderQueue();
  renderWorking();
  renderComposerHint();
  mountComposerChoices();
  for (const turn of view.turns.values()) if (turn.run.status !== 'running') renderTurnEnd(turn);
}

/** A queued message started a run: if it was written in this "new chat" view, follow it into its conversation. */
export function chatOnQueue(ev) {
  const started = ev.started;
  if (!view || !started || ev.projectId !== view.projectId || view.conversationId !== 'new') return;
  const typing = $('#composer-input', view.el)?.value.trim();
  if (view.sent.has(started.id) || (started.newConversation && !typing)) {
    location.hash = `#/project/${view.projectId}/chat/${started.conversationId}`;
  }
}

function showMoved(conversationId, why = '') {
  const box = $('#moved', view.el);
  if (!box || !conversationId) return;
  box.innerHTML = `<div class="note info">${icon('chat', 14)}<span>${agentLabel(view.project.agent)} is now working in a newer conversation${why ? `, ${why}` : ''}.
    <a href="#/project/${view.projectId}/chat/${conversationId}">Open it</a></span></div>`;
}
