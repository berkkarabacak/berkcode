import { channel, ports } from './wire.js';

const home = 'https://flow.google.com/';
const api = chrome.debugger;
const version = chrome.runtime.getManifest().version;
const children = new Set();
let socket, pipe, attached = false, portIndex = 0, lastReply = 0;
let tabId, waiting = false, opening;
const restored = chrome.storage.session.get(['tabId','waiting']).then(state => {
  tabId = state.tabId;
  waiting = !!state.waiting;
});
const save = () => chrome.storage.session.set({ tabId:tabId ?? null, waiting });
const debuggee = () => ({ tabId });
const allowed = url => url?.startsWith(home) || url?.startsWith('https://accounts.google.com/');

function lost() {
  if (!attached) return;
  attached = false;
  children.clear();
  waiting = true;
  void save();
  pipe?.send({ type:'detached' });
}
chrome.tabs.onRemoved.addListener(id => {
  if (id !== tabId) return;
  tabId = null;
  waiting = true;
  lost();
  void save();
});
api.onDetach.addListener(source => { if (source.tabId === tabId) lost(); });

async function detach(remove) {
  const id = tabId;
  if (attached) {
    attached = false;
    children.clear();
    await api.detach({ tabId:id }).catch(() => {});
  }
  if (remove && id && tabId === id) {
    tabId = null;
    await save();
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (allowed(tab?.url) && (!tab.pendingUrl || allowed(tab.pendingUrl))) {
      await chrome.tabs.remove(id).catch(() => {});
    }
  }
}

async function open() {
  await restored;
  if (attached) throw Error();
  if (tabId && !await chrome.tabs.get(tabId).catch(() => null)) tabId = null;
  // Chrome can retain our debugger session across a service worker restart.
  if (tabId) await api.detach(debuggee()).catch(() => {});
  if (!tabId) {
    const tab = await chrome.tabs.create({ url:home, active:false });
    tabId = tab.id;
    await save();
  }
  const id = tabId;
  // A newly created tab can still be on its initial blank document.
  for (let i = 0; i < 150; i++) {
    const tab = await chrome.tabs.get(id);
    if (tab.url?.startsWith(home) && !tab.pendingUrl) break;
    if (tab.status === 'complete' || i === 149) throw Error();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (id !== tabId || !pipe) throw Error();
  await api.attach({ tabId:id }, '1.3');
  attached = true;
  waiting = false;
  await save();
  if (!pipe) await detach(false);
}

// Only the dynamically created tab and its own flat child sessions are addressable.
// No browser targets, paths on disk, cookie APIs or download settings cross here.
function permitted(method, params) {
  if (method === 'Target.detachFromTarget') return children.has(params.sessionId);
  if (method === 'Target.setAutoAttach') return true;
  if (method === 'Page.navigate') return allowed(params.url);
  if (method === 'DOM.setFileInputFiles' || method === 'Page.setDownloadBehavior') return false;
  if (method.startsWith('Network.')) return ['Network.enable','Network.disable'].includes(method);
  return /^(Page|Runtime|DOM|CSS|Log|Input|Accessibility|Emulation|Inspector|Performance)\./.test(method);
}
api.onEvent.addListener((source, method, params) => {
  if (!attached || source.tabId !== tabId || (source.sessionId && !children.has(source.sessionId))) return;
  if (method === 'Page.frameNavigated' && !source.sessionId && !params.frame.parentId && !allowed(params.frame.url)) {
    lost();
    void api.detach(debuggee()).catch(() => {});
    tabId = null;
    void save();
    return;
  }
  if (method === 'Target.attachedToTarget') {
    if (!['worker','iframe'].includes(params.targetInfo.type)) return;
    children.add(params.sessionId);
  } else if (method === 'Target.detachedFromTarget') {
    if (!children.delete(params.sessionId)) return;
  }
  if (method.startsWith('Network.')) return;
  pipe?.send({ type:'event', method, params, child:source.sessionId });
});

async function dispatch(request, connection) {
  const { id, type, child, method, params = {} } = request;
  try {
    let result;
    if (type === 'open' && !opening) {
      opening = open().finally(() => { opening = null; });
      await opening;
    } else if (type === 'close') {
      await detach(true);
    } else {
      if (type !== 'command' || !attached || (child && !children.has(child)) || !permitted(method, params)) throw Error();
      const target = debuggee();
      const tab = await chrome.tabs.get(target.tabId);
      if (tab.pendingUrl && !allowed(tab.pendingUrl)) throw Error();
      if (!tab.url?.startsWith(home) && !(tab.url?.startsWith('https://accounts.google.com/') &&
          method === 'Page.navigate' && params.url.startsWith(home))) throw Error();
      if (!attached || target.tabId !== tabId || connection !== pipe) throw Error();
      if (child) target.sessionId = child;
      const args = method === 'Target.setAutoAttach' ? {
        autoAttach:true, flatten:true, waitForDebuggerOnStart:true,
        filter:[{ type:'iframe' }, { type:'worker' }, { exclude:true }],
      } : params;
      result = await api.sendCommand(target, method, args);
    }
    connection.send({ type:'reply', id, result:result ?? {} });
  } catch {
    connection.send({ type:'reply', id, error:'Flow tab command unavailable.' });
  }
}

async function connect() {
  if (socket) return;
  const port = ports[portIndex++ % ports.length];
  const ws = socket = new WebSocket('ws://127.0.0.1:' + port + '/flow');
  const timeout = setTimeout(() => ws.close(), 5000);
  ws.onclose = async () => {
    clearTimeout(timeout);
    if (socket !== ws) return;
    pipe = null;
    await detach(false);
    socket = null;
    setTimeout(connect, portIndex % ports.length ? 350 : 4000);
  };
  ws.onopen = async () => {
    await restored;
    const secret = await (await fetch(chrome.runtime.getURL('pairing.txt'), { cache:'no-store' })).text();
    if (!/^[a-f0-9]{64}$/.test(secret) || ws.readyState !== 1) return ws.close();
    const connection = channel(ws, secret, false);
    connection.onready = () => connection.send({ type:'join', version, waiting });
    connection.onpacket = async packet => {
      if (socket !== ws) return;
      if (packet.type === 'reload' && packet.version.localeCompare(version,'en',{numeric:true}) > 0) {
        await detach(true);
        chrome.runtime.reload();
        return;
      }
      if (packet.type === 'accepted') {
        clearTimeout(timeout);
        pipe = connection;
        lastReply = Date.now();
      } else if (packet.type === 'pong') lastReply = Date.now();
      else if (pipe === connection) await dispatch(packet, connection);
    };
  };
}

chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
setInterval(() => {
  if (!socket) void connect();
  else if (pipe && Date.now() - lastReply > 45000) socket.close();
  else pipe?.send({ type:'ping' });
}, 20000);
void connect();
