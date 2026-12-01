import { $, api, esc, fmtCost } from './util.js';
import { credentialHtml, wireCredential } from './credentialSettings.js';

export function openRouterProviderHtml(current = 'automatic') {
  const selected = ['automatic', 'throughput', 'price', 'latency'].includes(current) ? current : 'automatic';
  const options = [
    ['automatic', 'Automatic (default)'],
    ['throughput', 'Fastest'],
    ['price', 'Cheapest'],
    ['latency', 'Lowest latency'],
  ];
  return `<div class="openrouter-provider"><label for="openrouter-provider-sort">Provider preference</label>
    <select id="openrouter-provider-sort" name="provider_sort">${options.map(([value, label]) => `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`).join('')}</select>
    <div class="muted small">How OpenRouter chooses between providers that support the selected model.</div></div>`;
}

export function openRouterModelHtml(current = '') {
  return `<div data-openrouter-model>
    <label for="openrouter-model-search">Find an OpenRouter model</label>
    <input id="openrouter-model-search" type="search" placeholder="Search by name or model ID"/>
    <label for="openrouter-model-list">OpenRouter model <span class="hint">Input and output prices in USD per million tokens</span></label>
    <select name="model" id="openrouter-model-list"><option value="">Default OpenRouter model</option>${current ? `<option value="${esc(current)}" selected>${esc(current)}</option>` : ''}</select>
    <div class="field-msg" role="status">Loading OpenRouter models…</div>
  </div>`;
}

const price = (amount) => amount == null ? '—' : `$${Number(amount).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;

export async function wireOpenRouterModel(root) {
  const box = $('[data-openrouter-model]', root);
  if (!box) return;
  const search = $('#openrouter-model-search', box);
  const select = $('#openrouter-model-list', box);
  const status = $('[role=status]', box);
  try {
    const { models, default_model } = await api('GET', '/api/agents/openrouter/models');
    if (!box.isConnected) return;
    const show = () => {
      const current = select.value;
      const query = search.value.trim().toLowerCase();
      const matches = models.filter((model) => `${model.name} ${model.id}`.toLowerCase().includes(query));
      const selectedModel = models.find((model) => model.id === current);
      const option = (model) => `<option value="${esc(model.id)}">${esc(model.name)} · ${esc(price(model.input_price))} in / ${esc(price(model.output_price))} out</option>`;
      const defaultModel = models.find((model) => model.id === default_model);
      const defaultLabel = defaultModel ? `Default (${defaultModel.id}) · ${price(defaultModel.input_price)} in / ${price(defaultModel.output_price)} out` : 'Default OpenRouter model';
      select.innerHTML = `<option value="">${esc(defaultLabel)}</option>` +
        (current && !matches.some((model) => model.id === current)
          ? selectedModel ? option(selectedModel) : `<option value="${esc(current)}">${esc(current)} (unavailable)</option>` : '') +
        matches.map(option).join('');
      select.value = current;
      status.textContent = matches.length ? '' : query ? 'No models match your search.' : 'No tool-capable models are available.';
    };
    search.addEventListener('input', show);
    select.addEventListener('change', show);
    show();
  } catch (error) {
    status.textContent = error.message;
    status.classList.add('bad');
  }
}

export function openRouterSettings(settings) {
  return credentialHtml('openrouter', {
    formId: 'openrouter-settings', inputId: 'openrouter-key', inputName: 'key', masked: settings.openrouter_key_masked,
    placeholder: 'Paste your OpenRouter key', checkId: 'data-check', checkLabel: 'Check', removeId: 'data-remove',
  });
}

export function wireOpenRouterSettings(form, { masked, onChange }) {
  wireCredential(form, { masked, onChange, async run(method, key) {
    const result = await api(method, '/api/settings/openrouter', method === 'PUT' ? { key } : undefined);
    if (method === 'DELETE') return { ...result, message: 'OpenRouter key removed.', changed: true };
    const credit = result.remaining == null ? '' : ` Credit left on this key: ${fmtCost(result.remaining)}.`;
    return { ...result, message: result.message + credit, error: result.ok ? '' : result.message, changed: method === 'PUT' && result.ok };
  } });
}
