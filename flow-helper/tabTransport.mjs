// Playwright expects a browser endpoint. Emulate it locally, exposing only a
// single synthetic target. Chrome receives commands through the extension's
// tab debugger, never through a browser connection.
export function tabTransport(pipe) {
  const requests = new Map(), children = new Set();
  let session, next = 0;
  const receive = message => transport.onmessage?.(message);
  function detach() {
    if (!session) return;
    const old = session;
    session = undefined;
    children.clear();
    receive({ method:'Target.detachedFromTarget', params:{ sessionId:old, targetId:old } });
  }
  const transport = {
    close: () => pipe.close(),
    send(message) {
      const { id, method, params, sessionId } = message;
      const reply = (result = {}, error) => queueMicrotask(() => receive({ id, sessionId, result, error }));
      const reject = () => reply(undefined, { code:-32000, message:'Outside the Flow helper tab.' });
      function call(type, args = {}) {
        requests.set(id, { type, reply });
        pipe.send({ type, id, ...args });
      }
      if (!sessionId) {
        if (method === 'Browser.getVersion') return reply({ product:'Chrome/125.0', userAgent:'Chrome' });
        if (method === 'Target.getTargetInfo') return reply({ targetInfo:{ type:'browser' } });
        if (method === 'Target.setAutoAttach') return reply();
        if (method === 'Target.createTarget' && !session && params.url === 'about:blank') return call('open');
        if (method === 'Target.closeTarget' && session && params.targetId === session) return call('close');
        return reject();
      }
      if (!session || (sessionId !== session && !children.has(sessionId))) return reject();
      if (/^(Browser|Storage|Security)\./.test(method) || /cookie/i.test(method)) return reject();
      if (method.startsWith('Target.') && method !== 'Target.setAutoAttach' &&
          !(method === 'Target.detachFromTarget' && children.has(params.sessionId))) return reject();
      call('command', { method, params, child:sessionId === session ? undefined : sessionId });
    },
  };
  pipe.onclose = () => transport.onclose?.();
  pipe.onpacket = packet => {
    const { type, id, method, params, child } = packet;
    if (type === 'ping') return pipe.send({ type:'pong' });
    if (type === 'detached') return detach();
    if (type === 'reply') {
      const request = requests.get(id);
      if (!request) return;
      requests.delete(id);
      if (packet.error) return request.reply(undefined, { code:-32000, message:packet.error });
      if (request.type === 'open') {
        session = 'flow-' + (++next);
        receive({ method:'Target.attachedToTarget', params:{ sessionId:session, waitingForDebugger:false,
          targetInfo:{ type:'page', targetId:session, browserContextId:'default', url:'https://flow.google.com/' } } });
        return request.reply({ targetId:session });
      }
      if (request.type === 'close') detach();
      return request.reply(packet.result);
    }
    if (type !== 'event' || !session || (child && !children.has(child))) return;
    if (method === 'Target.attachedToTarget') {
      if (!['worker','iframe'].includes(params.targetInfo.type)) return;
      children.add(params.sessionId);
    } else if (method === 'Target.detachedFromTarget' && !children.delete(params.sessionId)) return;
    receive({ sessionId:child || session, method, params });
  };
  return transport;
}

export async function connectChrome(pipe) {
  const { chromium } = await import('playwright-core');
  return chromium.connectOverCDP(tabTransport(pipe), { timeout:15000, noDefaults:true });
}
