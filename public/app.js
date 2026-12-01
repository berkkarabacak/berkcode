// Claude Agent Runner – browser UI (plain JavaScript, no build step).
// Laid out like Claude Code: projects and their conversations in the sidebar, the selected conversation (or
// page) on the right. The chat lives in js/chat.js, shared helpers in js/util.js.
import {
  $, $$, esc, md, state, api, toast, attempt, fmtTime, fmtCost, fmtDuration, timeAgo, shortAgo,
  agentBadge, agentLabel, runCost, statusChip, modal, confirmModal, icon, isSubscription,
} from './js/util.js';
import { agentIcon } from './js/agentIcons.js';
import { parseRoute as routeOf, MEMORY_SECTIONS } from './js/route.js';
import { renderChat, closeChat, chatOnLog, chatOnRunUpdated, chatProjectUpdated, chatOnQueue } from './js/chat.js';
import { renderUsage as renderUsageView, closeUsage } from './js/usage.js';
import { showAccountSettings } from './js/accounts.js';
import { geminiSettingsHtml, wireGeminiSettings } from './js/geminiSettings.js';
import { openRouterModelHtml, wireOpenRouterModel, openRouterSettings, wireOpenRouterSettings } from './js/openrouter.js';
import { makeSortable, settleFrom } from './js/sortable.js';
import { openMenu, closeMenu, menuOpen } from './js/menu.js';

const view = $('#view');
/** A limit as the forms show it: 0 means no limit. */
const limitText = (v) => (Number(v) > 0 ? v : 'no limit');
/** A number typed in a form: empty or not a number gives the fallback; 0 stays 0 (no limit). */
const formNumber = (v, fallback) => (String(v ?? '').trim() === '' || !Number.isFinite(Number(v)) ? fallback : Number(v));

async function loadModels() {
  if (!state.models) state.models = await api('GET', '/api/models').catch(() => ({ models: [] }));
  return state.models.models;
}

function modelOptions(models, selected, includeDefault) {
  const ids = models.map((m) => m.id);
  let html = includeDefault ? `<option value="">Use default (${esc(state.settings?.default_model)})</option>` : '';
  if (selected && !ids.includes(selected)) html += `<option value="${esc(selected)}" selected>${esc(selected)}</option>`;
  html += models.map((m) => `<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.display_name || m.id)} (${esc(m.id)})</option>`).join('');
  return html;
}

// ---------------- plan & progress parsing (mirrors the server format) ----------------

const MARKS = { todo: ' ', in_progress: '~', done: 'x', blocked: '!' };
const STATUS_LABEL = { todo: 'To do', in_progress: 'In progress', done: 'Done', blocked: 'Blocked' };

function parsePlanDoc(content) {
  const head = [];
  const steps = [];
  for (const line of String(content ?? '').replace(/\r/g, '').split('\n')) {
    const m = line.match(/^\s*[-*]\s+\[([ xX~!])\]\s+(.*)$/);
    if (m) {
      const k = m[1].toLowerCase();
      steps.push({ status: k === 'x' ? 'done' : k === '~' ? 'in_progress' : k === '!' ? 'blocked' : 'todo', text: m[2], details: [] });
    } else if (steps.length) {
      steps[steps.length - 1].details.push(line);
    } else {
      head.push(line);
    }
  }
  for (const s of steps) {
    while (s.details.length && !s.details[s.details.length - 1].trim()) s.details.pop();
  }
  while (head.length && !head[head.length - 1].trim()) head.pop();
  return { head, steps };
}

function serializePlan(doc) {
  const lines = [...doc.head, ''];
  for (const s of doc.steps) {
    lines.push(`- [${MARKS[s.status]}] ${s.text.trim()}`);
    lines.push(...s.details);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function parseProgress(content) {
  const sections = [];
  let cur = null;
  for (const line of String(content ?? '').split('\n')) {
    if (/^##\s+/.test(line)) {
      cur = { title: line.replace(/^##\s+/, ''), body: '' };
      sections.push(cur);
    } else if (cur) cur.body += line + '\n';
  }
  return sections;
}

// ---------------- banner & nav ----------------

async function refreshState() {
  const s = await api('GET', '/api/state');
  state.settings = s.settings;
  state.budgetPaused = s.budget_paused;
  state.monthCost = s.month_cost;
  state.openRouterBudgetPaused = s.openrouter_budget_paused;
  state.openRouterMonthCost = s.openrouter_month_cost;
  state.canRestart = s.can_restart;
  state.trayAvailable = s.tray_available;
  // The web version (on a server, with a shared password) leaves out what only works on one's own computer.
  state.serverMode = Boolean(s.server_mode);
  state.publicUrl = s.public_url;
  document.body.classList.toggle('server-mode', state.serverMode);
  state.counts = { all: s.project_count, claude: s.claude_projects, kimi: s.kimi_projects, codex: s.codex_projects ?? 0, gemini: s.gemini_projects ?? 0, openrouter: s.openrouter_projects ?? 0 };
  renderBanner();
  // Subscription projects need their CLI set up on the computer that runs the app.
  if ((s.kimi_projects > 0 || s.codex_projects > 0 || s.gemini_projects > 0) && Date.now() - (state.agentsCheckedAt ?? 0) > 120_000) {
    state.agentsCheckedAt = Date.now();
    loadAgents(false).then(renderBanner);
  }
}

function renderBanner() {
  const b = $('#banner');
  const parts = [];
  const counts = state.counts ?? { all: 0, claude: 0, kimi: 0, codex: 0, gemini: 0 };
  if (state.settings && !state.settings.has_api_key && (counts.claude > 0 || counts.all === 0)) {
    parts.push(counts.claude > 0
      ? `<div class="banner"><span>No Claude API key is set yet, so your Claude projects cannot run. Add the key in Settings.</span><a class="btn small" href="#/settings">Open Settings</a></div>`
      : `<div class="banner"><span>To use Claude, add your Claude API key in Settings.</span><a class="btn small" href="#/settings">Open Settings</a></div>`);
  }
  let recovered = null;
  try {
    recovered = state.settings?.db_recovered ? JSON.parse(state.settings.db_recovered) : null;
  } catch {
    /* ignore */
  }
  if (recovered) {
    parts.push(`<div class="banner danger"><span><b>The app's database was damaged</b> (this can happen when the app folder is copied while the app is running), so the app ${
      recovered.from
        ? `went back to its daily backup from ${esc(recovered.from.slice(4, 14))}. Runs and memory changes made after that backup are missing`
        : 'had to start with a new, empty database'
    }. The damaged file was kept in the data folder as ${esc(recovered.damaged)}.</span><button class="small" id="db-recovered-ok">OK</button></div>`);
  }
  const kimi = agentsCache?.kimi;
  if (counts.kimi > 0 && kimi && !(kimi.installed && kimi.loggedIn)) {
    parts.push(state.serverMode
      ? `<div class="banner"><span>Kimi is not ${kimi.installed ? 'logged in' : 'installed'} on the server, so the Kimi projects cannot run. The server's administrator sets it up (see Settings).</span><a class="btn small" href="#/settings">Settings</a></div>`
      : `<div class="banner"><span>${kimi.installed ? 'Kimi Code CLI is not logged in on this computer' : 'Kimi Code CLI is not installed on this computer'}, so your Kimi projects cannot run. Setting it up takes a few minutes.</span><a class="btn small" href="#/settings">Set up Kimi</a></div>`);
  }
  const codex = agentsCache?.codex;
  if (counts.codex > 0 && codex && !(codex.installed && codex.loggedIn)) {
    parts.push(state.serverMode
      ? `<div class="banner"><span>ChatGPT is not ${codex.installed ? 'signed in' : 'installed'} on the server, so the ChatGPT projects cannot run. The server's administrator sets it up (see Settings).</span><a class="btn small" href="#/settings">Settings</a></div>`
      : `<div class="banner"><span>${codex.installed ? 'Codex CLI is not signed in with ChatGPT on this computer' : 'Codex CLI (for ChatGPT) is not installed on this computer'}, so your ChatGPT projects cannot run. Setting it up takes a few minutes.</span><a class="btn small" href="#/settings">Set up ChatGPT</a></div>`);
  }
  const gemini = agentsCache?.gemini;
  if (counts.gemini > 0 && gemini && !(gemini.installed && gemini.loggedIn)) {
    parts.push(`<div class="banner"><span>${esc(gemini.message)}</span><a class="btn small" href="#/settings">Settings</a></div>`);
  }
  if (counts.openrouter > 0 && !state.settings.openrouter_key_masked) {
    parts.push('<div class="banner"><span>Add an OpenRouter key in Settings to run your OpenRouter projects.</span><a class="btn small" href="#/settings">Settings</a></div>');
  }
  if (state.openRouterBudgetPaused) {
    parts.push(`<div class="banner danger"><span><b>OpenRouter monthly cap reached</b> (${fmtCost(state.openRouterMonthCost)} of ${fmtCost(state.settings.openrouter_monthly_cap_usd)}). OpenRouter sessions can start again next month or when you raise the cap.</span><a class="btn small" href="#/settings">Change cap</a></div>`);
  }
  if (state.budgetPaused) {
    parts.push(`<div class="banner danger"><span><b>Monthly budget cap reached</b> (${fmtCost(state.monthCost)} of ${fmtCost(state.settings.monthly_cap_usd)}). Claude schedules are paused until next month or until you raise the cap.</span>
      <a class="btn small" href="#/settings">Change cap</a><button class="small" id="resume-budget">Resume schedules</button></div>`);
  }
  b.innerHTML = parts.join('');
  $$('.banner > span', b).forEach((span) => { span.title = span.textContent; });
  $('#resume-budget')?.addEventListener('click', () => attempt(() => api('POST', '/api/budget/resume'), 'Schedules resumed').then(refreshState));
  $('#db-recovered-ok')?.addEventListener('click', () => attempt(() => api('PUT', '/api/settings', { db_recovered: '' })).then(refreshState));
}

/**
 * Asked once, at the moment a schedule is switched on: scheduled sessions only happen while the app runs, so after
 * a Windows restart (for example an update during the night) nothing would run until someone opens the app again.
 */
async function offerStartWithWindows() {
  if (!state.settings || state.serverMode || state.settings.start_with_windows || state.settings.autostart_prompted) return;
  state.settings.autostart_prompted = true;
  api('PUT', '/api/settings', { autostart_prompted: true }).catch(() => {});
  const yes = await confirmModal(
    'Keep working after the computer restarts?',
    'Scheduled sessions only happen while this app is running. When Windows restarts, for example for an update during the night, the app stays off until someone opens it again.<br/><br/>Let the app start by itself, quietly in the background, whenever you log in to Windows? <b>Recommended.</b>',
    'Yes, start with Windows',
    false,
    'Not now'
  );
  if (yes && (await attempt(() => api('PUT', '/api/settings', { start_with_windows: true }), 'The app will now start by itself when you log in to Windows.'))) {
    await refreshState();
    if (state.route?.name === 'schedules') renderSchedules();
  }
}

// ---------------- sidebar: folders, projects and their conversations ----------------

/** A set of numbers kept in this browser (what is folded shut). */
function storedSet(key) {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
  } catch {
    return new Set();
  }
}
const storeSet = (key, set) => {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    /* not kept: folded shut until the page is opened again */
  }
};

const sidebar = {
  conversations: new Map(), // projectId -> conversations, in the owner's order (new ones first)
  collapsed: storedSet('collapsedProjects'),
  collapsedFolders: storedSet('collapsedFolders'),
  showAll: new Set(),
  // What the sidebar shows now, by number (a drag moves these): the folders, the projects of each list (by folder; 0
  // for the projects in none), and each project's chats (with whether each is pinned).
  drawnFolders: [],
  drawnLists: new Map(),
  drawnChats: new Map(),
  selection: null, // { kind: 'chats' | 'projects', ids: Set, anchor: { list, id } | null }
  redraw: false, // new data came while an item was dragged or a menu was open: drawn once that is over
  moves: 0, // the owner's moves so far, and the ones still being saved: data loaded meanwhile may be older
  saving: 0,
  search: {
    active: false,
    results: null,
    error: '',
    selected: -1,
    timer: null,
    request: 0,
    returnFocus: null,
    returnTarget: null,
    openedSidebar: false,
  },
};
state.folders = [];
const SIDEBAR_CHATS = 6;
/** This page, so that it can tell its own changes from other pages' (the sidebar's order). */
const PAGE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** The folder a project is shown in: 0 for none (also for a folder that is gone). */
const listOf = (p) => (p.sidebar_folder_id && state.folders.some((f) => f.id === p.sidebar_folder_id) ? p.sidebar_folder_id : 0);
/** Shut: the project's folder is folded shut, so its chats are not shown. */
const inShutFolder = (p) => listOf(p) !== 0 && sidebar.collapsedFolders.has(listOf(p));

/** The projects of each list in the sidebar, in its order: folder -> projects, the folders in theirs, then 0 (in none). */
function projectLists() {
  const lists = new Map([...state.folders.map((f) => [f.id, []]), [0, []]]);
  for (const p of state.projects) lists.get(listOf(p)).push(p);
  return lists;
}
/** Every project's number, in the sidebar's order: the order the app keeps (a folder shows its projects in it too). */
const allInOrder = (lists) => [...lists.values()].flat().map((p) => p.id);

/** Loads the folders, the projects and the conversations of the ones shown open, then redraws the sidebar. */
async function refreshSidebar() {
  const moves = sidebar.moves;
  const conversations = new Map();
  const [projects, folders] = await Promise.all([api('GET', '/api/projects'), api('GET', '/api/sidebar-folders').catch(() => state.folders)]);
  const shut = new Set(folders.filter((f) => sidebar.collapsedFolders.has(f.id)).map((f) => f.id));
  await Promise.all(
    projects
      .filter((p) => !sidebar.collapsed.has(p.id) && !shut.has(p.sidebar_folder_id))
      .map(async (p) => conversations.set(p.id, await api('GET', `/api/projects/${p.id}/conversations`).catch(() => null)))
  );
  // The owner moved something while this was loading, or a move is still being saved: this may show the old order.
  if (moves !== sidebar.moves || sidebar.saving) {
    refreshSidebarSoon();
    return;
  }
  state.projects = projects;
  state.folders = folders;
  for (const [id, list] of conversations) if (list) sidebar.conversations.set(id, list);
  renderSidebar();
  if (state.route?.name === 'project') renderProjectHeader();
}

let sidebarTimer = null;
function refreshSidebarSoon() {
  clearTimeout(sidebarTimer);
  sidebarTimer = setTimeout(() => refreshSidebar().catch(() => {}), 250);
}

const needsAttention = (p) => !p.folder_exists || (!p.enabled && p.consecutive_failures >= 3 && p.paused_reason);

// Folders, projects and chats are dragged to another place in the sidebar (js/sortable.js): a folder by its name, a
// project by its name (also into another folder, or out of its folder), a chat within its pinned or unpinned group.
const sorting = makeSortable($('#side-projects'), sortableFor, { onIdle: () => sidebar.redraw && renderSidebar() });

/** What a pressed or focused element in the sidebar may be dragged as: a folder, a project, or a chat within its group. */
function sortableFor(el) {
  if (sidebar.selection || el.closest?.('.side-menu-btn')) return null; // selection mode has no dragging; ⋯ opens its menu
  const chat = el.closest?.('.side-chat-row[data-chat]');
  if (chat) {
    const group = chat.closest('.side-project');
    const projectId = Number(group.dataset.project);
    const pinned = chat.dataset.pinned === '1';
    const items = $$('.side-chat-row[data-chat]', group).filter((row) => (row.dataset.pinned === '1') === pinned);
    return { item: chat, items, done: (from, to, how) => moveChat(projectId, pinned, from, to, how) };
  }
  const head = el.closest?.('.side-project-head');
  if (head) {
    const item = head.parentElement;
    const list = item.parentElement;
    const key = Number(list.dataset.list);
    const projectId = Number(item.dataset.project);
    const box = $('#side-projects');
    return {
      item,
      items: $$(':scope > .side-project', list),
      done: (from, to, how) => moveProject(key, from, to, how),
      dropAt: projectDropAt(key),
      drop: (target, rect) => putProject(projectId, target, rect),
      // Out of its folder: the place at the bottom to drop it on shows while it is dragged.
      start: () => key && box.classList.add('dragging-from-folder'),
      finish: () => box.classList.remove('dragging-from-folder'),
    };
  }
  const folderHead = el.closest?.('.side-folder-head');
  if (folderHead) return { item: folderHead.parentElement, items: $$('#side-projects > .side-folder'), done: moveFolder };
  return null;
}

/**
 * Where a project dragged out of its list (`key`: its folder, 0 for none) would go: next to a project of another
 * list, into another folder (its name, or the empty folder), or out of its folder (the place at the bottom).
 */
const projectDropAt = (key) => (x, y) => {
  const box = $('#side-projects');
  const el = document.elementFromPoint(x, y);
  if (!el || !box.contains(el)) return null;
  const out = el.closest('.side-drop-out');
  if (out) return { el: out, kind: 'into', folder: 0, end: true };
  const other = el.closest('.side-project');
  if (other) {
    const list = Number(other.parentElement.dataset.list);
    if (list === key) return null; // in its own list it simply moves
    const head = $('.side-project-head', other).getBoundingClientRect();
    return { el: other, kind: y < head.top + head.height / 2 ? 'before' : 'after', folder: list, project: Number(other.dataset.project) };
  }
  const folder = el.closest('.side-folder');
  const id = Number(folder?.dataset.folder);
  if (!folder || id === key) return null;
  return { el: $('.side-folder-head', folder), kind: 'into', folder: id };
};

/** `list` with its item at `from` moved to `to`. */
const moved = (list, from, to) => {
  const copy = [...list];
  copy.splice(to, 0, ...copy.splice(from, 1));
  return copy;
};
/** `list` in the order of `ids`; the ones not in it (new since the sidebar was drawn) first, as the app shows them. */
const inOrder = (list, ids) => {
  const at = new Map(ids.map((id, i) => [id, i]));
  return [...list].sort((a, b) => (at.get(a.id) ?? -1) - (at.get(b.id) ?? -1));
};

const selectionKey = (kind, projectId, id) => (kind === 'chats' ? `${projectId}:${id}` : id);

/** Selected things that are gone leave the selection; folded-up projects keep their loaded chats. */
function pruneSelection() {
  const s = sidebar.selection;
  if (!s) return;
  const projects = new Set(state.projects.map((p) => p.id));
  for (const key of [...s.ids]) {
    if (s.kind === 'projects') {
      if (!projects.has(key)) s.ids.delete(key);
    } else {
      const [projectId, id] = key.split(':').map(Number);
      if (!projects.has(projectId) || !(sidebar.conversations.get(projectId) ?? []).some((c) => c.id === id)) s.ids.delete(key);
    }
  }
  if (!s.ids.size) sidebar.selection = null;
}

function selectedChats() {
  const s = sidebar.selection;
  if (s?.kind !== 'chats') return [];
  const chosen = [];
  for (const p of state.projects) {
    for (const c of sidebar.conversations.get(p.id) ?? []) {
      if (s.ids.has(selectionKey('chats', p.id, c.id))) chosen.push({ projectId: p.id, id: c.id, title: c.title });
    }
  }
  return chosen;
}

function selectedProjects() {
  const s = sidebar.selection;
  return s?.kind === 'projects' ? state.projects.filter((p) => s.ids.has(p.id)) : [];
}

/** The visible order, not an order loaded earlier: Shift chooses a range in this one folder or project's chats. */
function drawnSelectionIds(kind, list) {
  if (kind === 'projects') {
    const box = $(`#side-projects [data-list="${list}"]`);
    return box ? $$(':scope > .side-project', box).map((el) => Number(el.dataset.project)) : [];
  }
  const project = $(`.side-project[data-project="${list}"]`);
  return project ? $$('.side-chat-row[data-chat]', project).map((el) => Number(el.dataset.chat)) : [];
}

function toggleSelected(kind, item, shift = false) {
  if (sidebar.selection?.kind !== kind) sidebar.selection = { kind, ids: new Set(), anchor: null };
  const s = sidebar.selection;
  const key = selectionKey(kind, item.projectId, item.id);
  const ids = shift && s.anchor?.list === item.list ? drawnSelectionIds(kind, item.list) : [];
  const from = ids.indexOf(s.anchor?.id);
  const to = ids.indexOf(item.id);
  if (from >= 0 && to >= 0) {
    for (const id of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) {
      s.ids.add(selectionKey(kind, item.projectId, id));
    }
  } else {
    if (s.ids.has(key)) s.ids.delete(key);
    else s.ids.add(key);
    s.anchor = { list: item.list, id: item.id };
  }
  if (!s.ids.size) sidebar.selection = null;
  renderSidebar();
}

function startSelection(kind, item) {
  sidebar.selection = null;
  toggleSelected(kind, item);
  const target = kind === 'chats' ? $(`[data-chat-link="${item.id}"]`) : $(`.side-project[data-project="${item.id}"] .side-project-name`);
  target?.focus({ preventScroll: true });
}

function cancelSelection(focus = false) {
  const anchor = sidebar.selection?.anchor;
  const kind = sidebar.selection?.kind;
  sidebar.selection = null;
  renderSidebar();
  if (focus && anchor) {
    const target = kind === 'chats' ? $(`[data-chat-link="${anchor.id}"]`) : $(`.side-project[data-project="${anchor.id}"] .side-project-name`);
    target?.focus({ preventScroll: true });
  }
}

/** A project was dragged (or moved with Alt+arrow) to another place in its list: shown at once, then saved. */
function moveProject(key, from, to, how) {
  const lists = projectLists();
  const ids = moved(sidebar.drawnLists.get(key) ?? [], from, to);
  lists.set(key, inOrder(lists.get(key) ?? [], ids));
  const all = allInOrder(lists);
  state.projects = inOrder(state.projects, all);
  renderSidebar();
  if (how === 'key') $(`.side-project[data-project="${ids[to]}"] .side-project-name`)?.focus();
  saveOrder('/api/order/projects', all);
}

/**
 * A project goes into another list: next to a project there (target.kind 'before' or 'after' target.project), or
 * into folder target.folder (0: none), at its top (at its end with target.end). Dropped there by dragging, it glides
 * there from `rect`, where it was let go; moved with its menu, it keeps the keyboard's place.
 */
function putProject(projectId, target, rect = null) {
  return putProjects([projectId], target, { rect });
}

async function putProjects(projectIds, target, { rect = null, selected = false } = {}) {
  const lists = projectLists();
  // Chosen in a menu that was open while another page deleted that folder.
  if (target.folder && !lists.has(target.folder)) {
    toast('That folder was deleted meanwhile.', 'error');
    refreshSidebarSoon();
    return;
  }
  const chosen = new Set(projectIds);
  const beforeIds = allInOrder(lists);
  const ids = beforeIds.filter((id) => chosen.has(id));
  const moving = ids.map((id) => state.projects.find((p) => p.id === id)).filter(Boolean);
  if (!moving.length) return;
  const previous = moving.map((p) => ({ project: p.id, folder: listOf(p) || null }));
  const folderName = state.folders.find((f) => f.id === target.folder)?.name;
  for (const list of lists.values()) {
    for (let i = list.length - 1; i >= 0; i--) if (chosen.has(list[i].id)) list.splice(i, 1);
  }
  const folder = target.folder || 0;
  const list = lists.get(folder);
  const next = list.findIndex((x) => x.id === target.project);
  const at = moving.length > 1 ? 0 : target.kind === 'before' && next >= 0 ? next : target.kind === 'after' && next >= 0 ? next + 1 : target.end ? list.length : 0;
  list.splice(at, 0, ...moving);
  for (const p of moving) p.sidebar_folder_id = folder || null;
  const all = allInOrder(lists);
  state.projects = inOrder(state.projects, all);
  if (moving.some((p) => !sidebar.collapsed.has(p.id) && !sidebar.conversations.has(p.id) && !inShutFolder(p))) refreshSidebarSoon(); // their chats
  renderSidebar();
  if (moving.length === 1) {
    const placed = $(`.side-project[data-project="${ids[0]}"]`);
    if (placed) {
      settleFrom(placed, rect);
      if (!rect) $('.side-project-name', placed).focus({ preventScroll: true });
      placed.scrollIntoView({ block: 'nearest' });
    } else {
      // Into a folder folded shut: the folder shows that it took it.
      const head = $(`.side-folder[data-folder="${folder}"] .side-folder-head`);
      head?.classList.add('drop-flash');
      head?.addEventListener('animationend', () => head.classList.remove('drop-flash'), { once: true });
      if (!rect) $('.side-folder-name', head)?.focus({ preventScroll: true });
    }
  }
  const action = ++undoAction;
  const extra = moving.length === 1
    ? { move: { project: ids[0], folder: folder || null } }
    : { moves: moving.map((p) => ({ project: p.id, folder: folder || null })) };
  if (!(await saveOrder('/api/order/projects', all, extra))) return;
  if (selected && sidebar.selection?.kind === 'projects') {
    const refocus = $('#side-selection').contains(document.activeElement);
    for (const id of ids) sidebar.selection.ids.delete(id);
    if (!sidebar.selection.ids.size) sidebar.selection = null;
    renderSidebar();
    if (refocus && !sidebar.selection) {
      const target = $(`.side-project[data-project="${ids[0]}"] .side-project-name`) ?? $(`.side-folder[data-folder="${folder}"] .side-folder-name`);
      target?.focus({ preventScroll: true });
    }
  }
  if (action !== undoAction) return;
  const noun = moving.length === 1 ? 'project' : 'projects';
  const message = folder ? `Moved ${moving.length} ${noun} to "${folderName ?? 'folder'}".` : `Moved ${moving.length} ${noun} out of a folder.`;
  showUndo(message, () => undoProjectMove(beforeIds, previous));
}

async function undoProjectMove(ids, moves) {
  try {
    await sidebarSave(() => api('PUT', '/api/order/projects', { ids, moves, page: PAGE_ID }));
  } catch (err) {
    toast(`The move could not be undone: ${err.message}`, 'error');
    refreshSidebarSoon();
    return;
  }
  await refreshSidebar().catch(() => {});
  toast('Move undone.');
}

/** A chat moves only within its pinned or unpinned group; chats beyond "Show all" keep their places. */
function moveChat(projectId, pinned, from, to, how) {
  // As drawn, not as loaded: a chat that started during the drag would shift the places.
  const drawn = sidebar.drawnChats.get(projectId) ?? [];
  const group = (isPinned) => drawn.filter((c) => c.pinned === isPinned).map((c) => c.id);
  const ids = moved(group(pinned), from, to);
  const all = pinned ? [...ids, ...group(false)] : [...group(true), ...ids];
  sidebar.conversations.set(projectId, inOrder(sidebar.conversations.get(projectId) ?? [], all));
  renderSidebar();
  if (how === 'key') $(`[data-chat-link="${ids[to]}"]`)?.focus();
  saveOrder(`/api/order/projects/${projectId}/conversations`, all);
}

function moveFolder(from, to, how) {
  const ids = moved(sidebar.drawnFolders, from, to);
  state.folders = inOrder(state.folders, ids);
  renderSidebar();
  if (how === 'key') $(`.side-folder[data-folder="${ids[to]}"] .side-folder-name`)?.focus();
  saveOrder('/api/order/sidebar-folders', ids);
}

/**
 * Saves a change the page shows already (an order, a folder): data that was loading meanwhile is older and is not
 * shown (see refreshSidebar), and this page skips its own "sidebar-changed" event.
 */
async function sidebarSave(fn) {
  sidebar.moves++;
  sidebar.saving++;
  try {
    return await fn();
  } finally {
    sidebar.saving--;
  }
}

async function saveOrder(url, ids, extra = {}) {
  try {
    await sidebarSave(() => api('PUT', url, { ids, page: PAGE_ID, ...extra }));
    return true;
  } catch (err) {
    toast(`The new order could not be saved: ${err.message}`, 'error');
    refreshSidebarSoon();
    return false;
  }
}

let undoAction = 0;
let undoNotice = null;

function clearUndo() {
  if (!undoNotice) return;
  clearTimeout(undoNotice.timer);
  undoNotice.el.remove();
  undoNotice = null;
}

/** One Undo message at a time. Its ten seconds stop while the pointer or keyboard focus is on it. */
function showUndo(message, undo) {
  const focusUndo = undoNotice?.el.contains(document.activeElement);
  clearUndo();
  const el = document.createElement('div');
  el.className = 'toast undo-toast';
  el.setAttribute('role', 'status');
  const text = document.createElement('span');
  text.textContent = message;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'small';
  button.textContent = 'Undo';
  el.append(text, button);
  $('#toast-root').append(el);
  const notice = { el, timer: null };
  undoNotice = notice;
  let remaining = 10_000;
  let deadline = 0;
  let hover = el.matches(':hover');
  let focused = false;
  const pause = () => {
    if (!notice.timer) return;
    clearTimeout(notice.timer);
    notice.timer = null;
    remaining = Math.max(0, remaining - (Date.now() - deadline));
  };
  const resume = () => {
    if (hover || focused || notice.timer || undoNotice !== notice) return;
    if (!remaining) return clearUndo();
    deadline = Date.now() + remaining;
    notice.timer = setTimeout(clearUndo, remaining);
  };
  el.addEventListener('pointerenter', () => { hover = true; pause(); });
  el.addEventListener('pointerleave', () => { hover = false; resume(); });
  el.addEventListener('focusin', () => { focused = true; pause(); });
  el.addEventListener('focusout', (e) => {
    if (el.contains(e.relatedTarget)) return;
    focused = false;
    resume();
  });
  button.addEventListener('click', async () => {
    ++undoAction;
    pause();
    button.disabled = true;
    try {
      await undo();
    } catch (err) {
      toast(`Undo failed: ${err.message}`, 'error');
    } finally {
      const refocus = document.activeElement === button;
      if (undoNotice === notice) clearUndo();
      if (refocus) $('#side-new-folder').focus({ preventScroll: true });
    }
  });
  if (focusUndo) button.focus({ preventScroll: true });
  resume();
}

/**
 * Asks for a name in a small dialog and hands it to `save` (which may refuse it: its message is shown and the dialog
 * stays). Resolves with what `save` returned, or null when the owner cancels. `allowEmpty` is for automatic chat titles.
 */
function askName(title, value, okLabel, save, { allowEmpty = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    modal(
      `<h2>${esc(title)}</h2>
       <form id="name-form" novalidate>
         <label for="name-input">Name</label>
         <input id="name-input" type="text" maxlength="80" autocomplete="off" spellcheck="false" value="${esc(value)}" />
         ${allowEmpty ? '<p class="muted small">Leave the name empty to use the automatic title.</p>' : ''}
         <p class="form-error" id="name-error" role="alert"></p>
         <div class="row" style="justify-content:flex-end"><button type="button" data-close>Cancel</button><button class="primary" type="submit">${esc(okLabel)}</button></div>
       </form>`,
      (el, close) => {
        el.classList.add('modal-small');
        const input = $('#name-input', el);
        const error = $('#name-error', el);
        input.focus();
        input.select();
        $('[data-close]', el).addEventListener('click', () => finish(null));
        el.parentElement.addEventListener('click', (e) => e.target === el.parentElement && finish(null));
        el.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          close();
          finish(null);
        });
        $('#name-form', el).addEventListener('submit', async (e) => {
          e.preventDefault();
          const name = input.value.trim();
          if (!name && !allowEmpty) {
            error.textContent = 'Give the folder a name.';
            input.focus();
            return;
          }
          const ok = $('button[type="submit"]', el);
          ok.disabled = true;
          try {
            const result = await save(name);
            // Closed meanwhile (Escape): it was saved all the same, and shows with the next refresh. Another dialog may
            // be open by now, so this one is not closed again.
            if (settled) {
              refreshSidebarSoon();
              return;
            }
            close();
            finish(result);
          } catch (err) {
            error.textContent = err.message;
            input.focus();
          } finally {
            ok.disabled = false;
          }
        });
      }
    );
  });
}

