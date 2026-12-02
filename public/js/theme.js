// Loaded before the stylesheet on each HTML page so saved choices apply to the first paint.
(() => {
  const key = 'runner.appearance';
  const choices = ['system', 'light', 'dark'];
  let choice = 'system';
  const apply = (value) => {
    choice = choices.includes(value) ? value : 'system';
    document.documentElement.dataset.appearance = choice;
  };
  try { apply(localStorage.getItem(key)); } catch { apply('system'); }

  globalThis.appTheme = {
    get: () => choice,
    set(value) {
      apply(value);
      try { localStorage.setItem(key, choice); } catch {}
    },
  };
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
