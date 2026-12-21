import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export const safeTirionPath = (path: string) => path.split('/').every(part => part.length > 0 && !/[^\w.-]/.test(part) &&
  !part.startsWith('.') && !/^(node_modules|__snapshots__|credentials|secrets)$/i.test(part));

/** Batch 3's accepted-tree digest uses depth-first, UTF-16-ordered [path, mode, SHA-256] entries. */
export async function tirionTreeDigest(root: string): Promise<string> {
  if (!isAbsolute(root) || root !== resolve(root) || root !== await realpath(root) || !(await lstat(root)).isDirectory()) {
    throw new Error('UNSAFE_WORKSPACE');
  }
  const entries: [string, number, string][] = [];
  let totalBytes = 0;
  async function walk(name: string): Promise<void> {
    if (entries.length >= 4096 || (name !== '.' && !safeTirionPath(name))) throw new Error('UNSAFE_PATH');
    const path = join(root, name);
    const stat = await lstat(path);
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      entries.push([name, mode, 'directory']);
      for (const child of (await readdir(path)).sort((a, b) => a < b ? -1 : Number(a > b))) await walk(name === '.' ? child : `${name}/${child}`);
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1 || (totalBytes += stat.size) > 8 * 1024 * 1024) throw new Error('UNSAFE_WORKSPACE');
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const matches = (observed: Awaited<ReturnType<typeof fd.stat>>) => observed.isFile() && observed.dev === stat.dev &&
        observed.ino === stat.ino && observed.nlink === 1 && observed.mode === stat.mode && observed.size === stat.size &&
        observed.ctimeMs === stat.ctimeMs;
      if (!matches(await fd.stat())) throw new Error('UNSAFE_WORKSPACE');
      const bytes = Buffer.alloc(stat.size);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('UNSAFE_WORKSPACE');
        offset += bytesRead;
      }
      if (!matches(await fd.stat())) throw new Error('UNSAFE_WORKSPACE');
      entries.push([name, mode, createHash('sha256').update(bytes).digest('hex')]);
    } finally { await fd.close(); }
  }
  await walk('.');
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
