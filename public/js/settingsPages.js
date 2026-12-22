import { $, $$, api, attempt, confirmModal, esc, fmtCost, fmtTime, timeAgo, toast } from './util.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { appearanceControl, commandBox, instantRow, numberControl, pageRow, settingRow, settingsSection, switchControl, wireCopyButtons, wireInstantSettings } from './settingsUi.js';
// feat/idle-projects
import { keepGoingSettingsHtml } from './idle.js';
import { subscriptionSettingsHtml, wireSubscriptionSettings } from './subscriptionSettings.js';
import { claudeKeyHtml, githubTokenHtml, wireClaudeKey, wireGitHubToken } from './credentialSettings.js';
import { openRouterSettings, wireOpenRouterSettings } from './openrouter.js';
import { openAiSettings, wireOpenAiSettings } from './openai.js';
import { taskLevelsPage, wireTaskLevelSettings } from './taskLevelSettings.js';
import { backupSettingsHtml, wireBackup } from './backupSettings.js';
import { settingsIcon } from './icons.js';
// feat/agent-stand-in: the agent's Availability row and "Turn back on now".
import { availabilityBoxHtml, wireAvailability, wireStandInOrder } from './availabilityUi.js';
// Sign-in and accounts, part 3.
import { accountPage, peoplePage, wireAccount, wirePeople } from './people.js';
// Sign-in and accounts, part 4.
import { signInSettingsPage, wireSignInSettings } from './signinSettings.js';

const button = (id, label, style = '') =>
  `<button type="button" id="${id}"${style ? ` class="${style}"` : ''}>${esc(label)}</button>`;

function generalPage({ settings, serverMode, trayAvailable }) {
  const field = (id, key, options) => instantRow('general', id, key, settings[key], options);
  const appearance = pageRow('general', 'appearance', { labelFor: 'appearance', control: appearanceControl() });
  const behaviour = settingsSection('Behaviour', [
    field('switch-accounts', 'switch_accounts_on_limit', {
      describedBy: 'account-switch-warning',
      detail: '<p class="settings-note" id="account-switch-warning">Some vendors’ terms do not allow switching accounts to get around a usage limit. This may put those accounts at risk.</p>',
    }),
    field('catch-up', 'catch_up_missed'),
  ].join(''));
  const computer = serverMode ? '' : settingsSection('This computer', [
    field('start-with-windows', 'start_with_windows'),
    trayAvailable ? field('tray-icon', 'tray_icon') : '',
    field('port', 'port'),
  ].join(''));
  return `<div id="settings-form">${settingsSection('Display', appearance)}${behaviour}${computer}</div>`;
}

function picturesPage({ settings }) {
  const field = (id, unit) => instantRow('picture-jobs', id, 'picture_' + id, settings['picture_' + id], { unit });
  const select = (id, values) => {
    const key = 'picture_' + id;
    const options = values.map(v => `<option${v === settings[key] ? ' selected' : ''}>${v}</option>`).join('');
    return instantRow('picture-jobs', id, key, settings[key], { options });
  };
  return settingsSection('Access', field('jobs'), 'Automatic jobs try the paid API, then ChatGPT through Codex, then Google Flow.') +
    settingsSection('OpenAI API', field('api') + select('api_model', ['gpt-image-2.6-sunburst','gpt-image-2.6-flare']) +
      select('api_quality', ['low','medium','high']) + field('api_parallel') + field('api_daily_usd', 'USD') +
      '<p id="picture-api-status" class="settings-note"></p>') +
    settingsSection('Google Flow helper', field('flow') + field('flow_rights') + field('flow_daily') + field('flow_gap', 'seconds') +
      instantRow('picture-jobs', 'flow_model', 'picture_flow_model', settings.picture_flow_model, { text: true }) +
      '<div id="flow-workers"></div>') +
    settingsSection('Limits and storage', field('reserve', '%') + field('daily') + field('batch') + field('parallel') + field('days', 'days')) +
    settingsSection('Recent jobs', '<div id="setting-recent" tabindex="-1" aria-live="polite">Loading…</div>');
}

export function flowWorkerDescription(w) {
  const state = w.state === 'busy' ? 'working' : w.state.replaceAll('_', ' ');
  return [state, 'Last seen ' + fmtTime(w.last_seen), 'Version ' + w.version,
    w.frames_last_24h + ' in 24 hours', w.note, w.reports[0]?.message].filter(Boolean).join(' · ');
}

