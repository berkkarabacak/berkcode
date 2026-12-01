import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { getSetting } from '../settings.js';
import { redact } from '../redact.js';
import { budgetPaused } from '../projects.js';
import { listOpenRouterModels, openRouterCompletion, openRouterGenerationCost, openRouterProblem, OPENROUTER_NO_KEY } from '../openrouterApi.js';
import { openRouterTools } from './openrouterTools.js';

const readSession = db.prepare('SELECT model, messages FROM openrouter_sessions WHERE project_id = ? AND session_id = ?');
const saveSession = db.prepare(`INSERT INTO openrouter_sessions(project_id, session_id, model, messages) VALUES (?, ?, ?, ?)
  ON CONFLICT(project_id) DO UPDATE SET session_id = excluded.session_id, model = excluded.model, messages = excluded.messages`);

async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, end.index);
      buffer = buffer.slice(end.index + end[0].length);
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (data === '[DONE]') return;
      if (data) yield JSON.parse(data);
    }
  }
}

function streamMessage() {
  const calls = new Map();
  const reasoning = new Map();
  let content = '';
  let finish;
  return {
    add(choice) {
      finish = choice.finish_reason ?? finish;
      const delta = choice.delta ?? {};
      content += delta.content ?? '';
      for (const call of delta.tool_calls ?? []) {
        const part = calls.get(call.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
        part.id = call.id || part.id;
        part.function.name += call.function?.name ?? '';
        part.function.arguments += call.function?.arguments ?? '';
        calls.set(call.index, part);
      }
      for (const detail of delta.reasoning_details ?? []) {
        const index = detail.index ?? detail.id ?? detail.type;
        const previous = reasoning.get(index) ?? {};
        const combined = { ...previous, ...detail };
        for (const field of ['text', 'summary', 'data', 'signature']) {
          if (typeof detail[field] === 'string') combined[field] = (previous[field] ?? '') + detail[field];
        }
        reasoning.set(index, combined);
      }
    },
    complete() {
      if (!finish || finish === 'error') throw new Error('OpenRouter stopped before finishing its reply. Try again.');
      if (finish === 'length') throw new Error('The OpenRouter reply was cut short. Try a smaller task or start a fresh chat.');
      if (finish === 'content_filter') throw new Error('OpenRouter blocked this reply.');
      const message = { role: 'assistant', content: content || null };
      if (calls.size) message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
      if (message.tool_calls?.some((call) => !call.id || !call.function.name) || (finish === 'tool_calls' && !calls.size)) {
        throw new Error('The OpenRouter model sent an incomplete tool call. Try another model in Setup.');
      }
      if (reasoning.size) message.reasoning_details = [...reasoning.values()];
      return message;
    },
  };
}

async function complete(key, body, signal, touch, recordCost) {
  let id;
  let cost = null;
  let started = false;
  try {
    const response = await openRouterCompletion(key, body, signal);
    started = true;
    const message = streamMessage();
    for await (const event of events(response.body)) {
      id = event.id ?? id;
      if (typeof event.usage?.cost === 'number' && Number.isFinite(event.usage.cost)) cost = event.usage.cost;
      if (event.error) throw new Error(openRouterProblem(Number(event.error.code), event.error.message));
      if (event.choices?.[0]) {
        touch();
        message.add(event.choices[0]);
      }
    }
    return message.complete();
  } finally {
    if (cost == null && id) cost = await openRouterGenerationCost(id, key);
    if (started) recordCost(cost);
  }
}

export async function runOpenRouterConversation({ ctx, projectId, runId, folder, limits, prompt, freshPrompt = prompt,
  resumeId, log, memoryWritten, systemAppend, onTurnEnd, onCost }) {
  const out = { sessionId: null, resumed: Boolean(resumeId), outcomes: [], summary: null, turns: 0,
    error: null, fatal: false, costTotal: null, model: limits.model, monthlyLimit: false };
  const key = getSetting('openrouter_key');
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.abort.signal, stop.signal]);
  ctx.conversation = { interrupt: () => stop.abort() };
  if (ctx.stopReason) stop.abort();
  const safe = (value) => redact(key ? value.replaceAll(key, '[REDACTED]') : value);
  const recordCost = (cost) => {
    if (cost == null) {
      log('warning', 'OpenRouter did not report the cost of one request. The total may be incomplete.');
      return;
    }
    out.costTotal = (out.costTotal ?? 0) + cost;
    onCost(out.costTotal, cost);
  };

  try {
    if (!key) throw new Error(OPENROUTER_NO_KEY);
    const catalog = await listOpenRouterModels().catch((error) => {
      if (!limits.model) throw error;
      return null;
    });
    signal.throwIfAborted();
    out.model ||= catalog?.default_model;
    if (!out.model || (catalog && !catalog.models.some((m) => m.id === out.model))) {
      throw new Error('This OpenRouter model is unavailable for tool calls. Choose a tool-capable model in Setup.');
    }

    const saved = resumeId && readSession.get(projectId, resumeId);
    out.resumed = Boolean(saved && saved.model === out.model);
    const history = out.resumed ? JSON.parse(saved.messages) : [];
    if (resumeId && !out.resumed) log('warning', 'The previous OpenRouter session could not be continued. Starting a fresh session with the project memory.');
    const sessionId = out.resumed ? resumeId : randomUUID();
    const tools = openRouterTools({ projectId, runId, folder, signal, log, memoryWritten, safe });
    const system = { role: 'system', content: `You are a coding agent. Use the supplied tools to inspect and change the project.\n\n${systemAppend}` };
    const persist = () => {
      saveSession.run(projectId, sessionId, out.model, JSON.stringify(history));
      out.sessionId = sessionId;
    };
    const budgetReached = () => {
      out.monthlyLimit = budgetPaused('openrouter');
      return out.monthlyLimit || (limits.budgetUsd != null && out.costTotal >= limits.budgetUsd);
    };
    log('system', `OpenRouter model ${out.model}`);

    let next = { text: out.resumed ? prompt : freshPrompt, limited: true };
    while (next && !signal.aborted) {
      let steps = 0;
      history.push({ role: 'user', content: safe(next.text) });
      while (!signal.aborted) {
        if (budgetReached()) {
          out.outcomes.push('max_budget');
          return out;
        }
        const reply = await complete(key, {
          model: out.model, messages: [system, ...history], tools: tools.definitions, stream: true,
          provider: { require_parameters: true },
        }, signal, () => ctx.touch?.(), recordCost);
        signal.throwIfAborted();
        const message = JSON.parse(JSON.stringify(reply, (_, value) => typeof value === 'string' ? safe(value) : value));
        if (message.content?.trim()) log('assistant', message.content);
        if (!message.tool_calls?.length) {
          history.push(message);
          persist();
          out.outcomes.push('success');
          out.summary ??= message.content;
          log('result', `Finished · ${out.turns} steps${out.costTotal == null ? '' : ` · $${out.costTotal.toFixed(6)}`}`);
          break;
        }

        history.push(message);
        const hitBudget = budgetReached();
        let hitStepLimit = false;
        for (const call of message.tool_calls) {
          if (signal.aborted || hitBudget || (next.limited && limits.maxTurns != null && steps >= limits.maxTurns)) {
            hitStepLimit ||= !signal.aborted && !hitBudget;
            const content = signal.aborted ? 'Session stopped.' : hitBudget ? 'Budget limit reached.' : 'Step limit reached.';
            history.push({ role: 'tool', tool_call_id: call.id, content });
          } else {
            steps++;
            out.turns++;
            history.push(await tools.execute(call));
          }
        }
        persist();
        if (hitBudget) {
          out.outcomes.push('max_budget');
          return out;
        }
        if (hitStepLimit) {
          out.outcomes.push('max_turns');
          return out;
        }
      }
      if (signal.aborted) break;
      if (budgetReached()) {
        out.outcomes.push('max_budget');
        break;
      }
      next = onTurnEnd();
      if (typeof next === 'string') next = { text: next, limited: true };
    }
  } catch (error) {
    if (!signal.aborted) {
      out.outcomes.push('error');
      out.error = error instanceof SyntaxError ? 'OpenRouter sent a reply the app could not read. Try again.' : safe(error.message);
      out.fatal = true;
    }
  } finally {
    if (signal.aborted) out.outcomes.push('cancelled');
    ctx.conversation = null;
  }
  return out;
}