/** A new folder (from the button by "Projects", or for one project or a selection from a move menu). */
async function newFolder(projectId = null) {
  const folder = await askName('New folder', '', 'Create folder', (name) => sidebarSave(() => api('POST', '/api/sidebar-folders', { name, page: PAGE_ID })));
  if (!folder) return;
  sidebar.collapsedFolders.delete(folder.id);
  await refreshSidebar().catch(() => {});
  if (!state.folders.some((f) => f.id === folder.id)) state.folders = [folder, ...state.folders];
  const ids = Array.isArray(projectId) ? projectId : projectId ? [projectId] : [];
  if (ids.length) putProjects(ids, { kind: 'into', folder: folder.id }, { selected: Array.isArray(projectId) });
  else {
    renderSidebar();
    $(`.side-folder[data-folder="${folder.id}"] .side-folder-name`)?.focus();
  }
}

async function renameSidebarFolder(f) {
  const renamed = await askName('Rename folder', f.name, 'Rename', (name) => sidebarSave(() => api('PUT', `/api/sidebar-folders/${f.id}`, { name, page: PAGE_ID })));
  if (!renamed) return;
  state.folders = state.folders.map((x) => (x.id === f.id ? { ...x, name: renamed.name } : x));
  renderSidebar();
  $(`.side-folder[data-folder="${f.id}"] .side-folder-name`)?.focus();
}

async function deleteSidebarFolder(f) {
  const count = state.projects.filter((p) => listOf(p) === f.id).length;
  const yes = await confirmModal(
    `Delete the folder "${f.name}"?`,
    count
      ? `Its ${count === 1 ? 'project stays' : `${count} projects stay`}: ${count === 1 ? 'it moves' : 'they move'} out of the folder. Nothing in ${count === 1 ? 'it' : 'them'} is deleted.`
      : 'The folder is empty.',
    'Delete folder'
  );
  if (!yes || !(await attempt(() => sidebarSave(() => api('DELETE', `/api/sidebar-folders/${f.id}`, { page: PAGE_ID }))))) return;
  state.folders = state.folders.filter((x) => x.id !== f.id);
  for (const p of state.projects) if (p.sidebar_folder_id === f.id) p.sidebar_folder_id = null;
  sidebar.collapsedFolders.delete(f.id);
  storeSet('collapsedFolders', sidebar.collapsedFolders);
  renderSidebar();
  refreshSidebarSoon(); // the chats of its projects, if they were not loaded while it was shut
}

function folderMenu(button, f) {
  openMenu(
    button,
    [
      { label: 'Rename…', icon: 'edit', run: () => renameSidebarFolder(f) },
      { label: 'Delete folder…', icon: 'trash', danger: true, run: () => deleteSidebarFolder(f) },
    ],
    { onClose: menuClosed }
  );
}

function projectMenu(button, p) {
  const here = listOf(p);
  const others = state.folders.filter((f) => f.id !== here);
  const items = [{ label: 'Select', icon: 'check', run: () => startSelection('projects', { id: p.id, list: here }) }];
  if (others.length) items.push({ heading: 'Move to folder' }, ...others.map((f) => ({ label: f.name, icon: 'folder', run: () => putProject(p.id, { kind: 'into', folder: f.id }) })));
  items.push({ label: others.length ? 'New folder…' : 'Put in a new folder…', icon: 'folder-plus', run: () => newFolder(p.id) });
  if (here) items.push({ label: 'Take out of the folder', icon: 'folder-minus', run: () => putProject(p.id, { kind: 'into', folder: 0 }) });
  openMenu(button, items, { onClose: menuClosed });
}

function selectionMoveMenu(button) {
  const ids = selectedProjects().map((p) => p.id);
  if (!ids.length) return;
  const items = state.folders.map((f) => ({ label: f.name, icon: 'folder', run: () => putProjects(ids, { kind: 'into', folder: f.id }, { selected: true }) }));
  if (items.length) items.unshift({ heading: 'Move to folder' });
  items.push(
    { label: 'New folder…', icon: 'folder-plus', run: () => newFolder(ids) },
    { label: 'Take out of folder', icon: 'folder-minus', run: () => putProjects(ids, { kind: 'into', folder: 0 }, { selected: true }) }
  );
  openMenu(button, items, { onClose: menuClosed });
}

async function deleteSelectedProjects() {
  const projects = selectedProjects();
  if (!projects.length) return;
  const names = projects.map((p) => esc(p.name)).join('<br/>');
  const yes = await confirmModal(
    `Delete ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}?`,
    `<b>${names}</b><br/><br/>This cannot be undone. Their run history and memory are deleted from the app. The folders on disk are not changed.`,
    'Delete projects'
  );
  if (!yes) return;
  const failed = [];
  let deleted = 0;
  for (const p of projects) {
    try {
      await sidebarSave(() => api('DELETE', `/api/projects/${p.id}`, { page: PAGE_ID }));
      deleted++;
      state.projects = state.projects.filter((x) => x.id !== p.id);
      sidebar.conversations.delete(p.id);
      if (sidebar.selection?.kind === 'projects') sidebar.selection.ids.delete(p.id);
    } catch (error) {
      failed.push({ name: p.name, error });
    }
  }
  if (sidebar.selection && !sidebar.selection.ids.size) sidebar.selection = null;
  renderSidebar();
  const r = state.route;
  if (r?.name === 'project' && projects.some((p) => p.id === r.id) && !state.projects.some((p) => p.id === r.id)) location.hash = '#/';
  if (deleted) toast(`${deleted} ${deleted === 1 ? 'project' : 'projects'} deleted.`);
  if (failed.length) toast(`Not deleted: ${failed.map((f) => `${f.name}: ${f.error.message}`).join(' ')}`, 'error');
}

function showConversationChange(projectId, updated) {
  const chats = (sidebar.conversations.get(projectId) ?? []).map((c) => (c.id === updated.id ? { ...c, ...updated } : c));
  sidebar.conversations.set(projectId, [...chats.filter((c) => c.pinned), ...chats.filter((c) => !c.pinned)]);
  renderSidebar();
  if (state.route?.name === 'project' && state.route.id === projectId) renderProjectHeader();
}

async function renameChat(p, c) {
  const renamed = await askName(
    'Rename chat',
    c.title,
    'Rename',
    // Left as it was: an automatic title is not made the owner's own (it would stay when it should still change).
    (title) => (title === c.title ? c : sidebarSave(() => api('PUT', `/api/projects/${p.id}/conversations/${c.id}`, { title, page: PAGE_ID }))),
    { allowEmpty: true }
  );
  if (!renamed) return;
  showConversationChange(p.id, renamed);
  $(`[data-chat-link="${c.id}"]`)?.focus({ preventScroll: true }); // its row: the ⋯ button is hidden until then
}

async function setChatPinned(p, c, pinned) {
  const updated = await attempt(() => sidebarSave(() => api('PUT', `/api/projects/${p.id}/conversations/${c.id}`, { pinned, page: PAGE_ID })));
  if (!updated) return;
  showConversationChange(p.id, updated);
  await refreshSidebar().catch(() => {});
  $(`[data-chat-link="${c.id}"]`)?.focus({ preventScroll: true }); // its row: the ⋯ button is hidden until then
}

async function deleteChat(p, c) {
  const yes = await confirmModal(
    `Delete chat "${c.title}"?`,
    'The chat is removed from the list. The project files and notes stay. You can still open it from the Runs history and bring it back.',
    'Delete chat'
  );
  if (yes) await removeChats([{ projectId: p.id, id: c.id, title: c.title }]);
}

async function deleteSelectedChats() {
  const chats = selectedChats();
  if (!chats.length) return;
  const yes = await confirmModal(
    `Delete ${chats.length} ${chats.length === 1 ? 'chat' : 'chats'}?`,
    'The chats are removed from the list. The project files and notes stay. You can bring them back with Undo.',
    'Delete chats'
  );
  if (yes) await removeChats(chats);
}

async function removeChats(chats) {
  const action = ++undoAction;
  const deleted = [];
  const failed = [];
  for (const c of chats) {
    try {
      await sidebarSave(() => api('DELETE', `/api/projects/${c.projectId}/conversations/${c.id}`, { page: PAGE_ID }));
      deleted.push(c);
      sidebar.conversations.set(c.projectId, (sidebar.conversations.get(c.projectId) ?? []).filter((x) => x.id !== c.id));
      if (sidebar.selection?.kind === 'chats') sidebar.selection.ids.delete(selectionKey('chats', c.projectId, c.id));
    } catch (error) {
      failed.push({ ...c, error });
    }
  }
  if (sidebar.selection && !sidebar.selection.ids.size) sidebar.selection = null;
  renderSidebar();
  const r = state.route;
  const open = r?.name === 'project' && r.tab === 'chat' && deleted.find((c) => c.projectId === r.id && String(c.id) === r.chat);
  if (open) {
    open.reopen = true;
    location.hash = `#/project/${open.projectId}/chat/new`;
  }
  if (failed.length) toast(`Not deleted: ${failed.map((c) => `${c.title}: ${c.error.message}`).join(' ')}`, 'error');
  if (deleted.length && action === undoAction) {
    showUndo(`Deleted ${deleted.length} ${deleted.length === 1 ? 'chat' : 'chats'}.`, () => undoDeletedChats(deleted));
  }
}

async function undoDeletedChats(chats) {
  const failed = [];
  let restored = 0;
  for (const c of chats) {
    try {
      await sidebarSave(() => api('POST', `/api/projects/${c.projectId}/conversations/${c.id}/restore`, { page: PAGE_ID }));
      restored++;
    } catch (error) {
      failed.push({ ...c, error });
    }
  }
  await refreshSidebar().catch(() => {});
  refreshCurrent();
  const r = state.route;
  // The chat that was open when it was deleted opens again, unless the owner went somewhere else meanwhile.
  const back = chats.find((c) => c.reopen && r?.name === 'project' && r.id === c.projectId && r.tab === 'chat' && r.chat === 'new');
  if (back && !failed.some((c) => c.id === back.id)) location.hash = `#/project/${back.projectId}/chat/${back.id}`;
  if (restored) toast(restored === 1 ? 'Chat brought back.' : `${restored} chats brought back.`);
  if (failed.length) toast(`Could not bring back: ${failed.map((c) => `${c.title}: ${c.error.message}`).join(' ')}`, 'error');
}

async function restoreChat(projectId, conversationId) {
  const restored = await attempt(() => sidebarSave(() => api('POST', `/api/projects/${projectId}/conversations/${conversationId}/restore`, { page: PAGE_ID })), 'Chat brought back.');
  if (!restored) return;
  await refreshSidebar().catch(() => {});
  const r = state.route;
  if (r?.name === 'project' && r.id === projectId && r.tab === 'chat' && r.chat === String(conversationId)) await renderProject();
}

function chatMenu(button, p, c) {
  openMenu(
    button,
    [
      { label: 'Select', icon: 'check', run: () => startSelection('chats', { id: c.id, projectId: p.id, list: p.id }) },
      { label: 'Rename…', icon: 'edit', run: () => renameChat(p, c) },
      { label: c.pinned ? 'Unpin' : 'Pin', icon: 'pin', run: () => setChatPinned(p, c, !c.pinned) },
      { label: 'Delete chat…', icon: 'trash', danger: true, run: () => deleteChat(p, c) },
    ],
    { onClose: menuClosed }
  );
}

/** Data that came while a menu was open is shown once it closes. */
const menuClosed = () => sidebar.redraw && renderSidebar();

const searchInput = $('#side-search');

