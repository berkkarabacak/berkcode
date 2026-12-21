import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

function grant(pictures) {
  const client = oauth.saveOAuthClient({ client_id: 'yearloop' + pictures, client_name: 'Yearloop' });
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
async function until(fn) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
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
  setSetting('picture_google', false);
  setSetting('picture_google_first', false);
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
  assert.equal(capabilities.providers[0].allowance.left_percent, 80);
  assert.equal(capabilities.providers[1].unavailable_reason, 'switched_off');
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
  assert.equal(capabilities.providers[0].unavailable_reason, 'out_of_usage');
  assert.equal(capabilities.providers[0].available_again_at, stopped.available_again_at);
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
  assert.equal(paused.providers[0].unavailable_reason, 'app_paused');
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

test('owner order selects Google only after opt-in and its fresh session gets no MCP', async () => {
  const profile = path.join(tmp, 'antigravity', 'antigravity-cli');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
  const body = { ...make('google','portrait'), aspect_ratio: '3:4' };
  assert.equal((await submit({ ...body, provider: 'google' })).error, 'no_image_provider');
  setSetting('picture_google', true);
  setSetting('picture_google_first', true);
  setSetting('picture_reserve', 0);
  const done = await finished(await submit(body));
  assert.equal(done.provider, 'google');
  assert.equal(done.status, 'done');
  assert.match(fs.readFileSync(path.join(tmp, 'google-prompt'), 'utf8'), /"AspectRatio": "3:4"/);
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
  assert.equal((await call('GET', '/capabilities')).providers[0].available, true);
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
