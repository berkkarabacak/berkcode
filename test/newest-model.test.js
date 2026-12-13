import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newestModel } from '../src/agents/newestModel.js';

test('today’s ChatGPT, OpenAI API, Kimi and Antigravity catalogs retain their default lines', () => {
  const gpt = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol',
    'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'].map(id => ({ id }));
  for (const agent of ['codex', 'openai']) {
    assert.equal(newestModel(gpt, 'gpt-6.3-astra'), 'gpt-6.3-astra', agent);
    assert.equal(newestModel([...gpt, 'gpt-6.4-mini', 'gpt-6.4-sol'], 'gpt-6.3-astra'), 'gpt-6.3-astra');
    assert.equal(newestModel([...gpt, 'gpt-6.4-astra'], 'gpt-6.3-astra'), 'gpt-6.4-astra');
  }
  const kimi = ['kimi-for-coding', 'kimi-for-coding-highspeed', 'k3', 'k3-256k', 'k3.1-pro-highspeed', 'k3.1-pro']
    .map(name => 'kimi-code/' + name);
  assert.equal(newestModel([...kimi, 'kimi-code/k3.5-turbo-preview'], kimi[5]), kimi[5]);
  assert.equal(newestModel([...kimi, 'kimi-code/k3.2-pro', 'other/k4-pro'], kimi[5]), 'kimi-code/k3.2-pro');
  assert.equal(newestModel(['gemini-4-hydrogen', 'gemini-5-lite'], 'gemini-4-hydrogen'), 'gemini-4-hydrogen');
  assert.equal(newestModel(['gemini-4.1-hydrogen'], 'gemini-4-hydrogen'), 'gemini-4.1-hydrogen');
});

test('versions compare short numeric components and ignore dates, sizes and provider numbers', () => {
  assert.equal(newestModel([], null), null);
  assert.equal(newestModel(['p99/latest', 'p99/k3'], 'p99/latest'), 'p99/latest');
  assert.equal(newestModel(['gpt-6.9', 'gpt-6.10', 'gpt-20261212', 'gpt-6.123'], 'gpt-6.9'), 'gpt-6.10');
  assert.equal(newestModel(['model-120b', 'model-8b'], 'model-8b'), 'model-8b');
});