function searchSnippetHtml(message) {
  let html = '';
  let at = 0;
  for (const range of message.marks ?? []) {
    const [start, length] = Array.isArray(range) ? range : [];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length < 1 || start < at || start + length > message.snippet.length) continue;
    html += `${esc(message.snippet.slice(at, start))}<mark>${esc(message.snippet.slice(start, start + length))}</mark>`;
    at = start + length;
  }
  return html + esc(message.snippet.slice(at));
}

function searchResultHref(kind, item) {
  const project = `#/project/${item.project_id ?? item.id}`;
  if (kind === 'projects') return project;
  const chat = `${project}/chat/${item.id}`;
  return kind === 'messages' ? `${chat}/run/${item.run_id}/message/${item.seq}` : chat;
}

function searchResultHtml(kind, item, index) {
  const title = kind === 'projects' ? item.name : item.title;
  return `<a class="side-search-result ${kind}" id="side-search-result-${index}" role="option" aria-selected="false" tabindex="-1" data-search-result="${index}" href="${searchResultHref(kind, item)}">
    ${icon(kind === 'projects' ? 'folder' : 'chat', 15)}
    <span class="side-search-result-text"><span class="side-search-result-title">${esc(title)}</span>
      ${kind === 'projects' ? '' : `<span class="side-search-result-project">${esc(item.project_name)}</span>`}
      ${kind === 'messages' ? `<span class="side-search-snippet">${searchSnippetHtml(item)}</span>` : ''}</span>
  </a>`;
}

function renderSearchResults() {
  const s = sidebar.search;
  const box = $('#side-projects');
  box.setAttribute('role', 'listbox');
  box.setAttribute('aria-label', 'Search results');
  box.setAttribute('aria-busy', String(!s.results && !s.error));
  searchInput.setAttribute('aria-expanded', 'true');
  if (!s.results && !s.error) {
    box.innerHTML = '<div class="side-search-status" role="status">Searching…</div>';
  } else if (s.error) {
    box.innerHTML = `<div class="side-search-status" role="alert">${esc(s.error)}</div>`;
  } else {
    const groups = [
      ['Projects', s.results.projects, 'projects'],
      ['Chats', s.results.chats, 'chats'],
      ['Messages', s.results.messages, 'messages'],
    ];
    let index = 0;
    let any = false;
    box.innerHTML = groups.map(([label, items, kind]) => {
      if (!items.length) return '';
      any = true;
      const heading = `side-search-heading-${kind}`;
      return `<section class="side-search-group" role="group" aria-labelledby="${heading}"><h2 id="${heading}">${label}<span>${items.length}</span></h2>
        ${items.map((item) => searchResultHtml(kind, item, index++)).join('')}</section>`;
    }).join('');
    if (!any) box.innerHTML = '<div class="side-search-status" role="status">No matches</div>';
  }
  updateSearchSelection();
}

function updateSearchSelection() {
  const s = sidebar.search;
  const options = $$('.side-search-result', $('#side-projects'));
  if (s.selected >= options.length) s.selected = -1;
  for (const option of options) {
    const active = Number(option.dataset.searchResult) === s.selected;
    option.classList.toggle('active', active);
    option.setAttribute('aria-selected', String(active));
  }
  if (s.selected >= 0 && options[s.selected]) searchInput.setAttribute('aria-activedescendant', options[s.selected].id);
  else searchInput.removeAttribute('aria-activedescendant');
}

async function runSidebarSearch() {
  const s = sidebar.search;
  const query = searchInput.value;
  const request = ++s.request;
  try {
    const results = await api('GET', `/api/search?q=${encodeURIComponent(query)}`);
    if (request !== s.request || !s.active || searchInput.value !== query) return;
    s.results = results;
    s.error = '';
  } catch {
    if (request !== s.request || !s.active || searchInput.value !== query) return;
    s.results = null;
    s.error = 'Search failed. Try again.';
  }
  s.selected = -1;
  renderSidebar();
}

function rememberSearchFocus(element) {
  if (element === searchInput) return;
  const s = sidebar.search;
  s.returnFocus = element;
  s.returnTarget = element && $('#side-projects').contains(element) ? focusTarget(element) : null;
}

function focusSidebarSearch() {
  const s = sidebar.search;
  rememberSearchFocus(document.activeElement);
  s.openedSidebar = window.matchMedia('(max-width: 900px)').matches && !document.body.classList.contains('side-open');
  if (s.openedSidebar) document.body.classList.add('side-open');
  closeMenu();
  searchInput.focus({ preventScroll: true });
  searchInput.select();
}

function clearSidebarSearch() {
  const s = sidebar.search;
  clearTimeout(s.timer);
  s.request++;
  s.active = false;
  document.body.classList.remove('side-searching');
  s.results = null;
  s.error = '';
  s.selected = -1;
  searchInput.value = '';
  searchInput.setAttribute('aria-expanded', 'false');
  searchInput.removeAttribute('aria-activedescendant');
  const box = $('#side-projects');
  box.removeAttribute('role');
  box.removeAttribute('aria-label');
  box.removeAttribute('aria-busy');
  if (s.openedSidebar) document.body.classList.remove('side-open');
  renderSidebar();
  if (s.returnTarget) $(s.returnTarget, box)?.focus({ preventScroll: true });
  else if (s.returnFocus?.isConnected) s.returnFocus.focus({ preventScroll: true });
  else searchInput.focus({ preventScroll: true });
  s.returnFocus = null;
  s.returnTarget = null;
  s.openedSidebar = false;
}

searchInput.addEventListener('pointerdown', () => {
  rememberSearchFocus(document.activeElement);
  sidebar.search.openedSidebar = false;
});
searchInput.addEventListener('focus', (e) => {
  if (e.relatedTarget && e.relatedTarget !== searchInput) rememberSearchFocus(e.relatedTarget);
});
searchInput.addEventListener('input', () => {
  const s = sidebar.search;
  clearTimeout(s.timer);
  s.request++;
  s.active = searchInput.value.length > 0;
  document.body.classList.toggle('side-searching', s.active);
  s.results = null;
  s.error = '';
  s.selected = -1;
  if (!s.active) {
    searchInput.setAttribute('aria-expanded', 'false');
    searchInput.removeAttribute('aria-activedescendant');
  }
  renderSidebar();
  if (s.active) s.timer = setTimeout(runSidebarSearch, 200);
});
searchInput.addEventListener('keydown', (e) => {
  const s = sidebar.search;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    clearSidebarSearch();
    return;
  }
  const options = $$('.side-search-result', $('#side-projects'));
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && options.length) {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    s.selected = s.selected < 0 ? (step > 0 ? 0 : options.length - 1) : (s.selected + step + options.length) % options.length;
    updateSearchSelection();
    options[s.selected]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && options.length) {
    e.preventDefault();
    options[s.selected < 0 ? 0 : s.selected].click();
  }
});

window.addEventListener('keydown', (e) => {
  if ($('#modal-root').children.length) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    focusSidebarSearch();
    return;
  }
  const typing = e.target.isContentEditable || e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing) {
    e.preventDefault();
    focusSidebarSearch();
    return;
  }
  if (e.key === 'Escape' && sidebar.search.active && $('#side-projects').contains(document.activeElement) && !menuOpen()) {
    e.preventDefault();
    e.stopPropagation();
    clearSidebarSearch();
  }
});

function renderSidebar() {
  // Not under an item that is being dragged, or under an open menu: once that is over.
  if (sorting.busy() || menuOpen()) {
    sidebar.redraw = true;
    return;
  }
  sidebar.redraw = false;
  if (sidebar.search.active) {
    renderSearchResults();
    renderSelectionBar();
    $$('.side-nav [data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === (state.route ?? {}).name));
    return;
  }
  pruneSelection();
  const lists = projectLists();
  sidebar.drawnFolders = state.folders.map((f) => f.id);
  sidebar.drawnLists = new Map([...lists].map(([key, list]) => [key, list.map((p) => p.id)]));
  sidebar.drawnChats = new Map(state.projects.map((p) => [p.id, (sidebar.conversations.get(p.id) ?? []).map(({ id, pinned }) => ({ id, pinned }))]));
  const r = state.route ?? {};
  const box = $('#side-projects');
  box.removeAttribute('role');
  box.removeAttribute('aria-label');
  box.removeAttribute('aria-busy');
  const focused = box.contains(document.activeElement) ? focusTarget(document.activeElement) : null;
  const loose = lists.get(0);
  box.innerHTML =
    state.projects.length || state.folders.length
      ? `${state.folders.map((f) => folderHtml(f, lists.get(f.id), r)).join('')}
         <div class="side-loose" data-list="0">${loose.map((p) => projectGroupHtml(p, r)).join('')}
           <div class="side-drop-out">Drop here to take it out of its folder</div></div>`
      : '<div class="side-empty">No projects yet.</div>';
  // Keyboard focus stays on the same folder, project or chat when the sidebar is drawn anew (new data, or a move).
  if (focused) $(focused, box)?.focus({ preventScroll: true });
  $$('[data-toggle-folder]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const id = Number(b.dataset.toggleFolder);
      if (sidebar.collapsedFolders.has(id)) sidebar.collapsedFolders.delete(id);
      else sidebar.collapsedFolders.add(id);
      storeSet('collapsedFolders', sidebar.collapsedFolders);
      renderSidebar();
      if (!sidebar.collapsedFolders.has(id)) refreshSidebar().catch(() => {});
    })
  );
  $$('[data-toggle-project]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const id = Number(b.dataset.toggleProject);
      if (sidebar.collapsed.has(id)) sidebar.collapsed.delete(id);
      else sidebar.collapsed.add(id);
      storeSet('collapsedProjects', sidebar.collapsed);
      renderSidebar();
      if (!sidebar.collapsed.has(id)) refreshSidebar().catch(() => {});
    })
  );
  $$('[data-more]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const id = Number(b.dataset.more);
      if (sidebar.showAll.has(id)) sidebar.showAll.delete(id);
      else sidebar.showAll.add(id);
      renderSidebar();
    })
  );
  $$('[data-folder-menu]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const f = state.folders.find((x) => x.id === Number(b.dataset.folderMenu));
      if (f) folderMenu(b, f);
    })
  );
  $$('[data-project-menu]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const p = state.projects.find((x) => x.id === Number(b.dataset.projectMenu));
      if (p) projectMenu(b, p);
    })
  );
  $$('[data-chat-menu]', box).forEach((b) =>
    b.addEventListener('click', () => {
      const group = b.closest('.side-project');
      const p = state.projects.find((x) => x.id === Number(group.dataset.project));
      const c = (sidebar.conversations.get(p?.id) ?? []).find((x) => x.id === Number(b.dataset.chatMenu));
      if (p && c) chatMenu(b, p, c);
    })
  );
  renderSelectionBar();
  $$('.side-nav [data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === r.name));
}

function renderSelectionBar() {
  const bar = $('#side-selection');
  const focused = bar.contains(document.activeElement) ? document.activeElement.dataset.selectionAction : null;
  const s = sidebar.selection;
  bar.hidden = !s || sidebar.search.active;
  if (!s || sidebar.search.active) {
    bar.innerHTML = '';
    return;
  }
  const count = s.ids.size;
  bar.innerHTML = `
    <div class="side-selection-count" role="status">${count} ${count === 1 ? s.kind.slice(0, -1) : s.kind} selected</div>
    <div class="side-selection-actions">
      ${s.kind === 'projects' ? '<button type="button" class="small" data-selection-action="move">Move to folder…</button>' : ''}
      <button type="button" class="small danger" data-selection-action="delete">Delete</button>
      <button type="button" class="small" data-selection-action="cancel">Cancel</button>
    </div>`;
  $('[data-selection-action="move"]', bar)?.addEventListener('click', (e) => selectionMoveMenu(e.currentTarget));
  $('[data-selection-action="delete"]', bar).addEventListener('click', () => s.kind === 'chats' ? deleteSelectedChats() : deleteSelectedProjects());
  $('[data-selection-action="cancel"]', bar).addEventListener('click', () => cancelSelection(true));
  if (focused) $(`[data-selection-action="${focused}"]`, bar)?.focus({ preventScroll: true });
}

function selectableAt(target) {
  const chat = target.closest?.('[data-chat-link]');
  const chatRow = target.closest?.('.side-chat-row[data-chat]');
  if (chatRow && (chat || !target.closest('button'))) {
    const projectId = Number(chatRow.closest('.side-project').dataset.project);
    return { kind: 'chats', item: { id: Number(chatRow.dataset.chat), projectId, list: projectId } };
  }
  const project = target.closest?.('.side-project-name');
  const head = target.closest?.('.side-project-head');
  if (head && (project || !target.closest('button, a'))) {
    const group = head.closest('.side-project');
    return { kind: 'projects', item: { id: Number(group.dataset.project), list: Number(group.parentElement.dataset.list) } };
  }
  return null;
}

/** Where a focused element of the sidebar is found again after the sidebar is drawn anew. */
function focusTarget(el) {
  const project = el.closest('.side-project')?.dataset.project;
  for (const key of ['chat', 'chatLink', 'chatMenu', 'toggleProject', 'toggleFolder', 'folderMenu', 'projectMenu', 'more']) {
    if (el.dataset[key]) return `[data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${el.dataset[key]}"]`;
  }
  if (!project) return null;
  if (el.classList.contains('side-project-name')) return `.side-project[data-project="${project}"] .side-project-name`;
  if (el.classList.contains('new')) return `.side-project[data-project="${project}"] .side-chat.new`;
  return null;
}

function folderHtml(f, list, r) {
  const open = !sidebar.collapsedFolders.has(f.id);
  const count = list.length;
  // Folded shut, it shows what its projects would: one working, one needing attention, the one open on the right.
  const here = !open && r.name === 'project' && list.some((p) => p.id === r.id);
  const dot = open
    ? ''
    : list.some((p) => p.active_run_id)
      ? '<span class="side-dot working" title="Working now"></span>'
      : list.some(needsAttention)
        ? '<span class="side-dot attention" title="Needs your attention"></span>'
        : '';
  return `<div class="side-folder ${open ? 'open' : ''} ${here ? 'here' : ''}" data-folder="${f.id}">
      <div class="side-folder-head">
        <button class="side-folder-name" data-toggle-folder="${f.id}" aria-expanded="${open}" title="${esc(f.name)}" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">${icon('chevron', 14)}${icon('folder', 15)}<span class="side-folder-label">${esc(f.name)}</span></button>${dot}
        <span class="side-folder-count" title="${count} project${count === 1 ? '' : 's'}">${count}</span>
        <button class="side-menu-btn" data-folder-menu="${f.id}" aria-label="Rename or delete the folder ${esc(f.name)}" title="Rename or delete">${icon('dots', 16)}</button>
      </div>
      ${open ? `<div class="side-folder-body" data-list="${f.id}">${count ? list.map((p) => projectGroupHtml(p, r)).join('') : '<div class="side-folder-empty">Empty. Drag a project here.</div>'}</div>` : ''}
    </div>`;
}

function projectGroupHtml(p, r) {
  const open = !sidebar.collapsed.has(p.id);
  const here = r.name === 'project' && r.id === p.id;
  const selecting = Boolean(sidebar.selection);
  const selected = sidebar.selection?.kind === 'projects' && sidebar.selection.ids.has(p.id);
  const chats = sidebar.conversations.get(p.id) ?? [];
  const pinned = chats.filter((c) => c.pinned);
  const unpinned = chats.filter((c) => !c.pinned);
  // Pinned chats are always shown; the limit applies to the rest.
  const shown = sidebar.showAll.has(p.id) ? chats : [...pinned, ...unpinned.slice(0, SIDEBAR_CHATS)];
  const dot = p.active_run_id
    ? '<span class="side-dot working" title="Working now"></span>'
    : needsAttention(p)
      ? '<span class="side-dot attention" title="Needs your attention"></span>'
      : '';
  return `<div class="side-project ${open ? 'open' : ''} ${here ? 'here' : ''}" data-project="${p.id}">
      <div class="side-project-head ${selected ? 'selected' : ''}">
        <button class="side-toggle" data-toggle-project="${p.id}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(p.name)}" aria-expanded="${open}">${icon('chevron', 14)}</button>
        <a href="#/project/${p.id}" class="side-project-name" title="${esc(p.name)}" draggable="false" ${selecting ? `role="button" aria-pressed="${selected}" aria-keyshortcuts="Enter Space Alt+ArrowUp Alt+ArrowDown"` : 'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"'}>${selecting ? `<span class="side-check" aria-hidden="true">${selected ? icon('check', 12) : ''}</span>` : ''}<span class="side-project-label">${esc(p.name)}</span></a>${dot}
        <span class="side-agent ${p.agent}">${agentIcon(p.agent, { size: 14, label: false })}</span>
        <button class="side-menu-btn" data-project-menu="${p.id}" aria-label="Select or move ${esc(p.name)} to a folder" title="Select or move to a folder">${icon('dots', 16)}</button>
      </div>
      ${open ? `<div class="side-chats">
        <a class="side-chat new ${here && r.chat === 'new' ? 'active' : ''}" href="#/project/${p.id}/chat/new">${icon('plus', 14)}<span>New chat</span></a>
        ${shown.map((c) => {
          const active = here && r.tab === 'chat' && r.chat === String(c.id);
          const selected = sidebar.selection?.kind === 'chats' && sidebar.selection.ids.has(selectionKey('chats', p.id, c.id));
          return `<div class="side-chat-row ${active ? 'active' : ''} ${selected ? 'selected' : ''}" data-chat="${c.id}" data-pinned="${c.pinned ? 1 : 0}">
            <a class="side-chat ${active ? 'active' : ''}" href="#/project/${p.id}/chat/${c.id}" title="${esc(c.title)}" data-chat-link="${c.id}" draggable="false" ${selecting ? `role="button" aria-pressed="${selected}" aria-keyshortcuts="Enter Space Alt+ArrowUp Alt+ArrowDown"` : 'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"'}>
              ${selecting ? `<span class="side-check" aria-hidden="true">${selected ? icon('check', 12) : ''}</span>` : ''}<span class="side-chat-title">${c.pinned ? `<span class="side-chat-pin" title="Pinned">${icon('pin', 12)}</span>` : ''}${c.running ? '<span class="side-dot working"></span>' : c.last_status === 'failed' ? '<span class="side-dot attention" title="Did not finish"></span>' : ''}<span class="side-chat-text">${esc(c.title)}</span></span>
              <span class="side-chat-when">${esc(shortAgo(c.last_active))}</span></a>
            <button class="side-menu-btn" data-chat-menu="${c.id}" aria-label="Select, rename, pin or delete chat ${esc(c.title)}" title="Select, rename, pin or delete">${icon('dots', 16)}</button>
          </div>`;
        }).join('')}
        ${unpinned.length > SIDEBAR_CHATS ? `<button class="side-more" data-more="${p.id}">${sidebar.showAll.has(p.id) ? 'Show fewer' : `Show all ${chats.length}`}</button>` : ''}
      </div>` : ''}
    </div>`;
}

$('#side-new-folder').addEventListener('click', () => newFolder());

$('#side-projects').addEventListener('click', (e) => {
  if (e.button !== 0) return; // middle-click still opens the link in a new tab
  const choice = selectableAt(e.target);
  if (!choice || (!sidebar.selection && !e.ctrlKey && !e.metaKey && !e.shiftKey)) return;
  e.preventDefault();
  toggleSelected(choice.kind, choice.item, e.shiftKey);
});
$('#side-projects').addEventListener('keydown', (e) => {
  if (!sidebar.selection || (e.key !== ' ' && e.key !== 'Enter')) return;
  const choice = selectableAt(e.target);
  if (!choice) return;
  e.preventDefault();
  if (!e.repeat) toggleSelected(choice.kind, choice.item, e.shiftKey);
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !sidebar.selection || menuOpen() || $('#modal-root').children.length) return;
  e.preventDefault();
  e.stopPropagation();
  cancelSelection(true);
});

// ---------------- router ----------------

/** The page the current address asks for (public/js/route.js). */
function parseRoute() {
  return routeOf(location.hash);
}

let ignoreNextRoute = false;
let currentHash = location.hash;
let routeSeq = 0;
/** Returns a check that tells whether a newer navigation has started since this render began. */
const routeGuard = () => {
  const seq = routeSeq;
  return () => seq !== routeSeq;
};

async function router() {
  if (ignoreNextRoute) {
    ignoreNextRoute = false;
    return;
  }
  if (state.editing && !confirm('You have unsaved changes. Leave anyway?')) {
    ignoreNextRoute = true;
    location.hash = currentHash;
    return;
  }
  currentHash = location.hash;
  routeSeq++;
  state.editing = false;
  closeChat();
  closeUsage();
  state.route = parseRoute();
  const r = state.route;
  document.body.classList.remove('side-open');
  renderSidebar();
  view.className = r.name === 'project' ? 'view project-view' : 'view page-view';
  try {
    if (r.name === 'home') await renderHome();
    else if (r.name === 'settings') await renderSettings();
    else if (r.name === 'schedules') await renderSchedules();
    else if (r.name === 'usage') await renderUsagePage();
    else if (r.name === 'new') await renderNewProject();
    else if (r.name === 'project') await renderProject();
  } catch (err) {
    view.className = 'view page-view';
    view.innerHTML = `<div class="panel"><h2>Something went wrong</h2><p>${esc(err.message)}</p><a href="#/">Back to the start</a></div>`;
  }
}

// ---------------- home ----------------

async function renderHome() {
  const stale = routeGuard();
  const projects = state.projects.length ? state.projects : await api('GET', '/api/projects');
  if (stale()) return;
  if (projects.length) {
    // Continue where the work happens: the project that worked most recently.
    const recent = [...projects].sort((a, b) => String(b.last_run?.started_at ?? '').localeCompare(String(a.last_run?.started_at ?? '')))[0];
    location.replace(`#/project/${recent.id}`);
    return;
  }
  view.innerHTML = `
    <div class="welcome">
      <div class="welcome-mark">${icon('spark', 30)}</div>
      <h1>Welcome to Claude Agent Runner</h1>
      <p class="muted">Describe a project in your own words, and an AI agent works on it step by step: when you chat with it, and on a schedule while you are away.</p>
      <a class="btn primary big" href="#/new">${icon('plus', 16)} Add your first project</a>
    </div>`;
}

