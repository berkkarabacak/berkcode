// Messages handed over to a Kimi session between turns (review of PR #50): delivered at once, put back in the queue
// when Kimi never works on them, followed in Kimi's own record when Kimi works on them where ACP cannot show it, and
// repeated once by a restart.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-kimi-handover-'));
const FAKE_KIMI = fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.FAKE_KIMI_STATE = tmp;
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, FAKE_KIMI]);
// Kimi is "done" with a turn after 1.5 s without news (10 s in the app).
process.env.RUNNER_KIMI_QUIET_MS = '1500';
// Kimi's own record of each session: the fake writes it here, never into a real ~/.kimi-code.
process.env.KIMI_CODE_HOME = path.join(tmp, 'kimi-home');
process.env.RUNNER_AUTO_STAND_IN = 'off';

const express = (await import('express')).default;
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject } = await import('../src/projects.js');
const { ensureStandardEntries } = await import('../src/memory.js');
const { startRun, stopRun, sendMessage, activeRunId, queuedMessages, removeQueued, clearQueue, queueDelivery, HELD_FAILED, HELD_STOPPED } = await import('../src/runner.js');
const { db } = await import('../src/db.js');

const app = express();
app.use(express.json({ limit: '5mb' }));
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(server.address().port);

after(() => {
  server.close();
  db.close();
  removeFolder(tmp);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
/** The prompts the fake Kimi got (in any test of this file: each test uses words of its own). */
const prompts = (words) => lines(path.join(tmp, 'prompts.jsonl')).map((r) => r.text).filter((t) => t.includes(words));
/** The prompts Kimi kept while busy and worked on afterwards, out of ACP's sight. */
const unseen = (words) => lines(path.join(tmp, 'unseen.jsonl')).map((r) => r.text).filter((t) => t.includes(words));

function newProject(name, task = 'Keep going.') {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  const project = createProject({ name, folder, agent: 'kimi', task_prompt: task, schedule: { type: 'interval', minutes: 30 } });
  ensureStandardEntries(project.id);
  return getProject(project.id);
}

/** Waits until nothing works on the project and nothing waits for its turn (a message going on starts 0.3 s later). */
async function settle(projectId) {
  const busy = () => activeRunId(projectId) || queuedMessages(projectId).some((m) => !m.held_reason);
  for (let i = 0; i < 900; i++) {
    if (!busy()) {
      await sleep(700);
      if (!busy()) return;
    }
    await sleep(100);
  }
  assert.fail('the project did not settle in time');
}
const runsOf = (p) => db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY id').all(p.id);
const logsOf = (runId) => db.prepare('SELECT seq, type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(runId);
/** The conversation of a run: the owner's messages and the agent's words ("Echo <n>" without its number). */
const said = (runId) => logsOf(runId)
  .filter((l) => l.type === 'user' || l.type === 'assistant')
  .map((l) => `${l.type === 'user' ? 'user' : 'agent'}: ${l.content.replace(/^Echo \d+:/, 'Echo:')}`);
const queueOf = (p) => queuedMessages(p.id).map((m) => ({ text: m.text, held: m.held_reason }));
// Whether the message then starts the next session or waits there, the queue says (it may be held).
const PUT_BACK = /^Kimi did not work on this message, so it goes back to the front of the queue\.$/;
/** The log of a run after the message handed over that starts with `words`. */
const afterMessage = (runId, words) => {
  const logs = logsOf(runId);
  return logs.slice(logs.findIndex((l) => l.type === 'user' && l.content.startsWith(words)) + 1);
};
const QUIT_WORKING = /^Kimi Code CLI stopped while working on this message\./;

test('a message handed over is delivered at once: it can no longer be removed or edited, and it is done once', async () => {
  const p = newProject('remove-after-hand-over');
  const first = sendMessage(p.id, 'Build the page. [fake:echo] built');
  assert.equal(first.status, 'running');
  const second = sendMessage(p.id, 'Delete the old branch. [fake:wait=3000] [fake:echo] deleted');
  assert.equal(second.queued, true);
  for (let i = 0; i < 200 && !prompts('Delete the old branch.').length; i++) await sleep(50);
  assert.equal(prompts('Delete the old branch.').length, 1, 'handed over');

  // Kimi has it: "Remove", "Edit" (which removes it into the message box) and "Clear" no longer reach it.
  assert.equal(removeQueued(p.id, second.item.id), false);
  clearQueue(p.id);
  assert.deepEqual(queuedMessages(p.id), []);
  const [run] = runsOf(p);
  assert.equal(queueDelivery(second.item.id)?.runId, run.id, 'delivered to the session that has it');

  await settle(p.id);
  assert.equal(runsOf(p).length, 1);
  assert.equal(runsOf(p)[0].status, 'success');
  assert.deepEqual(said(run.id), [
    'user: Build the page. [fake:echo] built',
    'agent: Echo: built',
    'user: Delete the old branch. [fake:wait=3000] [fake:echo] deleted',
    'agent: Echo: deleted',
  ]);
  assert.equal(prompts('Delete the old branch.').length, 1, 'done once');
});

/** One life of the app in a process of its own (test/fixtures/handover-restart.mjs); its report. */
function appLife(phase, dir) {
  const env = {
    ...process.env,
    RUNNER_DATA_DIR: path.join(dir, 'data'),
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    FAKE_KIMI_STATE: dir,
    KIMI_CODE_HOME: path.join(dir, 'kimi-home'),
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/handover-restart.mjs', import.meta.url)), phase, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${phase}: no report in time\n${out}\n${err}`));
    }, 120_000);
    child.once('exit', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.trim().split('\n').at(-1)));
      } catch {
        reject(new Error(`${phase}: no report\n${out}\n${err}`));
      }
    });
  });
}

