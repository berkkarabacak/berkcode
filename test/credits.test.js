// feat/agent-credits: what each agent has left (src/credits.js) and the suggestions. No network, no real CLI.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-credits-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
const { db } = await import('../src/db.js');
const { setSetting } = await import('../src/settings.js');
const { createProject, currentMonthKey } = await import('../src/projects.js');
const credits = await import('../src/credits.js');
const { fuelLine, fuelShort, leftWords, refillText } = await import('../public/js/credits.js');
after(() => {
  db.close();
  removeFolder(tmp);
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

// ---------- ChatGPT: Codex CLI's rate limits ----------

test('Codex rate limits are read from an event: absolute or relative reset times, any nesting', () => {
  const at = Date.parse('2026-12-09T10:00:00Z');
  const event = {
    timestamp: iso(at), type: 'event_msg',
    payload: { type: 'token_count', info: null, rate_limits: {
      primary: { used_percent: 36.0, window_minutes: 10080, resets_at: 1796644424 },
      secondary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 600 },
      plan_type: 'prolite',
    } },
  };
  const reading = credits.codexReadingOfEvent(event);
  assert.equal(reading.at, at);
  assert.equal(reading.plan, 'prolite');
  assert.deepEqual(reading.windows, [
    { name: 'primary', used_percent: 36, window_minutes: 10080, resets_at: 1796644424 * 1000 },
    { name: 'secondary', used_percent: 12.5, window_minutes: 300, resets_at: at + 600_000 },
  ]);
  assert.equal(credits.parseCodexRateLimits({ primary: { used_percent: 'x' }, secondary: null }), null);
  assert.equal(credits.parseCodexRateLimits(null), null);
  assert.equal(credits.codexReadingOfEvent({ type: 'turn.completed', usage: {} }), null);
  assert.equal(credits.parseCodexRateLimits({ primary: { used_percent: 140, window_minutes: 300 } }).windows[0].used_percent, 100);
  // Only the account's own limit counts: one model's limit, base model inference and premium say nothing about it.
  assert.equal(credits.parseCodexRateLimits({ limit_id: 'codex', primary: { used_percent: 9, window_minutes: 10080 } }).windows[0].used_percent, 9);
  for (const limit_id of ['codex_bengalfox', 'base_model_inference', 'premium']) {
    assert.equal(credits.parseCodexRateLimits({ limit_id, primary: { used_percent: 0, window_minutes: 300 } }), null, limit_id);
  }
  const listed = { rate_limits: [{ limit_id: 'codex_bengalfox', primary: { used_percent: 0 } }, { limit_id: 'codex', primary: { used_percent: 9 } }] };
  assert.equal(credits.codexReadingOfEvent(listed).windows[0].used_percent, 9, 'a list of limits gives the account one');
  const keyed = { rate_limits: { codex_bengalfox: { primary: { used_percent: 0 } }, codex: { primary: { used_percent: 9 } } } };
  assert.equal(credits.codexReadingOfEvent(keyed).windows[0].used_percent, 9, 'a map of limits gives the account one');
});

test('the newest reading in a session file wins, plain or compressed, and a cut line is skipped', async () => {
  const home = path.join(tmp, 'codex-home');
  const day = path.join(home, 'sessions', '2026', '12', '09');
  fs.mkdirSync(day, { recursive: true });
  const line = (used, at) => JSON.stringify({ timestamp: iso(at), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_in_seconds: 60 } } } });
  const thread = '01a231b2-d740-7d62-9017-5d3e681e740b';
  const text = [line(10, 1000), '{"type":"response_item"}', line(20, 2000), '{"timestamp":"cut", "rate_limits": {'].join('\n');
  fs.writeFileSync(path.join(day, `rollout-2026-12-09T10-00-00-${thread}.jsonl`), text);
  assert.equal(credits.codexSessionFile(home, thread), path.join(day, `rollout-2026-12-09T10-00-00-${thread}.jsonl`));
  const plain = await credits.readCodexSessionRateLimits(home, thread);
  assert.equal(plain.windows[0].used_percent, 20);
  assert.equal(plain.at, 2000);

  const zipped = '01a231b2-be94-7892-885b-a8877627e2f0';
  const older = path.join(home, 'sessions', '2026', '11', '30');
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, `rollout-2026-11-30T09-00-00-${zipped}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from(line(55, 3000))));
  assert.equal((await credits.readCodexSessionRateLimits(home, zipped)).windows[0].used_percent, 55, 'a continued thread keeps its first day');

  assert.equal(await credits.readCodexSessionRateLimits(home, '01a231b2-0000-0000-0000-000000000000'), null);
  assert.equal(await credits.readCodexSessionRateLimits(home, '../../etc/passwd'), null, 'only a thread id is looked for');
  assert.equal(await credits.readCodexSessionRateLimits(path.join(tmp, 'nowhere'), thread), null);

  // A Spark session: the model's own limit (0% used) comes after the account's (9% used); the account's counts.
  const spark = '01a231b2-5a4c-7000-8000-000000000001';
  const typed = (limit_id, used, at) => JSON.stringify({ timestamp: iso(at), type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id, limit_name: null, primary: { used_percent: used, window_minutes: 10080, resets_at: 1796644424 }, secondary: null, plan_type: 'prolite' } } });
  fs.writeFileSync(path.join(day, `rollout-2026-12-09T11-00-00-${spark}.jsonl`), [
    typed('codex', 7, 4000), typed('codex', 9, 5000), typed('codex_bengalfox', 0, 6000),
    typed('base_model_inference', 1, 7000), JSON.stringify({ timestamp: iso(8000), payload: { rate_limits: { limit_id: 'premium', primary: null, secondary: null } } }),
  ].join('\n'));
  const account = await credits.readCodexSessionRateLimits(home, spark);
  assert.equal(account.windows[0].used_percent, 9);
  assert.equal(account.at, 5000);

  // The same mix, compressed; and a compressed file over 4 MB is left alone.
  const sparkZipped = '01a231b2-5a4c-7000-8000-000000000002';
  fs.writeFileSync(path.join(day, `rollout-2026-12-09T12-00-00-${sparkZipped}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from([typed('codex', 9, 5000), typed('codex_bengalfox', 0, 6000)].join('\n'))));
  assert.equal((await credits.readCodexSessionRateLimits(home, sparkZipped)).windows[0].used_percent, 9);
  const big = '01a231b2-5a4c-7000-8000-000000000003';
  fs.writeFileSync(path.join(day, `rollout-2026-12-09T13-00-00-${big}.jsonl.zst`), Buffer.concat([zlib.zstdCompressSync(Buffer.from(typed('codex', 9, 5000))), Buffer.alloc(5 * 1024 * 1024)]));
  assert.equal(await credits.readCodexSessionRateLimits(home, big), null);

  // A file that cannot be read, or that is gone: the read fails at once instead of hanging the end of the turn.
  const locked = '01a231b2-5a4c-7000-8000-000000000004';
  const lockedPath = path.join(day, `rollout-2026-12-09T14-00-00-${locked}.jsonl.zst`);
  fs.mkdirSync(lockedPath); // a folder where the file should be: opening it for reading fails
  await assert.rejects(credits.zstTail(lockedPath, 10));
  await assert.rejects(credits.zstTail(path.join(day, 'gone.jsonl.zst'), 10));
  const started = Date.now();
  assert.equal(await credits.readCodexSessionRateLimits(home, locked), null);
  assert.ok(Date.now() - started < 2000, 'no waiting for the time limit');
  // Whatever else goes wrong, the reading gives up after its time limit.
  assert.equal(await credits.withTimeout(new Promise(() => {}), 20), null);
  assert.equal(await credits.withTimeout(Promise.resolve('read'), 1000), 'read');
});

