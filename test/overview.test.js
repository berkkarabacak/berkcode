// The start page: what GET /api/overview counts, the page's own wording, and the files its movement needs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-overview-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.RUNNER_SERVER = '';

const { db } = await import('../src/db.js');
const { createProject } = await import('../src/projects.js');
const { overview, firstSentence } = await import('../src/overview.js');
const { isOpenPath } = await import('../src/auth.js');
const { liveLine, agentNote, dotCount, niceTop, chartHtml } = await import('../public/js/home.js');

after(async () => {
  db.close();
  await removeFolder(tmp);
});

const HOUR = 3_600_000;
const now = new Date();
const addRun = (projectId, fields) => {
  const run = {
    trigger: 'chat', started_at: new Date(now - HOUR).toISOString(), ended_at: new Date(now - HOUR / 2).toISOString(), status: 'success',
    duration_ms: HOUR / 2, turns: 4, cost_usd: null, summary: null, changed_files: null, agent: 'kimi', conversation_id: null, ...fields,
  };
  const keys = Object.keys(run);
  db.prepare(`INSERT INTO runs(project_id, ${keys.join(', ')}) VALUES (?${', ?'.repeat(keys.length)})`).run(projectId, ...Object.values(run));
};

test('an app without work has every day and agent, and no results', () => {
  const o = overview(now);
  assert.equal(o.days.length, 30);
  assert.ok(o.days.every((d) => d.sessions === 0 && d.hours === 0));
  assert.deepEqual(o.agents.map((a) => a.agent).sort(), ['antigravity', 'claude', 'codex', 'kimi', 'openai', 'openrouter']);
  assert.deepEqual(o.latest, []);
  assert.deepEqual(o.working, []);
  assert.deepEqual(o.totals, { sessions: 0, finished: 0, steps: 0, hours: 0, cost_usd: 0, projects: 0, all_projects: 0 });
});

test('it counts the sessions of the last 30 days, by agent and by day', () => {
  const a = createProject({ name: 'Recipe box', folder: path.join(tmp, 'projects', 'a'), agent: 'kimi' });
  const b = createProject({ name: 'Invoice reader', folder: path.join(tmp, 'projects', 'b'), agent: 'claude' });
  addRun(a.id, { summary: 'An older result of the same project.' });
  addRun(a.id, { summary: '**Added** the [search](https://x.test). It finds recipes by ingredient.', changed_files: '{"added":["a.js"],"changed":["b.js"],"removed":[]}' });
  addRun(b.id, { agent: 'claude', status: 'failed', cost_usd: 1.25, duration_ms: HOUR });
  addRun(b.id, { agent: 'claude', status: 'skipped' });
  addRun(b.id, { agent: 'claude', started_at: new Date(now - 40 * 24 * HOUR).toISOString(), ended_at: new Date(now - 40 * 24 * HOUR).toISOString(), status: 'failed' });
  addRun(a.id, { status: 'running', ended_at: null, duration_ms: null });

  const o = overview(now);
  assert.equal(o.totals.sessions, 4);
  assert.equal(o.totals.finished, 2);
  assert.equal(o.totals.hours, 3); // twice half an hour, one hour, and the hour so far of the running one
  assert.equal(o.totals.cost_usd, 1.25);
  assert.equal(o.totals.projects, 2);
  assert.equal(o.days.reduce((sum, d) => sum + d.sessions, 0), 4);
  assert.equal(o.agents.find((x) => x.agent === 'claude').sessions, 1);
  assert.equal(o.latest.length, 1, 'one row per project: its newest result');
  assert.equal(o.latest[0].summary, 'Added the search. It finds recipes by ingredient.');
  assert.equal(o.latest[0].files, 2);
  assert.deepEqual(o.working.map((w) => [w.project, w.agent]), [['Recipe box', 'kimi']]);
});

