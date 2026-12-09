// One life of the app, for the restart test in test/kimi-handover.test.js (the settings come in the environment).
//   node handover-restart.mjs before <dir>: a chat whose second message is handed over to Kimi, then the app shuts down
//     while Kimi works on it.
//   node handover-restart.mjs after <dir>: the app starts again and recovers the interrupted session.
// Prints one JSON line with what it found.
import fs from 'node:fs';
import path from 'node:path';

const [phase, dir] = process.argv.slice(2);
const express = (await import('express')).default;
const { mountMemoryMcp, setServerPort } = await import('../../src/mcpHttp.js');
const { createProject } = await import('../../src/projects.js');
const { ensureStandardEntries } = await import('../../src/memory.js');
const runner = await import('../../src/runner.js');
const { db } = await import('../../src/db.js');

const app = express();
app.use(express.json({ limit: '5mb' }));
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(server.address().port);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prompts = () => {
  try {
    return fs.readFileSync(path.join(dir, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).text);
  } catch {
    return [];
  }
};
const NAME = 'Restart during a hand-over';
const logs = (runId) => db.prepare("SELECT type, content FROM run_logs WHERE run_id = ? AND type IN ('user', 'assistant') ORDER BY seq").all(runId);
const queue = (projectId) => runner.queuedMessages(projectId).map((m) => ({ text: m.text, held: m.held_reason }));

let report;
if (phase === 'before') {
  const folder = path.join(dir, 'site');
  fs.mkdirSync(folder, { recursive: true });
  const p = createProject({ name: NAME, folder, agent: 'kimi' });
  ensureStandardEntries(p.id);
  runner.sendMessage(p.id, 'Build the page. [fake:echo] built');
  const note = runner.sendMessage(p.id, 'Post the release note. [fake:wait=30000] [fake:echo] posted');
  for (let i = 0; i < 300 && !prompts().some((t) => t.includes('Post the release note.')); i++) await sleep(50);
  const handedOver = prompts().some((t) => t.includes('Post the release note.'));
  await runner.stopAllRuns(3000);
  const run = db.prepare('SELECT id, status FROM runs WHERE project_id = ?').get(p.id);
  report = { handedOver, status: run.status, logs: logs(run.id), queue: queue(p.id), delivered: Boolean(runner.queueDelivery(note.item.id)) };
} else {
  const p = db.prepare('SELECT id FROM projects WHERE name = ?').get(NAME);
  runner.recoverInterruptedRuns();
  await sleep(300);
  for (let i = 0; i < 600 && (runner.activeRunId(p.id) || runner.queuedMessages(p.id).some((m) => !m.held_reason)); i++) await sleep(100);
  await sleep(500);
  for (let i = 0; i < 300 && runner.activeRunId(p.id); i++) await sleep(100);
  const runs = db.prepare('SELECT id, status, restart_from FROM runs WHERE project_id = ? ORDER BY id').all(p.id);
  report = { runs: runs.map((r) => ({ ...r, logs: logs(r.id) })), prompts: prompts(), queue: queue(p.id) };
}
server.close();
console.log(JSON.stringify(report));
process.exit(0);
