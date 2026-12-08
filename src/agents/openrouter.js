import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { db, transaction } from '../db.js';
import { getSetting } from '../settings.js';
import { redact } from '../redact.js';
import { budgetPaused } from '../projects.js';
import {
  listOpenRouterModels, openRouterCompletion, openRouterConnectionError, openRouterGenerationCost, openRouterResponseError,
  OPENROUTER_CONTEXT_LIMIT, OPENROUTER_NO_KEY,
} from '../openrouterApi.js';
import { openRouterTools } from './openrouterTools.js';
import { NO_STEPS, addUsage } from '../activity.js';

// feat/activity-log: one request's token counts, from OpenRouter's usage chunk.
const openRouterUsage = (usage) => ({
  input: usage.prompt_tokens,
  output: usage.completion_tokens,
  reasoning: usage.completion_tokens_details?.reasoning_tokens,
  cached: usage.prompt_tokens_details?.cached_tokens,
});

const readSession = db.prepare('SELECT model, messages FROM openrouter_sessions WHERE project_id = ? AND session_id = ?');
const saveSession = db.prepare(`INSERT INTO openrouter_sessions(project_id, session_id, model, messages) VALUES (?, ?, ?, ?)
  ON CONFLICT(project_id) DO UPDATE SET session_id = excluded.session_id, model = excluded.model, messages = excluded.messages`);
const DEFAULT_CONTEXT = 32_768;
const RECENT_TOOL_OUTPUTS = 3;
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 10_000;

// Each provider has its own tokenizer. UTF-8 bytes give a rough estimate for text, code and tool schemas.
const estimateTokens = (value) => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3) + 4;

function fitHistory(history, fixedTokens, limit) {
  let tokens = fixedTokens + history.reduce((sum, message) => sum + estimateTokens(message), 0);
  if (tokens <= limit) return true;
  const toolOutputs = history.filter((message) => message.role === 'tool');
  for (const message of toolOutputs.slice(0, -RECENT_TOOL_OUTPUTS)) {
    if (/^\[older output removed: \d+ characters\]$/.test(message.content)) continue;
    const note = `[older output removed: ${message.content.length} characters]`;
    if (Buffer.byteLength(note) >= Buffer.byteLength(message.content)) continue;
    const before = estimateTokens(message);
    message.content = note;
    tokens -= before - estimateTokens(message);
    if (tokens <= limit) return true;
  }
  return false;
}

