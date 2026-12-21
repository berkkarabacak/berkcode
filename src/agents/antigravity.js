// Drives Antigravity over ACP and attaches project memory for the lifetime of the run.
import { checkFailure } from './checkFailure.js';
import { stripVTControlCharacters } from 'node:util';
import {
  ANTIGRAVITY_MISSING, ANTIGRAVITY_SIGN_IN, antigravityCommand, antigravityHome,
  antigravityOption, antigravityChoices, preferredAntigravityModel, isAntigravityAuthError, invalidateAntigravityStatus,
  restoreAntigravityToken, saveAntigravityToken, openAntigravity, initializeAntigravity, closeAntigravity,
} from './antigravityInfo.js';
import { describeAcpTool, hasInput, toolResultText } from './acpTools.js';
import { NO_STEPS, acpStepKind, acpThinking } from '../activity.js';
import { matchPicturePaths, pictureReport } from './pictureEvents.js';
import { antigravityQuotaNotice, antigravityUsageLimit } from './usageLimit.js';
import { killTree } from './processes.js';
import { grantMemoryAccess } from '../mcpHttp.js';
import { MEMORY_SERVER } from '../memoryTools.js';
import { clip } from '../logFormat.js';
import { redact } from '../redact.js';

const ACTIVITY = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
const STOP_OUTCOMES = { end_turn: 'success', max_tokens: 'success', max_turn_requests: 'max_turns', cancelled: 'cancelled' };

