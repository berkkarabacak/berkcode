// The test fixtures themselves: the fake agents' shared state files (one locked step per change, and a lock left behind
// is taken over by one fake only) and the cleanup of a test's folders.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-fixtures-'));
after(() => removeFolder(tmp));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake in its own process that changes a state file the way the fake agents do. Round after round it waits for the
// round's go file, says it starts, adds 1 to the file's count in one locked step, then makes its done file.
const CHANGER = [
  "import fs from 'node:fs';",
  'const [state, file, rounds, me] = process.argv.slice(1);',
  'const { changeJson } = await import(state);',
  'const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);',
  'for (let round = 0; round < Number(rounds); round++) {',
  "  while (!fs.existsSync(file + '.go-' + round)) pause(1);",
  "  fs.writeFileSync(file + '.started-' + round + '-' + me, '');",
  '  changeJson(file, () => ({ count: 0 }), (value) => { value.count++; });',
  "  fs.writeFileSync(file + '.done-' + round + '-' + me, '');",
  '}',
].join('\n');
const stateModule = pathToFileURL(path.join(fixtures, 'json-state.mjs')).href;

function changer(file, rounds, me = 0) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHANGER, stateModule, file, String(rounds), String(me)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.errors = '';
  child.stderr.on('data', (data) => { child.errors += data; });
  return child;
}

/** Waits until check() holds; fails at once when one of the processes stopped with an error. */
async function until(check, what, processes, ms = 15_000) {
  for (const end = Date.now() + ms; !check(); await sleep(5)) {
    const failed = processes.find((p) => p.exitCode !== null && p.exitCode !== 0);
    if (failed) throw new Error(`A fake stopped while waiting for ${what}:\n${failed.errors}`);
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
  }
}

async function stop(processes) {
  await Promise.all(processes.map(async (p) => {
    if (p.exitCode === null && p.signalCode === null) {
      const exited = once(p, 'exit');
      p.kill();
      await exited;
    }
  }));
}

const count = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).count;
const lockFiles = (dir) => fs.readdirSync(dir).filter((name) => name.includes('.lock'));
const runs = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
};

/** The id of a process that has ended. */
async function endedPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return child.pid;
}

test('a lock whose fake no longer runs is taken over by one waiting fake only: four fakes lose no change, round after round', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ended-'));
  const file = path.join(dir, 'state.json');
  const ROUNDS = 30;
  const fakes = [0, 1, 2, 3].map((me) => changer(file, ROUNDS, me));
  try {
    let ended = await endedPid();
    for (let round = 0; round < ROUNDS; round++) {
      if (runs(ended)) ended = await endedPid(); // its id went to a new process meanwhile
      // The lock of a fake that was killed while it held it, and all four fakes want it at the same moment.
      fs.writeFileSync(`${file}.lock`, String(ended));
      fs.writeFileSync(`${file}.go-${round}`, '');
      await until(() => fakes.every((_, me) => fs.existsSync(`${file}.done-${round}-${me}`)), `round ${round}`, fakes);
      assert.equal(count(file), 4 * (round + 1), `no change was lost in round ${round}`);
    }
    assert.deepEqual(lockFiles(dir), [], 'no lock or marker is left behind');
  } finally {
    await stop(fakes);
  }
});

test('a lock older than any locked step is taken over at once, also when its process id is in use again or it is empty', async () => {
  for (const [left, content] of [['with the id of a running program', String(process.pid)], ['empty', '']]) {
    const dir = fs.mkdtempSync(path.join(tmp, 'old-'));
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(`${file}.lock`, content);
    const minuteAgo = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, minuteAgo, minuteAgo);
    const fake = changer(file, 1);
    try {
      fs.writeFileSync(`${file}.go-0`, '');
      await until(() => fs.existsSync(`${file}.started-0-0`), 'the fake to start', [fake]);
      const started = Date.now();
      await until(() => fs.existsSync(`${file}.done-0-0`), `the change after a lock left ${left}`, [fake]);
      assert.ok(Date.now() - started < 4000, `a lock left ${left} is taken over at once, not waited for until the change fails`);
      assert.equal(count(file), 1);
      assert.deepEqual(lockFiles(dir), []);
    } finally {
      await stop([fake]);
    }
  }
});

