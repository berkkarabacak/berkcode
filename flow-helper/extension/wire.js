// Shared by Node and the extension. An Origin check alone cannot authenticate a
// local process. Even a program forwarding the handshake must not be able to
// inject commands or read pictures. Only fresh nonces travel in the clear.
export const ports = [43781, 43782, 43783, 43784];
const utf8 = new TextEncoder();
const decode = new TextDecoder();

export function channel(socket, secret, server) {
  const local = crypto.getRandomValues(new Uint8Array(32));
  socket.binaryType = 'arraybuffer';
  const pipe = { close: () => socket.close() };
  let key, incoming = Promise.resolve(), outgoing = Promise.resolve();
  let sent = 0, received = 0;
  function params(direction, sequence) {
    const iv = new Uint8Array(12);
    iv[0] = Number(direction);
    new DataView(iv.buffer).setBigUint64(4, BigInt(sequence));
    return { name: 'AES-GCM', iv };
  }
  pipe.send = packet => {
    outgoing = outgoing.then(async () => {
      const body = utf8.encode(JSON.stringify(packet));
      const data = await crypto.subtle.encrypt(params(server, ++sent), key, body);
      if (socket.readyState === 1) socket.send(data);
    }).catch(pipe.close);
  };
  async function handle(data) {
    if (!(data instanceof ArrayBuffer)) return pipe.close();
    if (!key) {
      if (data.byteLength !== 32) return pipe.close();
      if (server) socket.send(local);
      const salt = new Uint8Array(64);
      salt.set(local, server ? 0 : 32);
      salt.set(new Uint8Array(data), server ? 32 : 0);
      const material = await crypto.subtle.importKey('raw', utf8.encode(secret), 'HKDF', false, ['deriveKey']);
      key = await crypto.subtle.deriveKey({ name:'HKDF', hash:'SHA-256', salt, info:utf8.encode('subcrew-flow-v1') },
        material, { name:'AES-GCM', length:256 }, false, ['encrypt','decrypt']);
      pipe.send({ type:'proof' });
      return;
    }
    const body = await crypto.subtle.decrypt(params(!server, ++received), key, data);
    const packet = JSON.parse(decode.decode(body));
    if (received === 1) {
      if (packet.type !== 'proof') return pipe.close();
      pipe.onready?.();
    } else pipe.onpacket?.(packet);
  }
  socket.onmessage = event => {
    incoming = incoming.then(() => handle(event.data)).catch(pipe.close);
  };
  if (!server) socket.send(local);
  return pipe;
}
