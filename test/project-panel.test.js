import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelWidth, readPanelTab, savePanelTab } from '../public/js/projectPanel.js';

test('panel width is bounded by 320 pixels and 60 percent of the window', () => {
  assert.equal(panelWidth(100, 768), 320);
  assert.equal(panelWidth(460, 1000), 460);
  assert.equal(panelWidth(999, 1366), 819);
});

test('panel tab persists, clears on close and tolerates unavailable storage', () => {
  const values = new Map();
  const browser = { localStorage: {
    setItem: (key, value) => values.set(key, value),
    getItem: (key) => values.get(key),
    removeItem: (key) => values.delete(key),
  } };
  assert.equal(readPanelTab(browser), null);
  savePanelTab('memory', browser);
  assert.equal(readPanelTab(browser), 'memory');
  savePanelTab(null, browser);
  assert.equal(readPanelTab(browser), null);
  const blocked = { get localStorage() { throw new Error('Storage disabled'); } };
  savePanelTab('runs', blocked);
  assert.equal(readPanelTab(blocked), null);
});
