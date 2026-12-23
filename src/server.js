import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import yazl from 'yazl';
import { SERVER_MODE, PUBLIC_URL, PUBLIC_HOST, LISTEN_HOST, isLoopback } from './serverMode.js';
import { agentLinkRequest, imagePath, imageVersion, mountAuth, mountGuestLimits, mountGuestLoginSettings, mountResourceAuth, mountAccessTokenSettings, ensureOwner, createSession, personInfo, requireBrowser, sessionOf, sessionCookie, userById } from './auth.js';
import { mountMemberLimits } from './memberLimits.js';
import { mountAccountRoutes } from './accountRoutes.js';
import { mountSignInPages } from './signinPages.js';
import { mountSignInSettings } from './signinSettings.js';
import { mountSignInProviders } from './signinProviders.js';
import { mountOAuth } from './oauth.js';
import { revokeAllOAuthGrants } from './oauthStore.js';
import { acceptsHost, acceptsOrigin, normalizeWebAddress, webOrigin } from './webAddress.js';
import { APP_ROOT, DATA_DIR, LOG_DIR, RUNTIME_INFO, PROJECTS_DIR, appVersion, samePath, isInside } from './paths.js';
import { db, backupDatabaseIfDue, transaction } from './db.js';
import { attributionFields, attributionText, requestAttribution, COMPUTER_ATTRIBUTION } from './attribution.js';
import { bus, emit } from './events.js';
import { githubTokenStatus, forgetGitHubAccount, cloneGitHubProject, prepareGitHubUndo, saveToGitHub, publishGitHubProject } from './github.js';
import { hideAgentLinkKey, redact } from './redact.js';
import { getSetting, setSetting, saveClaudeChoice, migrateSonnetDefault, pausedSince, publicSettings, DEFAULTS, SIGN_IN_SETTINGS } from './settings.js';
import { acceptsAntigravityEffort, paidAgentStatus, validateTaskLevels } from './taskLevels.js';
import { importKeyFile } from './keyfile.js';
import { writeShareCopy, applyCopySettings, SHARE_FILE_NAME } from './shareCopy.js';
import { backupInfo, makeBackup, importBackup, backupFileName, cleanUpAfterRestore } from './backup.js';
import { listProjects, setProjectOrder, getProject, createProject, updateProject, deleteProject, deletableFolder, setProjectFields, monthCost, openRouterMonthCost, openAiMonthCost, budgetPaused, effectiveLimits, AGENTS, EFFORTS, OPENROUTER_PROVIDER_SORTS, isSubscription, MAX_NAME_LENGTH, projectAgent, projectRunBlock } from './projects.js';
import { searchAll } from './search.js';
import { usageReport } from './usage.js';
import { overview } from './overview.js';
// feat/activity-log: the daily history and the activity report.
import { activityReport, activityQuery, catchUpDays, snapshotRecentDays } from './dailyStats.js';
import { accountDetails, accountsFor, addAccount, getAccount, isAccountAgent, mainLoginCommand, orderAccounts, removeAccount, subscriptionStatus } from './accounts.js';
import { startLogin, loginState, sendLoginCode, cancelLogin, dropAccountLogin, stopLogins } from './loginSessions.js';
import { listFolders, getFolder, createFolder, renameFolder, deleteFolder, setFolderOrder } from './sidebarFolders.js';
import { codexCommand, codexHome, invalidateCodexStatus, codexSetupScript, openAiStatus, invalidateOpenAiStatus, codexLoginWithApiKey, removeOpenAiLogin } from './agents/codexInfo.js';
import { antigravityHome } from './agents/antigravityInfo.js';
import { checkOpenRouterKey, listOpenRouterModels, OPENROUTER_NO_KEY } from './openrouterApi.js';
import { checkOpenAiKey, OPENAI_NO_KEY } from './openaiApi.js';
// feat/agent-stand-in: which agent takes a project's work while its own is out of usage or credit.
import { availabilityFacts, planWithReadyAgent, turnAgentBackOn, runAvailabilityTick, startAvailabilityWatcher, standInText, STAND_IN_AGENTS } from './availability.js';
import { mountMemoryMcp, setServerPort } from './mcpHttp.js';
import { mountControlMcp } from './controlMcp.js';
import { pictureSettingsChanged, startPictures, shutdownPictures } from './pictureQueue.js';
import { mountPublicApi } from './publicApi.js';
import { loadCredits } from './credits.js';
import { mountVoice } from './voice.js';
import {
  listEntries, getEntry, memoryStore, searchMemory, entryHistory, historyVersion, ensureStandardEntries,
  exportMemory, importMemory, normalizePath, MemoryError,
} from './memory.js';
import {
  startRun, stopRun, stopAllRuns, activeRunId, activeConversationId, projectFolderBusy, withIdleProject, recoverInterruptedRuns, drainQueues, freshSessionReason,
  sendMessage, queuedMessages, clearQueue, removeQueued, releaseQueued, MAX_MESSAGE_LENGTH,
} from './runner.js';
// feat/agent-stand-in: the availability watcher lets messages go that waited for an agent, and gives idle projects
// back to their own agent.
import { releaseWaitingForAgent, swapHomeIfIdle } from './runner.js';
// feat/idle-projects: since when a project has had nothing to do, and why; "keep going" continues its plan by itself.
import { idleFacts, idleProjects } from './idle.js';
import { startKeepGoing, sweepSoon as keepGoingSoon, keepGoingOff, KEEP_GOING_NOTES } from './keepGoing.js';
import {
  listConversations, setConversationOrder, conversationRuns, conversationTitle, getConversation, updateConversation, setConversationDeleted,
} from './conversations.js';
import { startScheduler, refreshSchedule, removeSchedule, previewSchedule, nextRunFor, describeSchedule, scheduleToCron } from './scheduler.js';
import { isGitRepo, restoreFolder, restorePointAvailable, removeRestorePoints, listFiles } from './restorePoints.js';
import { inspectProjectFiles } from './projectFiles.js';
import { testKey, listModels, newestSonnet } from './anthropicApi.js';
import { setStartWithWindows, syncStartWithWindows, startWithWindowsHere } from './autostart.js';
import { trayStatus } from './status.js';
import { initTray, startTray, trayAvailable, trayCheckedIn, trayShuttingDown } from './tray.js';
import { BRIEF_TEMPLATE, DEFAULT_TASK_PROMPT, buildBrief } from './templates.js';
import {
  pickFolder, openPath, showInFolder, diagnostics, documentsDir, desktopDir, uniqueFolder, moveFolder, openPowerShellWindow,
} from './system.js';
import { kimiCommand, invalidateKimiStatus, kimiSetupScript } from './agents/kimiInfo.js';
// feat/activity-log: when the app started, stopped or was asleep.
import { recordAppStart, recordAppStop, runStepTimes } from './activity.js';

const EXIT_ALREADY_RUNNING = 3;
const EXIT_RESTART = 75;
const args = process.argv.slice(2);

process.on('uncaughtException', (err) => console.error('Unexpected error (the app keeps running):', err));
process.on('unhandledRejection', (err) => console.error('Unexpected error (the app keeps running):', err));

export const app = express();
app.disable('x-powered-by');

// Node's own time limit for receiving a whole request is off (`requestTimeout = 0` in listen()), because restoring a
// large backup is one upload that can take much longer. Every other request with a body still has to arrive completely
// within those 5 minutes, also before sign-in, so that nobody can hold connections open by sending a byte now and then.
// The backup upload lifts it once it is signed in and on its way (src/backup.js ends one that stops arriving).
// RUNNER_BODY_TIME_LIMIT_SECONDS changes it (the tests use a short one).
const bodyTimeLimitMs = () => (Number(process.env.RUNNER_BODY_TIME_LIMIT_SECONDS) || 300) * 1000;
const bodyTimeLimits = new WeakMap();
app.use((req, res, next) => {
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
  if (hasBody && !req.complete) {
    const timer = setTimeout(() => req.destroy(), bodyTimeLimitMs());
    const lift = () => clearTimeout(timer);
    // The body has arrived, or the connection is gone. A body that no route reads is still received (and timed) to its end.
    req.once('end', lift);
    req.once('close', lift);
    bodyTimeLimits.set(req, lift);
  }
  next();
});
const liftBodyTimeLimit = (req) => bodyTimeLimits.get(req)?.();

