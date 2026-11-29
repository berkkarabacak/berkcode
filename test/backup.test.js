// "Move or back up": a backup made in one copy of the app and restored in another, over HTTP as the browser does it,
// with the real server (on a computer, and the web version). What the ZIP holds (never a secret), how numbers and
// folders are chosen on a restore, and that damaged or unsafe files are refused as a whole.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import yazl from 'yazl';
import yauzl from 'yauzl';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const SECRET_KEY = 'sk-ant-api03-backupTEST-0123456789abcdefghijklmnopqrstuvwxyz';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-backup-'));
// For the checks in this process (src/backup.js and src/projects.js themselves), a database of their own.
process.env.RUNNER_DATA_DIR = path.join(tmp, 'unit', 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'unit', 'projects');
const children = [];

/** Which of a server's projects have a folder the app made itself (so deleting the project may delete its files). */
function foldersByApp(server) {
  const db = new DatabaseSync(path.join(server.dir, 'data', 'app.db'), { readOnly: true });
  try {
    return Object.fromEntries(db.prepare('SELECT name, folder_by_app FROM projects').all().map((r) => [r.name, r.folder_by_app === 1]));
  } finally {
    db.close();
  }
}

async function startServer(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    const port = 42000 + Math.floor(Math.random() * 7000);
    const env = {
      ...process.env,
      RUNNER_DATA_DIR: path.join(dir, 'data'),
      RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
      RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
      FAKE_KIMI_STATE: dir,
      RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
      FAKE_CODEX_STATE: dir,
      RUNNER_PUBLIC_URL: ORIGIN,
      RUNNER_SERVER: '',
      RUNNER_LAUNCHER: '',
      RUNNER_BACKUP_FILES_LIMIT_MB: '',
      RUNNER_BACKUP_MAX_FILES: '',
      RUNNER_BACKUP_UPLOAD_IDLE_SECONDS: '',
      RUNNER_BODY_TIME_LIMIT_SECONDS: '',
      ...extraEnv,
    };
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    const up = await new Promise((resolve) => {
      const onData = (d) => {
        output += d;
        const m = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) resolve(Number(m[1]));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (d) => (output += d));
      child.once('exit', () => resolve(null));
      setTimeout(() => resolve(null), 30_000).unref();
    });
    if (up) {
      const server = { name, dir, port: up, web: extraEnv.RUNNER_SERVER === '1', cookie: null, output: () => output };
      if (server.web) server.cookie = await signIn(server);
      return server;
    }
    child.kill();
    if (attempt >= 2) throw new Error(`The server "${name}" did not start:\n${output}`);
  }
}

function call(server, method, urlPath, { json, raw } = {}) {
  const data = json !== undefined ? Buffer.from(JSON.stringify(json)) : raw ?? null;
  const headers = { Host: server.web ? PUBLIC : '127.0.0.1' };
  if (server.web) Object.assign(headers, { 'X-Forwarded-Proto': 'https', Origin: ORIGIN, ...(server.cookie ? { Cookie: server.cookie } : {}) });
  if (data) Object.assign(headers, { 'Content-Type': json !== undefined ? 'application/json' : 'application/octet-stream', 'Content-Length': data.length });
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        let body = null;
        try {
          body = JSON.parse(buffer.toString('utf8'));
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode, headers: res.headers, buffer, json: body });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function ok(server, method, urlPath, options) {
  const r = await call(server, method, urlPath, options);
  assert.equal(r.status, 200, `${method} ${urlPath}: ${r.buffer.toString('utf8').slice(0, 500)}`);
  return r.json ?? r.buffer;
}

/**
 * A POST whose body arrives slowly: `data` in `pieces` parts, one every `gapMs` (signed in unless `signedIn` is false).
 * Resolves with the answer { status, json }, or with how the connection ended (a string).
 */
function trickle(server, urlPath, data, { type = 'application/octet-stream', pieces, gapMs, signedIn = true }) {
  const headers = { Host: server.web ? PUBLIC : '127.0.0.1', 'Content-Type': type, 'Content-Length': data.length };
  if (server.web) Object.assign(headers, { 'X-Forwarded-Proto': 'https', Origin: ORIGIN, ...(signedIn && server.cookie ? { Cookie: server.cookie } : {}) });
  return new Promise((resolve) => {
    let timer;
    let answered = false;
    const done = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: urlPath, headers });
    req.on('response', (res) => {
      answered = true;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* not JSON */
        }
        done({ status: res.statusCode, json });
      });
    });
    req.on('error', (err) => !answered && done(err.code ?? err.message));
    req.on('close', () => !answered && done('closed'));
    const size = Math.ceil(data.length / pieces);
    let sent = 0;
    const next = () => {
      if (req.destroyed) return;
      req.write(data.subarray(sent, sent + size));
      sent += size;
      if (sent >= data.length) req.end();
      else timer = setTimeout(next, gapMs);
    };
    next();
  });
}

async function signIn(server) {
  const password = fs.readFileSync(path.join(server.dir, 'data', 'initial-password.txt'), 'utf8').trim();
  const r = await call(server, 'POST', '/api/login', { json: { password } });
  assert.equal(r.status, 200);
  return String(r.headers['set-cookie']?.[0] ?? '').split(';')[0];
}

