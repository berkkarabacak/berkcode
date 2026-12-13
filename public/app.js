// Claude Agent Runner – browser UI (plain JavaScript, no build step).
// Projects and conversations in the sidebar, with the selected conversation or page in the main view.
import {
  $, $$, esc, md, state, api, toast, attempt, fmtTime, fmtCost, fmtDuration, timeAgo,
  agentBadge, agentLabel, runCost, statusChip, modal, confirmModal, icon, isSubscription,
} from './js/util.js';
import { agentIcon } from './js/agentIcons.js';
import { parseRoute as routeOf, projectRoute, projectTabHref, PROJECT_TABS, MEMORY_SECTIONS } from './js/route.js';
import { readPanelTab, savePanelTab, wirePanelResize } from './js/projectPanel.js';
import { renderFiles } from './js/projectFiles.js';
import { renderChat, closeChat, focusChatRun, chatOnLog, chatOnRunUpdated, chatProjectUpdated, chatOnQueue, chatOnStep } from './js/chat.js';
import { renderUsage as renderUsageView, closeUsage } from './js/usage.js';
// feat/activity-log: a session's timing header and clock times; the Runs tab's Waited and Tools.
import { runLogLineHtml, runTimingHtml, runTools, runWaited, stepTimesOf } from './js/activity.js';
import { openRouterModelHtml, openRouterProviderHtml, wireOpenRouterModel } from './js/openrouter.js';
import { agentStatusHtml, newProjectFormHtml, wireLevelPicker } from './js/newProject.js';
import { parseTaskLevels } from './js/taskLevels.js';
import { AGENTS, EFFORT_LABELS } from './js/agents.js';
import { firstSettingsPage, settingsAvailable, SETTINGS_PAGES } from './js/settingsCatalog.js';
import { settingsNavigation, revealSetting } from './js/settingsNav.js';
import { settingsPageHtml, updateSpending, wireSettingsPage } from './js/settingsPages.js';
import { makeSortable, settleFrom } from './js/sortable.js';
import { openMenu, closeMenu, menuOpen } from './js/menu.js';
import { projectLists as groupProjects, projectIndicator } from './js/sidebar.js';
// feat/idle-projects: the "Keep going" toggle in the Setup tab.
import { keepGoingFieldHtml, syncKeepGoingField } from './js/idle.js';
import { searchDialog } from './js/searchDialog.js';
// feat/agent-stand-in: when an agent is out of usage or credit, another agent can take its new work.
import { availabilityByAgent, ownAgent, onStandIn, outageText } from './js/availability.js';
import { availabilityBanners, scheduleAvailabilityNote, updateAvailability } from './js/availabilityUi.js';
import { mountVoiceAssistant } from './js/voice.js';
import { accountPromptNeeded, takeFinishAccountPrompt, accountFinishBannerHtml, showFinishAccount } from './js/account.js';
// Sign-in and accounts, part 3: what a Member is not offered (the server refuses it anyway).
import { isMember } from './js/people.js';
import { updateFuel } from './js/credits.js';
import { draftsOwner, signOutClearingDrafts, watchDrafts } from './js/drafts.js';

const view = $('#view');
const projectPanel = $('#project-panel');
const panelContent = $('#panel-content');
const panelTabs = $('#panel-tabs');
const panelClose = $('#panel-close');
const panelPhone = matchMedia('(width < 768px)');
wirePanelResize(projectPanel, $('#panel-resize'), panelPhone);
$$('[data-icon]').forEach((el) => el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon)));
/** A limit as the forms show it: 0 means no limit. */
const limitText = (v) => (Number(v) > 0 ? v : 'no limit');

async function loadModels() {
  if (!state.models) state.models = await api('GET', '/api/models').catch(() => ({ models: [] }));
  return state.models.models;
}

