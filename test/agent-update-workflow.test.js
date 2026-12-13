import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ciCommands, enabled, issueStore, publish, recover, transientStep } from '../scripts/agent-update-workflow.mjs';

const now = Date.parse('2026-12-13T04:00:00Z');
const bot = { login: 'github-actions[bot]' };
const target = { id: 'kimi', pin: '2.8.1', version: '2.10.0' };
const branch = 'bot/agent-programs-kimi';
const title = 'Agent program update failed: Kimi 2.10.0';
const failure = { ...target, step: 'branch CI', url: 'https://example.test/run/1' };
const issue = { number: 7, user: bot, title, state: 'open', updated_at: new Date(now).toISOString() };
const result = {
  headSha: 'tested', headBranch: 'main', attempt: 1, status: 'completed', conclusion: 'success',
  jobs: [{ name: 'Deploy to the server', conclusion: 'success' }],
};

test('workflow only opts in on main, pins actions and has no persistent Git credentials', () => {
  for (const value of [undefined, '', 'off', 'true', '1', 'only']) assert.ok(!enabled(value));
  for (const value of ['ON', 'on', 'On']) assert.ok(enabled(value));
  const yaml = readFileSync(new URL('../.github/workflows/agent-updates.yml', import.meta.url), 'utf8');
  assert.match(yaml, /if: vars.AGENT_UPDATES == 'on' && github.ref == 'refs\/heads\/main'/);
  assert.match(yaml, /persist-credentials: false/);
  assert.doesNotMatch(yaml, /^      GH_TOKEN:/m);
  for (const line of yaml.split('\n').filter(l => l.includes('uses:'))) {
    assert.match(line, /@[a-f0-9]{40} # v[\d.]+/);
  }
});

function store(existing = [], clock = now) {
  const calls = [];
  const api = (method, path, data) => {
    calls.push({ method, path, data });
    return { ...issue, ...data };
  };
  return { calls, ...issueStore(api, existing, clock) };
}

test('Kimi first sight survives runs in one closed bot issue and resets for a new version', () => {
  const first = store();
  assert.equal(first.firstSeen('2.10.0'), now);
  assert.equal(first.calls[0].method, 'POST');
  assert.equal(first.calls[1].data.state, 'closed');
  const tracker = { ...issue, ...first.calls[0].data, state: 'closed' };
  const again = store([tracker], now + 30_000);
  assert.equal(again.firstSeen('2.10.0'), now);
  assert.equal(again.calls.length, 0);
  assert.equal(again.firstSeen('2.10.1'), now + 30_000);
  assert.deepEqual(again.calls.map(c => c.method), ['PATCH']);
});

test('one failure issue contains the step and run. Only the exact bot-owned version is blocked', () => {
  const s = store([{ ...issue, user: { login: 'other' } }, { ...issue, pull_request: {} }]);
  assert.ok(!s.blocked('kimi', '2.10.0'));
  s.report(failure);
  assert.ok(s.blocked('kimi', '2.10.0'));
  assert.ok(!s.blocked('kimi', '2.10.1'));
  assert.ok(!s.blocked('codex', '2.10.0'));
  s.report(failure);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].data.title, title);
  assert.match(s.calls[0].data.body, /branch CI.*run\/1/);
});

test('repeated failures stay quiet for a day, then update the same issue. Closing it permits retry', () => {
  const first = store();
  first.report(failure);
  const existing = { ...issue, ...first.calls[0].data };
  const next = store([existing], now + 86_399_999);
  next.report({ ...failure, url: 'https://example.test/run/2' });
  assert.equal(next.calls.length, 0);
  const tomorrow = store([existing], now + 86_400_000);
  tomorrow.report({ ...failure, url: 'https://example.test/run/3' });
  assert.deepEqual(tomorrow.calls.map(c => c.path), ['issues/7', 'issues/7/comments']);
  const closed = store([{ ...existing, state: 'closed' }]);
  assert.ok(!closed.blocked('kimi', '2.10.0'));
  closed.report(failure);
  assert.equal(closed.calls.length, 1);
  assert.equal(closed.calls[0].data.state, 'open');
});

function promotion(variables = {}, main = 'base') {
  const calls = [];
  let head = 'base';
  return {
    calls,
    git(...args) {
      if (args.includes('commit')) head = 'tested';
      if (args[0] === 'push') calls.push(args.join(' '));
      return head;
    },
    variable(name) { calls.push(name); return variables[name]; },
    mainHead: () => main,
    ci: { test: (ref, sha) => calls.push('test ' + ref + ' ' + sha) },
  };
}