function retryWait(retryAfter, retry) {
  const header = retryAfter?.trim();
  const requested = header && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Math.min(MAX_RETRY_WAIT_MS, Math.max(250 * 2 ** retry, requested || 0));
}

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
    get finished() { return Boolean(finish); },
    complete() {
      if (!finish || finish === 'error') throw openRouterConnectionError();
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
  let usage = null;
  let started = false;
  try {
    const response = await openRouterCompletion(key, body, signal);
    started = true;
    const message = streamMessage();
    try {
      // OpenRouter sends usage automatically. It can arrive in a separate chunk after the finish reason.
      for await (const event of events(response.body)) {
        id = event.id ?? id;
        if (typeof event.usage?.cost === 'number' && Number.isFinite(event.usage.cost)) cost = event.usage.cost;
        if (event.usage) usage = event.usage;
        if (event.error) throw openRouterResponseError(Number(event.error.code), event.error, response.headers.get('retry-after'));
        if (event.choices?.[0]) {
          touch();
          message.add(event.choices[0]);
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      // A broken stream after a finished reply may only be missing its usage chunk.
      if (!message.finished) throw openRouterConnectionError();
    }
    return message.complete();
  } finally {
    if (cost == null && id) cost = await openRouterGenerationCost(id, key);
    if (started) recordCost(cost, usage);
  }
}

async function completeWithRetry({ key, body, signal, touch, log, recordCost, budgetReached }) {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    if (budgetReached()) return null;
    try {
      return await complete(key, body, signal, touch, recordCost);
    } catch (error) {
      signal.throwIfAborted();
      if (!error.retryable || retry >= MAX_RETRIES) throw error;
      if (budgetReached()) return null;
      const wait = retryWait(error.retryAfter, retry);
      log('warning', `OpenRouter could not finish this request. Retrying in ${Math.ceil(wait / 100) / 10}s (${retry + 1} of ${MAX_RETRIES}).`);
      await delay(wait, undefined, { signal });
    }
  }
}

/** feat/agent-stand-in: 'credit' (402), 'auth' (401, 403), 'model' (a model or tool-call problem) or 'other'. */
export function openRouterErrorKind(error) {
  if (error?.status === 402) return 'credit';
  if (error?.status === 401 || error?.status === 403) return 'auth';
  if (error?.status === 404 || /tool.capable model|model is (?:no longer|un)available/i.test(error?.message ?? '')) return 'model';
  return 'other';
}

export async function runOpenRouterConversation({ ctx, projectId, runId, folder, limits, prompt, freshPrompt = prompt,
  freshPromptForTurn, resumeId, log, memoryWritten, systemAppend, onTurnEnd, onCost, steps: activity = NO_STEPS }) {
  const out = { sessionId: null, resumed: Boolean(resumeId), outcomes: [], summary: null, turns: 0,
    error: null, fatal: false, costTotal: null, model: limits.model, monthlyLimit: false };
  const key = getSetting('openrouter_key');
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.abort.signal, stop.signal]);
  ctx.conversation = { interrupt: () => stop.abort() };
  if (ctx.stopReason) stop.abort();
  const safe = (value) => redact(key ? value.replaceAll(key, '[REDACTED]') : value);
  const recordCost = (cost, usage = null) => {
    // feat/activity-log: this request's tokens count whether or not its cost is known.
    if (usage) out.usage = addUsage(out.usage ?? {}, openRouterUsage(usage));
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
    const model = catalog?.models.find((m) => m.id === out.model);
    if (!out.model || (catalog && !model)) {
      throw new Error('This OpenRouter model is unavailable for tool calls. Choose a tool-capable model in Setup.');
    }

    const saved = resumeId && readSession.get(projectId, resumeId);
    out.resumed = Boolean(saved && saved.model === out.model);
    let history = out.resumed ? JSON.parse(saved.messages) : [];
    if (resumeId && !out.resumed) log('warning', 'The previous OpenRouter session could not be continued. Starting a fresh session with the project memory.');
    let sessionId = out.resumed ? resumeId : randomUUID();
    const tools = openRouterTools({ projectId, runId, folder, signal, log, memoryWritten, safe, steps: activity });
    const system = { role: 'system', content: `You are ${out.model} running through OpenRouter as a coding agent. Use the supplied tools to inspect and change the project.\n\n${systemAppend}` };
    const contextLimit = Math.floor((model?.context_length ?? DEFAULT_CONTEXT) * 0.75);
    const fixedTokens = estimateTokens(system) + estimateTokens(tools.definitions);
    const persist = () => {
      const save = () => saveSession.run(projectId, sessionId, out.model, JSON.stringify(history));
      if (out.sessionId === sessionId) save();
      else transaction(() => {
        save();
        ctx.rememberSession?.(sessionId);
      });
      out.sessionId = sessionId;
      out.resumed = sessionId === resumeId;
    };
    const budgetReached = () => {
      out.monthlyLimit = budgetPaused('openrouter');
      return out.monthlyLimit || (limits.budgetUsd != null && out.costTotal >= limits.budgetUsd);
    };
    log('system', `OpenRouter model ${out.model}`);

    let next = { text: out.resumed ? prompt : freshPrompt, limited: true };
    while (next && !signal.aborted) {
      let steps = 0;
      out.interruptedSteps = 0;
      let contextReset = false;
      history.push({ role: 'user', content: safe(next.text) });
      persist();
      const restartForContext = () => {
        if (contextReset || history.length <= 1) return false;
        contextReset = true;
        sessionId = randomUUID();
        const handoff = steps ? '\n\nSome work on this request may already be done. Check the project files and memory before repeating any steps.' : '';
        history = [{ role: 'user', content: safe(freshPromptForTurn() + handoff) }];
        persist();
        log('warning', 'The OpenRouter chat grew too long for this model. Starting a fresh session with the project memory.');
        return true;
      };
      while (!signal.aborted) {
        if (budgetReached()) {
          out.outcomes.push('max_budget');
          return out;
        }
        if (!fitHistory(history, fixedTokens, contextLimit)) {
          if (restartForContext()) continue;
          throw new Error(OPENROUTER_CONTEXT_LIMIT);
        }
        let reply;
        try {
          activity.promptSent(); // feat/activity-log: reading the model list was setup
          reply = await completeWithRetry({
            key, signal, touch: () => ctx.touch?.(), log, recordCost, budgetReached,
            body: { model: out.model, messages: [system, ...history], tools: tools.definitions, stream: true,
              provider: { require_parameters: true, ...(limits.providerSort ? { sort: limits.providerSort } : {}) } },
          });
        } catch (error) {
          if (error.contextLimit && restartForContext()) continue;
          throw error;
        }
        if (!reply) {
          out.outcomes.push('max_budget');
          return out;
        }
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
            out.interruptedSteps = steps;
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
      // feat/agent-stand-in: out of credit (402) takes OpenRouter off new work for a while (src/availability.js).
      out.errorKind = openRouterErrorKind(error);
    }
  } finally {
    if (signal.aborted) out.outcomes.push('cancelled');
    ctx.conversation = null;
  }
  return out;
}
