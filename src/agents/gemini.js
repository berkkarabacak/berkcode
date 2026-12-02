import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { geminiUsageLimit } from './usageLimit.js';
import { ensureGeminiSettings, geminiCommand, geminiEnv, geminiStatus, GEMINI_SIGN_IN, GEMINI_UNAVAILABLE, invalidateGeminiStatus, isGeminiAuthError } from './geminiInfo.js';
import { killTree } from './processes.js';
import { grantMemoryAccess } from '../mcpHttp.js';
import { MEMORY_SERVER, MEMORY_TOOL, SEARCH_TOOL } from '../memoryTools.js';
import { describeToolUse, clip } from '../logFormat.js';
import { redact } from '../redact.js';

const stop = (child) => killTree(child, { group: process.platform !== 'win32' });
const TOOL_NAMES = { run_shell_command: 'Bash', read_file: 'Read', write_file: 'Write', replace: 'Edit', glob: 'Glob', grep_search: 'Grep' };
const toolFailure = (text) => /^Error executing tool\b/i.test(text ?? '');

function describeGeminiTool(name, input) {
  if (name === `mcp_${MEMORY_SERVER}_memory` || name === 'memory') return describeToolUse(MEMORY_TOOL, input);
  if (name === `mcp_${MEMORY_SERVER}_memory_search` || name === 'memory_search') return describeToolUse(SEARCH_TOOL, input);
  return describeToolUse(TOOL_NAMES[name] ?? name, input);
}

