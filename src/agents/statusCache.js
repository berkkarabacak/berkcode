/** Keep each CLI home's readiness separate. The default home uses the undefined key. */
export function statusCache(check) {
  const cached = new Map();
  const pending = new Map();
  const age = (home) => Date.now() - (cached.get(home)?.at ?? -Infinity);

  function refresh(home) {
    if (!pending.has(home)) {
      const request = check(home).then((value) => {
        if (pending.get(home) === request) cached.set(home, { value, at: Date.now() });
        return value;
      }).finally(() => {
        if (pending.get(home) === request) pending.delete(home);
      });
      pending.set(home, request);
    }
    return pending.get(home);
  }

  return {
    async status({ refresh: force = false, home } = {}) {
      if (force || !cached.has(home)) return refresh(home);
      if (age(home) >= 10 * 60_000) refresh(home).catch(() => {});
      return cached.get(home).value;
    },
    invalidate(home) {
      cached.delete(home);
      pending.delete(home);
    },
    peek: (home) => cached.get(home)?.value ?? null,
    age,
  };
}
