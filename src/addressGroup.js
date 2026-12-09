// Network addresses that count together in the sign-in limits (sign-in and accounts, part 4): GitHub and Google sign-ins
// started (src/signinProviders.js) and links asked for by email (src/accountRoutes.js).
import net from 'node:net';

/** Addresses that count together: an IPv6 address by its /64 network, which one home or phone usually has. */
export function addressGroup(ip) {
  const text = String(ip ?? '').toLowerCase();
  const mapped = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!net.isIPv6(text)) return text;
  const [head, tail = ''] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