/** Every entry of a ZIP (in a buffer): name -> content. */
async function unzip(buffer) {
  const zip = await yauzl.fromBufferPromise(buffer, { lazyEntries: true });
  const entries = new Map();
  for await (const entry of zip.eachEntry()) {
    const chunks = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
    entries.set(entry.fileName, Buffer.concat(chunks));
  }
  return entries;
}

function zipBuffer(add) {
  const zip = new yazl.ZipFile();
  add(zip);
  zip.end();
  return new Promise((resolve, reject) => {
    const chunks = [];
    zip.outputStream.on('data', (c) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}

/** A backup by hand: a valid manifest and one project "name" (number 9) with one file stored under `fileName`. */
async function handMadeBackup(name, fileName) {
  // The ZIP writer refuses unsafe names, so the file goes in under a stand-in of the same length, changed afterwards.
  const standIn = 'q'.repeat(Buffer.byteLength(fileName));
  const json = (data) => Buffer.from(JSON.stringify(data));
  const buffer = await zipBuffer((zip) => {
    zip.addBuffer(json({ app: 'claude-agent-runner', format: 1, app_version: 'test', made_by: 'desktop', includes_files: true }), 'manifest.json', { compress: false });
    zip.addBuffer(json({}), 'settings.json', { compress: false });
    zip.addBuffer(json([{ id: 9, name, agent: 'kimi' }]), 'projects.json', { compress: false });
    zip.addBuffer(json([]), 'memory/9.json', { compress: false });
    zip.addBuffer(Buffer.from('safe'), 'files/9/ok.txt', { compress: false });
    zip.addBuffer(Buffer.from('not wanted'), standIn, { compress: false });
  });
  const from = Buffer.from(standIn);
  const to = Buffer.from(fileName);
  for (let i = buffer.indexOf(from); i !== -1; i = buffer.indexOf(from, i + 1)) to.copy(buffer, i);
  return buffer;
}

/** A backup by hand: a valid manifest, `projects` as its list of projects, and `extra` entries (name -> content, or [content, yazl options]). */
function craftedBackup(projects, extra = {}) {
  return zipBuffer((zip) => {
    zip.addBuffer(Buffer.from(JSON.stringify({ app: 'claude-agent-runner', format: 1, app_version: 'test', made_by: 'desktop', includes_files: true })), 'manifest.json');
    zip.addBuffer(Buffer.from('{}'), 'settings.json');
    zip.addBuffer(Buffer.from(JSON.stringify(projects)), 'projects.json');
    for (const [name, value] of Object.entries(extra)) {
      const [content, options] = Array.isArray(value) ? value : [value, {}];
      zip.addBuffer(Buffer.isBuffer(content) ? content : Buffer.from(content), name, options);
    }
  });
}

/** Every file under a folder (relative paths with forward slashes). */
function filesUnder(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) walk(path.join(dir, item.name), relPath);
      else out.push(relPath);
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out.sort();
}

const write = (root, rel, content) => {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

let source;
let target;
let other;
let web;
let fresh;
const big = crypto.randomBytes(1536 * 1024); // 1.5 MB: more than the web version in this test accepts
const backups = {};

before(async () => {
  // "other" and "web" give a request body 3 seconds to arrive (the real limit is 5 minutes). "fresh" stays empty until
  // a restore.
  [source, target, other, web, fresh] = await Promise.all([
    startServer('source'),
    startServer('target'),
    startServer('other', { RUNNER_BACKUP_MAX_FILES: '20', RUNNER_BACKUP_UPLOAD_IDLE_SECONDS: '2', RUNNER_BODY_TIME_LIMIT_SECONDS: '3' }),
    startServer('web', { RUNNER_SERVER: '1', RUNNER_BACKUP_FILES_LIMIT_MB: '1', RUNNER_BODY_TIME_LIMIT_SECONDS: '3' }),
    startServer('fresh'),
  ]);

  // The app to move: settings of the owner's own, and four projects (a fifth one was deleted).
  await ok(source, 'PUT', '/api/settings', { json: { api_key: SECRET_KEY, default_turn_limit: 0, default_max_minutes: 0, monthly_cap_usd: 200, stuck_minutes: 45 } });
  const folder = (name) => path.join(source.dir, 'projects', name);
  // A schedule far from now, so that nothing runs during the test.
  const later = new Date(Date.now() + 6 * 3600_000).toISOString().slice(11, 16);
  const family = await ok(source, 'POST', '/api/projects', {
    json: { name: 'Family site', agent: 'kimi', folder: folder('Family site'), brief: 'A small family website with photos.', schedule: { type: 'daily', time: later }, timezone: 'UTC', enabled: true },
  });
  const notes = await ok(source, 'POST', '/api/projects', { json: { name: 'Notes', agent: 'claude', folder: folder('Notes') } });
  const shop = await ok(source, 'POST', '/api/projects', {
    json: { name: 'Shop', agent: 'codex', effort: 'xhigh', folder: folder('Shop'), schedule: { type: 'weekdays', time: later, days: [1, 3, 5] }, timezone: 'UTC', enabled: true },
  });
  const clash = await ok(source, 'POST', '/api/projects', { json: { name: 'Clash', agent: 'claude', folder: folder('Clash') } });
  const gone = await ok(source, 'POST', '/api/projects', { json: { name: 'Gone', agent: 'claude', folder: folder('Gone') } });
  assert.deepEqual([family.id, notes.id, shop.id, clash.id, gone.id], [1, 2, 3, 4, 5]);
  await ok(source, 'DELETE', '/api/projects/5');
  await ok(source, 'PUT', '/api/projects/2', { json: { budget_usd: 2.5, turn_limit: 0 } });
  await ok(source, 'PUT', '/api/projects/3', { json: { max_minutes: 90 } });
  await ok(source, 'PUT', '/api/projects/1/memory', { json: { path: '/memories/notes/colors.md', content: 'Blue and white.\n' } });
  write(family.folder, 'index.html', '<h1>Hello family</h1>');
  write(family.folder, 'notlar/öğrenci çalışması.md', 'ilk sürüm');
  write(family.folder, '.git/HEAD', 'ref: refs/heads/main\n');
  write(family.folder, 'node_modules/pkg/index.js', 'left out');
  write(family.folder, 'photos/big.bin', big);

  // The app it moves to already has a project with one of the same names, and gave out number 2 to one since deleted.
  await ok(target, 'POST', '/api/projects', { json: { name: 'clash', agent: 'claude', folder: path.join(target.dir, 'projects', 'clash') } });
  await ok(target, 'POST', '/api/projects', { json: { name: 'Spare', agent: 'claude', folder: path.join(target.dir, 'projects', 'Spare') } });
  await ok(target, 'DELETE', '/api/projects/2');

  // The web version has a folder with files of its own where a restored project would go.
  write(path.join(web.dir, 'projects', 'Notes'), 'keep.txt', 'not part of any project');
});

after(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
  }
  try {
    (await import('../src/db.js')).db.close();
  } catch {
    /* not opened */
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('a backup holds the settings and every project with its memory, and never a secret', async () => {
  const info = await ok(source, 'GET', '/api/backup/info?files=1');
  assert.equal(info.projects, 4);
  assert.equal(info.file_count, 4, 'node_modules is left out, .git stays');
  assert.equal(info.too_large, false);
  assert.deepEqual(info.files_left_out, []);
  assert.deepEqual(info.busy, []);

  const plain = await call(source, 'GET', '/api/backup?files=0');
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-type'], 'application/zip');
  assert.match(plain.headers['content-disposition'], /attachment; filename="Claude Agent Runner backup \d{4}-\d{2}-\d{2}\.zip"/);
  backups.plain = plain.buffer;
  const entries = await unzip(plain.buffer);
  assert.deepEqual([...entries.keys()].sort(), ['manifest.json', 'memory/1.json', 'memory/2.json', 'memory/3.json', 'memory/4.json', 'projects.json', 'settings.json']);

  const manifest = JSON.parse(entries.get('manifest.json'));
  assert.equal(manifest.app, 'claude-agent-runner');
  assert.equal(manifest.made_by, 'desktop');
  assert.equal(manifest.includes_files, false);
  assert.ok(manifest.app_version && manifest.created_at);
  const secretNames = manifest.left_out.secrets.map((s) => s.name);
  for (const name of ['api_key', 'access_password_hash', 'access_tokens', 'kimi_login', 'codex_login']) assert.ok(secretNames.includes(name), name);
  assert.ok(manifest.left_out.not_included.some((t) => /Run history and conversations/.test(t)));
  assert.ok(manifest.left_out.not_included.some((t) => /logins of Kimi and ChatGPT/.test(t)));

  const settings = JSON.parse(entries.get('settings.json'));
  assert.equal(settings.default_turn_limit, 0);
  assert.equal(settings.monthly_cap_usd, 200);
  assert.equal(settings.stuck_minutes, 45);
  for (const key of ['api_key', 'api_key_source', 'key_file_hash', 'access_password_hash', 'port', 'heartbeat']) assert.ok(!(key in settings), key);

  const projects = JSON.parse(entries.get('projects.json'));
  assert.deepEqual(projects.map((p) => [p.id, p.name, p.agent]), [[4, 'Clash', 'claude'], [1, 'Family site', 'kimi'], [2, 'Notes', 'claude'], [3, 'Shop', 'codex']]);
  const shop = projects.find((p) => p.name === 'Shop');
  assert.equal(shop.enabled, true);
  assert.equal(shop.effort, 'xhigh');
  assert.equal(shop.max_minutes, 90);
  assert.equal(shop.schedule.type, 'weekdays');
  assert.equal(projects.find((p) => p.name === 'Notes').budget_usd, 2.5);
  const memory = JSON.parse(entries.get('memory/1.json'));
  assert.equal(memory.find((e) => e.path === '/memories/notes/colors.md').content, 'Blue and white.\n');
  assert.match(memory.find((e) => e.path === '/memories/brief.md').content, /family website with photos/);

  const withFiles = await call(source, 'GET', '/api/backup?files=1');
  assert.equal(withFiles.status, 200);
  backups.files = withFiles.buffer;
  const all = await unzip(withFiles.buffer);
  const files = [...all.keys()].filter((n) => n.startsWith('files/')).sort();
  assert.deepEqual(files, ['files/1/.git/HEAD', 'files/1/index.html', 'files/1/notlar/öğrenci çalışması.md', 'files/1/photos/big.bin']);
  assert.ok(all.get('files/1/photos/big.bin').equals(big));
  assert.equal(JSON.parse(all.get('manifest.json')).includes_files, true);

  for (const [name, content] of [...entries, ...all]) {
    const text = content.toString('latin1');
    assert.ok(!text.includes(SECRET_KEY) && !text.includes(SECRET_KEY.slice(-16)), `the API key is not in ${name}`);
    assert.ok(!text.includes('sk-ant-'), `no API key at all in ${name}`);
  }
});

test('a restore keeps free numbers, skips names that are here and switches every schedule off', async () => {
  const report = await ok(target, 'POST', '/api/backup/import', { raw: backups.plain });
  assert.equal(report.from.made_by, 'desktop');
  assert.deepEqual(report.imported.map((p) => [p.name, p.old_id, p.id]), [['Shop', 3, 3], ['Family site', 1, 4], ['Notes', 2, 5]]);
  const [shop, family, notes] = report.imported;
  assert.equal(shop.number_note, undefined, 'number 3 was never given out here, so Shop keeps it');
  assert.match(family.number_note, /Number 1 belongs to "clash" here, so it got number 4/);
  assert.match(notes.number_note, /Numbers up to 2 were already given out here.*never given out twice.*number 5/);
  assert.deepEqual(report.skipped.map((p) => [p.name, p.old_id]), [['Clash', 4]]);
  assert.match(report.skipped[0].reason, /already here/);
  assert.equal(family.files, null, 'no project files in this backup');

  const changed = Object.fromEntries(report.settings_changed.map((s) => [s.key, [s.from, s.to]]));
  assert.deepEqual(changed.default_turn_limit, ['50', 'no limit']);
  assert.deepEqual(changed.monthly_cap_usd, ['$100', '$200']);
  assert.deepEqual(changed.stuck_minutes, ['30', '45']);
  assert.ok(report.set_again.some((t) => /Claude API key/.test(t)), 'this app has Claude projects and no key yet');
  assert.ok(report.set_again.some((t) => /^Kimi: /.test(t)) && report.set_again.some((t) => /^ChatGPT: /.test(t)));
  assert.ok(report.set_again.some((t) => /Schedules: .*"Shop".*"Family site"|Schedules: .*"Family site".*"Shop"/.test(t)));

  const projects = await ok(target, 'GET', '/api/projects');
  const byName = Object.fromEntries(projects.map((p) => [p.name, p]));
  for (const name of ['Shop', 'Family site', 'Notes']) assert.equal(byName[name].enabled, false, `${name}: schedule off`);
  assert.equal(byName.Shop.effort, 'xhigh');
  assert.equal(byName.Shop.max_minutes, 90);
  assert.deepEqual(byName.Shop.schedule.days, [1, 3, 5]);
  assert.equal(byName.Shop.timezone, 'UTC');
  assert.equal(byName.Notes.budget_usd, 2.5);
  assert.equal(byName.Notes.turn_limit, 0);
  assert.equal(byName['Family site'].folder, path.join(target.dir, 'projects', 'Family site'), 'the app chose a new folder in its projects folder');
  assert.deepEqual(fs.readdirSync(byName['Family site'].folder), []);

  const before = await ok(source, 'GET', '/api/projects/1/memory');
  const after = await ok(target, 'GET', '/api/projects/4/memory');
  for (const p of ['/memories/notes/colors.md', '/memories/brief.md']) {
    const a = before.find((e) => e.path === p);
    const b = after.find((e) => e.path === p);
    assert.deepEqual([b.content, b.created_at, b.updated_at], [a.content, a.created_at, a.updated_at], `${p} as it was`);
  }
  const settings = await ok(target, 'GET', '/api/settings');
  assert.equal(settings.default_turn_limit, 0);
  assert.equal(settings.monthly_cap_usd, 200);
  assert.equal(settings.has_api_key, false, 'the key never travels in a backup');

  // A new project gets a number above all of them; the same backup again adds nothing.
  const next = await ok(target, 'POST', '/api/projects', { json: { name: 'Next', agent: 'claude', folder: path.join(target.dir, 'projects', 'Next') } });
  assert.equal(next.id, 6);
  const again = await ok(target, 'POST', '/api/backup/import', { raw: backups.plain });
  assert.deepEqual(again.imported, []);
  assert.equal(again.skipped.length, 4);
  assert.deepEqual(again.settings_changed, []);
});

test('project files come along only when asked; on a computer they go into the folder chosen for the restore', async () => {
  const chosen = path.join(other.dir, 'chosen place');
  const report = await ok(other, 'POST', `/api/backup/import?folder=${encodeURIComponent(chosen)}`, { raw: backups.files });
  assert.deepEqual(report.imported.map((p) => [p.name, p.old_id, p.id]), [['Family site', 1, 1], ['Notes', 2, 2], ['Shop', 3, 3], ['Clash', 4, 4]]);
  assert.ok(report.imported.every((p) => !p.number_note), 'a new app: every project keeps its number');
  assert.deepEqual(report.problems, []);
  const family = report.imported.find((p) => p.name === 'Family site');
  assert.equal(family.folder, path.join(chosen, 'Family site'));
  assert.equal(family.files, 4);
  assert.deepEqual(filesUnder(family.folder), ['.git/HEAD', 'index.html', 'notlar/öğrenci çalışması.md', 'photos/big.bin']);
  assert.equal(fs.readFileSync(path.join(family.folder, 'index.html'), 'utf8'), '<h1>Hello family</h1>');
  assert.ok(fs.readFileSync(path.join(family.folder, 'photos', 'big.bin')).equals(big));
  for (const p of report.imported.filter((x) => x.name !== 'Family site')) assert.deepEqual(filesUnder(p.folder), [], `${p.name}: an empty folder`);
  // A folder the owner chose for the restore is not the app's own: deleting such a project never deletes its files.
  assert.ok(Object.values(foldersByApp(other)).every((byApp) => !byApp));

  // Numbers given out by a restore count: the next new project gets a higher one.
  const next = await ok(other, 'POST', '/api/projects', { json: { name: 'Next', agent: 'claude', folder: path.join(chosen, 'Next') } });
  assert.equal(next.id, 5);
});

test('a backup that could not be restored for its number of files is not made either', async () => {
  // This copy of the app allows 20 files in a backup, its lists (3, and one per project: 5) included.
  const notes = (await ok(other, 'GET', '/api/projects')).find((p) => p.name === 'Notes');
  for (let i = 0; i < 8; i++) write(notes.folder, `page${i}.md`, `page ${i}`);
  const fits = await ok(other, 'GET', '/api/backup/info?files=1');
  assert.deepEqual([fits.projects, fits.file_count, fits.max_files, fits.too_many], [5, 12, 20, false]);
  const restorable = await call(other, 'GET', '/api/backup?files=1');
  assert.equal(restorable.status, 200, 'exactly 20 entries');
  assert.equal((await unzip(restorable.buffer)).size, 20);

  write(notes.folder, 'one-more.md', 'too many now');
  const info = await ok(other, 'GET', '/api/backup/info?files=1');
  assert.equal(info.too_many, true);
  const refused = await call(other, 'GET', '/api/backup?files=1');
  assert.equal(refused.status, 413);
  assert.match(refused.json.error, /The projects hold 13 files together, more than a backup can hold \(20 files\)/);
  assert.equal((await call(other, 'GET', '/api/backup?files=0')).status, 200, 'without the files it is fine');

  const files = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`files/30/f${i}.txt`, 'x']));
  const tooMany = await call(other, 'POST', '/api/backup/import', { raw: await craftedBackup([{ id: 30, name: 'Many files', agent: 'claude' }], files) });
  assert.equal(tooMany.status, 413);
  assert.match(tooMany.json.error, /holds more than 20 files, more than can be restored/);
  assert.ok(!(await ok(other, 'GET', '/api/projects')).some((p) => p.name === 'Many files'));
});

test('an upload that stops arriving is ended, and the next restore can start', async () => {
  // This copy of the app ends an upload after 2 seconds without anything arriving. There is no limit for the whole
  // upload: a large backup over a slow connection takes as long as it takes.
  const started = Date.now();
  const ended = await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: other.port,
      method: 'POST',
      path: '/api/backup/import',
      headers: { Host: '127.0.0.1', 'Content-Type': 'application/octet-stream', 'Content-Length': 100_000 },
    });
    req.on('response', (res) => resolve(`answered ${res.statusCode}`));
    req.on('error', (err) => resolve(err.code ?? err.message));
    req.on('close', () => resolve('closed'));
    req.write(Buffer.alloc(1000)); // and then nothing more
  });
  const took = Date.now() - started;
  assert.ok(took >= 1500 && took < 20_000, `ended after ${took} ms (${ended})`);
  // The app removes the part that arrived right after it ended the connection.
  const leftOver = () => fs.readdirSync(path.join(other.dir, 'data', 'tmp')).filter((n) => n.startsWith('backup-upload-'));
  for (let i = 0; i < 50 && leftOver().length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(leftOver(), [], 'the part that arrived is removed');

  const after = await ok(other, 'POST', '/api/backup/import', { raw: await craftedBackup([{ id: 31, name: 'After a stalled upload', agent: 'claude' }]) });
  assert.deepEqual(after.imported.map((p) => p.name), ['After a stalled upload'], 'no restore is still "running"');
});

