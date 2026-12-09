// Runs one Kimi session by driving Kimi Code CLI in ACP mode ("kimi acp"), using the owner's Kimi subscription.
// The project memory is attached to the session as an MCP server over HTTP (see src/mcpHttp.js).
import { spawn } from 'node:child_process';
import { kimiUsageLimit } from './usageLimit.js';
import { kimiRecord, kimiTurnTrouble } from './kimiRecord.js';
import { JsonRpcConnection } from './jsonrpc.js';
import {
  ACP_CLIENT_CAPABILITIES, kimiCommand, kimiEnv, pickKimiModel, modelOptionsFrom, currentOptionValue, isAuthError, killTree, invalidateKimiStatus,
} from './kimiInfo.js';
import { grantMemoryAccess } from '../mcpHttp.js';
import { MEMORY_SERVER } from '../memoryTools.js';
import { clip } from '../logFormat.js';
import { redact } from '../redact.js';
import { describeAcpTool, hasInput, toolResultText } from './acpTools.js';
import { NO_STEPS, acpStepKind, acpThinking } from '../activity.js';

/** Session updates that mean the agent is actively working (others, such as command lists, are just status). */
const ACTIVITY_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
/**
 * Kimi can end a turn and immediately start another one by itself (for example when a background task
 * finishes). A session therefore only counts as finished once it has been quiet for this long.
 */
const QUIET_MS = Number(process.env.RUNNER_KIMI_QUIET_MS) || 10_000;

/** Extra rule for Kimi: its background tasks split work across turns, which unattended runs must avoid. */
export const KIMI_RULES = '- Do not run commands as background tasks (no run_in_background, TaskOutput or TaskStop). Run them in the foreground and give long commands a timeout, for example: timeout 120 <command>.';

/** Turns a Kimi error into a plain-language message. */
export function explainKimiError(err, model) {
  const msg = String(err?.message ?? err ?? 'unknown error');
  if (isAuthError(err)) {
    return { code: 'auth', fatal: true, text: 'Kimi Code CLI is not signed in. Open Settings → Kimi and press "Sign in", then start the run again.' };
  }
  if (model && /\b40[13]\b|not (available|allowed|permitted)|entitle|membership|plan/i.test(msg)) {
    return { code: 'model', fatal: true, text: `Your Kimi plan could not use the model "${model}". Choose another model in the project's Setup tab.` };
  }
  return { code: 'error', fatal: false, text: `Kimi Code CLI reported a problem: ${redact(msg)}` };
}

function mapStopReason(reason) {
  switch (reason) {
    case 'end_turn':
    case 'max_tokens':
      return 'success';
    case 'max_turn_requests':
      return 'max_turns';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'error';
  }
}

/**
 * Runs one Kimi session. Returns a result in the shape shared by all agents:
 * A blocked turn can also return usageLimit with a vendor reset time, if known.
 */
