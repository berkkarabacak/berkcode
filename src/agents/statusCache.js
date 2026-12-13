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
    async status({ refresh: force = false, home, waitForFresh = false } = {}) {
      if (force || !cached.has(home)) return refresh(home);
      if (age(home) >= 10 * 60_000) {
        if (waitForFresh) return refresh(home);
        refresh(home).catch(() => {});
      }
      return cached.get(home).value;
    },
    invalidate(home) {
      cached.delete(home);
      // A caller can still share a check that has already started.
    },
    peek: (home) => cached.get(home)?.value ?? null,
    age,
  };
}
