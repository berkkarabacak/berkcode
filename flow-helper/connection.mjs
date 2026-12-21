import fs from 'node:fs';
import path from 'node:path';

export const base = '/api/v1/images/workers';
export function configure(dataDir, version, shutdown) {
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const url = new URL(config.link);
  const match = url.pathname.match(/^(.*)\/connect\/([\w-]+)$/);
  if (!match || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw Error();
  const secret = match[2];
  const address = url.origin + match[1];
  const worker = { worker_id: config.worker_id, name: config.name, version, provider: 'flow' };
  if (!/^[\w-]{8,64}$/.test(worker.worker_id)) throw Error();

  function requestSignal(timeout) {
    const deadline = AbortSignal.timeout(timeout);
    return AbortSignal.any ? AbortSignal.any([shutdown.signal, deadline]) : deadline;
  }

  async function request(route, { json, bytes, type, binary, lease, timeout = 40000 } = {}) {
    const headers = { Authorization: 'Bearer ' + secret };
    if (lease) headers['X-Flow-Lease'] = lease;
    if (json || bytes) headers['Content-Type'] = type || 'application/json';
    const response = await fetch(address + base + route, {
      method: json || bytes ? 'POST' : 'GET', body: bytes ?? JSON.stringify(json), headers,
      redirect: 'error', signal: requestSignal(timeout),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(Error('Subcrew returned HTTP ' + response.status), { status: response.status });
    }
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
  }

  return { secret, worker, request };
}
