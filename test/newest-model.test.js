import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newestModel } from '../src/agents/newestModel.js';

test('model versions ignore the provider and suffix, and compare numeric components', () => {
  assert.equal(newestModel([], null), null);
  assert.equal(newestModel(['p99/latest', 'a/k3-256k', 'a/k3.1-pro'], 'p99/latest'), 'a/k3.1-pro');
  assert.equal(newestModel(['gpt-6.9', 'gpt-6.10'], 'gpt-6.9'), 'gpt-6.10');
  assert.equal(newestModel(['gemini-4-hydrogen', 'gemini-3.5']), 'gemini-4-hydrogen');
  assert.equal(newestModel(['alpha', 'beta'], 'beta'), 'beta');
});

test('the highest version prefers the default, then its variant, then list order', () => {
  const models = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol',
    'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'].map(id => ({ id }));
  assert.equal(newestModel(models, 'gpt-6.3-astra'), 'gpt-6.3-astra');
  models.unshift({ id: 'gpt-6.3-sol' });
  assert.equal(newestModel(models, 'gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(newestModel(models, 'gpt-6-astra'), 'gpt-6.3-astra');
  assert.equal(newestModel(models, 'gpt-6.1-terra'), 'gpt-6.3-sol');
  assert.equal(newestModel(['kimi-code/kimi-for-coding', 'kimi-for-coding-highspeed', 'k3', 'k3-256k',
    'k3.1-pro-highspeed', 'k3.1-pro'], 'k3.1-pro'), 'k3.1-pro');
});