function wirePictures(root) {
  const box = $('#setting-recent', root);
  const base = '/api/settings/picture-jobs';
  const helpers = $('#flow-workers', root);
  const workers = '/api/v1/images/workers';
  helpers.onclick = async event => {
    const id = event.target.dataset.report;
    if (id && await attempt(() => api('POST', workers + '/' + id + '/command', { command: 'report' }))) {
      event.target.textContent = 'Report requested';
    }
  };
  let last = '', timer, request = 0;
  async function show() {
    clearTimeout(timer);
    const current = ++request;
    const [jobs, list, status] = await Promise.all([api('GET', base), api('GET', workers + '?summary=1'), api('GET', base + '/api-status')].map(p => p.catch(() => null)));
    if (!box.isConnected || current !== request) return;
    if (status) {
      const why = status.available ? 'Ready' : status.unavailable_reason.replaceAll('_', ' ');
      const until = status.available_again_at ? ' until ' + fmtTime(status.available_again_at) : '';
      $('#picture-api-status', root).textContent = `${why}${until} · $${status.budget_left_today_usd.toFixed(2)} left today · $${status.budget_left_month_usd.toFixed(2)} left this month · about $${status.estimated_price_usd.toFixed(5)} per square image plus inputs`;
    }
    const rows = list?.workers.map(w => settingRow({
      name: w.name,
      description: flowWorkerDescription(w),
      control: `<button type="button" class="small" data-report="${esc(w.worker_id)}">Ask for a report</button>`,
    })).join('') || '<p class="settings-note">No helpers connected.</p>';
    if (helpers.innerHTML !== rows) helpers.innerHTML = rows;
    const html = !jobs ? '<p class="settings-note">Could not load jobs.</p>' : jobs.map(job => {
      const active = ['queued', 'running'].includes(job.status);
      const id = esc(job.job_id);
      return settingRow({
        name: job.job_id,
        detail: '<details><summary>Frame costs</summary>' + job.frames.map(f =>
          `<div>${esc(f.frame_id)} · ${esc(f.route || 'Waiting')} · ${esc(f.model || '—')} · ${f.cost_estimated ? 'estimated ' : ''}$${f.cost_usd.toFixed(6)}</div>`).join('') + '</details>',
        description: `${job.status} · ${job.frames_done}/${job.frames_total} done · ${job.provider === 'chatgpt' ? 'ChatGPT' : 'Google'} · ${fmtTime(job.created_at)}`,
        control: `<div class="setting-actions">${active ? `<button type="button" class="small" data-cancel="${id}">Cancel</button>` : ''}
          <button type="button" class="small danger" data-delete="${id}">Delete</button></div>`,
      });
    }).join('') || '<p class="settings-note">No picture jobs yet.</p>';
    if (html !== last) box.innerHTML = last = html;
    timer = setTimeout(showIfOpen, 5000);
  }
  function showIfOpen() { if (box.isConnected) show(); }
  box.onclick = async event => {
    const { cancel, delete: remove } = event.target.dataset;
    if (remove && !await confirmModal('Delete this job?', 'This stops the job and permanently deletes its pictures.', 'Delete')) return;
    if (!cancel && !remove) return;
    const url = cancel ? `${base}/${cancel}/cancel` : `${base}/${remove}`;
    if (await attempt(() => api(cancel ? 'POST' : 'DELETE', url))) showIfOpen();
  };
  show();
}

function limitsPage({ settings }) {
  const field = (id, key, unit) => instantRow('limits', id, key, settings[key], { unit });
  return settingsSection('Every run', field('step-limit', 'default_turn_limit') + field('time-limit', 'default_max_minutes', 'minutes'),
    'These are the defaults. A project can change them in its Setup tab.') +
    settingsSection('Stuck runs', field('stuck-minutes', 'stuck_minutes', 'minutes') + field('loop-repeats', 'loop_repeats', 'times'),
      'When a stuck run stops, its changes stay in the folder. Send a message to continue.') +
    settingsSection('Restore points', field('restore-size', 'backup_size_limit_mb', 'MB')) +
    // feat/idle-projects: the limits of keep going.
    keepGoingSettingsHtml(settings);
}