// ---------------- project: header and tabs ----------------

const PROJECT_TABS = [
  ['chat', 'Chat', 'chat'],
  ['memory', 'Memory', 'book'],
  ['runs', 'Runs', 'list'],
  ['setup', 'Setup', 'wrench'],
];

async function renderProject() {
  const stale = routeGuard();
  const r = state.route;
  const p = await api('GET', `/api/projects/${r.id}`);
  if (stale()) return;
  state.project = p;
  if (r.tab === 'run-link') {
    const run = await api('GET', `/api/runs/${r.run}`).catch(() => null);
    location.replace(run?.conversation_id ? `#/project/${p.id}/chat/${run.conversation_id}/run/${run.id}` : `#/project/${p.id}/runs`);
    return;
  }
  if (r.tab === 'chat' && !r.chat) {
    // The project itself opens its current conversation, or a new chat when it has none yet.
    location.replace(`#/project/${p.id}/chat/${p.conversation_id ?? 'new'}`);
    return;
  }
  view.innerHTML = `<header class="project-top" id="project-header"></header><div id="tab-content" class="tab-content ${r.tab === 'chat' ? 'is-chat' : 'is-page'}"></div>`;
  renderProjectHeader();
  const content = $('#tab-content');
  if (r.tab === 'chat') await renderChat(content, p, r.chat === 'new' ? 'new' : Number(r.chat), { focusRun: r.run, focusLog: r.log, stale, restore: restoreChat });
  else if (r.tab === 'setup') await renderSetupTab(content);
  else if (r.tab === 'memory') await renderMemoryTab(content);
  else await renderRunsTab(content);
}

function renderProjectHeader() {
  const p = state.project;
  const r = state.route;
  const header = $('#project-header');
  if (!header || !p || r?.name !== 'project') return;
  const chatTitle =
    r.tab !== 'chat' ? '' : r.chat === 'new' ? 'New chat' : (sidebar.conversations.get(p.id) ?? []).find((c) => String(c.id) === r.chat)?.title ?? '';
  header.innerHTML = `
    <div class="top-row">
      <button class="icon-btn side-open-btn" id="side-open" aria-label="Show projects">${icon('menu', 18)}</button>
      <div class="top-title">
        <div class="top-project"><a href="#/project/${p.id}" title="${esc(p.name)}">${esc(p.name)}</a>${agentBadge(p.agent)}${p.active_run_id ? '<span class="status running">working</span>' : ''}</div>
        <div class="top-sub">${chatTitle ? `<span class="top-chat" title="${esc(chatTitle)}">${esc(chatTitle)}</span><span class="sep">·</span>` : ''}<a href="#/schedules" title="Scheduled tasks">${icon('clock', 12)} <span class="top-schedule">${esc(p.schedule_text)}${p.enabled ? (p.next_run ? ` · next ${esc(fmtTime(p.next_run, p.timezone))}` : '') : ' · paused'}</span></a></div>
      </div>
      <nav class="top-tabs" aria-label="Project">${PROJECT_TABS.map(([k, l, ic]) => `<a href="#/project/${p.id}/${k}" class="${r.tab === k ? 'active' : ''}" aria-label="${l}" title="${l}" ${r.tab === k ? 'aria-current="page"' : ''}>${icon(ic, 14)}<span>${l}</span></a>`).join('')}</nav>
      <div class="top-actions">
        ${p.active_run_id ? '' : `<button class="ghost" id="hdr-run" title="Start a session on the standing task now">${icon('play', 13)} Run now</button>`}
        <button class="icon-btn" id="hdr-folder" title="${state.serverMode ? 'Download the project files (ZIP)' : 'Open the project folder'}" aria-label="${state.serverMode ? 'Download the project files (ZIP)' : 'Open the project folder'}">${icon('folder', 16)}</button>
        ${p.has_index_html ? `<button class="icon-btn" id="hdr-index" title="Open the website (index.html)" aria-label="Open the website (index.html)">${icon('globe', 16)}</button>` : ''}
      </div>
    </div>
    ${p.folder_exists ? '' : `<div class="top-note bad">The project folder was not found on this computer. Choose where it is in <a href="#/project/${p.id}/setup">Setup</a>.</div>`}
    ${p.paused_reason && !p.enabled ? `<div class="top-note">${esc(p.paused_reason)}</div>` : ''}`;
  $('#side-open', header).addEventListener('click', () => document.body.classList.add('side-open'));
  $('#hdr-run', header)?.addEventListener('click', () => runNow(p.id));
  if (state.serverMode) {
    // On a server the files are not on the visitor's computer: download them, or view the website in the browser.
    $('#hdr-folder', header).addEventListener('click', () => (location.href = `/api/projects/${p.id}/download`));
    $('#hdr-index', header)?.addEventListener('click', () => window.open(`/preview/${p.id}/`, '_blank', 'noopener'));
  } else {
    $('#hdr-folder', header).addEventListener('click', () => attempt(() => api('POST', `/api/projects/${p.id}/open`, { target: 'folder' })));
    $('#hdr-index', header)?.addEventListener('click', () => attempt(() => api('POST', `/api/projects/${p.id}/open`, { target: 'index' })));
  }
}

async function refreshProjectHeader() {
  if (state.route?.name !== 'project') return;
  state.project = await api('GET', `/api/projects/${state.route.id}`);
  renderProjectHeader();
  chatProjectUpdated(state.project);
  refreshSidebarSoon();
}

/** "Run now": a session on the standing task, shown in the project's conversation. */
async function runNow(projectId) {
  const r = await attempt(() => api('POST', `/api/projects/${projectId}/run`));
  if (!r) return;
  if (r.status === 'skipped') {
    toast(`Not started: ${r.reason.replace(/^skipped: /, '')}`, 'error');
    return;
  }
  toast('Session started');
  const target = `#/project/${projectId}/chat/${r.conversationId}`;
  if (location.hash !== target) location.hash = target;
  refreshCurrent();
}

// ---------------- schedule editor ----------------

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TIMEZONES = (() => {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['Europe/Istanbul', 'UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York'];
  }
})();

/** Regular repeat intervals (minutes). They divide an hour or a day evenly, so the rhythm never drifts. */
const INTERVALS = [15, 30, 60, 120, 180, 240, 360, 480, 720];
const intervalLabel = (m) => (m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`);

function scheduleEditorHtml(schedule, timezone) {
  let s = schedule || { type: 'daily', time: '09:00' };
  // Older projects saved "every N hours"; show them as the equivalent interval when possible.
  if (s.type === 'hours' && INTERVALS.includes(Number(s.every) * 60)) s = { type: 'interval', minutes: Number(s.every) * 60 };
  const type = s.type === 'hours' ? 'cron' : s.type || 'daily';
  const expr = s.type === 'hours' ? `0 */${s.every} * * *` : s.expr ?? '';
  const minutes = Number(s.minutes ?? 60);
  const days = new Set(s.days ?? [1, 2, 3, 4, 5]);
  return `
    <div class="schedule-editor">
      <div class="inline-choice">
        ${[['interval', 'Repeat every…'], ['daily', 'Every day'], ['weekdays', 'On selected weekdays'], ['cron', 'Advanced']]
          .map(([v, l]) => `<label><input type="radio" name="stype" value="${v}" ${type === v ? 'checked' : ''}/> ${l}</label>`)
          .join('')}
      </div>
      <div data-s="interval" class="row" style="margin-top:12px">Repeat every
        <select name="interval" style="width:auto">${INTERVALS.map((m) => `<option value="${m}" ${m === minutes ? 'selected' : ''}>${intervalLabel(m)}</option>`).join('')}</select></div>
      <div data-s="daily" class="row" style="margin-top:12px">Run every day at <input type="time" name="time_daily" value="${esc(s.time ?? '09:00')}"/></div>
      <div data-s="weekdays" style="margin-top:12px">
        <div class="inline-choice days">${DAY_LABELS.map((d, i) => `<label><input type="checkbox" name="day" value="${i}" ${days.has(i) ? 'checked' : ''}/> ${d}</label>`).join('')}</div>
        <div class="row" style="margin-top:10px">at <input type="time" name="time_weekdays" value="${esc(s.time ?? '09:00')}"/></div>
      </div>
      <div data-s="cron" style="margin-top:12px">
        <input type="text" name="expr" placeholder="minute hour day month weekday, e.g. 0 9 * * 1-5" value="${esc(expr)}"/>
        <div class="muted small">Standard cron syntax with 5 fields. Only for advanced use.</div>
      </div>
      <label>Timezone</label>
      <input type="text" name="timezone" list="tz-list" value="${esc(timezone || 'Europe/Istanbul')}" style="max-width:320px"/>
      <datalist id="tz-list">${TIMEZONES.map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
      <div class="field-msg" data-preview></div>
    </div>`;
}

function readSchedule(root) {
  const type = $('[name=stype]:checked', root)?.value || 'daily';
  const timezone = $('[name=timezone]', root).value.trim() || 'Europe/Istanbul';
  let schedule;
  if (type === 'interval') schedule = { type, minutes: Number($('[name=interval]', root).value) || 60 };
  else if (type === 'daily') schedule = { type, time: $('[name=time_daily]', root).value || '09:00' };
  else if (type === 'weekdays') schedule = { type, time: $('[name=time_weekdays]', root).value || '09:00', days: $$('[name=day]:checked', root).map((c) => Number(c.value)) };
  else schedule = { type: 'cron', expr: $('[name=expr]', root).value.trim() };
  return { schedule, timezone };
}

function wireScheduleEditor(root) {
  const update = async () => {
    const type = $('[name=stype]:checked', root)?.value;
    $$('[data-s]', root).forEach((el) => (el.style.display = el.dataset.s === type ? '' : 'none'));
    const { schedule, timezone } = readSchedule(root);
    const preview = $('[data-preview]', root);
    const r = await api('POST', '/api/schedule/preview', { schedule, timezone }).catch((e) => ({ ok: false, message: e.message }));
    if (r.ok) {
      preview.className = 'field-msg ok';
      preview.innerHTML = `Next runs: ${r.next.map((d) => esc(fmtTime(d, timezone))).join(' · ')}`;
    } else {
      preview.className = 'field-msg bad';
      preview.textContent = r.message;
    }
  };
  root.addEventListener('input', update);
  root.addEventListener('change', update);
  update();
}

// ---------------- new project ----------------

/** Opens the Windows folder picker (it appears on this computer, possibly behind the browser). */
async function browseFolder(input, button, onPicked) {
  button.disabled = true;
  const old = button.textContent;
  button.textContent = 'Waiting for the folder window…';
  toast('A "Choose folder" window opened. If you do not see it, look for it in the taskbar.');
  try {
    const r = await api('POST', '/api/pick-folder', { initial: input.value });
    if (r.folder) {
      input.value = r.folder;
      onPicked?.();
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = old;
  }
}

async function checkFolderField(input, msg) {
  const r = await api('POST', '/api/validate-folder', { folder: input.value }).catch((e) => ({ ok: false, message: e.message }));
  msg.className = `field-msg ${r.ok ? 'ok' : 'bad'}`;
  msg.textContent = r.message + (r.ok && r.is_git ? ' It is a git repository, so you can switch restore points to git commits in Setup.' : '');
  if (r.ok && r.folder) input.value = r.folder;
  return r.ok;
}

// ---- Agents ----

let agentsCache = null;
async function loadAgents(refresh = false) {
  if (!agentsCache || refresh) agentsCache = await api('GET', `/api/agents${refresh ? '?refresh=1' : ''}`).catch(() => null);
  return agentsCache;
}

const kimiModelName = (kimi, id) => kimi?.models?.find((m) => m.id === id)?.name ?? id;
const planName = (plan) => (plan ? String(plan).charAt(0).toUpperCase() + String(plan).slice(1) : '');

/** ChatGPT's reasoning levels; each model offers some of them. */
const CODEX_EFFORT_LABELS = { low: 'Low (fastest)', medium: 'Medium', high: 'High (recommended)', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra (slowest)' };

/** The reasoning levels the chosen ChatGPT model offers (all of them while the model list is unknown). */
function codexEffortOptions(codex, modelId, current) {
  const model = codex?.models?.find((m) => m.id === (modelId || codex?.preferredModel));
  const offered = (model?.efforts ?? []).filter((e) => CODEX_EFFORT_LABELS[e]);
  const levels = offered.length ? offered : Object.keys(CODEX_EFFORT_LABELS);
  const selected = levels.includes(current) ? current : levels.includes('high') ? 'high' : model?.defaultEffort ?? levels[0];
  return levels.map((e) => `<option value="${e}" ${e === selected ? 'selected' : ''}>${CODEX_EFFORT_LABELS[e]}</option>`).join('');
}

/** Keeps the reasoning levels in line with the chosen ChatGPT model. */
function wireCodexEffort(root, info) {
  const model = $('[data-codex-model]', root);
  const effort = $('[data-codex-effort]', root);
  if (model && effort) model.addEventListener('change', () => (effort.innerHTML = codexEffortOptions(info?.codex, model.value, effort.value)));
}

function agentStatusHtml(agent, info) {
  if (!info) return '<span class="muted">Checking…</span>';
  if (agent === 'claude') {
    return info.claude.ready
      ? '<span class="field-msg ok">✓ API key is set</span>'
      : '<span class="field-msg bad">No API key yet — add it in Settings before the first run.</span>';
  }
  if (agent === 'openrouter') {
    if (info.openrouter?.paused_by_cap) return '<span class="field-msg bad">Monthly cap reached</span>';
    return info.openrouter?.ready
      ? '<span class="field-msg ok">✓ API key is saved</span>'
      : '<span class="field-msg bad">Add an API key in Settings before the first run.</span>';
  }
  if (agent === 'codex') {
    const c = info.codex;
    if (!c) return '<span class="muted">Checking…</span>';
    if (state.serverMode && !(c.installed && c.loggedIn)) {
      return `<span class="field-msg bad">ChatGPT is not ${c.installed ? 'signed in' : 'installed'} on the server yet. The server's administrator sets it up.</span>`;
    }
    if (!c.installed) return '<span class="field-msg bad">Codex CLI (for ChatGPT) is not installed on this computer. <a href="#/settings">Set it up in Settings</a>.</span>';
    if (!c.loggedIn) return '<span class="field-msg bad">Codex CLI is not signed in with ChatGPT on this computer. <a href="#/settings">Sign in from Settings</a>.</span>';
    return `<span class="field-msg ok">✓ Ready (Codex ${esc(c.version ?? '?')}${c.plan ? `, ChatGPT ${esc(planName(c.plan))}` : ''}) · default model: ${esc(kimiModelName(c, c.preferredModel) ?? 'Codex default')}</span>`;
  }
  if (agent === 'gemini') {
    const g = info.gemini;
    if (!g) return '<span class="muted">Checking…</span>';
    return g.installed && g.loggedIn
      ? `<span class="field-msg ok">✓ Ready (version ${esc(g.version ?? '?')})</span>`
      : `<span class="field-msg bad">${esc(g.message)}</span>`;
  }
  const k = info.kimi;
  if (state.serverMode && !(k.installed && k.loggedIn)) {
    return `<span class="field-msg bad">Kimi is not ${k.installed ? 'logged in' : 'installed'} on the server yet. The server's administrator sets it up.</span>`;
  }
  if (!k.installed) return '<span class="field-msg bad">Kimi Code CLI is not installed on this computer. <a href="#/settings">Set it up in Settings</a>.</span>';
  if (!k.loggedIn) return '<span class="field-msg bad">Kimi Code CLI is not logged in on this computer. <a href="#/settings">Log in from Settings</a>.</span>';
  return `<span class="field-msg ok">✓ Ready (version ${esc(k.version ?? '?')}) · best model: ${esc(kimiModelName(k, k.preferredModel) ?? 'default')}</span>`;
}

/** Model (and, for Kimi and ChatGPT, thinking effort) fields for the chosen agent. */
function agentOptionsHtml(agent, info, project = {}) {
  if (agent === 'openrouter') return openRouterModelHtml(project.model || '');
  if (agent === 'claude') {
    const models = info?.claude?.models ?? state.models?.models ?? [];
    return `<label>Claude model</label><select name="model">${modelOptions(models, project.model || '', true)}</select>`;
  }
  if (agent === 'codex') {
    const codex = info?.codex;
    const models = codex?.models ?? [];
    const best = codex?.preferredModel ? kimiModelName(codex, codex.preferredModel) : null;
    const current = project.model || '';
    const options = [`<option value="">Codex default${best ? ` (${esc(best)})` : ''}</option>`]
      .concat(current && !models.some((m) => m.id === current) ? [`<option value="${esc(current)}" selected>${esc(current)}</option>`] : [])
      .concat(models.map((m) => `<option value="${esc(m.id)}" ${m.id === current ? 'selected' : ''}>${esc(m.name)}</option>`));
    return `<div class="row" style="gap:28px;align-items:flex-start">
        <div><label>ChatGPT model</label><select name="model" data-codex-model>${options.join('')}</select></div>
        <div><label>Reasoning</label><select name="effort" data-codex-effort>${codexEffortOptions(codex, current, project.effort || 'high')}</select></div>
      </div>`;
  }
  if (agent === 'gemini') {
    // "Auto" is the first option already.
    const models = (info?.gemini?.models ?? []).filter((m) => m.id !== 'auto');
    const current = project.model || '';
    const options = ['<option value="">Best available (Auto)</option>']
      .concat(current && !models.some((m) => m.id === current) ? [`<option value="${esc(current)}" selected>${esc(current)}</option>`] : [])
      .concat(models.map((m) => `<option value="${esc(m.id)}" ${m.id === current ? 'selected' : ''}>${esc(m.name)}</option>`));
    return `<label>Gemini model</label><select name="model">${options.join('')}</select>`;
  }
  const kimi = info?.kimi;
  const models = kimi?.models ?? [];
  const best = kimi?.preferredModel ? kimiModelName(kimi, kimi.preferredModel) : 'Kimi default';
  const current = project.model || '';
  const options = [`<option value="">Best available (${esc(best)})</option>`]
    .concat(current && !models.some((m) => m.id === current) ? [`<option value="${esc(current)}" selected>${esc(current)}</option>`] : [])
    .concat(models.map((m) => `<option value="${esc(m.id)}" ${m.id === current ? 'selected' : ''}>${esc(m.name)} (${esc(m.id)})</option>`));
  const effort = project.effort || 'max';
  return `<div class="row" style="gap:28px;align-items:flex-start">
      <div><label>Kimi model</label><select name="model">${options.join('')}</select>
        ${kimi && kimi.loggedIn && !kimi.hasK31 ? '<div class="muted small">K3.1 Pro is not in your Kimi model list yet. In Kimi, type /logout and then /login to refresh it.</div>' : ''}</div>
      <div><label>Thinking</label><select name="effort">${['max', 'high', 'low'].map((e) => `<option value="${e}" ${e === effort ? 'selected' : ''}>${e === 'max' ? 'Max (best results)' : e === 'high' ? 'High' : 'Low (fastest)'}</option>`).join('')}</select></div>
    </div>`;
}