test('the web version puts restored projects in its own projects folder, never in a folder that has files', async () => {
  const before = await ok(web, 'GET', '/api/state');
  assert.equal(before.server_mode, true);
  const report = await ok(web, 'POST', `/api/backup/import?folder=${encodeURIComponent('C:\\Windows')}`, { raw: backups.plain });
  assert.equal(report.imported.length, 4);
  const projectsDir = path.join(web.dir, 'projects');
  const folders = Object.fromEntries(report.imported.map((p) => [p.name, p.folder]));
  assert.equal(folders['Family site'], path.join(projectsDir, 'Family site'), 'the folder asked for is ignored');
  assert.equal(folders.Notes, path.join(projectsDir, 'Notes 2'), 'the folder "Notes" already has files');
  assert.deepEqual(filesUnder(path.join(projectsDir, 'Notes')), ['keep.txt']);
  // Folders in the app's projects folder are the app's own, as for a project made here: deleting one may delete its files.
  const byApp = foldersByApp(web);
  assert.ok(report.imported.every((p) => byApp[p.name] === true), JSON.stringify(byApp));
  assert.ok(report.set_again.some((t) => /^Claude Code: /.test(t)));

  // Too large for this server: refused before anything changes.
  const tooLarge = await call(web, 'POST', '/api/backup/import', { raw: backups.files });
  assert.equal(tooLarge.status, 413);
  assert.match(tooLarge.json.error, /more than a backup can hold/);
  assert.equal((await ok(web, 'GET', '/api/projects')).length, 4);

  // Its own backup: too large with the files, and without them it holds no password hash and no access token.
  write(folders['Family site'], 'big.bin', big);
  assert.equal((await ok(web, 'GET', '/api/backup/info?files=1')).too_large, true);
  assert.equal((await call(web, 'GET', '/api/backup?files=1')).status, 413);
  const { token } = await ok(web, 'POST', '/api/access-tokens', { json: { name: 'Test' } });
  const entries = await unzip(await ok(web, 'GET', '/api/backup?files=0'));
  assert.equal(JSON.parse(entries.get('manifest.json')).made_by, 'web');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  for (const [name, content] of entries) {
    const text = content.toString('utf8');
    assert.ok(!text.includes('scrypt$') && !text.includes(tokenHash) && !text.includes(token), `no password or token in ${name}`);
  }
});

