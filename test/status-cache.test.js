import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statusCache } from '../src/agents/statusCache.js';

test('session catalogs last ten minutes, and many readers share one check', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const cache = statusCache(async () => ++calls);
  const session = () => cache.status({ waitForFresh: true });
  assert.equal(await session(), 1);
  now += 599_999;
  assert.equal(await session(), 1);
  now++;
  assert.deepEqual(await Promise.all([session(), session(), cache.status({ refresh: true })]), [2, 2, 2]);
  assert.equal(calls, 2);
  assert.equal(await cache.status({ home: 'other' }), 3);
});

test('a check that started before invalidate (a sign-in finished meanwhile) is dropped, and its late answer is not cached', async () => {
  const answers = [];
  const cache = statusCache(() => new Promise((resolve) => answers.push(resolve)));
  const before = cache.status();
  cache.invalidate();
  const after = cache.status();
  const shared = cache.status({ refresh: true });
  assert.equal(answers.length, 2, 'the readers after invalidate share one new check');
  answers[0]('signed out');
  answers[1]('signed in');
  assert.equal(await before, 'signed out');
  assert.deepEqual(await Promise.all([after, shared]), ['signed in', 'signed in']);
  assert.equal(await cache.status(), 'signed in');
  assert.equal(answers.length, 2);
});
