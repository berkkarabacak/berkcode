// feat/agent-stand-in: the words and controls the pages show while an agent is out of usage or credit and another
// agent takes its new work. Plain objects stand in for the page; no agent CLI runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answeredNote, availabilityByAgent, availabilitySentence, backWhen, effectiveLevelAgent, parseStandInOrder, restingLabel,
} from '../public/js/availability.js';
import {
  availabilityBanners, availabilityRowHtml, levelNowHtml, moveStandIn, scheduleAvailabilityNote, standInOrderOf, standInRows,
  wireAvailability, wireStandInOrder,
} from '../public/js/availabilityUi.js';

const inThreeHours = () => new Date(Date.now() + 3 * 3_600_000).toISOString();
const usage = (extra = {}) => ({ agent: 'codex', available: false, reason: 'usage', until: inThreeHours(), until_known: true, ...extra });
const signedIn = { installed: true, loggedIn: true };
const agentsInfo = { codex: signedIn, kimi: signedIn, antigravity: signedIn, openai: { ready: true }, claude: { ready: true }, openrouter: { ready: true } };

test('the stand-in order puts subscriptions first, then OpenAI API, with Claude and OpenRouter opt-in', () => {
  assert.deepEqual(parseStandInOrder(undefined), ['codex', 'antigravity', 'kimi', 'openai']);
  assert.deepEqual(parseStandInOrder('[]'), []);
  assert.deepEqual(parseStandInOrder('["kimi","gemini","kimi","claude"]'), ['kimi', 'claude']);
  const rows = standInRows('["kimi","openrouter"]');
  assert.deepEqual(rows.map(({ agent, on }) => [agent, on]), [['kimi', true], ['openrouter', true], ['codex', false], ['antigravity', false], ['openai', false], ['claude', false]]);
  assert.deepEqual(standInOrderOf(rows), ['kimi', 'openrouter']);
  const moved = moveStandIn(rows, 'codex', -1);
  assert.deepEqual(standInOrderOf(moved), ['kimi', 'openrouter']);
  assert.deepEqual(moved.map(({ agent }) => agent), ['kimi', 'codex', 'openrouter', 'antigravity', 'openai', 'claude']);
  assert.deepEqual(standInOrderOf(moveStandIn(rows, 'openrouter', -1)), ['openrouter', 'kimi']);
  // Moving past either end changes nothing.
  assert.equal(moveStandIn(rows, 'kimi', -1), rows);
  assert.equal(moveStandIn(rows, 'claude', 1), rows);
});

/** A Task levels page with only the order list, its status line and focus tracking. */
function orderPage() {
  const listeners = new Map();
  const focused = [];
  const list = {
    innerHTML: '',
    addEventListener(event, callback) { listeners.set(event, callback); },
    setAttribute() {},
    removeAttribute() {},
    querySelector: (selector) => ({ disabled: false, focus() { focused.push(selector); } }),
  };
  const status = {};
  const root = { querySelector: (selector) => ({ '[data-stand-in-order]': list, '#setting-stand-in-order-status': status }[selector]) };
  const fire = (event, payload) => listeners.get(event)(payload);
  return { root, list, status, focused, fire };
}

const shownOrder = (html) => [...html.matchAll(/<li class="stand-in-agent( off)?" data-stand-in="(\w+)">/g)].map(([, off, agent]) => `${agent}${off ? '' : '*'}`);