test('a fresh lock is waited for, not taken over: also an empty one, whose fake is writing its id', async () => {
  for (const [holder, content] of [['a running fake', String(process.pid)], ['a fake writing its id', '']]) {
    const dir = fs.mkdtempSync(path.join(tmp, 'fresh-'));
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(`${file}.lock`, content);
    const fake = changer(file, 1);
    try {
      fs.writeFileSync(`${file}.go-0`, '');
      await until(() => fs.existsSync(`${file}.started-0-0`), 'the fake to start', [fake]);
      await sleep(400);
      assert.equal(fs.existsSync(`${file}.done-0-0`), false, `the change waits while ${holder} holds the lock`);
      fs.rmSync(`${file}.lock`);
      await until(() => fs.existsSync(`${file}.done-0-0`), 'the change once the lock is let go', [fake]);
      assert.equal(count(file), 1);
    } finally {
      await stop([fake]);
    }
  }
});

test('fake Codex runs started at the same moment each keep their own thread, echo count and token totals', async () => {
  const state = fs.mkdtempSync(path.join(tmp, 'codex-'));
  const home = fs.mkdtempSync(path.join(tmp, 'codex-home-'));
  const execs = Array.from({ length: 8 }, () => {
    const child = spawn(process.execPath, [path.join(fixtures, 'fake-codex.mjs'), 'exec', '--json', '-'], {
      cwd: state, env: { ...process.env, FAKE_CODEX_STATE: state, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.out = '';
    child.errors = '';
    child.stdout.on('data', (data) => { child.out += data; });
    child.stderr.on('data', (data) => { child.errors += data; });
    child.closed = once(child, 'close');
    return child;
  });
  try {
    // All of them are up and wait for their prompt; then every prompt goes out at the same moment.
    await sleep(1000);
    execs.forEach((child, i) => child.stdin.end(`Say it back. [fake:echo] run ${i}`));
    await Promise.all(execs.map((child) => child.closed));
    execs.forEach((child, i) => {
      assert.equal(child.exitCode, 0, child.errors);
      assert.ok(child.out.includes(`"text":"Echo 1: run ${i}"`), child.out);
    });
    const threads = Object.values(JSON.parse(fs.readFileSync(path.join(state, 'codex-threads.json'), 'utf8')));
    assert.equal(threads.length, 8, 'no thread was written over');
    assert.deepEqual(threads.map((t) => [t.echoes, t.usage?.input_tokens]), Array(8).fill([1, 1200]));
    assert.deepEqual(lockFiles(state), []);
  } finally {
    await stop(execs);
  }
});

test('a test folder held for a moment is deleted once it is let go; one held for longer is left with a warning, not an error', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  // A process that keeps a file in the folder open: on Windows the folder cannot be deleted until that process ends.
  const holdFor = async (folder, ms) => {
    const code = `require('fs').openSync('held.txt', 'w'); console.log('held'); setTimeout(() => {}, ${ms})`;
    const holder = spawn(process.execPath, ['-e', code], { cwd: folder, stdio: ['ignore', 'pipe', 'ignore'] });
    await Promise.race([
      once(holder.stdout, 'data'),
      once(holder, 'exit').then(() => { throw new Error('The process that holds the folder stopped'); }),
    ]);
    return holder;
  };
  const brief = fs.mkdtempSync(path.join(tmp, 'brief-'));
  const briefHolder = await holdFor(brief, 300);
  const started = Date.now();
  try {
    assert.equal(removeFolder(brief), true);
    assert.equal(fs.existsSync(brief), false);
    if (process.platform === 'win32') assert.ok(Date.now() - started >= 200, 'it waited for the folder to be let go');
  } finally {
    await stop([briefHolder]);
  }

  const long = fs.mkdtempSync(path.join(tmp, 'long-'));
  const longHolder = await holdFor(long, 30_000);
  try {
    const gone = removeFolder(long, { tries: 2 });
    if (process.platform === 'win32') {
      assert.equal(gone, false);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], /could not be deleted and is left behind/);
    }
  } finally {
    await stop([longHolder]);
  }
  assert.equal(removeFolder(long), true);
  assert.equal(fs.existsSync(long), false);
});
