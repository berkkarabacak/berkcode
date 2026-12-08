import { runCodexConversation } from './codex.js';

/** Runs the paid OpenAI API agent through the shared Codex adapter and its isolated API-key home. */
export function runOpenAiConversation(options) {
  return runCodexConversation({ ...options, apiKey: true });
}