// On a computer only its own browser, on pages served by this app, may use it (protects against other websites poking
// at localhost). The web version also answers its public address, behind the server's HTTPS proxy.
if (SERVER_MODE) app.set('trust proxy', 'loopback, linklocal, uniquelocal');
app.use((req, res, next) => {
  const host = String(req.hostname ?? '').toLowerCase();
  if (!acceptsHost(host)) return res.status(403).send('Forbidden');
  next();
});
app.get('/flow-helper/install.ps1', (req, res) => {
  res.type('text/plain').set('Cache-Control', 'no-store').sendFile(path.join(APP_ROOT, 'flow-helper', 'install.ps1'));
});
app.use('/api/v1/images/workers', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(agentLinkRequest);
app.use('/api', (req, res, next) => {
  const origin = req.get('origin');
  if (origin && !acceptsOrigin(origin)) return res.status(403).json(imagePath(req.originalUrl)
    ? { ...imageVersion, error: 'forbidden', message: 'Forbidden origin.' } : { error: 'Forbidden' });
  next();
});
mountOAuth(app);
const appJson = express.json({ limit: '5mb' });
const projectJson = express.json({ limit: '5mb', reviver: hideAgentLinkKey });
app.use((req, res, next) => {
  if (imagePath(req.path)) return next();
  const parse = /^\/api\/(?:mcp|projects)(?:\/|$)/i.test(req.path) ? projectJson : appJson;
  parse(req, res, next);
});
app.use((err, req, res, next) => {
  if (req.viaAgentLink || err.body?.includes?.('arc_link_')) return res.status(err.status === 413 ? 413 : 400).json({ error: 'Invalid request.' });
  if (!/^\/api\/agents\/[^/]+\/accounts\/[^/]+\/login\/code\/?$/i.test(req.path)) return next(err);
  // The JSON parser's default error can include the submitted authorization code.
  res.set('Cache-Control', 'no-store').status(err.status === 413 ? 413 : 400).json({ error: 'Could not read the authorization code.' });
});
mountResourceAuth(app);
// Guest and Member permissions are checked before the ordinary application routes.
if (SERVER_MODE) {
  mountGuestLimits(app);
  mountMemberLimits(app);
}
mountAccessTokenSettings(app);
if (SERVER_MODE) mountGuestLoginSettings(app);
// The web version protects the app, adds the account routes and serves the public sign-in and account pages.
if (SERVER_MODE) {
  mountAuth(app);
  mountAccountRoutes(app);
  mountSignInPages(app);
  // Sign-in and accounts, part 4: GitHub and Google sign-in, and the owner's page for them and for email.
  mountSignInProviders(app);
  mountSignInSettings(app);
} else app.get(['/', '/index.html'], (req, res, next) => {
  // The desktop app already trusts its local browser without a password. Give that browser a session
  // to own its agent sign-ins, without changing how the rest of the desktop API is accessed.
  if (isLoopback(req.socket.remoteAddress) && !req.headers.authorization && !sessionOf(req)) {
    res.set('Set-Cookie', sessionCookie(createSession(req), req));
  }
  next();
});

const wrap = (fn) => async (req, res) => {
  try {
    const result = await fn(req, res);
    if (!res.headersSent) res.json(result ?? { ok: true });
  } catch (err) {
    const status = err.status ?? (err instanceof MemoryError ? 400 : 500);
    const message = redact(err.message);
    if (status === 500) console.error(redact(err.stack ?? message));
    if (!res.headersSent) res.status(status).json({ error: message });
  }
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Features that act on the computer the app runs on (folders, windows) are not part of the web version. */
function desktopOnly() {
  if (SERVER_MODE) throw httpError(400, 'This is not available in the web version of the app.');
}

function requireProject(id) {
  const project = getProject(id);
  if (!project) throw httpError(404, 'Project not found');
  return project;
}

function requireConversation(projectId, conversationId) {
  const conversation = getConversation(projectId, conversationId);
  if (!conversation) throw httpError(404, 'This conversation was not found.');
  return conversation;
}

function parseJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

function runRow(r) {
  if (!r) return null;
  const changed = parseJson(r.changed_files, null);
  const restoreRef = parseJson(r.restore_ref, null);
  const branchIsCurrent = !r.github_branch || db.prepare('SELECT github_branch FROM conversation_meta WHERE conversation_id = ?')
    .get(r.conversation_id)?.github_branch === r.github_branch;
  return {
    ...r,
    github: parseJson(r.github, null),
    started_by_label: attributionText(r),
    changed_files: changed,
    changed_count: changed ? changed.added.length + changed.changed.length + changed.removed.length : null,
    memory_written: parseJson(r.memory_written, []),
    restore_ref: restoreRef ? { type: restoreRef.type, commit: restoreRef.commit, warning: restoreRef.warning, files: restoreRef.files } : null,
    restore_available: branchIsCurrent && restorePointAvailable(restoreRef),
  };
}

function currentPullRequest(project) {
  const { id, github_repo: repo, conversation_id: chat } = project;
  if (!chat || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) return null;
  const meta = db.prepare('SELECT github_branch, github_pr, deleted_at FROM conversation_meta WHERE project_id = ? AND conversation_id = ?').get(id, chat);
  if (meta?.deleted_at) return null;
  const saved = parseJson(meta?.github_pr, null);
  const reports = db.prepare(`
    SELECT github FROM runs WHERE project_id = ? AND conversation_id = ? AND github IS NOT NULL
      AND (? IS NULL OR github_branch = ?) ORDER BY id DESC
  `).iterate(id, chat, meta?.github_branch ?? null, meta?.github_branch ?? null);
  let pr = saved;
  for (const report of reports) {
    const recorded = parseJson(report.github, null)?.pull_request;
    if (!recorded) continue;
    // The branch record may have been refreshed since the run, including through a manual publish.
    pr = saved ?? recorded;
    break;
  }
  if (pr?.state !== 'open' || !Number.isSafeInteger(pr.number) || pr.number < 1) return null;
  return { number: pr.number, url: `https://github.com/${repo}/pull/${pr.number}` };
}

function projectSummary(p) {
  const { label, long, billing } = projectAgent(p.agent);
  const runBlockedReason = projectRunBlock(p.agent);
  const last = db.prepare("SELECT * FROM runs WHERE project_id = ? AND status != 'skipped' ORDER BY id DESC LIMIT 1").get(p.id);
  let folderExists = false;
  let hasIndex = false;
  try {
    folderExists = fs.statSync(p.folder).isDirectory();
    hasIndex = folderExists && fs.existsSync(path.join(p.folder, 'index.html'));
  } catch {
    /* missing */
  }
  const queued = queuedMessages(p.id);
  // feat/idle-projects: idle_since, idle_minutes, idle_reason, open_plan_steps (and the counts behind the reason).
  const idle = idleFacts(p, { queue: queued });
  return {
    ...p,
    created_by_label: attributionText(p, 'created_by'),
    agent_label: label,
    agent_long: long,
    billing,
    enabled: p.enabled && !runBlockedReason,
    run_blocked_reason: runBlockedReason ?? undefined,
    schedule_text: describeSchedule(p.schedule),
    next_run: nextRunFor(p),
    last_run: last ? { id: last.id, status: last.status, started_at: last.started_at, ended_at: last.ended_at, cost_usd: last.cost_usd, model: last.model } : null,
    sidebar_conversation_id: p.conversation_id ?? (last ? db.prepare(`
      SELECT r.conversation_id FROM runs r
      LEFT JOIN conversation_meta m ON m.project_id = r.project_id AND m.conversation_id = r.conversation_id
      WHERE r.project_id = ? AND r.conversation_id IS NOT NULL AND m.deleted_at IS NULL
      ORDER BY r.id DESC LIMIT 1
    `).get(p.id)?.conversation_id ?? null : null),
    pull_request: currentPullRequest(p),
    month_cost: monthCost(p.id),
    active_run_id: activeRunId(p.id),
    active_conversation_id: activeConversationId(p.id),
    queued,
    limits: effectiveLimits(p),
    next_fresh_reason: freshSessionReason(p),
    folder_exists: folderExists,
    has_index_html: hasIndex,
    // feat/agent-stand-in: while another agent does the project's work, the project page says so (its own agent is
    // home_agent).
    agent_note: standInText(p) ?? undefined,
    home_agent_long: p.home_agent ? projectAgent(p.home_agent)?.long : undefined,
    // feat/idle-projects: whether it has nothing to do now, since when and why; keep_going comes with the project row.
    idle: idle.idle,
    idle_since: idle.idle_since,
    idle_minutes: idle.idle_minutes,
    idle_reason: idle.idle_reason,
    open_plan_steps: idle.open_plan_steps,
    blocked_plan_steps: idle.blocked_plan_steps,
    held_messages: idle.held_messages,
    waiting_messages: idle.waiting_messages,
    keep_going: Boolean(p.keep_going),
  };
}

/** Rejects folders where an unattended agent should never work: drive roots, system folders, whole user folders. */
async function checkFolderSafety(folder) {
  const resolved = path.resolve(folder);
  const lower = resolved.toLowerCase().replace(/[\\/]+$/, '');
  if ((samePath(resolved, APP_ROOT) || isInside(resolved, APP_ROOT)) && !isInside(resolved, PROJECTS_DIR)) {
    return `Inside the app folder, each project needs its own folder within the "projects" folder, for example ${path.join(PROJECTS_DIR, 'My website')}`;
  }
  if (path.parse(resolved).root.toLowerCase().replace(/[\\/]+$/, '') === lower) return 'Please do not use a whole drive. Choose or create a separate folder for this project.';
  const home = os.homedir();
  const forbidden = [
    home,
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'OneDrive'),
    await documentsDir(),
    process.env.OneDrive,
    process.env.SystemRoot,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
  ].filter(Boolean).map((f) => path.resolve(f).toLowerCase());
  if (forbidden.includes(lower)) return 'Please choose or create a separate folder just for this project (not your whole Desktop, Documents or user folder).';
  for (const sys of [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
    if (lower.startsWith(path.resolve(sys).toLowerCase() + path.sep)) return 'Please do not use a Windows system folder. Choose a folder in your Documents instead.';
  }
  return null;
}

async function validateFolder(folder, { create = false } = {}) {
  folder = String(folder ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!folder) return { ok: false, message: 'Choose a folder.' };
  if (!path.isAbsolute(folder)) return { ok: false, message: `Use a full path, for example ${path.join(PROJECTS_DIR, 'My app')}, or press "Browse…".` };
  const resolved = path.resolve(folder);
  const unsafe = await checkFolderSafety(resolved);
  if (unsafe) return { ok: false, message: unsafe };
  const portability = isInside(resolved, PROJECTS_DIR)
    ? ' It is inside the app folder, so it moves along when you copy the app to another computer.'
    : ' Note: it is outside the app folder, so copying the app folder to another computer does not take it along.';
  if (!fs.existsSync(resolved)) {
    if (!create) return { ok: true, folder: resolved, missing: true, empty: true, is_git: false, message: `This folder does not exist yet. It will be created for you.${portability}` };
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (err) {
      return { ok: false, message: `The folder could not be created: ${err.message}` };
    }
  }
  if (!fs.statSync(resolved).isDirectory()) return { ok: false, message: 'This path is a file, not a folder.' };
  let items;
  try {
    items = fs.readdirSync(resolved);
  } catch (err) {
    return { ok: false, message: `The folder cannot be opened (${err.code ?? err.message}). Choose another one.` };
  }
  return {
    ok: true,
    folder: resolved,
    empty: items.length === 0,
    is_git: await isGitRepo(resolved),
    message: (items.length ? `Folder found (${items.length} items inside). The agent will work with what is already there.` : 'Empty folder found.') + portability,
  };
}

// ---------- App state & settings ----------

// The web version answers the health check without revealing anything about the server.
app.get('/api/ping', (req, res) =>
  res.json(SERVER_MODE ? { app: 'claude-agent-runner', version: appVersion() } : { app: 'claude-agent-runner', version: appVersion(), pid: process.pid, root: APP_ROOT })
);

/** Settings for the browser. "Start with Windows" shows whether the Startup entry starts THIS copy of the app. */
const uiSettings = () => ({ ...publicSettings(), start_with_windows: getSetting('start_with_windows') && startWithWindowsHere() });

app.get('/api/state', wrap((req) => {
  const projects = listProjects();
  return {
    settings: uiSettings(),
    budget_paused: budgetPaused(),
    month_cost: monthCost(),
    openrouter_budget_paused: budgetPaused('openrouter'),
    openrouter_month_cost: openRouterMonthCost(),
    openai_budget_paused: budgetPaused('openai'),
    openai_month_cost: openAiMonthCost(),
    version: appVersion(),
    can_restart: process.env.RUNNER_LAUNCHER === '1' || SERVER_MODE,
    tray_available: trayAvailable(),
    server_mode: SERVER_MODE,
    guest: req.session?.role === 'guest',
    me: SERVER_MODE && req.session?.user_id != null ? personInfo(userById(req.session.user_id)) : null,
    public_url: SERVER_MODE ? PUBLIC_URL : null,
    project_count: projects.length,
    claude_projects: projects.filter((p) => p.agent === 'claude').length,
    kimi_projects: projects.filter((p) => p.agent === 'kimi').length,
    codex_projects: projects.filter((p) => p.agent === 'codex').length,
    antigravity_projects: projects.filter((p) => p.agent === 'antigravity').length,
    openrouter_projects: projects.filter((p) => p.agent === 'openrouter').length,
    openai_projects: projects.filter((p) => p.agent === 'openai').length,
    // feat/agent-stand-in: which agents take new work now (database only, no CLI check), with the number of projects
    // each one is the own agent of (also those another agent works on meanwhile).
    agents_availability: availabilityFacts().map((fact) => ({
      ...fact, projects: projects.filter((p) => (p.home_agent || p.agent) === fact.agent).length,
    })),
  };
}));

app.get('/api/settings', wrap(() => uiSettings()));

// feat/agent-credits: what each agent has left (the fuel gauge line on its Settings page and in the Settings list).
// Owner only: a demo guest and a Member are refused (src/auth.js GUEST_HIDDEN, src/memberLimits.js MEMBER_HIDDEN).
app.get('/api/credits', wrap(async () => ({ credits: await loadCredits() })));

if (SERVER_MODE) app.put('/api/settings/web-address', requireBrowser, wrap((req) => {
  const address = normalizeWebAddress(req.body?.web_address);
  if (address === null) throw httpError(400, 'Enter an HTTPS address with just a host and optional port. HTTP is allowed for loopback and private IP addresses.');
  transaction(() => {
    const previousOrigin = webOrigin();
    setSetting('web_address', address);
    // Codes and grants are tied to the old resource. Clearing them also prevents reuse if the address changes back.
    if (webOrigin() !== previousOrigin) revokeAllOAuthGrants();
  }, 'IMMEDIATE');
  return { web_address: address };
}));

app.get('/api/settings/github', wrap(githubTokenStatus));
app.put('/api/settings/github', wrap(async (req) => {
  const token = String(req.body?.token ?? '').trim();
  if (!token || /[^\x21-\x7e]/.test(token) || token.length > 1024) throw httpError(400, 'Enter a GitHub token.');
  setSetting('github_token', token);
  forgetGitHubAccount();
  return githubTokenStatus();
}));
app.delete('/api/settings/github', wrap(() => {
  setSetting('github_token', '');
  forgetGitHubAccount();
  return { masked: '' };
}));

app.get('/api/settings/openrouter', wrap(() => checkOpenRouterKey()));
app.put('/api/settings/openrouter', wrap(async (req) => {
  const key = String(req.body?.key ?? '').trim();
  if (!/^sk-or-[A-Za-z0-9_-]{10,}$/.test(key) || key.length > 1024) throw httpError(400, 'Enter an OpenRouter API key.');
  const status = await checkOpenRouterKey(key);
  if (status.ok) {
    setSetting('openrouter_key', key);
    emit('projects-changed', {});
  }
  return { ...status, masked: getSetting('openrouter_key') ? '••••••••' : '' };
}));
app.delete('/api/settings/openrouter', wrap(() => {
  setSetting('openrouter_key', '');
  emit('projects-changed', {});
  return { masked: '' };
}));
app.get('/api/agents/openrouter/models', wrap(async (req) => {
  try {
    return await listOpenRouterModels({ refresh: req.query.refresh === '1' });
  } catch (error) {
    throw httpError(502, error.message);
  }
}));

app.get('/api/settings/openai', wrap(() => checkOpenAiKey()));
app.put('/api/settings/openai', wrap(async (req) => {
  const key = String(req.body?.key ?? '').trim();
  if (!/^sk-[A-Za-z0-9_-]{8,}$/.test(key) || key.length > 1024) throw httpError(400, 'Enter an OpenAI API key.');
  const status = await checkOpenAiKey(key);
  if (status.ok) {
    try {
      await codexLoginWithApiKey(key);
    } catch (error) {
      return { ok: false, masked: getSetting('openai_key') ? '••••••••' : '', message: error.message };
    }
    setSetting('openai_key', key);
    invalidateOpenAiStatus();
    emit('projects-changed', {});
  }
  return { ...status, masked: getSetting('openai_key') ? '••••••••' : '' };
}));
app.delete('/api/settings/openai', wrap(() => {
  setSetting('openai_key', '');
  removeOpenAiLogin();
  emit('projects-changed', {});
  return { masked: '' };
}));

async function updateSettingsFromBody(input) {
  const body = { ...(input ?? {}) };
  if (Object.hasOwn(body, 'task_levels')) body.task_levels = JSON.stringify(await validateTaskLevels(body.task_levels));
  // The web version has no Windows start-up, no icon next to the clock and a fixed port.
  if (SERVER_MODE) for (const key of ['start_with_windows', 'tray_icon', 'port']) delete body[key];
  for (const [key, value] of Object.entries(body)) {
    if (key === 'claude_default_choice' || key === 'default_model') {
      if (key === 'default_model' && Object.hasOwn(body, 'claude_default_choice')) continue;
      const choice = String(value ?? '').trim() || 'newest-sonnet';
      const resolved = choice === 'newest-sonnet' ? newestSonnet((await listModels()).models) : choice;
      saveClaudeChoice(choice, resolved);
      continue;
    }
    if (key === 'api_key') {
      const v = String(value ?? '').trim();
      if (v) {
        setSetting('api_key', v);
        setSetting('api_key_source', 'settings');
      }
      continue;
    }
    if (key === 'start_with_windows') {
      // Only touch the Startup folder when its setting changes.
      const wanted = Boolean(value);
      if (wanted !== Boolean(uiSettings().start_with_windows)) {
        const r = setStartWithWindows(wanted);
        if (!r.ok) throw httpError(400, r.message);
      }
      setSetting(key, wanted);
      continue;
    }
    // Sign-in and email settings are changed only through their own checked routes (src/signinSettings.js).
    if (SIGN_IN_SETTINGS.includes(key)) continue;
    if (key in DEFAULTS && !['github_token', 'openrouter_key', 'openai_key', 'heartbeat', 'budget_paused_month', 'key_file_hash', 'api_key_source', 'copy_settings_hash', 'access_password_hash', 'guest_password_hash', 'signup_mode', 'web_address'].includes(key)) setSetting(key, value);
  }
  if (Object.keys(body).some(key => key.startsWith('picture_'))) pictureSettingsChanged();
  if (budgetPaused() && monthCost() < getSetting('monthly_cap_usd')) setSetting('budget_paused_month', '');
  // Switching the icon on starts it right away; switching it off makes it close itself within a few seconds.
  if ('tray_icon' in body && getSetting('tray_icon')) startTray();
  emit('projects-changed', {});
  return uiSettings();
}

app.put('/api/settings', wrap((req) => updateSettingsFromBody(req.body)));

app.post('/api/settings/test-key', wrap(async (req) => testKey(String(req.body?.api_key || '').trim() || getSetting('api_key'))));

app.post('/api/budget/resume', wrap(() => {
  if (monthCost() >= getSetting('monthly_cap_usd')) throw httpError(400, "This month's spending is still above the monthly cap. Raise it under Settings → Claude first.");
  setSetting('budget_paused_month', '');
  emit('projects-changed', {});
}));

app.get('/api/models', wrap(async () => {
  const catalog = await listModels();
  return { ...catalog, newestSonnet: newestSonnet(catalog.models) };
}));

/**
 * Opens a visible PowerShell window to install Kimi Code CLI (official installer) or to log in to it.
 * Used after copying the app to a new computer, where Kimi is not set up yet.
 */
app.post('/api/agents/kimi/setup', wrap((req) => {
  const action = req.body?.action;
  if (action !== 'install' && action !== 'login') throw httpError(400, 'Unknown action');
  if (SERVER_MODE) throw httpError(400, 'Open Settings → Kimi and press Sign in.');
  const cmd = process.env.RUNNER_KIMI_COMMAND ? null : kimiCommand();
  openPowerShellWindow(action === 'install' ? 'Install Kimi Code CLI' : 'Log in to Kimi Code CLI', kimiSetupScript(action, cmd?.command));
  invalidateKimiStatus();
}));

/**
 * Opens a visible PowerShell window to install Codex CLI (with npm) or to sign it in with ChatGPT (in the browser).
 * The login is kept in the app's own Codex home, apart from any Codex the owner uses himself.
 */
app.post('/api/agents/codex/setup', wrap((req) => {
  const action = req.body?.action;
  if (action !== 'install' && action !== 'login') throw httpError(400, 'Unknown action');
  if (SERVER_MODE) throw httpError(400, 'Open Settings → ChatGPT and press Sign in.');
  const cmd = process.env.RUNNER_CODEX_COMMAND ? null : codexCommand();
  openPowerShellWindow(action === 'install' ? 'Install Codex CLI' : 'Log in with ChatGPT', codexSetupScript(action, cmd));
  invalidateCodexStatus();
}));

/** Readiness of the agents for the "Add project" page and Settings. */
app.get('/api/agents', wrap(async (req) => {
  const refresh = req.query.refresh === '1';
  const status = async (agent, withLoginCommand = agent === 'antigravity') => ({
    ...await subscriptionStatus(agent, { refresh }),
    ...(withLoginCommand ? { login_command: mainLoginCommand(agent) } : {}),
  });
  if (req.query.agent !== undefined) {
    const agent = req.query.agent;
    if (!isAccountAgent(agent)) throw httpError(404, 'This agent has no subscription status.');
    return { [agent]: await status(agent, SERVER_MODE || agent === 'antigravity') };
  }
  const [claudeModels, codex, kimi, antigravity, openai] = await Promise.all([
    listModels(), status('codex'), status('kimi'), status('antigravity'), openAiStatus({ refresh }).catch(() => null),
  ]);
  return {
    codex,
    kimi,
    antigravity,
    claude: { ...paidAgentStatus('claude'), models: claudeModels.models },
    openrouter: paidAgentStatus('openrouter'),
    openai: {
      ...openai, ...paidAgentStatus('openai'),
      ready: Boolean(openai?.installed && openai.loggedIn && getSetting('openai_key')),
    },
  };
}));

// feat/agent-stand-in: "Turn back on now" (the owner's Settings page): the agent takes new work again at once, also
// the work of its projects that another agent does meanwhile. Clears its rests and its credit hold.
async function turnOnAgent(agent) {
  if (!STAND_IN_AGENTS.includes(agent)) throw httpError(404, 'Unknown agent.');
  turnAgentBackOn(agent);
  await runAvailabilityTick();
  return { agent, availability: availabilityFacts().find((fact) => fact.agent === agent) };
}

app.post('/api/agents/:agent/turn-on', wrap((req) => turnOnAgent(req.params.agent)));

function requireAccountAgent(req) {
  const { agent } = req.params;
  if (!isAccountAgent(agent)) throw httpError(404, 'This agent has no subscription accounts.');
  return agent;
}

function requireAccount(req) {
  const agent = requireAccountAgent(req);
  const id = Number(req.params.id);
  const account = Number.isSafeInteger(id) && getAccount(agent, id);
  if (!account) throw httpError(404, 'Account not found.');
  return account;
}

app.get('/api/agents/:agent/accounts', wrap((req) =>
  Promise.all(accountsFor(requireAccountAgent(req)).map((account) => accountDetails(account)))));
app.post('/api/agents/:agent/accounts', wrap((req) => {
  const { id, label } = addAccount(requireAccountAgent(req), req.body?.label);
  return { id, label };
}));
app.put('/api/agents/:agent/accounts/order', wrap((req) => orderAccounts(requireAccountAgent(req), req.body?.ids)));
app.delete('/api/agents/:agent/accounts/:id', wrap((req) => {
  const account = requireAccount(req);
  removeAccount(account);
  dropAccountLogin(account);
}));
app.post('/api/agents/:agent/accounts/:id/check', wrap((req) => accountDetails(requireAccount(req), { refresh: true })));

const accountLogin = '/api/agents/:agent/accounts/:id/login';
const browserLogin = (fn) => wrap((req, res) => {
  const session = SERVER_MODE ? req.session : isLoopback(req.socket.remoteAddress) && sessionOf(req);
  res.set('Cache-Control', 'no-store');
  if (!session || req.headers.authorization) {
    throw httpError(401, SERVER_MODE ? 'Please sign in again.' : 'Reload the app in your browser and try again.');
  }
  return fn(requireAccount(req), session.token_hash, req.body?.code);
});
app.post(accountLogin, browserLogin(startLogin));
app.get(accountLogin, browserLogin(loginState));
app.post(`${accountLogin}/code`, browserLogin(sendLoginCode));
app.delete(accountLogin, browserLogin(cancelLogin));

app.get('/api/templates', wrap(() => ({ brief: BRIEF_TEMPLATE, task_prompt: DEFAULT_TASK_PROMPT })));

app.get('/api/diagnostics', wrap(async () => ({ ...await diagnostics(), paused_since: pausedSince() })));

app.post('/api/open', wrap((req) => {
  desktopOnly();
  const what = req.body?.what;
  const target = what === 'logs' ? LOG_DIR : what === 'data' ? DATA_DIR : what === 'app' ? APP_ROOT : null;
  if (!target) throw httpError(400, 'Unknown folder');
  openPath(target);
}));

/** For the icon next to the clock: state, tooltip and menu lines. "show: false" makes the icon close itself. */
app.get('/api/tray', wrap(() => {
  trayCheckedIn();
  return {
    ...trayStatus(),
    show: Boolean(getSetting('tray_icon')),
    start_with_windows: Boolean(uiSettings().start_with_windows),
  };
}));

app.post('/api/shutdown', wrap((req, res) => {
  // The web version is a service for everybody: it can be restarted, not switched off from the browser.
  desktopOnly();
  res.json({ ok: true });
  setTimeout(() => shutdown(0), 200);
}));

app.post('/api/restart', wrap((req, res) => {
  // On the server the container starts the app again by itself.
  if (process.env.RUNNER_LAUNCHER !== '1' && !SERVER_MODE) throw httpError(400, 'Restart only works when the app was started with start.bat.');
  res.json({ ok: true });
  setTimeout(() => shutdown(EXIT_RESTART), 200);
}));

// ---------- Helpers for forms ----------

app.post('/api/validate-folder', wrap((req) => {
  desktopOnly();
  return validateFolder(req.body?.folder, { create: Boolean(req.body?.create) });
}));

// Never another project's folder, also when it is still empty.
app.get('/api/suggest-folder', wrap(async (req) => ({ folder: newProjectFolder(String(req.query.name ?? '')) })));

app.post('/api/pick-folder', wrap(async (req) => {
  desktopOnly();
  try {
    return { folder: await pickFolder(String(req.body?.initial ?? '')) };
  } catch (err) {
    throw httpError(400, err.killed ? 'The folder window was open too long and was closed.' : err.message);
  }
}));

app.post('/api/schedule/preview', wrap((req) => {
  try {
    const { schedule, timezone } = req.body ?? {};
    return { ok: true, cron: scheduleToCron(schedule), text: describeSchedule(schedule), next: previewSchedule(schedule, timezone || 'Europe/Istanbul', 3) };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}));

// ---------- Projects ----------

app.get('/api/search', wrap((req) => searchAll(req.query.q)));

// The start page: 30 days of work, who works now and the latest results (src/overview.js).
app.get('/api/overview', wrap(() => overview()));

app.get('/api/usage', wrap((req) => usageReport(String(req.query.period || 'today'))));
// feat/activity-log: the activity report for the app's own pages, with step labels.
// ?days=14 (1-90): the Usage page's "Day by day" covers that many days, whatever the period.
app.get('/api/activity', wrap((req) => activityReport({ ...activityQuery(req.query, { history: true }), labels: 'owner', availabilityNow: availabilityFacts() })));

app.get('/api/projects', wrap(() => listProjects().map(projectSummary)));

// feat/idle-projects: the projects that worked lately (or keep going) and have nothing to do now, for the Usage page.
app.get('/api/idle-projects', wrap(() => idleProjects(listProjects()).map((f) => {
  const p = getProject(f.id);
  return { ...f, agent: p.agent, home_agent: p.home_agent ?? null, keep_going_note: p.keep_going_note ?? null, run_blocked_reason: projectRunBlock(p.agent) ?? null };
})));

function checkSchedule(body) {
  if (!body.schedule) return;
  try {
    scheduleToCron(body.schedule);
    previewSchedule(body.schedule, body.timezone || 'Europe/Istanbul', 1);
  } catch (err) {
    throw httpError(400, `Schedule: ${err.message}`);
  }
}

async function checkAgentOptions(agent, body, currentEffort) {
  const efforts = EFFORTS[agent]?.options;
  if (efforts) {
    if (body.effort != null && body.effort !== '' && !efforts.includes(body.effort)) {
      if (agent !== 'antigravity') throw httpError(400, `The thinking level must be one of: ${efforts.join(', ')}.`);
      if (body.effort !== currentEffort && !(await acceptsAntigravityEffort(body.effort))) {
        throw httpError(400, 'Antigravity does not offer that thinking level.');
      }
    }
  } else if (body.effort) {
    delete body.effort;
  }
  if ('provider_sort' in body) {
    const value = body.provider_sort || 'automatic';
    if (agent !== 'openrouter' && value !== 'automatic') throw httpError(400, 'Provider preference is only available for OpenRouter projects.');
    if (!OPENROUTER_PROVIDER_SORTS.includes(value)) throw httpError(400, 'Choose Automatic, Fastest, Cheapest or Lowest latency for the OpenRouter provider preference.');
    body.provider_sort = value;
  }
  // Subscription agents have no dollar budget per run.
  if (isSubscription(agent) && body.budget_usd) delete body.budget_usd;
}

async function checkOpenRouterModel(body, currentModel = null) {
  const model = String(body.model ?? '').trim();
  body.model = model || null;
  if (!model || model === currentModel) return;
  const catalog = await listOpenRouterModels().catch((error) => { throw httpError(502, error.message); });
  if (!catalog.models.some((item) => item.id === model)) {
    throw httpError(400, 'Choose an OpenRouter model that supports tool calls.');
  }
}

function checkNameLength(name) {
  if (String(name).trim().length > MAX_NAME_LENGTH) throw httpError(400, `A project name can be at most ${MAX_NAME_LENGTH} letters long.`);
}

/** A new folder in `base` (the app's projects folder) for a project named `name`: empty, and not another project's folder. */
function newProjectFolder(name, base = PROJECTS_DIR) {
  const used = new Set(listProjects().map((p) => path.resolve(p.folder).toLowerCase()));
  return uniqueFolder(base, name, (folder) => used.has(path.resolve(folder).toLowerCase()));
}

/**
 * Creates a project (the "Add project" form, or Claude Code). `appFolder`: without a folder in `input`, use a new one in
 * the app's projects folder. `changedBy`: who wrote the brief, for the memory history. `attribution`: who made the project.
 */
async function createProjectFromBody(input, { appFolder = false, changedBy = 'owner', attribution = COMPUTER_ATTRIBUTION } = {}) {
  const body = { ...input };
  if (!String(body.name ?? '').trim()) throw httpError(400, 'Give the project a name.');
  checkNameLength(body.name);
  if (!Object.hasOwn(AGENTS, body.agent)) throw httpError(400, 'Choose ChatGPT, Kimi, Antigravity, OpenAI API, Claude or OpenRouter for this project.');
  await checkAgentOptions(body.agent, body);
  if (body.agent === 'openrouter') await checkOpenRouterModel(body);
  if (body.agent === 'openai' && body.model) {
    const status = await openAiStatus();
    if (status.loggedIn && status.models.length && !status.models.some((model) => model.id === body.model)) {
      throw httpError(400, 'Choose a model that Codex offers with your OpenAI API key.');
    }
  }
  checkSchedule(body);
  // In the web version the app chooses the folder: a new one in its projects folder, named after the project.
  const ownFolder = SERVER_MODE || (appFolder && !String(body.folder ?? '').trim());
  const wantsGitHub = Boolean(String(body.repo ?? '').trim());
  const folder = await validateFolder(ownFolder ? newProjectFolder(String(body.name)) : body.folder, { create: !wantsGitHub });
  if (!folder.ok) throw httpError(400, folder.message);
  if (!wantsGitHub && String(body.base ?? '').trim()) throw httpError(400, 'Enter a repository to use a GitHub base branch.');
  let github = { github_repo: null, github_base: null };
  if (wantsGitHub) {
    if (listProjects().some((p) => samePath(p.folder, folder.folder) || isInside(p.folder, folder.folder) || (p.github_repo && isInside(folder.folder, p.folder)))) {
      throw httpError(400, 'Choose a folder that another project does not use.');
    }
    github = await cloneGitHubProject(folder.folder, body.repo, body.base);
  }
  const project = createProject({
    ...body,
    ...github,
    name: String(body.name).trim(),
    folder: folder.folder,
    folder_by_app: ownFolder,
    task_prompt: String(body.task_prompt ?? '').trim() || DEFAULT_TASK_PROMPT,
    ...attributionFields(attribution, 'created_by'),
    created_by_user_id: attribution.kind === 'web' && /^user:\d+$/.test(attribution.id ?? '') ? Number(attribution.id.slice(5)) : null,
  });
  ensureStandardEntries(project.id);
  if (String(body.brief ?? '').trim()) memoryStore(project.id, { changedBy }).save('/memories/brief.md', buildBrief(body.brief));
  refreshSchedule(project.id);
  emit('projects-changed', {});
  return projectSummary(project);
}

app.post('/api/projects', wrap((req) => createProjectFromBody(req.body ?? {}, { attribution: requestAttribution(req) })));

app.get('/api/projects/:id', wrap(async (req) => {
  const p = requireProject(req.params.id);
  return { ...projectSummary(p), is_git: await isGitRepo(p.folder) };
}));

/** Changes a project's settings (its Setup tab, or Claude Code). Returns its summary. */
async function updateProjectFromBody(current, input, { allowAgentChange = false } = {}) {
  const body = { ...input };
  const changingAgent = allowAgentChange && 'agent' in body && body.agent !== current.agent;
  if (changingAgent && current.home_agent) throw httpError(400, 'Wait until the project’s own agent is back before changing its agent.');
  if (changingAgent && activeRunId(current.id)) throw httpError(409, 'The project is working right now. Change its agent when the session has ended.');
  if (changingAgent && !Object.hasOwn(AGENTS, body.agent)) throw httpError(400, 'Choose a known agent for this project.');
  // feat/agent-stand-in: while another agent does the project's work, the settings are for the project's own agent
  // (updateProject stores its model and effort for when it is back).
  const own = changingAgent
    ? { agent: body.agent, model: body.model ?? null, effort: body.effort ?? '' }
    : current.home_agent
    ? { agent: current.home_agent, model: current.home_model, effort: current.home_effort }
    : { agent: current.agent, model: current.model, effort: current.effort };
  if (!allowAgentChange && 'agent' in body && body.agent !== current.agent && body.agent !== own.agent) {
    throw httpError(400, 'The agent of a project cannot be changed. Create a new project to use another agent.');
  }
  if (changingAgent) {
    body.model ??= null;
    body.effort ??= '';
  } else delete body.agent;
  // feat/idle-projects: "keep going" starts sessions by itself, like the schedule.
  if (body.enabled || body.keep_going) checkProjectCanRun(current);
  await checkAgentOptions(own.agent, body, own.effort);
  if (own.agent === 'openrouter' && 'model' in body) await checkOpenRouterModel(body, own.model);
  if (own.agent === 'openai' && body.model && body.model !== own.model) {
    const status = await openAiStatus();
    if (status.loggedIn && status.models.length && !status.models.some((model) => model.id === body.model)) {
      throw httpError(400, 'Choose a model that Codex offers with your OpenAI API key.');
    }
  }
  checkSchedule({ timezone: current.timezone, ...body });
  if (SERVER_MODE) delete body.folder;
  if (current.github_repo) body.restore_mode = 'zip';
  if (body.folder && !samePath(String(body.folder).trim().replace(/^"(.*)"$/, '$1'), current.folder)) {
    if (projectFolderBusy(current.id)) throw httpError(409, 'Wait until the project folder is idle before changing it.');
    const folder = await validateFolder(body.folder, { create: true });
    if (!folder.ok) throw httpError(400, folder.message);
    if (current.github_repo && !(await isGitRepo(folder.folder))) throw httpError(400, 'Choose the GitHub project’s existing clone.');
    body.folder = folder.folder;
  } else {
    delete body.folder;
  }
  if ('name' in body && !String(body.name).trim()) throw httpError(400, 'The project needs a name.');
  // A name from before the limit stays as it is until it is changed.
  if ('name' in body && String(body.name).trim() !== String(current.name).trim()) checkNameLength(body.name);
  const p = updateProject(current.id, body);
  refreshSchedule(p.id);
  emit('projects-changed', {});
  // feat/idle-projects: turned on, keep going looks at once whether the project may continue.
  if (p.keep_going && !current.keep_going) keepGoingSoon();
  return projectSummary(p);
}

app.put('/api/projects/:id', wrap((req) => updateProjectFromBody(requireProject(req.params.id), req.body ?? {})));

const refusal = (reason, message) => Object.assign(httpError(409, message), { refusal: reason });

/**
 * Deletes a project (its Setup tab, or Claude Code): its schedule, sessions, memory and queue. Not while its agent
 * works or messages wait for it (`err.refusal` says which). `deleteFiles`: its folder goes too, but only a folder the
 * app made itself (deletableFolder); any other folder stays where it is. Returns { deleted, id, name, files, note }.
 */
async function deleteProjectFromApp(p, { deleteFiles = false } = {}) {
  if (projectFolderBusy(p.id)) throw refusal('working', 'Wait until the project folder is idle.');
  if (queuedMessages(p.id).length) throw refusal('queued', 'Messages wait in the queue of this project. Remove them in the chat first.');
  const target = deleteFiles ? deletableFolder(p, listProjects().filter((x) => x.id !== p.id)) : {};
  // The folder is first renamed out of the way: a folder in use fails here, before anything is deleted, and its
  // name is free at once for a new project.
  const trash = target.folder ? path.join(path.dirname(target.folder), `.deleted-${p.id}-${Date.now()}`) : null;
  if (trash) {
    try {
      fs.renameSync(target.folder, trash);
    } catch (err) {
      throw refusal('in_use', `The project folder is in use, so nothing was deleted (${err.code ?? err.message}). Close any window or program that has it open, then try again.`);
    }
  }
  try {
    deleteProject(p.id);
  } catch (err) {
    if (trash) fs.renameSync(trash, target.folder);
    throw err;
  }
  removeSchedule(p.id);
  emit('projects-changed', {});
  const result = { deleted: true, id: p.id, name: p.name, files: `kept at ${p.folder}`, note: target.keep };
  if (target.gone) Object.assign(result, { files: 'deleted', note: 'The folder was not there any more.' });
  if (trash) {
    try {
      await fs.promises.rm(trash, { recursive: true, force: true, maxRetries: 3 });
      Object.assign(result, { files: 'deleted', note: undefined });
    } catch (err) {
      Object.assign(result, { files: `kept at ${trash}`, note: `Deleting the files stopped partway (${err.code ?? err.message}): what is left is in that folder.` });
    }
  }
  // The restore points are copies of the folder: they go with it.
  if (result.files === 'deleted') removeRestorePoints(p.id);
  return result;
}

app.delete('/api/projects/:id', wrap((req) => {
  const project = requireProject(req.params.id);
  if (req.session?.role === 'member' && Number(project.created_by_user_id) !== Number(req.session.user_id)) {
    throw httpError(403, 'Only the owner of this Subcrew can delete a project someone else made.');
  }
  return deleteProjectFromApp(project);
}));

function checkProjectCanRun(p) {
  const reason = projectRunBlock(p.agent);
  if (reason) throw httpError(400, reason);
}

/** Fails with a plain message when the project's agent cannot work right now. */
async function ensureAgentReady(p) {
  checkProjectCanRun(p);
  // feat/agent-stand-in: check the agent that would take the work now (if another agent that was to take it over is
  // not ready after all, the app plans once more). A message that waits for its agent is fine.
  await planWithReadyAgent(p, probeAgent);
}

/** Fails with a plain message when `agent` is not installed, not signed in or has no key. */
async function probeAgent(agent) {
  if (agent === 'claude' && !getSetting('api_key')) throw httpError(400, 'No Claude API key is set yet. Open Settings and enter your API key first.');
  if (agent === 'openrouter' && !getSetting('openrouter_key')) throw httpError(400, OPENROUTER_NO_KEY);
  if (agent === 'openai') {
    if (!getSetting('openai_key')) throw httpError(400, OPENAI_NO_KEY);
    let status = await openAiStatus();
    if (!status.installed || !status.loggedIn) status = await openAiStatus({ refresh: true });
    if (!status.installed || !status.loggedIn) throw httpError(400, status.message);
  }
  if (agent === 'kimi') {
    const kimi = await subscriptionStatus('kimi');
    if (!kimi.installed || !kimi.loggedIn) {
      const fresh = await subscriptionStatus('kimi', { refresh: true });
      if (!fresh.installed) throw httpError(400, 'Kimi Code CLI is not installed on this computer. Open Settings → Kimi and press "Install Kimi Code CLI".');
      if (!fresh.loggedIn) throw httpError(400, fresh.message);
    }
  }
  if (['codex', 'antigravity'].includes(agent)) {
    const status = await subscriptionStatus(agent);
    if (!status.installed || !status.loggedIn) {
      const fresh = await subscriptionStatus(agent, { refresh: true });
      if (!fresh.installed || !fresh.loggedIn) throw httpError(400, fresh.message);
    }
  }
}

app.post('/api/projects/:id/run', wrap(async (req) => {
  const p = requireProject(req.params.id);
  await ensureAgentReady(p);
  return startRun(p.id, 'manual', { attribution: requestAttribution(req) });
}));

/**
 * A message from the owner in the chat. It starts the agent in the project's current conversation (or a new
 * conversation), or, while the agent is busy, it waits in the queue for its turn.
 */
app.post('/api/projects/:id/chat', wrap(async (req, res) => {
  const p = requireProject(req.params.id);
  const message = String(req.body?.message ?? '').trim();
  if (!message) throw httpError(400, 'Write a message first.');
  if (message.length > MAX_MESSAGE_LENGTH) throw httpError(400, `The message is too long (${message.length} characters, the limit is ${MAX_MESSAGE_LENGTH}).`);
  // Starting the agent needs it to be ready; a message that only joins the queue does not.
  if (!activeRunId(p.id) && !pausedSince()) await ensureAgentReady(p);
  const r = sendMessage(p.id, message, { newConversation: Boolean(req.body?.new_conversation), attribution: requestAttribution(req) });
  if (r.status === 'skipped') throw httpError(409, `The message was not sent: ${r.reason.replace(/^skipped: /, '')}.`);
  // feat/agent-stand-in: accepted, but it waits until its agent is back (or another agent can take it).
  if (r.status === 'waiting') res.status(202);
  return r;
}));

/** Removes every message from the queue. */
app.delete('/api/projects/:id/queue', wrap((req) => {
  const p = requireProject(req.params.id);
  clearQueue(p.id);
}));

/** Removes one message from the queue ("Remove", and "Edit", which takes it back into the message box). */
app.delete('/api/projects/:id/queue/:qid', wrap((req) => {
  const p = requireProject(req.params.id);
  if (!removeQueued(p.id, req.params.qid)) throw httpError(404, 'This message is no longer in the queue: the agent already has it.');
}));

/** "Send" for held messages: all of them, or one. */
app.post('/api/projects/:id/queue/send', wrap(async (req) => {
  const p = requireProject(req.params.id);
  if (!activeRunId(p.id)) await ensureAgentReady(p);
  if (!releaseQueued(p.id)) throw httpError(404, 'There are no held messages to send.');
}));

app.post('/api/projects/:id/queue/:qid/send', wrap(async (req) => {
  const p = requireProject(req.params.id);
  if (!activeRunId(p.id)) await ensureAgentReady(p);
  if (!releaseQueued(p.id, req.params.qid)) throw httpError(404, 'This message is no longer held: it was sent or removed.');
}));

/** Which page saved an order: it shows the change already, the others redraw their sidebar. */
const savedBy = (body) => (typeof body?.page === 'string' ? body.page.slice(0, 64) : '');

/** The order of a list the owner dragged in the sidebar: its numbers from the top. */
function orderIds(body) {
  const ids = body?.ids;
  if (!Array.isArray(ids) || ids.length > 100_000 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw httpError(400, 'Send the order as a list of numbers from the top, for example { "ids": [3, 1, 2] }.');
  }
  return ids;
}

/**
 * Dragging or selecting in the sidebar: the projects in their new order (all of them, in folders or not). With "move":
 * { "project": 3, "folder": 2 } (or "folder": null for none), one project changes folder at the same time. "moves"
 * is a list of those objects for a selection. Every project and folder is checked before anything changes.
 */
app.put('/api/order/projects', wrap((req) => {
  const ids = orderIds(req.body);
  const move = req.body.move;
  const moves = req.body.moves;
  if (moves !== undefined && move !== undefined) {
    throw httpError(400, 'Send either "move" for one project or "moves" for several, not both.');
  }
  if (moves !== undefined && (!Array.isArray(moves) || moves.length > 100_000)) {
    throw httpError(400, 'Send the projects and their folders as a list in "moves".');
  }
  const changes = moves !== undefined ? moves : move == null ? [] : [move];
  for (const change of changes) {
    const folder = change?.folder;
    if (!change || typeof change !== 'object' || !Number.isSafeInteger(change.project) || !(folder === null || (Number.isSafeInteger(folder) && folder > 0))) {
      throw httpError(400, 'Say which project goes into which folder, for example "move": { "project": 3, "folder": 2 }, or "folder": null for none.');
    }
    requireProject(change.project);
    if (folder !== null && !getFolder(folder)) throw httpError(404, 'There is no such folder: it was deleted meanwhile.');
  }
  setProjectOrder(ids, moves === undefined ? move ?? null : null, moves === undefined ? [] : changes);
  emit('sidebar-changed', { by: savedBy(req.body) });
}));

/** The folders in the sidebar, in the owner's order, with how many projects each holds. */
app.get('/api/sidebar-folders', wrap(() => listFolders()));

/** A new folder in the sidebar: { "name": "Work" }. It comes first, until it is dragged. */
app.post('/api/sidebar-folders', wrap((req) => {
  const folder = createFolder(req.body?.name);
  emit('sidebar-changed', { by: savedBy(req.body) });
  return folder;
}));

app.put('/api/sidebar-folders/:id', wrap((req) => {
  const folder = renameFolder(req.params.id, req.body?.name);
  emit('sidebar-changed', { by: savedBy(req.body) });
  return folder;
}));

/** Deletes a folder of the sidebar. Its projects stay, outside any folder. */
app.delete('/api/sidebar-folders/:id', wrap((req) => {
  const projects = deleteFolder(req.params.id);
  emit('sidebar-changed', { by: savedBy(req.body) });
  return { ok: true, projects };
}));

/** Dragging in the sidebar: the folders in their new order. */
app.put('/api/order/sidebar-folders', wrap((req) => {
  setFolderOrder(orderIds(req.body));
  emit('sidebar-changed', { by: savedBy(req.body) });
}));

/** Dragging in the sidebar: a project's chats in their new order. */
app.put('/api/order/projects/:id/conversations', wrap((req) => {
  const p = requireProject(req.params.id);
  setConversationOrder(p.id, orderIds(req.body));
  emit('sidebar-changed', { by: savedBy(req.body) });
}));

app.get('/api/projects/:id/conversations', wrap((req) => {
  const p = requireProject(req.params.id);
  return listConversations(p.id, activeConversationId(p.id));
}));

/** The chats of several projects at once (?projects=3,7): the sidebar shows them all, and one request each was slow. */
app.get('/api/sidebar-conversations', wrap((req) => {
  const wanted = new Set(String(req.query.projects ?? '').split(',').map(Number).filter((id) => Number.isInteger(id) && id > 0));
  return Object.fromEntries(listProjects().filter((p) => wanted.has(p.id)).map((p) => [p.id, listConversations(p.id, activeConversationId(p.id))]));
}));

/** A title of the owner's own (empty: automatic again), and whether the chat is pinned. */
app.put('/api/projects/:id/conversations/:cid', wrap((req) => {
  const p = requireProject(req.params.id);
  requireConversation(p.id, req.params.cid);
  const conversation = updateConversation(p.id, req.params.cid, req.body ?? {});
  emit('sidebar-changed', { by: savedBy(req.body) });
  return conversation;
}));

/** Hides a chat and its place in the sidebar. Its runs, logs, files and all other project data stay. */
app.delete('/api/projects/:id/conversations/:cid', wrap((req) => {
  const p = requireProject(req.params.id);
  const conversation = requireConversation(p.id, req.params.cid);
  // Asked again (a page that did not know yet): what deleting it changed stays remembered.
  if (conversation.deleted) return conversation;
  if (activeConversationId(p.id) === conversation.id) throw httpError(409, 'This chat is running now. Wait until it has finished (or stop it), then delete it.');
  const current = p.conversation_id === conversation.id;
  if (current && queuedMessages(p.id).length) {
    throw httpError(409, "This is the project's current chat and messages are waiting in its queue. Remove or send them first.");
  }
  // Remember how to make this the current chat again, but only while nothing newer has taken its place.
  const previous = current
    ? { session_id: p.session_id, fresh_pending: p.fresh_after_failure ? 2 : p.fresh_pending ? 1 : 0 }
    : null;
  const deleted = setConversationDeleted(p.id, conversation.id, true, previous);
  if (current) emit('projects-changed', {});
  emit('sidebar-changed', { by: savedBy(req.body) });
  return deleted;
}));

app.post('/api/projects/:id/conversations/:cid/restore', wrap((req) => {
  const p = requireProject(req.params.id);
  requireConversation(p.id, req.params.cid);
  const conversation = setConversationDeleted(p.id, req.params.cid, false);
  if (p.conversation_id !== conversation.id && getProject(p.id).conversation_id === conversation.id) emit('projects-changed', {});
  emit('sidebar-changed', { by: savedBy(req.body) });
  return conversation;
}));

app.get('/api/projects/:id/conversations/:cid', wrap((req) => {
  const p = requireProject(req.params.id);
  const conversation = requireConversation(p.id, req.params.cid);
  if (req.query.summary === '1') return conversation;
  const cid = conversation.id;
  const { runs, earlier } = conversationRuns(p.id, cid, { before: Number(req.query.before) || null });
  const logsFor = db.prepare('SELECT seq, ts, type, content FROM run_logs WHERE run_id = ? ORDER BY seq');
  return {
    id: cid,
    title: conversation.title,
    earlier,
    current: p.conversation_id === cid,
    pinned: conversation.pinned,
    deleted: conversation.deleted,
    // feat/activity-log: steps (by log line) give the chat each step's duration; the chat needs no labels.
    runs: runs.map((r) => ({ ...runRow(r), logs: logsFor.all(r.id), steps: runStepTimes(r.id, { labels: false }) })),
  };
}));

app.post('/api/projects/:id/stop', wrap((req) => {
  const p = requireProject(req.params.id);
  const stopped = stopRun(p.id);
  // feat/idle-projects: Stop also turns keep going off (the sweep would see the stopped session too).
  if (stopped) keepGoingOff(p.id, KEEP_GOING_NOTES.stopped);
  return { stopped };
}));

app.post('/api/projects/:id/enabled', wrap((req) => {
  const p = requireProject(req.params.id);
  const enabled = Boolean(req.body?.enabled);
  if (enabled) checkProjectCanRun(p);
  const updated = updateProject(p.id, { enabled });
  refreshSchedule(p.id);
  emit('projects-changed', {});
  return projectSummary(updated);
}));

app.post('/api/projects/:id/fresh-session', wrap((req) => {
  const p = requireProject(req.params.id);
  setProjectFields(p.id, { fresh_pending: 1 });
  emit('projects-changed', {});
  return projectSummary(getProject(p.id));
}));

/** Moves a project folder that lives elsewhere into the app's "projects" folder, so it travels with the app. */
app.post('/api/projects/:id/move-into-app', wrap((req) => {
  desktopOnly();
  const p = requireProject(req.params.id);
  if (projectFolderBusy(p.id)) throw httpError(409, 'Wait until the project folder is idle before moving it.');
  if (isInside(p.folder, PROJECTS_DIR)) throw httpError(400, 'This project folder is already inside the app folder.');
  if (!fs.existsSync(p.folder)) throw httpError(400, 'The project folder cannot be found on this computer. Choose its new location in Setup first.');
  const target = newProjectFolder(path.basename(p.folder));
  try {
    // An empty folder of that name that no project uses.
    if (fs.existsSync(target)) fs.rmdirSync(target);
    moveFolder(p.folder, target);
  } catch (err) {
    throw httpError(400, err.message);
  }
  const updated = updateProject(p.id, { folder: target });
  console.log(`Project "${p.name}" folder moved into the app folder: ${target}`);
  emit('projects-changed', {});
  return projectSummary(updated);
}));

app.post('/api/projects/:id/open', wrap((req) => {
  desktopOnly();
  const p = requireProject(req.params.id);
  const target = req.body?.target === 'index' ? path.join(p.folder, 'index.html') : p.folder;
  openPath(target);
}));

app.get('/api/projects/:id/files', wrap((req, res) => {
  const project = requireProject(req.params.id);
  res.set('Cache-Control', 'no-store');
  return inspectProjectFiles(project.folder, req.query.path ?? '');
}));

/** The project's files as a ZIP (without dependency and cache folders): how the web version hands them over. */
app.get('/api/projects/:id/download', wrap(async (req, res) => {
  const p = requireProject(req.params.id);
  if (!fs.existsSync(p.folder)) throw httpError(404, 'The project folder was not found.');
  const { files } = listFiles(p.folder);
  const zip = new yazl.ZipFile();
  for (const f of files) zip.addFile(f.full, f.rel, { mtime: f.mtime });
  zip.end();
  const name = String(p.name).replace(/[^\w .-]+/g, ' ').replace(/\s+/g, ' ').trim() || 'project';
  res.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${name}.zip"; filename*=UTF-8''${encodeURIComponent(name)}.zip`,
    'Cache-Control': 'no-store',
  });
  await pipeline(zip.outputStream, res);
}));

// ---------- Memory ----------

app.get('/api/projects/:id/memory', wrap((req) => {
  const p = requireProject(req.params.id);
  ensureStandardEntries(p.id);
  return listEntries(p.id).map((e) => ({ path: e.path, content: e.content, created_at: e.created_at, updated_at: e.updated_at }));
}));

app.put('/api/projects/:id/memory', wrap((req) => {
  const p = requireProject(req.params.id);
  const { path: entryPath, content } = req.body ?? {};
  memoryStore(p.id, { changedBy: 'owner' }).save(entryPath, String(content ?? ''));
  emit('memory-changed', { projectId: p.id });
  return getEntry(p.id, normalizePath(entryPath));
}));

app.post('/api/projects/:id/memory/delete', wrap((req) => {
  const p = requireProject(req.params.id);
  const target = normalizePath(req.body?.path);
  if (['/memories/brief.md', '/memories/plan.md', '/memories/progress.md', '/memories/decisions.md'].includes(target)) {
    throw httpError(400, 'Standard entries cannot be deleted. Edit them instead.');
  }
  memoryStore(p.id, { changedBy: 'owner' }).remove(target);
  emit('memory-changed', { projectId: p.id });
}));

app.get('/api/projects/:id/memory/search', wrap((req) => {
  const p = requireProject(req.params.id);
  return searchMemory(p.id, String(req.query.q ?? ''), 50);
}));

app.get('/api/projects/:id/memory/history', wrap((req) => {
  const p = requireProject(req.params.id);
  return entryHistory(p.id, String(req.query.path ?? ''));
}));

app.get('/api/projects/:id/memory/version/:hid', wrap((req) => {
  const p = requireProject(req.params.id);
  const v = historyVersion(p.id, req.params.hid);
  if (!v) throw httpError(404, 'Version not found');
  return v;
}));

app.post('/api/projects/:id/memory/restore', wrap((req) => {
  const p = requireProject(req.params.id);
  const restoredPath = memoryStore(p.id, { changedBy: 'owner (restore)' }).restoreVersion(Number(req.body?.history_id));
  emit('memory-changed', { projectId: p.id });
  return { path: restoredPath };
}));

app.post('/api/projects/:id/memory/export', wrap((req) => {
  desktopOnly();
  const p = requireProject(req.params.id);
  const folder = String(req.body?.folder ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!folder || !path.isAbsolute(folder)) throw httpError(400, 'Choose a folder to export to.');
  if ((path.resolve(folder) + path.sep).toLowerCase().startsWith((path.resolve(p.folder) + path.sep).toLowerCase())) {
    throw httpError(400, 'Export memory to a folder outside the project folder, so memory files do not end up in the project.');
  }
  return { count: exportMemory(p.id, path.resolve(folder)), folder: path.resolve(folder) };
}));

app.post('/api/projects/:id/memory/import', wrap((req) => {
  desktopOnly();
  const p = requireProject(req.params.id);
  const folder = String(req.body?.folder ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw httpError(400, 'That folder does not exist.');
  const count = importMemory(p.id, path.resolve(folder));
  emit('memory-changed', { projectId: p.id });
  return { count };
}));

// ---------- Runs ----------

app.get('/api/projects/:id/runs', wrap((req) => {
  const p = requireProject(req.params.id);
  const limit = Math.min(500, Number(req.query.limit) || 100);
  return db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT ?').all(p.id, limit).map(runRow);
}));

app.get('/api/runs/:id', wrap((req) => {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(Number(req.params.id));
  if (!run) throw httpError(404, 'Run not found');
  const logs = db.prepare('SELECT seq, ts, type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(run.id);
  return { ...runRow(run), logs, steps: runStepTimes(run.id) }; // feat/activity-log: steps
}));

/** Puts a project's folder back to how it was before run `runId` (the run's "Undo", or Claude Code). */
async function restoreRunFolder(runId) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(Number(runId));
  if (!run) throw httpError(404, 'Run not found');
  const project = requireProject(run.project_id);
  if (activeRunId(project.id)) throw httpError(409, 'A run is active on this project. Stop it before restoring.');
  const ref = parseJson(run.restore_ref, null);
  if (!restorePointAvailable(ref)) throw httpError(400, 'No restore point is available for this run.');
  return withIdleProject(project.id, async () => {
    const branch = project.github_repo ? await prepareGitHubUndo(project, run) : null;
    const { problems } = await restoreFolder(project.folder, ref);
    const github = !branch ? undefined : problems.length
      ? { branch, pushed: false, error: 'Some files could not be restored. Fix the files before publishing.' }
      : await saveToGitHub(project, run.conversation_id, branch, run, { undo: true });
    console.log(`Project "${project.name}" folder restored to before run #${run.id}.`);
    // feat/idle-projects: an undone session would be redone by "keep going" at once, so it is switched off.
    keepGoingOff(project.id, KEEP_GOING_NOTES.undone);
    return { ok: true, problems, github };
  });
}

async function publishProject(project, cid) {
  const result = await withIdleProject(project.id, () => publishGitHubProject(project, cid));
  if (result.pull_request) emit('projects-changed', {});
  return result;
}

app.post('/api/runs/:id/restore', wrap((req) => restoreRunFolder(req.params.id)));

// ---------- Sharing the app with family and friends ----------

const shareTarget = async () => path.join(await desktopDir(), SHARE_FILE_NAME);

/** Saves a ZIP of the app for another computer on the Desktop, with the Claude API key if asked (never sent back). */
app.post('/api/share-copy', wrap(async (req) => {
  desktopOnly();
  const includeKey = Boolean(req.body?.include_key);
  const key = getSetting('api_key');
  if (includeKey && !key) throw httpError(400, 'There is no Claude API key to include yet. Enter it under "Claude API key" first, or untick the box.');
  const capText = String(req.body?.monthly_cap_usd ?? '').trim();
  const cap = capText === '' ? null : Number(capText);
  if (cap != null && !(cap >= 1)) throw httpError(400, 'Enter a monthly limit of at least 1 dollar, or leave the field empty.');
  const target = await shareTarget();
  try {
    const r = await writeShareCopy(target, { key: includeKey ? key : null, settings: { monthly_cap_usd: cap } });
    return { file: r.file, files: r.files, bytes: r.bytes, include_key: includeKey, monthly_cap_usd: cap };
  } catch (err) {
    if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
      throw httpError(409, `The ZIP file could not be saved, because the old one is open in another program: ${target}. Close it and try again.`);
    }
    throw err;
  }
}));

app.post('/api/share-copy/show', wrap(async () => {
  desktopOnly();
  const target = await shareTarget();
  if (!fs.existsSync(target)) throw httpError(404, 'The ZIP file is not on the Desktop any more. Create it again.');
  showInFolder(target);
}));

// ---------- Moving or backing up the whole app (src/backup.js) ----------

const busyProjects = () => listProjects().filter((p) => activeRunId(p.id)).map((p) => `"${p.name}"`);

/** What a backup would hold (`files=1`: with the project files), before it is downloaded. */
app.get('/api/backup/info', wrap((req) => ({
  ...backupInfo({ withFiles: req.query.files === '1' }),
  busy: busyProjects(),
  projects_folder: SERVER_MODE ? null : PROJECTS_DIR,
})));

/** The backup as a ZIP download: settings without secrets, every project with its memory, and with `files=1` its files. */
app.get('/api/backup', wrap(async (req, res) => {
  const withFiles = req.query.files === '1';
  const busy = withFiles ? busyProjects() : [];
  if (busy.length) {
    throw httpError(409, `An agent is working on ${busy.join(', ')} right now, so its files are changing. Wait until it has finished (or stop it), then download the backup with project files.`);
  }
  const zip = makeBackup({ withFiles });
  const name = backupFileName();
  res.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store',
  });
  // A file that vanishes while the ZIP is written breaks the download, so that it never looks complete.
  zip.on('error', (err) => zip.outputStream.destroy(err));
  await pipeline(zip.outputStream, res);
}));

