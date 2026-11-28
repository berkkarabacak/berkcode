// The checks for a stuck agent (src/stuck.js): a loop of the same steps, the settings, and letting go of a session.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-stuck-'));
process.env.RUNNER_DATA_DIR = tmp;
delete process.env.RUNNER_STUCK_MS;
const { loopWatcher, loopError, loopWarning, quietError, repeatLimit, quietLimitMs, unlessAbandoned } = await import('../src/stuck.js');
const { setSetting } = await import('../src/settings.js');
const { db } = await import('../src/db.js');

after(() => {
  db.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/** Feeds log entries to a watcher; returns where a loop was found (1-based) and what, or null. */
function feed(watch, entries) {
  for (const [i, [type, content]] of entries.entries()) {
    const found = watch.see(type, content);
    if (found) return { at: i + 1, ...found };
  }
  return null;
}
const step = (call, result) => [['tool', call], ['tool_result', result]];
const times = (n, entries) => Array.from({ length: n }, () => entries).flat();

test('the same step with the same result, again and again, is a loop', () => {
  const found = feed(loopWatcher(5), [...step('Read a.txt', 'A'), ...times(5, step('$ npm test', '1 failing'))]);
  assert.deepEqual(found, { at: 12, steps: 1, last: '$ npm test' }, 'found at the 5th result');
  assert.equal(loopError(found, 5), 'The agent did the same step 5 times in a row with the same result ("$ npm test"), so it seemed stuck in a loop and the session was stopped.');
  assert.match(loopWarning(found, 5), /\. It seems stuck in a loop, so the session is being stopped\.$/);
  // A step whose result is not shown counts too, and so does the memory tool.
  assert.ok(feed(loopWatcher(3), times(3, [['memory', 'Memory view: /memories/plan.md']])));
});

test('a few steps in turn, again and again, are a loop too', () => {
  const found = feed(loopWatcher(4), times(4, [...step('Edit app.js', 'Changed app.js'), ...step('$ npm test', '1 failing')]));
  assert.equal(found?.at, 16);
  assert.equal(found.steps, 2);
  assert.match(loopError(found, 4), /^The agent repeated the same 2 steps 4 times in a row with the same results \(the last one: "\$ npm test"\)/);
  // Only the first line of a long step goes into the message.
  const long = feed(loopWatcher(3), times(3, step(`$ node build.js\n${'x'.repeat(500)}`, 'error')));
  assert.match(loopError(long, 3), /\("\$ node build\.js"\)/);
});

test('work that moves on is not a loop, and 0 turns the check off', () => {
  // The same command with a new result each time, like a test run that gets further.
  assert.equal(feed(loopWatcher(5), Array.from({ length: 30 }, (_, i) => step('$ npm test', `${30 - i} failing`)).flat()), null);
  // Different files with the same result.
  assert.equal(feed(loopWatcher(5), Array.from({ length: 30 }, (_, i) => step(`Read page-${i}.html`, 'ok')).flat()), null);
  // Fewer repeats than the limit.
  assert.equal(feed(loopWatcher(5), [...times(4, step('$ npm test', '1 failing')), ...step('Edit app.js', 'Changed app.js')]), null);
  // The agent's words between the steps do not hide a loop.
  assert.ok(feed(loopWatcher(3), times(3, [['assistant', 'Let me try again.'], ...step('$ make', 'error 2')])));
  assert.equal(feed(loopWatcher(0), times(50, step('$ make', 'error 2'))), null);
});

test('the checks follow the settings', () => {
  assert.equal(repeatLimit(), 25);
  assert.equal(quietLimitMs(), 30 * 60_000);
  assert.equal(quietError(30 * 60_000), 'The agent showed no sign of work for 30 minutes, so it seemed stuck and the session was stopped.');
  assert.match(quietError(60_000), /for 1 minute,/);
  setSetting('loop_repeats', 1);
  assert.equal(repeatLimit(), 3, 'fewer than 3 would stop normal work');
  setSetting('loop_repeats', 0);
  setSetting('stuck_minutes', 0);
  assert.equal(repeatLimit(), 0);
  assert.equal(quietLimitMs(), 0);
  setSetting('stuck_minutes', 5000);
  assert.equal(quietLimitMs(), 24 * 60 * 60_000, 'at most a day');
});

test('a session that never ends can be let go of; one that ends is not changed', async () => {
  const ctx = {};
  const never = unlessAbandoned(new Promise(() => {}), ctx);
  ctx.abandon();
  assert.equal(await never, null);

  const normal = {};
  const done = unlessAbandoned(Promise.resolve({ outcomes: ['success'] }), normal);
  assert.deepEqual(await done, { outcomes: ['success'] });
  normal.abandon();
  assert.deepEqual(await done, { outcomes: ['success'] });
  await assert.rejects(unlessAbandoned(Promise.reject(new Error('boom')), {}), /boom/);
});
