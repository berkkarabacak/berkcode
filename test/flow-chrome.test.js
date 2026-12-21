import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chrome, endpoint, portFile } from '../flow-helper/chrome.mjs';
import { connectChrome, tabTransport } from '../flow-helper/tabTransport.mjs';

const portData = '54321\r\n/devtools/browser/unique-id\r\n';
const openChrome = 'Open Chrome, go to chrome://inspect/#remote-debugging and tick Allow remote debugging.';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-chrome-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir,'DevToolsActivePort');
  fs.writeFileSync(file, portData);
  return file;
}

test('only strict loopback browser endpoints from the default Chrome data folder', t => {
  assert.equal(portFile('win32','home','local'), path.join('local','Google','Chrome','User Data','DevToolsActivePort'));
  assert.equal(portFile('darwin','home'), path.join('home','Library','Application Support','Google','Chrome','DevToolsActivePort'));
  assert.equal(portFile('linux','home'), path.join('home','.config','google-chrome','DevToolsActivePort'));
  const file = fixture(t);
  assert.equal(endpoint(file), 'ws://127.0.0.1:54321/devtools/browser/unique-id');
  for (const data of ['0','65536','-23','001','1e3','1@evil.test','123:123','123 ']) {
    fs.writeFileSync(file, data+'\n/devtools/browser/test');
    assert.equal(endpoint(file), undefined);
  }
  for (const suffix of ['', '../private', 'x?port=5', 'x/../y', 'a#b', 'x\nextra', '%2f', 'a\\b', '@evil.test']) {
    fs.writeFileSync(file,'123\n/devtools/browser/'+suffix);
    assert.equal(endpoint(file), undefined);
  }
  fs.writeFileSync(file,'123\nws://remote/devtools/browser/id');
  assert.equal(endpoint(file), undefined);
});

function laptop(t) {
  const file = fixture(t);
  const tabs = [], diagnosed = [], checked = [];
  const ctx = { sharedBrowser: true };
  const state = { connects: 0, disconnects: 0, connected: true, signedIn: true };
  const context = {
    pages() { assert.fail('must never enumerate existing tabs'); },
    async newPage() {
      const page = {
        closed: false, location: 'about:blank',
        isClosed() { return this.closed; },
        url() { return this.location; },
        async goto(url) { this.location = url; },
        async close() { this.closed = true; },
      };
      tabs.push(page);
      return page;
    },
  };
  const driver = {
    async check(tab, options) {
      assert.equal(options.sharedBrowser, true);
      checked.push(tab);
      return { state: state.signedIn ? 'ready' : 'needs_sign_in' };
    },
    async diagnose(tab) { diagnosed.push(tab); return { title: 'Flow' }; },
  };
  const connect = async (url, opts) => {
    assert.equal(url, 'ws://127.0.0.1:54321/devtools/browser/unique-id');
    assert.deepEqual(opts, { timeout: 180000, noDefaults: true });
    state.connects++;
    if (state.failure) throw state.failure;
    if (state.prompt) await state.prompt;
    return {
      browser: {
        contexts: () => [context], isConnected: () => state.connected,
        close() { assert.fail('must disconnect only'); },
      },
      disconnect: () => state.disconnects++,
    };
  };
  const session = chrome(ctx, driver, { file, connect });
  t.after(() => session.close());
  return { file, state, session, tabs, diagnosed, checked };
}

test('one connection, one owned tab, private diagnostics, no replacement until work, tab-only shutdown', async t => {
  const { session, state, tabs, diagnosed, checked, file } = laptop(t);
  assert.equal((await session.check()).state, 'ready');
  assert.equal(tabs[0].url(), 'https://flow.google.com/');
  assert.equal(await session.forTask(), tabs[0]);
  assert.equal((await session.diagnose()).title, 'Flow');
  for (const url of ['https://accounts.google.com/', 'https://mail.example/', 'https://flow.google.com.example/']) {
    tabs[0].location = url;
    assert.deepEqual(await session.diagnose(), {});
  }
  tabs[0].closed = true;
  await session.check();
  await session.check();
  assert.equal(tabs.length, 1);
  assert.deepEqual(await session.diagnose(), {});
  assert.deepEqual(diagnosed, [tabs[0]]);
  assert.equal(await session.forTask(), tabs[1]);
  assert.deepEqual(checked, tabs);
  assert.equal(state.connects, 1);
  await session.close();
  assert.equal(tabs[1].closed, true);
  assert.equal(state.disconnects, 1);
  assert.equal(fs.readFileSync(file,'utf8'), portData);
});

test('missing file, dead port and browser exit wait quietly for Chrome', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { session, file, state, tabs } = laptop(t);
  fs.rmSync(file);
  const offline = { state:'needs_owner', note: openChrome };
  assert.deepEqual(await session.check(), offline);
  assert.equal(state.connects, 0);
  fs.writeFileSync(file, portData);
  state.failure = Object.assign(Error(), { code: 'ECONNREFUSED' });
  assert.deepEqual(await session.check(), offline);
  state.failure = null;
  t.mock.timers.tick(5000);
  assert.equal((await session.check()).state, 'ready');
  state.connected = false;
  assert.deepEqual(await session.check(), offline);
  assert.equal(tabs.length, 1);
  assert.equal(session.current(), undefined);
  state.connected = true;
  t.mock.timers.tick(5000);
  assert.equal((await session.check()).state, 'ready');
  assert.equal(tabs.length, 2);
});