/**
 * Restores a backup: the ZIP file is the request body. Projects go into new folders: in the web version in its projects
 * folder, on a computer in `folder` (the owner's choice for the whole restore) or else the app's projects folder.
 */
app.post('/api/backup/import', wrap(async (req) => {
  const base = SERVER_MODE ? '' : String(req.query.folder ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (base && !path.isAbsolute(base)) throw httpError(400, `Use a full path for the folder, for example ${PROJECTS_DIR}, or press "Browse…".`);
  if (base) {
    // The folder that holds the restored projects, each in a folder of its own: judged as such a folder will be (so the
    // app's projects folder, Documents or a whole drive are fine places for them), before anything is written there.
    const resolved = path.resolve(base);
    const unsafe = await checkFolderSafety(path.join(resolved, 'Restored project'));
    if (unsafe) throw httpError(400, unsafe);
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) throw httpError(400, 'This path is a file, not a folder.');
  }
  const report = await importBackup(req, {
    liftTimeLimit: () => liftBodyTimeLimit(req),
    stagingBase: base ? path.resolve(base) : PROJECTS_DIR,
    // In the app's projects folder (always in the web version) the folders are the app's own, as for a new project.
    folderByApp: !base,
    folderFor: async (name) => {
      const folder = await validateFolder(newProjectFolder(name, base ? path.resolve(base) : PROJECTS_DIR), { create: true });
      if (!folder.ok) throw new Error(folder.message);
      return folder.folder;
    },
  });
  if (report.imported.length) console.log(`A backup was restored: ${report.imported.length} project(s) added, ${report.skipped.length} skipped.`);
  emit('projects-changed', {});
  return report;
}));

