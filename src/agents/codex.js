// Runs one ChatGPT session by driving OpenAI's Codex CLI ("codex exec --json"), signed in with the owner's ChatGPT
// account, so the work is covered by the ChatGPT subscription. Each prompt is one "codex exec" process; follow-up
// messages continue the same Codex thread with "codex exec resume <thread>". The project memory is attached as an MCP
// server over HTTP (src/mcpHttp.js), and the app's standing rules go in as developer instructions.
import { recentlyRefused, rememberRefusal } from './modelRefusal.js';

import { checkFailure, modelRefused } from './checkFailure.js';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { matchPicturePaths, pictureReport } from './pictureEvents.js';
import { codexUsageLimit } from './usageLimit.js';
import {
  codexCommand, codexEnv, codexStatus, openAiStatus, codexBaseArgs, explainCodexError, explainOpenAiCodexError,
  invalidateCodexStatus, invalidateOpenAiStatus, codexHome,
} from './codexInfo.js';
// feat/agent-credits: ChatGPT's rate limits (how much of its usage is left), from the session file after each turn.
import { codexReadingOfEvent, readCodexSessionRateLimits } from '../credits.js';
import { openAiUsageCost } from '../openaiApi.js';
import { budgetPaused } from '../projects.js';
import { killTree } from './processes.js';
import { grantMemoryAccess } from '../mcpHttp.js';
import { MEMORY_SERVER, MEMORY_TOOL, SEARCH_TOOL } from '../memoryTools.js';
import { describeToolUse, clip } from '../logFormat.js';
import { redact } from '../redact.js';
import { NO_STEPS, addUsage, codexStepKind, usageSince } from '../activity.js';

// The session decision and exec must agree when a pin disappeared or the plan refused it.
export function codexModelChoice(status, pin, home, apiKey) {
  const offered = status?.models ?? [];
  const missing = Boolean(pin && offered.length && !offered.some(m => m.id === pin));
  const requested = (!missing && pin) || status?.preferredModel || null;
  const cliDefault = offered.find(m => m.isDefault) ?? offered[0];
  const refusalKey = `codex_refused:${apiKey ? 'api' : home ?? 'main'}:${requested}`;
  const refused = requested && recentlyRefused(refusalKey);
  return { missing, requested, cliDefault, refusalKey, refused, actual: refused ? cliDefault?.id : requested };
}

/** Extra rules for Codex, on top of the app's standing rules. */
export const CODEX_RULES = [
  `- The memory tools are the tools "memory" and "memory_search" of the MCP server "${MEMORY_SERVER}".`,
  '- Run commands in the foreground and give long ones a timeout. Do not leave servers or watchers running when you finish.',
].join('\n');

/** Kills a run's Codex process and, on Linux, everything it started (it runs in a process group of its own). */
const stop = (child) => killTree(child, { group: process.platform !== 'win32' });
const toml = (s) => JSON.stringify(String(s));
const KINDS = { add: 'new', delete: 'deleted', update: 'edited' };

// Keep Code Mode's exec wrapper: 0.179 dispatches the image tool through it.
// Apps, plugins, browser and desktop access are already disabled by codexBaseArgs.
const PICTURE_DISABLED_FEATURES = [
  'hooks', 'shell_snapshot', 'in_app_local_automation', 'multi_agent', 'goals', 'sleep_tool',
  'model_catalog_lookup', 'tool_suggest', 'auth_elicitation', 'skill_mcp_dependency_install',
  'mcp_connection_sharing', 'memories', 'external_agent_memory_import', 'remote_plugin', 'plugin_sharing',
];

