// GitHub-specific policy for agent-updates.yml. Commands take argument arrays,
// never shell text from releases, commit messages, issue bodies or variables.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { applyUpdate, checkUpdates, heldPrograms, programs } from './agent-updates.mjs';

const bot = 'github-actions[bot]';
const email = '41898282+github-actions[bot]@users.noreply.github.com';
const repo = 'repos/{owner}/{repo}';
const trackerTitle = 'Agent updates: Kimi first seen';
const day = 86_400_000;
const failureTitle = (id, version) => `Agent program update failed: ${programs[id] ?? 'Updater'} ${version}`;
// Passing trouble (a network error, a slow dispatch, a release that changed between check and apply) is tried again
// by itself after a while. A real failure (CI, deploy, lockfile guard, checksums) waits until its issue is closed.
const retryAfter = 6 * 3_600_000;
export const transientStep = step => /^(?:release lookup|release age|release recheck|changed since check|main and switch recheck|bot branch push)$|(?:dispatch|run lookup|watcher)$/
  .test(step ?? '');
export const enabled = value => value?.toLowerCase() === 'on';

export function issueStore(api, issues, now = Date.now()) {
  // Outsiders can open issues in this repository. Only trust the Actions bot.
  const owned = issues.filter(i => !i.pull_request && i.user.login === bot);
  const find = title => owned.find(i => i.title === title);
  const failure = (id, version) => find(failureTitle(id, version));

  function firstSeen(version) {
    const tracker = find(trackerTitle);
    const [seenVersion, date] = tracker?.body?.split(' ') ?? [];
    if (version === seenVersion && Number.isFinite(Date.parse(date))) return Date.parse(date);
    const body = version + ' ' + new Date(now).toISOString();
    const number = tracker?.number ?? api('POST', 'issues', { title: trackerTitle, body }).number;
    api('PATCH', 'issues/' + number, { body, state: 'closed' });
    return now;
  }

  function report({ id, version = 'unknown', step, url, recovery }) {
    const title = failureTitle(id, version);
    const issue = find(title);
    const message = `Failed at **${step}**. [View the run](${url}).`;
    const marker = recovery ? `\n<!-- recovery-attempt:${recovery} -->` : '';
    const transient = transientStep(step);
    const note = transient
      ? 'This looks like passing trouble: it is tried again by itself after 6 hours. Close this issue to try sooner.'
      : 'Close this issue to allow another attempt.';
    const body = message + '\n\n' + note + marker;
    if (!issue) {
      owned.push(api('POST', 'issues', { title, body }));
      return;
    }
    const path = 'issues/' + issue.number;
    // Do not move updated_at on every poll. It also bounds notifications for
    // repeated unknown-version failures where we must keep probing the source.
    const notify = now - Date.parse(issue.updated_at) >= day;
    // Passing trouble always moves updated_at: the 6-hour wait counts from the last failed attempt.
    if (notify || transient || issue.state !== 'open' || !issue.body?.startsWith(`Failed at **${step}**`) ||
        (marker && !issue.body?.includes(marker))) {
      api('PATCH', path, { state: 'open', body });
      Object.assign(issue, { state: 'open', body, updated_at: new Date(now).toISOString() });
      if (notify) api('POST', path + '/comments', { body: message });
    }
  }

  function blocked(id, version) {
    const issue = failure(id, version);
    if (issue?.state !== 'open') return false;
    const step = issue.body?.match(/^Failed at \*\*(.+?)\*\*/)?.[1];
    return !transientStep(step) || now - Date.parse(issue.updated_at) < retryAfter;
  }

  return { firstSeen, failure, report, blocked };
}

const deployed = run => run.conclusion === 'success' &&
  run.jobs.some(job => job.name === 'Deploy to the server' && job.conclusion === 'success');