async function renderNewProject() {
  const stale = routeGuard();
  const [templates] = await Promise.all([api('GET', '/api/templates'), loadModels()]);
  if (stale()) return;
  view.innerHTML = `
    <h1>Add a project</h1>
    <p class="muted">Set this up once. The agent you choose then works on the project when you chat with it, and by itself on your schedule, one step at a time.</p>
    <form id="new-form" class="panel">
      <label>1. Project name</label>
      <input type="text" name="name" placeholder="For example: My website" maxlength="200" required autofocus/>

      <label>2. Who should do the work? <span class="hint">You choose this once. It cannot be changed later.</span></label>
      <div class="agent-choices">
        <label class="agent-card"><input type="radio" name="agent" value="claude"/>
          <div><div class="agent-card-title">${agentIcon('claude', { size: 28, label: false })}<b>Claude</b></div><span class="muted small">uses your Anthropic API key · you pay per use</span>
          <div class="small" data-agent-status="claude"><span class="muted">Checking…</span></div></div></label>
        <label class="agent-card"><input type="radio" name="agent" value="kimi"/>
          <div><div class="agent-card-title">${agentIcon('kimi', { size: 28, label: false })}<b>Kimi Code CLI</b></div><span class="muted small">uses your Kimi subscription · no per-use cost</span>
          <div class="small" data-agent-status="kimi"><span class="muted">Checking Kimi…</span></div></div></label>
        <label class="agent-card"><input type="radio" name="agent" value="codex"/>
          <div><div class="agent-card-title">${agentIcon('codex', { size: 28, label: false })}<b>ChatGPT</b></div><span class="muted small">OpenAI's Codex, on your ChatGPT subscription · no per-use cost</span>
          <div class="small" data-agent-status="codex"><span class="muted">Checking ChatGPT…</span></div></div></label>
        <label class="agent-card"><input type="radio" name="agent" value="gemini"/>
          <div><div class="agent-card-title">${agentIcon('gemini', { size: 28, label: false })}<b>Gemini</b></div><span class="muted small">Uses your Google account quota</span>
          <div class="small" data-agent-status="gemini"><span class="muted">Checking Gemini…</span></div></div></label>
        <label class="agent-card"><input type="radio" name="agent" value="openrouter"/>
          <div><div class="agent-card-title">${agentIcon('openrouter', { size: 28, label: false })}<b>OpenRouter</b></div><span class="muted small">Pays per use from your OpenRouter credits</span>
          <div class="small" data-agent-status="openrouter"><span class="muted">Checking…</span></div></div></label>
      </div>
      <div id="agent-options"></div>

      ${state.serverMode ? '' : `<label>3. Folder on this computer <span class="hint">The agent only works inside this folder. A new folder in the app's "projects" folder is suggested, so the project moves along if you ever copy the app to another computer.</span></label>
      <div class="row"><input type="text" name="folder" style="flex:1"/>
        <button type="button" id="browse-folder">Browse…</button></div>
      <div class="field-msg" id="folder-msg"></div>`}

      <label for="github-repo">GitHub repository <span class="hint">optional</span></label>
      <input id="github-repo" type="text" name="repo" placeholder="owner/name or GitHub URL"/>
      <label for="github-base">Base branch <span class="hint">optional, uses the repository’s default branch</span></label>
      <input id="github-base" type="text" name="base"/>
      <p class="muted small">GitHub projects use a new or empty folder. Add your token in <a href="#/settings">Settings</a>.</p>

      <label>${state.serverMode ? 3 : 4}. What should be built? <span class="hint">Describe it in your own words. The agent reads this at the start of every session.</span></label>
      <textarea name="brief" class="big" placeholder="For example: A simple personal website for me with a short introduction, my hobbies, a photo gallery and a contact section. It should look clean and work on phones."></textarea>
      <div class="muted small" style="margin-top:6px"><a href="javascript:void 0" id="use-template">Use a detailed template instead</a></div>

      <h2>${state.serverMode ? 4 : 5}. When should it work on it?</h2>
      <p class="muted small" style="margin-top:-6px">You can change this any time later under Scheduled tasks.</p>
      <div id="schedule-box">${scheduleEditorHtml(null, 'Europe/Istanbul')}</div>
      <label class="inline-choice" style="margin-top:16px"><input type="checkbox" name="enabled" checked/> Turn the schedule on now</label>

      <details class="advanced">
        <summary>Advanced options</summary>
        <label>Standing instruction for every session</label>
        <textarea name="task_prompt">${esc(templates.task_prompt)}</textarea>
      </details>

      <div class="row" style="margin-top:22px"><button class="primary big" type="submit">Create project</button><a class="btn" href="#/">Cancel</a></div>
    </form>`;
  state.editing = false;
  wireScheduleEditor($('#schedule-box'));
  const form = $('#new-form');
  const msg = $('#folder-msg');
  let folderTouched = false;
  let agentsInfo = null;

  const showAgentOptions = () => {
    const agent = $('[name=agent]:checked', form)?.value;
    $$('.agent-card', form).forEach((card) => card.classList.toggle('selected', $('input', card).checked));
    const options = $('#agent-options');
    if (agent === 'openrouter' && $('[data-openrouter-model]', options)) return;
    options.innerHTML = agent ? agentOptionsHtml(agent, agentsInfo) : '';
    wireCodexEffort(options, agentsInfo);
    wireOpenRouterModel(options);
  };
  $$('[name=agent]', form).forEach((r) => r.addEventListener('change', showAgentOptions));
  loadAgents(true).then((info) => {
    if (stale()) return;
    agentsInfo = info;
    for (const agent of ['claude', 'kimi', 'codex', 'gemini', 'openrouter']) $(`[data-agent-status=${agent}]`, form).innerHTML = agentStatusHtml(agent, info);
    showAgentOptions();
  });

  const suggest = async () => {
    if (folderTouched || !form.folder) return;
    const r = await api('GET', `/api/suggest-folder?name=${encodeURIComponent(form.name.value.trim() || 'My project')}`).catch(() => null);
    if (r?.folder && !folderTouched) {
      form.folder.value = r.folder;
      checkFolderField(form.folder, msg);
    }
  };
  let suggestTimer = null;
  form.name.addEventListener('input', () => {
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(suggest, 300);
  });
  // The web version has no folder field: the app gives every project a folder of its own.
  form.folder?.addEventListener('input', () => (folderTouched = true));
  form.folder?.addEventListener('change', () => checkFolderField(form.folder, msg));
  $('#browse-folder')?.addEventListener('click', (e) =>
    browseFolder(form.folder, e.currentTarget, () => {
      folderTouched = true;
      checkFolderField(form.folder, msg);
    })
  );
  $('#use-template').addEventListener('click', () => {
    if (form.brief.value.trim() && !confirm('Replace what you wrote with the template?')) return;
    form.brief.value = templates.brief;
  });
  suggest();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!form.name.value.trim()) return toast('Give the project a name', 'error');
    const agent = $('[name=agent]:checked', form)?.value;
    if (!agent) return toast('Choose Claude, Kimi, ChatGPT, Gemini or OpenRouter.', 'error');
    if (form.brief.value.trim().length < 15) return toast('Describe what should be built (a few sentences are enough)', 'error');
    if (form.folder && !(await checkFolderField(form.folder, msg))) return toast('Please fix the folder first', 'error');
    const { schedule, timezone } = readSchedule($('#schedule-box'));
    const submit = $('button[type=submit]', form);
    submit.disabled = true;
    const p = await attempt(() =>
      api('POST', '/api/projects', {
        name: form.name.value.trim(),
        agent,
        folder: form.folder?.value.trim(),
        repo: form.repo.value.trim(),
        base: form.base.value.trim(),
        brief: form.brief.value,
        task_prompt: form.task_prompt.value,
        model: form.model?.value || '',
        effort: form.effort?.value || undefined,
        schedule,
        timezone,
        enabled: form.enabled.checked,
      })
    );
    submit.disabled = false;
    if (p) {
      toast('Project created. Tell the agent what to do first, or wait for the schedule.');
      await refreshSidebar().catch(() => {});
      location.hash = `#/project/${p.id}/chat/new`;
      if (p.enabled) offerStartWithWindows();
    }
  });
}

// ---- Setup tab

async function renderSetupTab(el) {
  const stale = routeGuard();
  const p = state.project;
  el.innerHTML = '<p class="muted">Loading…</p>';
  const [, agentsInfo] = await Promise.all([loadModels(), loadAgents()]);
  if (stale()) return;
  const s = state.settings;
  // Subscription agents choose their model when a session starts and have no dollar budget.
  const subscription = isSubscription(p.agent);
  el.innerHTML = `
    <form id="setup-form" class="panel">
      <label>Project name</label>
      <input type="text" name="name" value="${esc(p.name)}" maxlength="200"/>

      <label>Agent</label>
      <div class="hint-box">${agentBadge(p.agent)} <b>${esc(p.agent_long)}</b><br/>
        <span class="muted small">The agent is chosen when a project is created and cannot be changed. To use another agent, create a new project.</span></div>
      ${agentOptionsHtml(p.agent, agentsInfo, p)}
      ${p.agent === 'claude' && state.models?.error ? `<div class="field-msg bad">Could not load the model list: ${esc(state.models.error)}</div>` : ''}

      ${state.serverMode ? `<label>Project folder on the server</label>
      <div class="mono small">${esc(p.folder)}</div>
      <div class="muted small">The app chose this folder. Download its files with the folder button at the top.</div>` : `<label>Project folder</label>
      <div class="row"><input type="text" name="folder" value="${esc(p.folder)}" style="flex:1"/><button type="button" id="browse-folder">Browse…</button></div>
      <div class="field-msg ${p.folder_exists ? 'ok' : 'bad'}" id="folder-msg">${
        !p.folder_exists
          ? 'This folder was not found on this computer. If the app was copied from another computer, copy the project folder too, or choose where it is now with Browse… and press Save.'
          : p.folder_in_app
            ? 'Folder found. It is inside the app folder, so it moves along when you copy the app to another computer.'
            : 'Folder found.'
      }</div>
      ${p.folder_exists && !p.folder_in_app ? `<div class="hint-box row" style="justify-content:space-between;margin-top:10px">
        <span class="small">This folder is outside the app folder, so copying the app folder to another computer does not take it along. Move it into the app's "projects" folder to fix that.</span>
        <button type="button" class="small" id="move-into-app">Move into the app folder</button></div>` : ''}`}

      ${p.github_repo ? `<label>GitHub repository</label>
      <a href="https://github.com/${esc(p.github_repo)}" target="_blank" rel="noopener">${esc(p.github_repo)}</a>
      <span class="muted small"> · Base branch ${esc(p.github_base)}</span>` : ''}

      <label>Task prompt <span class="hint">the standing instruction that applies to every session</span></label>
      <textarea name="task_prompt" class="big">${esc(p.task_prompt)}</textarea>

      <label>Restore points <span class="hint">taken before every run so you can undo it</span></label>
      <div class="inline-choice">
        <label><input type="radio" name="restore_mode" value="zip" ${p.restore_mode !== 'git' ? 'checked' : ''}/> Zip backup (recommended)</label>
        ${p.github_repo ? '' : `<label title="${p.is_git ? '' : 'Only available when the folder is already a git repository'}"><input type="radio" name="restore_mode" value="git" ${p.restore_mode === 'git' ? 'checked' : ''} ${p.is_git ? '' : 'disabled'}/> Git commits ${p.is_git ? '' : '<span class="muted small">(folder is not a git repository)</span>'}</label>`}
      </div>

      <h2>Limits per run</h2>
      <div class="row" style="gap:28px">
        <div><label>Step limit</label><input type="number" name="turn_limit" min="0" value="${esc(p.turn_limit ?? '')}" placeholder="${esc(limitText(s.default_turn_limit))}"/></div>
        ${subscription ? '' : `<div><label>Budget (USD)</label><input type="number" name="budget_usd" min="0" step="${p.agent === 'openrouter' ? '0.01' : '0.1'}" value="${esc(p.budget_usd ?? '')}" placeholder="${esc(limitText(p.agent === 'openrouter' ? s.openrouter_default_budget_usd : s.default_budget_usd))}"/></div>`}
        <div><label>Time limit (minutes)</label><input type="number" name="max_minutes" min="0" value="${esc(p.max_minutes ?? '')}" placeholder="${esc(limitText(s.default_max_minutes))}"/></div>
        <div><label>Fresh session every N runs</label><input type="number" name="fresh_every" min="1" value="${esc(p.fresh_every)}"/></div>
      </div>
      <p class="muted small">Leave a limit empty to use the default from Settings; 0 means no limit.${subscription ? ` ${agentLabel(p.agent)} runs use your subscription, so there is no dollar budget per run. Changing the model or thinking level starts a fresh ${agentLabel(p.agent)} session on the next run.` : ''} A fresh session starts a new conversation; when you are chatting, it waits until three times as many runs, so the agent does not forget the chat.</p>

      <div class="row" style="margin-top:18px"><button class="primary" type="submit">Save</button></div>
    </form>
    <div class="panel">
      <h3>Delete project</h3>
      <p class="muted small">Removes the project, its run history and all of its memory from the app. The project folder itself is not touched.</p>
      <button class="danger" id="delete-project">Delete project</button>
    </div>`;
  const form = $('#setup-form');
  wireCodexEffort(form, agentsInfo);
  wireOpenRouterModel(form);
  form.addEventListener('input', () => (state.editing = true));
  form.folder?.addEventListener('change', () => checkFolderField(form.folder, $('#folder-msg')));
  $('#browse-folder')?.addEventListener('click', (e) =>
    browseFolder(form.folder, e.currentTarget, () => {
      state.editing = true;
      checkFolderField(form.folder, $('#folder-msg'));
    })
  );
  $('#move-into-app')?.addEventListener('click', async (e) => {
    const button = e.currentTarget;
    const ok = await confirmModal(
      'Move the project folder into the app folder?',
      `<b>${esc(p.folder)}</b> moves into the app's "projects" folder. Its contents stay exactly the same.<br/><br/>Close any window or program that has this folder open first. The next run starts a fresh ${esc(p.agent_label)} session, because the old one remembers the old location; the project memory carries everything over.`,
      'Move folder',
      false
    );
    if (!ok) return;
    button.disabled = true;
    const moved = await attempt(() => api('POST', `/api/projects/${p.id}/move-into-app`), 'The folder was moved into the app folder.');
    button.disabled = false;
    if (moved) {
      state.editing = false;
      await refreshProjectHeader();
      await renderSetupTab(el);
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      name: form.name.value.trim(),
      folder: form.folder?.value.trim(),
      task_prompt: form.task_prompt.value,
      model: form.model?.value ?? '',
      restore_mode: $('[name=restore_mode]:checked', form)?.value || 'zip',
      turn_limit: form.turn_limit.value,
      max_minutes: form.max_minutes.value,
      fresh_every: form.fresh_every.value || 10,
    };
    if (form.budget_usd) body.budget_usd = form.budget_usd.value;
    if (form.effort) body.effort = form.effort.value;
    if (await attempt(() => api('PUT', `/api/projects/${p.id}`, body), 'Saved')) {
      state.editing = false;
      await refreshProjectHeader();
    }
  });
  $('#delete-project').addEventListener('click', async () => {
    if (!(await confirmModal('Delete this project?', `This deletes <b>${esc(p.name)}</b>, its run history and all of its memory from the app. The folder on disk is not changed.`, 'Delete project'))) return;
    if (await attempt(() => api('DELETE', `/api/projects/${p.id}`), 'Project deleted')) {
      state.editing = false;
      location.hash = '#/';
    }
  });
}

// ---------------- usage ----------------

async function renderUsagePage() {
  const stale = routeGuard();
  await renderUsageView(view, state.usagePeriod ?? 'today', {
    stale,
    onPeriod: (period) => {
      state.usagePeriod = period;
      return renderUsagePage();
    },
  });
}

// ---------------- scheduled tasks ----------------

async function renderSchedules() {
  const stale = routeGuard();
  const projects = await api('GET', '/api/projects');
  if (stale()) return;
  state.projects = projects;
  const anyOn = projects.some((p) => p.enabled);
  view.innerHTML = `
    <div class="page-head">
      <h1>Scheduled tasks</h1>
      <p class="muted">The agents work on these projects by themselves, at these times, and continue the project's current conversation. ${state.serverMode ? 'The server runs day and night, so this happens even when nobody has the app open.' : 'Scheduled sessions only happen while this app is running.'}</p>
    </div>
    ${anyOn && !state.serverMode && !state.settings?.start_with_windows ? `<div class="hint-box row" style="justify-content:space-between;margin-bottom:16px">
      <span>Let the app start by itself when you turn on the computer, so a restart does not stop the schedules?</span>
      <button class="small" id="enable-autostart">Yes, start with Windows</button></div>` : ''}
    ${projects.length ? `<div class="tasks">${projects.map(taskHtml).join('')}</div>` : `<div class="empty panel"><h2>No projects yet</h2><p>Add a project, then choose when its agent should work on it.</p><a class="btn primary" href="#/new">${icon('plus', 14)} Add a project</a></div>`}
    <p class="muted small" style="margin-top:18px">Claude has spent ${fmtCost(state.monthCost)} of its ${fmtCost(state.settings?.monthly_cap_usd)} monthly cap. OpenRouter has spent ${fmtCost(state.openRouterMonthCost)} of its ${fmtCost(state.settings?.openrouter_monthly_cap_usd)} monthly cap.</p>`;
  $('#enable-autostart')?.addEventListener('click', async () => {
    if (await attempt(() => api('PUT', '/api/settings', { start_with_windows: true }), 'The app will now start by itself when you log in to Windows.')) {
      await refreshState();
      renderSchedules();
    }
  });
  $$('[data-enabled]').forEach((box) =>
    box.addEventListener('change', async () => {
      const ok = await attempt(() => api('POST', `/api/projects/${box.dataset.enabled}/enabled`, { enabled: box.checked }), box.checked ? 'Schedule turned on' : 'Schedule paused');
      await renderSchedules();
      refreshSidebarSoon();
      if (ok && box.checked) offerStartWithWindows();
    })
  );
  $$('[data-edit]').forEach((b) => b.addEventListener('click', () => editScheduleModal(projects.find((p) => p.id === Number(b.dataset.edit)))));
  $$('[data-run]').forEach((b) => b.addEventListener('click', () => runNow(Number(b.dataset.run))));
}

function taskHtml(p) {
  const when = p.enabled
    ? p.next_run
      ? ` · next run ${esc(fmtTime(p.next_run, p.timezone))}`
      : (p.agent === 'openrouter' ? state.openRouterBudgetPaused : p.agent === 'claude' && state.budgetPaused) ? ' · held by the monthly budget cap' : ''
    : '';
  const lastRun = p.last_run;
  const last = lastRun
    ? [
        lastRun.started_at ? `Last session ${esc(timeAgo(lastRun.started_at))}:` : 'Last session:',
        statusChip(lastRun.status),
        isSubscription(p.agent) || lastRun.cost_usd != null ? esc(runCost(p.agent, lastRun.cost_usd)) : '',
      ].filter(Boolean).join(' ')
    : 'No sessions yet';
  const month = !isSubscription(p.agent) && p.month_cost != null ? `this month ${fmtCost(p.month_cost)}` : '';
  return `<div class="task ${p.enabled ? 'on' : 'off'}">
      <div class="task-main">
        <div class="task-title"><a href="#/project/${p.id}">${esc(p.name)}</a>${agentBadge(p.agent)}${p.active_run_id ? statusChip('running') : ''}</div>
        <div class="task-when">${icon('clock', 14)} ${esc(p.schedule_text)}${when}</div>
        <div class="task-last">${[last, month].filter(Boolean).join(' · ')}</div>
        ${p.paused_reason && !p.enabled ? `<div class="task-note">${esc(p.paused_reason)}</div>` : ''}
        ${p.folder_exists ? '' : '<div class="task-note bad">The project folder was not found on this computer.</div>'}
      </div>
      <div class="task-actions">
        <label class="switch" title="${p.enabled ? 'The schedule is on' : 'The schedule is off'}"><input type="checkbox" data-enabled="${p.id}" ${p.enabled ? 'checked' : ''}/><span class="slider"></span><span class="switch-label">${p.enabled ? 'On' : 'Off'}</span></label>
        <button data-edit="${p.id}">Change schedule</button>
        <button data-run="${p.id}" ${p.active_run_id ? 'disabled title="A session is running"' : ''}>${icon('play', 12)} Run now</button>
      </div>
    </div>`;
}

function editScheduleModal(p) {
  if (!p) return;
  modal(
    `<h2>When should ${esc(agentLabel(p.agent))} work on ${esc(p.name)}?</h2>
     <div id="schedule-box">${scheduleEditorHtml(p.schedule, p.timezone)}</div>
     <p class="muted small">${state.serverMode ? 'The server runs day and night, so scheduled sessions happen even when nobody has the app open.' : 'Scheduled sessions only happen while this app is running. If the computer was off at a scheduled time, the app runs once when it starts again (you can turn this off in Settings).'}</p>
     <div class="row" style="justify-content:flex-end"><button data-close>Cancel</button><button class="primary" id="save-schedule">Save schedule</button></div>`,
    (el, close) => {
      const box = $('#schedule-box', el);
      wireScheduleEditor(box);
      $('#save-schedule', el).addEventListener('click', async () => {
        const { schedule, timezone } = readSchedule(box);
        if (await attempt(() => api('PUT', `/api/projects/${p.id}`, { schedule, timezone }), 'Schedule saved')) {
          close();
          refreshCurrent();
        }
      });
    }
  );
}

// ---- Runs tab: every session, newest first; a row opens it in its conversation

function runCardHtml(r, p, how) {
  const agent = r.agent ?? p.agent;
  const facts = [
    r.duration_ms != null ? `<span>Duration ${esc(fmtDuration(r.duration_ms))}</span>` : '',
    r.turns != null ? `<span>Steps ${esc(r.turns)}</span>` : '',
    r.status !== 'skipped' && (isSubscription(agent) || r.cost_usd != null) ? `<span>Cost ${esc(runCost(agent, r.cost_usd))}</span>` : '',
    r.changed_count != null ? `<span>Files changed ${esc(r.changed_count)}</span>` : '',
  ].filter(Boolean).join('');
  const content = `
    <div class="run-card-top"><span class="run-card-started">${esc(fmtTime(r.started_at))}</span>${statusChip(r.status)}</div>
    <div class="run-card-details"><span>${agentBadge(agent)}</span><span>${how[r.trigger] ?? esc(r.trigger)}</span><span>Started by ${esc(r.started_by_label ?? 'Not recorded')}</span>${facts ? `<span class="run-card-facts">${facts}</span>` : ''}</div>
    ${r.status === 'skipped' && r.error ? `<div class="run-card-error muted small">${esc(r.error.replace(/^skipped: /, ''))}</div>` : ''}`;
  return r.conversation_id
    ? `<a class="run-card clickable" href="#/project/${p.id}/chat/${r.conversation_id}/run/${r.id}" data-run="${r.id}">${content}</a>`
    : `<div class="run-card" data-run="${r.id}">${content}</div>`;
}

async function renderRunsTab(el) {
  const p = state.project;
  const runs = await api('GET', `/api/projects/${p.id}/runs`);
  if (!runs.length) {
    el.innerHTML = `<div class="empty panel"><h2>No sessions yet</h2><p>Send a message in the Chat tab, press <b>Run now</b>, or wait for the schedule.</p></div>`;
    return;
  }
  const how = { schedule: 'Schedule', chat: 'Chat', manual: 'Run now' };
  el.innerHTML = `
    <table class="runs-table">
      <thead><tr><th>#</th><th>Agent</th><th>Started</th><th>Started by</th><th>Status</th><th>Duration</th><th>Steps</th><th>Cost</th><th>Files changed</th></tr></thead>
      <tbody>${runs
        .map(
          (r) => `<tr class="${r.conversation_id ? 'clickable' : ''}" data-run="${r.id}" data-conversation="${r.conversation_id ?? ''}" ${r.conversation_id ? 'tabindex="0" role="link"' : ''}>
            <td>${r.id}</td><td class="run-agent">${agentIcon(r.agent ?? p.agent, { label: false })}</td><td>${esc(fmtTime(r.started_at))}</td><td>${esc(r.started_by_label ?? 'Not recorded')}</td>
            <td>${statusChip(r.status)}${r.status === 'skipped' && r.error ? `<div class="muted small">${esc(r.error.replace(/^skipped: /, ''))}</div>` : ''}</td>
            <td>${fmtDuration(r.duration_ms)}</td><td>${r.turns ?? '—'}</td><td>${r.status === 'skipped' ? '—' : runCost(r.agent ?? p.agent, r.cost_usd)}</td><td>${r.changed_count ?? '—'}</td></tr>`
        )
        .join('')}</tbody>
    </table>
    <div class="runs-cards">${runs.map((r) => runCardHtml(r, p, how)).join('')}</div>`;
  $$('tr[data-conversation]', el).forEach((tr) => {
    if (!tr.dataset.conversation) return;
    const open = () => (location.hash = `#/project/${p.id}/chat/${tr.dataset.conversation}/run/${tr.dataset.run}`);
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', (e) => {
      if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      open();
    });
  });
}

