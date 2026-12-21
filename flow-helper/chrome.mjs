import { listen } from './extension.mjs';
import { DriverError } from './errors.mjs';
import { connectChrome } from './tabTransport.mjs';
import { diagnostics } from './generation.mjs';

const offline = { state:'needs_owner', note:'Install or switch on the Subcrew extension in Chrome (chrome://extensions).' };
const signedOut = { state: 'needs_sign_in', note: 'Sign in to Google in your normal Chrome.' };
const ready = { state: 'ready' };
const browserError = note => Object.assign(new DriverError('needs_owner', note), { checkBrowser: true });

export async function chrome(ctx, driver, { start = listen, connect = connectChrome } = {}) {
  let link, page, closing, signInAt = 0, opened = false, busy = false;
  const relay = await start(ctx.dataDir, async (pipe, waiting) => {
    try {
      const browser = await connect(pipe);
      if (closing) return pipe.close();
      link = browser;
      page = undefined;
      opened = waiting;
      signInAt = 0;
    } catch { pipe.close(); }
  }, () => busy);

  function current() {
    if (link?.isConnected() && page && !page.isClosed()) return page;
  }

  async function openTab() {
    const tab = await link.contexts()[0].newPage();
    if (closing) {
      await tab.close().catch(() => {});
      throw browserError(offline.note);
    }
    page = tab;
    opened = true;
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
    setBusy(value) {
      busy = value;
      if (!busy) relay.idle();
    },
    dropTab,
    async diagnose() {
      const tab = current();
      if (!tab || !tab.url().startsWith('https://flow.google.com/')) return {};
      const info = await diagnostics(driver, tab);
      return current() === tab && tab.url().startsWith('https://flow.google.com/') ? info : {};
    },
    async check() {
      if (!link?.isConnected()) return offline;
      // The owner closed our tab. Wait for actual work before replacing it.
      if (!current() && opened) return ready;
      if (!current()) await openTab();
      if (Date.now() < signInAt) return signedOut;
      return checkTab();
    },
    async forTask() {
      if (!link?.isConnected()) throw browserError(offline.note);
      if (!current()) {
        await openTab();
        const status = await checkTab();
        if (status.state !== 'ready') throw browserError(status.note || 'Check Flow.');
      }
      return page;
    },
    close() {
      return closing ??= dropTab().finally(() => {
        relay.close();
        link = undefined;
      });
    },
  };
}