const PAID_PAGES = {
  claude: { cap: 'monthly_cap_usd', budget: 'default_budget_usd', cost: 'monthCost', paused: 'budgetPaused', label: 'Claude' },
  openrouter: { cap: 'openrouter_monthly_cap_usd', budget: 'openrouter_default_budget_usd', cost: 'openRouterMonthCost', paused: 'openRouterBudgetPaused', label: 'OpenRouter' },
  openai: { cap: 'openai_monthly_cap_usd', budget: 'openai_default_budget_usd', cost: 'openAiMonthCost', paused: 'openAiBudgetPaused', label: 'OpenAI API' },
};

export function updateSpending(root, page, context) {
  const summary = $('[data-spent]', root);
  if (!summary || !PAID_PAGES[page]) return;
  const config = PAID_PAGES[page];
  const cap = context.settings[config.cap];
  const cost = Number(context[config.cost] ?? 0);
  summary.textContent = `${page === 'openai' ? 'about ' : ''}${fmtCost(cost)} of ${fmtCost(cap)}`;
  const bar = $('progress', root);
  bar.max = cap;
  bar.value = Math.min(cap, cost);
  $('[data-cap-paused]', root).hidden = !context[config.paused];
}

function paidAgentPage(page, context) {
  const { settings, modelOptions } = context;
  const config = PAID_PAGES[page];
  const claude = page === 'claude';
  const field = (id, key, options = {}) => instantRow(page, id, key, settings[key], { unit: 'USD', ...options });
  const defaults = (claude ? instantRow(page, 'default-model', 'claude_default_choice', settings.claude_default_choice,
    { inputId: 'default_model', options: modelOptions, detail: '<div class="field-msg bad" data-model-error role="status"></div>' }) : '') +
    field('run-budget', config.budget, claude ? {} : { inputId: `${page}-run-budget` }) +
    (page === 'openai' ? field('voice-minutes', 'voice_minutes_per_day', { unit: 'minutes', inputId: 'voice-minutes-per-day' }) : '');
  const spending = pageRow(page, 'spending', {
    control: '<span data-spent></span>',
    detail: `<progress aria-label="Monthly spending"></progress>
      <div class="setting-cap-paused" data-cap-paused hidden>
        <span>${claude ? 'Claude schedules are paused because they reached the monthly cap.' : `${config.label} sessions are paused. Raise the cap here to resume, or wait until next month.`}</span>
        ${claude ? button('resume-claude-budget', 'Resume schedules') : ''}
      </div>`,
  });
  const keyHelp = claude ? 'Create a key in the <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">Claude Console</a>. Usage is billed to that account.'
    : page === 'openai' ? 'Create a key on the <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">OpenAI platform</a>. Saving also signs in a separate Codex home for paid API use. Codex CLI is installed under Settings → ChatGPT. Your key is stored in this app’s data folder and is never included in backups.'
    : 'Create a key in <a href="https://openrouter.ai/keys" target="_blank" rel="noopener">OpenRouter</a>. Your key is stored in this app’s data folder.';
  const credential = claude ? claudeKeyHtml(settings) : page === 'openai' ? openAiSettings(settings) : openRouterSettings(settings);
  return settingsSection('API key', credential, keyHelp) +
    settingsSection('Defaults', defaults) +
    settingsSection('Spending', availabilityBoxHtml(page, page, context) + field('monthly-cap', config.cap,
      claude ? {} : { inputId: `${page}-monthly-cap` }) + spending);
}

const githubPage = ({ settings }) => settingsSection('Repository access', githubTokenHtml(settings),
  'Create a <a href="https://github.com/settings/tokens" target="_blank" rel="noopener">fine-grained token</a> for the repositories you choose. Set <b>Contents</b> and <b>Pull requests</b> to <b>Read and write</b>. A classic token with the <b>repo</b> scope also works.');

function mcpCommand(base) {
  const url = `${base}/api/mcp`;
  return commandBox(`claude mcp add --transport http agent-runner ${/^https?:\/\/\[/.test(base) ? `"${url}"` : url}`);
}

