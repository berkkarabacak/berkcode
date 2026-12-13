import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafetyFeatures } from '../.github/codex-features.mjs';

test('Codex safety switches must all exist by their exact names and be disabled', () => {
  const switches = ['apps', 'plugins', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser'];
  const rows = switches.map(name => name + '\tunder development   false');
  assert.equal(assertSafetyFeatures([...rows, 'tool_search_always_defer_mcp_tools removed true'].join('\n')), 'removed');
  assert.equal(assertSafetyFeatures(rows.join('\n')), 'not listed');
  for (const row of rows) {
    const list = rows.join('\n');
    assert.throws(() => assertSafetyFeatures(list.replace(row, 'renamed_' + row)));
    assert.throws(() => assertSafetyFeatures(list.replace(row, row.replace('under development', 'removed'))), /removed/);
    assert.throws(() => assertSafetyFeatures(list.replace(row, row.replace('false', 'true'))));
  }
});