test('a request body has to arrive within the time limit; only a backup upload that is signed in may take longer', async () => {
  // "web" and "other" give a request body 3 seconds. Sent a byte or two at a time, a sign-in would take about 12.
  const started = Date.now();
  const body = Buffer.from(JSON.stringify({ password: 'x'.repeat(80) }));
  const login = await trickle(web, '/api/login', body, { type: 'application/json', pieces: 48, gapMs: 250, signedIn: false });
  const took = Date.now() - started;
  assert.equal(typeof login, 'string', `cut off, never answered: ${JSON.stringify(login)}`);
  assert.ok(took >= 2500 && took < 10_000, `ended after ${took} ms (${login})`);

  // A backup upload that keeps going is never cut off, however long it takes (here more than the time limit).
  await Promise.all([[other, 32], [web, 33]].map(async ([server, id]) => {
    const slow = await craftedBackup([{ id, name: `Slow upload ${server.name}`, agent: 'claude' }]);
    const begun = Date.now();
    const restored = await trickle(server, '/api/backup/import', slow, { pieces: 10, gapMs: 600 });
    assert.ok(Date.now() - begun >= 5000, 'the upload took longer than the time limit');
    assert.equal(restored.status, 200, `${server.name}: ${JSON.stringify(restored)}`);
    assert.deepEqual(restored.json.imported.map((p) => p.name), [`Slow upload ${server.name}`]);
  }));
});