function webAddressSuggestion(base) {
  const origin = globalThis.location?.origin;
  if (!origin) return '';
  return `<div class="setting-actions" data-web-address-suggestion${origin === base ? ' hidden' : ''}>
    <span>You opened the app at ${esc(origin)}. Use it as the web address?</span>
    <button type="button" data-use-web-address>Use this address</button>
  </div>`;
}

function wireWebAddress(root, { publicUrl, saveSetting = api }, refreshApps) {
  const form = $('#web-address-form', root);
  const suggestion = $('[data-web-address-suggestion]', root);
  const use = $('[data-use-web-address]', root);
  let saving = false;
  async function save(value) {
    if (saving) return;
    saving = true;
    try {
      if (!await confirmModal('Change the web address?', 'Apps connected with the old address must connect again.', 'Save address', false)) return;
      const result = await attempt(() => saveSetting('PUT', '/api/settings/web-address', { web_address: value }), 'Web address saved.');
      if (!result || !root.isConnected) return;
      const base = result.web_address || publicUrl;
      if (form) form.elements.web_address.value = result.web_address;
      if (suggestion) suggestion.hidden = location.origin === base;
      const command = $('[data-mcp-connection]', root);
      if (command) command.innerHTML = mcpCommand(base);
      for (const resource of $$('[data-resource-path]', root)) resource.textContent = base + resource.dataset.resourcePath;
      refreshApps?.();
    } finally {
      saving = false;
    }
  }
  if (form) form.onsubmit = (event) => {
    event.preventDefault();
    return save(form.elements.web_address.value.trim());
  };
  if (use) use.onclick = () => save(location.origin);
}

function claudeCodePage({ serverMode, publicUrl, port, settings }) {
  const base = serverMode ? settings.web_address || publicUrl : `http://127.0.0.1:${port}`;
  const connect = pageRow('claude-code', 'connection', {
    detail: `<div data-mcp-connection>${mcpCommand(base)}</div>
      <p class="settings-note">In Claude Code, use <code>/mcp</code> to connect and approve access in your browser.</p>
      ${serverMode ? webAddressSuggestion(base) : ''}`,
  });
  const connected = settingsSection('Connected apps',
    '<div id="setting-connected-apps" tabindex="-1"><div id="connected-app-list" aria-live="polite"></div></div>');
  const tokens = settingsSection('Access tokens for scripts', `<div id="setting-access-tokens" tabindex="-1"><div id="token-list"></div></div>
    <form data-agent-link>
      ${pageRow('claude-code', 'agent-link', {
        labelFor: 'agent-link-name',
        control: '<div class="setting-actions"><input type="text" id="agent-link-name" maxlength="47" placeholder="Link name" required><button type="submit" class="primary">Make link</button></div>',
        detail: '<div id="agent-link-result" role="status"></div>',
      })}
    </form>
    <form data-token-create>
      ${pageRow('claude-code', 'make-token', {
        labelFor: 'token-name',
        control: '<div class="setting-actions"><input type="text" id="token-name" maxlength="60" placeholder="Token name" required><button type="submit" class="primary" id="token-make">Make an access token</button></div>',
        detail: '<div id="token-result" role="status"></div>',
      })}
    </form>`, `Use a bearer token in scripts that call <code data-resource-path="/api/mcp">${esc(base)}/api/mcp</code> or <code data-resource-path="/api/v1">${esc(base)}/api/v1</code>.`);
  return `<div id="claude-code">${settingsSection('Connection', connect)}${connected}${tokens}</div>`;
}

/**
 * Who made an access token or connected an app, in the web version (the desktop version has no people): an owner,
 * someone who is a Member now (then it does not work until they are an owner again), someone removed since, or nobody
 * known for the ones made before Subcrew kept it. made: "Made" or "Connected".
 */
export function madeByText(made, maker) {
  if (!maker) return ` · Who ${made === 'Made' ? 'made' : 'connected'} it is not known`;
  if (!maker.role) return ' by someone who was removed · Not working';
  return maker.role === 'owner' ? ` by ${maker.name}` : ` by ${maker.name} · Not working while ${maker.name} is a Member`;
}

