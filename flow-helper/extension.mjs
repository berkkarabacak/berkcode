import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { channel, ports } from './extension/wire.js';

const source = fileURLToPath(new URL('./extension/', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json')));
const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
  .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
export const origin = 'chrome-extension://' + id;

function publish(file, bytes) {
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// Publish a complete release by switching the manifest last. Chrome may still
// be running the previous worker, so leave its versioned imports in place.
export function provision(data) {
  const directory = path.join(data, 'extension');
  const release = 'v' + manifest.version;
  fs.mkdirSync(path.join(directory, release), { recursive: true, mode: 0o700 });
  const tokenFile = path.join(directory, 'pairing.txt');
  if (!fs.existsSync(tokenFile)) publish(tokenFile, randomBytes(32).toString('hex'));
  const secret = fs.readFileSync(tokenFile, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('Invalid extension pairing file.');
  for (const name of ['worker.js','wire.js']) {
    const dest = path.join(directory, release, name);
    const bytes = fs.readFileSync(path.join(source, name));
    if (!fs.existsSync(dest) || !bytes.equals(fs.readFileSync(dest))) publish(dest, bytes);
  }
  const file = path.join(directory, 'manifest.json');
  const content = JSON.stringify({ ...manifest, background: { ...manifest.background, service_worker: release + '/worker.js' } });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) publish(file, content);
  return { secret, directory };
}

export async function listen(data, onLink, busy = () => false) {
  const { secret } = provision(data);
  const { wsServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  for (const port of ports) {
    const server = new wsServer({
      host: '127.0.0.1', port, path: '/flow', maxPayload: 64 * 1024 * 1024,
      verifyClient: ({ req }) => req.headers.origin === origin && req.headers.host === '127.0.0.1:' + port,
    });
    try { await once(server,'listening'); }
    catch (err) {
      if (err.code === 'EADDRINUSE') continue;
      throw err;
    }
    let active, deferred;
    server.on('connection', socket => {
      if (active || server.clients.size > 8) return socket.terminate();
      const deadline = setTimeout(() => socket.terminate(), 5000);
      const pipe = channel(socket, secret, true);
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(deadline);
        if (active === socket) active = deferred = undefined;
        pipe.onclose?.();
      });
      pipe.onpacket = packet => {
        if (packet.type !== 'join' || active) return pipe.close();
        active = socket;
        clearTimeout(deadline);
        const newer = manifest.version.localeCompare(packet.version, 'en', { numeric: true }) > 0;
        if (newer) {
          const reload = () => pipe.send({ type:'reload', version:manifest.version });
          if (!busy()) return reload();
          deferred = reload;
        }
        pipe.send({ type:'accepted' });
        onLink(pipe, packet.waiting === true);
      };
    });
    return { port, idle() {
      deferred?.();
      deferred = undefined;
    }, close() {
      for (const socket of server.clients) socket.terminate();
      server.close();
    } };
  }
  throw Error('No local port available for the Subcrew extension.');
}
