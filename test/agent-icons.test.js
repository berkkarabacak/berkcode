import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentIcon } from '../public/js/agentIcons.js';

const agents = [['claude', 'Claude'], ['codex', 'ChatGPT'], ['kimi', 'Kimi'], ['openai', 'OpenAI API'], ['openrouter', 'OpenRouter']];

test('agent icons use the vendor marks with their visible names', () => {
  for (const [agent, name] of agents) {
    const html = agentIcon(agent);
    assert.match(html, new RegExp(`^<span class="agent-icon ${agent}">`));
    assert.match(html, /viewBox="0 0 24 24" fill="currentColor"/);
    assert.match(html, /aria-hidden="true"/);
    assert.match(html, new RegExp(`</svg><span class="agent-icon-label">${name}</span></span>$`));
    assert.doesNotMatch(html, /role="img"/);
    assert.match(html, /<path d="[^"]{100,}"\/>/);
  }
});

test('standalone agent icons have an accessible name and requested size', () => {
  for (const [agent, name] of agents) {
    const html = agentIcon(agent, { size: 28, label: false });
    assert.match(html, new RegExp(`class="agent-icon ${agent} standalone"`));
    assert.match(html, /width="28" height="28"/);
    assert.match(html, new RegExp(`role="img" aria-label="${name}"`));
    assert.doesNotMatch(html, /aria-hidden|agent-icon-label/);
  }
});

test('unknown agents keep the existing Claude fallback and invalid sizes use 16px', () => {
  const html = agentIcon('unknown', { size: 0, label: false });
  assert.match(html, /^<span class="agent-icon claude standalone">/);
  assert.match(html, /width="16" height="16"/);
  assert.match(html, /aria-label="Claude"/);
});

test('Antigravity has its own accessible mark and label', () => {
  assert.match(agentIcon('antigravity'), /class="agent-icon antigravity".*<path d="[^"]+".*>Antigravity</);
  assert.match(agentIcon('antigravity', { label: false }), /role="img" aria-label="Antigravity"/);
});