function wireConnectedApps(root, { serverMode = false } = {}) {
  const box = $('#connected-app-list', root);
  let latestRequest = 0;
  async function showApps() {
    const request = ++latestRequest;
    const apps = await api('GET', '/api/connected-apps').catch(() => null);
    if (!root.isConnected || request !== latestRequest) return;
    if (!apps) {
      box.innerHTML = '<p class="settings-note field-msg bad">Connected apps could not be loaded.</p>';
      return;
    }
    box.innerHTML = apps.length ? apps.map((app) => settingRow({
      name: app.name,
      description: `${app.scope === 'read write' ? 'View and change' : 'View only'} · Connected ${fmtTime(app.created_at)}${serverMode ? madeByText('Connected', app.made_by) : ''} · ${app.last_used ? `Last used ${fmtTime(app.last_used)}` : 'Not used yet'}`,
      control: `<button type="button" class="small danger" data-disconnect="${esc(app.id)}">Disconnect</button>`,
    })).join('') : '<p class="settings-note">No connected apps yet.</p>';
    for (const disconnect of $$('[data-disconnect]', box)) disconnect.onclick = async () => {
      const app = apps.find(({ id }) => id === disconnect.dataset.disconnect);
      const ok = await confirmModal('Disconnect this app?', `<b>${esc(app.name)}</b> will lose its access to Claude Agent Runner.`, 'Disconnect', true);
      if (ok && await attempt(() => api('DELETE', `/api/connected-apps/${app.id}`), 'App disconnected.')) showApps();
    };
  }
  showApps();
  return showApps;
}

function wireAccessTokens(root, { serverMode = false } = {}) {
  const box = $('#token-list', root);
  const form = $('[data-token-create]', root);
  const name = $('#token-name', root);
  const make = $('#token-make', root);
  const result = $('#token-result', root);
  async function showTokens() {
    const tokens = await api('GET', '/api/access-tokens').catch(() => null);
    if (!root.isConnected) return;
    if (!tokens) {
      box.innerHTML = '<p class="settings-note field-msg bad">The access tokens could not be loaded.</p>';
      return;
    }
    box.innerHTML = tokens.length ? tokens.map((token) => settingRow({
      name: token.name,
      description: `Made ${fmtTime(token.created_at)}${serverMode ? madeByText('Made', token.made_by) : ''} · ${token.last_used ? `Last used ${timeAgo(token.last_used)}` : 'Not used yet'} · ${token.sessions ?? 0} sessions started`,
      control: `<button type="button" class="small danger" data-revoke="${token.id}">Remove</button>`,
    })).join('') : '<p class="settings-note">No access tokens yet.</p>';
    for (const remove of $$('[data-revoke]', box)) remove.onclick = async () => {
      const token = tokens.find(({ id }) => String(id) === remove.dataset.revoke);
      const ok = await confirmModal('Remove this access token?', `Scripts using <b>${esc(token.name)}</b> will lose their access.`, 'Remove', true);
      if (ok && await attempt(() => api('DELETE', `/api/access-tokens/${token.id}`), 'Access token removed.')) {
        const output = $('#agent-link-result', root);
        if (output?.dataset.tokenId === String(token.id)) output.replaceChildren();
        showTokens();
      }
    };
  }
  showTokens();
  const linkForm = $('[data-agent-link]', root);
  if (linkForm) linkForm.onsubmit = async event => {
    event.preventDefault();
    const input = $('#agent-link-name', root);
    const button = $('button', linkForm);
    const output = $('#agent-link-result', root);
    button.disabled = true;
    try {
      const made = await attempt(() => api('POST', '/api/access-tokens', { name: input.value.trim(), agent_link: true }));
      if (!made || !root.isConnected) return;
      input.value = '';
      output.innerHTML = `<p>Copy this link now. It is shown only once.</p>${commandBox(made.link)}`;
      output.dataset.tokenId = String(made.id);
      showTokens();
    } finally {
      button.disabled = false;
    }
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    make.disabled = true;
    try {
      const token = await attempt(() => api('POST', '/api/access-tokens', { name: name.value.trim() }));
      if (!token || !root.isConnected) return;
      name.value = '';
      result.innerHTML = `<p>Copy this header now. The token is shown only once.</p>
        ${commandBox(`Authorization: Bearer ${token.token}`)}`;
      showTokens();
    } finally {
      make.disabled = false;
    }
  };
}

