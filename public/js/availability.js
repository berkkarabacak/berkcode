// feat/agent-stand-in: shared by the server and the browser. When an agent runs out of usage or credit, another agent
// takes its new work (src/availability.js). The owner chooses which agents may do that, and in which order.

/** The agents a stand-in can be, in the order the owner sees them. Claude and OpenRouter cost money. */
export const STAND_IN_AGENTS = ['codex', 'antigravity', 'kimi', 'claude', 'openrouter'];
export const PAID_AGENTS = ['claude', 'openrouter'];
/** Paid agents take part only when the owner adds them. */
export const DEFAULT_STAND_IN_ORDER = ['codex', 'antigravity', 'kimi'];

/**
 * The stored order (a JSON array of agent ids, or an array): known agents only, each once. Anything that is not a list
 * gives the default; an empty list means no agent stands in.
 */
export function parseStandInOrder(value) {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [...DEFAULT_STAND_IN_ORDER];
    }
  }
  if (!Array.isArray(list)) return [...DEFAULT_STAND_IN_ORDER];
  return [...new Set(list.filter((agent) => STAND_IN_AGENTS.includes(agent)))];
}
