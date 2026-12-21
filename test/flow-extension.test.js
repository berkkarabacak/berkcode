import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { chrome } from '../flow-helper/chrome.mjs';
import { origin, provision, listen } from '../flow-helper/extension.mjs';

const require = createRequire(new URL('../flow-helper/package.json',import.meta.url));
async function until(fn, timeout = 25000) {
  const end = Date.now()+timeout;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(200);
  } while (Date.now()<end);
  assert.fail('Timed out waiting for the extension');
}

test('real Chromium extension controls only its background Flow tab', {
  timeout: 135000, skip: !process.env.FLOW_CHROMIUM_TEST,
}, async t => {
  const { chromium } = require('playwright-core');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'extension-'));
  const { directory } = provision(dataDir);
  const ctx = { dataDir, sharedBrowser:true };
  const driver = {
    async check(page) {
      // Interception may be installed just after the initial navigation.
      if (page.url().startsWith('chrome-error:')) await page.goto('https://flow.google.com/', {timeout:10000});
      assert.equal(page.url(),'https://flow.google.com/');
      return {state:'ready'};
    },
  };
  let pipe;
  const start = (data,onLink,busy) => listen(data,(connection,waiting) => {
    pipe = connection;
    return onLink(connection,waiting);
  },busy);
  let session;
  let browser;
  t.after(async () => {
    await session?.close();
    await browser?.close();
    fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3});
  });
  const manifestFile = path.join(directory,'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  fs.writeFileSync(manifestFile, JSON.stringify({...manifest,version:'0.0.1'}));
  async function launch() {
    browser = await chromium.launchPersistentContext(path.join(dataDir,'test-profile'), {
      channel:'chromium', headless:true,
      args:['--disable-extensions-except='+directory,'--load-extension='+directory,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    await browser.route('**/*', route => route.fulfill({ contentType:'text/html', body:
      '<input aria-label="Prompt"><button onclick="this.textContent=123">Go</button><input type="file">' }));
  }
  await launch();
  // Match Load unpacked. Chromium disables a refreshed unpacked extension
  // if Developer mode is off, even when --load-extension loaded it initially.
  const personal = browser.pages()[0];
  await personal.goto('chrome://extensions/');
  const developer = personal.locator('#devMode');
  if (await developer.getAttribute('aria-pressed') !== 'true') await developer.click({ timeout:5000 });
  await personal.goto('https://other.invalid/private');
  const sw = await until(() => browser.serviceWorkers().find(w=>w.url().startsWith(origin)));
  assert.equal(await sw.evaluate(() => chrome.runtime.getManifest().version), '0.0.1');
  session = await chrome(ctx,driver,{ start });
  const ready = async () => (await session.check()).state==='ready' && session.current();
  const page = await until(ready);
  assert.equal(await browser.serviceWorkers()[0].evaluate(() => chrome.runtime.getManifest().version), manifest.version);
  await page.getByLabel('Prompt').pressSequentially('test',{timeout:5000});
  assert.equal(await page.getByLabel('Prompt').inputValue(), 'test');
  await page.getByText('Go').click({timeout:5000});
  assert.equal(await page.locator('button').textContent(), '123');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser',{timeout:5000}),page.locator('input[type=file]').click({timeout:5000})]);
  await chooser.setFiles({ name:'test.png', mimeType:'image/png', buffer:Buffer.from('local bytes') });
  assert.equal(await page.locator('input[type=file]').evaluate(el=>el.files[0].text()),'local bytes');
  assert.ok((await page.screenshot({timeout:5000})).length);
  assert.equal(personal.url(),'https://other.invalid/private');
  assert.equal(browser.pages().length,2);
  const responses = [];
  const original = pipe.onpacket;
  pipe.onpacket = packet => packet.id < 0 ? responses.push(packet) : original(packet);
  const blocked = ['Browser.getVersion','Storage.getCookies','Security.enable','Network.getAllCookies',
    'Network.setCookie','Target.getTargets','DOM.setFileInputFiles','Page.setDownloadBehavior','Page.navigate'];
  blocked.forEach((method,i) => pipe.send({ type:'command', method, id:-i-1, params:{ url:'https://other.invalid/' } }));
  pipe.send({type:'command',method:'Runtime.enable',child:'other',id:-99});
  await until(() => responses.length === blocked.length+1);
  assert.ok(responses.every(r => r.error));
  await browser.pages().find(p => p !== personal).close();
  await until(() => page.isClosed());
  await session.check();
  assert.equal(browser.pages().length,1);
  const replacement = await session.forTask();
  assert.equal(replacement.url(),'https://flow.google.com/');

  // Stop and wake just the extension service worker, keeping the browser alive.
  const control = await browser.newCDPSession(personal);
  let workerId;
  control.on('ServiceWorker.workerVersionUpdated', ({versions}) => {
    const current = versions.find(v => v.scriptURL.startsWith(origin));
    if (current) workerId = current.versionId;
  });
  await control.send('ServiceWorker.enable');
  await until(() => workerId,5000);
  const before = pipe;
  await control.send('ServiceWorker.stopWorker',{ versionId:workerId });
  await until(() => !session.current());
  // Let the extension alarm wake it without opening a page or clicking anything.
  await until(() => pipe !== before,50000);
  await until(ready);
  assert.equal(browser.pages().length,2);
  await session.close();
  session = await chrome(ctx,driver,{ start });
  await until(ready);
  assert.equal(browser.pages().length,2);
  assert.equal(personal.url(),'https://other.invalid/private');
  await session.close();
  assert.deepEqual(browser.pages(),[personal]);
  await browser.close();
  session = await chrome(ctx,driver,{ start });
  await launch();
  await until(ready);
  const owned = browser.pages().filter(p => p.url().startsWith('https://flow.google.com/'));
  assert.equal(owned.length,1);
  // The owner repurposes the helper tab. It must immediately be left alone.
  await owned[0].goto('https://other.invalid/private');
  await until(() => !session.current());
  assert.deepEqual(await session.diagnose(), {});
  await session.close();
  assert.equal(owned[0].isClosed(),false);
  assert.equal(owned[0].url(),'https://other.invalid/private');
});
