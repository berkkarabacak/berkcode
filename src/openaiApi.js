import { getSetting } from './settings.js';
import { listOpenAiPrices } from './openrouterApi.js';

const api = () => (process.env.RUNNER_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');

export const OPENAI_NO_KEY = 'No OpenAI API key is saved. Add one under Settings → OpenAI API.';
export const OPENAI_AUTH_ERROR = 'OpenAI rejected the API key. Check the key under Settings → OpenAI API.';
export const OPENAI_CREDIT_ERROR = 'OpenAI API has no credit left. Add credit to your OpenAI platform account, then turn the agent back on.';

export function openAiProblem(status, error = null) {
  const detail = [error?.code, error?.type, error?.message].filter(Boolean).join(' ');
  if (status === 401 || status === 403) return { code: 'auth', message: OPENAI_AUTH_ERROR };
  if (status === 429 && /insufficient_quota|exceeded your current quota|quota exceeded|check your plan and billing details/i.test(detail)) {
    return { code: 'credit', message: OPENAI_CREDIT_ERROR };
  }
  if (status === 429) return { code: 'rate_limit', message: 'OpenAI is limiting requests right now. This is a rate limit, not a credit problem. Try again later.' };
  if (status >= 500) return { code: 'unavailable', message: 'OpenAI could not answer right now. Try again later.' };
  return { code: 'request', message: 'OpenAI could not use this request. Check the model in Setup.' };
}

/** Checks a key with the public models endpoint. The saved key and response body never appear in the result. */
export async function checkOpenAiKey(key = getSetting('openai_key')) {
  const masked = key ? '••••••••' : '';
  if (!key) return { ok: false, code: 'key', masked, message: OPENAI_NO_KEY };
  const signal = AbortSignal.timeout(8000);
  let response;
  try {
    response = await fetch(`${api()}/models`, {
      headers: { Authorization: `Bearer ${key}` }, signal, redirect: 'error',
    });
  } catch {
    return { ok: false, code: 'unavailable', masked, message: 'Could not check the OpenAI API key. Try again later.' };
  }
  const data = await response.json().catch(() => null);
  if (response.ok && Array.isArray(data?.data)) {
    return { ok: true, code: null, masked, message: 'OpenAI API key is valid and ready.' };
  }
  const problem = openAiProblem(response.status, data?.error);
  return { ok: false, ...problem, masked };
}

const highest = (models, key, fallback) => {
  const value = models.reduce((current, model) => {
    const price = model[key];
    return Number.isFinite(price) && price >= 0 ? Math.max(current ?? -Infinity, price) : current;
  }, null);
  return value ?? fallback;
};

const tokens = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

/**
 * Dollar estimate for one Codex turn. Codex's input token count includes cached input. Prices are per million tokens.
 * `catalog` is optional for tests; normally OpenRouter's public catalog is loaded and cached for a day.
 */
export async function openAiUsageCost(model, usage = {}, catalog = undefined) {
  const prices = catalog === undefined ? await listOpenAiPrices().catch(() => null) : catalog;
  const models = prices?.models ?? [];
  const id = String(model ?? '').replace(/^openai\//, '');
  const exact = models.find((item) => item.id === id);
  const input = exact?.input_price ?? highest(models, 'input_price', 15);
  const cached = exact?.cached_input_price ?? exact?.input_price ?? highest(models, 'cached_input_price', highest(models, 'input_price', 15));
  const output = exact?.output_price ?? highest(models, 'output_price', 60);
  const inputTokens = tokens(usage.input_tokens);
  const cachedTokens = Math.min(inputTokens, tokens(usage.cached_input_tokens));
  const outputTokens = tokens(usage.output_tokens);
  const cost = ((inputTokens - cachedTokens) * input + cachedTokens * cached + outputTokens * output) / 1_000_000;
  return {
    cost: Number.isFinite(cost) && cost > 0 ? cost : 0,
    estimated: true,
    fallback: !exact || exact.input_price == null || exact.cached_input_price == null || exact.output_price == null,
  };
}