test('late off, missing switch, a fresh hold or a moved main never promotes', async () => {
  for (const tools of [
    promotion(), promotion({ AGENT_UPDATES: 'off' }),
    promotion({ AGENT_UPDATES: 'on', AGENT_UPDATES_HOLD: 'codex, kimi' }),
    promotion({ AGENT_UPDATES: 'on' }, 'moved'),
  ]) {
    await publish(tools, target, {});
    assert.ok(tools.calls.includes('test ' + branch + ' tested'));
    assert.ok(tools.calls.every(c => !c.includes('heads/main')));
  }
  const denied = promotion();
  denied.variable = () => { throw new Error('denied'); };
  await assert.rejects(publish(denied, target, {}), /denied/);
  assert.ok(denied.calls.every(c => !c.includes('heads/main')));
});

test('without permission to read variables, the values the job started with count; a disabled workflow never promotes', async () => {
  const unreadable = (started) => {
    const tools = promotion();
    tools.variable = (name) => { tools.calls.push(name); return null; };
    tools.started = started;
    return tools;
  };
  const allowed = unreadable({ AGENT_UPDATES: 'on', AGENT_UPDATES_HOLD: '' });
  await publish(allowed, target, {});
  assert.ok(allowed.calls.includes('push origin tested:refs/heads/main'));
  for (const tools of [
    unreadable({ AGENT_UPDATES: 'off' }),
    unreadable({ AGENT_UPDATES: 'on', AGENT_UPDATES_HOLD: 'kimi' }),
  ]) {
    await publish(tools, target, {});
    assert.ok(tools.calls.every(c => !c.includes('heads/main')));
  }
  const disabled = promotion({ AGENT_UPDATES: 'on' });
  disabled.workflowActive = () => false;
  await publish(disabled, target, {});
  assert.ok(disabled.calls.every(c => !c.includes('heads/main')));
});

test('last check immediately precedes the fast-forward of the tested SHA, then waits for main', async () => {
  const tools = promotion({ AGENT_UPDATES: 'ON' });
  await publish(tools, target, {});
  assert.deepEqual(tools.calls, [
    'push --force origin tested:refs/heads/' + branch, 'test ' + branch + ' tested',
    'AGENT_UPDATES_HOLD', 'AGENT_UPDATES', 'push origin tested:refs/heads/main', 'test main tested',
  ]);
});

function fakeCi(initial, retry, { missing = false, previous = [] } = {}) {
  const calls = [];
  let sent = false;
  let retried = false;
  const gh = (...args) => {
    calls.push(args.join(' '));
    if (args[0] === 'workflow') {
      sent = true;
      return 'https://github.com/example/repo/actions/runs/43';
    }
    const current = retried ? retry : initial;
    switch (args[1]) {
      case 'list':
        return JSON.stringify(!sent || missing ? previous : [...previous,
          { ...result, databaseId: 43, event: 'workflow_dispatch' }]);
      case 'watch':
        if (current.conclusion !== 'success') throw new Error('red');
        return '';
      case 'view': return JSON.stringify(current);
      case 'rerun': retried = true; return '';
      default: assert.fail('Unexpected gh command');
    }
  };
  return { calls, ...ciCommands(gh, async () => {}) };
}

test('ignore older runs for the same SHA, rerun failed jobs once and wait for the new attempt', async () => {
  const ci = fakeCi({ ...result, conclusion: 'failure' }, { ...result, attempt: 2 },
    { previous: [{ ...result, databaseId: 42, event: 'workflow_dispatch' }] });
  await ci.test('main', 'tested', {});
  assert.equal(ci.calls.filter(c => c.startsWith('run watch 43')).length, 2);
  assert.equal(ci.calls.filter(c => c === 'run rerun 43 --failed').length, 1);
});

for (const conclusion of ['failure', 'timed_out', 'success']) {
  test('main fails after one retry for ' + conclusion + ' without a successful deployment, and is not redeployed by itself', async () => {
    const run = { ...result, conclusion, jobs: [] };
    const ci = fakeCi(run, { ...run, attempt: 2 });
    const ctx = {};
    await assert.rejects(ci.test('main', 'tested', ctx), /did not pass/);
    assert.equal(ci.calls.filter(c => c.startsWith('run rerun')).length, 1);
    assert.match(ctx.step, /main CI.*retry/);
    assert.match(ctx.url, /runs\/43$/);
    assert.equal(ctx.recovery, 'tested', 'the issue gets the recovery marker, so recover() leaves it alone');
  });
}