/** The command line for one prompt: a new thread, or the next prompt of thread `resumeId`. The prompt comes on stdin. */
export function codexExecArgs({ folder, model, effort, memoryUrl, instructions, resumeId = null, pictures = false }) {
  const c = (key, value) => ['-c', `${key}=${value}`];
  return [
    'exec', '--json', '--skip-git-repo-check', '--cd', folder,
    // A read-only sandbox still allows shell reads. Disable the shell tool itself.
    '--sandbox', pictures ? 'read-only' : 'danger-full-access',
    ...(pictures ? ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--no-subagents',
      ...PICTURE_DISABLED_FEATURES.flatMap(feature => ['--disable', feature]),
      ...c('mcp_servers', '{}'),
      ...c('features.shell_tool', 'false'), ...c('features.view_image', 'false'), ...c('model_provider', '"openai"'), ...c('forced_login_method', '"chatgpt"'),
      ...c('features.image_generation', 'true'), ...c('web_search', '"disabled"')] : []),
    ...codexBaseArgs(),
    ...c('approval_policy', '"never"'),
    ...c('developer_instructions', toml(instructions)),
    ...(memoryUrl && !pictures ? [
      ...c(`mcp_servers.${MEMORY_SERVER}.url`, toml(memoryUrl)),
      ...c(`mcp_servers.${MEMORY_SERVER}.startup_timeout_sec`, '30'),
      ...c(`mcp_servers.${MEMORY_SERVER}.tool_timeout_sec`, '120'),
      ...c(`mcp_servers.${MEMORY_SERVER}.default_tools_approval_mode`, '"approve"'),
    ] : []),
    // Each project has its own memory in the app: Codex's own memories would carry things from one project to another.
    ...c('memories.generate_memories', 'false'),
    ...c('memories.use_memories', 'false'),
    ...c('history.persistence', '"none"'),
    ...(model ? ['--model', model] : []),
    ...(effort ? c('model_reasoning_effort', toml(effort)) : []),
    ...(resumeId ? ['resume', resumeId] : []),
    '-',
  ];
}

function describeMcpCall(item) {
  if (item.server === MEMORY_SERVER) return describeToolUse(item.tool === 'memory_search' ? SEARCH_TOOL : MEMORY_TOOL, item.arguments ?? {});
  return { type: 'tool', content: clip(`${item.server}.${item.tool} ${JSON.stringify(item.arguments ?? {})}`, 600) };
}

function describeChanges(item, folder) {
  const files = (item.changes ?? []).map((c) => {
    const p = String(c.path ?? '');
    const rel = path.isAbsolute(p) && !path.relative(folder, p).startsWith('..') ? path.relative(folder, p) : p;
    return `${rel.replace(/\\/g, '/')} (${KINDS[c.kind] ?? c.kind})`;
  });
  return clip(`Changed ${files.length ? files.join(', ') : 'files'}${item.status === 'failed' ? ' (failed)' : ''}`, 800);
}

/** The most telling line of what Codex wrote to its error output (its own log lines start with a timestamp). */
function stderrProblem(stderr) {
  const lines = String(stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const plain = lines.filter((l) => !/^\d{4}-\d{2}-\d{2}T/.test(l));
  return (plain.at(-1) ?? lines.at(-1) ?? '').replace(/^error:\s*/i, '') || null;
}

/**
 * The token counters of a turn.completed event. Codex reports the thread's running totals (its total token usage,
 * also after "exec resume"), so a run counts the difference to the previous reading of the same thread.
 */
function codexUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const n = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  return { input: n(usage.input_tokens), output: n(usage.output_tokens), reasoning: n(usage.reasoning_output_tokens), cached: n(usage.cached_input_tokens) };
}

/**
 * Runs one ChatGPT session. Returns a result in the shape shared by all agents:
 * A blocked turn can also return usageLimit with a vendor reset time, if known.
 */
