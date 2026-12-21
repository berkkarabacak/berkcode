import { acquire } from './lock.mjs';
import { activate, currentVersion, recovery } from './recovery.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function install(data, request, expected, fake) {
  const { version, files, name } = await request('/helper/manifest');
  if (version !== expected || !/^\d+\.\d+\.\d+$/.test(version) || name !== 'subcrew-flow-helper') throw Error('Invalid version.');
  if (version === currentVersion(data) || version === recovery(data).blocked) throw Error('Cannot replace this version.');
  const app = path.join(data, 'app');
  await fs.mkdir(app, { recursive: true });
  const stage = await fs.mkdtemp(path.join(app, '.download-'));
  try {
    const seen = new Set();
    for (const file of files) {
      const parts = file.path.split('/');
      if (parts.some(p => !/^[a-z0-9_-][a-z0-9._-]*$/i.test(p) || p.endsWith('.') || p.toLowerCase() === 'node_modules'
        || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))
        || seen.has(file.path.toLowerCase())) throw Error('Invalid update path.');
      seen.add(file.path.toLowerCase());
      const bytes = await request('/helper/files/' + file.path, { binary: true });
      if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw Error('Update checksum mismatch.');
      const target = path.join(stage, ...parts);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: 'wx' });
    }
    const pkg = JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8'));
    if (pkg.version !== version || pkg.name !== name || !seen.has('package-lock.json') || !seen.has('helper.mjs') || !seen.has('worker.mjs')) throw Error('Incomplete update.');
    if (!fake) {
      const windows = process.platform === 'win32';
      await promisify(execFile)(windows ? 'cmd.exe' : 'npm',
        [...(windows ? ['/d','/c','npm.cmd'] : []), 'ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],
        { cwd: stage, timeout: 180000, windowsHide: true });
    }
    await publish(data, stage, version);
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

// Both the updater and the installer call this after verification and npm ci.
// A failed second rename must leave the original installation usable.
export async function publish(data, stage, version, rename = fs.rename) {
  if (version === currentVersion(data)) throw Error('Cannot replace the running version.');
  await replaceInactive(data, stage, version, rename);
}

// Manual repair of the current version is safe only while the supervisor is stopped.
export async function repair(data, stage, version) {
  const lock = path.join(data, 'helper.lock');
  if (!acquire(lock)) throw Error('Close the running Subcrew Flow helper first.');
  try { await replaceInactive(data, stage, version, fs.rename); }
  finally { await fs.rm(lock, { force: true }); }
}

async function replaceInactive(data, stage, version, rename) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || version === recovery(data).blocked) {
    throw Error('Cannot replace this version.');
  }
  const dest = path.join(data, 'app', version);
  const aside = dest + '.previous-' + randomUUID();
  let moved = false;
  try {
    await rename(dest, aside);
    moved = true;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try {
    await rename(stage, dest);
  } catch (e) {
    if (moved) await rename(aside, dest);
    throw e;
  }
  activate(data, version);
  if (moved) await fs.rm(aside, { recursive: true, force: true }).catch(() => {});
}