function webAddressPage({ settings, publicUrl }) {
  return settingsSection('Web app', pageRow('web-address', 'web-address', {
    labelFor: 'web-address',
    control: `<form id="web-address-form" class="setting-actions">
      <input id="web-address" name="web_address" type="url" autocomplete="url" spellcheck="false" aria-describedby="setting-web-address-description" value="${esc(settings.web_address || '')}" placeholder="${esc(publicUrl)}">
      <button type="submit" class="primary">Save address</button>
    </form>`,
    detail: webAddressSuggestion(settings.web_address || publicUrl),
  }));
}

function sharePage({ serverMode, publicUrl, settings }) {
  if (serverMode) return settingsSection('Web access', pageRow('share', 'app-address', {
    detail: `${commandBox(settings.web_address || publicUrl || '')}<p class="settings-note">Each person gets their own sign-in: invite them under <a href="#/settings/people">People</a>. Everybody sees and works on the same projects.</p>`,
  }));
  return settingsSection('Share a copy', [
    pageRow('share', 'include-key', {
      labelFor: 'share-key', control: switchControl('id="share-key" aria-describedby="setting-include-key-description"' + (settings.has_api_key ? '' : ' disabled'), settings.has_api_key),
      detail: settings.has_api_key ? '' : '<p class="settings-note">No Claude API key is saved yet.</p>',
    }),
    pageRow('share', 'share-cap', { labelFor: 'share-cap', control: numberControl('id="share-cap" min="1"', 20, 'USD') }),
    pageRow('share', 'share-zip', {
      control: button('share-make', 'Create the ZIP file', 'primary'),
      detail: `<p class="settings-note">Send the file privately, for example on a USB stick or in a private message. A Claude API key found online can be blocked and stop the app on all computers using the key.</p>
        <p class="settings-note">On their computer, they sign in under Settings → ChatGPT or Settings → Kimi. Everyone shares the subscription’s usage limits.</p>
        <div class="field-msg" id="share-result" role="status"></div>`,
    }),
  ].join(''), 'They unzip the file and double-click <b>start.bat</b>. Your projects, history and settings stay here.');
}

function wireShare(root) {
  const make = $('#share-make', root);
  const out = $('#share-result', root);
  make.onclick = async () => {
    make.disabled = true;
    out.className = 'field-msg';
    out.textContent = 'Creating the ZIP file…';
    try {
      const r = await api('POST', '/api/share-copy', { include_key: $('#share-key', root).checked, monthly_cap_usd: $('#share-cap', root).value });
      out.className = 'field-msg ok';
      out.innerHTML = `Saved on your Desktop <b>${esc(r.file)}</b> (${(r.bytes / 1024 / 1024).toFixed(1)} MB, ${r.include_key ? 'with your Claude API key' : 'without an API key'}${r.monthly_cap_usd ? `, monthly limit $${esc(r.monthly_cap_usd)}` : ''}). ${button('share-show', 'Show in folder', 'small')}`;
      $('#share-show', out).onclick = () => attempt(() => api('POST', '/api/share-copy/show'));
    } catch (error) {
      out.className = 'field-msg bad';
      out.textContent = error.message;
    } finally {
      make.disabled = false;
    }
  };
}

function movePage() {
  return settingsSection('Move the app', [
    pageRow('move', 'shut-down', { control: '<a href="#/settings/help/shutdown" class="btn">Go to Shut down app</a>' }),
    pageRow('move', 'app-folder', {
      control: button('open-app', 'Open app folder'),
      detail: '<span class="mono" id="app-folder">Checking…</span>',
    }),
    pageRow('move', 'start', {
      detail: '<p class="settings-note">A desktop icon is created there. If you use ChatGPT, Kimi or Antigravity, open Settings on the other computer to check each agent’s sign-in.</p>',
    }),
  ].join(''), 'The app folder holds your settings, API key, history, memory and its own project folders. To move to the web version, use <a href="#/settings/backup">Backup and restore</a>.') +
    settingsSection('Project folders', pageRow('move', 'outside-folders', { detail: '<div id="outside-projects"></div>' }));
}