// ---- Memory tab

const STANDARD_PATHS = ['/memories/brief.md', '/memories/plan.md', '/memories/progress.md', '/memories/decisions.md'];

async function loadMemory() {
  const entries = await api('GET', `/api/projects/${state.project.id}/memory`);
  state.memory = Object.fromEntries(entries.map((e) => [e.path, e]));
}

async function renderMemoryTab(el) {
  const section = state.route.sub || 'brief';
  state.memorySection = section;
  await loadMemory();
  el.innerHTML = `
    <div class="memory-layout">
      <nav class="subnav">${MEMORY_SECTIONS.map(([k, l]) => `<a href="#/project/${state.project.id}/memory/${k}" class="${section === k ? 'active' : ''}">${l}</a>`).join('')}</nav>
      <div id="memory-content"></div>
    </div>`;
  renderMemorySection();
}

function renderMemorySection() {
  const box = $('#memory-content');
  if (!box) return;
  const s = state.memorySection;
  if (s === 'brief') renderBrief(box);
  else if (s === 'plan') renderPlan(box);
  else if (s === 'progress') renderProgress(box);
  else if (s === 'notes') renderNotes(box);
  else if (s === 'search') renderSearch(box);
  else if (s === 'session') renderSession(box);
}

function entryEditor(box, entryPath, title, { onSaved, hint = '' } = {}) {
  const entry = state.memory[entryPath];
  box.innerHTML = `
    <div class="spread"><h2 style="margin-top:0">${esc(title)}</h2></div>
    ${hint ? `<p class="muted small">${hint}</p>` : ''}
    <textarea class="big code" id="entry-text" style="min-height:420px">${esc(entry?.content ?? '')}</textarea>
    <div class="row" style="margin-top:10px"><button class="primary" id="entry-save">Save</button><button id="entry-cancel">Cancel</button></div>`;
  state.editing = true;
  $('#entry-text').focus();
  $('#entry-cancel').addEventListener('click', () => {
    state.editing = false;
    renderMemorySection();
  });
  $('#entry-save').addEventListener('click', async () => {
    const saved = await attempt(() => api('PUT', `/api/projects/${state.project.id}/memory`, { path: entryPath, content: $('#entry-text').value }), 'Saved');
    if (saved) {
      state.editing = false;
      await loadMemory();
      onSaved ? onSaved() : renderMemorySection();
    }
  });
}

function renderBrief(box) {
  const entry = state.memory['/memories/brief.md'];
  box.innerHTML = `
    <div class="spread"><h2 style="margin-top:0">Brief</h2>
      <div class="row"><button id="brief-edit">Edit</button><button id="brief-history">History</button></div></div>
    <p class="muted small">The project goal, scope, standing rules and conventions. The agent reads this at the start of every session.</p>
    <div class="panel markdown">${md(entry?.content)}</div>`;
  $('#brief-edit').addEventListener('click', () => entryEditor(box, '/memories/brief.md', 'Edit brief'));
  $('#brief-history').addEventListener('click', () => showHistory('/memories/brief.md'));
}

function renderPlan(box) {
  const entry = state.memory['/memories/plan.md'];
  const doc = parsePlanDoc(entry?.content);
  const draw = () => {
    box.innerHTML = `
      <div class="spread"><h2 style="margin-top:0">Plan</h2>
        <div class="row"><button id="plan-text">Edit as text</button><button id="plan-history">History</button></div></div>
      <p class="muted small">The roadmap. The agent works through the steps in order and updates their status. You can add, reorder, edit and tick off steps; the next session follows your changes.</p>
      <div class="panel">
        ${doc.steps.length ? '' : '<p class="muted">No steps yet. Add the first one below.</p>'}
        ${doc.steps
          .map(
            (s, i) => `<div class="plan-step ${s.status === 'done' ? 'done' : ''}" data-i="${i}">
              <div class="row" style="flex-wrap:nowrap"><input type="checkbox" data-act="tick" ${s.status === 'done' ? 'checked' : ''} title="Mark done"/>
                <select data-act="status">${Object.entries(STATUS_LABEL).map(([k, l]) => `<option value="${k}" ${s.status === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
              <input type="text" data-act="text" value="${esc(s.text)}"/>
              <div class="row" style="flex-wrap:nowrap"><button class="small" data-act="up" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button>
                <button class="small" data-act="down" ${i === doc.steps.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
                <button class="small danger" data-act="del" title="Remove step">✕</button></div>
              ${s.details.length ? `<div class="details">${esc(s.details.join('\n'))}</div>` : ''}
            </div>`
          )
          .join('')}
        <div class="row" style="margin-top:12px"><input type="text" id="new-step" placeholder="New step…" style="flex:1"/><button id="add-step">Add step</button></div>
      </div>
      <div class="row"><button class="primary" id="plan-save">Save plan</button><span class="muted small" id="plan-dirty"></span></div>`;

    const markDirty = () => {
      state.editing = true;
      $('#plan-dirty').textContent = 'Unsaved changes';
    };
    $$('.plan-step', box).forEach((row) => {
      const i = Number(row.dataset.i);
      row.addEventListener('change', (e) => {
        const act = e.target.dataset.act;
        if (act === 'tick') doc.steps[i].status = e.target.checked ? 'done' : 'todo';
        if (act === 'status') doc.steps[i].status = e.target.value;
        if (act === 'text') doc.steps[i].text = e.target.value;
        markDirty();
        if (act !== 'text') draw(), markDirty();
      });
      row.addEventListener('click', (e) => {
        const act = e.target.dataset.act;
        if (act === 'up' && i > 0) [doc.steps[i - 1], doc.steps[i]] = [doc.steps[i], doc.steps[i - 1]];
        else if (act === 'down' && i < doc.steps.length - 1) [doc.steps[i + 1], doc.steps[i]] = [doc.steps[i], doc.steps[i + 1]];
        else if (act === 'del') doc.steps.splice(i, 1);
        else return;
        draw();
        markDirty();
      });
    });
    const add = () => {
      const text = $('#new-step').value.trim();
      if (!text) return;
      doc.steps.push({ status: 'todo', text, details: [] });
      draw();
      markDirty();
      $('#new-step').focus();
    };
    $('#add-step').addEventListener('click', add);
    $('#new-step').addEventListener('keydown', (e) => e.key === 'Enter' && add());
    $('#plan-save').addEventListener('click', async () => {
      $$('.plan-step input[data-act=text]', box).forEach((inp) => (doc.steps[Number(inp.closest('.plan-step').dataset.i)].text = inp.value));
      const ok = await attempt(() => api('PUT', `/api/projects/${state.project.id}/memory`, { path: '/memories/plan.md', content: serializePlan(doc) }), 'Plan saved');
      if (ok) {
        state.editing = false;
        await loadMemory();
        renderMemorySection();
      }
    });
    $('#plan-text').addEventListener('click', () =>
      entryEditor(box, '/memories/plan.md', 'Edit plan as text', { hint: 'Steps are lines like "- [ ] step". Markers: [ ] to do, [~] in progress, [x] done, [!] blocked.' })
    );
    $('#plan-history').addEventListener('click', () => showHistory('/memories/plan.md'));
  };
  draw();
}

function renderProgress(box) {
  const entry = state.memory['/memories/progress.md'];
  const sections = parseProgress(entry?.content).reverse();
  box.innerHTML = `
    <div class="spread"><h2 style="margin-top:0">Progress</h2>
      <div class="row"><button id="prog-edit">Edit</button><button id="prog-history">History</button></div></div>
    <p class="muted small">One entry per session, newest first. Each entry says what was done, what failed and the next step.</p>
    ${sections.length ? sections.map((s) => `<div class="timeline-item"><h3>${esc(s.title)}</h3><div class="markdown">${md(s.body)}</div></div>`).join('') : '<div class="empty panel">No sessions have written progress yet.</div>'}`;
  $('#prog-edit').addEventListener('click', () => entryEditor(box, '/memories/progress.md', 'Edit progress log'));
  $('#prog-history').addEventListener('click', () => showHistory('/memories/progress.md'));
}

function renderNotes(box, selected) {
  const others = Object.keys(state.memory)
    .filter((p) => !['/memories/brief.md', '/memories/plan.md', '/memories/progress.md'].includes(p))
    .sort((a, b) => (a === '/memories/decisions.md' ? -1 : b === '/memories/decisions.md' ? 1 : a.localeCompare(b)));
  const current = selected && state.memory[selected] ? selected : others[0];
  const entry = current ? state.memory[current] : null;
  box.innerHTML = `
    <div class="spread"><h2 style="margin-top:0">Decisions & notes</h2><button id="new-note">+ New note</button></div>
    <div class="memory-layout" style="grid-template-columns:240px 1fr">
      <nav class="subnav">${others.map((p) => `<a href="javascript:void 0" data-path="${esc(p)}" class="${p === current ? 'active' : ''}">${esc(p.replace('/memories/', ''))}</a>`).join('')}</nav>
      <div>${
        entry
          ? `<div class="spread"><div><b class="mono">${esc(entry.path)}</b> <span class="muted small">updated ${esc(timeAgo(entry.updated_at))}</span></div>
               <div class="row"><button id="note-edit">Edit</button><button id="note-history">History</button>
               ${STANDARD_PATHS.includes(entry.path) ? '' : '<button class="danger" id="note-delete">Delete</button>'}</div></div>
             <div class="panel markdown" style="margin-top:10px">${md(entry.content)}</div>`
          : '<p class="muted">No notes yet.</p>'
      }</div>
    </div>`;
  $$('[data-path]', box).forEach((a) => a.addEventListener('click', () => renderNotes(box, a.dataset.path)));
  $('#new-note').addEventListener('click', () => {
    const name = prompt('Name for the new note (for example "architecture" or "api-keys-needed"):');
    if (!name) return;
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) return;
    const p = `/memories/notes/${slug.endsWith('.md') ? slug : slug + '.md'}`;
    if (!state.memory[p]) state.memory[p] = { path: p, content: `# ${name.trim()}\n\n` };
    entryEditor(box, p, `New note: ${p}`, { onSaved: () => renderNotes(box, p) });
  });
  if (entry) {
    $('#note-edit').addEventListener('click', () => entryEditor(box, entry.path, `Edit ${entry.path}`, { onSaved: () => renderNotes(box, entry.path) }));
    $('#note-history').addEventListener('click', () => showHistory(entry.path));
    $('#note-delete')?.addEventListener('click', async () => {
      if (!(await confirmModal('Delete this note?', `<span class="mono">${esc(entry.path)}</span> will be deleted. You can still restore it from its history.`, 'Delete'))) return;
      if (await attempt(() => api('POST', `/api/projects/${state.project.id}/memory/delete`, { path: entry.path }), 'Deleted')) {
        await loadMemory();
        renderNotes(box);
      }
    });
  }
}

function openMemoryPath(p) {
  const map = { '/memories/brief.md': 'brief', '/memories/plan.md': 'plan', '/memories/progress.md': 'progress' };
  if (map[p]) {
    location.hash = `#/project/${state.project.id}/memory/${map[p]}`;
    return;
  }
  state.memorySection = 'notes';
  history.replaceState(null, '', `#/project/${state.project.id}/memory/notes`);
  currentHash = location.hash;
  $$('.memory-layout > .subnav a').forEach((a) => a.classList.toggle('active', a.getAttribute('href').endsWith('/notes')));
  renderNotes($('#memory-content'), p);
}

function renderSearch(box) {
  box.innerHTML = `
    <h2 style="margin-top:0">Search memory</h2>
    <div class="row"><input type="text" id="mem-q" placeholder="Search words…" style="flex:1"/><button class="primary" id="mem-search">Search</button></div>
    <ul class="search-results" id="mem-results" style="margin-top:16px"></ul>`;
  const run = async () => {
    const q = $('#mem-q').value.trim();
    if (!q) return;
    const results = await attempt(() => api('GET', `/api/projects/${state.project.id}/memory/search?q=${encodeURIComponent(q)}`));
    if (!results) return;
    $('#mem-results').innerHTML = results.length
      ? results
          .map((r) => `<li><a href="javascript:void 0" data-path="${esc(r.path)}" class="mono">${esc(r.path)}</a><div class="small">${esc(r.snippet).replace(/«/g, '<mark>').replace(/»/g, '</mark>')}</div></li>`)
          .join('')
      : '<li class="muted">No matches.</li>';
    $$('[data-path]', box).forEach((a) => a.addEventListener('click', () => openMemoryPath(a.dataset.path)));
  };
  $('#mem-search').addEventListener('click', run);
  $('#mem-q').addEventListener('keydown', (e) => e.key === 'Enter' && run());
  $('#mem-q').focus();
}

function renderSession(box) {
  const p = state.project;
  box.innerHTML = `
    <h2 style="margin-top:0">Session</h2>
    <div class="panel">
      <dl class="kv">
        <dt>Current session id</dt><dd class="mono">${esc(p.session_id ?? 'none yet')}</dd>
        <dt>Runs on this session</dt><dd>${p.runs_on_session}</dd>
        <dt>Fresh session every</dt><dd>${p.fresh_every} runs <span class="muted small">(change in Setup)</span></dd>
        <dt>Next run</dt><dd>${p.next_fresh_reason ? `will start a fresh session <span class="muted small">(${esc(p.next_fresh_reason)})</span>` : 'will resume this session'}</dd>
      </dl>
      <p class="muted small">Resuming keeps the agent's conversation context. A fresh session starts with no conversation history and relies only on memory — that is safe, because memory carries the project state.</p>
      <button id="fresh-session" ${p.fresh_pending ? 'disabled' : ''}>${p.fresh_pending ? 'Fresh session requested' : 'Start fresh session'}</button>
    </div>
    <h2 class="desktop-only">Export / import memory</h2>
    <div class="panel desktop-only">
      <label>Export all entries as Markdown files to this folder <span class="hint">must be outside the project folder</span></label>
      <div class="row"><input type="text" id="export-folder" placeholder="C:\\Users\\you\\Documents\\memory-export" style="flex:1"/><button id="export-browse">Browse…</button><button id="export-btn">Export memory</button></div>
      <label>Import Markdown files from this folder <span class="hint">files are saved as /memories/&lt;relative path&gt;; existing entries are overwritten but keep their history</span></label>
      <div class="row"><input type="text" id="import-folder" style="flex:1"/><button id="import-browse">Browse…</button><button id="import-btn">Import memory</button></div>
    </div>`;
  $('#fresh-session').addEventListener('click', async () => {
    if (await attempt(() => api('POST', `/api/projects/${p.id}/fresh-session`), 'The next run will start a fresh session')) {
      await refreshProjectHeader();
      renderSession(box);
    }
  });
  $('#export-browse').addEventListener('click', (e) => browseFolder($('#export-folder'), e.currentTarget));
  $('#import-browse').addEventListener('click', (e) => browseFolder($('#import-folder'), e.currentTarget));
  $('#export-btn').addEventListener('click', async () => {
    const r = await attempt(() => api('POST', `/api/projects/${p.id}/memory/export`, { folder: $('#export-folder').value.trim() }));
    if (r) toast(`Exported ${r.count} entries to ${r.folder}`);
  });
  $('#import-btn').addEventListener('click', async () => {
    const r = await attempt(() => api('POST', `/api/projects/${p.id}/memory/import`, { folder: $('#import-folder').value.trim() }));
    if (r) {
      toast(`Imported ${r.count} entries`);
      await loadMemory();
    }
  });
}

async function showHistory(entryPath) {
  const pid = state.project.id;
  const versions = await attempt(() => api('GET', `/api/projects/${pid}/memory/history?path=${encodeURIComponent(entryPath)}`));
  if (!versions) return;
  const current = state.memory[entryPath];
  modal(
    `<div class="spread"><h2 style="margin-top:0">History of <span class="mono">${esc(entryPath)}</span></h2><button data-close>Close</button></div>
     <p class="muted small">Each item is the content as it was <b>before</b> that change. Restoring saves it as the new current version (the current content stays in history).</p>
     <div class="history-layout">
       <div class="history-list">
         <a href="javascript:void 0" data-v="current" class="active"><b>Current version</b><br/><span class="muted">${esc(fmtTime(current?.updated_at))}</span></a>
         ${versions
           .map(
             (v) => `<a href="javascript:void 0" data-v="${v.id}">${esc(fmtTime(v.changed_at))}<br/><span class="muted">${esc(v.action)} by ${esc(v.changed_by)}${v.size == null ? ' · (did not exist)' : ''}</span></a>`
           )
           .join('')}
       </div>
       <div class="history-view" id="hv"></div>
     </div>`,
    (el, close) => {
      const show = async (id) => {
        $$('[data-v]', el).forEach((a) => a.classList.toggle('active', a.dataset.v === String(id)));
        const hv = $('#hv', el);
        if (id === 'current') {
          hv.innerHTML = `<pre>${esc(current?.content ?? '(deleted)')}</pre>`;
          return;
        }
        const v = await api('GET', `/api/projects/${pid}/memory/version/${id}`);
        hv.innerHTML = `<pre>${v.previous_content == null ? '(the entry did not exist before this change)' : esc(v.previous_content)}</pre>
          <button class="primary" id="restore-v">${v.previous_content == null ? 'Restore (delete the entry)' : 'Restore this version'}</button>`;
        $('#restore-v', hv).addEventListener('click', async () => {
          if (await attempt(() => api('POST', `/api/projects/${pid}/memory/restore`, { history_id: id }), 'Version restored')) {
            close();
            await loadMemory();
            renderMemorySection();
          }
        });
      };
      $$('[data-v]', el).forEach((a) => a.addEventListener('click', () => show(a.dataset.v === 'current' ? 'current' : Number(a.dataset.v))));
      show('current');
    }
  );
}

// ---------------- settings ----------------

/** The command that adds this app to Claude Code, as an MCP server it reaches over HTTP. */
const mcpCommand = (url, token) =>
  `claude mcp add --transport http --scope user agent-runner ${url}${token ? ` --header "Authorization: Bearer ${token}"` : ''}`;

const commandBox = (command) =>
  `<div class="command-box"><code>${esc(command)}</code><button type="button" class="small" data-copy="${esc(command)}">Copy</button></div>`;

function wireCopyButtons(root) {
  $$('[data-copy]', root).forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        b.textContent = 'Copied';
        setTimeout(() => (b.textContent = 'Copy'), 2000);
      } catch {
        // No clipboard access: select the command, so Ctrl+C copies it.
        const range = document.createRange();
        range.selectNodeContents(b.previousElementSibling);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        toast('Press Ctrl+C to copy the selected command.');
      }
    })
  );
}

/** Settings → Use from Claude Code, in the web version: making and removing access tokens. */
function wireAccessTokens() {
  const showTokens = async () => {
    const tokens = await api('GET', '/api/access-tokens').catch(() => null);
    const box = $('#token-list');
    if (!box) return;
    if (!tokens) {
      box.innerHTML = '<p class="field-msg bad">The access tokens could not be loaded.</p>';
      return;
    }
    box.innerHTML = tokens.length
      ? `<ul class="plain">${tokens
          .map(
            (t) => `<li class="row" style="justify-content:space-between"><span><b>${esc(t.name)}</b>
              <span class="muted small">made ${esc(fmtTime(t.created_at))} · ${t.last_used ? `last used ${esc(timeAgo(t.last_used))}` : 'not used yet'} · ${t.sessions ?? 0} session${t.sessions === 1 ? '' : 's'} started</span></span>
              <button type="button" class="small" data-revoke="${t.id}">Remove</button></li>`
          )
          .join('')}</ul>`
      : '<p class="muted small">No access tokens yet.</p>';
    $$('[data-revoke]', box).forEach((b) =>
      b.addEventListener('click', async () => {
        const t = tokens.find((x) => String(x.id) === b.dataset.revoke);
        const ok = await confirmModal('Remove this access token?', `Claude Code on <b>${esc(t.name)}</b> can no longer use the agents here.`, 'Remove');
        if (!ok) return;
        if (await attempt(() => api('DELETE', `/api/access-tokens/${t.id}`), 'The access token was removed.')) showTokens();
      })
    );
  };
  showTokens();
  $('#token-make').addEventListener('click', async () => {
    const r = await attempt(() => api('POST', '/api/access-tokens', { name: $('#token-name').value.trim() }));
    if (!r || !$('#token-result')) return;
    $('#token-name').value = '';
    $('#token-result').innerHTML = `<div class="hint-box" style="margin-top:12px">
      <b>Run this once in a terminal on ${esc(r.name)}.</b> The token is shown only now; if it gets lost, make a new one.
      ${commandBox(mcpCommand(`${state.publicUrl}/api/mcp`, r.token))}
      <span class="muted small">Then ask Claude Code, for example: "Use agent-runner to have Kimi build a small to-do website, and check its work."</span></div>`;
    wireCopyButtons($('#token-result'));
    showTokens();
  });
}

