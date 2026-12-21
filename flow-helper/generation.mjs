import { DriverError } from './errors.mjs';

// The driver's own timeout should normally win and explain what went wrong.
export async function generate(driver, page, task, references, ctx) {
  const timeoutMs = 300_000;
  let timer;
  try {
    return await Promise.race([
      driver.generate(page, {
        prompt: task.prompt, aspectRatio: task.aspect_ratio, model: task.model, references,
        acceptUploadRights: task.accept_upload_rights === true, timeoutMs,
      }, ctx),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new DriverError('needs_owner', 'Generation timed out. Check Flow.')), timeoutMs + 60_000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export function ownerPause(note, duration = 600_000) {
  const until = Date.now() + duration;
  return () => Date.now() < until ? { state: 'needs_owner', note } : null;
}

export function retrySeconds(value) {
  return Number.isFinite(value) ? Math.min(86400, Math.max(1, Math.ceil(value))) : undefined;
}

export async function diagnostics(driver, page) {
  // Do not invoke the screenshot-taking driver on a Google account page.
  function sensitive(url) {
    try { return /(^|\.)accounts\.google\.com\.?$/i.test(new URL(url).hostname); }
    catch { return false; }
  }
  try {
    if (page.url && sensitive(page.url())) return {};
    const info = await driver.diagnose(page);
    if ((info.url && sensitive(info.url)) || (page.url && sensitive(page.url()))) return {};
    return info;
  } catch { return {}; }
}