export function ciCommands(gh, pause = sleep) {
  function list(branch, sha) {
    return JSON.parse(gh('run', 'list', '--workflow', 'ci.yml', '--branch', branch, '--commit', sha,
      '--json', 'databaseId,headSha,headBranch,conclusion,event,status'))
      .filter(r => r.headSha === sha && r.headBranch === branch);
  }

  function view(id, branch, sha) {
    const run = JSON.parse(gh('run', 'view', String(id), '--json', 'headBranch,headSha,status,conclusion,attempt,jobs'));
    if (run.headSha !== sha || run.headBranch !== branch) throw new Error('Unexpected CI commit or branch');
    return run;
  }

  async function poll(find, reason) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = find();
      if (result) return result;
      await pause(5000);
    }
    throw new Error(reason);
  }

  async function test(branch, sha, context) {
    const label = branch === 'main' ? 'main CI and deployment' : 'branch CI';
    context.step = label + ' run lookup';
    const previous = list(branch, sha);
    context.step = label + ' dispatch';
    const response = gh('workflow', 'run', 'ci.yml', '--ref', branch);
    const sentId = response.match(/\/actions\/runs\/(\d+)/)?.[1];
    context.step = label + ' run lookup';
    const run = await poll(() => list(branch, sha).find(r =>
      r.event === 'workflow_dispatch' && !previous.some(old => old.databaseId === r.databaseId) &&
      (!sentId || String(r.databaseId) === sentId)), 'CI run never appeared');
    const id = String(run.databaseId);
    context.url = `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${id}`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      context.step = label + (attempt === 1 ? '' : ' after retry');
      // Watch exits nonzero for failed jobs. Only trust the server's final
      // conclusion, including when watch was interrupted or finished early.
      try { gh('run', 'watch', id, '--exit-status', '--interval', '45'); } catch { /* inspect below */ }
      const result = view(id, branch, sha);
      if (result.status !== 'completed') {
        context.step = label + ' watcher';
        throw new Error('CI watcher stopped before completion');
      }
      if (branch === 'main' ? deployed(result) : result.conclusion === 'success') return;
      // A run that really ran and failed on main, or that someone cancelled, is not deployed again by itself:
      // the recovery marker on its issue stops recover() until the issue is closed.
      if (result.conclusion === 'cancelled') {
        if (branch === 'main') context.recovery = sha;
        throw new Error('CI run was cancelled');
      }
      if (attempt === 2) {
        if (branch === 'main') context.recovery = sha;
        throw new Error('CI did not pass');
      }
      context.step = label + ' retry';
      gh('run', 'rerun', id, '--failed');
      await poll(() => view(id, branch, sha).attempt > result.attempt, 'CI retry never started');
    }
  }

  function deploymentState(sha) {
    const runs = list('main', sha);
    for (const run of runs) {
      if (run.status !== 'completed') return 'pending';
      if (run.conclusion === 'success' && deployed(view(run.databaseId, 'main', sha))) return 'deployed';
    }
    return 'missing';
  }
  return { test, deploymentState };
}

function botTarget(log) {
  const [author, subject] = log.split('\n');
  if (author !== email) return;
  for (const [id, name] of Object.entries(programs)) {
    const prefix = 'Agent programs: ' + name + ' ';
    if (!subject?.startsWith(prefix)) continue;
    const match = subject.slice(prefix.length).match(/^\d+\.\d+\.\d+ → (\d+\.\d+\.\d+)$/);
    if (match) return { id, version: match[1] };
  }
}

// A recovery uses the run's one slot. Mark a failed recovery on the same
// issue so it cannot starve the next eligible program every half hour.
export async function recover({ git, ci, issues, hold, mainHead }, context) {
  const target = botTarget(git('log', '-1', '--format=%ae%n%s'));
  if (!target || heldPrograms(hold).has(target.id)) return false;
  const sha = git('rev-parse', 'HEAD');
  const issue = issues.failure(target.id, target.version);
  if (issue?.state === 'open' && issue.body?.includes(`<!-- recovery-attempt:${sha} -->`)) return false;
  Object.assign(context, target, { step: 'checking main deployment' });
  const state = ci.deploymentState(sha);
  if (state === 'pending') return true;
  if (state === 'deployed') {
    delete context.id;
    delete context.version;
    context.step = 'release selection';
    return false;
  }
  if (mainHead() !== sha) return true;
  context.recovery = sha;
  await ci.test('main', sha, context);
  return true;
}

/**
 * Last switch check before main moves. GitHub's built-in token cannot read repository variables (HTTP 403), so
 * `variable` answers null then and the values the job started with count (the job only starts when AGENT_UPDATES is
 * on). Disabling the workflow (Actions → Automatic agent updates → Disable workflow) stops a run that is already testing.
 */
export async function publish({ git, ci, variable, mainHead, workflowActive = () => true, started = {} }, target, context) {
  const { id, version, pin } = target;
  const branch = 'bot/agent-programs-' + id;
  context.step = 'commit';
  const base = git('rev-parse', 'HEAD');
  git('add', '--', ...(id === 'claude-sdk' ? ['package.json', 'package-lock.json'] : ['Dockerfile']));
  git('-c', 'user.name=' + bot, '-c', 'user.email=' + email,
    'commit', '-m', `Agent programs: ${programs[id]} ${pin} → ${version}`);
  const sha = git('rev-parse', 'HEAD');
  context.step = 'bot branch push';
  git('push', '--force', 'origin', sha + ':refs/heads/' + branch);
  await ci.test(branch, sha, context);
  delete context.url;
  context.step = 'main and switch recheck';
  const live = (name) => {
    const value = variable(name);
    return value === null ? started[name] : value;
  };
  if (mainHead() !== base || !workflowActive() || heldPrograms(live('AGENT_UPDATES_HOLD')).has(id) ||
      !enabled(live('AGENT_UPDATES'))) {
    console.log('Main changed, updates were disabled or the program is held. Skipping promotion.');
    return;
  }
  context.step = 'main push';
  // Push exactly the SHA that passed. Never force main.
  try { git('push', 'origin', sha + ':refs/heads/main'); }
  catch (error) {
    const head = mainHead();
    if (head === base) throw error;
    if (head !== sha) return;
  }
  await ci.test('main', sha, context);
}