test('pending permission remains a single request, rejection or timeout waits five minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { session, state } = laptop(t);
  let reject;
  state.prompt = new Promise((_, no) => { reject = no; });
  const prompt = { state:'needs_owner', note:'Click Allow in Chrome.' };
  assert.deepEqual(await session.check(), prompt);
  assert.deepEqual(await session.check(), prompt);
  reject(Error('Refused'));
  await new Promise(resolve => setImmediate(resolve));
  state.prompt = null;
  t.mock.timers.tick(299999);
  assert.equal((await session.check()).state, 'needs_owner');
  assert.equal(state.connects, 1);
  t.mock.timers.tick(1);
  state.failure = Error('Timed out');
  assert.equal((await session.check()).state, 'needs_owner');
  t.mock.timers.tick(299999);
  await session.check();
  assert.equal(state.connects, 2);
});

test('signed-out helpers recheck the same tab once a minute without opening windows', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { session, state, tabs, checked } = laptop(t);
  state.signedIn = false;
  const signedOut = { state:'needs_sign_in', note:'Sign in to Google in your normal Chrome.' };
  assert.deepEqual(await session.check(), signedOut);
  state.signedIn = true;
  t.mock.timers.tick(59999);
  assert.deepEqual(await session.check(), signedOut);
  assert.equal(checked.length, 1);
  t.mock.timers.tick(1);
  assert.equal((await session.check()).state, 'ready');
  assert.equal(tabs.length, 1);
  assert.equal(state.connects, 1);
});

test('the CDP transport blocks browser-wide overrides, foreign targets and unrelated sessions', async () => {
  const sent = [], received = [];
  const socket = Object.assign(new EventEmitter(), { send: text => sent.push(JSON.parse(text)) });
  const transport = tabTransport(socket);
  transport.onmessage = message => received.push(message);
  for (const method of ['Browser.close','Browser.setDownloadBehavior','Target.getTargets','Target.closeTarget','Target.attachToTarget']) {
    transport.send({ id: 1, method, params: { targetId:'personal' } });
  }
  transport.send({ id: 2, method: 'Page.navigate', sessionId: 'other' });
  socket.emit('message', JSON.stringify({ sessionId:'other', method:'Page.frameNavigated' }));
  assert.equal(received.length,0);
  await Promise.resolve();
  assert.equal(sent.length,0);
  assert.equal(received.filter(r => r.error).length,6);
});

test('installer gives the two steps without creating a profile and helper never starts or kills Chrome', () => {
  const installer = fs.readFileSync(new URL('../flow-helper/install.ps1',import.meta.url),'utf8');
  assert.ok(installer.includes(openChrome));
  assert.ok(installer.includes('Click Allow in Chrome.'));
  assert.doesNotMatch(installer, /chrome-profile/);
  for (const file of ['chrome','worker','tabTransport']) {
    const source = fs.readFileSync(new URL('../flow-helper/'+file+'.mjs',import.meta.url),'utf8');
    assert.doesNotMatch(source, /child_process|\.kill\(|\.launch\(|Browser\.close|Browser\.setDownloadBehavior|chrome-profile/);
  }
});

// Exercise the actual pinned Playwright against an in-memory simulation of
// Chrome on loopback. CI installs the helper dependency on both platforms.
const helperRequire = createRequire(new URL('../flow-helper/package.json', import.meta.url));
let installed = false;
try { installed = !!helperRequire.resolve('playwright-core'); } catch { /* server-only install */ }
test('Playwright attaches exclusively to the newly created target and disconnects without closing Chrome',
  { skip: installed ? false : 'Run npm ci --prefix flow-helper first', timeout: 15000 }, async t => {
    const { wsServer } = helperRequire('playwright-core/lib/utilsBundle');
    const server = new wsServer({ host: '127.0.0.1', port: 0 });
    t.after(() => {
      for (const socket of server.clients) socket.terminate();
      server.close();
    });
    await once(server, 'listening');
    const sent = [];
    server.on('connection', socket => socket.on('message', data => {
      const request = JSON.parse(data);
      sent.push(request);
      const { id, method, sessionId } = request;
      const event = (method, params) => socket.send(JSON.stringify({ method, params }));
      const result = {
        'Browser.getVersion': { product: 'Chrome/145.0', userAgent: 'Chrome' },
        'Target.getTargetInfo': { targetInfo: { type: 'browser' } },
        'Target.createTarget': { targetId: 'mine' },
        'Target.attachToTarget': { sessionId: 'own' },
        'Page.getFrameTree': { frameTree: { frame: { id: 'mine', url: 'about:blank', loaderId: 'L', securityOrigin: 'about:blank' } } },
      }[method] ?? {};
      if (method === 'Target.attachToTarget') {
        for (const [sessionId,targetId] of [['foreign','personal'],['own','mine']]) {
          event('Target.attachedToTarget', { sessionId, targetInfo: { type:'page', browserContextId:'ctx', targetId, url:'about:blank' } });
        }
      }
      if (method === 'Target.closeTarget') event('Target.detachedFromTarget', { sessionId:'own', targetId:'mine' });
      socket.send(JSON.stringify({ id, sessionId, result }));
    }));
    const connection = await connectChrome('ws://127.0.0.1:'+server.address().port+'/devtools/browser/test',
      { timeout: 5000, noDefaults: true }, new AbortController().signal);
    const page = await connection.browser.contexts()[0].newPage();
    await page.close();
    const disconnected = once(connection.browser, 'disconnected');
    connection.disconnect();
    await disconnected;
    assert.deepEqual(sent.filter(r => !r.sessionId).map(r => r.method), [
      'Browser.getVersion','Target.getTargetInfo','Target.createTarget','Target.attachToTarget','Target.closeTarget',
    ]);
    for (const { params, sessionId, method } of sent) {
      if (sessionId) assert.equal(sessionId, 'own');
      if (params?.targetId) assert.equal(params.targetId, 'mine');
      assert.doesNotMatch(method, /^Browser\.(?!getVersion)/);
    }
  });
