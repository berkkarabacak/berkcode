import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  composerChoicesHtml, wireComposerChoices, githubCardHtml, composerHtml, summarizeSteps, SHOWN_SYSTEM,
} from '../public/js/chat.js';
// feat/activity-log: step times in the chat.
import {
  logStepKind, stepDuration, stepTime, stepTimesOf, stepTimeText, stepsTimeSuffix, unionMs, workingStepText,
} from '../public/js/activity.js';

function choice(value) {
  return {
    value,
    disabled: false,
    listeners: {},
    addEventListener(type, listener) {
      this.listeners[type] = listener;
    },
  };
}

function choiceRoot(model, effort = null) {
  return {
    querySelector(selector) {
      return selector === '#composer-model' ? model : selector === '#composer-effort' ? effort : null;
    },
  };
}

function optionValues(html, id) {
  const select = html.match(new RegExp(`<select id="${id}"[\\s\\S]*?<\\/select>`))?.[0] ?? '';
  return [...select.matchAll(/<option value="([^"]*)"/g)].map((match) => match[1]);
}

const kimi = {
  id: 17,
  agent: 'kimi',
  model: 'kimi-code/k3.1-pro',
  effort: 'max',
  limits: { model: 'kimi-code/k3.1-pro', effort: 'max', maxTurns: 50, maxMinutes: 60 },
};
const kimiInfo = {
  preferredModel: 'kimi-code/k3.1-pro',
  models: [
    { id: 'kimi-code/k3.1-pro', name: 'K3.1 Pro' },
    { id: 'kimi-code/k2.5', name: 'K2.5' },
  ],
};

test('the automatic model chip names the current model without pinning it', () => {
  const html = composerChoicesHtml({ ...kimi, model: null }, kimiInfo);
  assert.ok(html.includes('<option value="" selected>Automatic (now K3.1 Pro)</option>'));
  assert.doesNotMatch(html, /k3\.1-pro" selected/);
});

test('the model chip lists the agent models and a change saves the project model', async (t) => {
  const html = composerChoicesHtml(kimi, kimiInfo);
  assert.deepEqual(optionValues(html, 'composer-model'), ['', 'kimi-code/k3.1-pro', 'kimi-code/k2.5']);
  assert.match(html, /<option value="kimi-code\/k3\.1-pro" selected>k3\.1-pro<\/option>/);

  const model = choice(kimi.model);
  const effort = choice('max');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ method: options.method, url, body });
    return Response.json({ ...kimi, ...body });
  });
  let saved = null;
  wireComposerChoices(choiceRoot(model, effort), { ...kimi }, kimiInfo, (updated) => (saved = updated));
  model.value = 'kimi-code/k2.5';
  await model.listeners.change();

  assert.deepEqual(calls, [{ method: 'PUT', url: '/api/projects/17', body: { model: 'kimi-code/k2.5' } }]);
  assert.equal(saved.model, 'kimi-code/k2.5');
  assert.equal(model.disabled, false);
});

test('Kimi offers low, high and max, and the effort chip saves a new level', async (t) => {
  const html = composerChoicesHtml(kimi, kimiInfo);
  assert.deepEqual(optionValues(html, 'composer-effort'), ['low', 'high', 'max']);
  assert.match(html, /<option value="max" selected>Max<\/option>/);

  const model = choice(kimi.model);
  const effort = choice('max');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ method: options.method, url, body });
    return Response.json({ ...kimi, ...body });
  });
  wireComposerChoices(choiceRoot(model, effort), { ...kimi }, kimiInfo);
  effort.value = 'high';
  await effort.listeners.change();

  assert.deepEqual(calls, [{ method: 'PUT', url: '/api/projects/17', body: { effort: 'high' } }]);
});