test('projects that share a name all come along; files left out of a backup are named on download and in the report', async () => {
  // Two projects called "Website" and one "website" (the app allows that), each with a brief of its own.
  const folder = (name) => path.join(source.dir, 'projects', name);
  const one = await ok(source, 'POST', '/api/projects', { json: { name: 'Website', agent: 'claude', folder: folder('Website'), brief: 'The first website.' } });
  const two = await ok(source, 'POST', '/api/projects', { json: { name: 'Website', agent: 'kimi', folder: folder('Website 2'), brief: 'The second website.' } });
  const three = await ok(source, 'POST', '/api/projects', { json: { name: 'website', agent: 'claude', folder: folder('website 3'), brief: 'The third one.' } });
  write(two.folder, 'index.html', 'second');
  // In the first one: a link, and a file that another program holds open (on Windows; elsewhere one nobody may read).
  write(one.folder, 'docs/readme.md', 'docs');
  fs.symlinkSync(path.join(one.folder, 'docs'), path.join(one.folder, 'docs-link'), 'junction');
  const locked = path.join(one.folder, 'locked.txt');
  fs.writeFileSync(locked, 'held open');
  const held = process.platform === 'win32' ? fs.openSync(locked, fs.constants.O_RDONLY | 0x10000000) : null; // UV_FS_O_EXLOCK: no sharing
  if (held === null) fs.chmodSync(locked, 0);
  let unreadable = true;
  try {
    fs.closeSync(fs.openSync(locked, 'r'));
    unreadable = false; // as root on Linux every file can be read
  } catch {
    /* as intended */
  }
  const leftOut = unreadable ? ['docs-link', 'locked.txt'] : ['docs-link'];
  let backup;
  try {
    const info = await ok(source, 'GET', '/api/backup/info?files=1');
    assert.deepEqual(info.files_left_out.map((p) => [p.project, p.count, [...p.files].sort()]), [['Website', leftOut.length, leftOut]]);
    backup = await ok(source, 'GET', '/api/backup?files=1');
  } finally {
    if (held !== null) fs.closeSync(held);
    else fs.chmodSync(locked, 0o644);
  }
  const entries = await unzip(backup);
  const line = JSON.parse(entries.get('manifest.json')).projects.find((p) => p.id === one.id);
  assert.deepEqual([[...line.files_left_out].sort(), line.files_left_out_count], [leftOut, leftOut.length]);
  assert.ok(entries.has(`files/${one.id}/docs/readme.md`));
  assert.ok(![...entries.keys()].some((n) => n.startsWith(`files/${one.id}/docs-link`) || n === `files/${one.id}/locked.txt`), 'neither is in the ZIP');

  // Into an app that has no projects yet: every project comes along, also the ones that share a name.
  const report = await ok(fresh, 'POST', '/api/backup/import', { raw: backup });
  assert.deepEqual(report.skipped, []);
  const websites = report.imported.filter((p) => p.name.toLowerCase() === 'website');
  assert.deepEqual(websites.map((p) => [p.name, p.old_id, p.id, p.agent]), [['Website', one.id, one.id, 'claude'], ['Website', two.id, two.id, 'kimi'], ['website', three.id, three.id, 'claude']]);
  assert.equal(new Set(websites.map((p) => p.folder.toLowerCase())).size, 3, 'each in a folder of its own');
  for (const [p, brief] of [[websites[0], 'The first website.'], [websites[1], 'The second website.'], [websites[2], 'The third one.']]) {
    assert.match((await ok(fresh, 'GET', `/api/projects/${p.id}/memory`)).find((e) => e.path === '/memories/brief.md').content, new RegExp(brief));
  }
  assert.deepEqual(filesUnder(websites[0].folder), ['docs/readme.md']);
  assert.deepEqual(filesUnder(websites[1].folder), ['index.html']);
  assert.equal(report.problems.length, 1, report.problems.join('\n'));
  assert.match(report.problems[0], new RegExp(`^"Website": ${leftOut.length} file\\(s\\) were not in the backup \\(another program had them open when it was made, or they are links\\), so they are missing here: `));
  for (const name of leftOut) assert.ok(report.problems[0].includes(name), name);

  // The same backup again: every name is here now, so nothing is added.
  const again = await ok(fresh, 'POST', '/api/backup/import', { raw: backup });
  assert.deepEqual(again.imported, []);
  assert.equal(again.skipped.length, report.imported.length);
  assert.ok(again.skipped.every((p) => /already here/.test(p.reason)));
});

