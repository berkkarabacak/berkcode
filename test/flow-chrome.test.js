import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chrome } from '../flow-helper/chrome.mjs';
import { listen, origin, provision } from '../flow-helper/extension.mjs';
import { channel, ports } from '../flow-helper/extension/wire.js';
import { tabTransport } from '../flow-helper/tabTransport.mjs';

const require = createRequire(new URL('../flow-helper/package.json',import.meta.url));
let WebSocket;
try { WebSocket = require('playwright-core/lib/utilsBundle').ws; } catch { /* server-only install */ }

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'flow-chrome-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('first start after 1.1.1 provisions a stable private extension, preserving pairing and driver data', t => {
  const data = folder(t);
  fs.writeFileSync(path.join(data,'config.json'), 'private-placeholder');
  fs.writeFileSync(path.join(data,'flow-state.json'), 'existing');
  const { directory, secret } = provision(data);
  assert.equal(directory,path.join(data,'extension'));
  assert.ok(/^[a-f0-9]{64}$/.test(secret));
  assert.ok(provision(data).secret === secret);
  assert.ok(provision(folder(t)).secret !== secret);
  assert.match(origin,/^chrome-extension:\/\/[a-p]{32}$/);
  assert.equal(fs.readFileSync(path.join(data,'flow-state.json'),'utf8'),'existing');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory,'manifest.json')));
  assert.equal(manifest.manifest_version,3);
  assert.deepEqual(manifest.permissions,['debugger','storage','alarms']);
  assert.deepEqual(manifest.host_permissions,['https://flow.google.com/*','http://127.0.0.1/*']);
  assert.equal(manifest.web_accessible_resources,undefined);
  assert.ok(fs.existsSync(path.join(directory,manifest.background.service_worker)));
  for (const name of fs.readdirSync(directory,{recursive:true})) {
    const file = path.join(directory,name);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file,'utf8').includes('private-placeholder'));
  }
  const installer = fs.readFileSync(new URL('../flow-helper/install.ps1',import.meta.url),'utf8');
  assert.match(installer,/provision\(process\.argv/);
  assert.match(installer,/chrome:\/\/extensions.*Developer mode/);
  assert.match(installer,/Load unpacked/);
  assert.doesNotMatch(installer,/chrome-profile|chrome:\/\/inspect/);
});

test('loopback rejects web origins, other extensions, wrong pairing on either end and replays', {
  timeout:10000, skip:!WebSocket,
}, async t => {
  const data = folder(t);
  const links = [];
  const server = await listen(data, pipe => links.push(pipe));
  t.after(() => server.close());
  const second = await listen(folder(t), () => {});
  t.after(() => second.close());
  assert.ok(ports.includes(server.port) && ports.includes(second.port) && server.port !== second.port);
  const url = 'ws://127.0.0.1:' + server.port + '/flow';
  for (const from of ['https://flow.google.com','http://127.0.0.1','chrome-extension://'+'a'.repeat(32),undefined]) {
    const socket = new WebSocket(url,{origin:from});
    const [error] = await once(socket,'error');
    assert.match(error.message,/401/);
  }
  const { secret } = provision(data);
  const wrong = new WebSocket(url,{origin});
  await once(wrong,'open');
  let authorized = false;
  const unpaired = channel(wrong,provision(folder(t)).secret,false);
  unpaired.onready = () => { authorized = true; };
  await once(wrong,'close');
  assert.equal(authorized,false);
  assert.equal(links.length,0);

  const socket = new WebSocket(url,{origin});
  await once(socket,'open');
  const captured = [];
  const write = socket.send.bind(socket);
  socket.send = bytes => { captured.push(bytes); write(bytes); };
  const joined = new Promise(resolve => {
    const pipe = channel(socket,secret,false);
    pipe.onready = () => pipe.send({ type:'join',version:'1.0.0' });
    pipe.onpacket = resolve;
  });
  assert.equal((await joined).type,'accepted');
  assert.equal(links.length,1);
  socket.close();
  await once(socket,'close');
  const replay = new WebSocket(url,{origin});
  await once(replay,'open');
  for (const data of captured) replay.send(data);
  await once(replay,'close');
  assert.equal(links.length,1);
});

