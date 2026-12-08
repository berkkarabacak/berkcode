import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { QUIET_MS, VoiceAssistant, realtimeEvent, renderVoiceEntries, voiceEntryHtml } from '../public/js/voice.js';

const index = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const browserSource = fs.readFileSync(new URL('../public/js/voice.js', import.meta.url), 'utf8');
const styles = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

test('the shared app header has the microphone and every route gets the same compact assistant panel', () => {
  assert.match(index, /id="voice-mic"/);
  assert.match(index, /aria-label="Start voice assistant"/);
  assert.match(index, /aria-controls="voice-panel"/);
  assert.match(index, /data-icon="mic"/);
  assert.ok(index.indexOf('</main>') < index.indexOf('id="voice-mic"'), 'the mobile Settings index cannot hide the shared controls');
  assert.match(styles, /\.voice-mic \{ position: fixed;[^}]*right: 14px/);
  assert.match(index, /<section class="voice-panel" id="voice-panel" aria-label="Voice assistant" hidden>/);
  assert.match(index, /id="voice-messages" role="log" aria-live="polite"/);
  assert.match(index, /<form class="voice-form" id="voice-form">/);
  assert.match(index, /for="voice-input"/);
  assert.match(index, /id="voice-send" type="submit"/);
  assert.ok(index.indexOf('id="project-header"') < index.indexOf('id="voice-mic"'), 'the microphone is part of the shared shell');
});

test('captions and proposed, applied and undone cards render safely with links only where intended', () => {
  const html = renderVoiceEntries([
    { id: 'one', role: 'user', text: 'Zor işler <Gemini> olsun' },
    { id: 'two', role: 'assistant', text: 'Hard tasks will use Antigravity.' },
    { card: { id: 'change_1', title: 'Proposed change', summary: 'Hard tasks: ChatGPT gpt-6.2-sol → Antigravity gemini-4-hydrogen', status: 'proposed' } },
    { card: { id: 'change_2', title: 'Change applied', summary: 'Done', status: 'applied' } },
    { role: 'assistant', text: 'Add your OpenAI API key under Settings → OpenAI API to talk to the assistant.', link: { href: '#/settings/openai/api-key', label: 'Open OpenAI API settings' } },
  ]);
  assert.match(html, /Zor işler &lt;Gemini&gt; olsun/);
  assert.match(html, /Hard tasks: ChatGPT gpt-6\.2-sol → Antigravity gemini-4-hydrogen/);
  assert.match(html, /data-change-id="change_1"/);
  assert.match(html, /class="voice-card applied"/);
  assert.match(html, /Applied · you can ask to undo it/);
  assert.match(html, /href="#\/settings\/openai\/api-key"/);
  assert.doesNotMatch(voiceEntryHtml({ role: 'assistant', text: '<img src=x onerror=alert(1)>' }), /<img/);
});

test('Realtime events become live user and assistant captions, tool calls, usage and errors', () => {
  assert.deepEqual(realtimeEvent({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item1', delta: 'Set ' }), {
    kind: 'caption', role: 'user', id: 'item1', text: 'Set ', append: true,
  });
  assert.deepEqual(realtimeEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item1', transcript: 'Set hard to Gemini' }), {
    kind: 'caption', role: 'user', id: 'item1', text: 'Set hard to Gemini', append: false, complete: true,
  });
  assert.equal(realtimeEvent({ type: 'response.output_audio_transcript.delta', item_id: 'item2', delta: 'Sure' }).role, 'assistant');
  assert.equal(realtimeEvent({ type: 'response.output_text.delta', item_id: 'item3', delta: 'Sure' }).kind, 'caption');
  const call = { type: 'response.function_call_arguments.done', call_id: 'call1', name: 'get_status', arguments: '{}' };
  assert.deepEqual(realtimeEvent(call), { kind: 'tool', call });
  const response = { id: 'response1', usage: { input_tokens: 20 }, output: [] };
  assert.deepEqual(realtimeEvent({ type: 'response.done', response }), { kind: 'response', response });
  assert.equal(realtimeEvent({ type: 'error', error: { message: 'Try again' } }).message, 'Try again');
  assert.equal(realtimeEvent({ type: 'session.created' }), null);
});

test('a function call is forwarded once, its card and navigation are shown, and output resumes the response', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ result: {
      card: { id: 'change_1', title: 'Change applied', summary: 'Hard tasks now use Antigravity.', status: 'applied' },
      applied: true, ui: [{ appearance: 'dark' }, { navigate: '#/settings/task-levels' }],
    } });
  });
  const sent = [];
  const cards = [];
  const changes = [];
  const pages = [];
  const appearances = [];
  globalThis.appTheme = { get: () => 'light', set: (value) => appearances.push(value) };
  t.after(() => { delete globalThis.appTheme; });
  const assistant = Object.create(VoiceAssistant.prototype);
  Object.assign(assistant, {
    sessionId: 'session-fixture', calls: new Set(), stream: null,
    channel: { readyState: 'open', send: (data) => sent.push(JSON.parse(data)) },
    status() {}, add(role, text, options) { if (options.card) cards.push(options.card); },
    onChange: async (result) => changes.push(result), onNavigate: (hash) => pages.push(hash),
  });
  const call = { call_id: 'call1', name: 'apply_change', arguments: '{"change_id":"change_1"}' };
  await assistant.runTool(call);
  await assistant.runTool(call);
  assert.equal(requests.length, 1, 'a response.done copy of the same call is not run twice');
  assert.deepEqual(requests[0], {
    url: '/api/voice/tool',
    body: { name: 'apply_change', arguments: { change_id: 'change_1' }, session_id: 'session-fixture', context: { appearance: 'light' } },
  });
  assert.equal(cards.length, 1);
  assert.deepEqual(appearances, ['dark']);
  assert.deepEqual(pages, ['#/settings/task-levels']);
  assert.equal(changes.length, 1);
  assert.deepEqual(sent.map(({ type }) => type), ['conversation.item.create', 'response.create']);
  assert.equal(sent[0].item.type, 'function_call_output');
  assert.equal(sent[0].item.call_id, 'call1');
  assert.equal(JSON.parse(sent[0].item.output).applied, true);
});

