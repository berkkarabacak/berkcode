// A local Codex protocol fixture. No network, accounts or picture calls.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const emit = message => console.log(JSON.stringify(message));
const home = process.env.RUNNER_DATA_DIR;
const args = process.argv.slice(2);
if (args.includes('acp')) {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    if (method === 'session/new') {
      if (params.mcpServers.length) throw new Error('Memory must be disabled.');
      emit({ id, result: { sessionId: 'google-test', configOptions: [] } });
    }
    if (method === 'session/prompt') {
      const text = params.prompt[0].text;
      fs.writeFileSync(path.join(home, 'google-prompt'), text);
      const frames = JSON.parse(text.slice(text.lastIndexOf('\n[')));
      for (const f of frames) fs.copyFileSync(path.join(home, 'fixture.png'), path.join('out', f.frame_id + '.png'));
      emit({ id, result: { stopReason: 'end_turn' } });
    }
  }
} else if (args.includes('app-server')) {
  const account = { type: process.env.PICTURE_AUTH || 'chatgpt' };
  const rateLimits = { secondary: { usedPercent: Number(process.env.PICTURE_USED || 20), windowDurationMins: 10080,
    resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
  const responses = { initialize: {}, 'account/read': { account }, 'account/rateLimits/read': { rateLimits }, 'model/list': { data: [] } };
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    if (msg.id != null) emit({ id: msg.id, result: responses[msg.method] });
  }
} else if (args.includes('exec')) {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const frames = JSON.parse(text.slice(text.lastIndexOf('\n[')));
  const report = { frames, args, home: process.env.CODEX_HOME, key: Boolean(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) };
  fs.appendFileSync(path.join(home, 'sessions'), JSON.stringify(report) + '\n');
  emit({ type: 'thread.started', thread_id: 'picture-test' });
  emit({ type: 'turn.started' });
  const image = fs.readFileSync(path.join(home, 'fixture.png'));
  let limited = false;
  for (const { frame_id, prompt, referenced_image_paths = [] } of frames) {
    const out = path.join('out', frame_id + '.');
    for (const file of referenced_image_paths) {
      if (!path.isAbsolute(file) || !fs.readFileSync(file).equals(image)) throw new Error('Bad reference');
    }
    if (prompt === 'refuse') fs.writeFileSync(out + 'refused.txt', 'Content refused.');
    else if (prompt === 'limit') {
      fs.writeFileSync(out + 'limit.txt', 'Rate limit. Try again in 30 minutes.');
      break;
    } else if (prompt === 'runner limit') {
      emit({ type: 'turn.failed', error: { message: "You've hit your usage limit", resets_at: Date.now() + 120000 } });
      limited = true;
      break;
    } else if (prompt === 'bad') fs.writeFileSync(out + 'png', 'oops');
    else if (prompt === 'missing') continue;
    else if (prompt === 'reported') {
      const dir = path.join(process.env.CODEX_HOME, 'generated_images');
      fs.mkdirSync(dir, { recursive: true });
      const saved_path = path.join(dir, 'saved.png');
      fs.writeFileSync(saved_path, image);
      emit({ type: 'item.completed', item: { id: '1', type: 'image_generation', saved_path } });
    } else {
      if (prompt === 'wait' && !fs.existsSync(path.join(home, 'continue'))) await sleep(20000);
      fs.writeFileSync(out + 'png', image);
    }
  }
  if (!limited) emit({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 5 } });
}