test('the Task levels order row saves each change and puts the saved order back when saving fails', async () => {
  const page = orderPage();
  const calls = [];
  let respond;
  const saved = [];
  wireStandInOrder(page.root, {
    settings: {},
    saveSetting(...args) {
      calls.push(args);
      return new Promise((resolve, reject) => { respond = { resolve, reject }; });
    },
    onSave: (key, value) => saved.push([key, value]),
  });

  // Adding Claude (it costs money, so it starts off).
  const adding = page.fire('change', { target: { dataset: { standInOn: 'claude' }, checked: true } });
  assert.deepEqual(calls.at(-1), ['PUT', '/api/settings', { stand_in_order: ['codex', 'antigravity', 'kimi', 'openai', 'claude'] }]);
  assert.equal(page.status.textContent, 'Saving…');
  // A second change while saving waits for the first.
  page.fire('change', { target: { dataset: { standInOn: 'kimi' }, checked: false } });
  assert.equal(calls.length, 1);
  respond.resolve({ stand_in_order: '["codex","antigravity","kimi","openai","claude"]' });
  await adding;
  assert.equal(page.status.textContent, 'Saved');
  assert.deepEqual(shownOrder(page.list.innerHTML), ['codex*', 'antigravity*', 'kimi*', 'openai*', 'claude*', 'openrouter']);
  assert.deepEqual(saved, [['stand_in_order', '["codex","antigravity","kimi","openai","claude"]']]);
  assert.deepEqual(page.focused.at(-1), '[data-stand-in-on="claude"]');

  // Moving Claude up fails: the list goes back to the saved order and says why.
  const claudeRow = { dataset: { standIn: 'claude' } };
  const up = { disabled: false, dataset: { standInMove: '-1' }, closest: () => claudeRow };
  const moving = page.fire('click', { target: { closest: () => up } });
  assert.deepEqual(calls.at(-1), ['PUT', '/api/settings', { stand_in_order: ['codex', 'antigravity', 'kimi', 'claude', 'openai'] }]);
  assert.deepEqual(shownOrder(page.list.innerHTML), ['codex*', 'antigravity*', 'kimi*', 'claude*', 'openai*', 'openrouter']);
  respond.reject(new Error('Try again.'));
  await moving;
  assert.equal(page.status.textContent, 'Try again.');
  assert.match(page.status.className, /bad/);
  assert.deepEqual(shownOrder(page.list.innerHTML), ['codex*', 'antigravity*', 'kimi*', 'openai*', 'claude*', 'openrouter']);
  assert.equal(page.focused.at(-1), '[data-stand-in="claude"] [data-stand-in-move="-1"]');

  // A disabled button (the first row's "up") does nothing.
  page.fire('click', { target: { closest: () => ({ ...up, disabled: true }) } });
  assert.equal(calls.length, 2);
});

test('"Turn back on now" asks the server and redraws the page, also the accounts that were resting', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([options.method, url]);
    return Response.json({ agent: 'codex', availability: { agent: 'codex', available: true } });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toasts = [];
  globalThis.document = {
    createElement: () => ({ remove() {} }),
    querySelector: () => ({ append: (el) => toasts.push(el.textContent) }),
  };
  t.after(() => { delete globalThis.document; });
  let listener;
  const root = { isConnected: true, addEventListener: (event, callback) => { listener = callback; } };
  const redrawn = [];
  wireAvailability(root, {
    refresh: async () => { redrawn.push('state'); },
    // The agent's page checks again, so its accounts no longer show as resting.
    afterTurnOn: async (agent) => { redrawn.push(`accounts of ${agent}`); },
  });
  const button = { disabled: false, isConnected: true, dataset: { turnOn: 'codex' } };
  await listener({ target: { closest: (selector) => (selector === '[data-turn-on]' ? button : null) } });
  assert.deepEqual(requests, [['POST', '/api/agents/codex/turn-on']]);
  assert.deepEqual(toasts, ['ChatGPT takes new work again.']);
  assert.deepEqual(redrawn, ['state', 'accounts of codex']);
  assert.equal(button.disabled, false);
  // Clicks elsewhere on the page are not for it.
  await listener({ target: { closest: () => null } });
  assert.equal(requests.length, 1);
  // A page left meanwhile is not redrawn.
  root.isConnected = false;
  await listener({ target: { closest: (selector) => (selector === '[data-turn-on]' ? button : null) } });
  assert.deepEqual(redrawn, ['state', 'accounts of codex', 'state']);
});

