// The reply an MCP client gets is the agent's final message (src/replies.js), not everything it said while working.
// The turns below have the shapes that the agents' logs really have (src/logFormat.js, src/agents/*.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finalMessage } from '../src/replies.js';

const entry = (type, content) => ({ type, content });
const said = (text) => entry('assistant', text);
const step = (call, result = 'ok') => [entry('tool', call), entry('tool_result', result)];
const memory = (what) => [entry('memory', what), entry('tool_result', 'Done.')];
const FINISHED = entry('result', 'Finished (end_turn) · 6 steps · included in your Kimi subscription');

test('Kimi: a few words before each step, then the answer, then a progress note: the reply is the answer', () => {
  const answer = '## Sum Orbit\n\nSelect numbered moons that add up to the target.\n\n**Files made**\n- index.html';
  const turn = [
    entry('system', 'Kimi started a new session · model K3.1 Pro · thinking max · session s1'),
    said("I'll build a compact, self-contained game, then test the gameplay."),
    ...memory('Memory view: /memories'),
    said("The folder is empty, so I'm starting fresh. The game will be **Sum Orbit**."),
    ...step('Write index.html', 'File written.'),
    said("I'm now adding the responsive game board."),
    ...step('Edit index.html'),
    said("The game is built. I'm checking the script syntax."),
    ...step('$ node --check game.js'),
    entry('system', 'Approved automatically: Shell'),
    said("All gameplay checks passed. I'm doing the final file check and recording the handover notes."),
    ...step('$ ls'),
    said(answer),
    ...memory('Memory insert: /memories/progress.md (after line 12)\n## 2026-11-29 18:00 — Sum Orbit'),
    entry('warning', 'A warning while finishing.'),
    FINISHED,
  ];
  assert.deepEqual(finalMessage(turn), { text: answer, earlier: 5 });
});

test('Kimi: a long answer logged in pieces, with words after the progress note, is all reply', () => {
  const turn = [said('Checking the files.'), ...step('$ npm test'), said('## Done\n\nThe tests pass.'), said('**Files made**\n- a.js'), ...memory('Memory insert: /memories/progress.md'), said('Progress recorded.'), FINISHED];
  assert.deepEqual(finalMessage(turn), { text: '## Done\n\nThe tests pass.\n\n**Files made**\n- a.js\n\nProgress recorded.', earlier: 1 });
});

test('Claude: stray working notes before its steps are left out', () => {
  const turn = [
    said('Stub gap, not a game bug; add it.'),
    ...step('Edit C:\\game\\test\\stub.js'),
    said('Stub again; fix the fake event.'),
    ...step('Edit C:\\game\\test\\stub.js'),
    ...step('$ npm test   # Run the tests', '12 passing'),
    said('**Game name:** Sum Rush\n\n**Files:** index.html, game.js'),
    entry('result', 'Finished · 9 steps · $0.1234 · 80s'),
  ];
  assert.deepEqual(finalMessage(turn), { text: '**Game name:** Sum Rush\n\n**Files:** index.html, game.js', earlier: 2 });
});

test('a turn without tool calls is all reply, also around a look into the memory', () => {
  assert.deepEqual(finalMessage([said('Here is my answer: the site has three pages.'), FINISHED]), { text: 'Here is my answer: the site has three pages.', earlier: 0 });
  const turn = [said('Let me look at my notes.'), ...memory('Memory view: /memories/plan.md'), said('Two steps are left: the cart and the checkout.'), FINISHED];
  assert.deepEqual(finalMessage(turn), { text: 'Let me look at my notes.\n\nTwo steps are left: the cart and the checkout.', earlier: 0 });
});

test('no text after the last tool call: the last text before it is the reply', () => {
  assert.deepEqual(finalMessage([said('Writing the file now.'), ...step('Write a.txt'), FINISHED]), { text: 'Writing the file now.', earlier: 0 });
  // A session that stopped in the middle of its work.
  const stopped = [said('First the page.'), ...step('Write index.html'), said('Now the styles.'), ...step('Write style.css'), entry('warning', 'Stopped by the owner.')];
  assert.deepEqual(finalMessage(stopped), { text: 'Now the styles.', earlier: 1 });
});

test('a turn without any text gives an empty reply', () => {
  assert.deepEqual(finalMessage([]), { text: '', earlier: 0 });
  assert.deepEqual(finalMessage([...step('$ npm test'), ...memory('Memory view: /memories'), FINISHED]), { text: '', earlier: 0 });
});
