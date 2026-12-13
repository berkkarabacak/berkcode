import assert from 'node:assert/strict';

export function assertSafetyFeatures(output) {
  const rows = output.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/));
  for (const name of ['apps', 'plugins', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser']) {
    const matches = rows.filter(row => row[0] === name);
    assert.equal(matches.length, 1, `Expected one Codex feature named ${name}`);
    assert.notEqual(matches[0][1], 'removed', `Codex feature ${name} was removed`);
    assert.equal(matches[0].at(-1), 'false', `Codex feature ${name} must be off`);
  }
  const toolSearch = rows.find(row => row[0] === 'tool_search_always_defer_mcp_tools');
  return toolSearch?.slice(1, -1).join(' ') || 'not listed';
}
