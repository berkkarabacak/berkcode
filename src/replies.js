// The reply that an MCP client gets (src/controlMcp.js), read back from the log entries of one turn of the agent (the
// types that src/logFormat.js and the agents write: assistant, tool, memory, tool_result, warning, result, ...).
// While they work, agents say what they are about to do ("The syntax check passed. Now the tests."); only what they
// say after their last step is the answer. get_conversation still shows everything.

/**
 * The agent's final message in `turn` (log entries in order): its text after the last tool call. Memory writes,
 * warnings and the closing result are not tool calls, so an answer followed by a progress note is still found. A turn
 * without tool calls is all reply. When there is no text after the last tool call, the last text before it is the
 * reply. `earlier`: how many of the agent's texts in the turn are not in the reply.
 */
export function finalMessage(turn) {
  const said = turn.filter((l) => l.type === 'assistant');
  let last = turn.slice(turn.findLastIndex((l) => l.type === 'tool') + 1).filter((l) => l.type === 'assistant');
  if (!last.length) last = said.slice(-1);
  return { text: last.map((l) => l.content).join('\n\n').trim(), earlier: said.length - last.length };
}