test('a restart while Kimi works on a message handed over repeats that message once, in the same conversation', async () => {
  const dir = path.join(tmp, 'restart');
  fs.mkdirSync(dir, { recursive: true });
  const before = await appLife('before', dir);
  assert.equal(before.handedOver, true);
  assert.equal(before.status, 'interrupted');
  assert.deepEqual(before.queue, [], 'the message left the queue when it was handed over');
  assert.equal(before.delivered, true);
  assert.deepEqual(before.logs.filter((l) => l.type === 'user').map((l) => l.content), [
    'Build the page. [fake:echo] built',
    'Post the release note. [fake:wait=30000] [fake:echo] posted',
  ], 'and it is in the log of the session that had it');

  const after = await appLife('after', dir);
  const [interrupted, restarted] = after.runs;
  assert.equal(after.runs.length, 2, JSON.stringify(after.runs));
  assert.equal(restarted.restart_from, interrupted.id);
  assert.equal(restarted.status, 'success');
  // The restart repeats the release note (Kimi had not started on it), and nothing hands it over a second time.
  const restartPrompts = after.prompts.filter((t) => t.startsWith('The app restarted while you were working.'));
  assert.equal(restartPrompts.length, 1);
  assert.match(restartPrompts[0], /Original request:\nPost the release note\. \[fake:wait=30000\] \[fake:echo\] posted$/);
  assert.equal(after.prompts.filter((t) => t.startsWith('[Message from the owner') && t.includes('Post the release note.')).length, 1, 'handed over once');
  assert.deepEqual(after.queue, []);
});

test('Kimi works on a message handed over after a turn of its own: the same session follows that work, and it is done once', async () => {
  // The turn of its own ends 2.25 s after Kimi's answer: after the message is handed over (1.5 s), before the next quiet
  // wait ends (3 s).
  const p = newProject('own-turn-window');
  sendMessage(p.id, 'Build the page. [fake:wait=1000] [fake:own-turn=2250] [fake:echo] built');
  sendMessage(p.id, 'Post the release note. [fake:echo] posted');
  await settle(p.id);
  const runs = runsOf(p);
  assert.equal(runs.length, 1, 'no second session');
  assert.equal(runs[0].status, 'success');
  assert.deepEqual(said(runs[0].id), [
    'user: Build the page. [fake:wait=1000] [fake:own-turn=2250] [fake:echo] built',
    'agent: Echo: built',
    'user: Post the release note. [fake:echo] posted',
    'agent: Echo: posted',
  ]);
  assert.equal(prompts('Post the release note. [fake:echo] posted').length, 1, 'done once');
});