export async function runKimiConversation({ ctx, projectId, folder, limits, prompt, freshPrompt = prompt, resumeId, runId, log, memoryWritten, onTurnEnd, home, initialTurnSteps = 0, initialTurnLimited = true,
  steps = NO_STEPS }) {
  const out = { sessionId: null, resumed: false, resumeFailedReason: null, outcomes: [], summary: null, turns: 0, error: null, fatal: false, costTotal: null, model: limits.model ?? null };
  const cmd = kimiCommand();
  if (!cmd) {
    out.fatal = true;
    out.error = 'Kimi Code CLI is not installed on this computer. Open Settings → Kimi and press "Install Kimi Code CLI", then start the run again.';
    return out;
  }

  const grant = grantMemoryAccess({ projectId, changedBy: `run #${runId}`, onWrite: (p) => memoryWritten.add(p) });
  const mcpServers = [{ type: 'http', name: MEMORY_SERVER, url: grant.url, headers: [] }];
  const env = {
    ...kimiEnv(home),
    KIMI_DISABLE_CRON: '1',
    // Kimi's own step limit ends a turn silently (it reports a normal end), so the app enforces the limit itself.
    KIMI_LOOP_MAX_STEPS_PER_TURN: '0',
  };
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH && !env.KIMI_SHELL_PATH) env.KIMI_SHELL_PATH = process.env.CLAUDE_CODE_GIT_BASH_PATH;

  const child = spawn(cmd.command, [...cmd.args, 'acp'], { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const stderrTail = [];
  child.stderr.on('data', (d) => {
    stderrTail.push(String(d));
    if (stderrTail.length > 30) stderrTail.shift();
  });

  let sessionId = null;
  let replaying = false;
  let textBuffer = '';
  let lastFlush = Date.now();
  let lastAssistant = '';
  // Whether Kimi said anything since the last prompt was sent.
  let saidSincePrompt = false;
  // The step limit counts the steps (tool calls) of each piece of work: the first prompt and every message from
  // the owner. The short progress-note turn is exempt.
  let limitActive = initialTurnLimited;
  let stepsThisTurn = initialTurnSteps;
  let forcedLimit = false;
  let planText = '';
  let lastActivity = Date.now();
  const openCalls = new Set();
  const calls = new Map();
  const thoughts = acpThinking(steps);

  /** Resolves once Kimi has no tool running and has been quiet for QUIET_MS (or the run is being stopped). */
  const waitUntilIdle = async () => {
    while (!ctx.stopReason && !rpc.closed) {
      if (openCalls.size === 0 && Date.now() - lastActivity >= QUIET_MS) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  const flush = () => {
    const text = textBuffer.trim();
    if (text) {
      log('assistant', text);
      lastAssistant = text;
    }
    textBuffer = '';
    lastFlush = Date.now();
  };
  const flushTimer = setInterval(() => {
    if (textBuffer.trim() && Date.now() - lastFlush > 2500 && /[\n.!?:]\s*$/.test(textBuffer)) flush();
  }, 1000);

  const logCall = (id) => {
    const call = calls.get(id);
    if (!call || call.logged) return;
    call.logged = true;
    const entry = describeAcpTool(call);
    const logged = log(entry.type, entry.content);
    steps.describe(id, { label: logged?.content, logSeq: logged?.seq, kind: acpStepKind(call.kind, call.title, entry.type) });
  };

  const onNotification = (method, params) => {
    if (method !== 'session/update' || replaying) return;
    const u = params?.update;
    if (!u) return;
    if (ACTIVITY_UPDATES.has(u.sessionUpdate)) {
      lastActivity = Date.now();
      ctx.touch?.();
    }
    thoughts.see(u.sessionUpdate);
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') {
          textBuffer += u.content.text;
          if (String(u.content.text).trim()) saidSincePrompt = true;
        }
        break;
      case 'tool_call': {
        flush();
        out.turns++;
        stepsThisTurn++;
        if (u.status !== 'completed' && u.status !== 'failed') openCalls.add(u.toolCallId);
        calls.set(u.toolCallId, { ...u, logged: false });
        steps.start({ key: u.toolCallId, kind: acpStepKind(u.kind, u.title) });
        if (hasInput(u.rawInput)) logCall(u.toolCallId);
        // Announced when it had already ended: its step starts and ends at once.
        if (u.status === 'completed' || u.status === 'failed') steps.end(u.toolCallId, { status: u.status === 'failed' ? 'failed' : 'ok' });
        // No step limit (0 in Settings): maxTurns is null.
        if (limitActive && limits.maxTurns && stepsThisTurn > limits.maxTurns && !forcedLimit && !ctx.stopReason) {
          forcedLimit = true;
          log('warning', `The step limit (${limits.maxTurns} steps) was reached, so the session is being stopped.`);
          if (sessionId) rpc.notify('session/cancel', { sessionId });
        }
        break;
      }
      case 'tool_call_update': {
        const call = calls.get(u.toolCallId);
        if (call) {
          if (hasInput(u.rawInput)) call.rawInput = u.rawInput;
          if (u.title) call.title = u.title;
          if (u.kind) call.kind = u.kind;
          if (u.locations) call.locations = u.locations;
        }
        if (u.status !== 'completed' && u.status !== 'failed') {
          if (hasInput(call?.rawInput)) logCall(u.toolCallId);
          break;
        }
        openCalls.delete(u.toolCallId);
        if (call?.done) break;
        logCall(u.toolCallId);
        if (call) call.done = true;
        const text = toolResultText(u);
        const result = text ? log(u.status === 'failed' ? 'tool_error' : 'tool_result', clip(text, 1500)) : null;
        steps.end(u.toolCallId, { status: u.status === 'failed' ? 'failed' : 'ok', outputChars: text.length, resultSeq: result?.seq });
        break;
      }
      case 'plan': {
        const text = (u.entries ?? [])
          .map((e) => `${e.status === 'completed' ? '[x]' : e.status === 'in_progress' ? '[~]' : '[ ]'} ${e.content}`)
          .join('\n');
        if (text && text !== planText) {
          planText = text;
          flush();
          log('tool', `To-do list:\n${text}`);
        }
        break;
      }
      default:
        break;
    }
  };

  const onRequest = async (method, params) => {
    if (method === 'session/request_permission') {
      const options = params?.options ?? [];
      const pick = options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once') ?? options[0];
      if (!pick) return { outcome: { outcome: 'cancelled' } };
      log('system', `Approved automatically: ${clip(params?.toolCall?.title ?? 'an action', 200)}`);
      return { outcome: { outcome: 'selected', optionId: pick.optionId } };
    }
    throw Object.assign(new Error(`Method not supported: ${method}`), { code: -32601 });
  };

  const rpc = new JsonRpcConnection(child, { onRequest, onNotification });
  ctx.conversation = {
    interrupt: () => {
      if (sessionId) rpc.notify('session/cancel', { sessionId });
    },
  };
  const onAbort = () => killTree(child);
  ctx.abort.signal.addEventListener('abort', onAbort);

  const fail = (err, usageLimit = kimiUsageLimit(err)) => {
    if (usageLimit) {
      out.usageLimit = usageLimit;
      out.interruptedSteps = stepsThisTurn;
      return;
    }
    const e = explainKimiError(err, out.model);
    out.error = e.text;
    out.fatal = e.fatal;
    if (e.code === 'auth') invalidateKimiStatus(home);
    const tail = stderrTail.join('').trim();
    if (e.code === 'error' && tail) out.error += `\n${redact(tail.split('\n').slice(-3).join('\n'))}`;
  };

  try {
    await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: ACP_CLIENT_CAPABILITIES }, 60_000);

    let configOptions = null;
    if (resumeId) {
      replaying = true;
      try {
        const loaded = await rpc.request('session/load', { sessionId: resumeId, cwd: folder, mcpServers }, 180_000);
        sessionId = resumeId;
        out.resumed = true;
        configOptions = loaded?.configOptions ?? null;
      } catch (err) {
        if (isAuthError(err) || kimiUsageLimit(err)) throw err;
        out.resumeFailedReason = err.message;
        log('warning', `The previous Kimi session could not be continued (${redact(err.message)}). Starting a fresh session instead; memory carries the project state.`);
      } finally {
        replaying = false;
      }
    }
    if (!sessionId) {
      const created = await rpc.request('session/new', { cwd: folder, mcpServers }, 120_000);
      sessionId = created.sessionId;
      configOptions = created.configOptions ?? null;
    }
    out.sessionId = sessionId;
    ctx.rememberSession?.(sessionId);
    // Kimi's own record of the session: the only place that says why a turn that "ended normally" really ended.
    const record = kimiRecord(home, sessionId, { fresh: !out.resumed });

    await rpc.request('session/set_mode', { sessionId, modeId: 'auto' }, 30_000).catch((err) => log('warning', `Could not switch Kimi to "Never Ask" mode: ${err.message}`));

    const offered = modelOptionsFrom(configOptions);
    if (!out.resumed) {
      // Model and thinking effort are chosen when a session starts; switching them inside a session hurts quality.
      const wanted = limits.model || pickKimiModel(offered.map((m) => m.id));
      if (wanted && offered.some((m) => m.id === wanted)) {
        await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: wanted }, 30_000);
        out.model = wanted;
      } else {
        out.model = currentOptionValue(configOptions, 'model');
        if (wanted) log('warning', `Kimi does not offer the model "${wanted}" right now, so its default model "${out.model}" is used.`);
      }
      if (limits.effort) {
        await rpc
          .request('session/set_config_option', { sessionId, configId: 'thinking', value: limits.effort }, 30_000)
          .catch((err) => log('warning', `Could not set the thinking effort to "${limits.effort}": ${err.message}`));
      }
    } else {
      out.model = currentOptionValue(configOptions, 'model') ?? limits.model ?? null;
    }
    const modelName = offered.find((m) => m.id === out.model)?.name ?? out.model ?? 'default';
    log('system', `Kimi ${out.resumed ? 'continues its previous session' : 'started a new session'} · model ${modelName} · thinking ${limits.effort ?? 'default'} · session ${sessionId}`);

    // A fresh session (also when continuing the old one failed) needs the full first prompt with the memory snapshot.
    let text = out.resumed ? prompt : freshPrompt;
    while (text && !ctx.stopReason) {
      const first = out.outcomes.length === 0;
      const stepsAtPrompt = out.turns;
      saidSincePrompt = false;
      record.mark();
      let response;
      try {
        steps.promptSent(); // feat/activity-log: start-up and session load were setup
        response = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      } catch (err) {
        flush();
        out.outcomes.push(forcedLimit ? 'max_turns' : 'error');
        if (!forcedLimit) fail(err);
        break;
      }
      const usageLimit = kimiUsageLimit(response);
      if (usageLimit && !forcedLimit && !ctx.stopReason) {
        flush();
        out.outcomes.push('error');
        fail(null, usageLimit);
        break;
      }
      // Kimi may carry on by itself in a new turn; only judge the session once it has gone quiet.
      const stepsAtAnswer = out.turns;
      lastActivity = Date.now();
      if (!forcedLimit) await waitUntilIdle();
      flush();
      // The turn is over: the quiet wait is not the model's time, and steps that never reported an end end now.
      thoughts.flush();
      steps.idle(lastActivity, Date.now());
      steps.closeOpen();
      if (out.turns > stepsAtAnswer) log('system', `Kimi kept working on its own for ${out.turns - stepsAtAnswer} more step(s) after its answer.`);
      // Kimi Code CLI 2.8 answers a failed turn (for example: out of usage) as a normal end, with no word; its record
      // says why. A turn it started by itself counts for the usage limit too.
      const trouble = forcedLimit || ctx.stopReason ? null : kimiTurnTrouble(record.read());
      if (trouble?.usageLimit) {
        out.outcomes.push('error');
        fail(null, trouble.usageLimit);
        break;
      }
      if (trouble?.error) {
        out.outcomes.push('error');
        fail(trouble.error);
        break;
      }
      const outcome = forcedLimit ? 'max_turns' : ctx.stopReason ? 'cancelled' : mapStopReason(response?.stopReason);
      // Not one step and not one word since the prompt, although the turn "ended normally".
      const untouched = outcome === 'success' && out.turns === stepsAtPrompt && !saidSincePrompt;
      if (untouched && first) {
        out.outcomes.push('error');
        out.error = "Kimi ended the session without doing any work or replying, and gave no reason. If it happens again, check Kimi's usage and sign-in under Settings → Kimi.";
        break;
      }
      // A later message that Kimi did not take up: it answers at once, without working on it, while it is still busy
      // with a turn of its own (whose work ACP does not show). Nothing was answered, so there is no result line; the
      // runner keeps that message in its queue for the next session.
      if (!untouched) {
        out.outcomes.push(outcome);
        if (outcome === 'success' && out.outcomes.length === 1) out.summary = lastAssistant || null;
        log('result', `${outcome === 'success' ? 'Finished' : 'Ended'} (${response?.stopReason ?? outcome}) · ${out.turns} steps · included in your Kimi subscription`);
        if (outcome === 'error' && !out.error) out.error = `Kimi stopped the session (${response?.stopReason ?? 'unknown reason'}).`;
      }
      const next = outcome === 'success' ? onTurnEnd() : null;
      text = next == null ? null : typeof next === 'string' ? next : next.text;
      limitActive = Boolean(next && typeof next === 'object' && next.limited);
      stepsThisTurn = 0;
    }
  } catch (err) {
    flush();
    if (!out.outcomes.length) out.outcomes.push('error');
    fail(err);
  } finally {
    clearInterval(flushTimer);
    grant.revoke();
    ctx.abort.signal.removeEventListener('abort', onAbort);
    ctx.conversation = null;
    child.stdin.end();
    await new Promise((resolve) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resolve();
      let giveUp = null;
      const timer = setTimeout(() => {
        killTree(child);
        // Should the process still not exit after being killed, stop waiting for it rather than hang the run.
        giveUp = setTimeout(resolve, 5000);
      }, 4000);
      child.once('exit', () => {
        clearTimeout(timer);
        clearTimeout(giveUp);
        resolve();
      });
    });
  }
  return out;
}
