import assert from 'node:assert/strict';

export function assertSafetyFeatures(output) {
  const rows = output.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/));
  for (const name of ['apps', 'plugins', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser']) {
    const matches = rows.filter(row => row[0] === name);
    assert.equal(matches.length, 1, `Expected one Codex feature named ${name}`);
    assert.equal(matches[0].at(-1), 'false', `Codex feature ${name} must be off`);
  }
}