test('a message Kimi keeps while busy with a turn of its own is followed in its record: its words and steps are shown', async () => {
  const p = newProject('own-turn-followed', 'Work on the site. [fake:wait=1000] [fake:no-progress] [fake:own-turn=5000]');
  startRun(p.id, 'manual');
  const queued = sendMessage(p.id, 'Write the notes, and record them. [fake:chatty]');
  assert.equal(queued.queued, true);
  await settle(p.id);
  const [run] = runsOf(p);
  assert.equal(runsOf(p).length, 1);
  assert.equal(run.status, 'success', run.error);
  assert.equal(unseen('Write the notes, and record them.').length, 1, 'Kimi did it where ACP could not show it');
  const logs = logsOf(run.id);
  const at = logs.findIndex((l) => l.type === 'user' && l.content.startsWith('Write the notes'));
  const shown = logs.slice(at + 1).filter((l) => ['system', 'assistant', 'tool', 'result'].includes(l.type)).map((l) => `${l.type}: ${l.content}`);
  assert.equal(shown[0], 'system: Kimi is busy with a turn it started by itself, which the app cannot follow live. It takes this message after that turn.');
  // "is working on it" when the app saw Kimi's turn start, "did it" when the turn started and ended between two looks.
  assert.match(shown[1], /^system: Kimi (is working on this message in a turn the app cannot follow live\. Its reply shows here when it is done|did this message in a turn the app could not follow live; here is what its own record shows)\.$/);
  assert.deepEqual(shown.slice(2, 8), [
    "assistant: I'll build a small number game, then test it.",
    'tool: Write game.html: {"path":"game.html"}',
    "assistant: The game is built. I'm checking the page.",
    'tool: Shell: {"command":"node --check game.js"}',
    'assistant: ## Sum Orbit\n\nPick the moons that add up to the target.\n\n**Files made**\n- game.html',
    'tool: mcp__agent_memory__memory: {"command":"insert","path":"/memories/progress.md"}',
  ]);
  assert.match(shown[8], /^result: Finished \(end_turn\) · \d+ steps/);
  // The progress entry Kimi wrote there counts: no reminder.
  assert.equal(logs.some((l) => l.type === 'warning' && /without writing a progress entry/.test(l.content)), false);
  assert.equal(getProject(p.id).consecutive_failures, 0);
});

test('Stop while Kimi works on a message handed over where the app cannot see it: Kimi has it, so it does not come back as a held message', async () => {
  const p = newProject('stop-during-unseen-turn');
  sendMessage(p.id, 'Build the page. [fake:wait=500] [fake:own-turn=2500] [fake:echo] built');
  const report = sendMessage(p.id, 'Write the long report. [fake:wait=8000] [fake:echo] report');
  const [run] = runsOf(p);
  const working = () => logsOf(run.id).some((l) => l.type === 'system' && l.content.startsWith('Kimi is working on this message in a turn the app cannot follow live.'));
  for (let i = 0; i < 200 && !working(); i++) await sleep(50);
  assert.ok(working(), 'Kimi started on it after its own turn');
  stopRun(p.id);
  await settle(p.id);
  assert.equal(runsOf(p)[0].status, 'stopped');
  assert.deepEqual(queueOf(p), [], 'not held for sending again');
  assert.equal(queueDelivery(report.item.id)?.runId, run.id, 'it stays with the session that had it');
  assert.equal(logsOf(run.id).some((l) => l.type === 'system' && PUT_BACK.test(l.content)), false);
});

