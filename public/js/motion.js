// Movement shared by the pages. Three small libraries do the work, all plain browser modules:
//   Paper Shaders (the drifting colours, in colours.js), NumberFlow (rolling numbers)
//   and AutoAnimate (rows that slide to their new place).
// Each is loaded only when it is used, and a page works without it. "Reduce motion" on the device is respected.
import { reducedMotion } from './colours.js';

/** A page that was just opened fades in and settles. */
export function enterPage(el) {
  if (reducedMotion() || !el.animate) return;
  el.animate(
    [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
    { duration: 260, easing: 'cubic-bezier(.2, .7, .2, 1)' },
  );
}

let numberFlow;
/** Shows `value` in `el`, rolling the digits from what was there. Plain text until (or unless) NumberFlow loads. */
export function rollNumber(el, value, format = {}) {
  const plain = () => new Intl.NumberFormat('en-US', format).format(value);
  el.dataset.value = value;
  numberFlow ??= import('number-flow').then(() => true, () => false);
  let flow = el.querySelector('number-flow');
  if (!flow) el.textContent = plain();
  numberFlow.then((ready) => {
    if (!ready || !el.isConnected || el.dataset.value !== String(value)) return;
    flow = el.querySelector('number-flow');
    if (flow) return flow.update(value);
    flow = document.createElement('number-flow');
    flow.locales = 'en-US';
    flow.format = format;
    flow.transformTiming = { duration: 900, easing: 'cubic-bezier(.2, .7, .2, 1)' };
    el.replaceChildren(flow);
    flow.update(reducedMotion() ? value : 0);
    // A timer, not an animation frame: a page in the background gets no frames and would stay at 0.
    if (!reducedMotion()) setTimeout(() => flow.update(Number(el.dataset.value)), 100);
  });
}

/** Rows added to, taken from or moved in `el` slide to their place. */
export function slideRows(el) {
  import('/vendor/auto-animate/index.mjs').then(({ default: autoAnimate }) => autoAnimate(el, { duration: 260 })).catch(() => {});
}
