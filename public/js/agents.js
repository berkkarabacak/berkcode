export const AGENTS = [
  { id: 'codex', page: 'chatgpt', label: 'ChatGPT', subscription: true, description: 'Uses your ChatGPT subscription through Codex CLI. No per-use cost.' },
  { id: 'kimi', page: 'kimi', label: 'Kimi', subscription: true, description: 'Uses your Kimi subscription through Kimi Code CLI. No per-use cost.' },
  { id: 'antigravity', page: 'antigravity', label: 'Antigravity', subscription: true, description: 'Uses your Google AI plan through Antigravity CLI.' },
  { id: 'openai', page: 'openai', label: 'OpenAI API', subscription: false, description: 'Uses Codex CLI with your OpenAI API key. You pay per use from OpenAI platform credits.' },
  { id: 'claude', page: 'claude', label: 'Claude', subscription: false, description: 'Uses your Anthropic API key. You pay per use.' },
  { id: 'openrouter', page: 'openrouter', label: 'OpenRouter', subscription: false, description: 'Pays per use from your OpenRouter credits.' },
];

export const EFFORTS = {
  antigravity: { options: ['low', 'medium', 'high', 'xhigh', 'max'], default: null },
  kimi: { options: ['low', 'high', 'max'], default: 'max' },
  codex: { options: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default: 'high' },
  openai: { options: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default: 'high' },
};

export const EFFORT_LABELS = {
  antigravity: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' },
  codex: {
    low: 'Low (fastest)',
    medium: 'Medium',
    high: 'High (recommended)',
    xhigh: 'Extra high',
    max: 'Max',
    ultra: 'Ultra (slowest)',
  },
  kimi: {
    low: 'Low (fastest)',
    high: 'High',
    max: 'Max (best results)',
  },
};
EFFORT_LABELS.openai = EFFORT_LABELS.codex;

export function agentProblem(agent, status) {
  if (!status) return 'unknown';
  if (agent === 'claude' || agent === 'openrouter' || agent === 'openai') {
    if (!status.ready) return 'key';
    return status.paused_by_cap ? 'cap' : null;
  }
  if (!status.installed) return 'install';
  if (!status.loggedIn) return 'signin';
  return status.outOfUsage ? 'usage' : null;
}

export const AGENT_PROBLEMS = {
  unknown: 'could not be checked',
  key: 'has no API key',
  cap: 'has reached its monthly cap',
  install: 'is not installed',
  signin: 'is not signed in',
  usage: 'has no accounts with usage left',
  // feat/agent-stand-in: Claude or OpenRouter ran out of credit (src/availability.js holds it for a while).
  credit: 'is out of credit',
  // OpenAI refuses coding agents on the key's organization for now (held the same way).
  refused: 'is not allowed to run coding agents',
};