test('ChatGPT offers only the selected model’s reasoning levels and saves a choice', async (t) => {
  const project = { id: 23, agent: 'codex', model: 'gpt-5.6-sol', effort: 'high', limits: { effort: 'high' } };
  const info = {
    models: [
      { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', efforts: ['low', 'high'], defaultEffort: 'high' },
    ],
  };
  assert.deepEqual(optionValues(composerChoicesHtml(project, info), 'composer-effort'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(optionValues(composerChoicesHtml({ ...project, model: 'gpt-5.6-terra' }, info), 'composer-effort'), ['low', 'high']);

  const model = choice(project.model);
  const effort = choice('high');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ method: options.method, url, body });
    return Response.json({ ...project, ...body });
  });
  wireComposerChoices(choiceRoot(model, effort), { ...project }, info);
  effort.value = 'xhigh';
  await effort.listeners.change();

  assert.deepEqual(calls, [{ method: 'PUT', url: '/api/projects/23', body: { effort: 'xhigh' } }]);
});

const githubProject = { github_repo: 'berkkarabacak/berkcode', github_base: 'main' };
const githubRun = (state = 'open') => ({
  id: 149,
  github: {
    branch: 'agent/17-149-13febcab',
    commit: '13febcab0123456789',
    pull_request: { number: 19, state, url: 'https://github.com/berkkarabacak/berkcode/pull/19' },
  },
});

