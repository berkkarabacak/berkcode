import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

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

export function chrome({ dataDir, log }) {
  const profile = path.join(dataDir, 'chrome-profile');
  const portFile = path.join(profile, 'DevToolsActivePort');
  let child, browser;
  async function launch(flags) {
    const exe = findChrome();
    if (!exe) throw Error('Install Google Chrome to use the Flow helper.');
    fs.mkdirSync(profile, { recursive: true });
    child = spawn(exe, ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', ...flags, flow], { stdio: 'ignore' });
    await once(child, 'spawn');
  }
  async function close() {
    const running = child;
    child = null;
    if (browser?.isConnected()) {
      try { await (await browser.newBrowserCDPSession()).send('Browser.close'); } catch { /* already closed */ }
    }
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
      await once(child, 'exit');
      child = null;
    },
    async open() {
      fs.rmSync(portFile, { force: true });
      await launch(['--remote-debugging-port=0', '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding', '--disable-background-timer-throttling']);
      for (let i = 0; i < 150 && child?.exitCode === null; i++) {
        await sleep(200);
        if (!fs.existsSync(portFile)) continue;
        const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15000 });
        const context = browser.contexts()[0];
        const pages = context.pages();
        const page = pages.find(p => p.url().startsWith(flow)) || pages[0] || await context.newPage();
        for (const extra of pages) if (extra !== page) await extra.close();
        if (page.url() === 'about:blank') await page.goto(flow);
        return page;
      }
      throw Error('Chrome did not start. Close other helper windows and try again.');
    },
  };
}
