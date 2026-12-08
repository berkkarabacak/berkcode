import { $, api, esc } from './util.js';

const REALTIME_CALLS = 'https://api.openai.com/v1/realtime/calls';
const STOP_WORDS = /^(?:stop|stop listening|that's all|thats all|dur|bu kadar)[.!…\s]*$/i;
/** A conversation with nothing said, typed or answered for this long ends by itself, so open minutes are not wasted. */
export const QUIET_MS = 90_000;
const uid = () => globalThis.crypto?.randomUUID?.() ?? `voice-${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function voiceEntryHtml(entry) {
  if (entry.card) {
    const card = entry.card;
    return `<article class="voice-card ${esc(card.status ?? 'proposed')}" data-change-id="${esc(card.id ?? '')}">
      <strong>${esc(card.title ?? 'Proposed change')}</strong><p>${esc(card.summary)}</p>
      ${card.status === 'applied' ? '<span class="voice-card-state">Applied · you can ask to undo it</span>' : ''}
    </article>`;
  }
  const link = entry.link ? `<a class="voice-link" href="${esc(entry.link.href)}">${esc(entry.link.label)}</a>` : '';
  return `<div class="voice-entry ${esc(entry.role ?? 'assistant')}" data-entry-id="${esc(entry.id ?? '')}">
    <span class="voice-speaker">${entry.role === 'user' ? 'You' : 'Assistant'}</span>
    <p>${esc(entry.text ?? '')}</p>${link}
  </div>`;
}

export function renderVoiceEntries(entries) {
  return entries.map(voiceEntryHtml).join('');
}

export function realtimeEvent(event) {
  if (!event || typeof event.type !== 'string') return null;
  if (event.type === 'conversation.item.input_audio_transcription.delta') return { kind: 'caption', role: 'user', id: event.item_id, text: event.delta ?? '', append: true };
  if (event.type === 'conversation.item.input_audio_transcription.completed') return { kind: 'caption', role: 'user', id: event.item_id, text: event.transcript ?? '', append: false, complete: true };
  if (event.type === 'response.output_audio_transcript.delta' || event.type === 'response.output_text.delta') {
    return { kind: 'caption', role: 'assistant', id: event.item_id ?? event.response_id, text: event.delta ?? '', append: true };
  }
  if (event.type === 'response.output_audio_transcript.done' || event.type === 'response.output_text.done') {
    return { kind: 'caption', role: 'assistant', id: event.item_id ?? event.response_id, text: event.transcript ?? event.text ?? '', append: false };
  }
  if (event.type === 'response.function_call_arguments.done') return { kind: 'tool', call: event };
  if (event.type === 'response.done') return { kind: 'response', response: event.response ?? {} };
  if (event.type === 'error' || event.type === 'response.error') return { kind: 'error', message: event.error?.message ?? event.message ?? 'The assistant connection failed.' };
  return null;
}

function text(value) {
  return String(value ?? '').trim();
}

export class VoiceAssistant {
  constructor(root = document, { onChange = async () => {}, onNavigate = null } = {}) {
    this.root = root;
    this.mic = $('#voice-mic', root);
    this.panel = $('#voice-panel', root);
    this.log = $('#voice-messages', root);
    this.empty = $('#voice-empty', root);
    this.stateLabel = $('#voice-state', root);
    this.input = $('#voice-input', root);
    this.entries = [];
    this.sessionId = uid();
    this.active = false;
    this.starting = false;
    this.connected = false;
    this.onChange = onChange;
    this.onNavigate = onNavigate;
    this.calls = new Set();
    this.mic.addEventListener('click', () => this.toggle());
    $('#voice-close', root).addEventListener('click', () => this.close());
    $('#voice-form', root).addEventListener('submit', (event) => {
      event.preventDefault();
      this.sendText(this.input.value).catch((error) => this.fail(error));
    });
    globalThis.addEventListener?.('pagehide', () => this.stop({ record: true, keepalive: true }));
  }

  show(open = true) {
    this.panel.hidden = !open;
    this.mic.setAttribute('aria-expanded', String(open));
    if (open && !this.entries.length) this.status('Ready');
  }

  /** Closing the panel also ends the conversation: the microphone never keeps listening behind a closed panel. */
  close() {
    if (this.active || this.starting) this.stop().catch(() => {});
    this.show(false);
  }

  /** Something was said, typed or answered: restart the quiet timer of an open conversation. */
  heard() {
    clearTimeout(this.quietTimer);
    if (!this.active) return;
    this.quietTimer = setTimeout(() => {
      if (!this.active) return;
      this.add('assistant', 'I stopped after 1½ minutes of quiet. Tap the microphone or type to start again.');
      this.stop().catch(() => {});
    }, QUIET_MS);
  }

  status(message) {
    this.stateLabel.textContent = message;
    this.stateLabel.title = message;
  }

  add(role, value, options = {}) {
    const entry = { id: options.id ?? uid(), role, text: value, ...options };
    this.entries.push(entry);
    if (this.entries.length > 100) this.entries.splice(0, this.entries.length - 100);
    this.draw();
    return entry;
  }

  caption(role, id, value, append) {
    let entry = this.entries.find((item) => item.id === id && item.role === role && !item.card);
    if (!entry) {
      entry = { id, role, text: '' };
      this.entries.push(entry);
    }
    entry.text = append ? entry.text + value : value;
    this.draw();
  }

  draw() {
    this.log.innerHTML = renderVoiceEntries(this.entries);
    this.empty.hidden = this.entries.length > 0;
    this.log.scrollTop = this.log.scrollHeight;
  }

  fail(error) {
    this.add('assistant', text(error?.message) || 'The assistant could not do that. Try again.');
    this.status('Needs attention');
  }

  availability(status) {
    const reason = status.reason ?? '';
    this.mic.title = reason || (this.active ? 'Stop the voice assistant' : 'Talk to the assistant');
    this.mic.dataset.availability = status.available ? 'ready' : 'unavailable';
    this.input.placeholder = status.has_key ? 'Type to the assistant…' : 'Add an OpenAI API key in Settings first';
    if (!status.available && reason) {
      this.add('assistant', reason, status.has_key ? {} : { link: { href: '#/settings/openai/api-key', label: 'Open OpenAI API settings' } });
      this.status(status.has_key ? 'Voice unavailable' : 'OpenAI key needed');
    }
    return status.available;
  }

  async toggle() {
    if (this.active || this.starting) return this.stop();
    this.show(true);
    try {
      const status = await api('GET', '/api/voice/status');
      if (!this.availability(status)) return;
      await this.start(true, status);
    } catch (error) {
      this.fail(error);
      await this.stop({ record: false });
    }
  }

  async start(withMicrophone, status = null) {
    if (this.active || this.starting) return;
    const attempt = (this.attempt ?? 0) + 1;
    this.attempt = attempt;
    this.starting = true;
    this.connected = false;
    this.calls.clear();
    this.status(withMicrophone ? 'Connecting…' : 'Starting text conversation…');
    this.mic.classList.add('connecting');
    this.mic.setAttribute('aria-label', 'Connecting to the voice assistant');
    try {
      if (!globalThis.RTCPeerConnection) throw new Error('This browser does not support the voice assistant. Try a current version of Chrome, Edge, Firefox or Safari.');
      this.stream = withMicrophone ? await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }) : null;
      if (attempt !== this.attempt) {
        for (const track of this.stream?.getTracks() ?? []) track.stop();
        return;
      }
      const session = await api('POST', '/api/voice/session', { session_id: this.sessionId });
      if (attempt !== this.attempt) return;
      this.peer = new RTCPeerConnection();
      this.audio = new Audio();
      this.audio.autoplay = true;
      this.peer.ontrack = (event) => { this.audio.srcObject = event.streams[0]; };
      if (this.stream) for (const track of this.stream.getTracks()) this.peer.addTrack(track, this.stream);
      else this.peer.addTransceiver('audio', { direction: 'recvonly' });
      this.channel = this.peer.createDataChannel('oai-events');
      this.channel.addEventListener('open', () => {
        this.connected = true;
        this.status(withMicrophone ? 'Listening' : 'Ready to type');
        this.flushText();
      });
      this.channel.addEventListener('message', (event) => this.onMessage(event));
      this.channel.addEventListener('close', () => {
        if (this.active) this.stop();
      });
      this.channel.addEventListener('error', () => this.fail(new Error('The assistant data connection failed.')));
      const offer = await this.peer.createOffer();
      await this.peer.setLocalDescription(offer);
      const answer = await fetch(REALTIME_CALLS, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.ephemeral_token}`, 'Content-Type': 'application/sdp' },
        body: offer.sdp,
      });
      if (attempt !== this.attempt) return;
      if (!answer.ok) throw new Error('OpenAI could not connect the assistant. Check the saved key and try again.');
      await this.peer.setRemoteDescription({ type: 'answer', sdp: await answer.text() });
      if (attempt !== this.attempt) return;
      this.active = true;
      this.mic.classList.add('listening');
      this.mic.setAttribute('aria-label', 'Stop voice assistant');
      this.mic.title = 'Stop the voice assistant';
      const remaining = status?.remaining_seconds ?? (await api('GET', '/api/voice/status')).remaining_seconds;
      this.limitTimer = setTimeout(() => {
        this.add('assistant', 'Today’s voice minutes are used up. You can change the daily limit under Settings → OpenAI API.');
        this.stop();
      }, Math.max(1, remaining) * 1000);
      this.heard();
    } finally {
      if (attempt === this.attempt) {
        this.starting = false;
        this.mic.classList.remove('connecting');
      }
    }
  }

  flushText() {
    if (this.pendingText) {
      const message = this.pendingText;
      this.pendingText = null;
      this.sendEvent({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] } });
      this.sendEvent({ type: 'response.create' });
    }
  }

  async sendText(value) {
    const message = text(value);
    if (!message) return;
    this.show(true);
    const status = await api('GET', '/api/voice/status');
    if (!this.availability(status)) return;
    this.input.value = '';
    this.add('user', message);
    if (!this.active) {
      try { await this.start(false, status); }
      catch (error) {
        await this.stop({ record: false });
        throw error;
      }
    }
    if (!this.active) return;
    if (!this.connected) {
      this.pendingText = message;
      return;
    }
    this.sendEvent({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] } });
    this.sendEvent({ type: 'response.create' });
    this.heard();
  }

  sendEvent(event) {
    if (this.channel?.readyState !== 'open') throw new Error('The assistant is not connected yet. Try again in a moment.');
    this.channel.send(JSON.stringify(event));
  }

  async onMessage(message) {
    let event;
    try { event = JSON.parse(message.data); } catch { return; }
    this.heard();
    const action = realtimeEvent(event);
    if (!action) return;
    try {
      if (action.kind === 'caption') {
        this.caption(action.role, action.id ?? uid(), action.text, action.append);
        if (action.role === 'user' && action.complete && STOP_WORDS.test(text(action.text))) await this.stop();
      } else if (action.kind === 'tool') {
        await this.runTool(action.call);
      } else if (action.kind === 'response') {
        for (const item of action.response.output ?? []) {
          if (item.type === 'function_call' && !this.calls.has(item.call_id)) await this.runTool(item);
        }
        const result = await api('POST', '/api/voice/usage', {
          session_id: this.sessionId, response_id: action.response.id, usage: action.response.usage,
        });
        if (!result.available && result.reason) {
          this.add('assistant', result.reason);
          await this.stop();
        }
      } else if (action.kind === 'error') {
        this.fail(new Error(action.message));
      }
    } catch (error) {
      this.fail(error);
    }
  }

  async runTool(call) {
    if (!call?.call_id || this.calls.has(call.call_id)) return;
    this.calls.add(call.call_id);
    this.status('Working…');
    let output;
    try {
      let args;
      try { args = JSON.parse(call.arguments ?? '{}'); } catch { throw new Error('The assistant sent invalid tool arguments. Ask it to try again.'); }
      const response = await api('POST', '/api/voice/tool', {
        name: call.name, arguments: args, session_id: this.sessionId,
        context: { appearance: globalThis.appTheme?.get() ?? 'system' },
      });
      output = response.result;
      if (output.card) this.add('assistant', '', { card: output.card });
      await this.applyUi(output);
    } catch (error) {
      output = { error: error.message };
    }
    this.sendEvent({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) } });
    this.sendEvent({ type: 'response.create' });
    this.status(this.stream ? 'Listening' : 'Ready to type');
  }

  async applyUi(result) {
    if (result.navigate) this.navigate(result.navigate);
    for (const action of result.ui ?? []) {
      if (action.appearance) globalThis.appTheme?.set(action.appearance);
      if (action.navigate) this.navigate(action.navigate);
    }
    if (result.applied || result.undone) await this.onChange(result);
  }

  navigate(hash) {
    if (this.onNavigate) this.onNavigate(hash);
    else if (location.hash === hash) globalThis.dispatchEvent?.(new HashChangeEvent('hashchange'));
    else location.hash = hash;
  }

  async stop({ record = true, keepalive = false } = {}) {
    this.attempt = (this.attempt ?? 0) + 1;
    const shouldRecord = record && this.connected;
    clearTimeout(this.limitTimer);
    clearTimeout(this.quietTimer);
    this.active = false;
    this.starting = false;
    this.connected = false;
    this.mic.classList.remove('listening', 'connecting');
    this.mic.setAttribute('aria-label', 'Start voice assistant');
    this.mic.title = 'Talk to the assistant';
    this.status('Ready');
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    try { this.channel?.close(); } catch {}
    try { this.peer?.close(); } catch {}
    this.channel = null;
    this.peer = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    if (shouldRecord) {
      const body = JSON.stringify({ session_id: this.sessionId, done: true });
      try {
        await fetch('/api/voice/usage', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive,
        });
      } catch {}
    }
  }
}

export function mountVoiceAssistant(options) {
  return new VoiceAssistant(document, options);
}
