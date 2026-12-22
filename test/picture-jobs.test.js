import { test, after, beforeEach, afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'picture-test-'));
const worker = fileURLToPath(new URL('./fixtures/fake-picture-worker.mjs', import.meta.url));
Object.assign(process.env, {
  RUNNER_SERVER: '0', RUNNER_DATA_DIR: tmp, RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, worker]), RUNNER_CODEX_HOME: path.join(tmp, 'codex'),
  RUNNER_ANTIGRAVITY_HOME: path.join(tmp, 'antigravity'), RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, worker]),
});
const { app } = await import('../src/server.js');
const { db, now } = await import('../src/db.js');
const { setSetting, getSetting, pauseNewWork, resumeNewWork } = await import('../src/settings.js');
const { createAccessToken, createSession } = await import('../src/auth.js');
const oauth = await import('../src/oauthStore.js');
const { backupInfo } = await import('../src/backup.js');
const { getProject } = await import('../src/projects.js');
const store = await import('../src/pictureStore.js');
const queue = await import('../src/pictureQueue.js');
const { invalidateCodexStatus } = await import('../src/agents/codexInfo.js');
const { codexExecArgs } = await import('../src/agents/codex.js');
const { holdPictures, pictureHold, picturePrompt } = await import('../src/pictureProviders.js');

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const base = origin + '/api/v1/images';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
fs.writeFileSync(path.join(tmp, 'fixture.png'), png);
const bearer = token => ({ Authorization: 'Bearer ' + token });
const script = bearer(createAccessToken('Yearloop').token);
const cookie = role => ({ Cookie: 'ar_session=' + createSession({}, role) });

