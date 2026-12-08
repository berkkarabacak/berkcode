// Runs one Claude session through the Claude Agent SDK (API key, pay per use).
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AGENT_HOME, appVersion } from '../paths.js';
import { getSetting } from '../settings.js';
import { redact } from '../redact.js';
import { createMemoryServer, MEMORY_SERVER, MEMORY_TOOL, SEARCH_TOOL } from '../memoryTools.js';
import { SYSTEM_APPEND } from '../prompt.js';
import { formatMessage } from '../logFormat.js';
import { NO_STEPS, toolStepKind, usageSince } from '../activity.js';

/** Built-in tools that make no sense in an unattended, scheduled session. */
const DISALLOWED_TOOLS = [
  'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'RemoteTrigger',
  'EnterWorktree', 'ExitWorktree', 'SendMessage', 'ListAgents', 'DesignSync', 'Workflow',
];
const FATAL_API_ERRORS = new Set(['authentication_failed', 'billing_error', 'model_not_found', 'oauth_org_not_allowed', 'account_on_hold']);
// feat/agent-stand-in: what kind of problem a fatal error is: 'credit', 'auth', 'model' or 'other'.
const AUTH_API_ERRORS = new Set(['authentication_failed', 'authentication_error', 'permission_error', 'oauth_org_not_allowed', 'account_on_hold']);
export const errorKindOf = (apiError) =>
  apiError === 'billing_error' ? 'credit' : AUTH_API_ERRORS.has(apiError) ? 'auth' : apiError === 'model_not_found' ? 'model' : 'other';

function explainApiError(code, model) {
  switch (code) {
    case 'authentication_failed':
      return 'The Claude API key was rejected. Open Settings, paste a valid key and press "Test key".';
    case 'billing_error':
      return 'The Anthropic account behind the API key has a billing problem (for example no credit left). Check the Claude Console (console.anthropic.com → Billing).';
    case 'model_not_found':
      return `The model "${model}" is not available for this API key. Choose another model in the project's Setup tab or under Settings → Claude.`;
    case 'rate_limit':
      return 'The Anthropic API is limiting requests right now. The app retried several times and then gave up. The next run will try again.';
    case 'overloaded':
    case 'server_error':
      return 'The Anthropic API is overloaded or having problems right now. The app retried several times and then gave up. The next run will try again.';
    case 'account_on_hold':
    case 'oauth_org_not_allowed':
      return 'The Anthropic account cannot be used right now. Check the Claude Console.';
    default:
      return null;
  }
}

/** A tiny async queue used as the streaming prompt, so follow-up messages and interrupts are possible. */
function promptQueue() {
  const items = [];
  let wake = null;
  let closed = false;
  return {
    push(text) {
      if (closed) return;
      items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (items.length) yield items.shift();
        else if (closed) return;
        else await new Promise((resolve) => (wake = resolve));
        wake = null;
      }
    },
  };
}

function agentEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH|CLAUDE_CONFIG_DIR$|AWS_BEARER_TOKEN_BEDROCK$)/i.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    ANTHROPIC_API_KEY: getSetting('api_key'),
    CLAUDE_CONFIG_DIR: AGENT_HOME,
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_MAX_RETRIES: '4',
    CLAUDE_AGENT_SDK_CLIENT_APP: `claude-agent-runner/${appVersion()}`,
  };
}

// feat/activity-log: the session's token counters from a result's modelUsage, summed over its models. modelUsage covers
// every model call of the session (the main loop, Task subagents, compaction) and is a running total: each result
// carries the total so far, and a resumed session starts from the totals its transcript saved. (A result's `usage` is
// the main loop's last turn only.) input = fresh + cache writes + cache reads; cached = cache reads; reasoning = the
// thinking tokens (part of output), when the CLI records them. null: no reading (none, or the zeroed counters of a
// crash or start-up error).
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
export function claudeUsage(modelUsage) {
  const models = modelUsage && typeof modelUsage === 'object' ? Object.values(modelUsage) : [];
  const total = { input: 0, output: 0, cached: 0 };
  let reasoning = null;
  let read = false;
  for (const model of models) {
    if (!model || typeof model.outputTokens !== 'number') continue;
    read = true;
    const cached = num(model.cacheReadInputTokens);
    total.input += num(model.inputTokens) + num(model.cacheCreationInputTokens) + cached;
    total.output += num(model.outputTokens);
    total.cached += cached;
    if (typeof model.thinkingTokens === 'number') reasoning = (reasoning ?? 0) + num(model.thinkingTokens);
  }
  if (!read || total.input + total.output === 0) return null;
  return reasoning == null ? total : { ...total, reasoning };
}
const THINKING_BLOCKS = new Set(['thinking', 'redacted_thinking']);

