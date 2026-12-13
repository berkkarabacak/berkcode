// Ignore provider names and numbers in variant suffixes (e.g. k3-256k).
function parts(id) {
  const name = id.slice(id.lastIndexOf('/') + 1);
  const number = /\d+(?:\.\d+)*/;
  const version = name.match(number)?.[0].split('.').map(Number) ?? [-1];
  return { id, version, variant: name.replace(number, '#') };
}

export function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** Prefer the CLI's variant within the highest version, then preserve catalog order. */
export function newestModel(models, defaultId) {
  const choices = models.map(m => parts(typeof m === 'string' ? m : m.id));
  if (!choices.length) return null;
  const best = choices.reduce((a, b) => compareVersions(a.version, b.version) >= 0 ? a : b);
  const latest = choices.filter(m => !compareVersions(m.version, best.version));
  const preferred = parts(defaultId ?? '');
  return latest.find(m => m.id === defaultId)?.id
    ?? latest.find(m => m.variant === preferred.variant)?.id
    ?? best.id;
}