// ---------- Live updates (Server-Sent Events) ----------

app.get('/api/events', (req, res) => {
  // X-Accel-Buffering: a proxy in front (nginx on the server) must pass every update on at once.
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  // Only write while the browser is still connected; a write after the connection ended would raise an error.
  const write = (chunk) => {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  };
  const send = (event) => write(`data: ${JSON.stringify(event)}\n\n`);
  bus.on('event', send);
  const ping = setInterval(() => write(': ping\n\n'), 25_000);
  const stop = () => {
    clearInterval(ping);
    bus.off('event', send);
  };
  req.on('close', stop);
  res.on('close', stop);
  res.on('error', stop);
});

// ---------- Memory tools for agents that run as separate programs (Kimi, ChatGPT) ----------

mountMemoryMcp(app);

// ---------- Claude Code: this app as its team of sub-agents (MCP at /api/mcp, see src/controlMcp.js) ----------

mountControlMcp(app, { ensureAgentReady, projectSummary, runRow, createProjectFromBody, updateProjectFromBody, deleteProjectFromApp, restoreRunFolder, publishProject });

// ---------- Read-only REST API for scripts and other agents ----------

mountPublicApi(app, { wrap, requireProject, projectSummary, runRow });

// ---------- Voice assistant (OpenAI Realtime; only signed-in browser sessions) ----------