test('the paid agents create_project offers instead: dollars left, or no monthly cap', () => {
  assert.equal(credits.paidOptionsText([{ agent: 'claude', left_usd: null }, { agent: 'openrouter', left_usd: 8.5 }]), 'claude (no monthly cap), openrouter ($8.50 left)');
  assert.equal(credits.paidOptionsText([]), '');
});

test('ChatGPT credit: the fullest window counts; a window that refilled since is an estimate; an older reading is ignored', () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const reading = { at: now - 12 * MIN, windows: [
    { name: 'primary', used_percent: 12, window_minutes: 300, resets_at: now + 2 * HOUR },
    { name: 'secondary', used_percent: 64, window_minutes: 10080, resets_at: now + 3 * DAY },
  ] };
  const reported = credits.codexCredit(reading, now);
  assert.equal(reported.left_percent, 36);
  assert.equal(reported.resets_at, iso(now + 3 * DAY));
  assert.equal(reported.confidence, 'reported');
  assert.equal(reported.updated_at, iso(now - 12 * MIN));
  assert.equal(reported.source, 'Codex CLI reported 12 min ago (5-hour 12% used, weekly 64% used).');

  const later = credits.codexCredit(reading, now + 4 * DAY);
  assert.equal(later.left_percent, 100, 'both windows refilled');
  assert.equal(later.confidence, 'estimate', 'never shown as reported once a window has refilled');
  assert.equal(credits.codexCredit(null, now).confidence, 'unknown');

  const fresh = { at: Date.now(), windows: [
    { name: 'primary', used_percent: 12, window_minutes: 300, resets_at: Date.now() + 2 * HOUR },
    { name: 'secondary', used_percent: 64, window_minutes: 10080, resets_at: Date.now() + 3 * DAY },
  ] };
  assert.equal(credits.recordCodexReading('Main', fresh), true);
  assert.equal(credits.recordCodexReading('Main', { ...fresh, at: Date.now() - DAY }), false, 'an older reading does not replace it');
  const stored = credits.agentCredit('codex');
  assert.equal(stored.confidence, 'reported');
  assert.equal(stored.left_percent, 36);
});

