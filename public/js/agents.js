export const AGENTS = [
  { id: 'codex', page: 'chatgpt', label: 'ChatGPT', subscription: true, description: 'Uses your ChatGPT subscription through Codex CLI. No per-use cost.' },
  { id: 'kimi', page: 'kimi', label: 'Kimi', subscription: true, description: 'Uses your Kimi subscription through Kimi Code CLI. No per-use cost.' },
  { id: 'gemini', page: 'gemini', label: 'Gemini', subscription: true, description: 'Uses your Google account quota through Gemini CLI. No per-use cost.' },
  { id: 'claude', page: 'claude', label: 'Claude', subscription: false, description: 'Uses your Anthropic API key. You pay per use.' },
  { id: 'openrouter', page: 'openrouter', label: 'OpenRouter', subscription: false, description: 'Pays per use from your OpenRouter credits.' },
];
