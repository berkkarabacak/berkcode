import { api } from './util.js';
import { credentialHtml, wireCredential } from './credentialSettings.js';

export function openAiSettings(settings) {
  return credentialHtml('openai', {
    formId: 'openai-settings', inputId: 'openai-key', inputName: 'key', masked: settings.openai_key_masked,
    placeholder: 'Paste your OpenAI API key', checkId: 'data-check', checkLabel: 'Check', removeId: 'data-remove',
  });
}

export function wireOpenAiSettings(form, { masked, onChange }) {
  wireCredential(form, { masked, onChange, async run(method, key) {
    const result = await api(method, '/api/settings/openai', method === 'PUT' ? { key } : undefined);
    if (method === 'DELETE') return { ...result, message: 'OpenAI API key removed.', changed: true };
    return { ...result, error: result.ok ? '' : result.message, changed: method === 'PUT' && result.ok };
  } });
}
