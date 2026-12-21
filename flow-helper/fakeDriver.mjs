// For isolated tests only. No browser or Google account.
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { DriverError } from './errors.mjs';

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
export async function check() { return { state: process.env.SUBCREW_FAKE_STATE || 'ready' }; }
export async function generate(page, task, ctx) {
  if (ctx.sharedBrowser !== true) throw Error('A shared browser is required.');
  if (task.references.length && !task.acceptUploadRights) {
    throw new DriverError('needs_owner', "Check Agree to Flow's upload notice in Picture jobs.");
  }
  for (const ref of task.references) await fs.readFile(ref.path);
  if (task.prompt === 'slow') await sleep(4000);
  if (['refused','limit','needs_owner','error'].includes(task.prompt)) {
    throw new DriverError(task.prompt, 'Simulated ' + task.prompt, { retryAfterSeconds: 30 });
  }
  return { bytes, mediaType: 'image/png' };
}
export async function diagnose() {
  return { url: 'https://example.invalid/', title: 'Test page', text: 'Fake driver', screenshot: bytes };
}