test('a backup with a path that leads outside its place is refused as a whole', async () => {
  for (const bad of ['files/9/../../../evil.txt', '/evil-absolute.txt', 'C:/evil-drive.txt', 'files/9/..\\..\\evil-back.txt']) {
    const r = await call(target, 'POST', '/api/backup/import', { raw: await handMadeBackup('Evil', bad) });
    assert.equal(r.status, 400, bad);
    assert.match(r.json.error, /leads outside its place.*nothing was restored/, bad);
  }
  assert.ok(!(await ok(target, 'GET', '/api/projects')).some((p) => p.name === 'Evil'), 'no project was added');
  const strays = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) walk(path.join(dir, item.name));
      else if (/^evil/.test(item.name)) strays.push(path.join(dir, item.name));
    }
  };
  walk(tmp);
  assert.deepEqual(strays, []);
});

test('names this computer cannot store are left out and reported; damaged files and other ZIPs are refused', async () => {
  const report = await ok(target, 'POST', '/api/backup/import', { raw: await handMadeBackup('Streams', 'files/9/index.html:hidden') });
  const project = report.imported.find((p) => p.name === 'Streams');
  assert.ok(project, JSON.stringify(report));
  if (process.platform === 'win32') {
    assert.deepEqual(filesUnder(project.folder), ['ok.txt']);
    assert.match(report.problems.join(' '), /"Streams": 1 file\(s\) with names this computer cannot store were left out: index\.html:hidden/);
  } else {
    assert.deepEqual(filesUnder(project.folder), ['index.html:hidden', 'ok.txt']);
  }

  const notZip = await call(target, 'POST', '/api/backup/import', { raw: Buffer.from('just some text, not a ZIP file') });
  assert.equal(notZip.status, 400);
  assert.match(notZip.json.error, /not a backup of Claude Agent Runner/);
  const otherZip = await call(target, 'POST', '/api/backup/import', { raw: await zipBuffer((zip) => zip.addBuffer(Buffer.from('hello'), 'readme.txt')) });
  assert.equal(otherZip.status, 400);
  assert.match(otherZip.json.error, /not a backup of Claude Agent Runner/);
  const empty = await call(target, 'POST', '/api/backup/import');
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /Choose a backup file first/);
  const relative = await call(target, 'POST', '/api/backup/import?folder=somewhere', { raw: backups.plain });
  assert.equal(relative.status, 400);
  assert.match(relative.json.error, /full path/);
});

