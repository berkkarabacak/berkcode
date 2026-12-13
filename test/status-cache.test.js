import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statusCache } from '../src/agents/statusCache.js';

test('session catalogs last ten minutes and pending refreshes survive invalidation', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const cache = statusCache(async () => ++calls);
  const session = () => cache.status({ waitForFresh: true });
  assert.equal(await session(), 1);
  now += 599_999;
  assert.equal(await session(), 1);
  now++;
  const refresh = session();
  cache.invalidate();
  assert.deepEqual(await Promise.all([refresh, session(), cache.status({ refresh: true })]), [2, 2, 2]);
  assert.equal(await session(), 2);
  assert.equal(calls, 2);
  assert.equal(await cache.status({ home: 'other' }), 3);
  cache.invalidate();
  const afterLogin = cache.status({ refresh: true });
  assert.deepEqual(await Promise.all([afterLogin, cache.status()]), [4, 4]);
  assert.equal(calls, 4);
});
