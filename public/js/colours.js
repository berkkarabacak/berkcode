// The colours that drift behind the start page and the sign-in page (Paper Shaders). The sign-in page loads this file
// before anyone has signed in, so it needs nothing but itself and the open files named in src/auth.js.

const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
export const reducedMotion = () => Boolean(still?.matches);

const PALETTES = {
  light: ['#fbf4ea', '#f6dccd', '#efc1a6', '#f7ead6'],
  dark: ['#211e1b', '#3a2720', '#6d3a28', '#2a2723'],
};
const rgba = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).concat(1);
const darkNow = () => {
  const choice = document.documentElement.dataset.appearance;
  return choice === 'dark' || (choice !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
};

/** The colours have no sharp edges, so a small picture stretched over the area looks the same and spares the graphics chip. */
const MAX_PIXELS = 60_000;
const FRAME_MS = 50;

/**
 * Slow colours that drift behind `el`'s content. The CSS background stays where WebGL is missing or the module does
 * not load. Returns a function that takes it away again.
 */
export function driftingColours(el) {
  let mount = null;
  let closed = false;
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const colours = () => PALETTES[darkNow() ? 'dark' : 'light'].map(rgba);
  const recolour = () => mount?.setUniforms({ u_colors: colours() });
  // The colours drift so slowly that 20 pictures a second look smooth; the library itself would draw at full speed.
  let shown = true;
  let time = 24_000;
  const timer = setInterval(() => {
    if (!mount || !shown || reducedMotion() || document.visibilityState !== 'visible') return;
    time += FRAME_MS * 0.35;
    mount.setFrame(time);
  }, FRAME_MS);
  const visible = new IntersectionObserver(([entry]) => { shown = entry.isIntersecting; });
  visible.observe(el);
  const appearance = new MutationObserver(recolour);
  Promise.all([
    import('/vendor/paper-shaders/shader-mount.js'),
    import('/vendor/paper-shaders/shaders/mesh-gradient.js'),
  ]).then(([{ ShaderMount }, { meshGradientFragmentShader }]) => {
    if (closed) return;
    mount = new ShaderMount(el, meshGradientFragmentShader, {
      u_colors: colours(), u_colorsCount: PALETTES.light.length,
      u_distortion: 0.75, u_swirl: 0.25, u_grainMixer: 0, u_grainOverlay: 0,
      u_fit: 2, u_scale: 1.1, u_rotation: 0, u_offsetX: 0, u_offsetY: 0, u_originX: 0.5, u_originY: 0.5,
      u_worldWidth: 0, u_worldHeight: 0,
    }, undefined, 0, time, 1, MAX_PIXELS);
    el.classList.add('has-shader');
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['data-appearance'] });
    scheme.addEventListener('change', recolour);
  }).catch(() => {});
  return () => {
    closed = true;
    appearance.disconnect();
    scheme.removeEventListener('change', recolour);
    clearInterval(timer);
    visible.disconnect();
    try { mount?.dispose(); } catch { /* the page is already gone */ }
    mount = null;
  };
}
