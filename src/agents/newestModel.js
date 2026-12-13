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
