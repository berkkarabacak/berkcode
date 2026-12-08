import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { agentStatusHtml, newProjectFormHtml, wireLevelPicker } from '../public/js/newProject.js';
import { openRouterProviderHtml } from '../public/js/openrouter.js';
import { parseTaskLevels } from '../public/js/taskLevels.js';

const appSource = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

test('New project has ordered logo cards, the essential fields, and one Create button', () => {
  const html = newProjectFormHtml({
    settings: { default_turn_limit: 37, default_max_minutes: 75, default_budget_usd: 6.5 },
    taskPrompt: 'Keep <this> instruction',
    scheduleHtml: '<div data-test-schedule></div>',
  });
  assert.match(html, /<h1>New project<\/h1>/);
  const order = ['codex', 'kimi', 'antigravity', 'openai', 'claude', 'openrouter'];
  const positions = order.map((agent) => html.indexOf(`data-agent-card="${agent}"`));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  for (const agent of order) assert.match(html, new RegExp(`agent-icon ${agent} standalone`));
  assert.ok(html.indexOf('for="new-project-name"') < html.indexOf('for="new-project-brief"'));
  assert.match(html, /<label for="new-project-brief">What should it build\?<\/label>/);
  assert.match(html, /<textarea[^>]*class="new-project-brief"/);
  assert.match(html, /name="folder"/);
  assert.equal((html.match(/type="submit"/g) ?? []).length, 1);
  assert.match(html, /<button class="primary" type="submit">Create<\/button>/);
  assert.match(html, /id="github-enabled" role="switch"/);
  assert.match(html, />Work on a GitHub repository<\/span>/);
  assert.match(html, /id="github-fields" class="new-project-github" hidden/);
  assert.match(html, /name="repo"[^>]*disabled/);
  assert.match(html, /name="base"[^>]*disabled/);

  const more = html.match(/<details class="advanced new-project-more">([\s\S]*?)<\/details>/)?.[1];
  assert.ok(more);
  assert.match(html, /<summary>More options<\/summary>/);
  assert.match(more, /id="agent-options"/);
  assert.match(more, /name="turn_limit"[^>]*value="37"/);
  assert.match(more, /name="max_minutes"[^>]*value="75"/);
  assert.match(more, /name="budget_usd"[^>]*value="6.5"/);
  assert.match(more, /data-test-schedule/);
  assert.match(more, /name="enabled" checked/);
  assert.match(more, /Keep &lt;this&gt; instruction/);

  const web = newProjectFormHtml({ serverMode: true });
  assert.doesNotMatch(web, /name="folder"/);
  assert.match(web, /id="github-enabled"/);
  assert.match(appSource, /repo: githubEnabled\.checked \? form\.repo\.value\.trim\(\) : ''/);
  assert.match(appSource, /budget\.hidden = !agent \|\| isSubscription\(agent\)/);
});