test('the GitHub card uses the latest GitHub run and links its PR, branch and short commit', () => {
  const older = { id: 148, github: { branch: 'agent/old', commit: 'aaaaaaa1111111', pull_request: { number: 18, state: 'open' } } };
  const html = githubCardHtml([githubRun('draft'), older], githubProject);
  assert.match(html, /main <span class="github-arrow">←<\/span> agent\/17-149-13febcab/);
  assert.match(html, />#19<\/a><span class="github-pr-state draft">Draft<\/span>/);
  assert.match(html, />13febca<\/a>/);
  assert.match(html, /class="btn small github-view-pr" href="https:\/\/github\.com\/berkkarabacak\/berkcode\/pull\/19" target="_blank" rel="noopener">View PR<\/a>/);
  assert.doesNotMatch(html, /#18|agent\/old/);
});

test('the GitHub card labels open, draft, merged and closed pull requests', () => {
  for (const state of ['open', 'draft', 'merged', 'closed']) {
    const label = state[0].toUpperCase() + state.slice(1);
    assert.match(githubCardHtml([githubRun(state)], githubProject), new RegExp(`class="github-pr-state ${state}">${label}<`));
  }
});

test('the GitHub card is hidden without GitHub run data', () => {
  assert.equal(githubCardHtml([], githubProject), '');
  assert.equal(githubCardHtml([{ id: 1 }, { id: 2, github: null }], githubProject), '');
  assert.equal(githubCardHtml([{ id: 1, github: { error: 'Not saved' } }], githubProject), '');
  assert.equal(githubCardHtml([githubRun()], { github_base: 'main' }), '');
});

test('the composer links its session limits to Setup and tool groups summarise their work', () => {
  const html = composerHtml(kimi, true);
  assert.match(html, /href="#\/project\/17\/setup" title="Open project Setup">Kimi · 50 steps · 60 min per session<\/a>/);
  assert.ok(html.indexOf('</form>') < html.indexOf('class="suggestions"'));
  assert.doesNotMatch(html, /icon-folder/);
  assert.equal(summarizeSteps([
    { type: 'tool', content: 'Edit index.html' },
    { type: 'tool', content: 'Write style.css' },
    { type: 'tool', content: '$ npm test' },
    { type: 'tool', content: '$ node --check app.js' },
    { type: 'tool', content: 'PS> git status' },
  ]), 'Edited 2 files, ran 3 commands');
});

// feat/agent-stand-in: while another agent does the work, the chips and the summary say so and cannot change its model.
test('while another agent does the work, the composer names both agents and its choices are read-only', () => {
  const away = { ...kimi, home_agent: 'codex', home_model: 'gpt-fixture', home_effort: 'high' };
  const html = composerChoicesHtml(away, kimiInfo);
  assert.match(html, /<select id="composer-model" aria-label="Model" title="Kimi does this project&#39;s work instead of ChatGPT for now\. Choose ChatGPT&#39;s model and thinking in Setup\." disabled>/);
  assert.match(html, /<select id="composer-effort"[^>]* disabled>/);
  assert.match(composerHtml(away, false), />Kimi \(instead of ChatGPT for now\) · 50 steps · 60 min per session<\/a>/);
  // While its message waits (the agent it is on cannot take work either), the title says what for.
  const waits = { ...away, queued: [{ held_reason: 'Waiting for ChatGPT: out of usage until today 21:00.' }] };
  assert.match(composerChoicesHtml(waits, kimiInfo), /title="Waiting for ChatGPT: out of usage until today 21:00\. Choose ChatGPT&#39;s model and thinking in Setup\." disabled>/);
  // Back on its own agent, nothing changes.
  const home = { ...kimi, home_agent: null };
  assert.doesNotMatch(composerChoicesHtml(home, kimiInfo), /disabled/);
  assert.match(composerHtml(home, false), />Kimi · 50 steps/);
});

// feat/agent-stand-in: the notes the app writes when another agent takes the work, or the own agent takes it back.
test('the chat shows the notes about another agent doing the work and the own agent taking it back', () => {
  for (const note of [
    "ChatGPT is out of usage until Wed 10 Dec, 09:00. Kimi does this project's new work until then.",
    "ChatGPT is out of credit. Kimi does this project's new work until it is back.",
    "ChatGPT is available again, so it takes this project's work back from Kimi.",
    "ChatGPT took this project's work back from Kimi.",
    "Kimi does this project's new work, continuing from ChatGPT.",
  ]) assert.match(note, SHOWN_SYSTEM);
  assert.doesNotMatch('Saving a restore point of the project folder…', SHOWN_SYSTEM);
});

// feat/activity-log: step times in the chat.
test('the folded summary keeps its counts and the step kinds follow the same rules', () => {
  assert.equal(summarizeSteps([
    { type: 'tool', content: 'Read README.md' },
    { type: 'tool', content: 'Web search: node sqlite' },
    { type: 'tool', content: 'Grep TODO' },
    { type: 'memory', content: 'Saved a note' },
    { type: 'tool', content: 'Something else' },
  ]), summarizeSteps([
    { type: 'tool', content: 'Read README.md' },
    { type: 'tool', content: 'Fetch https://example.com' },
    { type: 'tool', content: 'Search files' },
    { type: 'memory', content: 'Saved a note' },
    { type: 'tool', content: 'Another tool' },
  ]));
  const kinds = [
    ['Edit index.html', 'edit'], ['Write style.css', 'edit'], ['$ npm test', 'command'], ['PS> git status', 'command'],
    ['Bash: ls', 'command'], ['Read app.js', 'read'], ['Web search: x', 'web'], ['Fetch https://a.b', 'web'],
    ['Grep TODO', 'search'], ['Find files *.js', 'search'], ['Memory: plan', 'memory'], ['todo_write', 'other'],
  ];
  for (const [content, kind] of kinds) assert.equal(logStepKind({ type: 'tool', content }), kind, content);
  assert.equal(logStepKind({ type: 'memory', content: 'Saved' }), 'memory');
  assert.equal(logStepKind({ type: 'tool', content: '$ npm test\nmore output' }), 'command', 'only the first line counts');
});

test('a step shows its exact time, or an estimate up to the next line, and short steps say <1s', () => {
  assert.deepEqual(stepTimeText({ ms: 45_000, exact: true }), { text: '45s', title: 'Took 45s' });
  assert.deepEqual(stepTimeText({ ms: 130_000, exact: true }), { text: '2m 10s', title: 'Took 2m 10s' });
  assert.deepEqual(stepTimeText({ ms: 300, exact: true }), { text: '<1s', title: 'Took <1s' });
  assert.deepEqual(stepTimeText({ ms: 12_000, exact: false }), { text: '~12s', title: 'About 12s: the time until the next line' });
  assert.deepEqual(stepTimeText({ ms: null }), { text: '', title: '' });
  assert.equal(stepDuration(null), '');

  const record = stepTime({ log_seq: 4, kind: 'command', is_test: 1, started_at: '2026-12-07T10:00:00.000Z', ended_at: '2026-12-07T10:00:45.000Z', duration_ms: 45_000, status: 'ok' });
  assert.deepEqual(record, { kind: 'command', startMs: Date.parse('2026-12-07T10:00:00.000Z'), endMs: Date.parse('2026-12-07T10:00:45.000Z'), ms: 45_000, status: 'ok', isTest: true, label: null });
  assert.equal(stepTime({ kind: 'edit', started_at: '2026-12-07T10:00:00.000Z', ended_at: null }).ms, null, 'a step that has not ended has no time');
  assert.equal(stepTime({ kind: 'edit', started_at: '2026-12-07T10:00:00.000Z', ended_at: '2026-12-07T10:00:03.000Z' }).ms, 3000);
  const byLine = stepTimesOf({ steps: [{ log_seq: 2, kind: 'read', started_at: '2026-12-07T10:00:00Z', ended_at: '2026-12-07T10:00:01Z', duration_ms: 1000 }, { log_seq: null, kind: 'other' }] });
  assert.deepEqual([...byLine.keys()], [2]);
  assert.equal(stepTimesOf({}).size, 0);
});

test('a folded group adds the time its steps took, counting parallel steps once', () => {
  const t0 = Date.parse('2026-12-07T10:00:00Z');
  assert.equal(unionMs([[t0, t0 + 10_000], [t0 + 5000, t0 + 20_000], [t0 + 30_000, t0 + 40_000]]), 30_000);
  assert.equal(unionMs([]), 0);
  const parallel = [
    { startMs: t0, ms: 60_000, exact: true },
    { startMs: t0 + 1000, ms: 60_000, exact: true },
    { startMs: t0 + 70_000, ms: 70_000, exact: true },
  ];
  assert.equal(stepsTimeSuffix(parallel), ' · 2m 11s');
  assert.equal(stepsTimeSuffix([{ startMs: t0, ms: 40_000, exact: false }]), ' · about 40s', 'an estimate says about');
  assert.equal(stepsTimeSuffix([{ startMs: t0, ms: 400, exact: true }]), '', 'under a second adds nothing');
  assert.equal(stepsTimeSuffix([{ startMs: t0, ms: null }]), '');
  assert.equal(summarizeSteps([{ type: 'tool', content: '$ npm test' }]) + stepsTimeSuffix(parallel), 'Ran 1 command · 2m 11s');
});

test('the working line says what the newest step is doing, or how long since it ended', () => {
  const now = Date.parse('2026-12-07T10:01:00Z');
  const started = now - 45_000;
  assert.equal(workingStepText({ kind: 'command', startMs: started, endMs: null }, now), 'Running a command · 45s');
  assert.equal(workingStepText({ kind: 'edit', startMs: started, endMs: null }, now), 'Editing a file · 45s');
  assert.equal(workingStepText({ kind: 'read', startMs: started, endMs: null }, now), 'Reading a file · 45s');
  assert.equal(workingStepText({ kind: 'web', startMs: started, endMs: null }, now), 'Looking on the web · 45s');
  assert.equal(workingStepText({ kind: 'mystery', startMs: started, endMs: null }, now), 'Using a tool · 45s');
  assert.equal(workingStepText({ kind: 'command', startMs: started, endMs: now - 12_000 }, now), 'Working · 12s since the last step');
  assert.equal(workingStepText(null, now), '', 'nothing before the first step');
  assert.equal(workingStepText({ kind: 'command', startMs: null }, now), '');
});