let clientNo = 0;
function grant(pictures) {
  const client = oauth.saveOAuthClient({ client_id: 'yearloop' + ++clientNo, client_name: 'Yearloop' });
  const session = oauth.tokenHash(createSession({}));
  const resource = origin + '/api/v1';
  const verifier = 'x'.repeat(43);
  const redirectUri = 'http://localhost/callback';
  const request = oauth.startConsent(client, session, { resource, redirectUri,
    codeChallenge: createHash('sha256').update(verifier).digest('base64url') });
  const { code } = oauth.finishConsent(request, session, { allow: true, pictures });
  return bearer(oauth.exchangeOAuthCode(client, code, verifier, redirectUri, new URL(resource)).access_token);
}
async function call(method, route, body, auth = script, type = Buffer.isBuffer(body) ? 'image/png' : 'application/json') {
  const res = await fetch(base + route, { method, headers: { ...auth, 'Content-Type': type },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const data = res.status === 204 ? {} : await res.json();
  if (res.status !== 204) assert.equal(data.api_version, 'images-v1', JSON.stringify(data));
  return { code: res.status, ...data };
}
const submit = body => call('POST', '/jobs', body);
const make = (client_job_id, ...prompts) => ({ client_job_id, frames: prompts.map((prompt, i) => ({ frame_id: 'f' + i, prompt })) });
const sessions = () => fs.existsSync(path.join(tmp, 'sessions')) ?
  fs.readFileSync(path.join(tmp, 'sessions'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
async function until(fn, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ready = fn();
    if (ready) return ready;
    await sleep(20);
  }
  assert.fail('Timed out waiting for the worker.');
}
async function finished({ job_id, code }) {
  assert.ok(job_id, 'Expected a job, got HTTP ' + code);
  await until(() => store.requireJob(job_id).finished_at);
  return call('GET', '/jobs/' + job_id);
}
const initiallyOff = !getSetting('picture_jobs');
beforeEach(() => {
  invalidateCodexStatus();
  delete process.env.PICTURE_AUTH;
  delete process.env.PICTURE_USED;
  resumeNewWork();
  setSetting('picture_jobs', true);
  setSetting('picture_daily', 100);
  setSetting('picture_parallel', 1);
  setSetting('picture_reserve', 25);
  setSetting('picture_api', true);
  setSetting('picture_api_daily_usd', 5);
  setSetting('picture_batch', 4);
  db.exec("UPDATE agent_accounts SET rest_until=NULL,reset_known=0; DELETE FROM picture_holds; DELETE FROM picture_usage");
});
after(async () => {
  await queue.shutdownPictures();
  await new Promise(resolve => server.close(resolve));
  db.close();
  removeFolder(tmp);
});

test('owner, script, scopes, origin, off switch and public method boundary', async () => {
  assert.ok(initiallyOff);
  setSetting('picture_jobs', false);
  assert.equal((await call('GET', '/capabilities')).on, false);
  assert.equal((await call('POST', '/jobs', {})).error, 'picture_jobs_off');
  assert.equal((await call('GET', '/jobs/unknown')).code, 503);
  assert.equal((await call('GET', '/capabilities', undefined, {})).code, 401);
  for (const role of ['guest','member']) {
    assert.equal((await call('GET', '/capabilities', undefined, cookie(role))).code, 403);
    assert.equal((await call('POST', '/jobs', {}, cookie(role))).code, 403);
  }
  setSetting('picture_jobs', true);
  const read = grant(false), write = grant(true);
  assert.equal((await call('GET', '/capabilities', undefined, read)).code, 200);
  assert.equal((await call('POST', '/jobs', {}, read)).error, 'read_only');
  assert.equal((await call('DELETE', '/jobs/fake', undefined, read)).code, 403);
  assert.equal((await call('POST', '/jobs', {}, write)).code, 400);
  assert.equal((await call('POST', '/jobs', {}, cookie('owner'))).code, 400);
  const capabilities = await call('GET', '/capabilities');
  assert.equal(capabilities.providers[1].allowance.left_percent, 80);
  assert.equal(capabilities.providers[2].unavailable_reason, 'switched_off');
  assert.deepEqual(capabilities.limits, { max_frames_per_job: 120, max_prompt_chars: 4000, max_reference_bytes: 10485760,
    reference_types: ['image/png','image/jpeg','image/webp'], frames_per_session: 4, sessions_at_once: 1,
    frames_per_day: 100, frames_today: 0, retention_hours: 168 });
  assert.equal((await call('POST', '/jobs', {}, { ...cookie('owner'), Origin: 'https://other.example' })).code, 403);
  for (const suffix of ['projects','images-other']) {
    assert.equal((await fetch(origin + '/api/v1/' + suffix, { method: 'POST', headers: write })).status, 405);
  }
  assert.equal((await call('PUT', '/jobs', {})).code, 405);
  assert.equal((await submit({ padding: 'x'.repeat(1024 * 1024) })).code, 413);
  assert.equal((await submit(make('bad', 'x'.repeat(4001)))).field, 'frames[0].prompt');
  assert.equal((await submit(make('long', ...Array(121).fill('a')))).error, 'too_many_frames');
});

test('owner Agent links can write picture references using their bearer secret', async () => {
  const res = await fetch(origin + '/api/access-tokens', { method: 'POST', headers: {
    ...cookie('owner'), 'Content-Type': 'application/json',
  }, body: JSON.stringify({ agent_link: true, name: 'Pictures' }) });
  const { link } = await res.json();
  const auth = bearer(new URL(link).pathname.split('/').pop());
  const ref = await call('POST', '/references', png, auth);
  assert.equal(ref.code, 201);
  assert.equal((await call('DELETE', '/references/' + ref.reference_id, undefined, auth)).code, 204);
});

test('upload, deduplication, order, references, idempotency, polling and private downloads', async () => {
  const upload = body => call('POST', '/references', body);
  assert.equal((await upload(Buffer.alloc(10 * 1024 * 1024 + 1))).error, 'too_large');
  assert.equal((await call('POST', '/references', png, script, 'text/plain')).error, 'unsupported_type');
  assert.equal((await upload(Buffer.from('no'))).error, 'not_an_image');
  for (const [width, height] of [[8193, 1], [1, 8193], [8000, 5001]]) {
    const large = Buffer.from(png);
    large.writeUInt32BE(width, 16);
    large.writeUInt32BE(height, 20);
    const rejected = await upload(large);
    assert.equal(rejected.code, 400);
    assert.equal(rejected.error, 'too_large_dimensions');
  }
  const ref = await upload(png);
  assert.equal(ref.code, 201);
  assert.equal(ref.width, 1);
  const duplicate = await upload(png);
  assert.equal(duplicate.code, 200);
  assert.equal(duplicate.reference_id, ref.reference_id);
  const refPath = '/references/' + ref.reference_id;
  assert.equal((await call('GET', refPath)).sha256, ref.sha256);
  const body = make('anchors','first','second');
  body.aspect_ratio = '3:4';
  body.frames[0].references = [ref.reference_id];
  body.frames[1].references = ['frame:f0'];
  const job = await submit(body);
  assert.equal(job.code, 202);
  const waiting = call('GET', '/jobs?client_job_id=anchors&wait_seconds=10');
  assert.equal((await call('DELETE', refPath)).error, 'in_use');
  const again = await submit({ provider: 'auto', ...body });
  assert.equal(again.code, 200);
  assert.equal(again.job_id, job.job_id);
  const conflict = await submit({ ...body, aspect_ratio: '1:1' });
  assert.equal(conflict.code, 409);
  assert.equal(conflict.job_id, job.job_id);
  assert.equal((await waiting).job_id, job.job_id);
  const done = await finished(job);
  assert.equal(done.status, 'done');
  assert.equal(done.frames_done, 2);
  assert.deepEqual(sessions().map(s => s.frames[0].frame_id), ['f0','f1']);
  assert.match(sessions()[0].frames[0].prompt, /3:4/);
  const image = await fetch(origin + done.frames[1].image_url, { headers: script });
  assert.equal(image.headers.get('etag'), '"' + ref.sha256 + '"');
  assert.equal(image.headers.get('cache-control'), 'private, max-age=3600');
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const other = make('in-between','another');
  other.frames[0].references = [ref.reference_id, 'job:' + job.job_id + '/f1'];
  assert.equal((await finished(await submit(other))).status, 'done');
  assert.equal(sessions().at(-1).frames[0].referenced_image_paths.length, 2);
  // A finished picture saved before the filenames changed keeps its download URL.
  const legacy = store.frameOf(job.job_id, 'f0');
  fs.renameSync(store.outputPath(legacy), path.join(store.folderOf(job.job_id), 'out', 'f0.png'));
  const old = await fetch(origin + done.frames[0].image_url, { headers: script });
  assert.equal(old.status, 200);
  assert.deepEqual(Buffer.from(await old.arrayBuffer()), png);
  assert.equal((await call('DELETE', refPath)).code, 204);
  const retry = await call('POST', '/jobs/' + job.job_id + '/retry');
  assert.equal(retry.status, 'done');
  assert.equal((await submit({ ...other, client_job_id: 'no-ref' })).error, 'reference_not_found');
  assert.equal((await call('GET', '/jobs/' + job.job_id + '?wait_seconds=61')).code, 400);
  assert.equal((await call('DELETE', '/jobs/' + job.job_id)).code, 204);
  assert.equal(fs.existsSync(store.folderOf(job.job_id)), false);
  assert.equal(store.framesToday(), 3);
});

test('refusal and dependencies, missing or invalid output, and a CLI-reported image', async () => {
  const body = make('errors','refuse','blocked','bad','missing');
  body.frames[1].references = ['frame:f0'];
  const job = await finished(await submit(body));
  assert.equal(job.status, 'failed');
  assert.deepEqual(job.frames.map(f => f.error), ['refused','dependency_failed','invalid_output','invalid_output']);
  assert.deepEqual(job.frames.map(f => f.attempts), [1,0,2,2]);
  assert.equal(job.frames[0].message, 'The provider refused this picture. Content refused.');
  const reported = await finished(await submit(make('cli','reported','refuse')));
  assert.equal(reported.status, 'partial');
  assert.equal(reported.frames[0].status, 'done');
  assert.equal((await call('GET', '/jobs/' + job.job_id + '/frames/f0')).error, 'frame_not_ready');
});

test('reserve, usage limits during a session and daily cap stop work', async () => {
  process.env.PICTURE_USED = '76';
  assert.equal((await submit(make('reserve','one'))).reason, 'reserve');
  const held = store.createJob(store.normalize(make('already-queued','one')), 'chatgpt');
  queue.wakePictures();
  assert.equal((await finished(held)).stop_reason, 'allowance_exhausted');
  process.env.PICTURE_USED = '75';
  invalidateCodexStatus();
  const stopped = await finished(await submit(make('limit','one','limit','three')));
  assert.equal(stopped.stop_reason, 'allowance_exhausted');
  assert.deepEqual(stopped.frames.map(f => f.status), ['done','failed','not_run']);
  assert.ok(Date.parse(stopped.available_again_at) > Date.now());
  assert.equal((await submit(make('limit2','no'))).reason, 'usage_limit');
  assert.ok(Math.abs(Date.parse(stopped.available_again_at) - Date.now() - 3600000) < 10000);
  const capabilities = await call('GET', '/capabilities');
  assert.equal(capabilities.providers[1].unavailable_reason, 'out_of_usage');
  assert.equal(capabilities.providers[1].available_again_at, stopped.available_again_at);
  assert.equal(db.prepare("SELECT rest_until FROM agent_accounts WHERE agent='codex'").get().rest_until, null);
  db.exec('DELETE FROM picture_holds');
  const known = await finished(await submit(make('known','known limit')));
  assert.ok(Math.abs(Date.parse(known.available_again_at) - Date.now() - 3600000) < 10000);
  assert.equal(db.prepare("SELECT rest_until FROM agent_accounts WHERE agent='codex'").get().rest_until, null);
  db.exec('DELETE FROM picture_holds');
  const failed = await finished(await submit(make('runner','runner limit')));
  assert.equal(failed.stop_reason, 'allowance_exhausted');
  assert.equal(db.prepare("SELECT rest_until FROM agent_accounts WHERE agent='codex'").get().rest_until, Date.parse(failed.available_again_at));
  assert.ok(Date.parse(failed.available_again_at) - Date.now() <= 120000);
  db.exec('UPDATE agent_accounts SET rest_until=NULL');
  const unknown = await finished(await submit(make('unknown-reset', 'runner unknown')));
  assert.equal(unknown.stop_reason, 'allowance_exhausted');
  assert.ok(Math.abs(Date.parse(unknown.available_again_at) - Date.now() - 3600000) < 10000);
  assert.equal(db.prepare("SELECT reset_known FROM agent_accounts WHERE agent='codex'").get().reset_known, 0);
  db.exec('UPDATE agent_accounts SET rest_until=NULL');
  setSetting('picture_daily', 2);
  const capped = await finished(await submit(make('daily','1','2')));
  assert.equal(capped.stop_reason, 'daily_cap');
  assert.equal(capped.frames_done, 1);
  assert.equal((await submit(make('daily2','1'))).reason, 'daily_cap');
});

test('pause holds queued work, no paid sign-in or stand-in, no backups, memory or restore points', async () => {
  assert.equal((await finished(await submit(make('private','private picture')))).status, 'done');
  const before = sessions().length;
  pauseNewWork();
  const job = store.createJob(store.normalize(make('paused','x')), 'chatgpt');
  const paused = await call('GET', '/capabilities');
  assert.equal(paused.providers[1].unavailable_reason, 'app_paused');
  queue.wakePictures();
  assert.equal(store.requireJob(job.job_id).status, 'queued');
  process.env.PICTURE_AUTH = 'apiKey';
  invalidateCodexStatus();
  resumeNewWork();
  queue.wakePictures();
  assert.equal((await finished(job)).stop_reason, 'no_image_provider');
  assert.equal((await submit(make('paid','x'))).error, 'no_image_provider');
  assert.equal(sessions().length, before);
  const off = store.createJob(store.normalize(make('off','x')), 'chatgpt');
  setSetting('picture_jobs', false);
  queue.pictureSettingsChanged();
  assert.equal(store.requireJob(off.job_id).stop_reason, 'picture_jobs_off');
  for (const s of sessions()) {
    assert.ok(!s.key && s.args.includes('--ignore-user-config'));
    assert.ok(s.args.includes('forced_login_method="chatgpt"'));
    assert.ok(s.args.includes('features.shell_tool=false'));
    assert.ok(s.args.includes('features.view_image=false'));
    assert.ok(s.args.includes('--no-subagents'));
    assert.equal(s.args[s.args.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(s.args.includes('--ephemeral'));
    assert.ok(s.args.includes('features.apps=false') && s.args.includes('features.plugins=false'));
    assert.ok(s.args.includes('mcp_servers={}'));
    assert.doesNotMatch(s.args.join(' '), /mcp_servers\.|resume/);
  }
  assert.equal(backupInfo({ withFiles: true }).file_count, 0);
  for (const row of db.prepare("SELECT * FROM runs WHERE trigger='pictures'").all()) {
    assert.equal(row.agent, 'codex');
    assert.equal(row.restore_ref, null);
    assert.equal(row.cost_usd, null);
    assert.equal(row.memory_written, null);
    assert.ok(!getProject(row.project_id));
  }
  const project = db.prepare('SELECT * FROM projects WHERE picture_provider IS NOT NULL').get();
  const { createRestorePoint } = await import('../src/restorePoints.js');
  assert.deepEqual(await createRestorePoint(project, 1, 100), { type: 'none' });
  const prompt = picturePrompt({ provider: 'google', job_id: 'img_fixture', aspect_ratio: '3:4' },
    { frame_id: 'a', prompt: 'A', paths: ['/in/file.png'] });
  assert.match(prompt, /generate_image/);
  assert.match(prompt, /"AspectRatio": "3:4"/);
  assert.match(prompt, /"ImagePaths"/);
});

test('legacy Google preferences cannot enable Antigravity or put Google first', async () => {
  db.exec("INSERT OR REPLACE INTO settings(key,value) VALUES ('picture_google','true'),('picture_google_first','true')");
  const body = make('google','portrait');
  assert.equal((await submit({ ...body, provider: 'google' })).error, 'no_image_provider');
  const done = await finished(await submit(body));
  assert.equal(done.provider, 'chatgpt');
  assert.equal(done.status, 'done');
  assert.equal(fs.existsSync(path.join(tmp, 'google-prompt')), false);
});

test('FIFO scheduling reserves daily space across simultaneous sessions', async () => {
  setSetting('picture_parallel', 2);
  setSetting('picture_daily', 2);
  const jobs = ['first','second','third'].map(key => store.createJob(store.normalize(make(key,'wait')), 'chatgpt'));
  queue.wakePictures();
  await until(() => store.pictureStatus().running_frames === 2);
  assert.deepEqual(jobs.map(j => store.jobById(j.job_id).status), ['running','running','queued']);
  await queue.cancelJob(jobs[2].job_id, true);
  await Promise.all(jobs.slice(0,2).map(j => queue.cancelJob(j.job_id)));
  assert.equal(store.pictureStatus().running_frames, 0);
});

test('cancel stops the worker, preserves good frames and retry only runs unfinished work', async () => {
  const job = await submit(make('cancel','finish','wait'));
  const route = '/jobs/' + job.job_id;
  await until(() => fs.existsSync(path.join(store.folderOf(job.job_id), 'out', '0000.png')));
  assert.equal(store.pictureStatus().running_frames, 1);
  setSetting('heartbeat', now());
  assert.equal(execFileSync(process.execPath, ['src/cli.js','busy'], { encoding: 'utf8', timeout: 10000 }).trim(), '1');
  assert.equal((await call('POST', route + '/retry')).error, 'job_running');
  const waiting = call('GET', route + '?wait_seconds=10');
  await sleep(50);
  const stopped = await call('POST', route + '/cancel');
  assert.equal((await waiting).status, 'cancelled');
  assert.deepEqual(stopped.frames.map(f => f.status), ['done','not_run']);
  assert.equal((await call('POST', route + '/cancel')).status, 'cancelled');
  fs.writeFileSync(path.join(tmp, 'continue'), '');
  assert.equal((await call('POST', route + '/retry')).status, 'queued');
  assert.equal((await finished(job)).status, 'done');
  assert.deepEqual(sessions().at(-1).frames.map(f => f.frame_id), ['f1']);
});

test('recovery keeps a good output, refunds interrupted attempts, and retention removes files', async () => {
  const ref = store.upload(png, 'image/png').body;
  const job = store.createJob(store.normalize(make('recovery','one','two')), 'chatgpt');
  db.prepare("UPDATE picture_jobs SET status='running' WHERE job_id=?").run(job.job_id);
  db.prepare("UPDATE picture_frames SET status='running',attempts=1 WHERE job_id=?").run(job.job_id);
  store.writeFile(store.outputPath(store.frameOf(job.job_id, 'f0'), 'png'), png);
  queue.recoverPictures();
  assert.deepEqual(store.framesOf(job.job_id).map(f => [f.status,f.attempts]), [['done',1],['queued',0]]);
  queue.wakePictures();
  assert.equal((await finished(job)).status, 'done');
  store.sweepPictures(new Date(Date.now() + 8 * 86400_000).toISOString());
  assert.ok(!store.jobById(job.job_id));
  assert.equal(fs.existsSync(store.folderOf(job.job_id)), false);
  assert.throws(() => store.reference(ref.reference_id), { error: 'reference_not_found' });
  assert.equal(fs.readdirSync(path.join(tmp,'pictures','references')).length, 0);
});

test('one frame per turn, no shifts after a failed frame, portable filenames and bounded errors', async () => {
  for (const id of ['.', '..', '_start', '-start', ':start']) {
    assert.equal((await submit(make(id, 'one'))).field, 'client_job_id');
    assert.equal((await submit({ client_job_id: 'check', frames: [{ frame_id: id, prompt: 'one' }] })).field, 'frames[0].frame_id');
  }
  const body = make('mapping', 'copy:1', 'fail', 'copy:2', 'copy:3');
  const ids = ['A', 'CON', 'a', 'NUL'];
  body.frames.forEach((f, i) => { f.frame_id = ids[i]; });
  const start = sessions().length;
  const job = await finished(await submit(body));
  assert.deepEqual(job.frames.map(f => f.width), [1, null, 2, 3]);
  assert.deepEqual(sessions().slice(start).map(s => s.frames.map(f => f.frame_id)), [['A'], ['CON'], ['a'], ['NUL'], ['CON']]);
  assert.equal(job.frames[1].error, 'generation_failed');
  const prefix = 'The provider could not make this picture. ';
  assert.ok(job.frames[1].message.startsWith(prefix));
  assert.match(job.frames[1].message, /\[REDACTED\]/);
  assert.equal(job.frames[1].message.length, prefix.length + 300);
  assert.equal(db.prepare("SELECT rest_until FROM agent_accounts WHERE agent='codex'").get().rest_until, null);
  assert.deepEqual(fs.readdirSync(path.join(store.folderOf(job.job_id), 'out')).sort(), ['0000.png','0002.png','0003.png']);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'codex', 'generated_images')), []);
  const diagnostic = await finished(await submit(make('quoted-limit', 'diagnostic')));
  assert.equal(diagnostic.stop_reason, null);
  assert.equal(diagnostic.frames[0].error, 'generation_failed');
  assert.equal(db.prepare("SELECT rest_until FROM agent_accounts WHERE agent='codex'").get().rest_until, null);
  const invalid = await finished(await submit(make('invalid-events', 'multiple', 'wrong paths', 'missing')));
  assert.deepEqual(invalid.frames.map(f => f.error), Array(3).fill('invalid_output'));
  assert.ok(invalid.frames.every(f => f.attempts === 2 && !f.image_url));
});

test('Codex 0.179 requires exactly one completed image call and one file in the fresh thread', async () => {
  const valid = await finished(await submit(make('thread-images', 'live', 'legacy', 'legacy call')));
  assert.equal(valid.status, 'done');
  assert.ok(valid.frames.every(f => f.sha256 === store.digest(png) && f.attempts === 1));
  const invalid = await finished(await submit(make('missing-or-extra', 'empty', 'multiple', 'no call', 'extra call')));
  assert.ok(invalid.frames.every(f => f.error === 'invalid_output' && f.attempts === 2));
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'codex', 'generated_images')), []);
});

