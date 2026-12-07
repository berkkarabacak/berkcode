// Minimal Claude Code stream-json process for testing the real SDK's resume and interrupt paths.
// Activity log: a message with [fake:activity] (and [fake:think-ms=<ms>], [fake:tools], [fake:subagent], [fake:step-ms=<ms>]) gets an
// answer; so does every later message of that process (see the "activity markers" block).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const resume = process.argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length);
const sessionId = resume ?? randomUUID();
const state = path.join(process.env.CLAUDE_CONFIG_DIR, sessionId);
if (resume && !fs.existsSync(state)) throw new Error('Session not found');
if (!fs.existsSync(state)) fs.writeFileSync(state, '');

const send = (message) => process.stdout.write(JSON.stringify({ session_id: sessionId, ...message }) + '\n');

// activity markers: thinking, three tool calls in one message whose results come back in another order (one failed,
// one a to-do list), and a result whose usage is the session's running total (kept in the session file, so a resumed
// session carries on counting).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let activity = false;
const TURN_USAGE = { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 20 };
async function activityTurn(text) {
  const think = Number(text.match(/\[fake:think-ms=(\d+)\]/)?.[1] ?? 0);
  const stepMs = Number(text.match(/\[fake:step-ms=(\d+)\]/)?.[1] ?? 0);
  if (think) {
    await sleep(think);
    send({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Thinking.', signature: 'x' }] }, parent_tool_use_id: null });
  }
  if (text.includes('[fake:tools]')) {
    send({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } },
      { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: 'README.md' } },
      { type: 'tool_use', id: 'toolu_3', name: 'TodoWrite', input: { todos: [] } },
    ] }, parent_tool_use_id: null });
    await sleep(stepMs);
    const result = (id, content, isError = false) => send({ type: 'user', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
    result('toolu_2', 'readme');
    result('toolu_1', 'failed', true);
    result('toolu_3', 'ok');
  }
  // [fake:subagent]: a Task whose subagent runs its own command (messages with parent_tool_use_id) inside it.
  if (text.includes('[fake:subagent]')) {
    send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { description: 'Look around', prompt: 'List the files.' } }] }, parent_tool_use_id: null });
    send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_sub', name: 'Bash', input: { command: 'ls' } }] }, parent_tool_use_id: 'toolu_task' });
    await sleep(stepMs);
    send({ type: 'user', parent_tool_use_id: 'toolu_task', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sub', content: 'README.md' }] } });
    send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_task', content: 'Found README.md' }] } });
  }
  const saved = fs.readFileSync(state, 'utf8');
  const before = saved ? JSON.parse(saved) : {};
  const usage = Object.fromEntries(Object.entries(TURN_USAGE).map(([k, v]) => [k, (before[k] ?? 0) + v]));
  fs.writeFileSync(state, JSON.stringify(usage));
  send({ type: 'assistant', message: { content: [{ type: 'text', text: 'Activity done.' }] }, parent_tool_use_id: null });
  send({ type: 'result', subtype: 'success', result: 'Activity done.', is_error: false, num_turns: 1, total_cost_usd: 0, usage });
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: {
      subtype: 'success', request_id: m.request_id, response: {},
    } });
    if (m.request.subtype === 'interrupt') break;
  } else if (m.type === 'user') {
    send({ type: 'system', subtype: 'init', model: 'fake-claude', apiKeySource: 'test' });
    if (activity || String(m.message.content).includes('[fake:activity]')) {
      activity = true;
      await activityTurn(String(m.message.content));
      continue;
    }
    if (!m.message.content.startsWith('The app restarted while you were working.')) continue;
    const text = 'Continued after restart.';
    send({ type: 'assistant', message: { content: [{ type: 'text', text }] }, parent_tool_use_id: null });
    send({ type: 'result', subtype: 'success', result: text, is_error: false, num_turns: 1, total_cost_usd: 0 });
  }
}