function wireMove(root) {
  const folder = $('#app-folder', root);
  const box = $('#outside-projects', root);
  $('#open-app', root).onclick = () => attempt(() => api('POST', '/api/open', { what: 'app' }));
  api('GET', '/api/diagnostics').then((d) => { folder.textContent = d.app_folder; }).catch(() => { folder.textContent = 'Could not load the app folder.'; });
  async function showOutsideProjects() {
    let projects;
    try {
      projects = await api('GET', '/api/projects');
    } catch {
      box.textContent = 'Could not load project folders.';
      return;
    }
    if (!root.isConnected) return;
    const outside = projects.filter((project) => !project.folder_in_app);
    box.innerHTML = outside.length ? outside.map((p) => `<div class="setting-outside-folder">
      <div><a href="#/project/${p.id}/setup">${esc(p.name)}</a><div class="muted small mono">${esc(p.folder)}</div></div>
      ${p.folder_exists ? `<button type="button" class="small" data-move="${p.id}" ${p.active_run_id ? 'disabled title="Wait until the active run has finished"' : ''}>Move into the app folder</button>` : '<span class="muted small">Folder not found</span>'}
    </div>`).join('') : '<p class="field-msg ok">All project folders are inside the app folder and will be copied.</p>';
    for (const move of $$('[data-move]', box)) move.onclick = async () => {
      const p = outside.find(({ id }) => String(id) === move.dataset.move);
      const ok = await confirmModal('Move the project folder into the app folder?',
        `<b>${esc(p.folder)}</b> moves into the app’s projects folder. Close any program using the folder first. The next run of <b>${esc(p.name)}</b> starts a fresh session and uses the project memory.`, 'Move folder', false);
      if (!ok) return;
      move.disabled = true;
      await attempt(() => api('POST', `/api/projects/${p.id}/move-into-app`), `“${p.name}” was moved into the app folder.`);
      showOutsideProjects();
    };
  }
  showOutsideProjects();
}

function helpPage({ serverMode, canRestart }) {
  const action = (row, id, name, style, detail) => pageRow('help', row, { control: button(id, name, style), detail });
  const actions = [
    ...(serverMode ? [] : [action('logs', 'open-logs', 'Open log folder'), action('open-data', 'open-data', 'Open data folder')]),
    ...(canRestart ? [action('restart', 'restart', 'Restart app')] : []),
    ...(serverMode ? [] : [action('shutdown', 'shutdown', 'Shut down app', 'danger',
      '<p class="settings-note">Start it again from the Claude Agent Runner desktop icon or start.bat.</p>')]),
  ];
  return settingsSection('Status', '<div id="diag" aria-live="polite"><p class="settings-note">Checking…</p></div>') +
    (actions.length ? settingsSection('Actions', actions.join('')) : '');
}

function wireHelp(root, { shutdown, onRows }) {
  const diag = $('#diag', root);
  api('GET', '/api/diagnostics').then((d) => {
    const fact = (id, value) => pageRow('help', id, { control: value });
    diag.innerHTML = [
      d.paused_since ? `<p class="settings-note">Paused for an update since ${new Date(d.paused_since).toTimeString().slice(0, 5)}</p>` : '',
      fact('app-version', esc(d.app_version)),
      fact('claude-engine', `${d.agent_engine.binaryFound ? '✓ ' : ''}Claude Agent SDK ${esc(d.agent_engine.version ?? 'missing')}`),
      fact('node-version', esc(d.node_version)),
      fact('git-version', d.git_version ? `✓ ${esc(d.git_version)}` : 'Not installed. The agent uses PowerShell.'),
      fact('platform', esc(d.platform)),
      fact('disk-space', d.free_disk_gb == null ? '—' : `${esc(d.free_disk_gb)} GB${d.free_disk_gb < 2 ? ' <span class="field-msg bad">(low)</span>' : ''}`),
      fact('app-folder', `<span class="mono">${esc(d.app_folder)}</span>`),
      fact('data-folder', `<span class="mono">${esc(d.data_folder)}</span>`),
    ].join('');
    onRows();
  }).catch(() => { diag.innerHTML = '<p class="settings-note field-msg bad">Diagnostics are unavailable.</p>'; });
  for (const what of ['logs', 'data']) {
    const open = $(`#open-${what}`, root);
    if (open) open.onclick = () => attempt(() => api('POST', '/api/open', { what }));
  }
  const restart = $('#restart', root);
  if (restart) restart.onclick = async () => {
    if (!await confirmModal('Restart the app?', 'Active runs will stop. The page reconnects in a few seconds.', 'Restart', false)) return;
    await api('POST', '/api/restart').catch(() => {});
    toast('Restarting…');
  };
  const stop = $('#shutdown', root);
  if (stop) stop.onclick = shutdown;
}

