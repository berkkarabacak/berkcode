import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { JsonRpcConnection } from '../src/agents/jsonrpc.js';
import { checkFailure } from '../src/agents/checkFailure.js';

test('stray CLI output cannot replace a later timeout or process exit', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const rpc = new JsonRpcConnection(child, { name: 'Test CLI' });
  const first = rpc.request('initialize', {});
  child.stdout.write('startup banner\n\n{"id":1,"result":"ready"}\n');
  assert.equal(await first, 'ready');
  await assert.rejects(rpc.request('session/new', {}, 10), error => {
    assert.equal(error.message, 'Test CLI did not answer "session/new" in time.');
    assert.equal(error.code, 'timeout');
    assert.equal(checkFailure(error, true), 'temporary');
    return true;
  });
  assert.equal(checkFailure({ code: 'timeout', message: 'No response' }, true), 'temporary');
  const last = rpc.request('session/new', {});
  child.emit('exit', 7);
  await assert.rejects(last, /Test CLI stopped \(exit code 7\)/);
});