function commands() {
  const { AGENT_UPDATES_VARIABLES_TOKEN: variablesToken, GH_TOKEN: token, ...env } = process.env;
  // CI allows 40 minutes for containers and 150 for deployment. Reserve
  // time before the updater's own timeout to inspect the run and file an issue.
  const watchDeadline = Date.now() + 325 * 60_000;
  const exec = (command, args, auth) => execFileSync(command, args, {
    env: auth ? { ...env, GH_TOKEN: auth } : env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    timeout: command === 'gh' && args[1] === 'watch' ? Math.max(1, watchDeadline - Date.now()) : 90_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const gh = (...args) => exec('gh', args, token);
  const api = (method, path, fields) => JSON.parse(gh('api', '--method', method, repo + '/' + path,
    ...Object.entries(fields).flatMap(([key, value]) => ['-f', key + '=' + value])));
  const git = (...args) => args[0] === 'push'
    ? exec('git', ['-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential', ...args], token)
    : exec('git', args);
  function variable(name) {
    try {
      return JSON.parse(exec('gh', ['api', repo + '/actions/variables/' + name], variablesToken || token)).value;
    } catch (error) {
      if (error.stderr?.includes('HTTP 404')) return '';
      // The built-in token may not read variables: unknown, so publish uses the values the job started with.
      if (/HTTP 403|Resource not accessible/.test(error.stderr ?? '')) {
        if (variablesToken) console.warn('AGENT_UPDATES_VARIABLES_TOKEN cannot read repository variables; using the values the run started with.');
        return null;
      }
      throw error;
    }
  }
  const mainHead = () => gh('api', repo + '/git/ref/heads/main', '--jq', '.object.sha');
  const workflowActive = () => gh('api', repo + '/actions/workflows/agent-updates.yml', '--jq', '.state') === 'active';
  const started = { AGENT_UPDATES: env.AGENT_UPDATES, AGENT_UPDATES_HOLD: env.AGENT_UPDATES_HOLD };
  const issues = issueStore(api, JSON.parse(gh('api', '--paginate', '--slurp',
    repo + '/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100')).flat());
  return { gh, git, issues, mainHead, variable, workflowActive, started, ci: ciCommands(gh), hold: env.AGENT_UPDATES_HOLD };
}

async function main(mode, env) {
  if (!enabled(env.AGENT_UPDATES)) return;
  const output = (name, value) => appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  const target = env.TARGET && JSON.parse(env.TARGET);
  if (mode === 'apply') {
    let step = 'apply';
    try {
      await applyUpdate(target, {
        stage: value => { step = value; },
        fetchImpl(url, options) {
          // Use gh for the authenticated recheck. Archive downloads stay anonymous.
          const parsed = new URL(url);
          if (parsed.origin !== 'https://api.github.com') return fetch(url, options);
          return new Response(execFileSync('gh', ['api', parsed.pathname], { timeout: 30_000 }));
        },
      });
    } catch (error) {
      console.error(error.message);
      output('failure', step);
    }
    return;
  }

  const tools = commands();
  const { issues } = tools;
  const url = `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const context = { ...target, step: 'preparation' };
  try {
    if (mode === 'plan') {
      if (await recover(tools, context)) return;
      const { target: next } = await checkUpdates({
        token: env.GH_TOKEN, ageHours: env.AGENT_UPDATES_MIN_AGE_HOURS, hold: tools.hold,
        firstSeen: issues.firstSeen, blocked: issues.blocked,
        onFailure(id, version, step, error) {
          console.error(error.message);
          issues.report({ id, version, step, url });
        },
      });
      if (next) {
        output('target', JSON.stringify(next));
        output('program', next.id);
      }
    } else if (mode === 'publish') {
      if (env.APPLY_FAILURE) return issues.report({ ...target, step: env.APPLY_FAILURE, url });
      await publish(tools, target, context);
    }
  } catch (error) {
    console.error(`Failed at ${context.step}: ${error.message}`);
    issues.report({ url, ...context });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2], process.env);
}