export async function runCodexConversation({ ctx, pictures = false, picturePaths = [], pictureAccount, checkOnly = false, projectId, folder, limits, prompt, freshPrompt = prompt, resumeId, runId, log, memoryWritten, onTurnEnd, systemAppend = '', home, initialTurnSteps = 0, initialTurnLimited = true,
  steps = NO_STEPS, usageBaseline = null, apiKey = false, onCost = null }) {
  const out = { sessionId: null, resumed: false, resumeFailedReason: null, outcomes: [], summary: null, turns: 0, error: null, fatal: false, costTotal: null, model: limits.model ?? null, monthlyLimit: false };
  if (pictures && (apiKey || resumeId || pictureAccount?.type !== 'chatgpt' || pictureAccount.home !== (home ?? codexHome()))) {
    throw new Error('Pictures require a freshly checked ChatGPT account.');
  }
  const statusCheck = apiKey ? openAiStatus : codexStatus;
  const cmd = codexCommand();
  if (!cmd) {
    out.fatal = true;
    out.error = (await statusCheck({ home }).catch(() => null))?.message ?? 'Codex CLI is not installed. Open Settings → ChatGPT and press "Install Codex CLI", then start the run again.';
    out.outcomes.push('error');
    return out;
  }

  // Picture jobs use a separate account/read check and enforce ChatGPT login on exec.
  let status = pictures ? null : await statusCheck({ home }).catch(() => null);
  if (status?.installed && !status.loggedIn) status = await statusCheck({ refresh: true, home }).catch(() => null);
  // Not signed in with ChatGPT (or signed in with an API key, which is billed per use): say so right away, instead of
  // after Codex has retried for half a minute. When the check itself did not get an answer, the run still tries.
  if (status?.installed && !status.loggedIn && !/did not respond/i.test(status.message ?? '')) {
    out.fatal = true;
    if (apiKey) out.errorKind = 'auth';
    out.error = status.message;
    out.outcomes.push('error');
    return out;
  }

  // Honor listed pins, otherwise use the newest version in the CLI default's family and variant.
  const agentName = apiKey ? 'OpenAI API' : 'ChatGPT';
  const offered = status?.models ?? [];
  const { missing, requested, cliDefault, refusalKey, refused } = codexModelChoice(status, limits.model, home, apiKey);
  let model = requested;
  if (missing) log('warning', `${agentName} does not offer the model "${limits.model}" right now. Using the newest model in its default line.`);
  if (refused) {
    out.usedDefaultAfterRefusal = true;
    log('warning', `${agentName} recently refused "${model}" on this account. Using the Codex default for this session.`);
    model = null;
  }
  const info = model ? offered.find(m => m.id === model) : cliDefault;
  let effort = limits.effort || null;
  if (effort && info?.efforts?.length && !info.efforts.includes(effort)) {
    log('warning', `The model ${info.name} has no "${effort}" reasoning level, so its default (${info.defaultEffort ?? 'its own'}) is used.`);
    effort = null;
  }
  out.model = model ?? info?.id ?? null;

  const grant = checkOnly || pictures ? null : grantMemoryAccess({ projectId, changedBy: `run #${runId}`, onWrite: (p) => memoryWritten.add(p) });
  const instructions = pictures ? systemAppend : checkOnly ? 'Reply directly without using tools.' : `${String(systemAppend).trim()}\n${CODEX_RULES}`.trim();
  const env = codexEnv(home, { apiKey });
  if (pictures) {
    for (const key of Object.keys(env)) if (/API_KEY|AUTH_TOKEN|OPENAI_|CODEX_CONFIG/i.test(key)) delete env[key];
    out.imageCalls = 0;
  }

  let current = null;
  let lastAssistant = '';
  let planText = '';
  let announced = false;
  // The step limit counts the steps (commands, file changes, tool calls) of each piece of work: the first prompt and
  // every message from the owner. The short progress-note turn is exempt.
  let limitActive = initialTurnLimited;
  let stepsThisTurn = initialTurnSteps;
  let forcedLimit = false;

  const step = () => {
    out.turns++;
    stepsThisTurn++;
    // No step limit (0 in Settings): maxTurns is null.
    if (limitActive && limits.maxTurns && stepsThisTurn > limits.maxTurns && !forcedLimit && !ctx.stopReason) {
      forcedLimit = true;
      log('warning', `The step limit (${limits.maxTurns} steps) was reached, so the session is being stopped.`);
      if (current) stop(current);
    }
  };

  // Codex numbers its items per "codex exec" process, and every turn is a new process: item ids repeat from turn to
  // turn. So what was seen is kept per turn, and a step's key is the turn's number with the item id.
  let seen = new Map();
  let turnNo = 0;
  // When the previous event of this turn arrived: thinking runs from there to the arrival of a reasoning item.
  let lastEventAt = Date.now();
  const stepKey = (item) => `${turnNo}:${item.id}`;
  const startStep = (item, entry) => steps.start({ key: stepKey(item), kind: codexStepKind(item), label: entry?.content, logSeq: entry?.seq });
  const onItem = (phase, item) => {
    if (pictures && item && (['image_generation', 'image_generation_call'].includes(item.type) ||
        ['image_gen', 'imagegen', 'image_generation', 'image_gen.imagegen'].includes(item.name ?? item.tool))) {
      const args = ['arguments', 'input', 'args'].filter(key => Object.hasOwn(item, key)).map(key => item[key]);
      if (Object.hasOwn(item, 'referenced_image_paths')) args.push(item);
      if (args.some(value => !matchPicturePaths(value, picturePaths))) out.invalidPaths = true;
      if (phase === 'item.completed') {
        const report = pictureReport(item);
        if (report) out.pictureReport = report;
      }
    }
    if (!item?.id) return;
    const state = seen.get(item.id) ?? {};
    seen.set(item.id, state);
    const done = phase === 'item.completed';
    if (item.type === 'reasoning') {
      if (done) {
        steps.thinking(lastEventAt, Date.now());
        lastEventAt = Date.now();
      }
    } else {
      lastEventAt = Date.now();
    }
    switch (item.type) {
      case 'agent_message':
        if (done && item.text?.trim()) {
          lastAssistant = item.text.trim();
          log('assistant', lastAssistant);
        }
        break;
      case 'tool_call':
      case 'image_generation':
      case 'image_generation_call':
        if (pictures && done && !state.done && (item.type !== 'tool_call' || item.tool === 'image_generation')) {
          state.done = true;
          step();
          out.imageCalls++;
        }
        break;
      case 'command_execution':
        if (!state.logged) {
          state.logged = true;
          step();
          startStep(item, log('tool', `$ ${clip(String(item.command ?? ''), 800)}`));
        }
        if (done && !state.done) {
          state.done = true;
          const output = String(item.aggregated_output ?? '').trim();
          const failed = item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0);
          const text = `${output}${failed && item.exit_code != null ? `\n(exit code ${item.exit_code})` : ''}`.trim();
          const result = text ? log(failed ? 'tool_error' : 'tool_result', clip(text, 1500)) : null;
          steps.end(stepKey(item), { status: failed ? 'failed' : 'ok', exitCode: item.exit_code ?? null, outputChars: String(item.aggregated_output ?? '').length, resultSeq: result?.seq });
        }
        break;
      case 'file_change':
        if (!state.logged) {
          state.logged = true;
          step();
          startStep(item, log('tool', describeChanges(item, folder)));
        }
        if (done && !state.done) {
          state.done = true;
          steps.end(stepKey(item), { status: item.status === 'failed' ? 'failed' : 'ok' });
        }
        break;
      case 'mcp_tool_call':
        if (!state.logged) {
          state.logged = true;
          step();
          const entry = describeMcpCall(item);
          startStep(item, log(entry.type, entry.content));
        }
        if (done && !state.done) {
          state.done = true;
          const failed = item.status === 'failed' || Boolean(item.error);
          const result = failed ? log('tool_error', clip(String(item.error?.message ?? 'The tool call failed.'), 1500)) : null;
          steps.end(stepKey(item), { status: failed ? 'failed' : 'ok', resultSeq: result?.seq });
        }
        break;
      case 'web_search':
        if (!state.logged) {
          state.logged = true;
          step();
          startStep(item, log('tool', `Web search "${clip(String(item.query ?? ''), 300)}"`));
        }
        if (done && !state.done) {
          state.done = true;
          steps.end(stepKey(item), { status: item.status === 'failed' ? 'failed' : 'ok' });
        }
        break;
      case 'todo_list': {
        const text = (item.items ?? []).map((t) => `${t.completed ? '[x]' : '[ ]'} ${t.text}`).join('\n');
        if (text && text !== planText) {
          planText = text;
          log('tool', `To-do list:\n${text}`);
        }
        break;
      }
      case 'error':
        // Switching from WebSockets to HTTPS is Codex's own business, not a problem for the owner.
        if (!state.logged && !/^Falling back from WebSockets/i.test(String(item.message ?? ''))) {
          state.logged = true;
          log('warning', clip(redact(String(item.message ?? 'Codex reported a problem.')), 600));
        }
        break;
      default:
        break; // its reasoning, and kinds of items newer than this code
    }
  };

  /** One prompt: a "codex exec" process. Resolves when it has ended, with what it reported. */
  const runTurn = (text, threadId) =>
    new Promise((resolve) => {
      const turn = { threadId: null, started: false, completed: false, failed: null, lastError: null, stderr: '', usage: null };
      seen = new Map();
      turnNo++;
      lastEventAt = Date.now();
      const child = spawn(cmd.command, [...cmd.args, ...codexExecArgs({ folder, pictures, model, effort, memoryUrl: grant?.url, instructions, resumeId: threadId })], {
        cwd: folder,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      current = child;
      if (ctx.stopReason) stop(child);
      const stderr = [];
      child.stderr.on('data', (d) => {
        stderr.push(String(d));
        if (stderr.length > 40) stderr.shift();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(text);
      const lines = readline.createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let ev;
        try {
          ev = JSON.parse(line);
          if (!ev || typeof ev.type !== 'string') throw new Error('Invalid event');
        } catch {
          turn.invalidEvent = true;
          return;
        }
        // Stopped by the app: what it still reports while it ends is not shown (nor counted).
        if (turn.switched || forcedLimit) return;
        // Every event is a sign of work (the check for a stuck agent, src/stuck.js).
        ctx.touch?.();
        // feat/agent-credits: a Codex version that puts its rate limits in the event stream too.
        if (!apiKey && line.includes('"rate_limits"')) {
          const reading = codexReadingOfEvent(ev);
          if (reading && !(out.rateLimits?.at > reading.at)) out.rateLimits = reading;
        }
        switch (ev.type) {
          case 'thread.started':
            steps.promptSent(); // feat/activity-log: the CLI is up and has the prompt; its start-up was setup
            turn.threadId = ev.thread_id ?? null;
            if (threadId && turn.threadId && turn.threadId !== threadId) {
              // A new session instead of the one asked for: it would work from the short follow-up message alone,
              // without the project's memory, so it is stopped at once and a proper fresh session is started.
              turn.switched = true;
              stop(child);
              break;
            }
            if (!announced && turn.threadId) {
              ctx.rememberSession?.(turn.threadId);
              announced = true;
              const name = offered.find((m) => m.id === out.model)?.name ?? out.model ?? 'default';
              log('system', `${agentName} ${threadId ? 'continues its previous session' : 'started a new session'} · model ${name} · reasoning ${effort ?? 'default'} · session ${turn.threadId}`);
            }
            break;
          case 'turn.started':
            turn.started = true;
            lastEventAt = Date.now();
            break;
          case 'item.started':
          case 'item.updated':
          case 'item.completed':
            onItem(ev.type, ev.item);
            break;
          case 'turn.completed':
            turn.completed = true;
            turn.usage = codexUsage(ev.usage);
            break;
          case 'turn.failed':
            turn.failed = String(ev.error?.message ?? 'The turn failed.');
            turn.failedLimit = codexUsageLimit(ev);
            if (pictures) out.diagnostic = redact(turn.failed);
            break;
          case 'error':
            // "Reconnecting... 2/5" notices are retries, not the end; the last error before the end is.
            if (!/^Reconnecting\b/i.test(String(ev.message ?? ''))) {
              turn.lastError = String(ev.message ?? ev.error?.message ?? '');
              if (pictures) out.diagnostic = redact(turn.lastError);
              const limit = codexUsageLimit(ev);
              if (limit && (!turn.errorLimit || limit.resetAt)) turn.errorLimit = limit;
            }
            break;
          default:
            break;
        }
      });
      // Done when the output has been read to the end and the process has ended; or at once when it could not start.
      let pending = 2;
      let settled = false;
      const finish = (now = false) => {
        if (settled || (!now && --pending > 0)) return;
        settled = true;
        if (current === child) current = null;
        turn.stderr = stderr.join('');
        resolve(turn);
      };
      lines.on('close', () => finish());
      child.on('close', (code) => {
        turn.code = code;
        finish();
      });
      child.on('error', (err) => {
        turn.lastError = err.message;
        if (!child.pid) finish(true);
      });
    });

  const problemOf = (turn) => turn.failed || turn.lastError || stderrProblem(turn.stderr) || `Codex CLI stopped (exit code ${turn.code ?? 'unknown'}).`;
  const limitOf = (turn) => {
    const limits = [turn.failedLimit, turn.errorLimit, pictures ? null : codexUsageLimit(problemOf(turn))];
    return limits.find((limit) => limit?.resetAt) ?? limits.find(Boolean);
  };
  const fail = (message, usageLimit) => {
    if (usageLimit) {
      out.usageLimit = usageLimit;
      out.interruptedSteps = stepsThisTurn;
      return;
    }
    const e = apiKey ? explainOpenAiCodexError(message, out.model) : explainCodexError(message, out.model);
    out.error = e.text;
    out.fatal = e.fatal;
    if (apiKey && e.errorKind) out.errorKind = e.errorKind;
    if (e.code === 'auth') (apiKey ? invalidateOpenAiStatus : invalidateCodexStatus)(home);
  };

  ctx.conversation = { interrupt: () => current && stop(current) };
  const onAbort = () => current && stop(current);
  ctx.abort.signal.addEventListener('abort', onAbort);

  try {
    let threadId = resumeId || null;
    // A fresh session (also when continuing the old one failed) needs the full first prompt with the memory snapshot.
    let text = resumeId ? prompt : freshPrompt;
    let first = true;
    const threadTotals = new Map();
    while (text && !ctx.stopReason) {
      const before = out.turns;
      let turn = await runTurn(text, threadId);
      // A plan rejection precedes work. Never replay a turn that has already run tools.
      if (model && !turn.completed && !turn.usage && before === out.turns && !ctx.stopReason &&
          !limitOf(turn) && modelRefused(problemOf(turn))) {
        out.usedDefaultAfterRefusal = true;
        log('warning', `${agentName} refused "${model}" on this account. Retrying once with the Codex default and skipping the refused model for 24 hours.`);
        try {
          rememberRefusal(refusalKey, checkOnly);
        } catch {
          log('warning', 'Could not save the model refusal. The next session may try it again.');
        }
        model = null; // Omit --model for this and all later turns of the session.
        out.model = cliDefault?.id ?? null;
        if (effort && cliDefault?.efforts?.length && !cliDefault.efforts.includes(effort)) effort = null;
        announced = false;
        turn = await runTurn(text, threadId);
      }
      // The turn has ended: its steps that never reported an end end now. Its tokens: what the thread used since the
      // previous reading (in this run, or at the end of the run that left this thread).
      steps.closeOpen();
      const thread = turn.threadId ?? threadId;
      // feat/agent-credits: Codex writes its rate limits (used percent and reset time of each usage window) into the
      // thread's session file with every model reply. The newest one is the account's reading.
      if (!apiKey && !pictures && thread) {
        const reading = await readCodexSessionRateLimits(home ?? codexHome(), thread);
        if (reading && !(out.rateLimits?.at > reading.at)) out.rateLimits = reading;
      }
      let turnUsage = null;
      if (turn.usage && thread) {
        const previous = threadTotals.get(thread) ?? (usageBaseline?.session === thread ? usageBaseline : null);
        // A continued thread without the reading from the end of the last run (the first run after an update that
        // brought the activity log): its counters hold the earlier runs too, so this run's share is not known.
        if (!previous && thread === resumeId) out.usageUnknown = true;
        else {
          turnUsage = usageSince(turn.usage, previous);
          out.usage = addUsage(out.usage ?? {}, turnUsage);
        }
        threadTotals.set(thread, turn.usage);
        out.sessionUsage = { session: thread, ...turn.usage };
      }
      if (apiKey && turn.usage) {
        // Codex reports the thread's running totals, so only this turn's share is priced. Without the earlier reading
        // the whole total is priced: the estimate can then only be too high, which keeps the spending caps safe.
        const used = turnUsage ?? turn.usage;
        const priced = await openAiUsageCost(out.model, { input_tokens: used.input, cached_input_tokens: used.cached, output_tokens: used.output });
        out.costTotal = (out.costTotal ?? 0) + priced.cost;
        onCost?.(out.costTotal, priced.cost);
      } else if (apiKey && turn.completed) {
        log('warning', 'Codex did not report token usage for one turn, so its cost is missing from the estimate.');
      }
      out.monthlyLimit = apiKey && budgetPaused('openai');
      const budgetReached = apiKey && turn.completed && !ctx.stopReason && !forcedLimit &&
        (out.monthlyLimit || (limits.budgetUsd != null && out.costTotal >= limits.budgetUsd));
      const usageLimit = turn.completed ? null : limitOf(turn);
      if (first && threadId && (turn.switched || !turn.started) && !ctx.stopReason) {
        const reason = turn.switched ? `Codex opened a new session instead of ${threadId}` : problemOf(turn);
        const kind = turn.switched ? 'error' : (apiKey ? explainOpenAiCodexError : explainCodexError)(reason, out.model).code;
        if (kind === 'auth' || usageLimit) {
          out.outcomes.push('error');
          fail(reason, usageLimit);
          break;
        }
        // The old thread could not be continued (for example its files are gone): start a fresh one.
        out.resumeFailedReason = reason;
        log('warning', `The previous ${agentName} session could not be continued (${redact(reason)}). Starting a fresh session instead; memory carries the project state.`);
        threadId = null;
        text = freshPrompt;
        announced = false;
        first = false;
        continue;
      }
      if (first) {
        out.resumed = Boolean(threadId);
        first = false;
      }
      threadId = turn.threadId ?? threadId;
      out.sessionId = threadId;
      const outcome = forcedLimit ? 'max_turns' : ctx.stopReason ? 'cancelled' : budgetReached ? 'max_budget' : turn.completed ? 'success' : 'error';
      out.outcomes.push(outcome);
      if (outcome === 'success' && out.outcomes.length === 1) out.summary = lastAssistant || null;
      const billing = apiKey ? `about $${(out.costTotal ?? 0).toFixed(6)} from your OpenAI credits` : 'included in your ChatGPT subscription';
      log('result', `${outcome === 'success' ? 'Finished' : `Ended (${outcome.replace('_', ' ')})`} · ${out.turns} steps · ${billing}`);
      if (outcome === 'error') {
        if (checkOnly) {
          out.checkFailure = checkFailure(problemOf(turn));
          if (out.checkFailure === 'inconclusive' && (turn.invalidEvent || turn.code === 0)) out.checkFailure = 'unreadable events';
        }
        fail(problemOf(turn), usageLimit);
        break;
      }
      const next = outcome === 'success' ? onTurnEnd() : null;
      text = next == null ? null : typeof next === 'string' ? next : next.text;
      limitActive = Boolean(next && typeof next === 'object' && next.limited);
      stepsThisTurn = 0;
    }
  } catch (err) {
    if (!out.outcomes.length) out.outcomes.push('error');
    fail(err.message);
  } finally {
    grant?.revoke();
    ctx.abort.signal.removeEventListener('abort', onAbort);
    ctx.conversation = null;
    if (current) stop(current);
  }
  return out;
}