test('an older extension reloads only when idle', { skip:!WebSocket, timeout:8000 }, async t => {
  const data = folder(t);
  let busy = true;
  const server = await listen(data, () => {}, () => busy);
  t.after(() => server.close());
  const { secret } = provision(data);
  async function join() {
    const socket = new WebSocket('ws://127.0.0.1:'+server.port+'/flow',{origin});
    await once(socket,'open');
    const pipe = channel(socket,secret,false);
    const reply = await new Promise(resolve => {
      pipe.onready = () => pipe.send({ type:'join', version:'0.0.1' });
      pipe.onpacket = resolve;
    });
    pipe.close();
    await once(socket,'close');
    return reply.type;
  }
  assert.equal(await join(),'accepted');
  busy = false;
  assert.equal(await join(),'reload');
});

test('absent extension waits for owner, signed-out checks are one minute apart, closed tab waits for work', async t => {
  t.mock.timers.enable({ apis:['Date'] });
  const tabs = [], diagnosed = [], checked = [];
  const ctx = { sharedBrowser:true };
  let connect, signedIn = false;
  const context = {
    pages() { assert.fail('must never enumerate existing tabs'); },
    async newPage() {
      const page = {
        closed:false, location:'https://flow.google.com/',
        isClosed() { return this.closed; },
        url() { return this.location; },
        async close() { this.closed = true; },
      };
      tabs.push(page);
      return page;
    },
  };
  const driver = {
    async check(tab, options) {
      assert.equal(options.sharedBrowser,true);
      checked.push(tab);
      return { state:signedIn ? 'ready' : 'needs_sign_in' };
    },
    async diagnose(tab) { diagnosed.push(tab); return { title:'Flow' }; },
  };
  const session = await chrome(ctx,driver,{
    start(data,link) { connect = link; return {close(){}}; },
    connect() { return { isConnected:() => true, contexts:() => [context] }; },
  });
  assert.deepEqual(await session.check(),{state:'needs_owner',note:'Install or switch on the Subcrew extension in Chrome (chrome://extensions).'});
  await connect({},false);
  const signedOut = { state:'needs_sign_in', note:'Sign in to Google in your normal Chrome.' };
  assert.deepEqual(await session.check(),signedOut);
  signedIn = true;
  t.mock.timers.tick(59999);
  assert.deepEqual(await session.check(),signedOut);
  assert.equal(checked.length,1);
  t.mock.timers.tick(1);
  assert.equal((await session.check()).state,'ready');
  assert.equal((await session.diagnose()).title,'Flow');
  for (const url of ['https://accounts.google.com/', 'https://mail.example/', 'https://flow.google.com.example/']) {
    tabs[0].location = url;
    assert.deepEqual(await session.diagnose(), {});
  }
  tabs[0].closed = true;
  await session.check();
  assert.equal(tabs.length,1);
  assert.deepEqual(await session.diagnose(),{});
  assert.deepEqual(diagnosed,[tabs[0]]);
  assert.equal(await session.forTask(),tabs[1]);
  await session.close();
  assert.equal(tabs[1].closed,true);
});

test('transport never forwards browser commands, foreign session requests or unowned child events', async () => {
  const sent = [], received = [];
  const pipe = { send: msg => sent.push(msg) };
  const transport = tabTransport(pipe);
  transport.onmessage = msg => received.push(msg);
  transport.send({id:1,method:'Browser.getVersion'});
  transport.send({id:2,method:'Target.setAutoAttach'});
  transport.send({id:3,method:'Target.createTarget',params:{url:'about:blank'}});
  pipe.onpacket({type:'reply',id:3});
  const sessionId = received[0].params.sessionId;
  for (const method of ['Browser.close','Storage.getCookies','Network.setCookie','Security.enable','Target.getTargets','Target.attachToTarget']) {
    transport.send({id:4,method,sessionId});
  }
  transport.send({id:5,method:'Page.navigate',sessionId:'foreign'});
  pipe.onpacket({type:'event',child:'foreign',method:'Page.loadEventFired'});
  await Promise.resolve();
  assert.equal(sent.length,1);
  assert.equal(received.filter(r=>r.error).length,7);
  pipe.onpacket({type:'event',method:'Target.attachedToTarget',params:{sessionId:'frame',targetInfo:{type:'iframe'}}});
  transport.send({id:6,method:'Runtime.enable',sessionId:'frame'});
  assert.equal(sent[1].child,'frame');
});
