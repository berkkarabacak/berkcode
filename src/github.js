import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { db } from './db.js';
import { getSetting } from './settings.js';
import { redact } from './redact.js';
import { conversationTitle, saveConversationFields } from './conversations.js';
import { projectAgent } from './projects.js';
import { SERVER_MODE } from './serverMode.js';
import { webAddress } from './webAddress.js';

const apiBase = process.env.RUNNER_GITHUB_API || 'https://api.github.com';
const gitBase = process.env.RUNNER_GITHUB_GIT || 'https://github.com';
const repoUrl = (repo) => `${gitBase.replace(/\/$/, '')}/${repo}.git`;
const apiRepo = (project) => `/repos/${project.github_repo}`;
const remoteRef = (branch) => `refs/remotes/origin/${branch}`;
const localRef = (branch) => `refs/heads/${branch}`;
const lines = (output) => output.split('\0').filter(Boolean);
const firstLine = (text) => String(text ?? '').split(/\r?\n/)[0].trim();
const maxBytes = 10 * 1024 * 1024;
const maxFiles = 1000;

class GitHubError extends Error {
  constructor(message, status = 400, draftUnavailable = false) {
    super(message);
    this.status = status;
    this.draftUnavailable = draftUnavailable;
  }
}

function tokenForGitHub() {
  const token = getSetting('github_token');
  if (!token) throw new GitHubError('Add a GitHub token under Settings → GitHub.');
  return token;
}

async function api(token, endpoint, { body, action = 'GitHub request' } = {}) {
  let response;
  try {
    response = await fetch(apiBase.replace(/\/$/, '') + endpoint, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new GitHubError('GitHub could not be reached. Try again.', 502);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) throw new GitHubError('GitHub rejected the token. Check it under Settings → GitHub.', 401);
    const draftUnavailable = /draft pull requests?(?: are| is)? (?:not supported|not available)|does not support draft pull requests?/i
      .test([data?.message, ...(Array.isArray(data?.errors) ? data.errors.map((e) => e?.message) : [])].join(' '));
    throw new GitHubError(`${action} failed (GitHub returned ${response.status}).`, response.status, draftUnavailable);
  }
  if (data == null) throw new GitHubError('GitHub returned an unreadable response.', 502);
  return data;
}

let accountCache = null;
async function accountFor(token, refresh = false) {
  if (!refresh && accountCache?.token === token) return accountCache.account;
  const account = await api(token, '/user', { action: 'Checking the token' });
  if (!/^[\w-]+$/.test(account.login ?? '') || !Number.isSafeInteger(account.id)) {
    throw new GitHubError('GitHub did not return the account for this token.', 502);
  }
  const identity = { login: account.login, id: account.id, name: redact(firstLine(account.name), token) || account.login };
  accountCache = { token, account: identity };
  return identity;
}

export async function githubTokenStatus() {
  const token = getSetting('github_token');
  if (!token) return { masked: '' };
  try {
    const { login } = await accountFor(token, true);
    return { masked: '••••••••', login: redact(login, token) };
  } catch (err) {
    if (accountCache?.token === token) accountCache = null;
    return { masked: '••••••••', error: redact(err.message, token) };
  }
}

export function forgetGitHubAccount() {
  accountCache = null;
}