const sizeText = (bytes) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a restore did, in plain words (the report of POST /api/backup/import). */
function restoreReportHtml(r) {
  const from = `${r.from.made_by === 'web' ? 'the web version' : 'the app on a computer'}${r.from.app_version ? `, version ${esc(r.from.app_version)}` : ''}${r.from.created_at ? `, ${esc(fmtTime(r.from.created_at))}` : ''}`;
  const parts = [`<p class="field-msg ${r.imported.length ? 'ok' : ''}">${r.imported.length ? `✓ ${plural(r.imported.length, 'project')} restored` : 'No projects were added'} from the backup (made by ${from}).</p>`];
  if (r.imported.length) {
    parts.push(`<h3>Restored</h3><ul class="plain">${r.imported.map((p) => `<li><a href="#/project/${p.id}">${esc(p.name)}</a> ${agentBadge(p.agent)}
      <div class="muted small">${p.number_note ? esc(p.number_note) : `Number ${p.id}, as before.`} Memory: ${plural(p.memory_entries, 'entry', 'entries')}.${p.files == null ? '' : ` Files: ${p.files}.`} Folder: <span class="mono">${esc(p.folder)}</span></div></li>`).join('')}</ul>`);
  }
  if (r.skipped.length) {
    parts.push(`<h3>Skipped</h3><ul class="plain">${r.skipped.map((p) => `<li><b>${esc(p.name)}</b>${p.old_id ? ` <span class="muted small">(number ${p.old_id})</span>` : ''}<div class="muted small">${esc(p.reason)}</div></li>`).join('')}</ul>`);
  }
  parts.push(r.settings_changed.length
    ? `<h3>Settings changed</h3><ul class="plain">${r.settings_changed.map((s) => `<li>${esc(s.label)}: ${esc(s.from)} → <b>${esc(s.to)}</b></li>`).join('')}</ul>`
    : '<p class="muted small">The settings here were already the same as in the backup.</p>');
  if (r.problems.length) parts.push(`<h3>Problems</h3><ul class="plain">${r.problems.map((t) => `<li class="field-msg bad">${esc(t)}</li>`).join('')}</ul>`);
  if (r.set_again.length) parts.push(`<div class="hint-box" style="margin-top:14px"><b>Set these up again here:</b><ul>${r.set_again.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>`);
  return parts.join('');
}

/** The project files a backup leaves out (another program has them open, or they are links), in plain words. */
function leftOutText(leftOut) {
  if (!leftOut.length) return '';
  const count = leftOut.reduce((sum, p) => sum + p.count, 0);
  const names = leftOut.map((p) => `"${p.project}": ${p.files.join(', ')}${p.count > p.files.length ? ', …' : ''}`).join('; ');
  return ` Left out: ${plural(count, 'file')} that another program has open, or that ${count === 1 ? 'is a link' : 'are links'}: ${names}. Links never come along; for a file that is open, close that program and download the backup again.`;
}

/** Settings → Move or back up: downloading a backup, and restoring one. */
function wireBackup() {
  const msg = $('#backup-msg');
  api('GET', '/api/backup/info')
    .then((info) => {
      if (info.projects_folder && $('#restore-folder') && !$('#restore-folder').value) $('#restore-folder').value = info.projects_folder;
    })
    .catch(() => {});
  $('#backup-download').addEventListener('click', async () => {
    const withFiles = $('#backup-files').checked;
    msg.className = 'field-msg';
    msg.textContent = withFiles ? 'Counting the project files…' : '';
    let info;
    try {
      info = await api('GET', `/api/backup/info?files=${withFiles ? 1 : 0}`);
    } catch (err) {
      msg.className = 'field-msg bad';
      msg.textContent = err.message;
      return;
    }
    if (withFiles && (info.too_large || info.too_many || info.busy.length)) {
      msg.className = 'field-msg bad';
      msg.textContent = info.too_large
        ? `The project files are ${sizeText(info.file_bytes)} together, more than a backup can hold (${sizeText(info.limit_bytes)}). Download the backup without project files, and copy the large project folders separately.`
        : info.too_many
          ? `The projects hold ${info.file_count} files together, more than a backup can hold (${info.max_files} files). Download the backup without project files, and copy the project folders with many files separately.`
          : `An agent is working on ${info.busy.join(', ')} right now, so its files are changing. Wait until it has finished (or stop it), then download the backup with project files.`;
      return;
    }
    // The browser saves the file and stays on this page.
    const link = document.createElement('a');
    link.href = `/api/backup?files=${withFiles ? 1 : 0}`;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
    msg.className = 'field-msg ok';
    msg.textContent = `✓ The backup is being downloaded: ${plural(info.projects, 'project')}, ${withFiles ? `with ${plural(info.file_count, 'project file')} (${sizeText(info.file_bytes)})` : 'without project files'}. Keep it private: the project files and the memory may hold things only you should see.${leftOutText(info.files_left_out ?? [])}`;
  });
  $('#restore-browse').addEventListener('click', () => browseFolder($('#restore-folder'), $('#restore-browse')));
  $('#restore-start').addEventListener('click', async () => {
    const button = $('#restore-start');
    const out = $('#restore-report');
    const file = $('#restore-file').files[0];
    if (!file) {
      out.innerHTML = '<p class="field-msg bad">Choose the backup file first (a ZIP file made with "Download backup").</p>';
      return;
    }
    const folder = state.serverMode ? '' : $('#restore-folder').value.trim();
    const ok = await confirmModal(
      'Restore from this backup?',
      `<b>${esc(file.name)}</b> (${sizeText(file.size)}): the projects that are not here yet are added, with their schedules switched off. Projects with the same name as one here are skipped. The settings in the backup replace the ones here.${folder ? `<br/><br/>The project folders go into <span class="mono">${esc(folder)}</span>.` : ''}`,
      'Restore',
      false
    );
    if (!ok) return;
    button.disabled = true;
    out.innerHTML = `<p class="field-msg">Restoring the backup (${sizeText(file.size)})… This can take a while for a large backup.</p>`;
    let r;
    try {
      r = await api('POST', `/api/backup/import${folder ? `?folder=${encodeURIComponent(folder)}` : ''}`, file);
    } catch (err) {
      if ($('#restore-report')) out.innerHTML = `<p class="field-msg bad">${esc(uploadProblem(err))}</p>`;
      return;
    } finally {
      button.disabled = false;
    }
    if (!$('#restore-report')) return;
    refreshSidebar();
    // The settings form above still shows the values from before the restore, and "Save settings" would put them back.
    if (r.settings_changed.length) {
      await renderSettings().catch(() => {});
      $('#backup')?.scrollIntoView({ block: 'start' });
    }
    const report = $('#restore-report');
    if (report) report.innerHTML = restoreReportHtml(r);
    if ($('#restore-file')) $('#restore-file').value = '';
  });
}

/** A restore that got no answer from the app itself (the upload was cut off on the way), in plain words. */
function uploadProblem(err) {
  const again = 'Try again: projects that came through already are skipped, never added twice.';
  if (err instanceof TypeError) return `The connection was lost before the restore had finished. ${again}`;
  const status = Number(err.message.match(/^Request failed \((\d+)\)$/)?.[1]);
  if (status === 413) return 'The web server in front of the app does not let a file this large through. Ask its administrator to allow large uploads for restoring a backup (deploy/HANDOVER.md, section 9).';
  if ([408, 502, 504].includes(status)) return `The upload took too long, or was cut off on the way. ${again} A backup without project files is much smaller.`;
  return err.message;
}