test('a scheduled session whose Kimi is busy with a turn of its own: the message handed over and the progress note are both done', async () => {
  const p = newProject('scheduled-own-turn', 'Work on the site. [fake:wait=1500] [fake:no-progress] [fake:own-turn=6000]');
  assert.equal(startRun(p.id, 'manual').status, 'running');
  assert.equal(sendMessage(p.id, 'Review the page. [fake:echo] reviewed').queued, true);
  await settle(p.id);
  const runs = runsOf(p);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success', runs[0].error);
  const words = said(runs[0].id);
  assert.deepEqual(words.slice(-3), ['user: Review the page. [fake:echo] reviewed', 'agent: Echo: reviewed', 'agent: Progress entry written.']);
  assert.ok(logsOf(runs[0].id).some((l) => l.type === 'warning' && /Asking it to write one now/.test(l.content)), 'asked for the progress note');
  const project = getProject(p.id);
  assert.equal(project.consecutive_failures, 0);
  assert.equal(project.fresh_after_failure, false);
  assert.deepEqual(queueOf(p), []);
});

test('a message Kimi never started goes back to the front of the queue: the session still asks for its progress note, and the message starts the next session', async () => {
  const p = newProject('left-over', 'Work on the site. [fake:no-progress]');
  assert.equal(startRun(p.id, 'manual').status, 'running');
  const queued = sendMessage(p.id, 'Review the page. [fake:ignore-once] [fake:echo] reviewed');
  assert.equal(queued.queued, true);
  const queuedAt = db.prepare('SELECT created_at FROM chat_queue WHERE id = ?').get(queued.item.id).created_at;
  await settle(p.id);

  const [first, next] = runsOf(p);
  assert.equal(runsOf(p).length, 2);
  assert.equal(first.status, 'success', first.error);
  const logs = logsOf(first.id);
  const handed = logs.findIndex((l) => l.type === 'user' && l.content.startsWith('Review the page.'));
  assert.ok(handed > 0, 'handed over');
  assert.match(logs.slice(handed + 1).find((l) => l.type === 'system')?.content ?? '', PUT_BACK);
  assert.ok(logs.slice(handed).some((l) => l.type === 'warning' && /Asking it to write one now/.test(l.content)), 'the progress check came after');
  assert.deepEqual(said(first.id).slice(-1), ['agent: Progress entry written.']);

  assert.equal(next.trigger, 'chat');
  assert.equal(next.status, 'success', next.error);
  assert.deepEqual(said(next.id), ['user: Review the page. [fake:ignore-once] [fake:echo] reviewed', 'agent: Echo: reviewed']);
  assert.equal(queueDelivery(queued.item.id), null, 'no longer delivered to the session that did not work on it');
  assert.equal(db.prepare('SELECT queued_at FROM chat_queue_deliveries WHERE run_id = ?').get(next.id).queued_at, queuedAt, 'it kept its place in time');
  assert.equal(getProject(p.id).consecutive_failures, 0);
  assert.deepEqual(queueOf(p), []);
});

test('after a session that failed for a reason of its own, the message Kimi never worked on goes on, and the others are held', async () => {
  const p = newProject('left-over-after-failure', 'Work on the site. [fake:no-progress] [fake:never-progress]');
  assert.equal(startRun(p.id, 'manual').status, 'running');
  sendMessage(p.id, 'Check the links. [fake:ignore-once] [fake:echo] checked');
  sendMessage(p.id, 'Then the footer. [fake:echo] footer');
  await settle(p.id);

  const [first, next] = runsOf(p);
  assert.equal(runsOf(p).length, 2);
  assert.equal(first.status, 'failed');
  assert.match(first.error, /without writing a progress entry, even after being asked/);
  assert.ok(logsOf(first.id).some((l) => l.type === 'system' && PUT_BACK.test(l.content)));
  assert.equal(next.status, 'success', next.error);
  assert.deepEqual(said(next.id), ['user: Check the links. [fake:ignore-once] [fake:echo] checked', 'agent: Echo: checked']);
  assert.deepEqual(queueOf(p), [{ text: 'Then the footer. [fake:echo] footer', held: HELD_FAILED }]);
});