test('a result shows one plain sentence, or more while it says too little', () => {
  assert.equal(firstSentence('## Done\n\n- Added `slots.mjs`. All 10 tests pass. The rest follows.'), 'Done Added slots.mjs. All 10 tests pass.');
  assert.equal(firstSentence('The booking page now takes payments. All tests pass.'), 'The booking page now takes payments.');
  assert.equal(firstSentence(null), '');
  assert.equal(firstSentence('a'.repeat(300)).length, 170);
});

test('the page says what happens now in plain words', () => {
  assert.equal(liveLine({ working: [], latest: [] }), 'Ready for the first project');
  assert.equal(liveLine({ working: [{ agent_label: 'Kimi', project: 'Recipe box' }], latest: [] }), 'Kimi is working on Recipe box');
  assert.equal(liveLine({ working: [{}, {}], latest: [] }), '2 agents are working right now');
  assert.match(liveLine({ working: [], latest: [{ ended_at: new Date().toISOString() }] }), /^All quiet now\. The last result came in /);
  assert.deepEqual(agentNote({ available: true, sessions: 1, hours: 0.2 }), ['ready', '<1 h', ' · 1 session']);
  assert.deepEqual(agentNote({ available: true, sessions: 0, hours: 0 }), ['ready', 'Ready']);
  assert.equal(agentNote({ available: false, reason: 'credit' })[1], 'Out of credit');
  assert.match(agentNote({ available: false, reason: 'usage', until: new Date(Date.now() + HOUR).toISOString() })[1], /^Resting until /);
  assert.equal(agentNote({ available: false, reason: 'usage', until: null }, true)[1], 'Working now');
});

test('dots and the chart follow the real hours', () => {
  assert.deepEqual([dotCount(0, 10), dotCount(0.1, 10), dotCount(5, 10), dotCount(10, 10), dotCount(3, 0)], [0, 1, 4, 7, 0]);
  assert.deepEqual([niceTop(0), niceTop(5), niceTop(9.4), niceTop(250)], [1, 6, 12, 300]);
});

test('a day without work has no bar: the chart uses no class name that the app styles elsewhere', () => {
  const day = (hours, i) => ({ day: `2026-12-${String(i + 1).padStart(2, '0')}`, sessions: hours ? 1 : 0, hours });
  const html = chartHtml(Array.from({ length: 30 }, (_, i) => day(i % 15 ? 3 : 0, i)));
  assert.equal(html.match(/class="is-quiet"/g).length, 2);
  const styles = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  for (const [, names] of html.matchAll(/class="([^"]*)"/g)) {
    for (const name of names.split(/\s+/).filter((n) => n && n !== 'sr-only')) {
      assert.doesNotMatch(styles, new RegExp(`^\\.${name}\\s*[,{]`, 'm'), name);
    }
  }
});

test('the sign-in page may load every file its movement needs, and nothing else opens with it', () => {
  const served = { '/vendor/paper-shaders/': 'node_modules/@paper-design/shaders/dist/', '/js/': 'public/js/' };
  const fileOf = (url) => {
    const [prefix, dir] = Object.entries(served).find(([start]) => url.startsWith(start));
    return path.join(ROOT, dir, url.slice(prefix.length));
  };
  const seen = new Set();
  const walk = (url) => {
    if (seen.has(url)) return;
    seen.add(url);
    assert.ok(isOpenPath('GET', url), `${url} is open before sign-in`);
    const source = fs.readFileSync(fileOf(url), 'utf8');
    for (const [, target] of source.matchAll(/^import\s[^;]*?from\s*["'](\.[^"']+)["']/gm)) walk(new URL(target, `http://x${url}`).pathname);
  };
  for (const url of ['/js/login.js', '/js/colours.js', '/vendor/paper-shaders/shader-mount.js', '/vendor/paper-shaders/shaders/mesh-gradient.js']) walk(url);
  for (const url of ['/js/home.js', '/js/motion.js', '/home.css', '/vendor/number-flow/index.mjs', '/vendor/paper-shaders/index.js', '/api/overview']) {
    assert.equal(isOpenPath('GET', url), false, url);
  }
});
