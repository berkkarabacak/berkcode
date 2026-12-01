import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { searchResultsHtml } from '../public/js/searchDialog.js';

test('the search dialog has one labeled combobox connected to its results', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const dialog = html.match(/<dialog\b[^>]*id="search-dialog"[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog);
  assert.equal((dialog.match(/<input\b/g) ?? []).length, 1);
  assert.match(dialog, /<input\b[^>]*type="search"[^>]*aria-label="Search projects and chats"[^>]*role="combobox"[^>]*aria-controls="search-results"/);
  assert.match(dialog, /id="search-results" role="listbox"/);
  assert.match(html, /id="search-open"[^>]*aria-haspopup="dialog"[^>]*aria-keyshortcuts="Control\+K Meta\+K \/"/);
});

test('the dialog groups matches and gives every option a unique ID and the correct destination', () => {
  const html = searchResultsHtml({
    projects: [{ id: 2, name: '<Plan>' }],
    chats: [{ id: 3, project_id: 2, title: 'Run & review', project_name: '<Plan>' }],
    messages: [{ id: 3, project_id: 2, title: 'Run & review', project_name: '<Plan>', run_id: 4, seq: 5, snippet: '<hi> finds', marks: [[5, 5]] }],
  });
  assert.deepEqual([...html.matchAll(/role="group" aria-labelledby="([^"]+)"/g)].map((m) => m[1]),
    ['search-heading-projects', 'search-heading-chats', 'search-heading-messages']);
  assert.deepEqual([...html.matchAll(/id="(search-result-\d+)" role="option" aria-selected="false" tabindex="-1" href="([^"]+)"/g)].map((m) => m.slice(1)), [
    ['search-result-0', '#/project/2'],
    ['search-result-1', '#/project/2/chat/3'],
    ['search-result-2', '#/project/2/chat/3/run/4/message/5'],
  ]);
  assert.match(html, /&lt;Plan&gt;/);
  assert.match(html, /Run &amp; review/);
  assert.match(html, /&lt;hi&gt; <mark>finds<\/mark>/);
  assert.equal(searchResultsHtml({ projects: [], chats: [], messages: [] }), '');
});
