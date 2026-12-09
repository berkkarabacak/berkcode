import { getSetting } from './settings.js';
import { listOpenAiPrices } from './openrouterApi.js';

const api = () => (process.env.RUNNER_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');

export const OPENAI_NO_KEY = 'No OpenAI API key is saved. Add one under Settings → OpenAI API.';
export const OPENAI_AUTH_ERROR = 'OpenAI rejected the API key. Check the key under Settings → OpenAI API.';
export const OPENAI_CREDIT_ERROR = 'OpenAI API has no credit left. Add credit to your OpenAI platform account, then turn the agent back on.';
/**
 * OpenAI refuses coding agents (Codex CLI) on the key of an organization that gets the free monthly API credits of a
 * ChatGPT subscription (codex_byok_restricted_by_api_credit_promo). Not out of credit, and the key itself works.
 */
export const OPENAI_CODEX_REFUSED = 'OpenAI does not let this API key run coding agents while your OpenAI organization gets the free monthly API credits that come with a ChatGPT subscription. The owner of the organization can leave that benefit on platform.openai.com (Settings → Billing).';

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

const realtimeTokens = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

/** OpenAI's published gpt-realtime prices per million tokens, used when the price catalog has no gpt-realtime entry. */
export const REALTIME_PRICES = {
  input_price: 4, cached_input_price: 0.4, output_price: 16,
  audio_input_price: 32, cached_audio_input_price: 0.4, audio_output_price: 64,
};
/**
 * The on-screen captions of what the owner says come from gpt-4o-mini-transcribe, about $0.003 a minute. A minute of
 * Realtime input audio is about 600 tokens, so this is that price per million new (uncached) input audio tokens.
 */
const TRANSCRIBE_PRICE = 5;

/**
 * Dollar cost of one Realtime response from the token counts in its usage. New responses report text and audio tokens
 * separately; older ones only have totals, which are priced as text. Nothing is charged for time without a response,
 * so an open but quiet conversation costs nothing here (OpenAI bills tokens, not minutes).
 */
export async function openAiRealtimeUsageCost(usage = {}, catalog = undefined) {
  const prices = catalog === undefined ? await listOpenAiPrices().catch(() => null) : catalog;
  const listed = (prices?.models ?? []).find((item) => item.id === 'gpt-realtime' || item.id === 'openai/gpt-realtime');
  const price = (key) => NUMBER_PRICE(listed?.[key], REALTIME_PRICES[key]);
  const inputDetails = usage.input_token_details ?? usage.input_tokens_details ?? {};
  const outputDetails = usage.output_token_details ?? usage.output_tokens_details ?? {};
  const cachedDetails = inputDetails.cached_tokens_details ?? {};
  const audioIn = realtimeTokens(inputDetails.audio_tokens);
  const audioOut = realtimeTokens(outputDetails.audio_tokens);
  const split = audioIn || audioOut || realtimeTokens(inputDetails.text_tokens) || realtimeTokens(outputDetails.text_tokens);
  const textIn = split ? realtimeTokens(inputDetails.text_tokens) : realtimeTokens(usage.input_tokens);
  const textOut = split ? realtimeTokens(outputDetails.text_tokens) : realtimeTokens(usage.output_tokens);
  const cachedText = Math.min(textIn, split ? realtimeTokens(cachedDetails.text_tokens) : realtimeTokens(inputDetails.cached_tokens));
  const cachedAudio = Math.min(audioIn, realtimeTokens(cachedDetails.audio_tokens));
  const cost = ((textIn - cachedText) * price('input_price') + cachedText * price('cached_input_price')
    + (audioIn - cachedAudio) * (price('audio_input_price') + TRANSCRIBE_PRICE) + cachedAudio * price('cached_audio_input_price')
    + textOut * price('output_price') + audioOut * price('audio_output_price')) / 1_000_000;
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

const NUMBER_PRICE = (value, fallback) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