const outcomeOf = (result) => {
  if (!result) return 'error';
  if (result.subtype === 'success' && !result.is_error) return 'success';
  if (result.subtype === 'error_max_turns') return 'max_turns';
  if (result.subtype === 'error_max_budget_usd') return 'max_budget';
  return 'error';
};

/**
 * Runs one Claude session. Returns a result in the shape shared by all agents:
 * { sessionId, resumed, resumeFailedReason, outcomes[], summary, turns, error, fatal, costTotal, model }.
 */
export async function runClaudeConversation({ ctx, projectId, folder, limits, prompt, freshPrompt = prompt, resumeId, runId, log, memoryWritten, onTurnEnd, systemAppend = SYSTEM_APPEND,
  steps = NO_STEPS, usageBaseline = null }) {
  const stderrTail = [];

  async function converse(resume) {
    const input = promptQueue();
    // A fresh session (also when continuing the old one failed) needs the full first prompt with the memory snapshot.
    input.push(resume ? prompt : freshPrompt);
    const r = { sessionId: null, results: [], assistantCount: 0, apiError: null, exception: null, usage: null };
    // feat/activity-log: when the agent last heard or said something (the start of its thinking, if it thinks next).
    let lastEventAt = Date.now();
    const q = query({
      prompt: input,
      options: {
        cwd: folder,
        model: limits.model,
        // null: no limit.
        maxTurns: limits.maxTurns ?? undefined,
        maxBudgetUsd: limits.budgetUsd ?? undefined,
        resume: resume || undefined,
        pathToClaudeCodeExecutable: process.env.RUNNER_CLAUDE_CLI || undefined,
        abortController: ctx.abort,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        mcpServers: { [MEMORY_SERVER]: createMemoryServer(projectId, { changedBy: `run #${runId}`, onWrite: (p) => memoryWritten.add(p) }) },
        allowedTools: [MEMORY_TOOL, SEARCH_TOOL],
        disallowedTools: DISALLOWED_TOOLS,
        strictMcpConfig: true,
        settingSources: [],
        settings: { autoMemoryEnabled: false },
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend },
        env: agentEnv(),
        stderr: (data) => {
          stderrTail.push(redact(String(data)));
          if (stderrTail.length > 40) stderrTail.shift();
        },
      },
    });
    ctx.conversation = {
      interrupt: () => {
        q.interrupt().catch(() => {});
        input.close();
      },
    };
    if (ctx.stopReason) ctx.conversation.interrupt();
    try {
      for await (const msg of q) {
        // Any message from the agent is a sign of work (the check for a stuck agent, src/stuck.js).
        ctx.touch?.();
        if (msg.session_id && msg.session_id !== r.sessionId) {
          r.sessionId = msg.session_id;
          ctx.rememberSession?.(r.sessionId);
        }
        if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
          r.assistantCount++;
          if (msg.error) {
            r.apiError = msg.error;
            if (FATAL_API_ERRORS.has(msg.error)) input.close();
          }
        }
        const at = Date.now();
        // The CLI's first message: it has started, and the prompt is with it (what came before was setup).
        steps.promptSent(at);
        const main = !msg.parent_tool_use_id;
        if (main && msg.type === 'assistant' && msg.message?.content?.some((b) => THINKING_BLOCKS.has(b.type))) steps.thinking(lastEventAt, at);
        for (const entry of formatMessage(msg)) {
          const logged = log(entry.type, entry.content);
          // A subagent's own tool calls (parent_tool_use_id) run inside its Task step: they are not steps of their own.
          const kind = entry.toolUse && main ? toolStepKind(entry.toolUse.name) : null;
          if (kind) steps.start({ key: entry.toolUse.id, kind, label: logged?.content, logSeq: logged?.seq });
          if (entry.toolResult && main) {
            steps.end(entry.toolResult.id, { status: entry.toolResult.isError ? 'failed' : 'ok', outputChars: entry.toolResult.chars, resultSeq: logged?.seq });
          }
        }
        if (main && (msg.type === 'assistant' || msg.type === 'user')) lastEventAt = at;
        if (msg.type === 'result') {
          r.results.push(msg);
          // The session's counters so far: each result carries the running total, so the last one counts.
          r.usage = claudeUsage(msg.modelUsage) ?? r.usage;
          steps.closeOpen();
          const next = !ctx.stopReason && outcomeOf(msg) === 'success' ? onTurnEnd() : null;
          lastEventAt = Date.now();
          if (next) input.push(typeof next === 'string' ? next : next.text);
          else input.close();
        }
      }
    } catch (err) {
      r.exception = err;
    } finally {
      input.close();
      ctx.conversation = null;
      steps.closeOpen();
    }
    return r;
  }

  const out = { sessionId: null, resumed: Boolean(resumeId), resumeFailedReason: null, outcomes: [], summary: null, turns: 0, error: null, fatal: false, costTotal: null, model: limits.model };
  let r = await converse(resumeId);
  let resumedSession = Boolean(resumeId);

  const resumeFailed =
    resumeId && !ctx.stopReason && r.assistantCount === 0 && !FATAL_API_ERRORS.has(r.apiError) &&
    (r.exception || r.results.length === 0 || r.results.every((x) => x.is_error));
  if (resumeFailed) {
    out.resumeFailedReason = r.exception?.message || r.results.flatMap((x) => x.errors ?? []).join('; ') || 'unknown reason';
    out.resumed = false;
    log('warning', `The previous session could not be continued (${redact(out.resumeFailedReason)}). Starting a fresh session instead; memory carries the project state.`);
    r = await converse(null);
    resumedSession = false;
  }

  out.sessionId = r.sessionId;
  out.outcomes = r.results.map(outcomeOf);
  out.turns = r.results.reduce((sum, x) => sum + (x.num_turns ?? 0), 0);
  const last = r.results.at(-1);
  if (last && typeof last.total_cost_usd === 'number') out.costTotal = last.total_cost_usd;
  // feat/activity-log: this run's tokens. A resumed session's counters include the runs before it: those are taken off
  // with the reading saved at the end of the last run. Without that reading (the first run after an update that brought
  // the activity log) this run's own share is not known; its reading is kept for the next run.
  if (r.usage && r.sessionId) {
    const before = usageBaseline && [r.sessionId, resumeId].includes(usageBaseline.session) ? usageBaseline : null;
    if (resumedSession && !before) out.usageUnknown = true;
    else out.usage = usageSince(r.usage, resumedSession ? before : null);
    out.sessionUsage = { session: r.sessionId, ...r.usage };
  }
  const main = r.results[0];
  if (main && outcomeOf(main) === 'success') out.summary = main.result || last?.result || null;

  if (r.apiError && FATAL_API_ERRORS.has(r.apiError)) {
    out.fatal = true;
    out.error = explainApiError(r.apiError, limits.model);
    // feat/agent-stand-in: out of credit takes Claude off new work for a while (src/availability.js).
    out.errorKind = errorKindOf(r.apiError);
  } else if (!main || outcomeOf(main) === 'error') {
    out.error =
      explainApiError(r.apiError, limits.model) ||
      main?.errors?.filter(Boolean).join('\n') ||
      (main?.is_error ? main.result : null) ||
      r.exception?.message ||
      'The agent stopped unexpectedly.';
    if (!main && stderrTail.length) out.error += `\n${stderrTail.slice(-5).join('').trim()}`;
  }
  return out;
}
