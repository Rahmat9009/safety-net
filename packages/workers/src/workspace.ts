import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const safePath = (name: string) => /^[\w.-]+(?:\/[\w.-]+)*$/.test(name) &&
  name.split('/').every(part => part !== '.' && part !== '..');
const maxBytes = 8 * 1024 * 1024;

async function snapshot(root: string) {
  const entries = new Map<string, { mode: number; hash: string; inode: string }>();
  let totalSize = 0;
  async function walk(name: string) {
    const full = join(root, name);
    const st = await lstat(full);
    const mode = st.mode & 0o7777;
    const inode = `${st.dev}:${st.ino}`;
    if (entries.size >= 4096 || (name !== '.' && !safePath(name))) throw new Error('UNSAFE_PATH');
    if (st.isDirectory()) {
      entries.set(name, { mode, hash: 'directory', inode });
      for (const child of (await readdir(full)).sort()) await walk(name === '.' ? child : `${name}/${child}`);
    } else {
      if (!st.isFile() || st.nlink !== 1 || (totalSize += st.size) > maxBytes) throw new Error('UNSAFE_ENTRY');
      const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await fd.stat();
        if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size || opened.nlink !== 1) {
          throw new Error('UNSAFE_ENTRY');
        }
        entries.set(name, { mode, hash: digest(await fd.readFile()), inode });
      } finally { await fd.close(); }
    }
  }
  await walk('.');
  return entries;
}

function treeDigest(tree: Awaited<ReturnType<typeof snapshot>>) {
  return digest(JSON.stringify([...tree].map(([name, { mode, hash }]) => [name, mode, hash])));
}

/** Materialize controller-approved bytes only; never copy host secrets, symlinks, Git state or dependencies. */
export async function withTestWorkspace<T>(files: Readonly<Record<string, string>>, testPath: string,
  work: (workspace: { root: string; verify: () => Promise<{ before: string; after: string; test: string }> }) => Promise<T>,
): Promise<T> {
  const names = Object.keys(files);
  if (!/\.(test|spec)\.tsx?$/.test(testPath) || !Object.hasOwn(files, testPath) ||
      names.some(name => !safePath(name) || name.split('/').some(part =>
        part.startsWith('.') || /^(node_modules|__snapshots__|credentials|secrets)$/i.test(part)))) {
    throw new Error('UNSAFE_PATH');
  }
  const root = await realpath(await mkdtemp(join(tmpdir(), 'safety-net-writer-')));
  try {
    for (const [name, text] of Object.entries(files)) {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, { flag: 'wx', mode: name === testPath ? 0o644 : 0o444 });
    }
    const pre = await snapshot(root);
    return await work({ root, verify: async () => {
      const post = await snapshot(root);
      for (const name of new Set([...pre.keys(), ...post.keys()])) {
        const first = pre.get(name);
        const last = post.get(name);
        if (!first || !last || first.mode !== last.mode || first.inode !== last.inode ||
          (name !== testPath && first.hash !== last.hash)) throw new Error('UNAUTHORIZED_DIFF');
      }
      if (pre.get(testPath)?.hash === post.get(testPath)?.hash) throw new Error('EMPTY_DIFF');
      const fd = await open(join(root, testPath), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const bytes = await fd.readFile();
        if (digest(bytes) !== post.get(testPath)?.hash) throw new Error('UNAUTHORIZED_DIFF');
        return { before: treeDigest(pre), after: treeDigest(post), test: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } finally { await fd.close(); }
    } });
  } finally {
    // The worker cannot chmod the mount root in production; normalize it for disposal.
    if ((await lstat(root).catch(() => undefined))?.isDirectory()) await chmod(root, 0o700);
    await rm(root, { recursive: true, force: true });
  }
}

export async function validateWorkspaceRoot(root: string) {
  if (!isAbsolute(root) || resolve(root) !== root || await realpath(root) !== root || !(await lstat(root)).isDirectory()) {
    throw new Error('UNSAFE_WORKSPACE');
  }
}
