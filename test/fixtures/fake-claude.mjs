// Minimal Claude Code stream-json process for testing the real SDK's resume and interrupt paths.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const resume = process.argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length);
const sessionId = resume ?? randomUUID();
const state = path.join(process.env.CLAUDE_CONFIG_DIR, sessionId);
if (resume && !fs.existsSync(state)) throw new Error('Session not found');
fs.writeFileSync(state, '');

const send = (message) => process.stdout.write(JSON.stringify({ session_id: sessionId, ...message }) + '\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: {
      subtype: 'success', request_id: m.request_id, response: {},
    } });
    if (m.request.subtype === 'interrupt') break;
  } else if (m.type === 'user') {
    send({ type: 'system', subtype: 'init', model: 'fake-claude', apiKeySource: 'test' });
    if (!m.message.content.startsWith('The app restarted while you were working.')) continue;
    const text = 'Continued after restart.';
    send({ type: 'assistant', message: { content: [{ type: 'text', text }] }, parent_tool_use_id: null });
    send({ type: 'result', subtype: 'success', result: text, is_error: false, num_turns: 1, total_cost_usd: 0 });
  }
}
