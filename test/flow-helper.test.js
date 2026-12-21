import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chrome } from '../flow-helper/chrome.mjs';
import { acquire, running } from '../flow-helper/lock.mjs';
import { install, publish, repair, sha256 } from '../flow-helper/update.mjs';
import { generate, ownerPause, diagnostics, retrySeconds } from '../flow-helper/generation.mjs';
import { activate, currentVersion, recordExit, restartDelay, skipRelease } from '../flow-helper/recovery.mjs';
import * as fake from '../flow-helper/fakeDriver.mjs';

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-shell-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('restart delays double, cap at five minutes and reset after ten healthy minutes', () => {
  let delay = 0;
  for (const seconds of [5,10,20,40,80,160,300,300]) {
    delay = restartDelay(delay, 59_000);
    assert.equal(delay, seconds * 1000);
  }
  assert.equal(restartDelay(delay, 599_999), 300000);
  assert.equal(restartDelay(delay, 600_000), 5000);
  delay = 0;
  for (const seconds of [1,2,4,8,16,32,64,128,256,300,300]) {
    delay = restartDelay(delay, 0, true);
    assert.equal(delay, seconds * 1000);
  }
});

test('only consecutive early crashes roll back, and a different release clears the block', async t => {
  const data = folder(t);
  const old = '1.0.0', next = '1.1.0';
  fs.mkdirSync(path.join(data, 'app', old), { recursive: true });
  fs.writeFileSync(path.join(data, 'app', old, 'worker.mjs'), '');
  activate(data, old);
  activate(data, next);
  recordExit(data, next, 200, false);
  recordExit(data, next, 500, true);
  for (let i = 0; i < 2; i++) recordExit(data, next, 59000, false);
  assert.equal(currentVersion(data), next);
  assert.match(recordExit(data, next, 200, false), /Rolled back/);
  assert.equal(currentVersion(data), old);
  assert.ok(await skipRelease(data, next, async () => false));
  const reports = [];
  const report = async (level, message) => reports.push([level, message]);
  assert.ok(await skipRelease(data, next, report));
  assert.ok(await skipRelease(data, next, report));
  assert.equal(reports.length, 1);
  assert.throws(() => activate(data, next), /rolled back/);
  assert.equal(await skipRelease(data, '1.2.0', report), false);
  assert.equal(await skipRelease(data, next, report), false);
  activate(data, next);
  recordExit(data, next, 60001, false, false);
  assert.ok(fs.readFileSync(path.join(data, 'app', 'recovery.json'), 'utf8').includes('trial'));
  recordExit(data, next, 60001, false, true);
  for (let i = 0; i < 3; i++) recordExit(data, next, 100, false);
  assert.equal(currentVersion(data), next);
});

test('both launch modes close only the stale helper browser and report a Chrome hand-off', async t => {
  const dataDir = folder(t);
  const profile = path.join(dataDir, 'chrome-profile');
  fs.mkdirSync(profile);
  const file = path.join(profile, 'DevToolsActivePort');
  const events = [];
  const browser = chrome({ dataDir, log() {} }, {
    executable: () => 'fake-chrome',
    async connect(url, { timeout }) {
      events.push([url, timeout]);
      return {
        newBrowserCDPSession: async () => ({ send: method => events.push(method) }),
        close: async () => {},
      };
    },
    start(exe, args) {
      assert.equal(fs.existsSync(file), false);
      events.push(args.includes('--remote-debugging-port=0') ? 'work' : 'sign in');
      const child = Object.assign(new EventEmitter(), { exitCode: null });
      setImmediate(() => {
        child.emit('spawn');
        setImmediate(() => { child.exitCode = 0; child.emit('exit', 0); });
      });
      return child;
    },
  });
  for (const mode of ['open', 'signIn']) {
    fs.writeFileSync(file, '54321\r\n/devtools/browser/unique-id\r\n');
    await assert.rejects(browser[mode](), { kind: 'needs_owner', message: "Close the helper's Chrome window" });
    assert.deepEqual(events.splice(0), [
      ['ws://127.0.0.1:54321/devtools/browser/unique-id', 1500], 'Browser.close', mode === 'open' ? 'work' : 'sign in',
    ]);
  }
  fs.writeFileSync(file, '12345\nnot-a-browser');
  await assert.rejects(browser.signIn(), { kind: 'needs_owner' });
  assert.deepEqual(events, ['sign in']);
});

test('an owner pause keeps the reason for ten minutes', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const pause = ownerPause('Review the notice');
  t.mock.timers.tick(599999);
  assert.deepEqual(pause(), { state: 'needs_owner', note: 'Review the notice' });
  t.mock.timers.tick(1);
  assert.equal(pause(), null);
});

test('driver gets five minutes plus one minute of grace before the safety timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const driver = { ...fake, generate(page, task) {
    assert.equal(task.timeoutMs, 300000);
    return new Promise((_, reject) => setTimeout(() => reject(Error('Driver explanation')), task.timeoutMs + 1));
  } };
  const failed = assert.rejects(generate(driver, {}, {}, [], {}), /Driver explanation/);
  t.mock.timers.tick(300001);
  await failed;
  let timedOut = false;
  const stuck = { ...fake, generate: () => new Promise(() => {}) };
  const done = generate(stuck, {}, {}, [], {}).catch(err => {
    assert.equal(err.kind, 'needs_owner');
    timedOut = true;
  });
  t.mock.timers.tick(359999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timedOut, false);
  t.mock.timers.tick(1);
  await done;
  assert.equal(timedOut, true);
});

