import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function install(data, request, expected, fake) {
  const { version, files, name } = await request('/helper/manifest');
  if (version !== expected || !/^\d+\.\d+\.\d+$/.test(version) || name !== 'subcrew-flow-helper') throw Error('Invalid version.');
  const app = path.join(data, 'app');
  await fs.mkdir(app, { recursive: true });
  const stage = await fs.mkdtemp(path.join(app, '.download-'));
  const dest = path.join(app, version);
  try {
    const seen = new Set();
    for (const file of files) {
      const parts = file.path.split('/');
      if (parts.some(p => !/^[a-z0-9_-][a-z0-9._-]*$/i.test(p) || p.endsWith('.') || p.toLowerCase() === 'node_modules')
        || seen.has(file.path.toLowerCase())) throw Error('Invalid update path.');
      seen.add(file.path.toLowerCase());
      const bytes = await request('/helper/files/' + file.path, { binary: true });
      if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw Error('Update checksum mismatch.');
      const target = path.join(stage, ...parts);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: 'wx' });
    }
    const pkg = JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8'));
    if (pkg.version !== version || pkg.name !== name || !seen.has('helper.mjs') || !seen.has('worker.mjs')) throw Error('Incomplete update.');
    if (!fake) {
      const windows = process.platform === 'win32';
      await promisify(execFile)(windows ? 'cmd.exe' : 'npm',
        [...(windows ? ['/d','/c','npm.cmd'] : []), 'install','--omit=dev','--ignore-scripts','--no-fund','--no-audit'],
        { cwd: stage, timeout: 180000, windowsHide: true });
    }
    // Never edit the running version. Publish only after the entire download and install.
    await fs.rm(dest, { recursive: true, force: true });
    await fs.rename(stage, dest);
    const pointer = path.join(data, 'current.txt');
    await fs.writeFile(pointer + '.new', version);
    await fs.rename(pointer + '.new', pointer);
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}