test('a message whose turn fails before any work: the problem is in the log, and the message is tried again in the next session', async () => {
  const p = newProject('failed-hand-over');
  sendMessage(p.id, 'Build the page. [fake:echo] built');
  sendMessage(p.id, 'Post the note. [fake:kimi-turn-fails]');
  await settle(p.id);

  const [first, next] = runsOf(p);
  assert.equal(runsOf(p).length, 2);
  assert.equal(first.status, 'success', first.error);
  const logs = logsOf(first.id);
  const handed = logs.findIndex((l) => l.type === 'user' && l.content.startsWith('Post the note.'));
  assert.deepEqual(logs.slice(handed + 1).filter((l) => l.type === 'warning' || l.type === 'system').map((l) => l.type), ['warning', 'system']);
  assert.match(logs.slice(handed + 1).find((l) => l.type === 'warning').content, /^Kimi Code CLI reported a problem: Internal server error/);
  assert.match(logs.slice(handed + 1).find((l) => l.type === 'system').content, PUT_BACK);
  assert.equal(next.status, 'failed');
  assert.match(next.error, /Internal server error/);
  assert.deepEqual(queueOf(p), []);
});

test('a message Kimi kept, whose turn starts and fails before any work: nothing is shown as done, and the message is tried again in the next session', async () => {
  const p = newProject('unseen-turn-fails');
  sendMessage(p.id, 'Build the page. [fake:own-turn=2500] [fake:echo] built');
  sendMessage(p.id, 'Post the note. [fake:kimi-turn-fails=2500]');
  await settle(p.id);

  const [first, next] = runsOf(p);
  assert.equal(runsOf(p).length, 2);
  assert.equal(first.status, 'success', first.error);
  const logs = logsOf(first.id);
  const after = logs.slice(logs.findIndex((l) => l.type === 'user' && l.content.startsWith('Post the note.')) + 1);
  assert.ok(after.some((l) => l.type === 'system' && l.content.startsWith('Kimi is working on this message in a turn the app cannot follow live.')), 'Kimi took it');
  assert.equal(after.some((l) => l.type === 'result'), false, 'no "Finished" for a turn that did nothing');
  assert.equal(after.some((l) => /The work it did is kept/.test(l.content)), false);
  const warning = after.findIndex((l) => l.type === 'warning');
  assert.match(after[warning]?.content ?? '', /^Kimi Code CLI reported a problem: Internal server error/);
  assert.ok(after.slice(warning + 1).some((l) => l.type === 'system' && PUT_BACK.test(l.content)), 'back to the queue');
  assert.equal(next.status, 'failed');
  assert.match(next.error, /Internal server error/);
  assert.deepEqual(queueOf(p), []);
});

test('a turn that did work and then failed for another reason keeps its work: the session succeeds, with the reason in the log', async () => {
  const p = newProject('fails-after-work', 'Work on the site. [fake:kimi-fails-after-step]');
  assert.equal(startRun(p.id, 'manual').status, 'running');
  sendMessage(p.id, 'Then the footer. [fake:echo] footer done');
  await settle(p.id);

  const runs = runsOf(p);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success', runs[0].error);
  const logs = logsOf(runs[0].id);
  assert.ok(logs.some((l) => l.type === 'warning' && l.content === "Kimi's own record says this turn ended with a problem: Internal server error. The work it did is kept."));
  assert.ok(said(runs[0].id).includes('agent: Echo: footer done'), 'the queue went on');
  assert.ok(logs.some((l) => l.type === 'warning' && /Asking it to write one now/.test(l.content)));
  const project = getProject(p.id);
  assert.equal(project.consecutive_failures, 0);
  assert.equal(project.fresh_after_failure, false, 'no fresh Kimi chat');
  assert.equal(project.session_id, runs[0].session_id, 'the Kimi chat goes on');
  assert.deepEqual(queueOf(p), []);
});