test('a restore reads only the memory of the projects in the list, and refuses lists that would take too much memory', async () => {
  // A memory list of a project that is not in the backup's list is never read (this one is not even JSON).
  const listed = await ok(target, 'POST', '/api/backup/import', {
    raw: await craftedBackup([{ id: 60, name: 'Listed', agent: 'claude' }], {
      'memory/60.json': JSON.stringify([{ path: '/memories/notes/kept.md', content: 'kept' }]),
      'memory/61.json': 'not JSON at all',
    }),
  });
  assert.deepEqual(listed.imported.map((p) => p.name), ['Listed']);
  const id = listed.imported[0].id;
  assert.equal((await ok(target, 'GET', `/api/projects/${id}/memory`)).find((e) => e.path === '/memories/notes/kept.md').content, 'kept');

  // Very many tiny values ("[{},{},…]") take far more memory than the file is large: counted before it is read.
  const { jsonValues } = await import('../src/backup.js');
  assert.equal(jsonValues(Buffer.from('[{"a":"x,{[\\"y"},1]')), 3, 'only what is outside strings counts');
  const tiny = await call(target, 'POST', '/api/backup/import', {
    raw: await craftedBackup([{ id: 62, name: 'Tiny values', agent: 'claude' }], { 'memory/62.json': `[${'{},'.repeat(1_000_000)}{}]` }),
  });
  assert.equal(tiny.status, 400);
  assert.match(tiny.json.error, /memory\/62\.json is too large/);

  // All lists together: at most 256 MB (here 5 x 60 MB, packed small).
  const spaces = Buffer.alloc(60 * 1024 * 1024, 0x20);
  const projects = [63, 64, 65, 66, 67].map((n) => ({ id: n, name: `Too much memory ${n}`, agent: 'claude' }));
  const memory = Object.fromEntries(projects.map((p) => [`memory/${p.id}.json`, spaces]));
  const tooMuch = await call(target, 'POST', '/api/backup/import', { raw: await craftedBackup(projects, memory) });
  assert.equal(tooMuch.status, 413);
  assert.match(tooMuch.json.error, /lists of projects and memory in this backup are 300\.0 MB together, more than can be restored \(256\.0 MB\)/);
  const names = (await ok(target, 'GET', '/api/projects')).map((p) => p.name);
  assert.ok(!names.some((n) => n === 'Tiny values' || n.startsWith('Too much memory')), 'nothing was restored');
});

