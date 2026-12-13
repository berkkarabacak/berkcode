import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('run.env preserves the agent check opt-out and an environment override wins', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.env');
  fs.writeFileSync(file, 'SKIP_AGENT_CHECK=1\n');
  const read = override => execFileSync('bash', ['-euc', `
    . deploy/config.sh
    load_config
    save_config
    printf '%s' "$SKIP_AGENT_CHECK"
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, CONFIG_FILE: file, ...override } });
  assert.equal(read(), '1');
  assert.match(fs.readFileSync(file, 'utf8'), /^SKIP_AGENT_CHECK=1$/m);
  assert.equal(read({ SKIP_AGENT_CHECK: '0' }), '0');
});