// Kimi Code CLI quits by itself (a crash) during a message handed over (follow-up to PR #50). A message Kimi started on
// stays with the session (Kimi had it, and may have done part of it), but it is not done: the session failed, and the
// log says why. A message Kimi never started on goes back to the queue.
test('Kimi Code CLI quits while it works on a message handed over: the message is not done, the session failed, and it is not sent again', async () => {
  const p = newProject('quits-while-working');
  sendMessage(p.id, 'Build the page. [fake:echo] built');
  const report = sendMessage(p.id, 'Write the report. [fake:kimi-exits=500]');
  await settle(p.id);

  const runs = runsOf(p);
  assert.equal(runs.length, 1, 'not sent again: Kimi had it');
  assert.equal(runs[0].status, 'failed');
  assert.match(runs[0].error, QUIT_WORKING);
  assert.equal(queueDelivery(report.item.id)?.runId, runs[0].id, 'it stays with the session that had it');
  const after = afterMessage(runs[0].id, 'Write the report.');
  assert.deepEqual(after.filter((l) => l.type === 'assistant').map((l) => l.content), ['Starting on it.']);
  assert.equal(after.some((l) => l.type === 'result'), false, 'not finished');
  assert.ok(after.some((l) => l.type === 'error' && QUIT_WORKING.test(l.content)), 'the log shows it');
  assert.equal(after.some((l) => PUT_BACK.test(l.content)), false);
  assert.deepEqual(queueOf(p), []);
});

test('Kimi Code CLI quits while it works on a message it kept, where the app cannot see it: the same', async () => {
  const p = newProject('quits-in-unseen-turn');
  const first = sendMessage(p.id, 'Build the page. [fake:own-turn=kept] [fake:echo] built');
  const report = sendMessage(p.id, 'Write the report. [fake:kimi-exits=signal]');
  // Crash only after the app sees the kept turn in Kimi's record, even on a busy runner.
  const working = () => logsOf(first.runId).some((l) => l.type === 'system' && l.content.startsWith('Kimi is working on this message in a turn the app cannot follow live.'));
  for (let i = 0; i < 400 && !working() && activeRunId(p.id); i++) await sleep(50);
  fs.writeFileSync(path.join(tmp, 'crash-now'), '');
  await settle(p.id);

  const runs = runsOf(p);
  assert.equal(runs.length, 1, 'not sent again: Kimi had it');
  assert.equal(runs[0].status, 'failed');
  assert.match(runs[0].error, QUIT_WORKING);
  assert.equal(queueDelivery(report.item.id)?.runId, runs[0].id, 'it stays with the session that had it');
  assert.equal(unseen('Write the report.').length, 0, 'never done');
  const after = afterMessage(runs[0].id, 'Write the report.');
  assert.ok(after.some((l) => l.type === 'system' && l.content.startsWith('Kimi is working on this message in a turn the app cannot follow live.')), 'Kimi took it');
  assert.equal(after.some((l) => l.type === 'result'), false, 'not finished');
  assert.ok(after.some((l) => l.type === 'error' && QUIT_WORKING.test(l.content)), 'the log shows it');
  assert.equal(after.some((l) => PUT_BACK.test(l.content)), false);
  assert.deepEqual(queueOf(p), []);
  assert.equal(getProject(p.id).consecutive_failures, 1);
});

