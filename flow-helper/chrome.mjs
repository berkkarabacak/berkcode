import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { DriverError } from './errors.mjs';
import { connectChrome } from './tabTransport.mjs';
import { diagnostics } from './generation.mjs';

const offline = { state: 'needs_owner', note: 'Open Chrome, go to chrome://inspect/#remote-debugging and tick Allow remote debugging.' };
const connecting = { state: 'needs_owner', note: 'Click Allow in Chrome.' };
const declined = { state: 'needs_owner', note: 'Chrome did not grant access. Retrying in five minutes. Restart the helper to try sooner.' };
const signedOut = { state: 'needs_sign_in', note: 'Sign in to Google in your normal Chrome.' };
const ready = { state: 'ready' };
const browserError = note => Object.assign(new DriverError('needs_owner', note), { checkBrowser: true });

export function portFile(platform = process.platform, home = os.homedir(), local = process.env.LOCALAPPDATA) {
  const root = platform === 'win32' ? path.join(local || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')
    : path.join(home, '.config', 'google-chrome');
  return path.join(root, 'DevToolsActivePort');
}

export function endpoint(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256) return;
    const match = /^([1-9]\d{0,4})\r?\n(\/devtools\/browser\/[A-Za-z0-9_-]{1,128})(?:\r?\n)?$/.exec(fs.readFileSync(file, 'utf8'));
    if (match && Number(match[1]) <= 65535) return 'ws://127.0.0.1:' + match[1] + match[2];
  } catch { /* Chrome may be closed or debugging disabled. */ }
}

export function chrome(ctx, driver, { file = portFile(), connect = connectChrome } = {}) {
  const stop = new AbortController();
  let link, pending, page, closing, lastError = offline, retryAt = 0, signInAt = 0, opened = false;

  async function attach(url) {
    try {
      const connection = await connect(url, { timeout: 180000, noDefaults: true }, stop.signal);
      if (stop.signal.aborted) return connection.disconnect();
      link = connection;
      opened = false;
      signInAt = 0;
      lastError = offline;
    } catch (error) {
      const dead = error.code === 'ECONNREFUSED';
      lastError = dead ? offline : declined;
      retryAt = Date.now() + (dead ? 5000 : 300000);
    }
  }

  async function connectionStatus() {
    if (stop.signal.aborted) return offline;
    if (link?.browser.isConnected()) return;
    if (link) {
      page = link = undefined;
      retryAt = Date.now() + 5000;
    }
    if (pending) return connecting;
    if (Date.now() < retryAt) return lastError;
    const url = endpoint(file);
    if (!url) return offline;
    // Keep polling Subcrew for commands during the permission prompt.
    pending = attach(url).finally(() => { pending = undefined; });
    await Promise.race([pending, sleep(250)]);
    if (!link) return pending ? connecting : lastError;
  }

  function current() {
    if (link?.browser.isConnected() && page && !page.isClosed()) return page;
  }

  async function openTab() {
    const tab = await link.browser.contexts()[0].newPage();
    if (stop.signal.aborted) {
      await tab.close().catch(() => {});
      throw browserError(offline.note);
    }
    page = tab;
    opened = true;
    await tab.goto('https://flow.google.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  }

  async function checkTab() {
    const status = await driver.check(page, ctx);
    if (status.state === 'needs_sign_in') {
      signInAt = Date.now() + 60000;
      return signedOut;
    }
    signInAt = 0;
    return status;
  }

  async function dropTab() {
    const tab = current();
    page = undefined;
    if (tab) await tab.close().catch(() => {});
  }

  return {
    current,
    dropTab,
    async diagnose() {
      const tab = current();
      if (!tab || !tab.url().startsWith('https://flow.google.com/')) return {};
      const info = await diagnostics(driver, tab);
      return current() === tab && tab.url().startsWith('https://flow.google.com/') ? info : {};
    },
    async check() {
      const waiting = await connectionStatus();
      if (waiting) return waiting;
      // The owner closed our tab. Wait for actual work before replacing it.
      if (!current() && opened) return ready;
      if (!current()) await openTab();
      if (Date.now() < signInAt) return signedOut;
      return checkTab();
    },
    async forTask() {
      if (!link?.browser.isConnected()) throw browserError(offline.note);
      if (!current()) {
        await openTab();
        const status = await checkTab();
        if (status.state !== 'ready') throw browserError(status.note || 'Check Flow.');
      }
      return page;
    },
    close() {
      return closing ??= dropTab().finally(() => {
        stop.abort();
        link?.disconnect();
        link = undefined;
      });
    },
  };
}