// ---------- Paid agents ----------

test('paid agents: the monthly cap minus this month, and the OpenRouter key limit when it is smaller', () => {
  const project = createProject({ agent: 'claude', name: 'Paid', folder: tmp, task_prompt: 'Build it.' });
  db.prepare("INSERT INTO runs (project_id, trigger, started_at, status, cost_usd, agent) VALUES (?, 'manual', ?, 'success', 25, 'claude')").run(project.id, iso(Date.now()));
  setSetting('monthly_cap_usd', 100);
  const claude = credits.agentCredit('claude');
  assert.deepEqual([claude.kind, claude.left_usd, claude.left_percent, claude.cap_usd, claude.spent_usd, claude.confidence], ['paid', 75, 75, 100, 25, 'exact']);
  const now = new Date();
  assert.equal(claude.resets_at, new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString(), 'the cap starts again next month');
  setSetting('monthly_cap_usd', 1);
  const capped = credits.agentCredit('claude');
  assert.deepEqual([capped.held, capped.left_usd, capped.left_percent, capped.confidence], [true, 0, 0, 'exact'], 'at its cap: nothing left until next month');
  assert.equal(capped.available_again_at, claude.resets_at);
  setSetting('monthly_cap_usd', 100);

  db.prepare('INSERT INTO openrouter_spending (month, cost_usd) VALUES (?, 5)').run(currentMonthKey());
  setSetting('openrouter_monthly_cap_usd', 20);
  const capBinds = credits.paidCredit('openrouter', { keyRemaining: 30 });
  assert.deepEqual([capBinds.left_usd, capBinds.left_percent, capBinds.key_limit_remaining_usd], [15, 75, 30]);
  const keyBinds = credits.paidCredit('openrouter', { keyRemaining: 8.5 });
  assert.deepEqual([keyBinds.left_usd, keyBinds.left_percent, keyBinds.resets_at], [8.5, 42.5, null]);
  assert.match(keyBinds.source, /OpenRouter key's own limit has \$8\.50 left/);
  assert.equal(credits.paidCredit('openrouter', { keyRemaining: null }).left_usd, 15, 'a key without its own limit');

  db.prepare('INSERT INTO openai_spending (month, cost_usd) VALUES (?, 1.5)').run(currentMonthKey());
  setSetting('openai_monthly_cap_usd', 1);
  const openai = credits.agentCredit('openai');
  assert.equal(openai.held, true, 'over its cap');
  assert.equal(openai.left_usd, 0);
  assert.equal(openai.left_percent, 0);
  assert.equal(openai.confidence, 'exact');
  setSetting('openai_monthly_cap_usd', 50);
  assert.equal(credits.agentCredit('openai').left_usd, 48.5);
});

// ---------- Kimi and Antigravity: learned from their past limits ----------

test('an estimate needs one full cycle: unknown, learning, then an estimate', () => {
  const t0 = Date.parse('2026-11-01T00:00:00Z');
  const now = t0 + 20 * DAY;
  const unknown = credits.estimateFromHistory({ events: [], runs: [{ at: t0, steps: 40 }], now });
  assert.deepEqual([unknown.confidence, unknown.left_percent, unknown.learning, unknown.used_steps], ['unknown', null, false, 40]);
  assert.match(unknown.source, /not run out of usage yet/);

  // Out at day 1 with a known reset at day 2; 30 steps since: still learning (its limit is not known yet).
  const events = [{ at: t0 + DAY, until: t0 + 2 * DAY, known: true }];
  const learning = credits.estimateFromHistory({ events, runs: [{ at: t0, steps: 70 }, { at: t0 + 3 * DAY, steps: 30 }], now });
  assert.deepEqual([learning.confidence, learning.left_percent, learning.learning, learning.used_steps], ['unknown', null, true, 30]);
  assert.match(learning.source, /^Learning: 30 steps since it refilled/);

  // Out again at day 9 (reset day 9 + 7): 100 steps from the refill to running out. Then refilled, 25 steps used.
  events.push({ at: t0 + 9 * DAY, until: t0 + 16 * DAY, known: true });
  const runs = [{ at: t0, steps: 70 }, { at: t0 + 3 * DAY, steps: 60 }, { at: t0 + 8 * DAY, steps: 40 }, { at: t0 + 17 * DAY, steps: 25 }];
  const estimate = credits.estimateFromHistory({ events, runs, now });
  assert.equal(estimate.confidence, 'estimate');
  assert.equal(estimate.limit_steps, 100);
  assert.equal(estimate.used_steps, 25);
  assert.equal(estimate.left_percent, 75);
  assert.equal(estimate.refilled_at, iso(t0 + 16 * DAY));
  assert.equal(estimate.resets_at, iso(t0 + 30 * DAY), 'the usual 14 days between two known refills');
  assert.match(estimate.source, /about 100 steps from a refill to running out \(1 time\), 25 steps used since it refilled/);
});

test('right after a refill an estimate is full; retries that ran out again are the same outage; an unknown reset waits for work', () => {
  const t0 = Date.parse('2026-11-01T00:00:00Z');
  // Unknown reset times (Kimi): the app retries (1 h, 2 h ...) and runs out again at once; the first session that
  // works is the refill.
  const events = [
    { at: t0 + DAY, until: t0 + DAY + HOUR, known: false },
    { at: t0 + DAY + HOUR, until: t0 + DAY + 3 * HOUR, known: false },
    { at: t0 + 5 * DAY, until: t0 + 5 * DAY + HOUR, known: false },
  ];
  const runs = [
    { at: t0 + DAY + HOUR, steps: 0 }, // a retry that ran out before doing anything
    { at: t0 + 2 * DAY, steps: 50 }, // the refill: the first session that worked
    { at: t0 + 4 * DAY, steps: 30 },
  ];
  const now = t0 + 5 * DAY + 2 * HOUR;
  const waiting = credits.estimateFromHistory({ events, runs, now });
  assert.equal(waiting.confidence, 'unknown', 'its rest ended but nothing has worked since');
  assert.match(waiting.source, /not known yet whether its usage is back/);

  const refilled = credits.estimateFromHistory({ events, runs: [...runs, { at: t0 + 6 * DAY, steps: 20 }], now: t0 + 7 * DAY });
  assert.equal(refilled.limit_steps, 80, 'the retries did not split the cycle');
  assert.equal(refilled.left_percent, 75);
  assert.equal(refilled.resets_at, null, 'no known refill times: when it refills is not known');

  // A known reset that has passed, nothing since: full.
  const full = credits.estimateFromHistory({
    events: [{ at: t0, until: t0 + DAY, known: true }, { at: t0 + 3 * DAY, until: t0 + 4 * DAY, known: true }],
    runs: [{ at: t0 + 2 * DAY, steps: 60 }],
    now: t0 + 4 * DAY + MIN,
  });
  assert.deepEqual([full.confidence, full.left_percent, full.used_steps], ['estimate', 100, 0]);
});

test('Kimi from the database: its out-of-usage events and sessions; a resting account has nothing left', () => {
  const now = Date.now();
  const project = createProject({ agent: 'kimi', name: 'Kimi work', folder: tmp, task_prompt: 'Build it.' });
  const addRun = db.prepare("INSERT INTO runs (project_id, trigger, started_at, status, turns, agent, account_label) VALUES (?, 'manual', ?, ?, ?, 'kimi', 'Main')");
  const addEvent = db.prepare("INSERT INTO agent_events (at, agent, account_label, kind, until, detail) VALUES (?, 'kimi', 'Main', 'usage_limit', ?, ?)");
  assert.equal(credits.agentCredit('kimi').confidence, 'unknown');
  addEvent.run(iso(now - 10 * DAY), iso(now - 10 * DAY + HOUR), 'reset time unknown, resting 60 minutes');
  addRun.run(project.id, iso(now - 9 * DAY), 'success', 120);
  addRun.run(project.id, iso(now - 5 * DAY), 'limit_reached', 80);
  addEvent.run(iso(now - 5 * DAY + MIN), iso(now - 5 * DAY + HOUR), 'reset time unknown, resting 60 minutes');
  addRun.run(project.id, iso(now - 2 * DAY), 'success', 50);
  const kimi = credits.agentCredit('kimi', { now });
  assert.equal(kimi.confidence, 'estimate');
  assert.equal(kimi.limit_steps, 200);
  assert.equal(kimi.left_percent, 75);
  assert.equal(fuelLine(kimi, { now }), 'About 75% left · estimate');

  db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(now + 3 * HOUR);
  const resting = credits.agentCredit('kimi', { now });
  assert.deepEqual([resting.held, resting.left_percent, resting.available_again_at], [true, 0, iso(now + 3 * HOUR)]);
  db.prepare("UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = 'kimi'").run();

  // The estimate is kept for a minute: a running session's steps show within it, a new session at once.
  db.prepare("UPDATE runs SET turns = turns + 50 WHERE agent = 'kimi' AND id = (SELECT MAX(id) FROM runs WHERE agent = 'kimi')").run();
  assert.equal(credits.agentCredit('kimi', { now: now + 1000 }).left_percent, 75, 'kept');
  assert.equal(credits.agentCredit('kimi', { now: now + 61_000 }).left_percent, 50, 'made again after a minute');
  addRun.run(project.id, iso(now + 1000), 'success', 50);
  assert.equal(credits.agentCredit('kimi', { now: now + 62_000 }).left_percent, 25, 'a new session counts at once');
  credits.clearCreditsCache();
});

// ---------- Suggestions ----------

const sub = (left, resetsIn, confidence = 'reported', now = Date.now()) => ({
  kind: 'subscription', left_percent: left, confidence, resets_at: resetsIn == null ? null : iso(now + resetsIn), updated_at: iso(now),
});
const paid = (left, cap = 50) => ({ kind: 'paid', left_usd: left, cap_usd: cap, left_percent: cap ? (100 * left) / cap : null, confidence: 'exact', spent_usd: cap - left });
const levels = {
  hard: { agent: 'codex', model: 'gpt-5.6-sol', effort: 'high', backup: 'kimi' },
  medium: { agent: 'kimi', model: '', effort: '', backup: 'codex' },
  easy: { agent: 'antigravity', model: '', effort: '', backup: '' },
};
const ready = { codex: null, kimi: null, antigravity: null, openai: null, claude: null, openrouter: null };

test('subscriptions first, the one that refills soonest with plenty left at the top; then unknown; then little left; then paid by dollars', () => {
  const now = Date.now();
  const ranked = credits.rankAgents({
    level: 'hard', levels, now, standInOrder: [], problems: ready,
    credits: {
      codex: sub(80, 5 * DAY, 'reported', now), kimi: sub(45, 4 * HOUR, 'estimate', now), antigravity: sub(20, HOUR, 'estimate', now),
      openai: paid(40), claude: paid(10, 100), openrouter: paid(12, 20),
    },
  });
  assert.deepEqual(ranked.suggested_order.map((entry) => entry.agent), ['kimi', 'codex', 'antigravity', 'openai', 'openrouter', 'claude']);
  const [kimi, codex, antigravity, openai] = ranked.suggested_order;
  assert.match(kimi.why, /^Subscription \(no per-use cost\): about 45% left \(estimate\), refills .+; use it before it refills\. The owner's backup for hard work\.$/);
  assert.match(codex.why, /80% left \(reported 0 min ago\), refills .+\. The owner's choice for hard work\.$/);
  assert.doesNotMatch(codex.why, /use it before/, 'five days is not soon');
  assert.equal(codex.model, 'gpt-5.6-sol', 'the level\'s own model for its own agent');
  assert.match(antigravity.why, /only about 20% left \(estimate\)/);
  assert.equal(openai.why, 'Paid per use: $40.00 of its $50.00 monthly cap left.');
  assert.deepEqual(ranked.not_suggested, []);

  const unknownFirst = credits.rankAgents({ level: 'medium', levels, now, standInOrder: [], problems: ready, credits: {
    codex: sub(null, null, 'unknown', now), kimi: { ...sub(null, null, 'unknown', now), learning: true }, antigravity: sub(25, HOUR, 'estimate', now),
    openai: paid(0), claude: { ...paid(null, null), left_usd: undefined, cap_usd: undefined, left_percent: undefined }, openrouter: paid(19, 20),
  } });
  assert.deepEqual(unknownFirst.suggested_order.map((entry) => entry.agent), ['kimi', 'codex', 'antigravity', 'openrouter', 'claude'],
    'two unknowns: the owner\'s choice first; no cap set: the last paid agent');
  assert.match(unknownFirst.suggested_order[0].why, /not known yet \(learning from its limits\)/);
  assert.deepEqual(unknownFirst.not_suggested, [{ agent: 'openai', why: 'OpenAI API has nothing left under its monthly cap.' }]);
});

test('agents with less than 10% left are not suggested (estimates too, and it says so); not ready or held agents neither', () => {
  const now = Date.now();
  const ranked = credits.rankAgents({
    level: 'easy', levels, now, standInOrder: [],
    problems: { ...ready, claude: 'key', openrouter: 'credit' },
    credits: {
      codex: sub(5, HOUR, 'reported', now), kimi: sub(9.5, HOUR, 'estimate', now), antigravity: sub(10, HOUR, 'estimate', now),
      openai: paid(4, 50), claude: paid(50), openrouter: paid(10, 20),
    },
  });
  assert.deepEqual(ranked.suggested_order.map((entry) => entry.agent), ['antigravity']);
  assert.deepEqual(ranked.not_suggested, [
    { agent: 'codex', why: 'ChatGPT has less than 10% left (reported).' },
    { agent: 'kimi', why: 'Kimi has less than 10% left (an estimate).' },
    { agent: 'openai', why: 'OpenAI API has less than 10% left.' },
    { agent: 'claude', why: 'Claude has no API key.' },
    { agent: 'openrouter', why: 'OpenRouter is out of credit.' },
  ]);
});

// ---------- The fuel gauge words ----------

test('the fuel gauge line says how much is left, when it refills and how sure that is', () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const tz = 'UTC';
  assert.equal(fuelLine({ kind: 'subscription', left_percent: 41.2, confidence: 'estimate', resets_at: '2026-12-11T12:24:00Z' }, { tz, now }), 'About 40% left · refills Fri 12:24 · estimate');
  assert.equal(fuelLine({ kind: 'subscription', left_percent: 64, confidence: 'reported', resets_at: '2026-12-09T17:00:00Z', updated_at: '2026-12-09T09:55:00Z' }, { tz, now }),
    '64% left · refills today 17:00 · reported 5 min ago');
  assert.equal(fuelLine({ kind: 'paid', left_usd: 12.4, cap_usd: 50, left_percent: 24.8, confidence: 'exact', resets_at: '2027-01-01T00:00:00Z' }, { tz, now }),
    '$12.40 of $50.00 left (25%) · refills Fri 1 Jan · exact');
  assert.equal(fuelLine({ kind: 'paid', spent_usd: 3.2, confidence: 'exact' }, { tz, now }), 'No monthly cap · $3.20 spent this month');
  assert.equal(fuelLine({ kind: 'subscription', held: true, left_percent: 0, available_again_at: '2026-12-10T09:00:00Z', until_known: true }, { tz, now }), 'None left now · back tomorrow 09:00');
  assert.equal(fuelLine({ kind: 'subscription', left_percent: null, confidence: 'unknown', learning: true }, { tz, now }), 'How much is left is not known yet · learning from its limits');
  assert.equal(fuelLine(null), '');
  // The Settings list shows a short form; the full line is its tooltip.
  assert.equal(fuelShort({ kind: 'subscription', left_percent: 41.2, confidence: 'estimate' }), 'About 40% left');
  assert.equal(fuelShort({ kind: 'subscription', left_percent: null, confidence: 'unknown' }), 'Not known yet');
  assert.equal(fuelShort({ kind: 'paid', left_usd: 12.4, cap_usd: 50, left_percent: 24.8 }), '$12.40 left');
  assert.equal(fuelShort({ kind: 'paid', held: true, left_usd: 0 }), 'None left now');
  assert.equal(fuelShort(null), '');
  assert.equal(leftWords({ kind: 'subscription', left_percent: null }), null);
  assert.equal(refillText(null), null);
});