export async function runGeminiConversation({ ctx, projectId, folder, limits, prompt, freshPrompt = prompt, resumeId, runId, log, memoryWritten, onTurnEnd, systemAppend = '', home, initialTurnSteps = 0, initialTurnLimited = true }) {
  const out = { sessionId: null, resumed: false, resumeFailedReason: null, outcomes: [], summary: null, turns: 0, error: null, fatal: false, costTotal: null, model: limits.model ?? null };
  const cmd = geminiCommand();
  let status = await geminiStatus({ home });
  if (status.installed && !status.loggedIn) status = await geminiStatus({ home, refresh: true });
  if (!cmd || (!status.loggedIn && status.message !== GEMINI_UNAVAILABLE)) {
    return { ...out, fatal: true, error: status.message, outcomes: ['error'] };
  }

  // Auto lets Gemini choose the strongest model that fits the request and the account.
  const model = limits.model || status.preferredModel || 'auto';
  const grant = grantMemoryAccess({ projectId, changedBy: `run #${runId}`, onWrite: (p) => memoryWritten.add(p) });
  const safe = (value) => redact(String(value ?? '').replaceAll(grant.url, '[memory address]')
    .replace(/(?:\bAIza[\w-]{30,}|\bya29\.[\w.-]+|\b1\/\/[\w-]{15,})/g, '[REDACTED]'));
  const rules = systemAppend.trim().replaceAll(MEMORY_TOOL, 'memory').replaceAll(SEARCH_TOOL, 'memory_search');
  let child;
  let steps = initialTurnSteps;
  let limited = initialTurnLimited;
  const interrupt = () => stop(child);
  ctx.conversation = { interrupt };
  ctx.abort.signal.addEventListener('abort', interrupt);

  const runTurn = (text, sessionId, env) => new Promise((resolve) => {
    const turn = { sessionId: null, status: null, error: '', stderr: '', answer: '', limit: null, forcedLimit: false, switched: false };
    // The pinned CLI loads user settings first. Then --skip-trust enables tools in the project folder.
    const args = ['--output-format', 'stream-json', '--skip-trust', '--approval-mode', 'yolo', '--model', model,
      '--allowed-mcp-server-names', MEMORY_SERVER, ...(sessionId ? ['--resume', sessionId] : [])];
    const processHandle = spawn(cmd.command, [...cmd.args, ...args], {
      cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    child = processHandle;
    if (ctx.stopReason) interrupt();
    processHandle.stdin.on('error', () => {});
    processHandle.stdin.end(rules ? `${rules}\n\n${text}` : text);
    processHandle.stderr.on('data', (data) => {
      turn.stderr = (turn.stderr + data).slice(-16_000);
    });

    let buffer = '';
    const flush = () => {
      if (buffer.trim()) log('assistant', safe(buffer.trim()));
      buffer = '';
    };
    const timer = setInterval(flush, 2500);
    const diagnose = (ev) => {
      const limit = toolFailure(ev.error?.message ?? ev.message) ? null : geminiUsageLimit(ev);
      if (limit && (!turn.limit || limit.resetAt)) turn.limit = limit;
      turn.error = ev.error?.message ?? ev.message ?? turn.error;
      turn.errorType = ev.error?.type ?? turn.errorType;
    };
    const lines = readline.createInterface({ input: processHandle.stdout });
    lines.on('line', (line) => {
      if (turn.forcedLimit || turn.switched) return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (!ev?.type) return;
      if (ctx.stopReason && (ctx.stopReason !== 'shutdown' || ev.type !== 'init')) return;
      ctx.touch?.();
      switch (ev.type) {
        case 'init':
          turn.sessionId = ev.session_id;
          if (sessionId && turn.sessionId !== sessionId) {
            turn.switched = true;
            interrupt();
            break;
          }
          if (turn.sessionId) ctx.rememberSession?.(turn.sessionId);
          out.model = ev.model || model;
          log('system', `Gemini ${sessionId ? 'continues its previous session' : 'started a new session'} · model ${safe(out.model)} · session ${safe(turn.sessionId)}`);
          break;
        case 'message':
          if (ev.role === 'assistant' && typeof ev.content === 'string') {
            buffer += ev.content;
            turn.answer += ev.content;
          }
          break;
        case 'tool_use': {
          flush();
          turn.answer = '';
          steps++;
          out.turns++;
          const entry = describeGeminiTool(String(ev.tool_name ?? 'tool'), ev.parameters ?? {});
          log(entry.type, safe(entry.content));
          if (limited && limits.maxTurns && steps > limits.maxTurns) {
            turn.forcedLimit = true;
            log('warning', `The step limit (${limits.maxTurns} steps) was reached, so the session is being stopped.`);
            interrupt();
          }
          break;
        }
        case 'tool_result': {
          const text = ev.status === 'error' ? ev.error?.message || ev.output : ev.output;
          if (text) log(ev.status === 'error' ? 'tool_error' : 'tool_result', clip(safe(text), 1500));
          break;
        }
        case 'error':
          diagnose(ev);
          break;
        case 'result':
          turn.status = ev.status;
          if (ev.status === 'error') diagnose(ev);
          out.model = Object.keys(ev.stats?.models ?? {}).at(-1) ?? out.model;
          break;
        default:
          break;
      }
    });
    processHandle.on('error', (err) => { turn.error = err.message; });
    processHandle.on('close', (code) => {
      clearInterval(timer);
      flush();
      child = null;
      resolve({ ...turn, code });
    });
  });

  try {
    ensureGeminiSettings(home);
    const env = geminiEnv(home, grant.url);
    let sessionId = resumeId || null;
    let text = sessionId ? prompt : freshPrompt;
    while (text && !ctx.stopReason) {
      const turn = await runTurn(text, sessionId, env);
      const problem = turn.error || turn.stderr.trim().split('\n').at(-1) || `Gemini CLI stopped (exit code ${turn.code ?? 'unknown'}).`;
      const diagnostic = { type: turn.errorType, message: `${turn.error}\n${turn.stderr}` };
      if (!ctx.stopReason && sessionId && (turn.switched || (!turn.sessionId && /error resuming session/i.test(diagnostic.message)))) {
        out.resumeFailedReason = safe(turn.switched ? 'Gemini opened a different session.' : problem);
        log('warning', `The previous Gemini session could not be continued (${out.resumeFailedReason}). Starting a fresh session with the project memory.`);
        sessionId = null;
        text = freshPrompt;
        continue;
      }
      if (!out.outcomes.length) out.resumed = Boolean(sessionId);
      sessionId = turn.sessionId ?? sessionId;
      out.sessionId = sessionId;
      const outcome = ctx.stopReason ? 'cancelled'
        : turn.forcedLimit || turn.code === 53 || /max(?:imum)? session turns/i.test(turn.error) ? 'max_turns'
          : turn.status === 'success' && turn.code === 0 ? 'success' : 'error';
      out.outcomes.push(outcome);
      if (outcome === 'success' && out.outcomes.length === 1) out.summary = safe(turn.answer.trim()) || null;
      log('result', `${outcome === 'success' ? 'Finished' : `Ended (${outcome.replace('_', ' ')})`} · ${out.turns} steps · uses your Google account quota`);
      if (outcome === 'error') {
        const stderrLimit = toolFailure(turn.error) ? null : geminiUsageLimit(diagnostic);
        out.usageLimit = turn.limit?.resetAt ? turn.limit : stderrLimit ?? turn.limit;
        if (out.usageLimit) out.interruptedSteps = steps;
        else if (turn.code === 41 || isGeminiAuthError(`${turn.errorType} ${diagnostic.message}`)) {
          out.fatal = true;
          out.error = GEMINI_SIGN_IN;
          invalidateGeminiStatus(home);
        } else out.error = `Gemini CLI reported a problem: ${clip(safe(problem), 1500)}`;
        break;
      }
      const next = outcome === 'success' ? onTurnEnd() : null;
      text = typeof next === 'string' ? next : next?.text;
      limited = Boolean(next?.limited);
      steps = 0;
    }
  } finally {
    interrupt();
    ctx.conversation = null;
    ctx.abort.signal.removeEventListener('abort', interrupt);
    grant.revoke();
  }
  return out;
}
