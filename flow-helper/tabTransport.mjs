// Playwright normally auto-attaches to every existing and future Chrome tab.
// Instead, attach explicitly to the one target returned by our createTarget.
// Nothing listens on a local port. Chrome still prompts for each connection.
import { createRequire } from 'node:module';
import { once } from 'node:events';

export function tabTransport(socket) {
  let creating, target, session;
  const sessions = new Set();
  const write = message => socket.send(JSON.stringify(message));
  const receive = message => transport.onmessage?.(message);
  const transport = {
    close() { socket.close(); },
    send(message) {
      const { id, method, params, sessionId } = message;
      const reject = () => queueMicrotask(() => receive({ id, sessionId, error: {
        code: -32000, message: 'Outside the Flow helper tab.',
      } }));
      if (sessionId) {
        if (!sessions.has(sessionId) || /^(Browser|Storage|Security)\./.test(method)) return reject();
        if (method === 'Target.setAutoAttach') {
          // Subframes and dedicated workers of our own page, never popup tabs.
          const filter = [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }];
          return write({ ...message, params: { ...params, filter } });
        }
        if (method.startsWith('Target.') && method !== 'Target.detachFromTarget') return reject();
        return write(message);
      }
      if (method === 'Target.setAutoAttach') {
        return queueMicrotask(() => receive({ id, result: {} }));
      }
      if (method === 'Browser.getVersion' || (method === 'Target.getTargetInfo' && !params?.targetId)) return write(message);
      if (method === 'Target.createTarget' && !creating && !target && params.url === 'about:blank') {
        creating = id;
        return write(message);
      }
      if (method === 'Target.closeTarget' && target && params.targetId === target) return write(message);
      reject();
    },
  };
  socket.on('close', () => transport.onclose?.());
  socket.on('message', data => {
    let message;
    try { message = JSON.parse(data); } catch { return transport.close(); }
    const { id, method, params, sessionId, result } = message;
    if (sessionId && !sessions.has(sessionId)) return;
    if (!sessionId && creating && id === creating) {
      if (!target && result?.targetId) {
        target = result.targetId;
        // Hold the create reply until Playwright has received the attach event.
        return write({ id, method: 'Target.attachToTarget', params: { targetId: target, flatten: true } });
      }
      creating = undefined;
      if (!session || session !== result?.sessionId) return transport.close();
      return receive({ id, result: { targetId: target } });
    }
    if (method === 'Target.attachedToTarget') {
      if (!sessionId) {
        if (!creating || !target || params.targetInfo.targetId !== target || session) return;
        session = params.sessionId;
      } else if (!['iframe','worker'].includes(params.targetInfo.type)) return;
      sessions.add(params.sessionId);
    } else if (method === 'Target.detachedFromTarget') {
      if (!sessions.delete(params.sessionId)) return;
      if (params.sessionId === session) {
        params.targetId ??= target;
        target = session = undefined;
        sessions.clear();
      }
    } else if (!sessionId && !id) return;
    receive(message);
  });
  return transport;
}

export async function connectChrome(endpoint, options, signal) {
  const { chromium } = await import('playwright-core');
  // Use the WebSocket implementation shipped with our pinned Playwright.
  const { ws: WebSocket } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  signal.throwIfAborted();
  const socket = new WebSocket(endpoint, { followRedirects: false, handshakeTimeout: options.timeout });
  const abort = () => socket.terminate();
  signal.addEventListener('abort', abort, { once: true });
  socket.once('close', () => signal.removeEventListener('abort', abort));
  socket.on('error', () => socket.terminate());
  try {
    await once(socket, 'open');
    const transport = tabTransport(socket);
    const browser = await chromium.connectOverCDP(transport, options);
    return { browser, disconnect: () => transport.close() };
  } catch (error) {
    socket.terminate();
    throw error;
  }
}