test('a project number from a backup is kept only when it is a sensible one', async () => {
  const report = await ok(target, 'POST', '/api/backup/import', {
    raw: await craftedBackup([
      { id: Number.MAX_SAFE_INTEGER, name: 'Big number', agent: 'claude' },
      { id: 2_000_000_000, name: 'Bigger than allowed', agent: 'kimi' },
      { id: 1e30, name: 'Not a safe number', agent: 'claude' },
    ]),
  });
  assert.equal(report.imported.length, 3);
  for (const p of report.imported) assert.ok(p.id < 1000, `${p.name}: number ${p.id}`);
  assert.match(report.imported.find((p) => p.name === 'Big number').number_note, /Number 9007199254740991 is larger than a project number can be here, so it got number \d+/);
  assert.match(report.imported.find((p) => p.name === 'Bigger than allowed').number_note, /Number 2000000000 is larger/);
  assert.match(report.imported.find((p) => p.name === 'Not a safe number').number_note, /^It got number \d+\.$/);
  // Everything still works afterwards, and the next project gets the next small number.
  const next = await ok(target, 'POST', '/api/projects', { json: { name: 'After big numbers', agent: 'claude', folder: path.join(target.dir, 'projects', 'After big numbers') } });
  assert.equal(next.id, Math.max(...report.imported.map((p) => p.id)) + 1);
  assert.ok((await ok(target, 'GET', '/api/projects')).some((p) => p.name === 'After big numbers'));
  assert.equal((await call(target, 'GET', '/api/state')).status, 200);
});

test('files that could be run where the backup was made can be run after a restore (Linux and Mac)', { skip: process.platform === 'win32' && 'Windows has no such mark on files' }, async () => {
  const report = await ok(target, 'POST', '/api/backup/import', {
    raw: await craftedBackup([{ id: 70, name: 'Runnable', agent: 'claude' }], {
      'files/70/run.sh': ['#!/bin/sh\necho hi\n', { mode: 0o100755 }],
      'files/70/notes.txt': ['plain', { mode: 0o100666 }],
    }),
  });
  const folder = report.imported.find((p) => p.name === 'Runnable').folder;
  assert.equal(fs.statSync(path.join(folder, 'run.sh')).mode & 0o111, 0o111);
  const plain = fs.statSync(path.join(folder, 'notes.txt')).mode;
  assert.equal(plain & 0o111, 0);
  assert.equal(plain & 0o002, 0, 'who may change it stays as this computer sets it');
});

test('every setting is either carried over, kept out as a secret, or kept on its own computer', async () => {
  const { DEFAULTS } = await import('../src/settings.js');
  const { PORTABLE_SETTINGS, SECRET_SETTINGS, LOCAL_SETTINGS } = await import('../src/backup.js');
  const groups = [Object.keys(PORTABLE_SETTINGS), Object.keys(SECRET_SETTINGS), LOCAL_SETTINGS];
  const all = groups.flat();
  assert.equal(new Set(all).size, all.length, 'no setting is in two groups');
  assert.deepEqual([...all].sort(), Object.keys(DEFAULTS).sort(), 'a new setting needs a decision here');
});

test('project numbers are never given out twice, also with numbers kept by a restore', async () => {
  const { createProject, deleteProject, lastProjectNumber, getProject, MAX_PROJECT_NUMBER } = await import('../src/projects.js');
  const { db } = await import('../src/db.js');
  assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'projects'").get().sql, /AUTOINCREMENT/);
  const folder = path.join(tmp, 'unit', 'projects', 'x');
  const a = createProject({ name: 'A', agent: 'claude', folder });
  const b = createProject({ name: 'B', agent: 'claude', folder });
  deleteProject(b.id);
  const c = createProject({ name: 'C', agent: 'claude', folder });
  assert.equal(c.id, b.id + 1, 'the deleted number is not used again');
  assert.equal(lastProjectNumber(), c.id);
  assert.throws(() => createProject({ name: 'Old', agent: 'claude', folder }, { id: b.id }), /not free/);
  assert.throws(() => createProject({ name: 'Taken', agent: 'claude', folder }, { id: a.id }), /not free/);
  const kept = createProject({ name: 'Kept', agent: 'claude', folder }, { id: c.id + 10 });
  assert.equal(kept.id, c.id + 10);
  assert.equal(createProject({ name: 'After', agent: 'claude', folder }).id, c.id + 11, 'later projects get higher numbers');

  // A number beyond what can be read back would break every list of projects: such a number is never given.
  for (const id of [Number.MAX_SAFE_INTEGER, MAX_PROJECT_NUMBER + 1, 2.5]) {
    assert.throws(() => createProject({ name: 'Huge', agent: 'claude', folder }, { id }), /not free/, String(id));
  }
  const highest = createProject({ name: 'Highest', agent: 'claude', folder }, { id: MAX_PROJECT_NUMBER });
  const later = createProject({ name: 'Later', agent: 'claude', folder });
  assert.equal(later.id, MAX_PROJECT_NUMBER + 1);
  assert.equal(getProject(later.id).name, 'Later');
  assert.equal(highest.id, MAX_PROJECT_NUMBER);
});