test('thread collection rejects escapes, links and mismatched folders', () => {
  const home = path.join(tmp, 'test-profile');
  const dir = path.join(home, 'generated_images', 'test-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'saved.JPEG'), png);
  assert.deepEqual(store.readThreadImage(home, 'test-1'), png);
  for (const id of ['../test-1', 'x/../test-1', 'other', '.', '', undefined]) assert.equal(store.readThreadImage(home, id), null);
  if (process.platform !== 'win32') {
    fs.symlinkSync(dir, path.join(home, 'generated_images', 'redirect'));
    assert.equal(store.readThreadImage(home, 'redirect'), null);
    fs.symlinkSync(path.join(tmp, 'fixture.png'), path.join(dir, 'linked.png'));
    fs.unlinkSync(path.join(dir, 'saved.JPEG'));
    assert.equal(store.readThreadImage(home, 'test-1'), null);
  }
});

test('picture exec is ephemeral and disables additional tools without changing coding', () => {
  const base = { folder: tmp, memoryUrl: 'http://localhost/unused', instructions: '' };
  const coding = codexExecArgs(base);
  const pictures = codexExecArgs({ ...base, pictures: true });
  for (const arg of ['--ephemeral', '--ignore-user-config', '--no-subagents', 'features.shell_tool=false',
    'features.view_image=false', 'web_search="disabled"', 'mcp_servers={}']) {
    assert.ok(pictures.includes(arg), arg);
    assert.ok(!coding.includes(arg), arg);
  }
  for (const feature of ['hooks', 'memories', 'external_agent_memory_import', 'mcp_connection_sharing',
    'skill_mcp_dependency_install', 'goals', 'sleep_tool', 'model_catalog_lookup', 'multi_agent', 'tool_suggest']) {
    assert.equal(pictures[pictures.indexOf(feature) - 1], '--disable', feature);
    assert.ok(!coding.includes(feature));
  }
  // Existing shared protections must stay in force for coding as well.
  for (const arg of ['features.apps=false', 'features.plugins=false']) {
    assert.ok(pictures.includes(arg) && coding.includes(arg));
  }
  assert.ok(coding.some(arg => arg.includes(base.memoryUrl)));
  assert.ok(!pictures.some(arg => arg.includes(base.memoryUrl)));
});

test('model reset dates are ignored, provider holds are bounded, and switching off clears them', async () => {
  db.prepare("INSERT INTO picture_holds VALUES ('chatgpt', ?)").run(Date.parse('2099-01-01T00:00:00Z'));
  store.sweepPictures();
  assert.equal(pictureHold('chatgpt'), null);
  const job = await finished(await submit(make('far-future', 'far limit')));
  assert.equal(job.stop_reason, 'allowance_exhausted');
  assert.ok(Math.abs(Date.parse(job.available_again_at) - Date.now() - 3600000) < 10000);
  assert.ok(Math.abs(Date.parse(holdPictures('google', '2099-01-01T00:00:00Z')) - Date.now() - 86400000) < 10000);
  setSetting('picture_jobs', false);
  queue.pictureSettingsChanged();
  setSetting('picture_jobs', true);
  queue.pictureSettingsChanged();
  assert.equal(pictureHold('chatgpt'), null);
  assert.equal(pictureHold('google'), null);
  assert.equal((await call('GET', '/capabilities')).providers[1].available, true);
});

test('capabilities and submission share the per-home account and usage probe', async () => {
  const count = () => fs.statSync(path.join(tmp, 'checks'), { throwIfNoEntry: false })?.size ?? 0;
  const start = count();
  await Promise.all([call('GET', '/capabilities'), call('GET', '/capabilities')]);
  await finished(await submit(make('cache', 'one')));
  await call('GET', '/capabilities');
  assert.equal(count(), start + 1);
  invalidateCodexStatus();
  await call('GET', '/capabilities');
  assert.equal(count(), start + 2);
});

test('restart preserves refusals and a skipped dependency fails its consumer', () => {
  const body = make('old-worker', 'refuse', 'skip', 'depends');
  body.frames[2].references = ['frame:f1'];
  const { job_id } = store.createJob(store.normalize(body), 'chatgpt');
  db.prepare("UPDATE picture_jobs SET status='running' WHERE job_id=?").run(job_id);
  db.prepare("UPDATE picture_frames SET status='running',attempts=1 WHERE job_id=? AND position=0").run(job_id);
  db.prepare("UPDATE picture_frames SET status='not_run' WHERE job_id=? AND position=1").run(job_id);
  store.writeFile(store.outputPath(store.frameOf(job_id, 'f0'), 'refused.txt'), 'Content refused.');
  queue.recoverPictures();
  assert.equal(store.frameOf(job_id, 'f0').error, 'refused');
  assert.equal(store.frameOf(job_id, 'f0').attempts, 1);
  assert.equal(store.referencePaths(store.frameOf(job_id, 'f2'), new Map()).error, 'dependency_failed');
  store.removeJob(job_id);
});

test('DELETE and the sweep retry only picture originals inside generated_images', () => {
  const home = path.join(tmp, 'codex');
  const dir = path.join(home, 'generated_images');
  fs.mkdirSync(dir, { recursive: true });
  const original = path.join(dir, 'leftover.png');
  const other = path.join(dir, 'unrelated.png');
  const outside = path.join(home, 'outside.png');
  for (const file of [original, other, outside]) fs.writeFileSync(file, png);
  store.trackPictureThread('gone', home, 'interrupted');
  fs.mkdirSync(path.join(dir, 'interrupted'));
  fs.writeFileSync(path.join(dir, 'interrupted', 'unsent.png'), png);
  store.trackOriginal('gone', home, original);
  store.trackOriginal('gone', home, outside);
  store.sweepPictures();
  assert.ok(!fs.existsSync(path.join(dir, 'interrupted', 'unsent.png')));
  assert.ok(!fs.existsSync(original));
  assert.ok(fs.existsSync(other) && fs.existsSync(outside));
  fs.writeFileSync(original, png);
  const { job_id } = store.createJob(store.normalize(make('remove', 'one')), 'chatgpt');
  store.trackOriginal(job_id, home, original);
  store.removeJob(job_id);
  assert.ok(!fs.existsSync(original));
  assert.ok(fs.existsSync(other) && fs.existsSync(outside));
});

describe('Google Flow helper', () => {
  const id = 'laptop_01';
  const registration = { worker_id: id, name: 'Laptop', provider: 'flow', version: '1.0.0', state: 'ready' };
  const post = (route, body, auth) => call('POST', '/workers' + route, body, auth);
  const poll = fields => post('/poll', { ...registration, ...fields });
  const list = async () => (await call('GET', '/workers')).workers;
  const google = async () => (await call('GET', '/capabilities')).providers.find(p => p.id === 'google');
  const job = (name, ...prompts) => submit({ ...make(name, ...prompts), provider: 'google' });
  const gap = () => db.exec('DELETE FROM flow_pacing');
  const taskUrl = task => '/tasks/' + task.task_id;
  const headers = task => ({ ...script, 'X-Flow-Lease': task.lease_token });
  const fail = (t, kind, retry_after_seconds) => post(taskUrl(t) + '/fail', { kind, message: 'Test failure', retry_after_seconds }, headers(t));
  const result = (t, bytes = png) => post(taskUrl(t) + '/result', bytes, headers(t));
  const heartbeat = t => post(taskUrl(t) + '/heartbeat', {}, headers(t));
  beforeEach(() => {
    db.exec("DELETE FROM picture_jobs WHERE via='flow_helper'; DELETE FROM flow_usage; DELETE FROM flow_workers");
    gap();
    setSetting('picture_flow', true);
    setSetting('picture_flow_daily', 100);
  });

  test('write access even on GET, public installer, manifest and file integrity', async () => {
    for (const auth of [grant(false), cookie('guest'), cookie('member')]) {
      assert.equal((await call('GET', '/workers', undefined, auth)).code, 403);
      assert.equal((await post('/poll', registration, auth)).code, 403);
    }
    assert.equal((await post('/poll', registration, grant(true))).code, 200);
    setSetting('picture_jobs', false);
    assert.equal((await poll()).reason, 'provider_off');
    const install = await fetch(origin + '/flow-helper/install.ps1');
    assert.match(install.headers.get('content-type'), /text\/plain/);
    const scriptText = await install.text();
    assert.match(scriptText, /SUBCREW_LINK/);
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference="Stop"; [void][scriptblock]::Create((Get-Content -Raw flow-helper/install.ps1))']);
    }
    assert.doesNotMatch(scriptText, /arc_link_|Bearer [\w-]{32}/);
    const manifest = await call('GET', '/workers/helper/manifest');
    assert.ok(manifest.files.some(f => f.path === 'helper.mjs'));
    for (const file of manifest.files) {
      assert.doesNotMatch(file.path, /node_modules|(^|\/)\./);
      const response = await fetch(base + '/workers/helper/files/' + file.path, { headers: script });
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const data = Buffer.from(await response.arrayBuffer());
      assert.equal(data.length, file.bytes);
      assert.equal(store.digest(data), file.sha256);
    }
    assert.equal((await call('GET', '/workers/helper/files/.env')).code, 404);
    assert.equal((await call('GET', '/workers/helper/files/..%2fsrc%2fserver.js')).code, 404);
  });

  test('readiness, auto order, references in order, one lease, heartbeat, validation and replay', async () => {
    assert.equal((await google()).unavailable_reason, 'helper_offline');
    assert.equal((await poll({ worker_id: 'bad' })).code, 400);
    assert.equal((await poll({ wait_seconds: 26 })).code, 400);
    await poll({ state: 'needs_sign_in' });
    assert.equal((await google()).unavailable_reason, 'helper_needs_owner');
    db.exec("UPDATE flow_workers SET last_seen='2020-01-01'");
    assert.equal((await list())[0].state, 'offline');
    assert.equal((await google()).unavailable_reason, 'helper_offline');
    await poll();
    assert.equal((await google()).via, 'flow_helper');
    assert.equal((await google()).frames_left_today, 100);
    setSetting('picture_reserve', 100);
    const ref = await call('POST', '/references', png);
    const anchor = await submit(make('flow-anchor','anchor'));
    assert.equal(anchor.provider, 'google');
    const task = (await poll()).task;
    assert.equal(task.lease_seconds, 180);
    assert.equal(task.model, 'Nano Banana 3');
    assert.equal(task.accept_upload_rights, false);
    assert.equal(task.attempt, 1);
    assert.equal((await poll()).task, null);
    db.exec('UPDATE flow_tasks SET expires_ms=expires_ms-90000');
    queue.recoverPictures();
    assert.equal((await heartbeat(task)).lease_seconds, 180);
    assert.ok(db.prepare('SELECT expires_ms FROM flow_tasks').get().expires_ms > Date.now() + 170000);
    assert.equal((await result(task, Buffer.from('bad'))).error, 'invalid_output');
    assert.equal((await result(task, {})).code, 415);
    assert.equal((await result(task, Buffer.alloc(32 * 1024 * 1024 + 1))).code, 413);
    assert.equal((await result(task)).code, 200);
    assert.equal((await result(task)).code, 200);
    assert.equal((await heartbeat(task)).code, 410);
    assert.equal((await list())[0].frames_last_24h, 1);
    const request = make('flow-sequence','one','two');
    request.frames[1].references = ['frame:f0', ref.reference_id, 'job:' + anchor.job_id + '/f0'];
    request.aspect_ratio = '2:3';
    const seq = await submit(request);
    assert.equal((await poll()).reason, 'pacing');
    gap();
    await result((await poll()).task);
    gap();
    const next = (await poll()).task;
    assert.equal(next.aspect_ratio, '2:3');
    assert.equal(next.prompt, 'two');
    assert.equal(next.references.length, 3);
    for (const [i, r] of next.references.entries()) {
      assert.equal(r.index, i);
      const resp = await fetch(origin + r.url, { headers: headers(next) });
      assert.equal(resp.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await resp.arrayBuffer()), png);
    }
    await result(next);
    assert.equal((await finished(seq)).frames_done, 2);
    assert.equal((await google()).frames_left_today, 97);
  });

  test('a live Flow lease keeps Google available past 90 seconds and worker requests refresh last seen', async () => {
    const { flowWorkerDescription } = await import('../public/js/settingsPages.js');
    const stale = new Date(Date.now() - 104000).toISOString();
    const age = () => db.prepare('UPDATE flow_workers SET last_seen=?').run(stale);
    await poll();
    await job('long-flow', 'slow');
    const task = (await poll()).task;
    age();
    const [working] = await list();
    assert.equal(working.state, 'busy');
    assert.match(flowWorkerDescription(working), /^working · Last seen /);
    assert.equal((await google()).available, true);
    const queued = await job('while-working', 'next');
    assert.equal(queued.status, 'queued');
    assert.equal(store.requireJob(queued.job_id).via, 'flow_helper');
    assert.equal((await heartbeat(task)).code, 200);
    assert.ok((await list())[0].last_seen > stale);
    gap();
    assert.equal((await poll()).task, null);
    age();
    assert.equal((await result(task)).code, 200);
    assert.ok((await list())[0].last_seen > stale);
    assert.equal((await google()).available, true);
    const next = (await poll()).task;
    assert.equal(next.job_id, queued.job_id);
    age();
    assert.equal((await fail(next, 'needs_owner')).code, 200);
    assert.ok((await list())[0].last_seen > stale);
    assert.equal((await google()).unavailable_reason, 'helper_needs_owner');
  });

  test('expired Flow leases and rejected heartbeats cannot keep a stale helper online', async () => {
    await poll();
    await job('expired-flow', 'slow');
    const task = (await poll()).task;
    db.exec("UPDATE flow_workers SET last_seen='2020-01-01'; UPDATE flow_tasks SET expires_ms=0");
    assert.equal((await google()).unavailable_reason, 'helper_offline');
    assert.equal((await heartbeat(task)).code, 410);
    assert.equal((await list())[0].state, 'offline');
  });

  test('Google only uses Flow, even when Antigravity is signed in', async () => {
    const profile = path.join(tmp, 'antigravity', 'antigravity-cli');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
    setSetting('picture_reserve', 0);
    setSetting('picture_flow_gap', 0);
    assert.equal(getSetting('picture_flow_gap'), 15);
    setSetting('picture_flow_gap', 45);
    setSetting('picture_flow_daily', 1001);
    assert.equal(getSetting('picture_flow_daily'), 1000);
    await poll();
    const flow = await job('flow-first', 'test');
    assert.equal(store.requireJob(flow.job_id).via, 'flow_helper');
    await poll({ state: 'busy' });
    assert.equal((await google()).available, false);
    queue.wakePictures();
    assert.equal(store.requireJob(flow.job_id).status, 'queued');
    await queue.cancelJob(flow.job_id);
    const local = await job('flow-unavailable', 'test');
    assert.equal(local.error, 'no_image_provider');
    assert.equal((await poll()).task, null);
    assert.equal(fs.existsSync(path.join(tmp, 'google-prompt')), false);
  });

  test('Flow fails every dependent frame across independent queued work without another poll', async () => {
    await poll();
    const body = make('flow-chain','refused','independent','dependent','chained');
    body.frames[2].references = ['frame:f0'];
    body.frames[3].references = ['frame:f2'];
    const { job_id } = await submit({ ...body, provider: 'google' });
    await fail((await poll()).task, 'refused');
    assert.deepEqual(store.framesOf(job_id).map(f => [f.status, f.error]), [
      ['failed','refused'], ['queued',null], ['failed','dependency_failed'], ['failed','dependency_failed'],
    ]);
    assert.equal(store.requireJob(job_id).status, 'queued');
  });

  test('Flow settings version is stable across polls and wakes a waiting helper on change', async () => {
    const first = await poll();
    assert.match(first.settings_version, /^[0-9a-f]{12}$/);
    await job('version-check','portrait');
    const leased = await poll();
    assert.ok(leased.task);
    assert.equal(leased.settings_version, first.settings_version);
    await fail(leased.task, 'needs_owner');
    const waiting = poll({ state: 'needs_owner', note: 'Waiting for settings', wait_seconds: 10 });
    await until(() => db.prepare("SELECT 1 FROM flow_workers WHERE note='Waiting for settings'").get());
    setSetting('picture_flow_daily', 99);
    const changed = await Promise.race([waiting, sleep(5000, null, { ref: false })]);
    assert.ok(changed, 'Expected a settings change to end the poll early');
    assert.notEqual(changed.settings_version, first.settings_version);
    assert.equal(changed.settings_version, (await poll()).settings_version);
  });

  test('expiry, terminal errors, owner intervention, refusal and dependent frame', async () => {
    await poll();
    const request = { ...make('flow-failures','broken','refused','skip'), provider: 'google' };
    request.frames[2].references = ['frame:f1'];
    const submitted = await submit(request);
    const first = (await poll()).task;
    await fail(first, 'needs_owner');
    assert.equal((await google()).unavailable_reason, 'helper_needs_owner');
    gap();
    const again = (await poll()).task;
    assert.equal(again.attempt, 1);
    db.exec('UPDATE flow_tasks SET expires_ms=0');
    assert.equal((await heartbeat(again)).code, 410);
    gap();
    const second = (await poll()).task;
    assert.equal(second.attempt, 2);
    await fail(second, 'error');
    gap();
    await fail((await poll()).task, 'refused');
    assert.equal(store.requireJob(submitted.job_id).status, 'failed');
    assert.deepEqual((await finished(submitted)).frames.map(f => f.error), ['generation_failed','refused','dependency_failed']);
  });

  test('every task operation needs its lease token, including result replay', async () => {
    await poll();
    const ref = await call('POST', '/references', png);
    const body = make('flow-binding','one');
    body.frames[0].references = [ref.reference_id];
    await submit({ ...body, provider: 'google' });
    await job('flow-other','two');
    const a = (await poll()).task;
    gap();
    const b = (await poll({ worker_id: 'other_laptop' })).task;
    assert.ok(a.lease_token && b.lease_token && a.lease_token !== b.lease_token);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM flow_tasks').all()).includes(a.lease_token));
    assert.equal((await post(taskUrl(a) + '/heartbeat', {})).code, 410);
    const wrong = { ...a, lease_token: b.lease_token };
    assert.equal((await heartbeat(wrong)).code, 410);
    assert.equal((await fail(wrong,'error')).code, 410);
    assert.equal((await result(wrong)).code, 410);
    assert.equal((await fetch(origin + a.references[0].url, { headers: headers(wrong) })).status, 410);
    assert.equal((await result(a)).code, 200);
    assert.equal((await result(wrong)).code, 410);
    assert.equal((await result(a)).code, 200);
    await result(b);
  });

  test('closed, superseded and deleted polls leave commands and queued frames alone', async () => {
    const { pollFlow } = await import('../src/flowQueue.js');
    const abort = new AbortController();
    const pending = fetch(base + '/workers/poll', {
      method: 'POST', headers: { ...script, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...registration, wait_seconds: 25 }), signal: abort.signal,
    }).catch(e => e.name);
    await until(() => db.prepare('SELECT 1 FROM flow_workers').get());
    abort.abort();
    assert.equal(await pending, 'AbortError');
    await post('/' + id + '/command', { command: 'report' });
    assert.equal(pollFlow(id, () => false), null);
    await sleep(1100);
    assert.equal((await poll()).command, 'report');
    await job('disconnected', 'portrait');
    let checks = 0;
    assert.equal(pollFlow(id, () => ++checks === 1), null);
    assert.equal(db.prepare('SELECT count(*) n FROM flow_tasks').get().n, 0);
    await result((await poll()).task);
    const older = poll({ wait_seconds: 25, note: 'old' });
    await until(() => db.prepare("SELECT 1 FROM flow_workers WHERE note='old'").get());
    const newer = poll({ wait_seconds: 25, note: 'new' });
    assert.equal((await older).error, 'poll_ended');
    await call('DELETE','/workers/' + id);
    assert.equal((await newer).error, 'poll_ended');
    assert.equal((await list()).length, 0);
  });

  test('helper outputs and screenshots obey reference dimension limits and a 1 MiB screenshot cap', async () => {
    await poll();
    await job('flow-big','one');
    const task = (await poll()).task;
    const screenshot = data => post('/' + id + '/reports', {
      level: 'info', message: 'check', screenshot_base64: data.toString('base64'),
    });
    for (const [w,h] of [[8193,1],[1,8193],[8000,5001]]) {
      const oversized = Buffer.from(png);
      oversized.writeUInt32BE(w,16);
      oversized.writeUInt32BE(h,20);
      assert.equal((await result(task, oversized)).error, 'too_large_dimensions');
      assert.equal((await screenshot(oversized)).error, 'too_large_dimensions');
    }
    const padded = size => Buffer.concat([png.subarray(0,-12),Buffer.alloc(size-png.length),png.subarray(-12)]);
    assert.equal((await screenshot(padded(1024 * 1024 + 1))).code, 400);
    assert.equal((await screenshot(padded(1024 * 1024))).code, 200);
    await result(task);
  });

  test('limits refund attempts, stop the job and cap Flow holds independently', async () => {
    for (const hours of [6, 24]) {
      db.exec('DELETE FROM picture_holds');
      gap();
      await poll();
      const submitted = await job('limit-' + hours, 'limited');
      const start = Date.now();
      await fail((await poll()).task, 'limit', hours === 6 ? undefined : 999999);
      const status = await finished(submitted);
      assert.equal(status.stop_reason, 'allowance_exhausted');
      assert.equal(status.frames[0].attempts, 0);
      assert.equal(pictureHold('google'), null);
      const g = await google();
      assert.equal(g.unavailable_reason, 'out_of_usage');
      assert.ok(Math.abs(Date.parse(g.available_again_at) - start - hours * 3600000) < 5000);
      assert.equal((await poll()).reason, 'hold');
      assert.equal((await job('blocked-' + hours, 'x')).code, 429);
    }
  });

  test('rolling 24 hours survives deletion, reserves slots and stops remaining frames', async () => {
    await poll();
    setSetting('picture_flow_daily', 1);
    const j = await job('flow-cap','one','two');
    const t = (await poll()).task;
    gap();
    assert.equal((await poll({ worker_id: 'another_pc' })).reason, 'daily_cap');
    await result(t);
    assert.equal((await finished(j)).stop_reason, 'daily_cap');
    await call('DELETE', '/jobs/' + j.job_id);
    assert.equal((await google()).unavailable_reason, 'daily_cap');
    assert.equal((await job('capped','x')).reason, 'daily_cap');
    db.exec('UPDATE flow_usage SET made_ms=made_ms-86400001');
    assert.equal((await google()).frames_left_today, 1);
  });

  test('cancel and either switch revoke leases immediately', async () => {
    for (const key of ['cancel','picture_flow','picture_jobs']) {
      gap();
      await poll();
      const j = await job('flow-off-' + key,'x');
      const t = (await poll()).task;
      if (key === 'cancel') await call('POST', '/jobs/' + j.job_id + '/cancel');
      else {
        setSetting(key, false);
        queue.pictureSettingsChanged();
        assert.equal((await poll()).reason, 'provider_off');
        assert.equal(store.requireJob(j.job_id).stop_reason, key + '_off');
        setSetting(key, true);
      }
      assert.equal((await heartbeat(t)).code, 410);
      assert.equal((await result(t)).code, 410);
      assert.equal((await fail(t, 'error')).code, 410);
    }
  });

  test('one-shot command wakes a poll, reports redact and expire, delete forgets helper', async () => {
    await poll();
    const waiting = poll({ wait_seconds: 4 });
    await post('/' + id + '/command', { command: 'report' });
    assert.equal((await waiting).command, 'report');
    assert.equal((await poll()).command, undefined);
    const route = '/' + id + '/reports';
    const body = { level: 'info', message: script.Authorization, text: '/connect/private-value',
      url: 'https://example.test/?token=private-value', screenshot_base64: png.toString('base64') };
    assert.equal((await post(route, { ...body, text: 'X'.repeat(100001) })).code, 400);
    assert.equal((await post(route, { ...body, screenshot_base64: 'abcd' })).code, 400);
    assert.equal((await post(route, { ...body, screenshot_base64: 'a'.repeat(4 * 1024 * 1024 + 4) })).code, 400);
    for (let i=0; i<21; i++) assert.equal((await post(route, body)).code, 200);
    const [w] = await list();
    assert.equal(w.reports.length, 20);
    assert.ok(!JSON.stringify(w).includes(script.Authorization));
    assert.doesNotMatch(JSON.stringify(w), /private-value|iVBOR/);
    const url = '/workers' + route + '/' + w.reports[0].id + '/screenshot';
    assert.deepEqual(Buffer.from(await (await fetch(base + url, { headers: script })).arrayBuffer()), png);
    db.exec("UPDATE flow_reports SET created_at='2020-01-01'");
    store.sweepPictures();
    assert.equal((await call('GET',url)).code, 404);
    assert.equal((await list())[0].reports.length, 0);
    await call('DELETE','/workers/' + id);
    assert.equal((await list()).length, 0);
  });

  test('helper refuses corrupted downloads before switching versions', async () => {
    const { install } = await import('../flow-helper/update.mjs');
    const folder = fs.mkdtempSync(path.join(tmp,'bad-update-'));
    const manifest = await call('GET', '/workers/helper/manifest');
    fs.writeFileSync(path.join(folder, 'current.txt'), '0.1.0');
    await assert.rejects(install(folder, async route => {
      if (route === '/helper/manifest') return manifest;
      const bytes = Buffer.from(await (await fetch(base + '/workers' + route, { headers: script })).arrayBuffer());
      bytes[0] ^= 1;
      return bytes;
    }, manifest.version, true), /checksum/);
    assert.equal(fs.readFileSync(path.join(folder, 'current.txt'), 'utf8'), '0.1.0');
    assert.deepEqual(fs.readdirSync(path.join(folder, 'app')), []);
  });

  function laptop() {
    const data = fs.mkdtempSync(path.join(tmp,'laptop-'));
    const source = fileURLToPath(new URL('../flow-helper/', import.meta.url));
    const old = path.join(data,'app','0.1.0');
    fs.mkdirSync(old, { recursive: true });
    for (const file of fs.readdirSync(source).filter(name => name.endsWith('.mjs'))) {
      fs.copyFileSync(path.join(source, file), path.join(old, file));
    }
    fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    fs.writeFileSync(path.join(data, 'current.txt'), '0.1.0');
    const key = createAccessToken('Test laptop', null, true).token;
    fs.writeFileSync(path.join(data,'config.json'), JSON.stringify({
      worker_id: id, name: registration.name, link: origin + '/connect/' + key,
    }));
    const pkg = JSON.parse(fs.readFileSync(path.join(source,'package.json')));
    let output = '';
    function start() {
      const child = fork(path.join(old, 'helper.mjs'), [], { silent: true, execArgv: [], env: {
        ...process.env, SUBCREW_HELPER_FAKE: '1', SUBCREW_HELPER_DIR: data,
      } });
      for (const stream of [child.stdout,child.stderr]) stream.on('data', chunk => { output += chunk; });
      return child;
    }
    return { data, old, source, pkg, key, start, logs: () => output };
  }

  test('first install crashes before registration are reported and retried with backoff', async () => {
    const { data, old, start, logs } = laptop();
    const { activate, recordExit, currentVersion } = await import('../flow-helper/recovery.mjs');
    fs.rmSync(path.join(data, 'current.txt'));
    activate(data, '0.1.0');
    for (let i = 0; i < 2; i++) recordExit(data, '0.1.0', 100, false, false);
    fs.writeFileSync(path.join(old, 'fakeDriver.mjs'), "console.log('Broken install'); process.exit(1);");
    const child = start();
    try {
      await until(() => logs().includes('Restarting in 10 seconds'));
      assert.match(logs(), /Restarting in 5 seconds[\s\S]*Broken install/);
      assert.equal(currentVersion(data), '0.1.0');
      const [helper] = await list();
      assert.equal(helper.state, 'needs_owner');
      assert.equal(helper.reports.length, 1);
      assert.match(helper.reports[0].message, /No healthy version/);
    } finally {
      if (child.connected) child.send('stop');
      if (child.exitCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(7000) }).catch(() => child.kill());
    }
  });

  test('the supervisor restarts a crashing fake worker, rolls back, reports and skips the bad update', async () => {
    const { data, old, pkg, start, logs } = laptop();
    const { activate } = await import('../flow-helper/recovery.mjs');
    const broken = path.join(data, 'app', pkg.version);
    fs.cpSync(old, broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'package.json'), JSON.stringify(pkg));
    fs.writeFileSync(path.join(broken, 'fakeDriver.mjs'), "console.log('Simulated crash'); process.exit(75);");
    activate(data, pkg.version);
    const child = start();
    try {
      await until(() => db.prepare("SELECT 1 FROM flow_reports WHERE message LIKE 'Rolled back%'").get(), 40000);
      assert.match(logs(), /Restarting in 5 seconds[\s\S]*Restarting in 10 seconds/);
      assert.equal(logs().split('Simulated crash').length - 1, 3);
      assert.equal(fs.readFileSync(path.join(data, 'current.txt'), 'utf8'), '0.1.0');
      await post('/' + id + '/command', { command: 'update' });
      await until(() => logs().includes('Waiting for a different version.'));
      assert.ok(!logs().includes('Verifying an update.'));
      assert.equal((await list())[0].version, '0.1.0');
    } finally {
      if (child.connected) child.send('stop');
      if (child.exitCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(7000) }).catch(() => child.kill());
    }
  });

  test('fake laptop updates, restarts, locks, reports, delivers, handles failures and discards a lost lease', async () => {
    const { data, old, pkg, key, start, logs } = laptop();
    for (const dir of ['uploads','downloads']) {
      fs.mkdirSync(path.join(data, dir));
      fs.writeFileSync(path.join(data, dir, 'keep'), 'saved');
    }
    fs.writeFileSync(path.join(data, 'flow-state.json'), '{}');
    fs.mkdirSync(path.join(data, 'references-abc123'));
    // Corrupt a single file in transit, leaving the server manifest untouched.
    const tamper = (req, res) => {
      if (!req.url.endsWith('/helper/files/helper.mjs')) return;
      const end = res.end;
      res.end = function (data, ...args) {
        const bytes = Buffer.from(data);
        bytes[0] ^= 1;
        return end.call(this, bytes, ...args);
      };
    };
    server.prependListener('request', tamper);
    const bad = start();
    try {
      await until(() => logs().includes('Update failed verification'));
      assert.equal(fs.readFileSync(path.join(data,'current.txt'),'utf8'), '0.1.0');
    } finally {
      server.off('request', tamper);
      if (bad.connected) bad.send('stop');
      if (bad.exitCode === null) await once(bad, 'exit', { signal: AbortSignal.timeout(7000) }).catch(() => bad.kill());
    }
    const child = start();
    const starts = () => logs().split('driver) started.').length - 1;
    const active = () => db.prepare('SELECT * FROM flow_tasks WHERE expires_ms IS NOT NULL').get();
    const reports = () => db.prepare('SELECT count(*) n FROM flow_reports').get().n;
    try {
      await until(() => db.prepare('SELECT version FROM flow_workers').get()?.version === pkg.version);
      assert.equal(fs.readFileSync(path.join(data,'current.txt'),'utf8'), pkg.version);
      assert.ok(fs.existsSync(old));
      assert.match(logs(), /Restart requested\. Restarting in 1 seconds?\./);
      assert.equal((await once(start(),'exit'))[0], 0);
      assert.match(logs(), /already running/);
      for (const dir of ['uploads','downloads']) assert.equal(fs.readFileSync(path.join(data, dir, 'keep'), 'utf8'), 'saved');
      assert.equal(fs.readFileSync(path.join(data, 'flow-state.json'), 'utf8'), '{}');
      assert.equal(fs.existsSync(path.join(data, 'references-abc123')), false);
      const n = starts();
      await post('/' + id + '/command', { command: 'restart' });
      await until(() => starts() > n);
      const prior = reports();
      await post('/' + id + '/command', { command: 'report' });
      await until(() => reports() > prior);
      const ref = await call('POST', '/references', png);
      const body = make('laptop-success','portrait');
      body.frames[0].references = [ref.reference_id];
      const submitted = await submit({ ...body, provider: 'google' });
      const held = () => db.prepare("SELECT * FROM flow_workers WHERE state='needs_owner'").get();
      await until(held);
      assert.match(held().note, /Agree to Flow's upload notice/);
      gap();
      const lastSeen = held().last_seen;
      await until(() => held() && held().last_seen !== lastSeen);
      assert.equal(active(), undefined);
      assert.equal(store.frameOf(submitted.job_id,'f0').attempts, 0);
      await post('/' + id + '/command', { command: 'report' });
      await until(() => db.prepare("SELECT count(*) n FROM flow_reports WHERE message='Requested helper report.'").get().n >= 2);
      assert.match(held().note, /Agree to Flow's upload notice/);
      const beforeChange = starts();
      setSetting('picture_flow_rights', true);
      const success = await finished(submitted);
      assert.equal(starts(), beforeChange);
      assert.equal(success.frames[0].sha256, store.digest(png));
      for (const kind of ['refused','limit','needs_owner','error']) {
        const count = reports();
        gap();
        const j = await job('laptop-' + kind,kind);
        await until(() => reports() > count);
        if (kind === 'needs_owner') {
          assert.equal(store.frameOf(j.job_id, 'f0').attempts, 0);
          await queue.cancelJob(j.job_id);
          await post('/' + id + '/command', { command: 'restart' });
          await until(() => db.prepare("SELECT 1 FROM flow_workers WHERE state='ready'").get());
        } else {
          if (kind === 'error') gap();
          const response = await finished(j);
          if (kind === 'limit') {
            assert.equal(response.stop_reason, 'allowance_exhausted');
            db.exec('DELETE FROM picture_holds');
          } else assert.equal(response.frames[0].error, kind === 'error' ? 'generation_failed' : 'refused');
        }
      }
      gap();
      const lost = await job('laptop-cancel','slow');
      await until(active);
      await queue.cancelJob(lost.job_id);
      await until(() => logs().includes('Lease ended'));
      assert.equal(store.requireJob(lost.job_id).status, 'cancelled');
      // The helper logs the lost lease first and removes the folder once the driver has stopped.
      await until(() => !fs.readdirSync(data).some(f => f.startsWith('references-')));
      assert.ok(!logs().includes(key));
      assert.ok(!fs.readFileSync(path.join(data,'logs','helper.log'),'utf8').includes(key));
    } finally {
      setSetting('picture_flow_rights', false);
      if (child.connected) child.send('stop');
      if (child.exitCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(7000) }).catch(() => child.kill());
    }
  });
});

