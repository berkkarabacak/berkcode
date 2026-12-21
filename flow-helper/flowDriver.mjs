// The live page driver will replace this file. Never advertise readiness without it.
import { DriverError } from './errors.mjs';
const note = 'Waiting for the Google Flow page driver to be installed.';
export async function check(page, ctx) { return { state: 'needs_owner', note }; }
export async function generate(page, task, ctx) { throw new DriverError('needs_owner', note); }
export async function diagnose(page) { return { url: page.url(), title: await page.title(), text: note }; }
