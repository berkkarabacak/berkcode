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
// one a to-do list), and a result like the real SDK's: `usage` is the main loop's last turn only, `modelUsage` the
// session's running total per model, a Task subagent's model included (kept in the session file, so a resumed session
// carries on counting from its saved totals).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let activity = false;
const TURN_USAGE = { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 20 };
const MAIN_MODEL = 'claude-fake-main';
const SUBAGENT_MODEL = 'claude-fake-small';
function addModelUsage(totals, model, { input = 0, cacheWrite = 0, cacheRead = 0, output = 0, thinking = 0 }) {
  const m = totals[model] ?? { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    webSearchRequests: 0, costUSD: 0, contextWindow: 200_000, maxOutputTokens: 32_000 };
  m.inputTokens += input;
  m.cacheCreationInputTokens += cacheWrite;
  m.cacheReadInputTokens += cacheRead;
  m.outputTokens += output + thinking; // thinking tokens are part of the output tokens
  if (thinking || m.thinkingTokens != null) m.thinkingTokens = (m.thinkingTokens ?? 0) + thinking;
  totals[model] = m;
}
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
  const modelUsage = saved ? JSON.parse(saved) : {};
  const thinking = think ? 5 : 0;
  addModelUsage(modelUsage, MAIN_MODEL, { input: 100, cacheWrite: 10, cacheRead: 50, output: 20, thinking });
  if (text.includes('[fake:subagent]')) addModelUsage(modelUsage, SUBAGENT_MODEL, { input: 30, output: 6 });
  fs.writeFileSync(state, JSON.stringify(modelUsage));
  send({ type: 'assistant', message: { content: [{ type: 'text', text: 'Activity done.' }] }, parent_tool_use_id: null });
  send({ type: 'result', subtype: 'success', result: 'Activity done.', is_error: false, num_turns: 1, total_cost_usd: 0,
    usage: { ...TURN_USAGE, output_tokens: TURN_USAGE.output_tokens + thinking }, modelUsage });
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
    // stand-in markers (feat/agent-stand-in): [fake:billing]: the account has no credit left.
    if (String(m.message.content).includes('[fake:billing]')) {
      send({ type: 'assistant', message: { content: [{ type: 'text', text: 'Your credit balance is too low.' }] }, parent_tool_use_id: null, error: 'billing_error' });
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, total_cost_usd: 0, errors: ['Your credit balance is too low.'] });
      continue;
    }
    // end of stand-in markers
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