test('Kimi Code CLI quits before it starts on a message it kept: the message goes back to the queue, and the next session does it', async () => {
  const p = newProject('quits-before-unseen-turn');
  sendMessage(p.id, 'Build the page. [fake:own-turn=2500] [fake:own-turn-exits] [fake:echo] built');
  const note = sendMessage(p.id, 'Post the note. [fake:echo] posted');
  await settle(p.id);

  const [first, next] = runsOf(p);
  assert.equal(runsOf(p).length, 2);
  assert.equal(first.status, 'success', first.error);
  const after = afterMessage(first.id, 'Post the note.');
  assert.match(after.find((l) => l.type === 'warning')?.content ?? '', /^Kimi Code CLI stopped before it started on this message\./);
  assert.ok(after.some((l) => l.type === 'system' && PUT_BACK.test(l.content)), 'back to the queue');
  assert.equal(next.status, 'success', next.error);
  assert.deepEqual(said(next.id), ['user: Post the note. [fake:echo] posted', 'agent: Echo: posted']);
  assert.equal(queueDelivery(note.item.id), null, 'no longer delivered to the session that did not work on it');
  assert.deepEqual(queueOf(p), []);
});

// A message handed over that went back to the queue, and is held there because of how the session ended, says it had
// been handed over (follow-up to PR #50): not "Not sent" like the messages behind it.
test('Stop before Kimi starts on a message it kept: the message goes back to the queue, held, with a reason that says it was handed over', async () => {
  const p = newProject('stop-before-unseen-turn');
  sendMessage(p.id, 'Build the page. [fake:own-turn=8000] [fake:echo] built');
  sendMessage(p.id, 'Write the report. [fake:echo] report');
  sendMessage(p.id, 'Then the footer. [fake:echo] footer');
  const [run] = runsOf(p);
  const busy = () => logsOf(run.id).some((l) => l.type === 'system' && l.content.startsWith('Kimi is busy with a turn it started by itself'));
  for (let i = 0; i < 300 && !busy(); i++) await sleep(50);
  assert.ok(busy(), 'handed over while Kimi is busy with a turn of its own');
  stopRun(p.id);
  await settle(p.id);

  assert.equal(runsOf(p).length, 1);
  assert.equal(runsOf(p)[0].status, 'stopped');
  assert.ok(afterMessage(run.id, 'Write the report.').some((l) => l.type === 'system' && PUT_BACK.test(l.content)));
  assert.deepEqual(queueOf(p), [
    { text: 'Write the report. [fake:echo] report', held: 'Handed over, but you pressed Stop before Kimi started on it.' },
    { text: 'Then the footer. [fake:echo] footer', held: HELD_STOPPED },
  ]);
});

test('a message Kimi kept, whose turn finds a model the plan cannot use: the message goes back to the queue, held, with a reason that says it was handed over', async () => {
  const p = newProject('kept-model-refused');
  sendMessage(p.id, 'Build the page. [fake:own-turn=2000] [fake:echo] built');
  sendMessage(p.id, 'Write the report. [fake:kimi-model-refused]');
  sendMessage(p.id, 'Then the footer. [fake:echo] footer');
  await settle(p.id);

  const runs = runsOf(p);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.match(runs[0].error, /could not use the model/);
  assert.deepEqual(queueOf(p), [
    { text: 'Write the report. [fake:kimi-model-refused]', held: 'Handed over, but the session ended with a problem before Kimi started on it.' },
    { text: 'Then the footer. [fake:echo] footer', held: HELD_FAILED },
  ]);
});

test('a message Kimi kept, whose turn finds the account out of usage: the message goes back to the queue, held, with a reason that says it was handed over', async () => {
  const p = newProject('kept-out-of-usage');
  sendMessage(p.id, 'Build the page. [fake:own-turn=2000] [fake:echo] built');
  sendMessage(p.id, 'Write the report. [fake:kimi-out]');
  sendMessage(p.id, 'Then the footer. [fake:echo] footer');
  try {
    await settle(p.id);
    const runs = runsOf(p);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'limit_reached');
    assert.deepEqual(queueOf(p), [
      { text: 'Write the report. [fake:kimi-out]', held: 'Handed over, but the account’s usage limit was reached before Kimi started on it.' },
      { text: 'Then the footer. [fake:echo] footer', held: 'Not sent because the previous session reached the account’s usage limit.' },
    ]);
  } finally {
    // Kimi's account rests now: the tests after this one need it.
    db.exec('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0, rest_minutes = NULL');
  }
});