describe('OpenAI Images API', () => {
  let fake, requests, peak, running;
  const key = 'fixture-only';
  const pictureCost = (10 * 5 + 20 * 8 + 1152 * 30) / 1e6;
  const info = async () => (await call('GET', '/capabilities')).providers[0];
  const worker = { worker_id: 'flow_api_test', provider: 'flow', version: '1', name: 'Test', state: 'ready' };
  const poll = () => call('POST', '/workers/poll', worker);
  beforeEach(async () => {
    db.exec('DELETE FROM picture_api_hold; DELETE FROM picture_spend; DELETE FROM openai_spending; DELETE FROM flow_workers; DELETE FROM flow_pacing; DELETE FROM flow_usage');
    requests = [];
    peak = running = 0;
    setSetting('picture_flow', false);
    setSetting('openai_monthly_cap_usd', 50);
    setSetting('picture_api_parallel', 4);
    setSetting('picture_api_quality', 'medium');
    const { createServer } = await import('node:http');
    fake = createServer(async (req, res) => {
      assert.equal(req.headers.authorization === 'Bearer ' + key, true);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const edit = req.url === '/v1/images/edits';
      const form = edit && await new Response(bytes, { headers: req.headers }).formData();
      const fields = edit ? Object.fromEntries(form) : JSON.parse(bytes);
      const refs = edit ? await Promise.all(form.getAll('image[]').map(async file => Buffer.from(await file.arrayBuffer()))) : [];
      requests.push({ ...fields, url: req.url, refs });
      peak = Math.max(peak, ++running);
      await sleep(80);
      running--;
      if (fields.prompt === 'disconnect') return res.destroy();
      const errors = {
        refused: [400, 'moderation_blocked'], credit: [429, 'insufficient_quota'],
        balance: [429, 'credit_balance_exhausted'], spend: [429, 'project_spend_limit_exceeded'], billing: [400, 'billing_hard_limit_reached'],
        throttle: [429, 'rate_limit_exceeded'], down: [503, 'server_error'], denied: [401, 'invalid_api_key'],
      };
      const failure = errors[fields.prompt];
      if (failure) {
        res.writeHead(failure[0], { 'Retry-After': '123' });
        return res.end(JSON.stringify({ error: { code: failure[1], message: key } }));
      }
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }],
        usage: { input_tokens_details: { text_tokens: 10, image_tokens: 20 }, output_tokens: 1152 } }));
    });
    fake.listen(0, '127.0.0.1');
    await once(fake, 'listening');
    process.env.RUNNER_OPENAI_BASE_URL = 'http://127.0.0.1:' + fake.address().port + '/v1';
    setSetting('openai_key', key);
  });
  afterEach(async () => {
    setSetting('openai_key', '');
    delete process.env.RUNNER_OPENAI_BASE_URL;
    await new Promise(resolve => fake.close(resolve));
  });

  test('API first, parallel independent frames, ordered edit references, actual usage and idempotence', async () => {
    const { openAiMonthCost } = await import('../src/projects.js');
    setSetting('picture_daily', 1);
    db.prepare('INSERT INTO picture_usage VALUES (?,1)').run(store.today());
    const ref = await call('POST', '/references', png);
    const body = { ...make('paid-chain','base','edit','other','more','another','last'), aspect_ratio: '3:4' };
    body.frames[1].references = [ref.reference_id, 'frame:f0'];
    const before = sessions().length;
    const queued = await submit(body);
    assert.equal(queued.via, 'openai_api');
    assert.equal((await submit(body)).job_id, queued.job_id);
    const done = await finished(queued);
    assert.equal(done.status, 'done');
    assert.equal(done.metered_usage, true);
    assert.equal(peak, 4);
    assert.equal(requests.length, 6);
    assert.equal(requests[0].url, '/v1/images/generations');
    assert.equal(requests[0].size, '960x1280');
    assert.equal(requests[0].quality, 'medium');
    assert.equal(requests[0].model, 'gpt-image-2.6-sunburst');
    const edit = requests.find(r => r.prompt === 'edit');
    assert.equal(edit.url, '/v1/images/edits');
    assert.deepEqual(edit.refs, [png, png]);
    assert.equal(edit.input_fidelity, undefined);
    assert.ok(done.frames.every(f => f.width === 1 && f.height === 1 && f.route === 'openai_api' &&
      f.model === requests[0].model && f.cost_usd === pictureCost && !f.cost_estimated));
    assert.equal(store.framesToday(), 1);
    const settings = origin + '/api/settings/picture-jobs';
    const recent = await fetch(settings, { headers: cookie('owner') }).then(r => r.json());
    const row = recent.find(j => j.job_id === done.job_id).frames[0];
    assert.equal(row.route, 'openai_api');
    assert.equal(row.cost_usd, pictureCost);
    assert.equal(row.model, requests[0].model);
    assert.equal(sessions().length, before);
    assert.equal((await submit(body)).code, 200);
    assert.equal((await submit({ ...body, allow_browser: false })).code, 409);
    assert.equal((await call('DELETE', '/jobs/' + done.job_id)).code, 204);
    assert.ok(Math.abs(openAiMonthCost() - 6 * pictureCost) < 1e-8);
    assert.ok(Math.abs((await info()).budget_left_today_usd - (5 - 6 * pictureCost)) < 1e-8);
  });

  for (const [prompt, reason] of [['credit','insufficient_quota'],['balance','insufficient_quota'],['spend','insufficient_quota'],['billing','insufficient_quota'],['throttle','rate_limit'],['down','outage'],['denied','invalid_key']]) {
    test(prompt + ' falls through to subscription without consuming an attempt', async () => {
      const job = await finished(await submit({ ...make('fallback-' + prompt, prompt), provider: 'chatgpt' }));
      assert.equal(job.status, 'done');
      assert.equal(job.frames[0].route, 'chatgpt');
      assert.equal(job.frames[0].attempts, 1);
      assert.equal(job.frames[0].cost_usd, 0);
      assert.ok(!JSON.stringify(job).includes(key));
      const api = await info();
      assert.equal(api.unavailable_reason, reason);
      const status = await fetch(origin + '/api/settings/picture-jobs/api-status', { headers: cookie('owner') }).then(r => r.json());
      assert.equal(status.unavailable_reason, reason);
      assert.equal(status.available_again_at, api.available_again_at);
      const duration = Date.parse(api.available_again_at) - Date.now();
      assert.ok(Math.abs(duration - (reason === 'insufficient_quota' ? 21600000 : 123000)) < 15000);
      assert.equal((await submit({ ...make('strict-' + prompt, 'another'), provider: 'openai_api' })).job_id, undefined);
      assert.equal(requests.length, 1);
    });
  }

  test('refusals and ambiguous disconnects do not fall through or replay', async () => {
    const job = await finished(await submit(make('terminal-api','refused','disconnect')));
    assert.deepEqual(job.frames.map(f => f.error), ['refused','billing_unknown']);
    assert.equal(job.frames[0].cost_usd, 0);
    assert.ok(job.frames[1].cost_estimated && job.frames[1].cost_usd > 0);
    assert.equal(requests.length, 2);
    assert.equal((await submit(make('terminal-api','refused','disconnect'))).job_id, job.job_id);
    assert.ok(!JSON.stringify(job).includes(key));
  });

  test('pricing follows the official 3:4 calculator and coding refusals do not block images', async () => {
    const { apiInfo } = await import('../src/pictureOpenAi.js');
    const { setCreditHold, clearCreditHold } = await import('../src/availability.js');
    for (const [quality, dollars] of [['low',.01953],['medium',.03456],['high',.04185]]) {
      setSetting('picture_api_quality', quality);
      assert.equal(apiInfo('3:4').estimated_price_usd, dollars);
      assert.equal(apiInfo('4:3').size, '1280x960');
    }
    try {
      setCreditHold('openai', { reason: 'refused' });
      assert.equal(apiInfo().available, true);
      clearCreditHold('openai');
      setCreditHold('openai', { reason: 'credit' });
      assert.equal(apiInfo().unavailable_reason, 'insufficient_quota');
      assert.equal((await finished(await submit(make('credit-held','portrait')))).frames[0].route, 'chatgpt');
      assert.equal(requests.length, 0);
    } finally { clearCreditHold('openai'); }
  });

  test('parallel jobs reserve daily dollars and share the coding cap', async () => {
    const { currentMonthKey, openAiMonthCost } = await import('../src/projects.js');
    setSetting('picture_api_daily_usd', .05);
    const jobs = await Promise.all(['one','two','three'].map(p => submit(make('race-' + p, p))));
    const answers = await Promise.all(jobs.map(finished));
    assert.equal(requests.length, 1);
    assert.equal(answers.filter(j => j.frames[0].route === 'chatgpt').length, 2);
    assert.equal((await info()).unavailable_reason, 'daily_budget');
    setSetting('picture_api_daily_usd', 5);
    db.prepare('UPDATE openai_spending SET cost_usd=49.99 WHERE month=?').run(currentMonthKey());
    assert.equal((await info()).unavailable_reason, 'monthly_budget');
    assert.equal((await finished(await submit(make('monthly','x')))).frames[0].route, 'chatgpt');
    assert.equal(openAiMonthCost(), 49.99);
  });

  test('no key, API switch, browser veto, restricted providers and Flow last', async () => {
    setSetting('picture_flow', true);
    await poll();
    setSetting('picture_api', false);
    assert.equal((await finished(await submit(make('switch','first')))).frames[0].route, 'chatgpt');
    setSetting('picture_api', true);
    setSetting('openai_key', '');
    assert.equal((await info()).unavailable_reason, 'no_key');
    assert.equal((await finished(await submit(make('missing-key','a')))).frames[0].route, 'chatgpt');
    assert.equal((await submit({ ...make('no-api','a'), provider: 'openai_api' })).code, 503);
    assert.equal((await submit({ ...make('bad-browser','a'), allow_browser: 1 })).field, 'allow_browser');
    const queued = await submit(make('codex-to-flow','limit'));
    await until(() => store.jobById(queued.job_id).via === 'flow_helper');
    const task = (await poll()).task;
    assert.equal(task.attempt, 1);
    await call('POST', '/workers/tasks/' + task.task_id + '/result', png, { ...script, 'X-Flow-Lease': task.lease_token });
    assert.equal((await finished(queued)).frames[0].route, 'flow_helper');
    assert.equal((await submit({ ...make('no-flow','a'), allow_browser: false })).code, 429);
    assert.equal((await submit({ ...make('only-openai','a'), provider: 'chatgpt' })).code, 429);
    assert.equal((await submit({ ...make('google-veto','a'), provider: 'google', allow_browser: false })).code, 503);
    assert.equal(requests.length, 0);
  });

  test('an automatic job checks API availability again after a Flow frame', async () => {
    setSetting('picture_flow', true);
    await poll();
    setSetting('picture_api', false);
    setSetting('picture_reserve', 100);
    const queued = await submit(make('flow-then-api','one','two'));
    const task = (await poll()).task;
    setSetting('picture_api', true);
    const response = await call('POST', '/workers/tasks/' + task.task_id + '/result', png, { ...script, 'X-Flow-Lease': task.lease_token });
    assert.equal(response.code, 200);
    assert.equal((await poll()).task, null);
    const job = await finished(queued);
    assert.deepEqual(job.frames.map(f => f.route), ['flow_helper','openai_api']);
    assert.equal(job.frames[0].model, 'Nano Banana 3');
    assert.equal(requests.length, 1);
  });

  test('explicit API, settings, per-frame fallback and browser veto with a ready helper', async () => {
    setSetting('picture_flow', true);
    await poll();
    setSetting('picture_api_parallel', 1);
    setSetting('picture_api_quality', 'high');
    const body = { ...make('route-mix', 'first', 'down', 'last'), aspect_ratio: '16:9' };
    const job = await finished(await submit(body));
    assert.deepEqual(job.frames.map(f => f.route), ['openai_api','chatgpt','chatgpt']);
    assert.deepEqual(job.frames.map(f => f.attempts), [1,1,1]);
    assert.equal(requests[0].quality, 'high');
    assert.equal(requests[0].size, '1536x864');
    assert.equal(peak, 1);
    assert.equal((await poll()).task, null);
    db.exec('DELETE FROM picture_api_hold');
    const strict = await finished(await submit({ ...make('paid-only','credit'), provider: 'openai_api' }));
    assert.equal(strict.status, 'stopped');
    assert.equal(strict.frames[0].attempts, 0);
    const blocked = await finished(await submit({ ...make('no-browser-limit','limit'), allow_browser: false }));
    assert.equal(blocked.status, 'stopped');
    assert.equal((await poll()).task, null);
  });

  test('restart retains an in-flight reservation and never replays the POST', async () => {
    const { claimApi } = await import('../src/pictureOpenAi.js');
    const { openAiMonthCost } = await import('../src/projects.js');
    const queued = store.createJob(store.normalize(make('interrupted-api','one')), 'openai_api', 'openai_api');
    const job = store.jobById(queued.job_id);
    const { batch } = claimApi(job, 1);
    queue.recoverPictures();
    queue.wakePictures();
    const done = await finished(queued);
    assert.equal(done.frames[0].error, 'billing_unknown');
    assert.equal(done.frames[0].attempts, 1);
    assert.equal(openAiMonthCost(), batch[0].reserved);
    assert.equal(requests.length, 0);
  });
});