test('a cancelled run is a stop: never re-run, and on main never deployed again by itself', async () => {
  const run = { ...result, conclusion: 'cancelled', jobs: [] };
  const ci = fakeCi(run, { ...run, attempt: 2 });
  const ctx = {};
  await assert.rejects(ci.test('main', 'tested', ctx), /cancelled/);
  assert.equal(ci.calls.filter(c => c.startsWith('run rerun')).length, 0);
  assert.equal(ctx.recovery, 'tested');
});

test('a watcher that stops early is reported as passing trouble', async () => {
  const ci = fakeCi({ ...result, status: 'in_progress', conclusion: null }, result);
  const ctx = {};
  await assert.rejects(ci.test('main', 'tested', ctx), /watcher stopped/);
  assert.equal(ctx.step, 'main CI and deployment watcher');
  assert.ok(transientStep(ctx.step));
  assert.equal(ctx.recovery, undefined);
});

test('passing trouble is retried after 6 hours; a real failure waits until its issue is closed', () => {
  for (const step of ['release lookup', 'branch CI dispatch', 'main CI and deployment run lookup', 'bot branch push',
    'changed since check', 'main and switch recheck', 'branch CI watcher']) assert.ok(transientStep(step), step);
  for (const step of ['branch CI', 'branch CI after retry', 'main CI and deployment after retry', 'SDK package and lockfile guard',
    'Antigravity download and checksum verification', 'npm install', 'Dockerfile edit']) assert.ok(!transientStep(step), step);
  const first = store();
  first.report({ ...failure, step: 'branch CI dispatch' });
  assert.match(first.calls[0].data.body, /tried again by itself after 6 hours/);
  const opened = { ...issue, ...first.calls[0].data };
  assert.ok(store([opened], now + 6 * 3_600_000 - 1).blocked('kimi', '2.10.0'));
  assert.ok(!store([opened], now + 6 * 3_600_000).blocked('kimi', '2.10.0'));
  // Another failed attempt restarts the wait without a new comment.
  const again = store([opened], now + 7 * 3_600_000);
  again.report({ ...failure, step: 'branch CI dispatch' });
  assert.deepEqual(again.calls.map(c => c.path), ['issues/7']);
  const real = store();
  real.report(failure);
  assert.ok(store([{ ...issue, ...real.calls[0].data }], now + 30 * 86_400_000).blocked('kimi', '2.10.0'));
});

test('a missing run or a different commit cannot pass', async () => {
  await assert.rejects(fakeCi(result, result, { missing: true }).test('main', 'tested', {}), /never appeared/);
  await assert.rejects(fakeCi({ ...result, headSha: 'wrong' }).test('main', 'tested', {}), /Unexpected CI/);
});

test('recovery requires main CI with a successful deployment job', () => {
  for (const [run, state] of [[result, 'deployed'], [{ ...result, jobs: [] }, 'missing'],
    [{ ...result, status: 'queued' }, 'pending'], [{ ...result, conclusion: 'failure' }, 'missing']]) {
    const ci = fakeCi(run, result, { previous: [{ ...run, databaseId: 12 }] });
    assert.equal(ci.deploymentState('tested'), state);
  }
});

test('recover a stranded bot commit once and remember failed recovery on its existing issue', async () => {
  const ci = fakeCi(result, result);
  const tools = {
    git: cmd => cmd === 'log' ? '41898282+github-actions[bot]@users.noreply.github.com\nAgent programs: Kimi 2.8.1 → 2.10.0' : 'tested',
    ci, issues: store([issue]), mainHead: () => 'tested',
  };
  const ctx = {};
  assert.equal(await recover(tools, ctx), true);
  assert.ok(ci.calls.includes('workflow run ci.yml --ref main'));
  assert.equal(ctx.recovery, 'tested');
  tools.issues.report(ctx);
  tools.issues = store([{ ...issue, ...tools.issues.calls[0].data }]);
  assert.equal(await recover(tools, {}), false);
  assert.equal(ci.calls.filter(c => c.startsWith('workflow run')).length, 1);
});