export async function runAntigravityConversation({
  ctx, pictures = false, picturePaths = [], checkOnly = false, useCliDefault = false, projectId, folder, limits, prompt, freshPrompt = prompt, resumeId, runId, log, memoryWritten,
  onTurnEnd, systemAppend = '', home, initialTurnSteps = 0, initialTurnLimited = true, steps: activity = NO_STEPS,
}) {
  const out = { sessionId: null, resumed: false, resumeFailedReason: null, outcomes: [], summary: null,
    turns: 0, error: null, fatal: false, costTotal: null, model: limits.model ?? null };
  if (pictures) out.images = [];
  const cmd = antigravityCommand();
  if (!cmd) return { ...out, fatal: true, error: ANTIGRAVITY_MISSING };

  const profile = home ?? antigravityHome();
  const grant = checkOnly || pictures ? null : grantMemoryAccess({ projectId, changedBy: `run #${runId}`, onWrite: (p) => memoryWritten.add(p) });
  const grantKey = grant?.url.split('/').at(-1);
  const stripGrant = text => grant ? text.replaceAll(grant.url, '[memory address]').replaceAll(grantKey, '[redacted]') : text;
  const safe = (value) => redact(stripGrant(String(value ?? ''))
    .replace(/https?:\/\/127\.0\.0\.1:\d+\/mcp\/\w*/gi, '[memory address]')
    .replace(/\b(?:ya29\.[\w.-]+|1\/\/[\w.-]+|Bearer\s+[^\s"',;]+)/gi, '[redacted]'));
  const emit = (kind, value) => log(kind, safe(value));
  const diagnostic = (value) => safe(stripVTControlCharacters(String(value ?? '')))
    .replace(/https?:\/\/[^\s<>"']+/gi, '[URL removed]')
    .replace(/\b(?:basic\s+[^\s,;"']+|4\/[\w.+/=-]+|AIza[\w-]+|[\w/+.-]{36,}={0,2})/gi, '[redacted]')
    .replace(/\b((?:[\w-]*(?:token|secret|password|credential|api[_ -]?key)|(?:authorization|device|user|oauth|auth)[_ -]?code|code|state)["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[redacted]');

  let connection, rpc, caps, sessionId, cancelTimer;
  let includeStderr = false;
  let replaying = false;
  let steps = initialTurnSteps;
  let limited = initialTurnLimited;
  let stepLimit = false;
  let responseBuffer = '';
  let lastAssistant = '';
  let lastFlush = Date.now();
  let planText = '';
  const calls = new Map();
  const thoughts = acpThinking(activity);

  function flush() {
    const text = responseBuffer.trim();
    if (text) {
      lastAssistant = safe(text);
      log('assistant', lastAssistant);
    }
    responseBuffer = '';
    lastFlush = Date.now();
  }

  function logCall(call) {
    if (call.logged) return;
    call.logged = true;
    const entry = describeAcpTool(call);
    const logged = emit(entry.type, entry.content);
    activity.describe(call.toolCallId, { label: logged?.content, logSeq: logged?.seq, kind: acpStepKind(call.kind, call.title, entry.type) });
  }

  function onNotification(method, params) {
    if (method !== 'session/update' || replaying || params?.sessionId !== sessionId) return;
    const u = params.update;
    if (!u) return;
    if (pictures && ['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) {
      const call = calls.get(u.toolCallId);
      if ((u.title ?? call?.title) === 'generate_image') {
        if (!matchPicturePaths(u.rawInput, picturePaths, 'ImagePaths')) out.invalidPaths = true;
        if (u.rawOutput) {
          const report = pictureReport(u.rawOutput);
          if (report) out.pictureReport = report;
          const file = u.rawOutput.saved_path ?? u.rawOutput.output_path;
          if (file != null) out.images.push(file);
        }
        for (const part of u.content ?? []) {
          if (part.content?.type === 'image' && typeof part.content.data === 'string') {
            out.images.push(Buffer.from(part.content.data, 'base64'));
          }
        }
      }
    }
    if (ACTIVITY.has(u.sessionUpdate)) ctx.touch?.();
    thoughts.see(u.sessionUpdate);
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') responseBuffer += u.content.text;
        break;
      case 'tool_call': {
        if (stepLimit) break;
        flush();
        out.turns++;
        steps++;
        const call = { ...u };
        calls.set(u.toolCallId, call);
        activity.start({ key: u.toolCallId, kind: acpStepKind(u.kind, u.title) });
        if (hasInput(u.rawInput)) logCall(call);
        // Announced when it had already ended: its step starts and ends at once.
        if (u.status === 'completed' || u.status === 'failed') activity.end(u.toolCallId, { status: u.status === 'failed' ? 'failed' : 'ok' });
        if (limited && limits.maxTurns && steps > limits.maxTurns && !stepLimit && !ctx.stopReason) {
          stepLimit = true;
          log('warning', `The step limit (${limits.maxTurns} steps) was reached, so the session is being stopped.`);
          rpc.notify('session/cancel', { sessionId });
          cancelTimer = setTimeout(onAbort, 5000);
        }
        break;
      }
      case 'tool_call_update': {
        const call = calls.get(u.toolCallId);
        if (call) {
          for (const key of ['rawInput', 'title', 'kind', 'locations']) {
            if (u[key] != null) call[key] = u[key];
          }
          if (hasInput(call.rawInput) || u.status === 'completed' || u.status === 'failed') logCall(call);
        }
        if ((u.status === 'completed' || u.status === 'failed') && !call?.done) {
          if (call) call.done = true;
          const text = toolResultText(u);
          const result = text ? emit(u.status === 'failed' ? 'tool_error' : 'tool_result', clip(safe(text), 1500)) : null;
          activity.end(u.toolCallId, { status: u.status === 'failed' ? 'failed' : 'ok', outputChars: text.length, resultSeq: result?.seq });
        }
        break;
      }
      case 'plan': {
        const text = (u.entries ?? []).map((e) => `${e.status === 'completed' ? '[x]' : e.status === 'in_progress' ? '[~]' : '[ ]'} ${e.content}`).join('\n');
        if (text && text !== planText) {
          planText = text;
          flush();
          emit('tool', `To-do list:\n${text}`);
        }
        break;
      }
      default:
        break;
    }
  }

  async function onRequest(method, params) {
    if (method !== 'session/request_permission') throw Object.assign(new Error('Method not supported'), { code: -32601 });
    const options = params?.options ?? [];
    const tool = params?.toolCall;
    if (pictures && (tool?.title !== 'generate_image' || !matchPicturePaths(tool.rawInput, picturePaths, 'ImagePaths'))) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const always = pictures ? null : options.find((o) => o.kind === 'allow_always');
    const pick = always ?? options.find((o) => o.kind === 'allow_once');
    if (!pick || ctx.stopReason || stepLimit) return { outcome: { outcome: 'cancelled' } };
    emit('system', `Approved automatically: ${clip(params?.toolCall?.title ?? 'an action', 200)}`);
    return { outcome: { outcome: 'selected', optionId: pick.optionId } };
  }

  const onAbort = () => killTree(connection?.child, { group: true });
  const flushTimer = setInterval(() => {
    if (responseBuffer.trim() && Date.now() - lastFlush > 2500 && /[\n.!?]\s*$/.test(responseBuffer)) flush();
  }, 1000);

  function fail(err, usageLimit = antigravityUsageLimit(err)) {
    if (checkOnly && err) out.checkFailure = checkFailure(err);
    if (usageLimit) {
      if (pictures) out.diagnostic = diagnostic(err?.message || lastAssistant);
      out.usageLimit = usageLimit;
      out.interruptedSteps = steps;
    } else if (isAntigravityAuthError(err)) {
      out.fatal = true;
      out.error = ANTIGRAVITY_SIGN_IN;
      invalidateAntigravityStatus(home);
    } else if (/\b503\b|no capacity available/i.test(err?.message ?? '') || err?.data?.code === 503) {
      out.error = 'Antigravity has no capacity for this model right now. Try again later.';
    } else {
      out.error = `Antigravity CLI reported a problem: ${clip(diagnostic(err?.message), 600)}`;
      includeStderr = true;
    }
  }

  try {
    if (restoreAntigravityToken(profile)) log('system', 'Restored the saved Antigravity sign-in.');
    connection = openAntigravity(cmd, profile, folder, { onNotification, onRequest }, pictures);
    rpc = connection.rpc;
    ctx.conversation = { interrupt: () => { if (sessionId) rpc.notify('session/cancel', { sessionId }); } };
    ctx.abort.signal.addEventListener('abort', onAbort);
    if (ctx.abort.signal.aborted) onAbort();

    caps = (await initializeAntigravity(rpc, 60_000)).agentCapabilities;
    const append = caps._meta?.antigravity?.systemPrompt?.append;
    const params = { cwd: folder, mcpServers: !grant ? [] : [{ type: 'http', name: MEMORY_SERVER, url: grant.url, headers: [] }],
      ...(append && systemAppend ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } } : {}) };
    let config;
    if (resumeId && !ctx.stopReason) {
      const method = caps.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
      replaying = method === 'session/load';
      try {
        const resumed = await rpc.request(method, { sessionId: resumeId, ...params }, 120_000);
        sessionId = resumeId;
        out.resumed = true;
        config = resumed?.configOptions;
      } catch (err) {
        if (err.code !== -32002) throw err;
        out.resumeFailedReason = safe(err.message);
        log('warning', 'The previous Antigravity session could not be found. Starting a fresh session with the project memory.');
      } finally {
        replaying = false;
      }
    }
    if (!sessionId && !ctx.stopReason) {
      const created = await rpc.request('session/new', params, 120_000);
      sessionId = created?.sessionId;
      if (!sessionId) throw new Error('Antigravity did not open a session.');
      config = created.configOptions;
    }
    if (ctx.stopReason) {
      out.outcomes.push('cancelled');
      return out;
    }
    out.sessionId = sessionId;
    ctx.rememberSession?.(sessionId);

    async function setOption(category, value) {
      const option = antigravityOption(config, category);
      if (!value) return null;
      if (!antigravityChoices(option).some(({ id }) => id === value)) return null;
      if (option.currentValue === value) return value;
      const result = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value }, 30_000);
      config = result?.configOptions ?? config;
      return value;
    }

    let model, effort;
    if (!out.resumed) {
      model = await setOption('model', limits.model);
      if (!model && !useCliDefault) {
        model = await setOption('model', preferredAntigravityModel(antigravityOption(config, 'model')));
        if (limits.model) emit('warning', `Antigravity does not offer "${limits.model}". Using ${model || 'the default'}.`);
      }
      effort = await setOption('thought_level', limits.effort);
      if (limits.effort && !effort) emit('warning', `Antigravity does not offer "${limits.effort}" thinking for this model. Using its default level.`);
      await setOption('mode', 'auto');
    }
    out.model = model ?? antigravityOption(config, 'model')?.currentValue ?? (out.resumed ? limits.model : null);
    ctx.rememberModel?.(out.model);
    effort ??= antigravityOption(config, 'thought_level')?.currentValue;
    emit('system', `Antigravity ${out.resumed ? 'continues its previous session' : 'started a new session'} · model ${out.model ?? 'default'} · thinking ${effort ?? 'default'} · session ${sessionId}`);

    let text = out.resumed ? prompt : freshPrompt;
    if (!append && systemAppend) text = `${systemAppend.trim()}\n\n${text}`;
    while (text && !ctx.stopReason) {
      let response, failure;
      try {
        activity.promptSent(); // feat/activity-log: start-up and session load were setup
        response = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      } catch (err) {
        failure = err;
      }
      clearTimeout(cancelTimer);
      for (const call of calls.values()) logCall(call);
      calls.clear();
      flush();
      // The turn is over: steps that never reported an end end now.
      thoughts.flush();
      activity.closeOpen();
      // The quota notice can also come as the turn's reply, with a normal end of the turn.
      const usageLimit = antigravityUsageLimit(failure ?? response) ?? (failure || pictures ? null : antigravityQuotaNotice(lastAssistant));
      const outcome = stepLimit ? 'max_turns' : ctx.stopReason ? 'cancelled' :
        failure || usageLimit ? 'error' : STOP_OUTCOMES[response?.stopReason] ?? 'error';
      out.outcomes.push(outcome);
      if (outcome === 'error') {
        if (failure || usageLimit) fail(failure ?? response, usageLimit);
        else {
          out.error = `Antigravity ended the turn (${diagnostic(response?.stopReason ?? 'unknown reason')}).`;
          includeStderr = true;
        }
      }
      if (outcome === 'success' && out.outcomes.length === 1) out.summary = lastAssistant || null;
      log('result', `${outcome === 'success' ? 'Finished' : 'Ended'} · ${out.turns} steps · uses your Google AI plan quota`);
      const next = outcome === 'success' ? onTurnEnd() : null;
      text = typeof next === 'string' ? next : next?.text;
      limited = Boolean(next?.limited);
      steps = 0;
      lastAssistant = '';
    }
  } catch (err) {
    flush();
    out.outcomes.push(ctx.stopReason ? 'cancelled' : 'error');
    if (checkOnly) out.checkFailure = checkFailure(err, Boolean(connection && !caps));
    if (!ctx.stopReason) fail(err);
  } finally {
    clearInterval(flushTimer);
    clearTimeout(cancelTimer);
    ctx.conversation = null;
    ctx.abort.signal.removeEventListener('abort', onAbort);
    try {
      if (connection) await closeAntigravity(connection, caps, sessionId);
      if (out.outcomes.includes('success')) saveAntigravityToken(profile);
    } catch {
      log('warning', 'Could not save the Antigravity sign-in recovery copy.');
    } finally {
      if (includeStderr && connection) {
        const tail = diagnostic(connection.stderrTail.join('')).trim().split(/\r?\n/).slice(-3)
          .map((line) => clip(line, 500)).join('\n');
        if (tail) out.error += `\n${tail}`;
      }
      grant?.revoke();
    }
  }
  return out;
}
