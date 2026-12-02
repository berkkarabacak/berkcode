import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { IGNORED_DIRS } from './restorePoints.js';

const PREVIEW_BYTES = 256 * 1024;
const DIRECTORY_ENTRIES = 2000;
const unavailable = () => Object.assign(new Error('This project file or folder is unavailable.'), { status: 404 });

function visibleName(name) {
  const lower = name.toLowerCase();
  return Boolean(name && name !== '.' && name !== '..' && !/[\\/\0]/.test(name) &&
    (process.platform !== 'win32' || !/:|[. ]$/.test(name)) &&
    !IGNORED_DIRS.has(lower) && lower !== '.env' && !lower.startsWith('.env.'));
}

async function checkedPath(folder, relative) {
  if (typeof relative !== 'string' || (relative && !relative.split('/').every(visibleName))) throw unavailable();
  if (!(await lstat(folder)).isDirectory()) throw unavailable();
  const root = await realpath(folder);
  const target = path.join(root, relative);
  if (path.relative(target, await realpath(target))) throw unavailable();
  return target;
}

export async function inspectProjectFiles(folder, relative) {
  try {
    const target = await checkedPath(folder, relative);
    const info = await lstat(target);
    if (info.isDirectory()) {
      const entries = [];
      let truncated = false;
      for await (const entry of await opendir(target)) {
        if (!visibleName(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        if (entries.length >= DIRECTORY_ENTRIES) {
          truncated = true;
          break;
        }
        entries.push({ name: entry.name, directory: entry.isDirectory() });
      }
      entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
      return { entries, truncated };
    }

    if (!info.isFile()) throw unavailable();
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      const current = await lstat(await checkedPath(folder, relative));
      if (!opened.isFile() || opened.ino !== current.ino || opened.dev !== current.dev) throw unavailable();
      const buffer = Buffer.alloc(PREVIEW_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const truncated = length > PREVIEW_BYTES;
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, Math.min(length, PREVIEW_BYTES)), { stream: truncated });
      } catch {
        return { binary: true };
      }
      if (text.includes('\0')) return { binary: true };
      return { text, truncated };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code)) throw unavailable();
    throw error;
  }
}
