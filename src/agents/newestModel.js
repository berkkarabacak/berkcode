// Keep the provider in the family, but never take its digits as a version.
function parts(id) {
  const offset = id.lastIndexOf('/') + 1;
  const match = id.slice(offset).match(/\d+(?:\.\d+)*/);
  if (!match || /\d{3}/.test(match[0])) return null;
  const start = offset + match.index;
  return { family: id.slice(0, start), version: match[0].split('.').map(Number), variant: id.slice(start + match[0].length) };
}

export function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

// Words that mark a model that is not a plain newer release: previews and smaller, cheaper sizes.
const NOT_MAIN_LINE = /preview|beta|alpha|\bexp\b|experimental|mini|nano|lite|small|flash/i;

/**
 * The newest numbered model of a list, for a CLI whose own default has no version number (Kimi's
 * "kimi-for-coding" is an older model). Previews and smaller sizes don't count; of one version, the plainest
 * (shortest) name wins, so "k3.1-pro" beats "k3.1-pro-highspeed". Null when no model has a version.
 */
export function newestNumbered(models, provider = '') {
  let best = null;
  for (const id of models.map(m => typeof m === 'string' ? m : m.id)) {
    if (!id?.startsWith(provider) || NOT_MAIN_LINE.test(id.slice(id.lastIndexOf('/') + 1))) continue;
    const next = parts(id);
    if (!next) continue;
    const order = best ? compareVersions(next.version, best.version) : 1;
    if (order > 0 || (order === 0 && id.length < best.id.length)) best = { id, version: next.version };
  }
  return best?.id ?? null;
}

/** Only upgrade within the CLI default's family and variant. */
export function newestModel(models, defaultId) {
  const ids = models.map(m => typeof m === 'string' ? m : m.id);
  let best = defaultId || ids[0] || null;
  let current = best && parts(best);
  if (!current) return best;
  for (const id of ids) {
    const next = parts(id);
    if (next && next.family === current.family && next.variant === current.variant &&
        compareVersions(next.version, current.version) > 0) {
      best = id;
      current = next;
    }
  }
  return best;
}
