import { compareVersions } from './agents/newestModel.js';
import Anthropic from '@anthropic-ai/sdk';
import { getSetting, saveClaudeChoice } from './settings.js';

const FALLBACK_MODELS = [
  { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
  { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
  { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' },
];

let modelCache = { at: 0, key: '', models: null };

function client(apiKey) {
  return new Anthropic({ apiKey, maxRetries: 1, timeout: 20_000 });
}

function explain(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'The API key was rejected (invalid or revoked). Copy a fresh key from the Claude Console.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'The API key does not have permission for this request.';
  if (err instanceof Anthropic.RateLimitError) return 'The key works, but the API is rate limiting requests right now.';
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach api.anthropic.com. Check the internet connection.';
  return err?.message ?? String(err);
}

/** Makes one minimal API call (list one model) to check the key. */
export async function testKey(apiKey) {
  if (!apiKey) return { ok: false, message: 'No API key entered.' };
  if (!apiKey.startsWith('sk-ant-')) return { ok: false, message: 'This does not look like a Claude API key (it should start with "sk-ant-").' };
  try {
    await client(apiKey).models.list({ limit: 1 });
    return { ok: true, message: 'The key works.' };
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return { ok: true, message: explain(err) };
    return { ok: false, message: explain(err) };
  }
}

export function newestSonnet(models) {
  const choices = models.filter(m => m.id.startsWith('claude-sonnet-'));
  const dated = choices.every(m => Number.isFinite(Date.parse(m.created_at)));
  const version = m => (m.id.match(/\d+/g) ?? []).map(Number);
  return choices.sort((a, b) => (dated && Date.parse(b.created_at) - Date.parse(a.created_at))
    || compareVersions(version(b), version(a)))[0]?.id ?? FALLBACK_MODELS[0].id;
}

export function claudeDefaultModel() {
  const saved = getSetting('default_model');
  return saved && saved !== 'newest-sonnet' ? saved : FALLBACK_MODELS[0].id;
}

function applyCatalog(models) {
  if (getSetting('claude_default_choice') !== 'newest-sonnet') return;
  const id = newestSonnet(models);
  if (id !== claudeDefaultModel()) saveClaudeChoice('newest-sonnet', id);
}

export async function listModels({ refresh = false } = {}) {
  const apiKey = getSetting('api_key');
  if (!apiKey) return { models: FALLBACK_MODELS, source: 'default' };
  const cached = modelCache.key === apiKey && modelCache.models;
  if (!refresh && cached && Date.now() - modelCache.at < 3600_000) {
    applyCatalog(cached);
    return { models: cached, source: 'api' };
  }
  try {
    const models = [];
    for await (const m of client(apiKey).models.list({ limit: 100 })) models.push({ id: m.id, display_name: m.display_name, created_at: m.created_at });
    if (!models.length) throw new Error('Empty model catalog.');
    if (getSetting('api_key') === apiKey) {
      modelCache = { at: Date.now(), key: apiKey, models };
      applyCatalog(models);
    }
    return { models, source: 'api' };
  } catch (err) {
    if (cached) return { models: cached, source: 'cache', error: explain(err) };
    return { models: FALLBACK_MODELS, source: 'default', error: explain(err) };
  }
}