/** All app git commands ignore inherited Git variables. Only GitHub transport gets the token. */
function git(folder, args, { token, url, input, codes = [] } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  // /dev/null works for git on Linux and in Git for Windows; os.devNull on Windows makes git fail to start.
  const nullFile = '/dev/null';
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: nullFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullFile,
    GIT_ALLOW_PROTOCOL: process.env.RUNNER_GITHUB_GIT ? 'https:http:file' : 'https',
    LC_ALL: 'C',
  });
  const config = ['-c', `core.hooksPath=${nullFile}`, '-c', 'core.fsmonitor=false',
    '-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'maintenance.auto=false',
    '-c', 'gc.auto=0', '-c', 'core.alternateRefsCommand=', '-c', 'transfer.bundleURI=false'];
  if (token && /^https?:/.test(url)) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = `http.${url}.extraHeader`;
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...config, ...args], {
      cwd: folder, env, windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (!err || codes.includes(err.code)) return resolve({ stdout, code: err?.code ?? 0 });
      if (err.code === 'ENOENT') return reject(new GitHubError('Git is not installed or the project folder is missing. Install Git and check the folder in Setup.'));
      const operation = { fetch: 'fetch from GitHub', push: 'push to GitHub', clone: 'clone the GitHub repository' }[args[0]] ?? `run git ${args[0]}`;
      const reason = err.killed ? 'Git timed out.' : redact(stderr.trim(), token).slice(0, 1000);
      reject(new GitHubError(`Could not ${operation}.${reason ? ` ${reason}` : ''}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function parseRepo(value) {
  const repo = String(value).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new GitHubError('Enter a GitHub repository as owner/name or a github.com URL.');
  }
  return repo;
}

async function folderIsEmpty(folder) {
  try {
    return (await fs.readdir(folder)).length === 0;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    throw err;
  }
}

export async function cloneGitHubProject(folder, repoInput, baseInput) {
  const repo = parseRepo(repoInput);
  const token = tokenForGitHub();
  if (!(await folderIsEmpty(folder))) throw new GitHubError('Choose a new or empty folder for a GitHub project.');
  const parent = path.dirname(folder);
  await fs.mkdir(parent, { recursive: true });
  await git(parent, ['--version']);
  const repoEndpoint = `/repos/${repo}`;
  const info = await api(token, repoEndpoint, { action: 'Opening the repository' }).catch((err) => {
    if ([403, 404].includes(err.status)) throw new GitHubError(`The GitHub token cannot see ${repo}.`);
    throw err;
  });
  if (!info.permissions?.push) throw new GitHubError(`The GitHub token cannot push to ${repo}.`);
  const base = String(baseInput ?? '').trim() || info.default_branch;
  if (!base) throw new GitHubError('The repository has no default branch. Push an initial commit to it first.');
  if (base.startsWith('-') || (await git(parent, ['check-ref-format', localRef(base)], { codes: [1] })).code) {
    throw new GitHubError('Enter a valid GitHub base branch.');
  }

  const staging = await fs.mkdtemp(path.join(parent, '.runner-clone-'));
  const checkout = path.join(staging, 'repo');
  const url = repoUrl(repo);
  try {
    try {
      await git(staging, ['clone', '--no-local', '--no-checkout', '--no-recurse-submodules', '--branch', base, '--', url, checkout], { token, url });
    } catch (err) {
      if (/Remote branch .* not found/i.test(err.message)) throw new GitHubError(`Base branch "${base}" does not exist in ${repo}.`);
      throw err;
    }
    if (!(await refExists(checkout, remoteRef(base)))) throw new GitHubError(`Base branch "${base}" does not exist in ${repo}.`);
    await git(checkout, ['switch', '--quiet', '--no-guess', base]);
    const exclude = path.join(checkout, '.git', 'info', 'exclude');
    await fs.appendFile(exclude, '\nnode_modules/\n.env\n.env.*\n*.log\n.DS_Store\n.venv/\n__pycache__/\n');
    if (!(await folderIsEmpty(folder))) throw new GitHubError('Choose a new or empty folder for a GitHub project.');
    await fs.rmdir(folder).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    await fs.rename(checkout, folder);
    return { github_repo: repo, github_base: base };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

function chatBranch(projectId, conversationId) {
  const row = db.prepare('SELECT github_branch, github_pr FROM conversation_meta WHERE project_id = ? AND conversation_id = ?')
    .get(projectId, conversationId);
  return { branch: row?.github_branch, pr: row?.github_pr ? JSON.parse(row.github_pr) : null };
}

function saveBranch(project, cid, branch, pr) {
  saveConversationFields(project.id, cid, { github_branch: branch, github_pr: pr ? JSON.stringify(pr) : null });
}

function runOnBranch(project, branch) {
  return db.prepare(`SELECT * FROM runs WHERE project_id = ? AND github_branch = ? ORDER BY id DESC LIMIT 1`).get(project.id, branch);
}

async function currentBranch(folder) {
  const metadata = await fs.lstat(path.join(folder, '.git')).catch(() => null);
  if (!metadata?.isDirectory()) throw new GitHubError('The GitHub project folder does not contain its Git clone. Check the folder in Setup.');
  return (await git(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { codes: [1] })).stdout.trim();
}

async function refExists(folder, ref) {
  return (await git(folder, ['show-ref', '--verify', '--quiet', ref], { codes: [1] })).code === 0;
}

async function ancestor(folder, previous, next) {
  return (await git(folder, ['merge-base', '--is-ancestor', previous, next], { codes: [1] })).code === 0;
}

async function changes(folder) {
  const { stdout } = await git(folder, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  return lines(stdout).map((entry) => entry.slice(3));
}

/** GitHub answers a renamed repository's old name with a redirect, and every other request here refuses redirects. So a
 *  project asks once, before its fetch or push, whether its repository was renamed, and keeps the new name. Only
 *  GitHub's own numbered address of the repository gets the token, and the owner has to stay the same. */
async function followRename(project, token) {
  const old = project.github_repo;
  const base = apiBase.replace(/\/$/, '');
  const get = (url) => fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
  });
  try {
    const moved = await get(`${base}/repos/${old}`);
    if (moved.status !== 301) return;
    const address = moved.headers.get('location') ?? '';
    if (!address.startsWith(`${base}/repositories/`) || !/\/\d+$/.test(address)) return;
    const response = await get(address);
    if (!response.ok) return;
    const repo = parseRepo((await response.json()).full_name);
    if (repo.split('/')[0].toLowerCase() !== old.split('/')[0].toLowerCase()) return;
    db.prepare('UPDATE projects SET github_repo = ? WHERE github_repo = ?').run(repo, old);
    project.github_repo = repo;
  } catch {
    // The fetch or push that follows reports the problem.
  }
}

async function fetchGitHub(project) {
  await followRename(project, tokenForGitHub());
  const url = repoUrl(project.github_repo);
  await git(project.folder, ['fetch', '--no-tags', '--no-recurse-submodules', '--', url, '+refs/heads/*:refs/remotes/origin/*'],
    { token: tokenForGitHub(), url });
}

function pullRequest(project, data) {
  if (!Number.isSafeInteger(data?.number) || data.number < 1) throw new GitHubError('GitHub did not return a pull request number.', 502);
  return {
    number: data.number,
    url: `https://github.com/${project.github_repo}/pull/${data.number}`,
    state: data.merged || data.merged_at ? 'merged' : data.state === 'closed' ? 'closed' : 'open',
  };
}

async function refreshPR(project, cid, branch, pr, token) {
  const updated = pullRequest(project, await api(token, `${apiRepo(project)}/pulls/${pr.number}`, { action: 'Checking the pull request' }));
  saveBranch(project, cid, branch, updated);
  return updated;
}

async function openPR(project, cid, branch, run, token) {
  const endpoint = `${apiRepo(project)}/pulls`;
  const owner = project.github_repo.split('/')[0];
  const findOpen = async () => {
    const query = new URLSearchParams({ state: 'open', head: `${owner}:${branch}`, base: project.github_base });
    const existing = await api(token, `${endpoint}?${query}`, { action: 'Looking for an open pull request' });
    return existing[0];
  };
  // Pick up a pull request GitHub created before a lost reply or app restart.
  let data = await findOpen();
  if (!data) {
    const agent = projectAgent(run?.agent ?? project.agent).label;
    const model = run?.model || 'default model';
    const footer = `Made by ${agent} (${model}) in Agent Runner project ${project.name}`;
    const address = SERVER_MODE && webAddress();
    const link = address ? `\n\n[Agent Runner chat](${address}/#/project/${project.id}/chat/${cid})` : '';
    const request = {
      title: redact(conversationTitle(cid), token),
      body: redact(`${String(run?.summary ?? '').slice(0, 10_000)}\n\n${footer}${link}`.trim(), token),
      head: branch,
      base: project.github_base,
    };
    try {
      data = await api(token, endpoint, { body: { ...request, draft: true }, action: 'Opening the pull request' });
    } catch (err) {
      if (err.draftUnavailable) data = await api(token, endpoint, { body: request, action: 'Opening the pull request' });
      else if (err.status === 422) {
        data = await findOpen();
        if (!data) throw err;
      } else throw err;
    }
  }
  const pr = pullRequest(project, data);
  saveBranch(project, cid, branch, pr);
  return pr;
}

async function guardBlobSizes(folder, objects, message) {
  if (!objects) return;
  const { stdout } = await git(folder, ['cat-file', '--batch-check=%(objecttype) %(objectsize)'], { input: objects });
  if (stdout.split('\n').some((line) => line.startsWith('blob ') && Number(line.slice(5)) > maxBytes)) {
    throw new GitHubError(message);
  }
}

async function guardSize(folder, dirty, exclude) {
  const revs = ['HEAD', '--not', ...exclude, '--'];
  const { stdout } = await git(folder, ['log', '-c', '--format=', '--name-only', '--no-renames', '-z', ...revs]);
  if (new Set([...dirty, ...lines(stdout)]).size > maxFiles) {
    throw new GitHubError('More than 1,000 files changed. Tidy up the changes and publish again.');
  }
  for (const file of dirty) {
    const stat = await fs.lstat(path.join(folder, file)).catch((err) => {
      if (!['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
    });
    if (stat?.isFile() && stat.size > maxBytes) throw new GitHubError(`"${file}" is larger than 10 MB. Remove or shrink it and publish again.`);
  }
  const objects = (await git(folder, ['rev-list', '--objects', '--no-object-names', ...revs])).stdout;
  await guardBlobSizes(folder, objects, 'An unpublished commit has a file larger than 10 MB. Remove it from the unpublished commits and publish again.');
}

async function guardStagedFiles(folder) {
  const { stdout } = await git(folder, ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--']);
  const entries = lines(stdout);
  if (entries.length / 2 > maxFiles) throw new GitHubError('More than 1,000 files changed. Tidy up the changes and publish again.');
  const blobs = [];
  for (let i = 0; i < entries.length; i += 2) {
    const [, mode, , object] = entries[i].split(' ');
    if (mode === '100644' || mode === '100755' || mode === '120000') blobs.push(object + '\n');
  }
  await guardBlobSizes(folder, blobs.join(''), 'A staged file is larger than 10 MB. Remove or shrink it and publish again.');
  return entries.length > 0;
}

export async function saveToGitHub(project, cid, branch, run, { undo = false, log = () => {} } = {}) {
  const result = { ...(branch ? { branch } : {}), pushed: false };
  try {
    if (!branch || !branch.startsWith('agent/') || branch === project.github_base || await currentBranch(project.folder) !== branch) {
      throw new GitHubError('The expected chat branch is not checked out. Switch back to it before publishing.');
    }
    const { folder, github_base: base } = project;
    const saved = chatBranch(project.id, cid);
    if (branch !== saved.branch) throw new GitHubError('This branch is no longer the current branch for its chat.');
    if (saved.pr) result.pull_request = saved.pr;
    const dirty = await changes(folder);
    const upstream = remoteRef(branch);
    const remoteExists = await refExists(folder, upstream);
    const baseRef = remoteRef(base);
    if (!(await refExists(folder, baseRef))) throw new GitHubError(`Base branch "${base}" is missing.`);
    const differs = !await ancestor(folder, 'HEAD', remoteExists ? upstream : baseRef);
    if (!dirty.length && !differs && (saved.pr || !remoteExists || await ancestor(folder, 'HEAD', baseRef))) return result;

    const token = tokenForGitHub();
    await followRename(project, token);
    const exclude = remoteExists ? [baseRef, upstream] : [baseRef];
    if (dirty.length || differs) await guardSize(folder, dirty, exclude);
    if (dirty.length) {
      const account = await accountFor(token);
      await git(folder, ['add', '-A']);
      if (await guardStagedFiles(folder)) {
        const agent = projectAgent(run?.agent ?? project.agent).label;
        const subject = undo ? `Undo run #${run.id}` : [...(firstLine(run?.user_message ?? project.task_prompt) || 'Update project')].slice(0, 72).join('');
        const message = redact(undo ? subject : `${subject}\n\nAgent Runner: ${project.name}, run #${run?.id}, ${agent} ${run?.model || 'default model'}`, token);
        await git(folder, ['-c', `user.name=${account.name}`, '-c', `user.email=${account.id}+${account.login}@users.noreply.github.com`,
          '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '--no-gpg-sign', '-m', message]);
      }
    }
    if (!await ancestor(folder, 'HEAD', remoteExists ? upstream : baseRef)) {
      result.commit = (await git(folder, ['rev-parse', 'HEAD'])).stdout.trim();
      const url = repoUrl(project.github_repo);
      // The explicit URL pins the destination even if a local git command changed origin.
      await git(folder, ['push', '--no-follow-tags', '--recurse-submodules=no', '--', url, `HEAD:${localRef(branch)}`], { token, url });
      result.pushed = true;
      await git(folder, ['update-ref', upstream, result.commit]);
    }
    if (!result.pull_request && (result.pushed || remoteExists)) {
      result.commit ??= (await git(folder, ['rev-parse', 'HEAD'])).stdout.trim();
      result.pull_request = await openPR(project, cid, branch, run, token);
    }
    if (result.pushed || result.pull_request && result.commit) {
      log('system', `Saved to GitHub: ${result.pull_request ? `pull request #${result.pull_request.number} · ` : ''}${branch} · ${result.commit.slice(0, 10)}`);
    }
  } catch (err) {
    result.error = redact(err.message);
    log('warning', `Not saved to GitHub: ${result.error}`);
  }
  return result;
}

export async function prepareGitHubRun(project, cid, runId, log) {
  const { folder, github_base: base } = project;
  const saved = chatBranch(project.id, cid);
  const current = await currentBranch(folder);
  let warning;
  let branch = saved.branch;
  let pr = saved.pr;
  try {
    await fetchGitHub(project);
    if (pr?.state === 'open') pr = await refreshPR(project, cid, branch, pr, tokenForGitHub());
  } catch (err) {
    warning = redact(err.message);
    log('warning', `GitHub could not be checked before this run: ${warning}`);
  }

  if (current !== branch || pr && pr.state !== 'open') {
    const previous = current && runOnBranch(project, current);
    const dirty = await changes(folder);
    if (previous && chatBranch(project.id, previous.conversation_id).branch === current) {
      await saveToGitHub(project, previous.conversation_id, current, previous, { log });
    }
    if (dirty.length && (await changes(folder)).length) {
      throw new GitHubError('The current branch has unsaved files. Save or tidy up those files before switching chats.');
    }
  } else if ((await changes(folder)).length) {
    const previous = runOnBranch(project, branch);
    await saveToGitHub(project, cid, branch, previous, { log });
    if ((await changes(folder)).length) throw new GitHubError('The chat branch has unsaved files. Save or tidy them up before starting the agent.');
  }

  if (!branch || pr && pr.state !== 'open') {
    const baseRef = remoteRef(base);
    if (!(await refExists(folder, baseRef))) throw new GitHubError(`Base branch "${base}" is missing.`);
    branch = `agent/${project.id}-${cid}-${randomBytes(4).toString('hex')}`;
    await git(folder, ['switch', '--no-track', '-c', branch, baseRef]);
    saveBranch(project, cid, branch, null);
  } else if (current !== branch) {
    if (await refExists(folder, localRef(branch))) await git(folder, ['switch', '--no-guess', branch]);
    else if (await refExists(folder, remoteRef(branch))) await git(folder, ['switch', '--no-track', '-c', branch, remoteRef(branch)]);
    else throw new GitHubError('The chat branch could not be found.');
  }
  const upstream = remoteRef(branch);
  let merge = false;
  if (await refExists(folder, upstream) && !await ancestor(folder, upstream, 'HEAD')) {
    if (await ancestor(folder, 'HEAD', upstream)) await git(folder, ['merge', '--ff-only', upstream]);
    else {
      merge = true;
      log('warning', `The local and GitHub branches both have new commits. Run git merge origin/${branch} to combine them.`);
    }
  }
  db.prepare('UPDATE runs SET github_branch = ? WHERE id = ?').run(branch, runId);
  return {
    branch, warning,
    prompt: `This folder is a Git clone of ${project.github_repo}, on branch ${branch}, with base ${base}.
Agent Runner commits and pushes changes and opens the pull request after this session.
You may commit locally and use git diff, git log, or git merge origin/${base} to catch up.
Do not push, switch branches, rewrite history, or change Git settings.` +
      (merge ? `\nBoth sides of this branch have new commits. Run git merge origin/${branch} to combine them.` : ''),
  };
}

/** Publish uses the checked-out chat by default. An explicit chat can be selected when the tree is clean. */
export async function publishGitHubProject(project, cid) {
  try {
    if (!project.github_repo) throw new GitHubError('This project has no GitHub repository.');
    const current = await currentBranch(project.folder);
    const currentRun = current && runOnBranch(project, current);
    cid ??= currentRun?.conversation_id ?? project.conversation_id;
    const { branch } = chatBranch(project.id, cid);
    if (!branch) throw new GitHubError('Start a session in this chat to create its GitHub branch.');
    if (current !== branch) {
      if ((await changes(project.folder)).length) throw new GitHubError('Publish the changes on the checked-out branch before switching chats.');
      await git(project.folder, ['switch', '--no-guess', branch]);
    }
    return await saveToGitHub(project, cid, branch, runOnBranch(project, branch));
  } catch (err) {
    return { pushed: false, error: redact(err.message) };
  }
}

export async function prepareGitHubUndo(project, run) {
  const branch = run.github_branch;
  if (!branch || chatBranch(project.id, run.conversation_id).branch !== branch) {
    throw new GitHubError('This run does not have a current GitHub branch to undo.');
  }
  if (await currentBranch(project.folder) !== branch) {
    if ((await changes(project.folder)).length) throw new GitHubError('Publish the changes on the checked-out branch before undoing a run in another chat.');
    await git(project.folder, ['switch', '--no-guess', branch]);
  }
  return branch;
}