test('saying stop ends the conversation after its caption arrives', async () => {
  const assistant = Object.create(VoiceAssistant.prototype);
  const captions = [];
  let stopped = 0;
  assistant.caption = (...args) => captions.push(args);
  assistant.stop = async () => { stopped++; };
  await assistant.onMessage({ data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'last', transcript: "That's all." }) });
  assert.equal(captions.length, 1);
  assert.equal(stopped, 1);
  await assistant.onMessage({ data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'yes', transcript: 'Yes, do it.' }) });
  assert.equal(stopped, 1, 'a confirmation is never treated as stop');
});

test('closing the panel ends an open conversation, and a quiet one ends by itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const notes = [];
  let stopped = 0;
  const assistant = Object.create(VoiceAssistant.prototype);
  Object.assign(assistant, {
    active: true, starting: false,
    panel: { hidden: false }, mic: { setAttribute() {} },
    add: (role, text) => notes.push(text),
    stop: async () => { stopped++; assistant.active = false; },
  });
  assistant.close();
  assert.equal(stopped, 1, 'the X button stops the microphone, not only the panel');
  assert.equal(assistant.panel.hidden, true);
  assistant.close();
  assert.equal(stopped, 1, 'closing again does nothing more');

  assistant.active = true;
  assistant.heard();
  t.mock.timers.tick(QUIET_MS - 1000);
  assistant.heard();
  t.mock.timers.tick(QUIET_MS - 1000);
  assert.equal(stopped, 1, 'speech or text restarts the quiet timer');
  t.mock.timers.tick(1000);
  assert.equal(stopped, 2);
  assert.match(notes.at(-1), /1½ minutes of quiet/);
  assert.equal(QUIET_MS, 90_000);
});

test('WebRTC sends the SDP offer with only the ephemeral token and accepts the answer', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    if (url === '/api/voice/session') return Response.json({ ephemeral_token: 'ephemeral-test', expires_at: 123 });
    if (url === 'https://api.openai.com/v1/realtime/calls') return new Response('sdp-answer', { status: 200 });
    throw new Error(`Unexpected request: ${url}`);
  });
  const listeners = {};
  const channel = { addEventListener: (type, listener) => { listeners[type] = listener; }, readyState: 'open', close() {} };
  let remote;
  class Peer {
    addTransceiver(kind, options) { this.transceiver = { kind, options }; }
    createDataChannel(name) { this.channelName = name; return channel; }
    async createOffer() { return { type: 'offer', sdp: 'sdp-offer' }; }
    async setLocalDescription(offer) { this.local = offer; }
    async setRemoteDescription(answer) { remote = answer; }
    close() {}
  }
  class FakeAudio { pause() {} }
  globalThis.RTCPeerConnection = Peer;
  globalThis.Audio = FakeAudio;
  t.after(() => { delete globalThis.RTCPeerConnection; delete globalThis.Audio; });
  const classes = [];
  const assistant = Object.create(VoiceAssistant.prototype);
  Object.assign(assistant, {
    active: false, starting: false, connected: false, sessionId: 'fixture', calls: new Set(),
    mic: { classList: { add: (...names) => classes.push(...names), remove() {} }, setAttribute() {}, title: '' },
    status() {}, flushText() {}, onMessage() {},
  });
  await assistant.start(false, { remaining_seconds: 30 });
  assert.equal(assistant.active, true);
  assert.deepEqual(remote, { type: 'answer', sdp: 'sdp-answer' });
  assert.deepEqual(assistant.peer.transceiver, { kind: 'audio', options: { direction: 'recvonly' } });
  assert.equal(assistant.peer.channelName, 'oai-events');
  assert.equal(assistant.peer.local.sdp, 'sdp-offer');
  const sessionRequest = requests.find(({ url }) => url === '/api/voice/session');
  assert.deepEqual(JSON.parse(sessionRequest.options.body), { session_id: 'fixture' });
  const sdp = requests.find(({ url }) => url === 'https://api.openai.com/v1/realtime/calls');
  assert.equal(sdp.options.body, 'sdp-offer');
  assert.equal(sdp.options.headers.Authorization, 'Bearer ephemeral-test');
  assert.equal(sdp.options.headers['Content-Type'], 'application/sdp');
  assert.equal(JSON.stringify(requests).includes('openai_key'), false);
  await assistant.stop({ record: false });
  assert.equal(assistant.active, false);
});

test('the browser bundle contains no saved API key and uses only the ephemeral token for WebRTC', () => {
  assert.equal(browserSource.includes('sk-voice-fixture-only'), false);
  assert.doesNotMatch(browserSource, /openai_key/);
  assert.match(browserSource, /Bearer \$\{session\.ephemeral_token\}/);
  assert.match(browserSource, /https:\/\/api\.openai\.com\/v1\/realtime\/calls/);
  assert.match(browserSource, /type: 'function_call_output'/);
  assert.match(browserSource, /type: 'response\.create'/);
});