mountVoice(app, {
  wrap, projectSummary, createProjectFromBody, updateProjectFromBody, ensureAgentReady, turnOnAgent, updateSettingsFromBody,
});

// ---------- Website preview: the project's own files, as the web version's "Open website" ----------

// The page runs in a sandbox with an origin of its own, so scripts in it cannot use the app as the signed-in visitor.
const PREVIEW_HEADERS = {
  'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};
app.use('/preview/:id', (req, res) => {
  const p = getProject(req.params.id);
  if (!p || !fs.existsSync(p.folder)) return res.status(404).send('This project has no files yet.');
  res.set(PREVIEW_HEADERS);
  express.static(p.folder, { dotfiles: 'deny', index: ['index.html'], fallthrough: false })(req, res, (err) => {
    res.status(err?.status ?? 404).send(err?.status === 403 ? 'Not allowed' : 'Not found');
  });
});

// ---------- Static UI ----------

app.get('/vendor/marked.js', (req, res) => res.sendFile(path.join(APP_ROOT, 'node_modules', 'marked', 'lib', 'marked.umd.js')));
// Movement (public/js/motion.js): ready-made browser modules, served as they are. index.html's import map names them.
for (const [name, dir] of Object.entries({
  'paper-shaders': ['@paper-design', 'shaders', 'dist'],
  'number-flow': ['number-flow', 'dist'],
  'auto-animate': ['@formkit', 'auto-animate'],
})) {
  app.use(`/vendor/${name}`, express.static(path.join(APP_ROOT, 'node_modules', ...dir), { index: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
}
app.use(express.static(path.join(APP_ROOT, 'public'), { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- Startup & shutdown ----------

function pingPort(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/**
 * True when this same installation (this app folder) already answers on the port. A copy of the app in
 * another folder is a different installation, even when its data/runtime.json was copied along.
 */
async function pingOurs(port) {
  const info = await pingPort(port);
  if (info?.app !== 'claude-agent-runner') return false;
  if (info.root) return samePath(info.root, APP_ROOT);
  try {
    return JSON.parse(fs.readFileSync(RUNTIME_INFO, 'utf8')).pid === info.pid;
  } catch {
    return false;
  }
}

/** Another server of this installation that is still running (found through data/runtime.json). */
async function existingInstance() {
  try {
    const recorded = JSON.parse(fs.readFileSync(RUNTIME_INFO, 'utf8'));
    if (recorded.root && !samePath(recorded.root, APP_ROOT)) return null; // copied from another place: stale
    const info = await pingPort(recorded.port);
    const ours = info?.app === 'claude-agent-runner' && info.pid === recorded.pid && (!info.root || samePath(info.root, APP_ROOT));
    return ours ? recorded : null;
  } catch {
    return null;
  }
}

async function listen(firstPort) {
  // On a server the port is fixed: the proxy in front expects the app exactly there.
  const tries = SERVER_MODE ? 1 : 20;
  for (let port = firstPort; port < firstPort + tries; port++) {
    if (shuttingDown) return null;
    const server = http.createServer(app);
    // Node's own time limit for a whole request (5 minutes) is off: restoring a large backup is one upload that can take
    // much longer. The headers still have to arrive within a minute (headersTimeout), every other request body within
    // 5 minutes (the first app.use above), and src/backup.js ends an upload that stops arriving.
    server.requestTimeout = 0;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, LISTEN_HOST, resolve);
      });
      if (shuttingDown) {
        server.close();
        return null;
      }
      listener = server;
      return { server, port };
    } catch (err) {
      server.close();
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      if (await pingOurs(port)) return { alreadyRunning: true, port };
      if (SERVER_MODE) throw new Error(`Port ${port} is already in use.`);
      console.log(`Port ${port} is used by another program (or another copy of this app), trying ${port + 1}…`);
    }
  }
  throw new Error(`No free port found between ${firstPort} and ${firstPort + 19}.`);
}

let shuttingDown = false;
let listener;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  listener?.close();
  listener?.closeAllConnections();
  trayShuttingDown();
  console.log('Shutting down: stopping active runs…');
  const grace = Number(process.env.RUNNER_SHUTDOWN_GRACE_MS);
  await Promise.all([shutdownPictures(), stopAllRuns(Number.isFinite(grace) && grace > 0 ? grace : undefined), stopLogins()]);
  try {
    const info = JSON.parse(fs.readFileSync(RUNTIME_INFO, 'utf8'));
    if (info.pid === process.pid) fs.rmSync(RUNTIME_INFO, { force: true });
  } catch {
    /* ignore */
  }
  try {
    recordAppStop(); // feat/activity-log
    // Fold the write-ahead log into app.db and close it, so the data folder is complete and safe to copy.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  } catch (err) {
    console.error('Could not close the database cleanly:', err.message);
  }
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => shutdown(0));

async function start() {
const portArg = args.find((a) => a.startsWith('--port='));
const firstPort = Number(portArg?.split('=')[1]) || Number(process.env.PORT) || getSetting('port') || 4280;

fs.mkdirSync(antigravityHome(), { recursive: true, mode: 0o700 });
if (SERVER_MODE) {
  if (!PUBLIC_HOST) {
    console.error('The web version needs its public address: set RUNNER_PUBLIC_URL, for example https://agents.example.com.');
    process.exit(1);
  }
  // The agents' home (Kimi's login, npm and git settings) can live in the data volume, which may be empty at first.
  // ChatGPT's login lives in the app's own Codex home (src/agents/codexInfo.js). Codex does not start without that
  // folder, and the administrator may sign in before anybody has opened the app.
  fs.mkdirSync(os.homedir(), { recursive: true });
  fs.mkdirSync(codexHome(), { recursive: true });
  const passwordFile = ensureOwner();
  if (passwordFile) console.log(`The main owner's sign-in password was made and saved in ${passwordFile} (only readable on the server). Change it under Settings → Your account after signing in.`);
  console.log(`Web version: ${PUBLIC_URL} (people sign in to their accounts).`);
}
const running = await existingInstance();
if (running) {
  console.log(`The app is already running at ${running.url}`);
  process.exit(EXIT_ALREADY_RUNNING);
}
const result = await listen(firstPort);
if (result?.alreadyRunning) {
  console.log(`The app is already running at http://127.0.0.1:${result.port}`);
  process.exit(EXIT_ALREADY_RUNNING);
}
if (!result) process.exit(0);
// This is the only copy of the app on this data folder now, and no restore has started yet.
cleanUpAfterRestore();

const url = `http://127.0.0.1:${result.port}`;
setServerPort(result.port);
fs.writeFileSync(RUNTIME_INFO, JSON.stringify({ port: result.port, url, pid: process.pid, root: APP_ROOT, startedAt: new Date().toISOString(), version: appVersion() }, null, 2));
console.log(`Claude Agent Runner ${appVersion()} is running at ${url}`);

// After the app folder was copied to another computer or moved, point "Start with Windows" at this folder.
if (getSetting('start_with_windows')) {
  try {
    const sync = syncStartWithWindows();
    if (sync.changed) console.log('"Start with Windows" now starts the app from this folder.');
    else if (sync.other) console.log(`"Start with Windows" starts another copy of the app (${sync.other}); it was left unchanged.`);
  } catch (err) {
    console.error('Could not update "Start with Windows":', err.message);
  }
}
for (const p of listProjects()) {
  if (!fs.existsSync(p.folder)) console.log(`Project "${p.name}": its folder was not found on this computer (${p.folder}). Choose its location in the project's Setup tab.`);
}
initTray(result.port);

try {
  const keyResult = importKeyFile();
  if (keyResult?.imported) console.log(`Loaded the API key from ${keyResult.file}.`);
  else if (keyResult && keyResult.reason !== 'unchanged') console.log(`${keyResult.file}: ${keyResult.reason}.`);
} catch (err) {
  console.error('Could not read the API key file:', err.message);
}
try {
  const applied = applyCopySettings();
  if (applied?.length) console.log(`Applied the settings this copy of the app came with: ${applied.join(', ')}.`);
} catch (err) {
  console.error('Could not apply copy-settings.json:', err.message);
}

// feat/activity-log: the heartbeat left before this start dates the downtime and the steps the restart cut off.
try {
  migrateSonnetDefault();
} catch (error) {
  console.warn('Could not migrate the Claude model setting:', error.message);
}
recordAppStart(getSetting('heartbeat'));
recoverInterruptedRuns();
startPictures();
setInterval(drainQueues, 5_000).unref();
startScheduler();
// feat/agent-stand-in: notes which agents are out of usage or credit, and lets waiting messages go once an agent can
// take them, and gives idle projects back to their own agent. Its first look is now, after the interrupted runs were
// recovered.
startAvailabilityWatcher({ releaseWaiting: (projectId) => !activeRunId(projectId) && releaseWaitingForAgent(projectId), swapHomeIdle: swapHomeIfIdle });
// feat/idle-projects: "keep going": projects that have it on continue their plan when nothing waits. Its first look is
// one interval from now, after restart recovery, the catch-up runs and the first look of the availability watcher.
startKeepGoing();
const dailyBackup = () => {
  try {
    backupDatabaseIfDue();
  } catch (err) {
    console.error('Database backup failed:', err.message);
  }
};
dailyBackup();
setInterval(dailyBackup, 3600_000).unref();
// feat/activity-log: the daily history. Days it missed (the app was off, or stopped before a day ended) are filled in
// one at a time, a little after the start so the start-up work and the first requests go first (other programs that
// write to app.db then find it free); then yesterday and today are brought up to date every hour.
// RUNNER_HISTORY_DELAY_MS changes the wait for the tests.
const historyDelay = Number(process.env.RUNNER_HISTORY_DELAY_MS || 10_000);
setTimeout(() => catchUpDays(), Number.isFinite(historyDelay) ? Math.max(0, historyDelay) : 10_000).unref();
setInterval(snapshotRecentDays, 3600_000).unref();
listModels().catch(() => {});
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) await start();
