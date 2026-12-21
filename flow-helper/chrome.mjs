import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { DriverError } from './errors.mjs';

const flow = 'https://flow.google.com/';
function findChrome() {
  const paths = [
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).map(dir => path.join(dir, 'Google/Chrome/Application/chrome.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/google-chrome',
  ];
  return paths.find(p => fs.existsSync(p));
}

async function connectChrome(endpoint, options) {
  const { chromium } = await import('playwright-core');
  return chromium.connectOverCDP(endpoint, options);
}

function handedOff() {
  return new DriverError('needs_owner', "Close the helper's Chrome window");
}

async function closeBrowser(browser) {
  // Closing a CDP connection by itself leaves Chrome running.
  const close = async () => (await browser.newBrowserCDPSession()).send('Browser.close');
  try { await Promise.race([close(), sleep(1500, null, { ref: false })]); }
  catch { /* Browser.close may disconnect before it replies. */ }
}

export function chrome({ dataDir, log }, { executable = findChrome, start = spawn, connect = connectChrome } = {}) {
  const profile = path.join(dataDir, 'chrome-profile');
  const portFile = path.join(profile, 'DevToolsActivePort');
  let child, browser;
  async function clearStaleChrome() {
    if (!fs.existsSync(portFile)) return;
    try {
      // Match the exact browser in this profile, even if its port was reused.
      const [port, endpoint] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      if (!/^\d+$/.test(port) || +port < 1 || +port > 65535 ||
          !/^\/devtools\/browser\/[\w-]+$/.test(endpoint)) return;
      const old = await connect('ws://127.0.0.1:' + port + endpoint, { timeout: 1500 });
      await closeBrowser(old);
      await Promise.race([old.close(), sleep(1000, null, { ref: false })]);
    } catch { /* Dead ports are normal after a crash. */ }
    finally { fs.rmSync(portFile, { force: true }); }
  }
  async function launch(flags) {
    const exe = executable();
    if (!exe) throw Error('Install Google Chrome to use the Flow helper.');
    fs.mkdirSync(profile, { recursive: true });
    await clearStaleChrome();
    child = start(exe, ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', ...flags, flow], { stdio: 'ignore' });
    await once(child, 'spawn');
  }
  async function close() {
    const running = child;
    child = null;
    if (browser?.isConnected()) await closeBrowser(browser);
    browser = null;
    if (running && running.exitCode === null && !running.signalCode) {
      await once(running, 'exit', { signal: AbortSignal.timeout(4000) }).catch(() => running.kill());
    }
  }
  return {
    close,
    async signIn() {
      await close();
      log('Sign in to Google in the Chrome window. When you see Flow, close that window.');
      await launch([]);
      const started = performance.now();
      await once(child, 'exit');
      child = null;
      if (performance.now() - started < 1500) throw handedOff();
    },
    async open() {
      await launch(['--remote-debugging-port=0', '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding', '--disable-background-timer-throttling']);
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline && child?.exitCode === null) {
        await sleep(200);
        if (child?.exitCode !== null || child.signalCode) throw handedOff();
        if (!fs.existsSync(portFile)) continue;
        const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        try {
          browser = await connect('http://127.0.0.1:' + port, { timeout: 1500 });
        } catch {
          // The file can appear before Chrome starts accepting connections.
          continue;
        }
        const context = browser.contexts()[0];
        const pages = context.pages();
        const page = pages.find(p => p.url().startsWith(flow)) || pages[0] || await context.newPage();
        for (const extra of pages) if (extra !== page) await extra.close();
        if (page.url() === 'about:blank') await page.goto(flow);
        return page;
      }
      if (child?.exitCode !== null || child.signalCode) throw handedOff();
      throw Error('Chrome did not start. Close other helper windows and try again.');
    },
  };
}