test('agent cards show readiness or a short reason linked to the right Settings page', () => {
  const info = {
    claude: { ready: true },
    codex: { installed: true, loggedIn: true },
    kimi: { installed: true, loggedIn: true },
    antigravity: { installed: true, loggedIn: true },
    openai: { ready: true },
    openrouter: { ready: true },
  };
  for (const agent of Object.keys(info)) assert.match(agentStatusHtml(agent, info), /✓ Ready/);
  for (const [agent, page] of [['claude', 'claude'], ['codex', 'chatgpt'], ['kimi', 'kimi'], ['antigravity', 'antigravity'], ['openai', 'openai'], ['openrouter', 'openrouter']]) {
    const unavailable = {
      ...info,
      [agent]: ['claude', 'openrouter', 'openai'].includes(agent) ? { ready: false } : { installed: false, loggedIn: false },
    };
    const html = agentStatusHtml(agent, unavailable);
    assert.doesNotMatch(html, /✓ Ready/);
    assert.match(html, new RegExp(`href="#/settings/${page}"`));
  }
  assert.match(agentStatusHtml('openrouter', { openrouter: { ready: true, paused_by_cap: true } }), /Monthly cap reached.*#\/settings\/openrouter/);
  assert.match(agentStatusHtml('codex', { codex: { installed: true, loggedIn: false } }), /Not signed in.*#\/settings\/chatgpt/);
  assert.match(agentStatusHtml('codex', { codex: { installed: true, loggedIn: true, outOfUsage: true } }), /accounts are resting.*#\/settings\/chatgpt/);
  assert.match(agentStatusHtml('claude', { claude: { ready: true, paused_by_cap: true } }), /Monthly cap reached.*#\/settings\/claude/);
  // feat/agent-stand-in: an agent that is out for a while says until when (amber, not an error).
  const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const out = {
    codex: { agent: 'codex', available: false, reason: 'usage', until, until_known: true },
    openrouter: { agent: 'openrouter', available: false, reason: 'credit', until },
  };
  const ready = { codex: { installed: true, loggedIn: true }, openrouter: { ready: true } };
  assert.match(agentStatusHtml('codex', ready, out), /^<span class="field-msg warn">ChatGPT is out of usage until .+\. <a[^>]+#\/settings\/chatgpt/);
  assert.match(agentStatusHtml('openrouter', ready, out), /field-msg warn">OpenRouter is out of credit \(the app tries again .+\)\./);
  assert.match(agentStatusHtml('codex', { codex: { installed: true, loggedIn: false } }, out), /Not signed in/, 'signing in comes first');
  assert.match(agentStatusHtml('codex', ready, { codex: { agent: 'codex', available: true } }), /✓ Ready/);
});

test('New project offers unselected levels that select agents, apply settings, and use ready backups', () => {
  const task_levels = JSON.stringify({ hard: { agent: 'codex', model: 'gpt-test', effort: 'max', backup: 'kimi' } });
  const html = newProjectFormHtml({ settings: { task_levels } });
  assert.ok(html.indexOf('How hard is the work?') < html.indexOf('Choose an agent', html.indexOf('<form')));
  const radioTags = html.match(/<input type="radio" name="task_level"[^>]+>/g);
  assert.deepEqual(radioTags.map((tag) => tag.match(/value="([^"]+)"/)[1]), ['hard', 'medium', 'easy']);
  assert.ok(radioTags.every((tag) => !tag.includes('checked')));
  assert.match(html, /Hard → ChatGPT · Medium → ChatGPT · Easy → Kimi.*href="#\/settings\/task-levels"/);

  const radio = (value) => {
    const listeners = {};
    return { value, checked: false, addEventListener: (type, fn) => { listeners[type] = fn; }, fire: (type) => listeners[type]() };
  };
  const hard = radio('hard');
  const codex = radio('codex');
  const kimi = radio('kimi');
  const note = { textContent: '' };
  const form = {
    querySelectorAll: (selector) => selector === '[name=task_level]' ? [hard] : [codex, kimi],
    querySelector: () => note,
  };
  const info = { codex: { installed: true, loggedIn: true }, kimi: { installed: true, loggedIn: true } };
  let choice;
  const picker = wireLevelPicker(form, parseTaskLevels(task_levels), { getInfo: () => info, onPick: (value) => { choice = value; } });
  assert.equal(picker.selected(), undefined);
  hard.checked = true;
  hard.fire('change');
  assert.equal(codex.checked, true);
  assert.deepEqual(choice, { agent: 'codex', model: 'gpt-test', effort: 'max' });
  info.codex.loggedIn = false;
  picker.apply();
  assert.equal(kimi.checked, true);
  assert.deepEqual({ ...choice, note: undefined }, { agent: 'kimi', model: '', effort: '', note: undefined });
  assert.match(note.textContent, /ChatGPT is not signed in, so its backup Kimi is selected/);
  kimi.fire('click');
  assert.equal(picker.selected(), undefined);
  assert.equal(note.textContent, '');
});

test('New project CSS uses flexible tracks and a two-card narrow layout without fixed-width fields', () => {
  assert.match(css, /\.new-project-agents \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(132px, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 600px\) \{[\s\S]*?\.new-project-agents \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.new-project-limits input \{ width: 100%; \}/);
  assert.match(css, /\.new-project-folder input \{ flex: 1; min-width: 0; \}/);
  assert.match(css, /\.new-project-agent-status \{[^}]*overflow-wrap: anywhere/);
});

test('OpenRouter provider preference offers the four choices and is shared by New project and Setup', () => {
  const html = openRouterProviderHtml('price');
  for (const [value, label] of [['automatic', 'Automatic (default)'], ['throughput', 'Fastest'], ['price', 'Cheapest'], ['latency', 'Lowest latency']]) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(html, new RegExp(`<option value="${value}"[^>]*>${escaped}</option>`));
  }
  assert.match(html, /<option value="price" selected>/);
  assert.equal((html.match(/ selected>/g) ?? []).length, 1);
  assert.match(openRouterProviderHtml('unknown'), /<option value="automatic" selected>/);
  assert.match(appSource, /openRouterModelHtml\(project\.model \|\| ''\) \+ openRouterProviderHtml\(project\.provider_sort\)/);
  assert.match(appSource, /provider_sort: form\.provider_sort\?\.value/);
});