const pages = {
  general: generalPage,
  limits: limitsPage,
  'task-levels': taskLevelsPage,
  chatgpt: (context) => subscriptionSettingsHtml('chatgpt', context),
  kimi: (context) => subscriptionSettingsHtml('kimi', context),
  antigravity: (context) => subscriptionSettingsHtml('antigravity', context),
  claude: (context) => paidAgentPage('claude', context),
  openai: (context) => paidAgentPage('openai', context),
  openrouter: (context) => paidAgentPage('openrouter', context),
  github: githubPage,
  'picture-jobs': picturesPage,
  'claude-code': claudeCodePage,
  people: peoplePage,
  account: accountPage,
  'sign-in': signInSettingsPage,
  'web-address': webAddressPage,
  share: sharePage,
  backup: backupSettingsHtml,
  move: movePage,
  help: helpPage,
};

export function settingsPageHtml(page, context) {
  const { title, subtitle } = SETTINGS_PAGES[page];
  const result = pages[page](context);
  const { actions = '', content } = typeof result === 'string' ? { content: result } : result;
  return `<article class="settings-page" data-settings-page="${page}">
    <a class="settings-index-link btn ghost" href="#/settings">${settingsIcon('chevron')} Settings</a>
    <header class="settings-page-header">
      <div><h1 tabindex="-1">${esc(title)}</h1><p>${esc(subtitle)}</p></div>
      ${actions}
    </header>
    ${content}
  </article>`;
}

export function wireSettingsPage(root, page, context) {
  const { settings, serverMode, refresh, onSave } = context;
  wireCopyButtons(root);
  wireInstantSettings(root, { request: context.saveSetting ?? api, onSaved: onSave });
  if (page === 'general' || page === 'account') {
    $('#appearance', root)?.addEventListener('change', (event) => globalThis.appTheme.set(event.currentTarget.value));
  }
  if (page === 'task-levels') {
    wireTaskLevelSettings(root, context);
    wireStandInOrder(root, context);
  }
  const checkAgain = ['chatgpt', 'kimi', 'antigravity'].includes(page) ? wireSubscriptionSettings(root, page, context) : null;
  if (SETTINGS_PAGES[page].agent) wireAvailability(root, { ...context, afterTurnOn: checkAgain });
  if (PAID_PAGES[page]) {
    updateSpending(root, page, context);
    if (page === 'claude') {
      wireClaudeKey(root, { masked: settings.api_key_masked, onChange: () => context.onClaudeKeyChanged(root) });
      $('#resume-claude-budget', root).onclick = async () => {
        if (await attempt(() => api('POST', '/api/budget/resume'), 'Schedules resumed')) await refresh();
      };
    } else if (page === 'openai') {
      wireOpenAiSettings($('#openai-settings', root), { masked: settings.openai_key_masked, onChange: context.onOpenAiKeyChanged });
    } else {
      wireOpenRouterSettings($('#openrouter-settings', root), { masked: settings.openrouter_key_masked, onChange: context.onOpenRouterKeyChanged });
    }
  }
  if (page === 'picture-jobs') wirePictures(root);
  if (page === 'github') wireGitHubToken(root, { masked: settings.github_token_masked, onChange: refresh });
  if (page === 'claude-code') {
    const refreshApps = wireConnectedApps(root, { serverMode });
    wireAccessTokens(root, { serverMode });
    if (serverMode) wireWebAddress(root, context, refreshApps);
  }
  // Sign-in and accounts, part 3: People (owners), Your account (everyone with an account) and the web address.
  if (page === 'people') wirePeople(root, { onSelfChanged: context.onRoleChanged });
  if (page === 'account') wireAccount(root, { me: context.me, onSaved: () => refresh?.() });
  if (page === 'sign-in') wireSignInSettings(root, { me: context.me, onAccountSaved: refresh });
  if (page === 'web-address') wireWebAddress(root, context);
  if (page === 'share' && !serverMode) wireShare(root);
  if (page === 'backup') wireBackup(root, context);
  if (page === 'move') wireMove(root);
  if (page === 'help') wireHelp(root, context);
}
