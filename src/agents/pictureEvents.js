// The CLI may omit arguments altogether. When it exposes them, require an exact,
// ordered match, including duplicates. Never take a saved path from assistant text.
export function matchPicturePaths(args, paths, key = 'referenced_image_paths') {
  if (args === undefined) return true;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return false; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (args.num_last_images_to_include != null) return false;
  const supplied = Object.hasOwn(args, key) ? args[key] : [];
  return Array.isArray(supplied) && supplied.length === paths.length &&
    supplied.every((file, i) => file === paths[i]);
}

export function pictureReport(event) {
  const err = event?.error ?? event;
  const code = err?.code ?? event?.status;
  const message = err?.message;
  if (['limit', 'rate_limit_exceeded', 'usage_limit_reached', 'rate_limit', 429].includes(code)) {
    return { status: 'limit', message, resetAt: err.reset_at ?? err.resets_at ?? err.resetAt };
  }
  if (['refused', 'content_policy_violation', 'safety_refusal'].includes(code)) return { status: 'refused', message };
  if (code === 'error' || code === 'failed') return { status: 'error', message };
  return null;
}
