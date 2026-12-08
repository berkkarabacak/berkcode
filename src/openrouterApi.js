import { setTimeout as delay } from 'node:timers/promises';
import { getSetting } from './settings.js';

const api = () => (process.env.RUNNER_OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
export const OPENROUTER_PREFERRED_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
export const OPENROUTER_NO_KEY = 'No OpenRouter key is saved. Add one under Settings → OpenRouter.';
export const OPENROUTER_CONTEXT_LIMIT = 'This chat is too long for the OpenRouter model. Try a shorter request or choose a model with a larger context window in Setup.';

function openRouterProblem(status, detail) {
  switch (status) {
    case 401: return 'OpenRouter rejected the API key. Check or replace it under Settings → OpenRouter.';
    case 402: return 'OpenRouter has no credit available for this request. Add credit or check the key’s spending limit.';
    case 403: return 'OpenRouter refused access. Check that the key can run models and that this model is allowed.';
    case 429: return 'OpenRouter is limiting requests right now. Try again later.';
  }
  if ([400, 404, 422].includes(status) && /\b(tools?|function.calling|supported parameters)\b/i.test(detail)) {
    return 'OpenRouter could not find a provider that supports tools for this model. Choose another model in Setup.';
  }
  if (status === 404) return 'This OpenRouter model is no longer available. Choose another model in Setup.';
  return status >= 500 ? 'OpenRouter could not complete the request. Try again later.' : 'OpenRouter could not use this request. Check the model in Setup.';
}

export function openRouterResponseError(status, error, retryAfter) {
  const detail = error?.message ?? '';
  const contextLimit = ![401, 402, 403, 429].includes(status) && /context[ _-]+(?:length|window|limit)|(?:prompt|input) (?:is )?too long/i
    .test([error?.code, detail, error?.metadata?.raw].join(' '));
  return Object.assign(new Error(contextLimit ? OPENROUTER_CONTEXT_LIMIT : openRouterProblem(status, detail)), {
    status, contextLimit, retryAfter, retryable: !contextLimit && (status === 429 || (status >= 500 && status <= 599)),
  });
}

export function openRouterConnectionError() {
  return Object.assign(new Error('The connection to OpenRouter was interrupted. Try again later.'), { retryable: true });
}

async function request(endpoint, { key, body, signal = AbortSignal.timeout(8000) } = {}) {
  const headers = { 'X-OpenRouter-Title': 'Claude Agent Runner' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(api() + endpoint, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), signal, redirect: 'error',
    });
  } catch {
    signal.throwIfAborted();
    throw openRouterConnectionError();
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw openRouterResponseError(response.status, data?.error, response.headers.get('retry-after'));
  }
  return response;
}

export async function checkOpenRouterKey(key = getSetting('openrouter_key')) {
  const masked = key ? '••••••••' : '';
  if (!key) return { ok: false, masked, message: OPENROUTER_NO_KEY };
  try {
    const { data } = await (await request('/key', { key })).json();
    if (!data || typeof data !== 'object') throw new Error();
    if (data.is_management_key || data.is_provisioning_key) return { ok: false, masked, message: 'Use an OpenRouter key that can run models.' };
    // This is the spending balance for this key. Account-wide credits require a management key.
    const remaining = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
    return { ok: true, masked, remaining, message: 'OpenRouter key is valid.' };
  } catch (error) {
    return { ok: false, masked, message: error.status ? error.message : 'Could not check the OpenRouter key. Try again later.' };
  }
}

const pricePerMillion = (value) => {
  const amount = Number(value);
  return value == null || !Number.isFinite(amount) || amount < 0 ? null : amount * 1_000_000;
};
let catalog;
let catalogAt = 0;
let loadingCatalog;

export function listOpenRouterModels({ refresh = false } = {}) {
  if (!refresh && catalog && Date.now() - catalogAt < 15 * 60_000) return Promise.resolve(catalog);
  loadingCatalog ??= (async () => {
    try {
      const { data } = await (await request('/models?supported_parameters=tools')).json();
      const models = data.filter((m) => typeof m.id === 'string' && m.supported_parameters?.includes('tools')).map((m) => ({
        id: m.id,
        name: m.name || m.id,
        context_length: Number.isSafeInteger(m.context_length) && m.context_length > 0 ? m.context_length : null,
        input_price: pricePerMillion(m.pricing?.prompt),
        output_price: pricePerMillion(m.pricing?.completion),
      }));
      const price = (m) => (m.input_price ?? Infinity) + (m.output_price ?? Infinity);
      models.sort((a, b) => price(a) - price(b) || a.id.localeCompare(b.id));
      const preferred = models.find((m) => m.id === OPENROUTER_PREFERRED_MODEL);
      // Prefer a cheap paid model as a fallback because free models have tighter limits.
      const fallback = models.find((m) => price(m) > 0 && Number.isFinite(price(m))) ?? models[0];
      catalog = { models, default_model: (preferred ?? fallback)?.id ?? null };
      catalogAt = Date.now();
      return catalog;
    } catch (error) {
      if (catalog) return catalog;
      throw new Error('Could not load OpenRouter models. Try again later.', { cause: error });
    } finally {
      loadingCatalog = null;
    }
  })();
  return loadingCatalog;
}

let priceCatalog;
let priceCatalogAt = 0;
let loadingPrices;

/** Public OpenAI prices per million tokens, cached for a day. The model id is without OpenRouter's "openai/" prefix. */
export function listOpenAiPrices({ refresh = false } = {}) {
  if (!refresh && priceCatalog && Date.now() - priceCatalogAt < 24 * 60 * 60_000) return Promise.resolve(priceCatalog);
  loadingPrices ??= (async () => {
    try {
      const { data } = await (await request('/models')).json();
      const models = data.filter((m) => typeof m.id === 'string' && m.id.startsWith('openai/')).map((m) => ({
        id: m.id.slice('openai/'.length),
        input_price: pricePerMillion(m.pricing?.prompt),
        cached_input_price: pricePerMillion(m.pricing?.input_cache_read),
        output_price: pricePerMillion(m.pricing?.completion),
        audio_input_price: pricePerMillion(m.pricing?.input_audio ?? m.pricing?.audio_input),
        audio_output_price: pricePerMillion(m.pricing?.output_audio ?? m.pricing?.audio_output),
      })).filter((m) => m.id);
      priceCatalog = { models };
      priceCatalogAt = Date.now();
      return priceCatalog;
    } catch (error) {
      if (priceCatalog) return priceCatalog;
      throw new Error('Could not load OpenAI model prices. Try again later.', { cause: error });
    } finally {
      loadingPrices = null;
    }
  })();
  return loadingPrices;
}

export function openRouterCompletion(key, body, signal) {
  return request('/chat/completions', { key, body, signal });
}

export async function openRouterGenerationCost(id, key) {
  const signal = AbortSignal.timeout(5000);
  for (const wait of [0, 250, 750, 1500]) {
    try {
      await delay(wait, undefined, { signal });
      const { data } = await (await request(`/generation?id=${encodeURIComponent(id)}`, { key, signal })).json();
      if (typeof data?.total_cost === 'number' && Number.isFinite(data.total_cost)) return data.total_cost;
    } catch (error) {
      if (signal.aborted || (error.status && error.status !== 404)) break;
    }
  }
  return null;
}