async function renderSettings() {
  const stale = routeGuard();
  await refreshState();
  const s = state.settings;
  const models = await loadModels();
  if (stale()) return;
  view.innerHTML = `
    <h1>Settings</h1>
    <form id="settings-form">
      <div class="panel">
        <h2 class="agent-heading" style="margin-top:0">${agentIcon('claude', { size: 20, label: false })}<span>Claude API key</span></h2>
        <p class="muted small">Create a key in the <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">Claude Console</a>. Usage is billed per token to that account. The key is stored only on ${state.serverMode ? 'the server' : 'this computer'}, in the app's database, and is never shown again.</p>
        <div class="row"><input type="password" name="api_key" autocomplete="off" placeholder="${s.has_api_key ? `Saved key: ${esc(s.api_key_masked)} – type a new key to replace it` : 'Paste your key here (it starts with sk-ant-)'}" style="flex:1"/>
          <button type="button" id="test-key">Test key</button></div>
        <div class="field-msg" id="key-msg"></div>
        ${s.api_key_source?.startsWith('file:') ? `<p class="muted small">The saved key was loaded from the file <b>${esc(s.api_key_source.slice(5))}</b> next to start.bat.</p>` : ''}
      </div>
      <div class="panel">
        <h2 style="margin-top:0">Defaults for runs</h2>
        <label>Default Claude model</label>
        <select name="default_model">${modelOptions(models, s.default_model, false)}</select>
        ${state.models?.error ? `<div class="field-msg bad">Could not load the model list: ${esc(state.models.error)}</div>` : ''}
        <div class="row" style="gap:28px">
          <div><label>Step limit per run</label><input type="number" name="default_turn_limit" min="0" value="${esc(s.default_turn_limit)}"/></div>
          <div><label>Budget per run (USD, Claude only)</label><input type="number" name="default_budget_usd" min="0" step="0.1" value="${esc(s.default_budget_usd)}"/></div>
          <div><label>Time limit per run (minutes)</label><input type="number" name="default_max_minutes" min="0" value="${esc(s.default_max_minutes)}"/></div>
        </div>
        <p class="muted small">0 means no limit. A Claude run without a budget still stops at the monthly cap.</p>
        <div class="row" style="gap:28px">
          <div><label>Stop a stuck run after (minutes without any sign of work)</label><input type="number" name="stuck_minutes" min="0" value="${esc(s.stuck_minutes)}"/></div>
          <div><label>Stop a run that does the same thing (times in a row)</label><input type="number" name="loop_repeats" min="0" value="${esc(s.loop_repeats)}"/></div>
        </div>
        <p class="muted small">A stuck agent stops by itself, also without limits: when it shows no sign of work for that long (for example a command or a server that never ends), or keeps doing the same step with the same result. Its changes stay in the folder, and a message lets it go on. 0 turns a check off.</p>
        <label>Monthly budget cap for Claude (USD) <span class="hint">Claude schedules pause until next month when they reach this cap</span></label>
        <input type="number" name="monthly_cap_usd" min="1" step="1" value="${esc(s.monthly_cap_usd)}"/>
        <p class="muted small">Spent this month: ${fmtCost(state.monthCost)}</p>
        <label for="openrouter-run-budget">OpenRouter budget per run (USD)</label>
        <input id="openrouter-run-budget" type="number" name="openrouter_default_budget_usd" min="0" step="0.01" value="${esc(s.openrouter_default_budget_usd)}"/>
        <label for="openrouter-monthly-cap">OpenRouter monthly cap (USD)</label>
        <input id="openrouter-monthly-cap" type="number" name="openrouter_monthly_cap_usd" min="1" step="0.01" value="${esc(s.openrouter_monthly_cap_usd)}"/>
        <p class="muted small">OpenRouter spent ${fmtCost(state.openRouterMonthCost)} this month. Sessions pause when spending reaches the cap.</p>
      </div>
      <div class="panel">
        <h2 style="margin-top:0">App</h2>
        <label class="inline-choice"><input type="checkbox" role="switch" name="switch_accounts_on_limit" aria-describedby="account-switch-warning" ${s.switch_accounts_on_limit ? 'checked' : ''}/> When an account reaches its usage limit, continue on the next signed-in account of the same agent</label>
        <p class="muted small" id="account-switch-warning">Some vendors' terms do not allow moving to another account to get around a usage limit. Turning this on may put those accounts at risk.</p>
        <label class="inline-choice"><input type="checkbox" name="catch_up_missed" ${s.catch_up_missed ? 'checked' : ''}/> Run once at startup if a scheduled run was missed while the app was closed</label>
        <label class="inline-choice desktop-only"><input type="checkbox" name="start_with_windows" ${s.start_with_windows ? 'checked' : ''}/> Start the app automatically when I log in to Windows (runs in the background)</label>
        ${state.trayAvailable ? `<label class="inline-choice"><input type="checkbox" name="tray_icon" ${s.tray_icon ? 'checked' : ''}/> Show an icon next to the clock while the app runs (blue dot: working, red dot: needs your attention)</label>` : ''}
        <label>Backup size limit (MB) <span class="hint">zip restore points are skipped for bigger folders</span></label>
        <input type="number" name="backup_size_limit_mb" min="10" value="${esc(s.backup_size_limit_mb)}"/>
        <label class="desktop-only">Port <span class="hint">takes effect after restarting the app</span></label>
        <input class="desktop-only" type="number" name="port" min="1024" max="65535" value="${esc(s.port)}"/>
      </div>
      <div class="row"><button class="primary" type="submit">Save settings</button></div>
    </form>
    ${openRouterSettings(s)}
    <form class="panel" id="github-settings" style="margin-top:24px">
      <h2 style="margin-top:0">GitHub</h2>
      <p class="muted small">Create a <a href="https://github.com/settings/tokens" target="_blank" rel="noopener">fine-grained token</a> for the repositories you choose. Set <b>Contents</b> and <b>Pull requests</b> to <b>Read and write</b>. A classic token with the <b>repo</b> scope also works.</p>
      <label for="github-token">GitHub token</label>
      <div class="row">
        <input id="github-token" name="token" type="password" autocomplete="off" style="flex:1"/>
        <button class="primary" type="submit">Save</button>
        <button type="button" id="github-remove">Remove</button>
        <button type="button" id="github-check">Check again</button>
      </div>
      <div class="field-msg" id="github-msg" role="status"></div>
    </form>
    <div class="panel" style="margin-top:24px">
      <div class="spread"><h2 class="agent-heading" style="margin-top:0">${agentIcon('kimi', { size: 20, label: false })}<span>Kimi Code CLI</span></h2><button id="kimi-check">Check again</button></div>
      <p class="muted small">Projects that use Kimi run on your Kimi subscription, through the Kimi Code CLI installed on ${state.serverMode ? 'the server' : 'this computer'}. There is no per-use cost and no API key. Checking does not use any of your quota.</p>
      <dl class="kv" id="kimi-info"><dt>Checking…</dt><dd></dd></dl>
      <div class="row" id="kimi-actions" style="margin-top:12px"></div>
      <div id="kimi-accounts"></div>
    </div>
    <div class="panel" style="margin-top:24px">
      <div class="spread"><h2 class="agent-heading" style="margin-top:0">${agentIcon('codex', { size: 20, label: false })}<span>ChatGPT (Codex CLI)</span></h2><button id="codex-check">Check again</button></div>
      <p class="muted small">Projects that use ChatGPT run on your ChatGPT subscription, through OpenAI's Codex CLI on ${state.serverMode ? 'the server' : 'this computer'}. There is no per-use cost and no API key; your plan's Codex usage limits apply. The app signs Codex in separately from any Codex you use yourself, so your own Codex settings and history stay apart. Checking does not use any of your quota.</p>
      <dl class="kv" id="codex-info"><dt>Checking…</dt><dd></dd></dl>
      <div class="row" id="codex-actions" style="margin-top:12px"></div>
      <div id="codex-accounts"></div>
    </div>
    ${geminiSettingsHtml}
    <div class="panel server-only" style="margin-top:24px">
      <h2 style="margin-top:0">Share the app</h2>
      <p>Send your family and friends this address and the password: <b class="mono">${esc(state.publicUrl ?? '')}</b></p>
      <p class="muted small">They sign in once in their browser, which then stays signed in for 30 days while they use it. Everybody sees and works on the same projects.</p>
    </div>
    <div class="panel server-only" style="margin-top:24px">
      <h2 style="margin-top:0">Sign-in password</h2>
      <p class="muted small">Everybody uses the same password. Changing it signs everybody else out; they then sign in with the new one.</p>
      <form id="password-form">
        <label>Current password</label>
        <input type="password" name="current" autocomplete="current-password"/>
        <label>New password <span class="hint">at least 8 characters</span></label>
        <input type="password" name="password" autocomplete="new-password"/>
        <label>New password again</label>
        <input type="password" name="again" autocomplete="new-password"/>
        <div class="row" style="margin-top:14px"><button class="primary" type="submit">Change password</button></div>
        <div class="field-msg" id="password-msg"></div>
      </form>
    </div>
    <div class="panel" id="claude-code" style="margin-top:24px">
      <h2 style="margin-top:0">Use from Claude Code</h2>
      <p class="muted small">Claude Code can give the agents here coding work, chat with them back and forth and check what they did. Their work is paid by this app: Claude through the API key above, Kimi through your Kimi subscription.</p>
      ${state.serverMode
        ? `<p>Claude Code connects with an access token. Make one for each person or computer, and use a name that says whose it is, so Usage can show who started each session:</p>
           <div class="row"><input type="text" id="token-name" maxlength="60" placeholder="Name, for example: Berk's laptop" style="flex:1"/><button type="button" class="primary" id="token-make">Make an access token</button></div>
           <div id="token-result"></div>
           <div id="token-list"></div>
           <p class="muted small">Keep a token private, like the password: with it, anyone can use the agents and spend from the Claude budget. Changing the sign-in password removes all tokens.</p>`
        : `<p>Run this once in a terminal on this computer:</p>
           ${commandBox(mcpCommand(`http://127.0.0.1:${location.port || 4280}/api/mcp`))}
           <p class="muted small">Then ask Claude Code, for example: "Use agent-runner to have Kimi build a small to-do website, and check its work." It works while this app is running.</p>`}
    </div>
    <div class="panel" id="backup" style="margin-top:24px">
      <h2 style="margin-top:0">Move or back up</h2>
      <p class="muted small">A backup is one ZIP file with your settings and every project: its brief, standing task, agent, model, limits and schedule, and its memory. Restore it in another copy of the app, for example to move from the app on your computer to the web version, or back. Your API key, password, agent logins, run history and conversations stay in this copy of the app.</p>
      <label class="inline-choice"><input type="checkbox" id="backup-files"/> Include project files (without node_modules folders, which the agent installs again)</label>
      <div class="row" style="margin-top:14px"><button class="primary" type="button" id="backup-download">Download backup</button></div>
      <div class="field-msg" id="backup-msg"></div>
      <h3>Restore from a backup</h3>
      <p class="muted small">Projects that are not here yet are added, under their old numbers where those are free here, and with their schedules switched off. A project with the same name as one here is skipped, never overwritten. The settings in the backup (limits per run, monthly cap and the others above) replace the ones here.</p>
      <div class="desktop-only">
        <label>Put the project folders in <span class="hint">each project gets a new folder in it, named after the project</span></label>
        <div class="row"><input type="text" id="restore-folder" style="flex:1"/><button type="button" id="restore-browse">Browse…</button></div>
      </div>
      <div class="row" style="margin-top:14px"><input type="file" id="restore-file" accept=".zip,application/zip"/><button type="button" id="restore-start">Restore</button></div>
      <div id="restore-report"></div>
    </div>
    <div class="panel desktop-only" style="margin-top:24px">
      <h2 style="margin-top:0">Moving the app to another computer</h2>
      <p class="muted small">Everything lives in the app folder: the app, its settings and API key, the memory and run history of every project, and the project folders in its "projects" folder. To move to the web version instead, use <b>Move or back up</b> above.</p>
      <ol class="steps">
        <li>Press <b>Shut down app</b> below, so everything is saved.</li>
        <li>Copy the whole app folder to the other computer, for example with a USB stick:<br/><span class="mono small" id="app-folder">…</span> <button class="small" id="open-app">Open app folder</button></li>
        <li>On the other computer, double-click <b>start.bat</b> in the copied folder. A desktop icon is created there.</li>
        <li>If you use Kimi, ChatGPT or Gemini, open Settings there to check each agent's sign-in.</li>
      </ol>
      <div id="outside-projects"></div>
    </div>
    <div class="panel desktop-only" style="margin-top:24px">
      <h2 style="margin-top:0">Share the app with family and friends</h2>
      <p class="muted small">Makes one ZIP file of this app for another computer. They unzip it and double-click <b>start.bat</b>, just like you did. Your projects, their history and your settings stay here.</p>
      <label class="inline-choice"><input type="checkbox" id="share-key" ${s.has_api_key ? 'checked' : 'disabled'}/> Include my Claude API key: they use your Anthropic account, and their Claude use is billed to you${s.has_api_key ? '' : ' (no key is saved yet)'}</label>
      <label>Monthly Claude limit on their computer (USD) <span class="hint">they can change it there; leave it empty for the usual $100</span></label>
      <input type="number" id="share-cap" min="1" step="1" value="20"/>
      <div class="hint-box" style="margin-top:14px">Send the file only privately, for example on a USB stick or in a private message. Never upload it anywhere public: a Claude API key found online is blocked within minutes, and then the app stops working on every computer that uses it.<br/>For Kimi, they press <b>Log in to Kimi</b> in Settings on their computer and sign in with your Kimi account; for ChatGPT, <b>Log in with ChatGPT</b> with your ChatGPT account. Everyone then shares your subscriptions' usage limits.</div>
      <div class="row" style="margin-top:14px"><button class="primary" id="share-make">Create the ZIP file</button></div>
      <div class="field-msg" id="share-result"></div>
    </div>
    <div class="panel" style="margin-top:24px">
      <h2 style="margin-top:0">Help &amp; troubleshooting</h2>
      <dl class="kv" id="diag"><dt>Checking…</dt><dd></dd></dl>
      <div class="row" style="margin-top:14px">
        <button class="desktop-only" id="open-logs">Open log folder</button>
        <button class="desktop-only" id="open-data">Open data folder</button>
        ${state.canRestart ? '<button id="restart">Restart app</button>' : ''}
        <button class="danger desktop-only" id="shutdown">Shut down app</button>
      </div>
      <p class="muted small desktop-only">Shutting down stops the app and any active run. Scheduled runs only happen while the app is running. Start it again with the "Claude Agent Runner" icon on your desktop or start.bat.</p>
      <p class="muted small server-only">Restarting stops any active run and starts the app again within a few seconds.</p>
    </div>`;
  const form = $('#settings-form');
  const githubForm = $('#github-settings');
  const githubMsg = $('#github-msg', githubForm);
  const githubRemove = $('#github-remove', githubForm);
  const githubCheck = $('#github-check', githubForm);
  let githubMasked = s.github_token_masked;
  const showGitHubToken = () => {
    githubForm.token.placeholder = githubMasked ? `Saved token ${githubMasked}` : 'Paste your token here';
    githubRemove.disabled = !githubMasked;
  };
  const githubRequest = async (method, body) => {
    const buttons = $$('button', githubForm);
    for (const button of buttons) button.disabled = true;
    githubMsg.className = 'field-msg';
    githubMsg.textContent = method === 'DELETE' ? 'Removing token…' : 'Checking token…';
    const result = await api(method, '/api/settings/github', body).catch((err) => ({ error: err.message }));
    if (stale()) return;
    if ('masked' in result) {
      githubMasked = result.masked;
      if (method !== 'GET') githubForm.token.value = '';
    }
    for (const button of buttons) button.disabled = false;
    showGitHubToken();
    githubMsg.className = `field-msg ${result.error ? 'bad' : result.login ? 'ok' : ''}`;
    githubMsg.textContent = result.error || (result.login ? `Connected as ${result.login}` : 'No GitHub token is saved.');
  };
  showGitHubToken();
  githubForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const token = githubForm.token.value.trim();
    if (!token) return githubForm.token.focus();
    githubRequest('PUT', { token });
  });
  githubRemove.addEventListener('click', () => githubRequest('DELETE'));
  githubCheck.addEventListener('click', () => githubRequest('GET'));
  if (githubMasked) githubRequest('GET');
  const testKey = async (keyText) => {
    const msg = $('#key-msg');
    msg.className = 'field-msg';
    msg.textContent = 'Testing the key…';
    const r = await api('POST', '/api/settings/test-key', { api_key: keyText }).catch((e) => ({ ok: false, message: e.message }));
    if (r.ok && keyText) {
      // A typed key that works is saved right away, so nobody forgets to press "Save settings".
      const saved = await api('PUT', '/api/settings', { api_key: keyText }).then(() => true, () => false);
      if (saved) {
        form.api_key.value = '';
        await refreshState();
        form.api_key.placeholder = `Saved key: ${state.settings.api_key_masked} – type a new key to replace it`;
        msg.className = 'field-msg ok';
        msg.textContent = '✓ The key works and has been saved.';
        return;
      }
    }
    msg.className = `field-msg ${r.ok ? 'ok' : 'bad'}`;
    msg.textContent = r.ok ? `✓ ${r.message}` : r.message;
  };
  $('#test-key').addEventListener('click', () => testKey(form.api_key.value.trim()));
  if (s.has_api_key) testKey('');

  api('GET', '/api/diagnostics')
    .then((d) => {
      const ok = (v) => (v ? '✓' : '✗');
      $('#diag').innerHTML = `
        <dt>App version</dt><dd>${esc(d.app_version)}</dd>
        <dt>Claude engine</dt><dd>${ok(d.agent_engine.binaryFound)} Claude Agent SDK ${esc(d.agent_engine.version ?? 'missing')}</dd>
        <dt>Node.js</dt><dd>${esc(d.node_version)}</dd>
        <dt>Git</dt><dd>${d.git_version ? `✓ ${esc(d.git_version)}` : 'not installed (the agent uses PowerShell instead)'}</dd>
        <dt>Windows</dt><dd>${esc(d.platform)}</dd>
        <dt>Free disk space</dt><dd>${d.free_disk_gb == null ? '—' : `${d.free_disk_gb} GB`}${d.free_disk_gb != null && d.free_disk_gb < 2 ? ' <span class="field-msg bad">(low)</span>' : ''}</dd>
        <dt>App folder</dt><dd class="mono">${esc(d.app_folder)}</dd>
        <dt>Data folder</dt><dd class="mono">${esc(d.data_folder)}</dd>`;
      if ($('#app-folder')) $('#app-folder').textContent = d.app_folder;
    })
    .catch(() => ($('#diag').innerHTML = '<dt>Diagnostics</dt><dd>not available</dd>'));
  const showKimi = async (refresh) => {
    const box = $('#kimi-info');
    if (!box) return;
    box.innerHTML = '<dt>Checking…</dt><dd></dd>';
    const info = await loadAgents(refresh);
    const k = info?.kimi;
    if (!k || !$('#kimi-info')) return;
    const yes = (v) => (v ? '✓' : '✗');
    box.innerHTML = k.installed
      ? `<dt>Installed</dt><dd>${yes(true)} version ${esc(k.version ?? '?')} <span class="muted small mono">${esc(k.path ?? '')}</span></dd>
         <dt>Logged in</dt><dd>${k.loggedIn ? '✓ yes' : `<span class="field-msg bad">${k.message?.startsWith('Kimi Code CLI did not respond') ? esc(k.message) : 'Not logged in yet.'}</span>`}</dd>
         ${k.loggedIn ? `<dt>Models</dt><dd>${k.models.map((m) => esc(m.name)).join(', ') || '—'}</dd>
         <dt>Used for new Kimi projects</dt><dd>${esc(kimiModelName(k, k.preferredModel) ?? 'Kimi default')} with Max thinking${k.hasK31 ? '' : '<div class="muted small">K3.1 Pro is not in your Kimi model list yet. Press "Log in to Kimi again" to refresh the list.</div>'}</dd>` : ''}`
      : `<dt>Installed</dt><dd><span class="field-msg bad">Not installed on this computer.</span></dd>`;
    const actions = $('#kimi-actions');
    if (!actions) return;
    if (state.serverMode) {
      renderBanner();
      return;
    }
    actions.innerHTML = !k.installed
      ? `<button class="primary" data-kimi-setup="install">Install Kimi Code CLI</button><span class="muted small">Opens a window that installs Kimi Code CLI with its official installer, then asks you to log in with your Kimi account.</span>`
      : !k.loggedIn
        ? `<button class="primary" data-kimi-setup="login">Log in to Kimi</button><span class="muted small">Opens a window where you log in with your Kimi account.</span>`
        : k.hasK31
          ? ''
          : `<button data-kimi-setup="login">Log in to Kimi again</button>`;
    $$('[data-kimi-setup]', actions).forEach((b) =>
      b.addEventListener('click', () =>
        attempt(() => api('POST', '/api/agents/kimi/setup', { action: b.dataset.kimiSetup })).then((r) => {
          if (r === undefined) return;
          modal(
            `<h2>${b.dataset.kimiSetup === 'install' ? 'Installing Kimi Code CLI' : 'Logging in to Kimi'}</h2>
             <p>A PowerShell window opened (look for it in the taskbar if you do not see it). Follow the steps in that window:
             ${b.dataset.kimiSetup === 'install' ? 'it installs Kimi Code CLI and then shows a web page and a code to log in with your Kimi account.' : 'it shows a web page and a code; open the page, log in with your Kimi account and confirm the code.'}</p>
             <p>When the window says <b>Finished</b>, close it and press <b>Check again</b>.</p>
             <div class="row" style="justify-content:flex-end"><button class="primary" data-close>OK</button></div>`
          );
        })
      )
    );
    renderBanner();
  };
  showKimi(false);
  $('#kimi-check').addEventListener('click', () => showKimi(true));
  const showCodex = async (refresh) => {
    const box = $('#codex-info');
    if (!box) return;
    box.innerHTML = '<dt>Checking…</dt><dd></dd>';
    const info = await loadAgents(refresh);
    const c = info?.codex;
    if (!c || !$('#codex-info')) return;
    box.innerHTML = c.installed
      ? `<dt>Installed</dt><dd>✓ version ${esc(c.version ?? '?')} <span class="muted small mono">${esc(c.path ?? '')}</span></dd>
         <dt>Signed in</dt><dd>${c.loggedIn ? `✓ with ChatGPT${c.plan ? ` (${esc(planName(c.plan))})` : ''}` : `<span class="field-msg bad">${esc(c.message ?? 'Not signed in yet.')}</span>`}</dd>
         ${c.loggedIn ? `<dt>Models</dt><dd>${c.models.map((m) => esc(m.name)).join(', ') || 'Codex default'}</dd>
         <dt>Used for new ChatGPT projects</dt><dd>${esc(kimiModelName(c, c.preferredModel) ?? 'Codex default')} with High reasoning</dd>` : ''}`
      : `<dt>Installed</dt><dd><span class="field-msg bad">Not installed on ${state.serverMode ? 'the server' : 'this computer'}.</span></dd>`;
    const actions = $('#codex-actions');
    if (!actions) return;
    if (state.serverMode) {
      renderBanner();
      return;
    }
    actions.innerHTML = !c.installed
      ? `<button class="primary" data-codex-setup="install">Install Codex CLI</button><span class="muted small">Opens a window that installs OpenAI's Codex CLI, then asks you to sign in with your ChatGPT account.</span>`
      : !c.loggedIn
        ? `<button class="primary" data-codex-setup="login">Log in with ChatGPT</button><span class="muted small">Opens a window, and your browser, where you sign in with your ChatGPT account.</span>`
        : `<button data-codex-setup="login">Log in again</button><span class="muted small">For example to use another ChatGPT account.</span>`;
    $$('[data-codex-setup]', actions).forEach((b) =>
      b.addEventListener('click', () =>
        attempt(() => api('POST', '/api/agents/codex/setup', { action: b.dataset.codexSetup })).then((r) => {
          if (r === undefined) return;
          modal(
            `<h2>${b.dataset.codexSetup === 'install' ? 'Installing Codex CLI' : 'Signing in with ChatGPT'}</h2>
             <p>A PowerShell window opened (look for it in the taskbar if you do not see it). ${b.dataset.codexSetup === 'install' ? 'It installs Codex CLI, then opens' : 'It opens'} your browser: sign in with your ChatGPT account there and allow access.</p>
             <p>When the window says <b>Finished</b>, close it and press <b>Check again</b>.</p>
             <div class="row" style="justify-content:flex-end"><button class="primary" data-close>OK</button></div>`
          );
        })
      )
    );
    renderBanner();
  };
  showCodex(false);
  $('#codex-check').addEventListener('click', () => showCodex(true));
  showAccountSettings($('#kimi-accounts'), 'kimi', () => { agentsCache = null; showKimi(false); });
  showAccountSettings($('#codex-accounts'), 'codex', () => { agentsCache = null; showCodex(false); });
  wireGeminiSettings($('#gemini-settings'), { loadAgents, serverMode: state.serverMode, onStatus: renderBanner });
  wireOpenRouterSettings($('#openrouter-settings'), { onChange: () => { agentsCache = null; return refreshState(); } });
  if (state.serverMode) wireAccessTokens();
  else wireCopyButtons($('#claude-code'));
  wireBackup();
  $('#open-app').addEventListener('click', () => attempt(() => api('POST', '/api/open', { what: 'app' })));
  $('#password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const out = $('#password-msg');
    if (f.password.value !== f.again.value) {
      out.className = 'field-msg bad';
      out.textContent = 'The two new passwords are different.';
      return;
    }
    try {
      await api('POST', '/api/password', { current: f.current.value, password: f.password.value });
      f.reset();
      out.className = 'field-msg ok';
      out.textContent = '✓ The password was changed. Everybody else signs in again with the new one.';
    } catch (err) {
      out.className = 'field-msg bad';
      out.textContent = err.message;
    }
  });
  $('#share-make').addEventListener('click', async () => {
    const button = $('#share-make');
    const out = $('#share-result');
    button.disabled = true;
    out.className = 'field-msg';
    out.textContent = 'Creating the ZIP file…';
    try {
      const r = await api('POST', '/api/share-copy', { include_key: $('#share-key').checked, monthly_cap_usd: $('#share-cap').value });
      out.className = 'field-msg ok';
      out.innerHTML = `✓ Saved on your Desktop: <b>${esc(r.file)}</b> (${(r.bytes / 1024 / 1024).toFixed(1)} MB, ${r.include_key ? 'with your Claude API key' : 'without an API key'}${r.monthly_cap_usd ? `, monthly limit $${esc(r.monthly_cap_usd)}` : ''}). <button type="button" class="small" id="share-show">Show in folder</button>`;
      $('#share-show').addEventListener('click', () => attempt(() => api('POST', '/api/share-copy/show')));
    } catch (err) {
      out.className = 'field-msg bad';
      out.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
  const showOutsideProjects = async () => {
    const box = $('#outside-projects');
    if (!box) return;
    const projects = await api('GET', '/api/projects').catch(() => []);
    const outside = projects.filter((p) => !p.folder_in_app);
    if (!$('#outside-projects')) return;
    box.innerHTML = outside.length
      ? `<div class="hint-box"><b>Not copied along:</b> ${outside.length === 1 ? 'this project keeps its folder' : 'these projects keep their folders'} outside the app folder.
          Move ${outside.length === 1 ? 'it' : 'them'} into the app folder first, or copy ${outside.length === 1 ? 'that folder' : 'those folders'} separately.
          <ul class="plain">${outside.map((p) => `<li class="row" style="justify-content:space-between"><span><a href="#/project/${p.id}/setup">${esc(p.name)}</a> <span class="muted small mono">${esc(p.folder)}</span></span>
            ${p.folder_exists ? `<button class="small" data-move="${p.id}" ${p.active_run_id ? 'disabled title="Wait until the active run has finished"' : ''}>Move into the app folder</button>` : '<span class="muted small">folder not found</span>'}</li>`).join('')}</ul></div>`
      : '<p class="field-msg ok">✓ All project folders are inside the app folder, so they are copied along.</p>';
    $$('[data-move]', box).forEach((b) =>
      b.addEventListener('click', async () => {
        const p = outside.find((x) => String(x.id) === b.dataset.move);
        const ok = await confirmModal(
          'Move the project folder into the app folder?',
          `<b>${esc(p.folder)}</b> moves into the app's "projects" folder. Its contents stay exactly the same.<br/><br/>Close any window or program that has this folder open first. The next run of <b>${esc(p.name)}</b> starts a fresh session; the project memory carries everything over.`,
          'Move folder',
          false
        );
        if (!ok) return;
        b.disabled = true;
        await attempt(() => api('POST', `/api/projects/${p.id}/move-into-app`), `"${p.name}" was moved into the app folder.`);
        showOutsideProjects();
      })
    );
  };
  showOutsideProjects();
  $('#open-logs').addEventListener('click', () => attempt(() => api('POST', '/api/open', { what: 'logs' })));
  $('#open-data').addEventListener('click', () => attempt(() => api('POST', '/api/open', { what: 'data' })));
  $('#restart')?.addEventListener('click', async () => {
    if (!(await confirmModal('Restart the app?', 'Any active run will be stopped. The page reconnects by itself after a few seconds.', 'Restart', false))) return;
    await api('POST', '/api/restart').catch(() => {});
    toast('Restarting…');
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      default_model: form.default_model.value,
      default_turn_limit: formNumber(form.default_turn_limit.value, 50),
      default_budget_usd: formNumber(form.default_budget_usd.value, 5),
      default_max_minutes: formNumber(form.default_max_minutes.value, 60),
      stuck_minutes: formNumber(form.stuck_minutes.value, 30),
      loop_repeats: formNumber(form.loop_repeats.value, 25),
      monthly_cap_usd: Number(form.monthly_cap_usd.value) || 100,
      openrouter_default_budget_usd: formNumber(form.openrouter_default_budget_usd.value, 5),
      openrouter_monthly_cap_usd: Number(form.openrouter_monthly_cap_usd.value) || 20,
      switch_accounts_on_limit: form.switch_accounts_on_limit.checked,
      catch_up_missed: form.catch_up_missed.checked,
      start_with_windows: form.start_with_windows.checked,
      backup_size_limit_mb: Number(form.backup_size_limit_mb.value) || 500,
      port: Number(form.port.value) || 4280,
    };
    if (form.api_key.value.trim()) body.api_key = form.api_key.value.trim();
    if (form.tray_icon) body.tray_icon = form.tray_icon.checked;
    if (await attempt(() => api('PUT', '/api/settings', body), 'Settings saved')) {
      state.models = null;
      await renderSettings();
    }
  });
  $('#shutdown').addEventListener('click', async () => {
    if (!(await confirmModal('Shut down the app?', 'Scheduled runs will stop until you start the app again by double-clicking start.bat.', 'Shut down'))) return;
    state.shutdownRequested = true;
    await api('POST', '/api/shutdown').catch(() => {});
    view.innerHTML = '<div class="empty panel"><h2>The app has been shut down</h2><p>To start it again, double-click the "Claude Agent Runner" icon on your desktop (or start.bat).</p></div>';
  });
}

// ---------------- live updates ----------------

let refreshTimer = null;
function refreshCurrent() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const r = state.route;
    try {
      await refreshState();
      refreshSidebarSoon();
      if (r?.name === 'schedules') await renderSchedules();
      else if (r?.name === 'usage') await renderUsagePage();
      else if (r?.name === 'project') {
        const before = state.project;
        state.project = await api('GET', `/api/projects/${r.id}`);
        renderProjectHeader();
        chatProjectUpdated(state.project);
        const content = $('#tab-content');
        if (!content || state.editing) return;
        if (r.tab === 'runs') await renderRunsTab(content);
        else if (r.tab === 'memory' && before?.active_run_id && !state.project.active_run_id) await renderMemoryTab(content);
      }
    } catch {
      /* ignore transient errors */
    }
  }, 300);
}

let offlineTimer = null;
let offline = false;
/** The connection to the app dropped: updates may have been missed, so the page reloads once it is back. */
let missedEvents = false;

function showOffline() {
  if ($('#offline')) return;
  const el = document.createElement('div');
  el.id = 'offline';
  el.className = 'offline';
  el.innerHTML = state.serverMode
    ? `<div class="panel"><h2>The app cannot be reached right now</h2>
        <p>It may be restarting, or the internet connection dropped. This page reconnects by itself.</p>
        <p>If this message stays for a long time, tell the person who gave you the address.</p></div>`
    : state.shutdownRequested
    ? `<div class="panel"><h2>The app has been shut down</h2><p>To start it again, double-click the <b>Claude Agent Runner</b> icon on your desktop (or start.bat).</p></div>`
    : `<div class="panel"><h2>The app is not running</h2>
        <p>This page cannot reach the app. It may be restarting; this page reconnects by itself.</p>
        <p>If this message stays, start the app again by double-clicking the <b>Claude Agent Runner</b> icon on your desktop (or start.bat).</p></div>`;
  document.body.append(el);
}

function onEventsOpen() {
  clearTimeout(offlineTimer);
  offlineTimer = null;
  if (offline) {
    offline = false;
    $('#offline')?.remove();
  }
  if (missedEvents) {
    missedEvents = false;
    refreshState().catch(() => {});
    refreshSidebarSoon();
    if (!state.editing) router();
  }
}

function onEventsError() {
  missedEvents = true;
  if (!offlineTimer && !offline) {
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      offline = true;
      showOffline();
    }, 4000);
  }
}

/**
 * Live updates. All open pages of the app share one connection through a SharedWorker (js/events-worker.js):
 * browsers allow only about six connections to the app, so a page each would let a few tabs freeze the app.
 */
function connectEvents() {
  if (window.SharedWorker) {
    try {
      const worker = new SharedWorker('/js/events-worker.js', { name: 'live-updates' });
      let heard = false;
      worker.port.onmessage = (m) => {
        heard = true;
        if (m.data.kind === 'open') onEventsOpen();
        else if (m.data.kind === 'error') onEventsError();
        else if (m.data.kind === 'event') onServerEvent(JSON.parse(m.data.data));
      };
      worker.onerror = () => {
        // The shared connection could not start: this page connects by itself instead.
        if (!heard) connectOwnEvents();
      };
      worker.port.start();
      window.addEventListener('pagehide', () => worker.port.postMessage('bye'));
      return;
    } catch {
      /* no shared workers here: fall through */
    }
  }
  connectOwnEvents();
}

function connectOwnEvents() {
  const es = new EventSource('/api/events');
  es.onopen = onEventsOpen;
  es.onerror = () => {
    onEventsError();
    if (es.readyState === EventSource.CLOSED) setTimeout(connectOwnEvents, 3000);
  };
  es.onmessage = (msg) => onServerEvent(JSON.parse(msg.data));
}

function onServerEvent(ev) {
  if (ev.type === 'log') chatOnLog(ev.data);
  else if (ev.type === 'run-updated') {
    chatOnRunUpdated(ev.data);
    refreshCurrent();
  } else if (['projects-changed', 'budget-paused', 'chat-queued'].includes(ev.type)) {
    if (ev.type === 'chat-queued') chatOnQueue(ev.data);
    refreshCurrent();
  } else if (ev.type === 'sidebar-changed') {
    // Another page changed the order; this page already shows its own changes.
    if (ev.data?.by !== PAGE_ID) refreshSidebarSoon();
  } else if (ev.type === 'memory-changed' && state.route?.tab === 'memory' && !state.editing) {
    loadMemory().then(renderMemorySection);
  }
}

window.addEventListener('hashchange', router);
// A page the browser brings back from its back/forward cache has left the shared live updates: load it afresh.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
window.addEventListener('beforeunload', (e) => {
  if (state.editing) e.preventDefault();
});
$('#side-close').addEventListener('click', () => document.body.classList.remove('side-open'));
$('#sign-out').addEventListener('click', async (e) => {
  e.preventDefault();
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login';
});
$('#side-backdrop').addEventListener('click', () => document.body.classList.remove('side-open'));

(async function init() {
  await refreshState().catch(() => {});
  await refreshSidebar().catch(() => {});
  connectEvents();
  router();
})();