test('empty, corrupt and recycled locks cannot prevent a new supervisor', t => {
  const data = folder(t);
  const lock = path.join(data, 'helper.lock');
  for (const text of ['', ' \n', '0', '-1', '+42', '1e3', '99999999999999999999', 'broken']) {
    fs.writeFileSync(lock, text);
    assert.ok(acquire(lock));
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  }
  assert.equal(acquire(lock), false);
  assert.equal(running(String(process.pid), () => false), false);
  assert.equal(running(String(process.pid), () => true), true);
});

test('both installers require the right package and lock and reject Windows device paths', async t => {
  const data = folder(t);
  const name = 'subcrew-flow-helper', version = '1.0.1';
  async function attempt(pkg, extra) {
    const content = { 'helper.mjs': '', 'worker.mjs': '', 'package.json': JSON.stringify(pkg), ...extra };
    const files = Object.entries(content).map(([path, text]) => ({ path, bytes: text.length, sha256: sha256(text) }));
    return install(data, async route => route === '/helper/manifest' ? { name, version, files }
      : Buffer.from(content[route.slice('/helper/files/'.length)]), version, true);
  }
  const lock = { 'package-lock.json': '{}' };
  await assert.rejects(attempt({ name, version }, {}), /Incomplete/);
  await assert.rejects(attempt({ name: 'other', version }, lock), /Incomplete/);
  await assert.rejects(attempt({ name, version: '0.7.0' }, lock), /Incomplete/);
  for (const file of ['CON', 'bin/nul.txt','prn/old','AUX.ps1','x/LPT9.log','com1']) {
    await assert.rejects(attempt({ name, version }, { ...lock, [file]: '' }), /Invalid update path/);
  }
  assert.equal(currentVersion(data), null);
  const installer = fs.readFileSync(new URL('../flow-helper/install.ps1', import.meta.url), 'utf8');
  assert.match(installer, /npm\.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund/);
  assert.match(installer, /\$pkg\.version -cne \$version/);
  assert.match(installer, /package-lock\.json/);
  assert.match(installer, /Set-Acl -LiteralPath \$config/);
  assert.match(installer, /\$ownerPid -gt 0/);
});

test('publication restores an inactive folder when a rename fails and protects a running release', async t => {
  const data = folder(t);
  const app = path.join(data,'app');
  const current = '1.0.1', next = '1.0.2';
  const stage = path.join(app, '.stage');
  for (const dir of [current,next,'.stage']) {
    fs.mkdirSync(path.join(app,dir), { recursive: true });
    fs.writeFileSync(path.join(app,dir,'marker'),dir);
  }
  activate(data,current);
  await assert.rejects(publish(data,stage,current), /running/);
  const lock = path.join(data, 'helper.lock');
  assert.ok(acquire(lock));
  await assert.rejects(repair(data,stage,current), /running/);
  fs.rmSync(lock);
  const rename = async (from,to) => {
    if (from === stage) throw Error('Folder in use');
    await fs.promises.rename(from,to);
  };
  await assert.rejects(publish(data,stage,next,rename), /Folder in use/);
  assert.equal(currentVersion(data), current);
  for (const dir of [current,next]) assert.equal(fs.readFileSync(path.join(app,dir,'marker'),'utf8'),dir);
  await publish(data,stage,next);
  assert.equal(currentVersion(data),next);
  assert.equal(fs.readFileSync(path.join(app,next,'marker'),'utf8'),'.stage');
});

test('retry delay is an integer and account pages never invoke diagnostics', async () => {
  assert.equal(retrySeconds(0.1),1);
  assert.equal(retrySeconds(-5),1);
  assert.equal(retrySeconds(20.3),21);
  assert.equal(retrySeconds(200000),86400);
  assert.equal(retrySeconds(NaN),undefined);
  assert.equal(retrySeconds('later'),undefined);
  let called = false;
  const driver = { diagnose: async () => { called = true; return fake.diagnose(); } };
  assert.deepEqual(await diagnostics(driver,{ url: () => 'https://accounts.google.com/signin' }),{});
  assert.equal(called,false);
  assert.ok((await diagnostics(driver,{ url: () => 'https://flow.google.com/' })).screenshot);
});

test('Chrome connection retries when the debugging port file arrives early', async t => {
  const dataDir = folder(t);
  let calls = 0;
  const page = { url: () => 'https://flow.google.com/' };
  const child = Object.assign(new EventEmitter(), { exitCode: null });
  const session = chrome({ dataDir, log() {} }, {
    executable: () => 'fake-chrome',
    start() {
      fs.writeFileSync(path.join(dataDir,'chrome-profile','DevToolsActivePort'),'54545\n/devtools/browser/test');
      setImmediate(() => child.emit('spawn'));
      return child;
    },
    async connect() {
      if (++calls < 2) throw Error('Port is not listening yet.');
      return { contexts: () => [{ pages: () => [page] }], isConnected: () => false };
    },
  });
  assert.equal(await session.open(),page);
  assert.equal(calls,2);
  child.exitCode = 0;
  await session.close();
});