test('banners name the agent that is out, who takes its work, and replace the red cap banner', () => {
  const facts = availabilityByAgent([
    usage({ takes_new_work_instead: 'kimi', projects: 2 }),
    { agent: 'claude', available: false, reason: 'cap', until: '2027-01-01T12:00:00.000Z', until_known: true, projects: 1 },
    { agent: 'openrouter', available: false, reason: 'credit', until: inThreeHours(), projects: 0 },
    { agent: 'kimi', available: true, projects: 4 },
  ]);
  const { html, agents } = availabilityBanners({ agentsAvailability: facts, settings: {}, budgetPaused: true });
  assert.deepEqual([...agents], ['codex', 'claude']);
  assert.match(html[0], /^<div class="banner" data-availability-banner="codex"><span>ChatGPT is out of usage until .+\. Kimi takes its new work until then\.<\/span><a class="btn small" href="#\/settings\/chatgpt\/availability">Settings<\/a><\/div>$/);
  assert.match(html[1], /Claude reached its monthly cap until .+\. New messages for its projects wait until then\./);
  assert.match(html[1], /href="#\/settings\/claude\/monthly-cap">Change cap<\/a><button class="small" id="resume-budget" data-owner-only>Resume schedules<\/button>/);
  assert.doesNotMatch(html.join(''), /stand-in/i);
  // An agent without projects gets a banner when a task level uses it.
  const levels = JSON.stringify({ hard: { agent: 'codex', backup: 'openrouter' }, medium: { agent: 'codex' }, easy: { agent: 'kimi' } });
  const withLevels = availabilityBanners({ agentsAvailability: facts, settings: { task_levels: levels } });
  assert.ok(withLevels.agents.has('openrouter'));
  assert.match(withLevels.html.join(''), /OpenRouter is out of credit \(the app tries again .+\)\. New messages for its projects wait until it is back\./);
  assert.doesNotMatch(withLevels.html.join(''), /Resume schedules/);
  const off = availabilityBanners({ agentsAvailability: facts, settings: { auto_stand_in: false } });
  assert.match(off.html[0], /ChatGPT is out of usage until .+\. Its sessions cannot start until then\./);
  assert.deepEqual(availabilityBanners({}).html, []);
});

test('the Schedules list says which agent runs a schedule or what it waits for', () => {
  const out = { codex: usage({ takes_new_work_instead: null }) };
  assert.equal(scheduleAvailabilityNote({ agent: 'kimi', home_agent: 'codex' }, out, {}), ' · runs on Kimi while ChatGPT is out');
  assert.equal(scheduleAvailabilityNote({ agent: 'kimi', home_agent: 'codex' }, {}, {}), ' · runs on Kimi until ChatGPT takes it back');
  assert.match(scheduleAvailabilityNote({ agent: 'codex' }, out, {}), /^ · waiting: ChatGPT is out of usage until (today|tomorrow) \d\d:\d\d$/);
  assert.equal(scheduleAvailabilityNote({ agent: 'codex' }, { codex: usage({ takes_new_work_instead: 'antigravity' }) }, {}),
    ' · runs on Antigravity while ChatGPT is out');
  assert.match(scheduleAvailabilityNote({ agent: 'codex' }, out, { auto_stand_in: false }), /^ · ChatGPT is out of usage until /);
  const cap = { claude: { agent: 'claude', available: false, reason: 'cap', until: '2027-01-01T12:00:00.000Z' } };
  // The monthly cap already has its own words in the list ("held by the monthly budget cap").
  assert.equal(scheduleAvailabilityNote({ agent: 'claude' }, cap, { auto_stand_in: false }), '');
  assert.equal(scheduleAvailabilityNote({ agent: 'codex' }, { codex: { agent: 'codex', available: true } }, {}), '');
  assert.equal(scheduleAvailabilityNote({ agent: 'codex' }, undefined, {}), '');
});

test('plain words for an agent that is out: sentences, short labels and the note on a turn another agent did', () => {
  assert.equal(availabilitySentence('codex', { agent: 'codex', available: true }), null);
  assert.match(availabilitySentence('codex', usage({ until_known: false, takes_new_work_instead: 'kimi' })),
    /^ChatGPT is out of usage \(reset time unknown; the app tries again .+\)\. Kimi takes its new work until it is back\.$/);
  assert.match(restingLabel(usage()), /^Out of usage until (today|tomorrow) \d\d:\d\d$/);
  assert.equal(restingLabel(usage({ until_known: false })), 'Out of usage');
  assert.equal(restingLabel({ available: false, reason: 'credit', until: inThreeHours() }), 'Out of credit');
  assert.equal(restingLabel({ available: true }), null);
  assert.equal(backWhen({ available: false, reason: 'credit', until: inThreeHours() }), 'until it is back');
  assert.match(backWhen(usage()), /^until (today|tomorrow) \d\d:\d\d$/);

  assert.equal(answeredNote('kimi', 'codex', usage()), 'Kimi answered because ChatGPT is out of usage.');
  assert.equal(answeredNote('kimi', 'codex', usage(), { running: true }), 'Kimi is answering because ChatGPT is out of usage.');
  assert.equal(answeredNote('kimi', 'openrouter', { available: false, reason: 'credit' }), 'Kimi answered because OpenRouter is out of credit.');
  assert.equal(answeredNote('kimi', 'codex', { available: true }), 'Kimi answered because ChatGPT was not available.');
  assert.equal(answeredNote('codex', 'codex', usage()), null);
  assert.equal(answeredNote(null, 'codex', usage()), null);
});

