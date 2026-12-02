import { isIPv4 } from 'node:net';
import { PUBLIC_HOST, PUBLIC_ORIGIN, PUBLIC_URL, SERVER_MODE } from './serverMode.js';
import { getSetting } from './settings.js';

export const webAddress = () => getSetting('web_address') || PUBLIC_URL;
export const webOrigin = () => getSetting('web_address') || PUBLIC_ORIGIN;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

export function acceptsHost(host) {
  return LOOPBACK_HOSTS.has(host) || (SERVER_MODE &&
    (host === PUBLIC_HOST || host === URL.parse(getSetting('web_address'))?.hostname));
}

export function acceptsOrigin(origin) {
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin) || (SERVER_MODE &&
    (origin === PUBLIC_ORIGIN || origin === getSetting('web_address')));
}

function isPrivateHttpHost(host, inputHost) {
  if (host === 'localhost' || host === '[::1]' || /^\[f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (!isIPv4(host) || host !== inputHost) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

/** Return a canonical origin, an empty override, or null for invalid input. */
export function normalizeWebAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim();
  if (!address) return '';
  if (address.length > 2048) return null;
  const match = /^https?:\/\/([\p{L}\p{M}\p{N}.-]+|\[[0-9a-f:.]+\])(?::\d+)?\/?$/iu.exec(address);
  const url = match && URL.parse(address);
  if (!url || url.port === '0') return null;
  const { hostname } = url;
  if (!hostname.startsWith('[') && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/.test(hostname)) return null;
  if (url.protocol === 'http:' && !isPrivateHttpHost(hostname, match[1])) return null;
  return url.origin;
}