function modelOptions(models, selected, includeDefault) {
  const sonnet = state.models?.newestSonnet || 'claude-sonnet-5-5';
  const name = models.find(m => m.id === sonnet)?.display_name || (sonnet === 'claude-sonnet-5-5' ? 'Claude Sonnet 5.5' : sonnet);
  const automatic = 'newest-sonnet';
  const ids = models.map((m) => m.id);
  const current = state.settings?.default_model;
  let html = includeDefault ? `<option value="">Use default (${esc(current === automatic ? name : current)})</option>`
    : `<option value="${automatic}" ${selected === automatic ? 'selected' : ''}>Newest Sonnet (now ${esc(name)})</option>`;
  if (!includeDefault) ids.push(automatic);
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

let stateRequest = 0;
let accountPromptShown = false;
// The web version: whose page this is (js/drafts.js). A sign-out or someone else signing in on this browser, here or in
// another tab, starts the page again.
const seeDraftsOwner = watchDrafts({ restart: () => location.reload(), forget: () => { state.drafts = {}; } });
async function refreshState() {
  const request = ++stateRequest;
  const s = await api('GET', '/api/state');
  if (request !== stateRequest) return;
  state.settings = s.settings;
  state.budgetPaused = s.budget_paused;
  state.monthCost = s.month_cost;
  state.openRouterBudgetPaused = s.openrouter_budget_paused;
  state.openRouterMonthCost = s.openrouter_month_cost;
  state.openAiBudgetPaused = s.openai_budget_paused;
  state.openAiMonthCost = s.openai_month_cost;
  state.canRestart = s.can_restart;
  state.trayAvailable = s.tray_available;
  // The web version (on a server) leaves out what only works on one's own computer.
  state.serverMode = Boolean(s.server_mode);
  state.publicUrl = s.public_url;
  document.body.classList.toggle('server-mode', state.serverMode);
  // The view-only guest login (investor demos): a note on every page, and the server refuses every change.
  state.guest = Boolean(s.guest);
  document.body.classList.toggle('guest-mode', state.guest);
  state.me = s.me ?? null;
  // Unsent messages kept in this browser are only for the person signed in (js/drafts.js): anyone else's go now, and
  // someone else signed in since this page opened starts it again.
  if (state.serverMode && !seeDraftsOwner(draftsOwner(state))) return;
  $('#side-version').textContent = [s.version && `v${s.version}`, state.serverMode ? 'web' : 'desktop'].filter(Boolean).join(' · ');
  state.counts = { all: s.project_count, claude: s.claude_projects, kimi: s.kimi_projects, codex: s.codex_projects ?? 0, antigravity: s.antigravity_projects ?? 0, openrouter: s.openrouter_projects ?? 0, openai: s.openai_projects ?? 0 };
  // feat/agent-stand-in: which agents are out of usage, credit or their monthly cap, and until when.
  state.agentsAvailability = availabilityByAgent(s.agents_availability);
  refreshCredits();
  renderBanner();
  if (accountPromptNeeded(state) && !accountPromptShown && takeFinishAccountPrompt()) openFinishAccount();
  settingsNav?.draw();
  if (state.route?.name === 'settings' && !settingsAvailable(SETTINGS_PAGES[state.route.page], state)) location.hash = `#/settings/${firstSettingsPage(state)}`;
  const settingsPage = $('.settings-page', view);
  if (settingsPage) updateSpending(settingsPage, settingsPage.dataset.settingsPage, state);
  if (settingsPage) updateAvailability(settingsPage, settingsPage.dataset.settingsPage, { ...state, agents: agentsCache });
  // Subscription projects need their CLI set up on the computer that runs the app.
  if (parseRoute().name !== 'settings' && (s.kimi_projects > 0 || s.codex_projects > 0 || s.antigravity_projects > 0 || s.openai_projects > 0) &&
      Date.now() - (state.agentsCheckedAt ?? 0) > 120_000) {
    state.agentsCheckedAt = Date.now();
    allAgentsLoaded = false;
    loadAgents().then(renderBanner);
  }
}

// feat/agent-credits: what each agent has left (the fuel gauge line in Settings). Only the owner gets it: the server
// refuses a demo guest and a Member. At most every 15 seconds, and at once after an agent ran out or came back.
let creditsAt = 0;
let creditsLoading = null;
function refreshCredits({ force = false } = {}) {
  if (state.guest || isMember(state)) {
    state.credits = null;
    return;
  }
  if (creditsLoading || (!force && Date.now() - creditsAt < 15_000)) return;
  creditsLoading = api('GET', '/api/credits').then(({ credits }) => {
    state.credits = credits;
    creditsAt = Date.now();
    settingsNav?.draw();
    const page = $('.settings-page', view);
    if (page) updateFuel(page, state.credits);
  }).catch(() => {}).finally(() => {
    creditsLoading = null;
  });
}

/**
 * A Member cannot open the owner's Settings pages: buttons that lead there or change a setting go, and a link in a
 * sentence stays as plain words. The banner then says who can do it.
 */
function hideOwnerActions(root) {
  for (const banner of $$('.banner', root)) {
    let hidden = false;
    for (const link of $$('a[href^="#/settings/"]', banner)) {
      const page = link.getAttribute('href').split('/')[2];
      if (SETTINGS_PAGES[page] && settingsAvailable(SETTINGS_PAGES[page], state)) continue;
      if (link.classList.contains('btn')) {
        link.hidden = true;
        hidden = true;
      } else link.replaceWith(...link.childNodes);
    }
    for (const button of $$('[data-owner-only]', banner)) {
      button.hidden = true;
      hidden = true;
    }
    if (hidden) $('span', banner)?.insertAdjacentHTML('beforeend', ' <b>An owner of this Subcrew can change this.</b>');
  }
}

function openFinishAccount() {
  accountPromptShown = true;
  showFinishAccount(state.me ?? {}, { onSaved: () => refreshState().catch(() => {}) });
}

function renderBanner() {
  const b = $('#banner');
  const parts = [];
  if (accountPromptNeeded(state)) parts.push(accountFinishBannerHtml());
  if (state.guest) parts.push('<div class="banner guest-banner"><span>Demo login: you can look at everything and ask the voice assistant, but nothing is changed or saved.</span></div>');
  const counts = state.counts ?? { all: 0, claude: 0, kimi: 0, codex: 0, antigravity: 0 };
  if (state.settings && !state.settings.has_api_key && (counts.claude > 0 || counts.all === 0)) {
    parts.push(counts.claude > 0
      ? `<div class="banner"><span>No Claude API key is set yet, so your Claude projects cannot run. Add the key in Settings.</span><a class="btn small" href="#/settings/claude">Open Settings</a></div>`
      : `<div class="banner"><span>To use Claude, add your Claude API key in Settings.</span><a class="btn small" href="#/settings/claude">Open Settings</a></div>`);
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
    }. The damaged file was kept in the data folder as ${esc(recovered.damaged)}.</span><button class="small" id="db-recovered-ok" data-owner-only>OK</button></div>`);
  }
  const kimi = agentsCache?.kimi;
  if (counts.kimi > 0 && kimi && !(kimi.installed && kimi.loggedIn)) {
    parts.push(`<div class="banner"><span>Kimi Code CLI is not ${kimi.installed ? 'signed in' : 'installed'}.</span><a class="btn small" href="#/settings/kimi">${kimi.installed ? 'Sign in to Kimi' : 'Set up Kimi'}</a></div>`);
  }
  const codex = agentsCache?.codex;
  if (counts.codex > 0 && codex && !(codex.installed && codex.loggedIn)) {
    parts.push(`<div class="banner"><span>${codex.installed ? 'ChatGPT is not signed in.' : 'Codex CLI is not installed.'}</span><a class="btn small" href="#/settings/chatgpt">${codex.installed ? 'Sign in to ChatGPT' : 'Set up ChatGPT'}</a></div>`);
  }
  const antigravity = agentsCache?.antigravity;
  if (counts.antigravity > 0 && antigravity && !(antigravity.installed && antigravity.loggedIn)) {
    parts.push(`<div class="banner"><span>${esc(antigravity.message)}</span><a class="btn small" href="#/settings/antigravity">Open Antigravity settings</a></div>`);
  }
  if (counts.openrouter > 0 && !state.settings.openrouter_key_masked) {
    parts.push('<div class="banner"><span>Add an OpenRouter key in Settings to run your OpenRouter projects.</span><a class="btn small" href="#/settings/openrouter">Settings</a></div>');
  }
  if (counts.openai > 0 && !state.settings.openai_key_masked) {
    parts.push('<div class="banner"><span>Add an OpenAI API key in Settings to run your OpenAI API projects.</span><a class="btn small" href="#/settings/openai">Settings</a></div>');
  }
  // feat/agent-stand-in: one amber line per agent that is out and has work; it replaces the red cap lines below.
  const out = availabilityBanners(state);
  parts.push(...out.html);
  if (state.openAiBudgetPaused && !out.agents.has('openai')) {
    parts.push(`<div class="banner danger"><span><b>OpenAI API monthly cap reached</b> (about ${fmtCost(state.openAiMonthCost)} of ${fmtCost(state.settings.openai_monthly_cap_usd)}). OpenAI API sessions can start again next month or when you raise the cap.</span><a class="btn small" href="#/settings/openai">Change cap</a></div>`);
  }
  if (state.openRouterBudgetPaused && !out.agents.has('openrouter')) {
    parts.push(`<div class="banner danger"><span><b>OpenRouter monthly cap reached</b> (${fmtCost(state.openRouterMonthCost)} of ${fmtCost(state.settings.openrouter_monthly_cap_usd)}). OpenRouter sessions can start again next month or when you raise the cap.</span><a class="btn small" href="#/settings/openrouter">Change cap</a></div>`);
  }
  if (state.budgetPaused && !out.agents.has('claude')) {
    parts.push(`<div class="banner danger"><span><b>Monthly budget cap reached</b> (${fmtCost(state.monthCost)} of ${fmtCost(state.settings.monthly_cap_usd)}). Claude schedules are paused until next month or until you raise the cap.</span>
      <a class="btn small" href="#/settings/claude">Change cap</a><button class="small" id="resume-budget" data-owner-only>Resume schedules</button></div>`);
  }
  b.innerHTML = parts.join('');
  if (isMember(state)) hideOwnerActions(b);
  $$('.banner > span', b).forEach((span) => { span.title = span.textContent; });
  $('#resume-budget')?.addEventListener('click', () => attempt(() => api('POST', '/api/budget/resume'), 'Schedules resumed').then(refreshState));
  $('#db-recovered-ok')?.addEventListener('click', () => attempt(() => api('PUT', '/api/settings', { db_recovered: '' })).then(refreshState));
  $('#finish-account-open')?.addEventListener('click', openFinishAccount);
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

/** A set of preferences kept in this browser. */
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
};
const sidebarPreferences = storedSet('sidebarPreferences');
function setSidebarPreference(key, enabled) {
  if (enabled) sidebarPreferences.add(key);
  else sidebarPreferences.delete(key);
  storeSet('sidebarPreferences', sidebarPreferences);
}
state.folders = [];
const SIDEBAR_CHATS = 6;
/** This page, so that it can tell its own changes from other pages' (the sidebar's order). */
const PAGE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** The folder a project is shown in: 0 for none (also for a folder that is gone). */
const listOf = (p) => (p.sidebar_folder_id && state.folders.some((f) => f.id === p.sidebar_folder_id) ? p.sidebar_folder_id : 0);
/** Shut: the project's folder is folded shut, so its chats are not shown. */
const inShutFolder = (p) => sidebar.collapsedFolders.has(listOf(p));

/** The projects of each list in the sidebar, in its order: folder -> projects, the folders in theirs, then 0 (in none). */
function projectLists() {
  return groupProjects(state.projects, state.folders, { sortRecents: !sidebarPreferences.has('manualRecents') });
}
/** Every project's number, in the sidebar's order: the order the app keeps (a folder shows its projects in it too). */
const allInOrder = (lists) => [...lists.values()].flat().map((p) => p.id);

/** Loads the folders, the projects and the conversations of the ones shown open, then redraws the sidebar. */
let sidebarRequest = 0;
async function refreshSidebar() {
  const request = ++sidebarRequest;
  const moves = sidebar.moves;
  const conversations = new Map();
  const [projects, folders] = await Promise.all([api('GET', '/api/projects'), api('GET', '/api/sidebar-folders').catch(() => state.folders)]);
  const shownProjects = groupProjects(projects, folders);
  const route = state.route;
  await Promise.all(
    [...shownProjects].flatMap(([folder, list]) => list.filter((p) =>
      (route?.name === 'project' && route.id === p.id) || (!sidebar.collapsedFolders.has(folder) && !sidebar.collapsed.has(p.id))))
      .map(async (p) => conversations.set(p.id, await api('GET', `/api/projects/${p.id}/conversations`).catch(() => null)))
  );
  // The owner moved something while this was loading, or a move is still being saved: this may show the old order.
  if (request !== sidebarRequest) return;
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

// Folders, projects and chats are dragged to another place in the sidebar (js/sortable.js): a folder by its name, a
// project by its name (also into another folder, or out of its folder), a chat within its pinned or unpinned group.
const sorting = makeSortable($('#side-projects'), sortableFor, { onIdle: () => sidebar.redraw && renderSidebar() });

/** What a pressed or focused element in the sidebar may be dragged as: a folder, a project, or a chat within its group. */
function sortableFor(el) {
  if (sidebar.selection || el.closest?.('.side-menu-btn, .side-pr, .side-toggle')) return null;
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
  if (folderHead && !folderHead.closest('.side-recents')) {
    return { item: folderHead.parentElement, items: $$('#side-projects > .side-folder[data-folder]'), done: moveFolder };
  }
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
  const out = el.closest('.side-drop-out, .side-recents > .side-folder-head');
  if (out) return key ? { el: out, kind: 'into', folder: 0, end: true } : null;
  const other = el.closest('.side-project');
  if (other) {
    const list = Number(other.parentElement.dataset.list);
    if (list === key) return null; // in its own list it simply moves
    const head = $('.side-project-head', other).getBoundingClientRect();
    return { el: other, kind: y < head.top + head.height / 2 ? 'before' : 'after', folder: list, project: Number(other.dataset.project) };
  }
  const folder = el.closest('.side-folder');
  const id = Number(folder?.dataset.folder ?? 0);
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
  if (key === 0) setSidebarPreference('manualRecents', true);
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
      const head = $(`[data-toggle-folder="${folder}"]`)?.closest('.side-folder-head');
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

/** A new folder from Recents, or for a project or selection from a move menu. */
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

function moveProjectItems(p) {
  const here = listOf(p);
  const others = state.folders.filter((f) => f.id !== here);
  const items = others.map((f) => ({ label: f.name, icon: 'folder', run: () => putProject(p.id, { kind: 'into', folder: f.id }) }));
  items.push({ label: 'New folder…', icon: 'folder-plus', run: () => newFolder(p.id) });
  if (here) items.push({ label: 'Take out of the folder', icon: 'folder-minus', run: () => putProject(p.id, { kind: 'into', folder: 0 }) });
  return items;
}

function projectMenu(button, p) {
  openMenu(button, [
    { label: 'Select', icon: 'check', run: () => startSelection('projects', { id: p.id, list: listOf(p) }) },
    { heading: 'Move to folder' },
    ...moveProjectItems(p),
  ], { onClose: menuClosed });
}

function recentsMenu(button) {
  const items = [{ label: 'New folder…', icon: 'folder-plus', run: () => newFolder() }];
  if (sidebarPreferences.has('manualRecents')) {
    items.push({ label: 'Sort by latest activity', icon: 'clock', run: () => {
      setSidebarPreference('manualRecents', false);
      renderSidebar();
    } });
  }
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
  if (headerChatFallback?.id === updated.id) headerChatFallback = updated;
  renderSidebar();
  if (state.route?.name === 'project' && state.route.id === projectId) renderProjectHeader();
}

async function renameChat(p, c, { focusSidebar = true } = {}) {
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
  if (focusSidebar) $(`[data-chat-link="${c.id}"]`)?.focus({ preventScroll: true });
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
  if (r?.name === 'project' && r.id === projectId && r.tab === 'chat' && r.chat === String(conversationId)) {
    clearProjectChat();
    await renderProject(r);
  }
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
function menuClosed() {
  if (sidebar.redraw) renderSidebar();
  renderProjectHeader();
}

function renderSidebar() {
  // Not under an item that is being dragged, or under an open menu: once that is over.
  if (sorting.busy() || menuOpen()) {
    sidebar.redraw = true;
    return;
  }
  sidebar.redraw = false;
  pruneSelection();
  const lists = projectLists();
  sidebar.drawnFolders = state.folders.map((f) => f.id);
  sidebar.drawnLists = new Map([...lists].map(([key, list]) => [key, list.map((p) => p.id)]));
  sidebar.drawnChats = new Map(state.projects.map((p) => [p.id, (sidebar.conversations.get(p.id) ?? []).map(({ id, pinned }) => ({ id, pinned }))]));
  const r = state.route ?? {};
  const box = $('#side-projects');
  const focused = box.contains(document.activeElement) ? focusTarget(document.activeElement) : null;
  box.innerHTML = `${state.folders.map((f) => folderHtml(f, lists.get(f.id), r)).join('')}
    ${folderHtml({ id: 0, name: 'Recents' }, lists.get(0), r)}`;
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
      toggleProjectChats(Number(b.dataset.toggleProject));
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
      const id = Number(b.dataset.folderMenu);
      if (id === 0) recentsMenu(b);
      else {
        const f = state.folders.find((x) => x.id === id);
        if (f) folderMenu(b, f);
      }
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
  for (const link of $$('.side-nav [data-nav]')) {
    if (link.dataset.nav === r.name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function toggleProjectChats(id) {
  if (sidebar.collapsed.has(id)) sidebar.collapsed.delete(id);
  else sidebar.collapsed.add(id);
  storeSet('collapsedProjects', sidebar.collapsed);
  renderSidebar();
  if (!sidebar.collapsed.has(id)) refreshSidebar().catch(() => {});
}

function renderSelectionBar() {
  const bar = $('#side-selection');
  const focused = bar.contains(document.activeElement) ? document.activeElement.dataset.selectionAction : null;
  const s = sidebar.selection;
  bar.hidden = !s;
  if (!s) {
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
  if (el.classList.contains('side-pr')) return `.side-project[data-project="${project}"] .side-pr`;
  if (el.classList.contains('new')) return `.side-project[data-project="${project}"] .side-chat.new`;
  return null;
}

function folderHtml(f, list, r) {
  const open = !sidebar.collapsedFolders.has(f.id);
  const recents = f.id === 0;
  const here = !open && r.name === 'project' && list.some((p) => p.id === r.id);
  const dot = !open && list.some((p) => p.active_run_id) ? indicatorHtml({ kind: 'working', label: 'Working now' }) : '';
  return `<div class="side-folder ${recents ? 'side-recents' : ''} ${open ? 'open' : ''} ${here ? 'here' : ''}" ${recents ? '' : `data-folder="${f.id}"`}>
      <div class="side-folder-head">
        <button class="side-folder-name" data-toggle-folder="${f.id}" aria-expanded="${open}" aria-controls="side-folder-${f.id}" title="${esc(f.name)}" ${here ? 'aria-current="true"' : ''} ${recents ? '' : 'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"'}><span class="side-folder-label">${esc(f.name)}</span>${icon('chevron', 13)}</button>${dot}
        <button class="side-menu-btn" data-folder-menu="${f.id}" aria-haspopup="menu" aria-expanded="false" aria-label="${recents ? 'Recents actions' : `Folder actions for ${esc(f.name)}`}" title="${recents ? 'Recents actions' : 'Folder actions'}">${icon('dots', 16)}</button>
      </div>
      <div class="side-folder-body" id="side-folder-${f.id}" data-list="${f.id}" ${open ? '' : 'hidden'}>
        ${open ? list.map((p) => projectGroupHtml(p, r)).join('') : ''}
        ${open && !list.length ? `<div class="side-folder-empty">${recents ? 'No recent projects' : 'Drag a project here'}</div>` : ''}
      </div>
      ${recents ? '<div class="side-drop-out">Drop here to take it out of its folder</div>' : ''}
    </div>`;
}

function indicatorHtml(indicator, id = '') {
  if (!indicator) return '';
  return `<span ${id ? `id="${id}"` : ''} class="side-dot ${indicator.kind}" role="img" aria-label="${esc(indicator.label)}" title="${esc(indicator.label)}"></span>`;
}

const latestChatHref = (p) => `#/project/${p.id}/chat/${p.sidebar_conversation_id ?? p.conversation_id ?? 'new'}`;

function projectGroupHtml(p, r) {
  const open = !sidebar.collapsed.has(p.id);
  const here = r.name === 'project' && r.id === p.id;
  const selecting = Boolean(sidebar.selection);
  const selected = sidebar.selection?.kind === 'projects' && sidebar.selection.ids.has(p.id);
  const chats = sidebar.conversations.get(p.id) ?? [];
  const pinned = chats.filter((c) => c.pinned);
  const unpinned = chats.filter((c) => !c.pinned);
  const newChatHere = here && r.chat === 'new';
  const isHere = (c) => here && r.tab === 'chat' && r.chat === String(c.id);
  const isRunning = (c) => c.id === p.active_conversation_id || c.running;
  const shown = sidebar.showAll.has(p.id) ? chats : [...pinned, ...unpinned.filter((c, i) => i < SIDEBAR_CHATS || isHere(c) || isRunning(c))];
  const statusId = `side-project-status-${p.id}`;
  const dot = indicatorHtml(projectIndicator(p, agentsCache[p.agent], state.settings, state.agentsAvailability), statusId);
  const pr = p.pull_request;
  const projectHere = here && (!open || (!newChatHere && !shown.some(isHere)));
  const selectionAttrs = (chosen) => selecting ? `role="button" aria-pressed="${chosen}" aria-keyshortcuts="Enter Space Alt+ArrowUp Alt+ArrowDown"` : 'aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"';
  return `<div class="side-project ${open ? 'open' : ''} ${here ? 'here' : ''}" data-project="${p.id}">
      <div class="side-project-head ${selected ? 'selected' : ''}">
        <a href="${latestChatHref(p)}" class="side-project-name" title="${esc(p.name)}" draggable="false" ${projectHere ? 'aria-current="page"' : ''} ${dot ? `aria-describedby="${statusId}"` : ''} ${selectionAttrs(selected)}>
          ${selecting ? `<span class="side-check" aria-hidden="true">${selected ? icon('check', 12) : ''}</span>` : ''}
          <span class="side-agent ${p.run_blocked_reason ? 'retired' : p.agent}" aria-hidden="true">${agentIcon(p.agent, { size: 16, label: false })}</span>
          <span class="side-project-label">${esc(p.name)}</span>
        </a>${dot}
        ${pr ? `<a class="side-pr" href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer" aria-label="Open pull request #${pr.number}" title="Open pull request #${pr.number}">${icon('pull-request', 12)}<span>#${pr.number}</span></a>` : ''}
        <button class="side-toggle" data-toggle-project="${p.id}" aria-label="${open ? 'Collapse' : 'Expand'} chats for ${esc(p.name)}" aria-expanded="${open}" aria-controls="side-chats-${p.id}">${icon('chevron', 13)}</button>
        <button class="side-menu-btn" data-project-menu="${p.id}" aria-haspopup="menu" aria-expanded="false" aria-label="Project actions for ${esc(p.name)}" title="Project actions">${icon('dots', 16)}</button>
      </div>
      <div class="side-chats" id="side-chats-${p.id}" ${open ? '' : 'hidden'}>${open ? `
        <a class="side-chat new" href="#/project/${p.id}/chat/new" ${newChatHere ? 'aria-current="page"' : ''}>${icon('plus', 14)}<span>New chat</span></a>
        ${shown.map((c) => {
          const active = isHere(c);
          const selected = sidebar.selection?.kind === 'chats' && sidebar.selection.ids.has(selectionKey('chats', p.id, c.id));
          return `<div class="side-chat-row ${active ? 'active' : ''} ${selected ? 'selected' : ''}" data-chat="${c.id}" data-pinned="${c.pinned ? 1 : 0}">
            <a class="side-chat" href="#/project/${p.id}/chat/${c.id}" title="${esc(c.title)}" data-chat-link="${c.id}" draggable="false" ${active ? 'aria-current="page"' : ''} ${selectionAttrs(selected)}>
              ${selecting ? `<span class="side-check" aria-hidden="true">${selected ? icon('check', 12) : ''}</span>` : ''}${c.pinned ? `<span class="side-chat-pin" title="Pinned">${icon('pin', 12)}</span>` : ''}<span class="side-chat-text">${esc(c.title)}</span>
              ${isRunning(c) ? indicatorHtml({ kind: 'working', label: 'Working now' }) : ''}</a>
            <button class="side-menu-btn" data-chat-menu="${c.id}" aria-haspopup="menu" aria-expanded="false" aria-label="Chat actions for ${esc(c.title)}" title="Chat actions">${icon('dots', 16)}</button>
          </div>`;
        }).join('')}
        ${unpinned.length > SIDEBAR_CHATS ? `<button class="side-more" data-more="${p.id}">${sidebar.showAll.has(p.id) ? 'Show fewer' : `Show all ${chats.length}`}</button>` : ''}
      ` : ''}</div>
    </div>`;
}

$('#side-projects').addEventListener('click', (e) => {
  if (e.button !== 0) return; // middle-click still opens the link in a new tab
  const choice = selectableAt(e.target);
  if (choice && (sidebar.selection || e.ctrlKey || e.metaKey || e.shiftKey)) {
    e.preventDefault();
    toggleSelected(choice.kind, choice.item, e.shiftKey);
    return;
  }
  const project = e.target.closest('.side-project-name');
  if (project?.hash === location.hash) {
    e.preventDefault();
    toggleProjectChats(choice.item.id);
  }
});
$('#side-projects').addEventListener('keydown', (e) => {
  if (!sidebar.selection || (e.key !== ' ' && e.key !== 'Enter')) return;
  const choice = selectableAt(e.target);
  if (!choice) return;
  e.preventDefault();
  if (!e.repeat) toggleSelected(choice.kind, choice.item, e.shiftKey);
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !projectPanel.hidden || !sidebar.selection || menuOpen() || search.isOpen() || $('#modal-root').children.length) return;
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
    returnToPanelTab = null;
    ignoreNextRoute = true;
    location.hash = currentHash;
    return;
  }
  const previousHash = currentHash;
  const previousRoute = state.route;
  currentHash = location.hash;
  routeSeq++;
  state.editing = false;
  closeUsage();
  state.route = parseRoute();
  if (state.route.name === 'settings' && !settingsAvailable(SETTINGS_PAGES[state.route.page], state)) {
    // Keep the index: on a phone it is where Settings shows its list and the way back out.
    state.route = { name: 'settings', page: firstSettingsPage(state), index: Boolean(state.route.index) };
  }
  const r = state.route;
  if (r.name !== 'project' || previousRoute?.id !== r.id) {
    clearProjectChat();
    hideProjectPanel();
  }
  const stale = routeGuard();
  const drawerWasOpen = closeDrawer();
  closeMenu();
  search.close();
  if (r.name !== 'project' || previousRoute?.id !== r.id) {
    $('#project-header').hidden = true;
    $('#project-notices').hidden = true;
  }
  if (previousRoute?.id !== r.id || previousRoute?.chat !== r.chat) headerChatFallback = null;
  const showingSettings = r.name === 'settings';
  document.body.classList.toggle('show-settings', showingSettings);
  document.body.classList.toggle('settings-index', showingSettings && r.index);
  $('#settings-sidebar').hidden = !showingSettings;
  syncSidebar();
  if (drawerWasOpen && !showingSettings) $('#side-open').focus({ preventScroll: true });
  if (showingSettings) {
    const enteringSettings = !settingsNav;
    settingsNav ??= settingsNavigation($('#settings-sidebar'), {
      back: previousRoute && previousRoute.name !== 'settings' ? previousHash || '#/' : '#/',
      getContext: () => ({ route: state.route, flags: state, settings: state.settings, agents: agentsCache }),
      onCurrentRow: (id) => revealSetting(view, id),
    });
    settingsNav.mount();
    if (enteringSettings) {
      for (const { id, subscription } of AGENTS) {
        if (subscription) loadAgent(id);
      }
    }
  } else {
    settingsNav?.unmount();
    settingsNav = null;
  }
  if (showingSettings || previousRoute?.name === 'settings') view.replaceChildren();
  renderSidebar();
  view.className = r.name === 'project' ? 'view project-view' : showingSettings ? 'view settings-view' : 'view page-view';
  try {
    if (r.name === 'home') await renderHome();
    else if (showingSettings) await renderSettings(r, Boolean(previousRoute));
    else if (r.name === 'schedules') await renderSchedules();
    else if (r.name === 'usage') await renderUsagePage();
    else if (r.name === 'new') await renderNewProject();
    else if (r.name === 'project') await renderProject(r, previousRoute);
  } catch (err) {
    if (stale()) return;
    clearProjectChat();
    hideProjectPanel();
    syncSidebar();
    if (!showingSettings) view.className = 'view page-view';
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

let headerChatFallback = null;
let renderedHeader = '';
let renderedNotices = '';
let activeChat;
let returnToPanelTab;

const projectChatHref = ({ id, chat }) => `#/project/${id}/chat/${chat ?? 'new'}`;
const currentProjectTab = (r) => r.panel ?? r.tab;

function clearProjectChat() {
  activeChat = null;
  closeChat();
}

function hideProjectPanel() {
  projectPanel.hidden = true;
  panelContent.replaceChildren();
}

function closeProjectPanel() {
  returnToPanelTab = state.route.panel;
  location.hash = projectChatHref(state.route);
}

panelClose.addEventListener('click', closeProjectPanel);
panelTabs.addEventListener('click', (event) => {
  const tab = event.target.closest('[data-panel-tab]')?.dataset.panelTab;
  if (tab && tab !== state.route.panel) location.hash = projectTabHref(state.route, tab);
});

function showProjectPanel(r) {
  const hadPanel = !projectPanel.hidden;
  const focusedTab = panelTabs.contains(document.activeElement) && document.activeElement.dataset.panelTab;
  panelTabs.innerHTML = PROJECT_TABS.map(([tab, label]) => `<button type="button" class="icon-btn" data-panel-tab="${tab}" aria-controls="panel-content" aria-pressed="${r.panel === tab}">${label}</button>`).join('');
  projectPanel.hidden = false;
  syncSidebar();
  if (!hadPanel && panelPhone.matches) panelClose.focus();
  else if (focusedTab) $(`[data-panel-tab="${focusedTab}"]`, panelTabs)?.focus();
}

function headerConversation(r, p) {
  const id = Number(r.tab === 'chat' ? r.chat : p.sidebar_conversation_id ?? p.conversation_id);
  return (sidebar.conversations.get(p.id) ?? []).find((c) => c.id === id)
    ?? (headerChatFallback?.id === id ? headerChatFallback : null);
}

async function renderProject(requested, previous) {
  const stale = routeGuard();
  const p = await api('GET', `/api/projects/${requested.id}`);
  if (stale()) return;
  state.project = p;
  if (requested.tab === 'run-link' && !(previous?.id === p.id && previous.chat)) {
    const run = await api('GET', `/api/runs/${requested.run}`).catch(() => null);
    if (stale()) return;
    if (run?.project_id === p.id && run.conversation_id) {
      requested = { ...requested, tab: 'chat', chat: String(run.conversation_id), panel: 'runs' };
    }
  }
  const remembered = history.state?.panelClosed ? null : readPanelTab();
  const r = state.route = projectRoute(requested, p, previous, remembered);
  if (r.tab === 'chat') {
    savePanelTab(r.panel);
    if (!requested.chat || (!requested.panel && r.panel)) {
      const target = r.panel ? projectTabHref(r, r.panel, r.sub || r.run) : projectChatHref(r);
      history.replaceState(null, '', target);
      currentHash = location.hash;
    }
    if (!r.panel) history.replaceState({ panelClosed: true }, '');
  }
  renderSidebar();
  renderProjectHeader();
  let chatReady;
  if (r.tab === 'chat') {
    const key = `${r.id}/${r.chat}`;
    if (activeChat?.key !== key) {
      view.innerHTML = '<div id="tab-content" class="tab-content is-chat"><p class="project-loading muted">Loading chat…</p></div>';
      const content = $('#tab-content', view);
      const chat = activeChat = { key };
      chat.ready = renderChat(content, p, r.chat === 'new' ? 'new' : Number(r.chat), {
        stale: () => activeChat !== chat, restore: restoreChat,
      }).catch((error) => {
        if (activeChat !== chat) return;
        clearProjectChat();
        content.innerHTML = `<p class="project-loading field-msg bad">${esc(error.message)}</p>`;
      });
    }
    chatReady = activeChat.ready;
  } else {
    clearProjectChat();
    view.innerHTML = '<div id="tab-content" class="tab-content is-page"></div>';
  }
  if (r.panel) showProjectPanel(r);
  else {
    const focusTab = returnToPanelTab ?? (projectPanel.contains(document.activeElement) ? previous?.panel : null);
    hideProjectPanel();
    syncSidebar();
    if (focusTab) $(`[data-top-tab="${focusTab}"]`)?.focus({ preventScroll: true });
  }
  returnToPanelTab = null;

  const requestedRun = r.chat && r.run && (r.log || /^#\/project\/[^/]+\/chat\/[^/]+\/run\//.test(location.hash));
  if (requestedRun) chatReady.then(() => {
    if (!stale()) return focusChatRun(r.run, r.log, stale);
  }).catch(() => {});
  const content = r.panel ? panelContent : $('#tab-content', view);
  const otherView = currentProjectTab(r);
  const rendering = otherView === 'chat' ? chatReady : renderProjectTab(content, r, stale);
  const chatId = r.tab === 'chat' ? Number(r.chat) : p.sidebar_conversation_id ?? p.conversation_id;
  if (chatId && !headerConversation(r, p)) {
    const summary = await api('GET', `/api/projects/${p.id}/conversations/${chatId}?summary=1`).catch(() => null);
    if (stale()) return;
    headerChatFallback = summary;
    renderProjectHeader();
  }
  await rendering;
}

async function renderProjectTab(content, r, stale) {
  try {
    content.scrollTop = 0;
    content.innerHTML = '<p class="muted">Loading…</p>';
    const tab = currentProjectTab(r);
    if (tab === 'setup') await renderSetupTab(content);
    else if (tab === 'memory') await renderMemoryTab(content);
    else if (tab === 'files') await renderFiles(content, r.id, stale);
    else if (r.run) await renderRunLog(content, r, stale);
    else await renderRunsTab(content);
  } catch (error) {
    if (!stale()) content.innerHTML = `<p class="field-msg bad">${esc(error.message)}</p>`;
  }
}

function renderProjectHeader() {
  const p = state.project;
  const r = state.route;
  if (!p || r?.name !== 'project' || r.id !== p.id) return;
  const header = $('#project-header');
  const notices = $('#project-notices');
  const chatTitle = headerConversation(r, p)?.title ?? (r.chat === 'new' ? 'New chat' : '');
  const title = esc([p.name, chatTitle].filter(Boolean).join(' / '));
  const html = `
    <button class="top-session" id="top-session" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="${title}" title="${title}">
      <span class="top-session-project">${esc(p.name)}</span>${chatTitle ? `<span class="top-session-slash" aria-hidden="true">/</span><span class="top-session-chat">${esc(chatTitle)}</span>` : ''}
      ${icon('chevron', 13)}
    </button>
    <nav class="top-tabs" aria-label="Project views">${PROJECT_TABS.map(([tab, label, glyph]) => `<button class="icon-btn" type="button" data-top-tab="${tab}" aria-label="${label}" title="${label}" aria-pressed="${currentProjectTab(r) === tab}"${r.chat ? ` aria-controls="project-panel" aria-expanded="${r.panel === tab}"` : ''}>${icon(glyph)}</button>`).join('')}</nav>
    <button class="icon-btn top-more" id="top-more" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="More project actions" title="More project actions">${icon('dots', 18)}</button>`;
  if (!menuOpen(header) && renderedHeader !== html) {
    const active = document.activeElement;
    const focus = header.contains(active) && (active.id ? `#${active.id}` : `[data-top-tab="${active.dataset.topTab}"]`);
    header.innerHTML = renderedHeader = html;
    if (focus) $(focus, header)?.focus({ preventScroll: true });
  }
  const notes = `
    ${p.run_blocked_reason ? `<div class="top-note bad">${esc(p.run_blocked_reason)}</div>` : ''}
    ${p.folder_exists ? '' : `<div class="top-note bad">The project folder was not found on this computer. Choose where it is in <a href="#/project/${p.id}/setup">Setup</a>.</div>`}
    ${p.paused_reason && !p.enabled ? `<div class="top-note">${esc(p.paused_reason)}</div>` : ''}
    ${p.agent_note ? `<div class="top-note">${esc(p.agent_note)}</div>` : ''}`;
  if (renderedNotices !== notes) notices.innerHTML = renderedNotices = notes;
  notices.hidden = !notes.trim();
  header.hidden = false;
  syncSidebar();
}

$('#project-header').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  const p = state.project;
  const r = state.route;
  if (!button || !p || r?.id !== p.id) return;
  const tab = button.dataset.topTab;
  if (tab) {
    if (tab === r.panel) closeProjectPanel();
    else if (tab === r.tab) location.hash = projectChatHref(r);
    else location.hash = projectTabHref(r, tab);
  } else if (button.id === 'top-session') {
    const c = headerConversation(r, p);
    const items = [{ label: 'New chat', icon: 'plus', run: () => { location.hash = `#/project/${p.id}/chat/new`; } }];
    if (r.tab !== 'chat') items.unshift({ label: 'Open chat', icon: 'chat', run: () => { location.hash = latestChatHref(p); } });
    if (c) items.push({ label: 'Rename chat…', icon: 'edit', run: () => renameChat(p, c, { focusSidebar: false }) });
    items.push({ label: 'Move project to folder…', icon: 'folder', run: () => {
      const current = state.projects.find((project) => project.id === p.id) ?? p;
      openMenu($('#top-session'), [{ heading: 'Move project to folder' }, ...moveProjectItems(current)], { align: 'left', onClose: menuClosed });
    } });
    if (c && !c.deleted) items.push({ label: 'Delete chat…', icon: 'trash', danger: true, run: () => deleteChat(p, c) });
    openMenu(button, items, { align: 'left', onClose: menuClosed });
  } else if (button.id === 'top-more') {
    const openLocal = (target) => attempt(() => api('POST', `/api/projects/${p.id}/open`, { target }));
    const items = [];
    if (!p.active_run_id) items.push({ label: 'Run now', icon: 'play', run: () => runNow(p.id) });
    items.push({ label: state.serverMode ? 'Download project files (ZIP)' : 'Open folder', icon: 'folder', run: () => {
      if (state.serverMode) location.href = `/api/projects/${p.id}/download`;
      else openLocal('folder');
    } });
    if (p.has_index_html) items.push({ label: 'Open website', icon: 'globe', run: () => {
      if (state.serverMode) window.open(`/preview/${p.id}/`, '_blank', 'noopener');
      else openLocal('index');
    } });
    openMenu(button, items, { onClose: menuClosed });
  }
});

async function refreshProjectHeader() {
  const r = state.route;
  if (r?.name !== 'project') return;
  const p = await api('GET', `/api/projects/${r.id}`);
  if (state.route !== r) return;
  state.project = p;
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
  // feat/agent-stand-in: the project's agent is out and no other agent can take the work now.
  if (r.status === 'waiting') {
    const why = r.reason ? outageText(r.agent, r) : `${agentLabel(r.agent)} cannot work now`;
    toast(r.queued ? `Waiting: ${why}. It starts by itself when ${agentLabel(r.agent)} is back.` : `Not started: ${why}. Press Run now again when it is back.`, 'error');
    refreshCurrent();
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

const agentsCache = {};
const agentRequest = new Map();
const agentsLoading = new Map();
let agentRequestId = 0;
let allAgentsLoaded = false;
let allAgentsLoading;

function mergeAgentStatus(info, id) {
  for (const [agent, status] of Object.entries(info)) {
    if ((agentRequest.get(agent) ?? 0) > id) continue;
    agentRequest.set(agent, id);
    agentsCache[agent] = status;
  }
  settingsNav?.draw();
  renderSidebar();
}

async function loadAgents(refresh = false, { recheck = false } = {}) {
  if (!refresh && !recheck && allAgentsLoaded) return agentsCache;
  if (!refresh && allAgentsLoading) return allAgentsLoading;
  const id = ++agentRequestId;
  const pending = api('GET', `/api/agents${refresh ? '?refresh=1' : ''}`).then((info) => {
    mergeAgentStatus(info, id);
    allAgentsLoaded = true;
    return agentsCache;
  }).catch(() => null);
  allAgentsLoading = pending;
  try {
    return await pending;
  } finally {
    if (allAgentsLoading === pending) allAgentsLoading = null;
  }
}

function loadAgent(agent, refresh = false) {
  if (!refresh && agentsLoading.has(agent)) return agentsLoading.get(agent);
  const id = ++agentRequestId;
  const pending = api('GET', `/api/agents?agent=${agent}${refresh ? '&refresh=1' : ''}`).then((info) => {
    mergeAgentStatus(info, id);
    return info[agent];
  }).catch(() => null).finally(() => {
    if (agentsLoading.get(agent) === pending) agentsLoading.delete(agent);
  });
  agentsLoading.set(agent, pending);
  return pending;
}

const kimiModelName = (kimi, id) => kimi?.models?.find((m) => m.id === id)?.name ?? id;

/** The reasoning levels the chosen ChatGPT model offers (all of them while the model list is unknown). */
function codexEffortOptions(codex, modelId, current, keepCurrent = false) {
  const labels = EFFORT_LABELS.codex;
  const model = codex?.models?.find((m) => m.id === (modelId || codex?.preferredModel));
  const offered = (model?.efforts ?? []).filter((e) => labels[e]);
  const levels = offered.length ? offered : Object.keys(labels);
  if (keepCurrent && labels[current] && !levels.includes(current)) levels.push(current);
  const selected = levels.includes(current) ? current : levels.includes('high') ? 'high' : model?.defaultEffort ?? levels[0];
  return levels.map((e) => `<option value="${e}" ${e === selected ? 'selected' : ''}>${labels[e]}</option>`).join('');
}

/** Keeps the reasoning levels in line with the chosen ChatGPT model. */
function wireCodexEffort(root, info) {
  const model = $('[data-codex-model]', root);
  const effort = $('[data-codex-effort]', root);
  if (model && effort) model.addEventListener('change', () => (effort.innerHTML = codexEffortOptions(info?.[model.dataset.agent || 'codex'], model.value, effort.value)));
}

/** Model and thinking effort fields for the chosen agent. */
function agentOptionsHtml(agent, info, project = {}, fromLevel = false) {
  if (agent === 'openrouter') return openRouterModelHtml(project.model || '') + openRouterProviderHtml(project.provider_sort);
  if (agent === 'claude') {
    const models = info?.claude?.models ?? state.models?.models ?? [];
    return `<label>Claude model</label><select name="model">${modelOptions(models, project.model || '', true)}</select>`;
  }
  if (agent === 'codex' || agent === 'openai') {
    const codex = info?.[agent];
    const models = codex?.models ?? [];
    const best = codex?.preferredModel ? kimiModelName(codex, codex.preferredModel) : null;
    const current = project.model || '';
    const options = [`<option value="">${agent === 'openai' ? 'OpenAI API' : 'Codex'} default${best ? ` (${esc(best)})` : ''}</option>`]
      .concat(current && !models.some((m) => m.id === current) ? [`<option value="${esc(current)}" selected>${esc(current)}</option>`] : [])
      .concat(models.map((m) => `<option value="${esc(m.id)}" ${m.id === current ? 'selected' : ''}>${esc(m.name)}</option>`));
    return `<div class="row" style="gap:28px;align-items:flex-start">
        <div><label>${agent === 'openai' ? 'OpenAI API' : 'ChatGPT'} model</label><select name="model" data-codex-model data-agent="${agent}">${options.join('')}</select></div>
        <div><label>Reasoning</label><select name="effort" data-codex-effort>${codexEffortOptions(codex, current, project.effort || 'high', fromLevel)}</select></div>
      </div>`;
  }
  if (agent === 'antigravity') {
    const status = info?.antigravity;
    const models = status?.models ?? [];
    const current = project.model || '';
    const preferred = kimiModelName(status, status?.preferredModel);
    const options = [`<option value="">Antigravity default${preferred ? ` (${esc(preferred)})` : ''}</option>`]
      .concat(current && !models.some((m) => m.id === current) ? [`<option value="${esc(current)}" selected>${esc(current)}</option>`] : [])
      .concat(models.map(({ id, name }) => `<option value="${esc(id)}" ${id === current ? 'selected' : ''}>${esc(name)} (${esc(id)})</option>`));
    const selected = project.effort || '';
    const levels = [...(status?.thinkingLevels ?? [])];
    if (selected && !levels.some(({ id }) => id === selected)) levels.push({ id: selected, name: EFFORT_LABELS.antigravity[selected] ?? selected });
    const thinking = levels.length ? `<div><label>Thinking</label><select name="effort">
      <option value="">Antigravity default</option>${levels.map(({ id, name }) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(name)}</option>`).join('')}
    </select></div>` : '';
    return `<div class="row" style="gap:28px;align-items:flex-start"><div><label>Antigravity model</label><select name="model">${options.join('')}</select></div>${thinking}</div>`;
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
        ${kimi && kimi.loggedIn && !kimi.hasK31 ? '<div class="muted small">K3.1 Pro is missing. <a href="#/settings/kimi">Sign in again from Kimi settings</a> to refresh the model list.</div>' : ''}</div>
      <div><label>Thinking</label><select name="effort">${['max', 'high', 'low'].map((e) => `<option value="${e}" ${e === effort ? 'selected' : ''}>${EFFORT_LABELS.kimi[e]}</option>`).join('')}</select></div>
    </div>`;
}

async function renderNewProject() {
  const stale = routeGuard();
  const [templates] = await Promise.all([api('GET', '/api/templates'), loadModels(), settingsWrites?.catch(() => {})]);
  if (stale()) return;
  view.innerHTML = newProjectFormHtml({
    serverMode: state.serverMode,
    settings: state.settings ?? {},
    taskPrompt: templates.task_prompt,
    scheduleHtml: scheduleEditorHtml(null, 'Europe/Istanbul'),
  });
  state.editing = false;
  wireScheduleEditor($('#schedule-box'));
  const form = $('#new-form');
  const msg = $('#folder-msg');
  let folderTouched = false;
  let agentsInfo = null;
  let optionsAgent = null;
  const githubEnabled = $('#github-enabled');
  githubEnabled.addEventListener('change', () => {
    $('#github-fields').hidden = !githubEnabled.checked;
    for (const input of $$('input', $('#github-fields'))) input.disabled = !githubEnabled.checked;
  });

  const showAgentOptions = (choice) => {
    const agent = $('[name=agent]:checked', form)?.value;
    $$('.new-project-agent', form).forEach((card) => card.classList.toggle('selected', $('input', card).checked));
    const budget = $('[data-new-project-budget]', form);
    budget.hidden = !agent || isSubscription(agent);
    if (agent !== optionsAgent) {
      form.budget_usd.value = state.settings?.[agent === 'openrouter' ? 'openrouter_default_budget_usd' : agent === 'openai' ? 'openai_default_budget_usd' : 'default_budget_usd'] ?? 5;
      form.budget_usd.step = agent === 'openrouter' || agent === 'openai' ? '0.01' : '0.1';
      optionsAgent = agent;
    }
    const options = $('#agent-options');
    if (!choice && agent === 'openrouter' && $('[data-openrouter-model]', options)) return;
    options.innerHTML = agent ? agentOptionsHtml(agent, agentsInfo, choice, Boolean(choice?.effort)) : '';
    wireCodexEffort(options, agentsInfo);
    wireOpenRouterModel(options);
  };
  const picker = wireLevelPicker(form, parseTaskLevels(state.settings?.task_levels), {
    getInfo: () => agentsInfo,
    onPick: showAgentOptions,
  });
  $$('[name=agent]', form).forEach((r) => r.addEventListener('change', () => showAgentOptions()));
  const checkingAgents = loadAgents(true).then((info) => {
    if (stale()) return;
    agentsInfo = info ?? {};
    for (const { id: agent } of AGENTS) $(`[data-agent-status=${agent}]`, form).innerHTML = agentStatusHtml(agent, agentsInfo, state.agentsAvailability);
    if (picker.selected()) picker.apply();
    else showAgentOptions();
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
    if (picker.selected()) await checkingAgents;
    if (stale()) return;
    const agent = $('[name=agent]:checked', form)?.value;
    if (!agent) return toast('Choose an agent.', 'error');
    if (form.brief.value.trim().length < 15) return toast('Describe what should be built (a few sentences are enough)', 'error');
    if (form.folder && !(await checkFolderField(form.folder, msg))) return toast('Please fix the folder first', 'error');
    const { schedule, timezone } = readSchedule($('#schedule-box'));
    const submit = $('button[type=submit]', form);
    submit.disabled = true;
    const p = await attempt(() =>
      api('POST', '/api/projects', {
        name: form.name.value.trim(),
        agent,
        task_level: picker.selected() || undefined,
        folder: form.folder?.value.trim(),
        repo: githubEnabled.checked ? form.repo.value.trim() : '',
        base: githubEnabled.checked ? form.base.value.trim() : '',
        brief: form.brief.value,
        task_prompt: form.task_prompt.value,
        model: form.model?.value || '',
        effort: form.effort?.value || undefined,
        provider_sort: form.provider_sort?.value,
        turn_limit: form.turn_limit.value,
        max_minutes: form.max_minutes.value,
        budget_usd: isSubscription(agent) ? undefined : form.budget_usd.value,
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
  // feat/agent-stand-in: while another agent does the work, the settings below are for the project's own agent.
  const own = ownAgent(p);
  const away = onStandIn(p);
  const ownProject = away ? { ...p, agent: own, model: p.home_model, effort: p.home_effort } : p;
  // Subscription agents choose their model when a session starts and have no dollar budget.
  const subscription = away ? isSubscription(own) : p.billing === 'subscription';
  el.innerHTML = `
    <form id="setup-form" class="panel">
      <label>Project name</label>
      <input type="text" name="name" value="${esc(p.name)}" maxlength="200"/>

      <label>Agent</label>
      <div class="hint-box">${agentBadge(own)} <b>${esc(away ? p.home_agent_long ?? agentLabel(own) : p.agent_long)}</b><br/>
        <span class="muted small">This is the project's own agent. If it runs out of usage, another agent can take its new work for a while (<a href="#/settings/task-levels/auto-stand-in">Settings → Task levels</a>).</span></div>
      ${p.run_blocked_reason ? '' : agentOptionsHtml(own, agentsInfo, ownProject)}
      ${away ? `<div class="muted small">These choices apply when ${esc(agentLabel(own))} is back.</div>` : ''}
      ${own === 'claude' && state.models?.error ? `<div class="field-msg bad">Could not load the model list: ${esc(state.models.error)}</div>` : ''}

      ${state.serverMode ? `<label>Project folder on the server</label>
      <div class="mono small">${esc(p.folder)}</div>
      <div class="muted small">The app chose this folder. Open the Files view to browse it.</div>` : `<label>Project folder</label>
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
        ${subscription ? '' : `<div><label>Budget (USD)</label><input type="number" name="budget_usd" min="0" step="${own === 'openrouter' || own === 'openai' ? '0.01' : '0.1'}" value="${esc(p.budget_usd ?? '')}" placeholder="${esc(limitText(own === 'openrouter' ? s.openrouter_default_budget_usd : own === 'openai' ? s.openai_default_budget_usd : s.default_budget_usd))}"/></div>`}
        <div><label>Time limit (minutes)</label><input type="number" name="max_minutes" min="0" value="${esc(p.max_minutes ?? '')}" placeholder="${esc(limitText(s.default_max_minutes))}"/></div>
        <div><label>Fresh session every N runs</label><input type="number" name="fresh_every" min="1" value="${esc(p.fresh_every)}"/></div>
      </div>
      <p class="muted small">Leave a limit empty to use the default from Settings; 0 means no limit.${subscription && !p.run_blocked_reason ? ` ${agentLabel(own)} runs use your subscription, so there is no dollar budget per run. Changing the model or thinking level starts a fresh ${agentLabel(own)} session on the next run.` : ''} A fresh session starts a new conversation; when you are chatting, it waits until three times as many runs, so the agent does not forget the chat.</p>

      <h2>Schedule</h2>
      <label class="inline-choice"><input type="checkbox" name="enabled"${p.run_blocked_reason ? ' disabled' : p.enabled ? ' checked' : ''}/> Run on a schedule</label>
      ${scheduleEditorHtml(p.schedule, p.timezone)}

      ${keepGoingFieldHtml(p, s, { disabled: Boolean(p.run_blocked_reason) })}

      <div class="row" style="margin-top:18px"><button class="primary" type="submit">Save</button></div>
    </form>
    <div class="panel">
      <h3>Delete project</h3>
      ${isMember(state) && Number(p.created_by_user_id) !== Number(state.me.id)
        ? '<p class="muted small">Only an owner of this Subcrew can delete a project someone else made.</p>'
        : `<p class="muted small">Removes the project, its run history and all of its memory from the app. The project folder itself is not touched.</p>
      <button class="danger" id="delete-project">Delete project</button>`}
    </div>`;
  const form = $('#setup-form');
  let savedSchedule = JSON.stringify(readSchedule(form));
  let savedEnabled = form.enabled.checked;
  let savedKeepGoing = form.keep_going.checked;
  // feat/idle-projects: keep going changes also outside this form (Stop, the app switching it off, a new note); the
  // live updates show it here (refreshCurrent), without undoing a change the owner has not saved yet.
  form.syncKeepGoing = (fresh) => {
    if (fresh?.id === p.id) savedKeepGoing = syncKeepGoingField(form, fresh, savedKeepGoing);
  };
  wireCodexEffort(form, agentsInfo);
  wireOpenRouterModel(form);
  wireScheduleEditor($('.schedule-editor', form));
  form.addEventListener('input', () => (state.editing = true));
  form.folder?.addEventListener('change', () => checkFolderField(form.folder, $('#folder-msg')));
  $('#browse-folder')?.addEventListener('click', (e) =>
    browseFolder(form.folder, e.currentTarget, () => {
      if (stale()) return;
      state.editing = true;
      checkFolderField(form.folder, $('#folder-msg', form));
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
    if (moved && !stale()) {
      state.editing = false;
      await refreshProjectHeader();
      if (!stale()) await renderSetupTab(el);
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      name: form.name.value.trim(),
      folder: form.folder?.value.trim(),
      task_prompt: form.task_prompt.value,
      model: form.model?.value ?? ownProject.model,
      provider_sort: form.provider_sort?.value,
      restore_mode: $('[name=restore_mode]:checked', form)?.value || 'zip',
      turn_limit: form.turn_limit.value,
      max_minutes: form.max_minutes.value,
      fresh_every: form.fresh_every.value || 10,
    };
    const schedule = readSchedule(form);
    if (JSON.stringify(schedule) !== savedSchedule) Object.assign(body, schedule);
    if (form.enabled.checked !== savedEnabled) body.enabled = form.enabled.checked;
    if (form.keep_going.checked !== savedKeepGoing) body.keep_going = form.keep_going.checked;
    if (form.budget_usd) body.budget_usd = form.budget_usd.value;
    if (form.effort) body.effort = form.effort.value;
    if (await attempt(() => api('PUT', `/api/projects/${p.id}`, body), 'Saved') && !stale()) {
      savedSchedule = JSON.stringify(schedule);
      if ('enabled' in body) savedEnabled = body.enabled;
      if ('keep_going' in body) savedKeepGoing = body.keep_going;
      state.editing = false;
      await refreshProjectHeader();
      // What the app has now: turned on, keep going may already say why it waits.
      if (!stale()) form.syncKeepGoing(state.project);
    }
  });
  $('#delete-project')?.addEventListener('click', async () => {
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
    <p class="muted small" style="margin-top:18px">Claude has spent ${fmtCost(state.monthCost)} of its ${fmtCost(state.settings?.monthly_cap_usd)} monthly cap. OpenRouter has spent ${fmtCost(state.openRouterMonthCost)} of its ${fmtCost(state.settings?.openrouter_monthly_cap_usd)} monthly cap. OpenAI API has spent about ${fmtCost(state.openAiMonthCost)} of its ${fmtCost(state.settings?.openai_monthly_cap_usd)} monthly cap.</p>`;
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
      : (p.agent === 'openrouter' ? state.openRouterBudgetPaused : p.agent === 'openai' ? state.openAiBudgetPaused : p.agent === 'claude' && state.budgetPaused) ? ' · held by the monthly budget cap' : ''
    : '';
  // feat/agent-stand-in: " · runs on Kimi while ChatGPT is out" or " · waiting: ChatGPT is out of usage until …".
  const standIn = p.enabled ? scheduleAvailabilityNote(p, state.agentsAvailability, state.settings) : '';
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
        <div class="task-when">${icon('clock', 14)} ${esc(p.schedule_text)}${when}${esc(standIn)}</div>
        <div class="task-last">${[last, month].filter(Boolean).join(' · ')}</div>
        ${p.run_blocked_reason ? `<div class="task-note bad">${esc(p.run_blocked_reason)}</div>` : ''}
        ${p.paused_reason && !p.enabled ? `<div class="task-note">${esc(p.paused_reason)}</div>` : ''}
        ${p.folder_exists ? '' : '<div class="task-note bad">The project folder was not found on this computer.</div>'}
      </div>
      ${p.run_blocked_reason ? '' : `<div class="task-actions">
        <label class="switch" title="${p.enabled ? 'The schedule is on' : 'The schedule is off'}"><input type="checkbox" data-enabled="${p.id}" ${p.enabled ? 'checked' : ''}/><span class="slider"></span><span class="switch-label">${p.enabled ? 'On' : 'Off'}</span></label>
        <button data-edit="${p.id}">Change schedule</button>
        <button data-run="${p.id}" ${p.active_run_id ? 'disabled title="A session is running"' : ''}>${icon('play', 12)} Run now</button>
      </div>`}
    </div>`;
}

function editScheduleModal(p) {
  if (!p) return;
  modal(
    `<h2>When should ${esc(agentLabel(p.agent))} work on ${esc(p.name)}?</h2>
     <div id="schedule-box">${scheduleEditorHtml(p.schedule, p.timezone)}</div>
     <p class="muted small">${state.serverMode ? 'The server runs day and night, so scheduled sessions happen even when nobody has the app open.' : 'Scheduled sessions only happen while this app is running. Use <a href="#/settings/general/catch-up">Catch up missed runs</a> to run once at startup if a run was missed.'}</p>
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

// ---- Runs tab: every session, newest first

const runDetails = (r, id) => projectTabHref(r, 'runs', id);

function runCardHtml(r, p, how, href) {
  const agent = r.agent ?? p.agent;
  const facts = [
    r.duration_ms != null ? `<span>Duration ${esc(fmtDuration(r.duration_ms))}</span>` : '',
    r.queue_wait_ms != null ? `<span>Waited ${esc(runWaited(r))}</span>` : '',
    r.tool_ms != null ? `<span>Tools ${esc(runTools(r))}</span>` : '',
    r.turns != null ? `<span>Steps ${esc(r.turns)}</span>` : '',
    r.status !== 'skipped' && (isSubscription(agent) || r.cost_usd != null) ? `<span>Cost ${esc(runCost(agent, r.cost_usd))}</span>` : '',
    r.changed_count != null ? `<span>Files changed ${esc(r.changed_count)}</span>` : '',
  ].filter(Boolean).join('');
  const content = `
    <div class="run-card-top"><span class="run-card-started">${esc(fmtTime(r.started_at))}</span>${statusChip(r.status)}</div>
    <div class="run-card-details"><span>${agentBadge(agent)}</span><span>${how[r.trigger] ?? esc(r.trigger)}</span><span>Started by ${esc(r.started_by_label ?? 'Not recorded')}</span>${facts ? `<span class="run-card-facts">${facts}</span>` : ''}</div>
    ${r.status === 'skipped' && r.error ? `<div class="run-card-error muted small">${esc(r.error.replace(/^skipped: /, ''))}</div>` : ''}`;
  return `<a class="run-card clickable" href="${href}" data-run="${r.id}">${content}</a>`;
}

async function renderRunsTab(el) {
  const stale = routeGuard();
  const p = state.project;
  const route = state.route;
  const runs = await api('GET', `/api/projects/${p.id}/runs`);
  if (stale()) return;
  if (!runs.length) {
    el.innerHTML = `<div class="empty panel"><h2>No sessions yet</h2><p>Send a message in the Chat tab, press <b>Run now</b>, or wait for the schedule.</p></div>`;
    return;
  }
  const how = { schedule: 'Schedule', chat: 'Chat', manual: 'Run now', continue: 'Keep going' };
  el.innerHTML = `
    <table class="runs-table">
      <thead><tr><th>#</th><th>Agent</th><th>Started</th><th>Started by</th><th>Status</th><th>Duration</th><th title="Time the message waited in the queue">Waited</th><th title="Time spent in commands, edits and other tools">Tools</th><th>Steps</th><th>Cost</th><th>Files changed</th></tr></thead>
      <tbody>${runs
        .map(
          (r) => `<tr class="clickable" data-run="${r.id}" tabindex="0" role="link">
            <td>${r.id}</td><td class="run-agent">${agentIcon(r.agent ?? p.agent, { label: false })}</td><td>${esc(fmtTime(r.started_at))}</td><td>${esc(r.started_by_label ?? 'Not recorded')}</td>
            <td>${statusChip(r.status)}${r.status === 'skipped' && r.error ? `<div class="muted small">${esc(r.error.replace(/^skipped: /, ''))}</div>` : ''}</td>
            <td>${fmtDuration(r.duration_ms)}</td><td>${runWaited(r)}</td><td>${runTools(r)}</td><td>${r.turns ?? '—'}</td><td>${r.status === 'skipped' ? '—' : runCost(r.agent ?? p.agent, r.cost_usd)}</td><td>${r.changed_count ?? '—'}</td></tr>`
        )
        .join('')}</tbody>
    </table>
    <div class="runs-cards">${runs.map((r) => runCardHtml(r, p, how, runDetails(route, r.id))).join('')}</div>`;
  $$('tr[data-run]', el).forEach((tr) => {
    const open = () => (location.hash = runDetails(route, tr.dataset.run));
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', (e) => {
      if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      open();
    });
  });
}

async function renderRunLog(el, route, stale) {
  const run = await api('GET', `/api/runs/${route.run}`);
  if (stale()) return;
  if (run.project_id !== route.id) throw new Error('This session was not found in the project.');
  const steps = stepTimesOf(run);
  el.innerHTML = `
    <a class="run-log-back" href="${projectTabHref(route, 'runs')}">${icon('chevron', 14)} All sessions</a>
    <div class="spread"><h2>Session #${run.id}</h2><span data-run-status>${statusChip(run.status)}</span></div>
    <p class="muted small">${esc(fmtTime(run.started_at))} · ${esc(run.started_by_label ?? 'Not recorded')}</p>
    ${run.conversation_id && String(run.conversation_id) !== route.chat
      ? `<a href="#/project/${route.id}/chat/${run.conversation_id}/run/${run.id}">Open this session’s chat</a>` : ''}
    ${run.error ? `<p class="field-msg bad">${esc(run.error)}</p>` : ''}
    ${runTimingHtml(run)}
    <ol class="run-log" data-run-log="${run.id}">${run.logs.map((e) => runLogLineHtml(e, steps.get(Number(e.seq)))).join('')}</ol>
    ${run.logs.length ? '' : '<p class="muted" data-no-log>No log entries yet.</p>'}`;
}

// ---- Memory tab

const STANDARD_PATHS = ['/memories/brief.md', '/memories/plan.md', '/memories/progress.md', '/memories/decisions.md'];

async function loadMemory() {
  const stale = routeGuard();
  const entries = await api('GET', `/api/projects/${state.project.id}/memory`);
  if (stale()) return false;
  state.memory = Object.fromEntries(entries.map((e) => [e.path, e]));
  return true;
}

async function renderMemoryTab(el) {
  const section = state.route.sub || 'brief';
  state.memorySection = section;
  if (!await loadMemory()) return;
  el.innerHTML = `
    <div class="memory-layout">
      <nav class="subnav" aria-label="Memory sections">${MEMORY_SECTIONS.map(([k, l]) => `<a href="${projectTabHref(state.route, 'memory', k)}"${section === k ? ' class="active" aria-current="page"' : ''}>${l}</a>`).join('')}</nav>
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
    if (saved && box.isConnected) {
      state.editing = false;
      if (await loadMemory()) onSaved ? onSaved() : renderMemorySection();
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
      if (ok && box.isConnected) {
        state.editing = false;
        if (await loadMemory()) renderMemorySection();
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
    <div class="memory-layout notes-layout">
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
      if (await attempt(() => api('POST', `/api/projects/${state.project.id}/memory/delete`, { path: entry.path }), 'Deleted') && box.isConnected) {
        if (await loadMemory()) renderNotes(box);
      }
    });
  }
}

function openMemoryPath(p) {
  const map = { '/memories/brief.md': 'brief', '/memories/plan.md': 'plan', '/memories/progress.md': 'progress' };
  if (map[p]) {
    location.hash = projectTabHref(state.route, 'memory', map[p]);
    return;
  }
  state.memorySection = 'notes';
  state.route.sub = 'notes';
  history.replaceState(null, '', projectTabHref(state.route, 'memory', 'notes'));
  currentHash = location.hash;
  $$('.memory-layout > .subnav a').forEach((a) => {
    const active = a.hash === location.hash;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  renderNotes($('#memory-content'), p);
}

function renderSearch(box) {
  box.innerHTML = `
    <h2 style="margin-top:0">Search memory</h2>
    <div class="row"><input type="text" id="mem-q" placeholder="Search words…" style="flex:1"/><button class="primary" id="mem-search">Search</button></div>
    <ul class="search-results" id="mem-results" style="margin-top:16px"></ul>`;
  const run = async () => {
    const q = $('#mem-q', box).value.trim();
    if (!q) return;
    const results = await attempt(() => api('GET', `/api/projects/${state.project.id}/memory/search?q=${encodeURIComponent(q)}`));
    const list = $('#mem-results', box);
    if (!results || !list?.isConnected) return;
    list.innerHTML = results.length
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
      if (box.isConnected) renderSession(box);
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
  const stale = routeGuard();
  const pid = state.project.id;
  const versions = await attempt(() => api('GET', `/api/projects/${pid}/memory/history?path=${encodeURIComponent(entryPath)}`));
  if (!versions || stale()) return;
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

let settingsNav;
let settingsWrites;

function saveSetting(method, url, body) {
  const key = Object.keys(body)[0];
  const save = async () => {
    const updated = await api(method, url, body);
    stateRequest++;
    state.settings[key] = updated[key];
    return updated;
  };
  const write = settingsWrites ? settingsWrites.then(save, save) : save();
  settingsWrites = write;
  const finished = () => { if (settingsWrites === write) settingsWrites = null; };
  write.then(finished, finished);
  return write;
}

async function renderSettings(route, focus) {
  const stale = routeGuard();
  if (settingsWrites) await settingsWrites.catch(() => {});
  if (!state.settings) await refreshState();
  if (stale()) return;
  const { page, row } = route;
  const refresh = () => refreshState().catch(() => {});
  const refreshModels = async (root) => {
    const models = await loadModels();
    if (!root.isConnected) return;
    const select = $('#default_model', root);
    const current = select.value;
    select.innerHTML = modelOptions(models, current, false);
    $('[data-model-error]', root).textContent = state.models?.error ? `Could not load the model list: ${state.models.error}` : '';
  };
  const context = {
    ...state,
    port: location.port || 4280,
    modelOptions: modelOptions(state.models?.models ?? [], state.settings.default_model, false),
    loadAgent, loadTaskAgents: () => loadAgents(false, { recheck: true }), browseFolder, refreshSidebar, refresh, saveSetting,
    // feat/agent-stand-in: the latest availability, for parts of the page that redraw after /api/state changes.
    getAvailability: () => state.agentsAvailability,
    onSave() {
      renderBanner();
      if (root.isConnected) updateSpending(root, page, state);
      refresh();
    },
    async onClaudeKeyChanged(root) {
      state.models = null;
      allAgentsLoaded = false;
      await refresh();
      if (root.isConnected) await refreshModels(root);
    },
    onOpenRouterKeyChanged() {
      allAgentsLoaded = false;
      return refresh();
    },
    onOpenAiKeyChanged() {
      allAgentsLoaded = false;
      return refresh();
    },
    onStatus: renderBanner,
    async onRoleChanged() {
      await refreshState().catch(() => {});
      location.hash = `#/settings/${firstSettingsPage(state)}`;
    },
    onRows() {
      if (!revealed && row && root.isConnected) revealed = revealSetting(root, row);
    },
    async shutdown() {
      if (!await confirmModal('Shut down the app?', 'Active runs and schedules stop until you start the app again.', 'Shut down')) return;
      state.shutdownRequested = true;
      await api('POST', '/api/shutdown').catch(() => {});
      if (!stale()) root.innerHTML = '<h1>The app has been shut down</h1><p>To start it again, double-click the Claude Agent Runner desktop icon or start.bat.</p>';
    },
  };
  view.innerHTML = settingsPageHtml(page, context);
  view.scrollTop = 0;
  const root = $('.settings-page', view);
  let revealed = row && revealSetting(root, row);
  if (focus && !revealed) {
    if (route.index && matchMedia('(max-width: 760px)').matches) $('#settings-heading').focus();
    else $('h1', root).focus({ preventScroll: true });
  }
  wireSettingsPage(root, page, context);
  if (page === 'claude') refreshModels(root);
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
        const p = await api('GET', `/api/projects/${r.id}`);
        if (state.route !== r) return;
        state.project = p;
        renderProjectHeader();
        chatProjectUpdated(state.project);
        const content = r.panel ? panelContent : $('#tab-content', view);
        const tab = currentProjectTab(r);
        // feat/idle-projects: the Setup tab's keep going follows the app, also while other fields are being edited.
        if (tab === 'setup') $('#setup-form')?.syncKeepGoing?.(p);
        if (!content || state.editing) return;
        if (tab === 'runs' && !r.run) await renderRunsTab(content);
        else if (tab === 'memory' && before?.active_run_id && !state.project.active_run_id) await renderMemoryTab(content);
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
    if (!state.editing) {
      clearProjectChat();
      router();
    }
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
  if (ev.type === 'log') {
    chatOnLog(ev.data);
    const log = $(`[data-run-log="${Number(ev.data.runId)}"]`);
    if (log && Number(log.lastElementChild?.dataset.seq ?? 0) < ev.data.seq) {
      log.insertAdjacentHTML('beforeend', runLogLineHtml(ev.data));
      $('[data-no-log]', log.parentElement)?.remove();
    }
  } else if (ev.type === 'step') {
    chatOnStep(ev.data); // feat/activity-log
  } else if (ev.type === 'run-updated') {
    chatOnRunUpdated(ev.data);
    const log = $(`[data-run-log="${Number(ev.data.runId)}"]`);
    if (log) $('[data-run-status]', log.parentElement).innerHTML = statusChip(ev.data.status);
    // feat/agent-credits: a finished session changes what its agent has left.
    if (ev.data.status !== 'running') creditsAt = 0;
    refreshCurrent();
  } else if (['projects-changed', 'budget-paused', 'chat-queued', 'project-idle'].includes(ev.type)) {
    // feat/idle-projects: 'project-idle': a project has nothing left to do (the sidebar shows it).
    if (ev.type === 'chat-queued') chatOnQueue(ev.data);
    refreshCurrent();
  } else if (ev.type === 'agents-changed') {
    // feat/agent-stand-in: an agent ran out or came back; check the agents again and redraw.
    allAgentsLoaded = false;
    state.agentsCheckedAt = 0;
    creditsAt = 0;
    refreshCurrent();
  } else if (ev.type === 'sidebar-changed') {
    // Another page changed the order; this page already shows its own changes.
    if (ev.data?.by !== PAGE_ID) refreshSidebarSoon();
  } else if (ev.type === 'memory-changed' && state.route && currentProjectTab(state.route) === 'memory' && !state.editing) {
    loadMemory().then((loaded) => { if (loaded && !state.editing) renderMemorySection(); }).catch(() => {});
  }
}

mountVoiceAssistant({
  async onChange() {
    await refreshState();
    await refreshSidebar();
    if (!state.editing) await router();
  },
  onNavigate(hash) {
    if (location.hash === hash) router();
    else location.hash = hash;
  },
});

window.addEventListener('hashchange', router);
// A page the browser brings back from its back/forward cache has left the shared live updates: load it afresh.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
window.addEventListener('beforeunload', (e) => {
  if (state.editing) e.preventDefault();
});
// ---------------- shell controls ----------------

const narrowWindow = matchMedia('(max-width: 900px)');
const sidebarElement = $('#sidebar');
const showSidebarButton = $('#side-open');
const hideSidebarButton = $('#side-close');
let drawerOpen = false;

function syncSidebar() {
  const settings = state.route?.name === 'settings';
  const narrow = narrowWindow.matches;
  const desktopHidden = sidebarPreferences.has('hideSidebar');
  const overlay = !settings && narrow && drawerOpen;
  const sheet = !projectPanel.hidden && panelPhone.matches;
  sidebarElement.hidden = settings || (!narrow && desktopHidden);
  sidebarElement.inert = sheet || (narrow && !overlay);
  if (overlay) {
    sidebarElement.setAttribute('role', 'dialog');
    sidebarElement.setAttribute('aria-modal', 'true');
  } else {
    sidebarElement.removeAttribute('role');
    sidebarElement.removeAttribute('aria-modal');
  }
  document.body.classList.toggle('side-hidden', !settings && !narrow && desktopHidden);
  document.body.classList.toggle('side-open', overlay);
  $('.main').inert = overlay;
  for (const element of [view, $('#app-topbar'), $('#banner'), $('#project-notices')]) element.inert = sheet;
  if (sheet) {
    projectPanel.setAttribute('role', 'dialog');
    projectPanel.setAttribute('aria-modal', 'true');
  } else {
    projectPanel.removeAttribute('role');
    projectPanel.removeAttribute('aria-modal');
  }
  showSidebarButton.hidden = settings || (!narrow && !desktopHidden);
  showSidebarButton.setAttribute('aria-expanded', String(overlay));
  const label = narrow ? 'Open sidebar' : 'Show sidebar';
  showSidebarButton.setAttribute('aria-label', label);
  showSidebarButton.title = label;
  const glyph = narrow ? 'menu' : 'sidebar';
  if (showSidebarButton.dataset.icon !== glyph) {
    showSidebarButton.dataset.icon = glyph;
    showSidebarButton.innerHTML = icon(glyph);
  }
  $('#app-topbar').hidden = settings || (showSidebarButton.hidden && $('#project-header').hidden);
}

function closeDrawer() {
  if (!drawerOpen) return false;
  drawerOpen = false;
  return true;
}

function hideSidebar() {
  closeMenu();
  if (narrowWindow.matches) closeDrawer();
  else setSidebarPreference('hideSidebar', true);
  syncSidebar();
  showSidebarButton.focus({ preventScroll: true });
}

showSidebarButton.addEventListener('click', () => {
  if (narrowWindow.matches) drawerOpen = true;
  else setSidebarPreference('hideSidebar', false);
  syncSidebar();
  hideSidebarButton.focus({ preventScroll: true });
});
hideSidebarButton.addEventListener('click', hideSidebar);
$('#side-backdrop').addEventListener('click', hideSidebar);
sidebarElement.addEventListener('click', (e) => {
  const link = e.target.closest('a[href^="#"]');
  if (drawerOpen && link?.hash === location.hash && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) hideSidebar();
});
narrowWindow.addEventListener('change', () => {
  const hadFocus = sidebarElement.contains(document.activeElement) || document.activeElement === showSidebarButton;
  closeDrawer();
  syncSidebar();
  if (hadFocus) (showSidebarButton.hidden ? hideSidebarButton : showSidebarButton).focus({ preventScroll: true });
});
panelPhone.addEventListener('change', () => {
  syncSidebar();
  if (panelPhone.matches && !projectPanel.hidden && !projectPanel.contains(document.activeElement)) panelClose.focus();
});

$('#side-account').addEventListener('click', (e) => {
  const items = [
    { label: 'Settings', icon: 'settings', run: () => { location.hash = '#/settings'; } },
    ...(settingsAvailable(SETTINGS_PAGES.help, state) ? [{ label: 'Help', icon: 'help', run: () => { location.hash = '#/settings/help'; } }] : []),
  ];
  if (state.serverMode) items.push({ label: 'Sign out', icon: 'sign-out', run: async () => {
    // Removes the unsent messages this browser keeps around ending the sign-in; its other tabs start again (js/drafts.js).
    await signOutClearingDrafts(() => fetch('/api/logout', { method: 'POST' }));
    location.href = '/login';
  } });
  openMenu(e.currentTarget, items, { above: true, align: 'left', onClose: menuClosed });
});

const search = searchDialog($('#search-dialog'), {
  beforeOpen() {
    const element = document.activeElement;
    const selector = $('#side-projects').contains(element) ? focusTarget(element) : null;
    closeMenu();
    return { element, selector };
  },
  restoreFocus(previous) {
    const element = previous?.selector ? $(previous.selector, sidebarElement) : previous?.element;
    if (element?.getClientRects().length && !element.closest('[inert]')) element.focus({ preventScroll: true });
    else if (!showSidebarButton.hidden && !showSidebarButton.closest('[inert]')) showSidebarButton.focus({ preventScroll: true });
    else $('#search-open').focus({ preventScroll: true });
  },
});
$('#search-open').addEventListener('click', () => search.open());

window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || $('#modal-root').children.length) return;
  if (!projectPanel.hidden && !menuOpen() && !search.isOpen()) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeProjectPanel();
      return;
    }
    if (panelPhone.matches && e.key === 'Tab') {
      const items = $$('a[href], button, input, textarea, select, summary, [tabindex]', projectPanel)
        .filter((el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length);
      if (e.shiftKey ? document.activeElement === items[0] : document.activeElement === items.at(-1)) {
        e.preventDefault();
        (e.shiftKey ? items.at(-1) : items[0])?.focus();
      }
    }
  }
  const command = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k';
  if (state.route?.name === 'settings') {
    if (command) {
      e.preventDefault();
      const input = $('#settings-search');
      if (input?.getClientRects().length) input.focus();
      else location.hash = '#/settings';
    }
    return;
  }
  const typing = e.target.isContentEditable || e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (command || (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing)) {
    e.preventDefault();
    search.open();
  } else if (drawerOpen && !menuOpen() && !search.isOpen()) {
    if (e.key === 'Escape') {
      e.preventDefault();
      hideSidebar();
    } else if (e.key === 'Tab') {
      const items = $$('a[href], button:not([disabled])', sidebarElement).filter((el) => el.getClientRects().length > 0);
      const first = items[0];
      const last = items.at(-1);
      if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
  }
});

(async function init() {
  syncSidebar();
  await refreshState().catch(() => {});
  await refreshSidebar().catch(() => {});
  connectEvents();
  router();
})();