test('OpenAI refusing coding agents to the key has its own words on the pages, never "out of credit"', () => {
  const refused = { agent: 'openai', available: false, reason: 'refused', until: inThreeHours(), until_known: false };
  assert.match(availabilitySentence('openai', { ...refused, takes_new_work_instead: 'codex' }),
    /^OpenAI API is not allowed to run coding agents \(the app tries again .+\)\. ChatGPT takes its new work until it is back\.$/);
  assert.equal(restingLabel(refused), 'Coding agents not allowed');
  assert.equal(backWhen(refused), 'until it is back');
  assert.equal(answeredNote('codex', 'openai', refused), 'ChatGPT answered because OpenAI API is not allowed to run coding agents.');
  const row = availabilityRowHtml('openai', 'openai', refused, { auto_stand_in: true });
  assert.match(row, /Turn back on now/);
  assert.match(row, /for example after the owner of your OpenAI organization cancelled its monthly API credits benefit\.<\/p>/);
  assert.doesNotMatch(row, /out of credit|added credit/);
  // A task level whose agent is refused goes to another agent from the order meanwhile, as when it is out of credit.
  assert.equal(effectiveLevelAgent({ agent: 'openai' }, agentsInfo, { openai: refused }, { stand_in_order: '["codex"]' }), 'codex');
});

test('each task level shows who takes its new work now', () => {
  const entry = { agent: 'codex', backup: 'kimi' };
  const out = { codex: usage() };
  assert.equal(effectiveLevelAgent(entry, agentsInfo, {}, {}), 'codex');
  assert.equal(effectiveLevelAgent(entry, agentsInfo, out, {}), 'kimi');
  const bothOut = { ...out, kimi: { agent: 'kimi', available: false, reason: 'usage' } };
  assert.equal(effectiveLevelAgent(entry, agentsInfo, bothOut, {}), 'antigravity');
  assert.equal(effectiveLevelAgent(entry, agentsInfo, bothOut, { stand_in_order: '["claude","antigravity"]' }), 'claude');
  // Switched off: a new project at this level cannot start; nobody free: its messages wait for the level's agent.
  assert.equal(effectiveLevelAgent(entry, agentsInfo, bothOut, { auto_stand_in: false }), undefined);
  assert.equal(effectiveLevelAgent(entry, agentsInfo, bothOut, { stand_in_order: '[]' }), 'codex');
  // Back within five minutes: wait for it instead of handing the work over.
  const soon = { ...bothOut, codex: usage({ until: new Date(Date.now() + 2 * 60_000).toISOString() }) };
  assert.equal(effectiveLevelAgent(entry, agentsInfo, soon, {}), 'codex');
  // Signed out is not "out for a while": that is what the backup is for.
  assert.equal(effectiveLevelAgent(entry, { ...agentsInfo, codex: { installed: true, loggedIn: false }, kimi: { installed: false } }, {}, {}), undefined);

  assert.equal(levelNowHtml('hard', entry, agentsInfo, {}, {}), '');
  assert.equal(levelNowHtml('hard', entry, null, out, {}), '');
  assert.equal(levelNowHtml('hard', entry, agentsInfo, out, {}), '<span class="field-msg warn">New hard work goes to Kimi now.</span>');
  assert.equal(levelNowHtml('easy', entry, agentsInfo, bothOut, { auto_stand_in: false }), '<span class="field-msg bad">New easy work cannot start now.</span>');
  assert.equal(levelNowHtml('medium', entry, agentsInfo, bothOut, { stand_in_order: '[]' }),
    '<span class="field-msg warn">New medium work waits until ChatGPT is back.</span>');
});
