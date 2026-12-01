import { $, api, esc, fmtCost } from './util.js';
import { agentIcon } from './agentIcons.js';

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
  return `<form class="panel" id="openrouter-settings" style="margin-top:24px">
    <h2 class="agent-heading" style="margin-top:0">${agentIcon('openrouter', { size: 20, label: false })}<span>OpenRouter</span></h2>
    <p class="muted small">Create an <a href="https://openrouter.ai/keys" target="_blank" rel="noopener">OpenRouter API key</a> to pay per use from your OpenRouter credits. The key stays in this app’s data folder.</p>
    <label for="openrouter-key">OpenRouter API key</label>
    <div class="row">
      <input id="openrouter-key" name="key" type="password" autocomplete="off" style="flex:1" placeholder="${settings.openrouter_key_masked ? `Saved key ${esc(settings.openrouter_key_masked)}` : 'Paste your OpenRouter key'}"/>
      <button class="primary" type="submit">Save and check</button>
      <button type="button" data-check>Check again</button>
      <button type="button" data-remove>Remove</button>
    </div>
    <div class="field-msg" role="status"></div>
  </form>`;
}

export function wireOpenRouterSettings(form, { onChange } = {}) {
  const input = $('#openrouter-key', form);
  const status = $('[role=status]', form);
  const buttons = [...form.querySelectorAll('button')];
  let masked = input.placeholder.startsWith('Saved key');
  const run = async (method, body) => {
    buttons.forEach((button) => { button.disabled = true; });
    status.className = 'field-msg';
    status.textContent = method === 'DELETE' ? 'Removing…' : 'Checking…';
    try {
      const result = await api(method, '/api/settings/openrouter', body);
      masked = Boolean(result.masked);
      input.placeholder = masked ? `Saved key ${result.masked}` : 'Paste your OpenRouter key';
      if ((method === 'PUT' && result.ok) || method === 'DELETE') {
        input.value = '';
        await onChange?.();
      }
      status.classList.add(method === 'DELETE' || result.ok ? 'ok' : 'bad');
      status.textContent = method === 'DELETE' ? 'OpenRouter key removed.' :
        result.message + (result.remaining == null ? '' : ` Remaining on this key’s limit: ${fmtCost(result.remaining)}.`);
    } catch (error) {
      status.classList.add('bad');
      status.textContent = error.message;
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
      $('[data-remove]', form).disabled = !masked;
    }
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (key) run('PUT', { key });
    else run('GET');
  });
  $('[data-check]', form).addEventListener('click', () => run('GET'));
  $('[data-remove]', form).addEventListener('click', () => run('DELETE'));
  if (masked) run('GET');
  else $('[data-remove]', form).disabled = true;
}
