import { MEMORY_TOOL, SEARCH_TOOL } from '../memoryTools.js';
import { describeToolUse, clip } from '../logFormat.js';

const MEMORY_COMMANDS = new Set(['view', 'create', 'str_replace', 'insert', 'delete', 'rename']);

/** An ACP tool call can arrive before its input. */
export const hasInput = (input) => Boolean(input && typeof input === 'object' && Object.keys(input).length > 0);

export function describeAcpTool(call) {
  const input = hasInput(call.rawInput) ? call.rawInput : {};
  const title = String(call.title ?? '');
  const memoryPath = String(input.path ?? input.old_path ?? '');
  if (/memory_search/.test(title) || (/agent_memory/.test(title) && input.query)) return describeToolUse(SEARCH_TOOL, input);
  if (/agent_memory/.test(title) || (MEMORY_COMMANDS.has(input.command) && memoryPath.startsWith('/memories'))) {
    return input.command ? describeToolUse(MEMORY_TOOL, input) : { type: 'memory', content: 'Memory tool' };
  }
  const command = input.command ?? input.cmd;
  if ((call.kind === 'execute' || /^(bash|shell|powershell)/i.test(title)) && typeof command === 'string') return { type: 'tool', content: `$ ${clip(command, 800)}` };
  const location = call.locations?.[0]?.path;
  // Tool titles and inputs can use different path separators.
  const same = (s) => String(s).replace(/\\/g, '/').toLowerCase();
  const detail = [input.path, input.file_path, input.pattern, input.query, input.url, location].find(
    (v) => typeof v === 'string' && v && !same(title).includes(same(v)) && !same(title).includes(same(v).split('/').pop())
  );
  const label = `${title || call.kind || 'tool'}${detail ? ` ${detail}` : ''}`;
  return { type: 'tool', content: clip(label, 600) };
}

export function toolResultText(update) {
  const parts = [];
  for (const c of update.content ?? []) {
    if (c.type === 'content' && c.content?.type === 'text') parts.push(c.content.text);
    else if (c.type === 'diff') parts.push(`Changed ${c.path}`);
  }
  if (!parts.length && update.rawOutput != null) parts.push(typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput));
  return parts.join('\n').trim();
}
