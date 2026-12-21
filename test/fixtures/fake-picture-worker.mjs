// A local Codex protocol fixture. No network, accounts or picture calls.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const emit = message => console.log(JSON.stringify(message));
const home = process.env.RUNNER_DATA_DIR;
const args = process.argv.slice(2);
if (args.includes('acp')) {
  let promptId;
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === 'initialize' && (params.clientCapabilities.terminal || Object.values(params.clientCapabilities.fs).some(Boolean))) throw new Error('Unexpected tools');
    if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    if (method === 'session/new') {
      if (params.mcpServers.length) throw new Error('Memory must be disabled.');
      emit({ id, result: { sessionId: 'google-test', configOptions: [] } });
    }
    if (method === 'session/prompt') {
      const text = params.prompt[0].text;
      fs.writeFileSync(path.join(home, 'google-prompt'), text);
      if (args.includes('--dangerously-skip-permissions')) throw new Error('Unexpected unrestricted permissions');
      if (args[0] !== '--settings' || !args.includes('--include-default-customizations=false')) throw new Error('Missing picture restrictions');
      const { deny } = JSON.parse(args[1]).permissions;
      for (const action of ['read_file','write_file','command','unsandboxed','read_url','execute_url','mcp']) {
        if (!deny.includes(action + '(*)')) throw new Error('Missing denial for ' + action);
      }
      promptId = id;
      const ask = (id, title) => emit({ id, method: 'session/request_permission',
        params: { toolCall: { title }, options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }] } });
      ask('shell', 'terminal');
      ask('picture', 'generate_image');
    }
    if (id === 'shell' && result?.outcome?.outcome !== 'cancelled') throw new Error('Shell permission granted');
    if (id === 'picture') {
      if (result?.outcome?.optionId !== 'once') throw new Error('Wrong generator permission');
      emit({ method: 'session/update', params: { sessionId: 'google-test', update: {
        sessionUpdate: 'tool_call', title: 'generate_image', toolCallId: 'image', status: 'completed',
        content: [{ type: 'content', content: { type: 'image', data: fs.readFileSync(path.join(home, 'fixture.png'), 'base64') } }],
      } } });
      emit({ id: promptId, result: { stopReason: 'end_turn' } });
    }
  }
} else if (args.includes('app-server')) {
  fs.appendFileSync(path.join(home, 'checks'), 'x');
  const account = { type: process.env.PICTURE_AUTH || 'chatgpt' };
  const rateLimits = { secondary: { usedPercent: Number(process.env.PICTURE_USED || 20), windowDurationMins: 10080,
    resetsAt: Math.floor(Date.now() / 1000) + 120 * 3600 } };
  const responses = { initialize: {}, 'account/read': { account }, 'account/rateLimits/read': { rateLimits }, 'model/list': { data: [] } };
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    if (msg.id != null) emit({ id: msg.id, result: responses[msg.method] });
  }
} else if (args.includes('exec')) {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const frame = JSON.parse(text.slice(text.lastIndexOf('\n{')));
  const report = { frames: [frame], args, home: process.env.CODEX_HOME, key: Boolean(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) };
  fs.appendFileSync(path.join(home, 'sessions'), JSON.stringify(report) + '\n');
  const thread_id = randomUUID();
  emit({ type: 'thread.started', thread_id });
  emit({ type: 'turn.started' });
  const image = fs.readFileSync(path.join(home, 'fixture.png'));
  const { prompt, referenced_image_paths = [] } = frame;
  for (const file of referenced_image_paths) {
    if (!path.isAbsolute(file) || !fs.readFileSync(file).equals(image)) throw new Error('Bad reference');
  }
  const reply = (status, message, reset_at) => emit({ type: 'item.completed', item: {
    id: 'reply', type: 'agent_message', text: JSON.stringify({ status, message, reset_at }),
  } });
  if (prompt === 'refuse') reply('refused', 'Content refused.');
  else if (prompt === 'limit') reply('limit', 'Try again later.');
  else if (prompt === 'known limit') reply('limit', 'Try again later.', new Date(Date.now() + 1800000).toISOString());
  else if (prompt === 'far limit') reply('limit', 'Try again later.', '2099-01-01T00:00:00Z');
  else if (prompt === 'fail') reply('error', '429 rate limit in arbitrary text. ghp_ExampleTestOnly ' + 'x'.repeat(500));
  else if (prompt === 'diagnostic') {
    emit({ type: 'turn.failed', error: { message: 'A quoted 429 rate limit in an unrelated error.' } });
  } else if (prompt === 'runner limit' || prompt === 'runner unknown') {
    emit({ type: 'turn.failed', error: { message: "You've hit your usage limit",
      resets_at: prompt === 'runner limit' ? Date.now() + 120000 : undefined } });
  } else if (prompt !== 'missing') {
    if (prompt === 'wait' && !fs.existsSync(path.join(home, 'continue'))) await sleep(20000);
    if (prompt.startsWith('copy:')) image.writeUInt32BE(Number(prompt.slice(5)), 16);
    const dir = path.join(process.env.CODEX_HOME, 'generated_images', thread_id);
    fs.mkdirSync(dir, { recursive: true });
    const files = prompt === 'empty' ? 0 : prompt === 'multiple' ? 2 : 1;
    const calls = prompt === 'no call' ? 0 : prompt === 'extra call' ? 2 : 1;
    // The 0.179 JSONL protocol wraps an image_generation tool_call in Code Mode exec.
    const event = (type, item) => emit({ type: 'item.' + type, item });
    event('completed', { id: 'item_0', type: 'agent_message',
      text: 'I’ll call the image tool once with your prompt and settings.', phase: 'commentary' });
    const wrapper = { id: 'item_1', type: 'tool_call', tool: 'exec' };
    event('started', wrapper);
    for (let i = 0; i < calls; i++) {
      const item = { id: 'item_' + (i + 2), type: 'tool_call', tool: 'image_generation' };
      if (prompt === 'legacy' || prompt === 'legacy call') item.type = prompt === 'legacy' ? 'image_generation' : 'image_generation_call';
      if (prompt === 'wrong paths') item.arguments = { referenced_image_paths: ['/forbidden'] };
      event('started', item);
      if (!i) for (let n = 0; n < files; n++) fs.writeFileSync(path.join(dir, 'exec-' + randomUUID() + '.png'), prompt === 'bad' ? 'oops' : image);
      event('completed', item);
    }
    if (!calls) fs.writeFileSync(path.join(dir, 'unclaimed.png'), image);
    event('completed', wrapper);
    const ok = prompt === 'empty' ? { status: 'ok', saved_path: path.join(home, 'fixture.png') } : { status: 'ok' };
    event('completed', { id: 'item_3', type: 'agent_message', text: JSON.stringify(ok), phase: 'final_answer' });
  }
  if (!['runner limit', 'runner unknown', 'diagnostic'].includes(prompt)) emit({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 5 } });
}
