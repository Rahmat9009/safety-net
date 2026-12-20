import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
const hash = z.string().regex(/^[a-f0-9]{64}$/).length(64);
const baselineSchema = z.object({ dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(),
  mode: z.number().int().nonnegative(), nlink: z.literal(1), sha256: hash });
const journalSchema = z.object({ state: z.literal('pending'), path: z.string(), original: z.string(), baseline: baselineSchema });

export interface WritebackBaseline { dev: number; ino: number; mode: number; nlink: number; sha256: string }
export interface WritebackLocation { path: string; journalDir: string }
export interface WritebackInput extends WritebackLocation { baseline: WritebackBaseline; output: Buffer }
export interface WritebackHooks {
  openTarget?: (path: string, flags: number) => Promise<FileHandle>;
  onPartialWrite?: () => void | Promise<void>;
}

async function syncDirectory(path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await fd.sync(); }
  finally { await fd.close(); }
}

/** Keep a complete, synced record on disk before making it visible under its final name. */
export async function persistRecord(path: string, record: unknown, exclusive = false) {
  const dir = dirname(path);
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${randomUUID()}.tmp`);
  const fd = await open(temp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(record));
      await fd.sync();
    } finally { await fd.close(); }
    // Never replace a pending writeback journal; it may be the only copy of the original.
    if (exclusive) await link(temp, path);
    else await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
  await syncDirectory(dir);
  if (created !== undefined) {
    for (let parent = dirname(dir); ; parent = dirname(parent)) {
      await syncDirectory(parent);
      if (parent === dirname(created)) break;
    }
  }
}

const journalPath = ({ path, journalDir }: WritebackLocation) => join(journalDir, `${sha256(path)}.writeback.json`);
const mismatch = () => new Error('WRITEBACK_BASELINE_MISMATCH');

function sameIdentity(stat: Stats, baseline: WritebackBaseline) {
  return stat.isFile() && stat.dev === baseline.dev && stat.ino === baseline.ino && stat.nlink === 1 && baseline.nlink === 1;
}

async function openTarget(path: string, opener: NonNullable<WritebackHooks['openTarget']> = open) {
  try { return await opener(path, constants.O_RDWR | constants.O_NOFOLLOW); }
  catch (error) {
    if (['ELOOP', 'EISDIR', 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw mismatch();
    throw error;
  }
}

async function readFromStart(fd: FileHandle, size: number) {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await fd.read(bytes, offset, size - offset, offset);
    if (!bytesRead) throw mismatch();
    offset += bytesRead;
  }
  if ((await fd.read(Buffer.alloc(1), 0, 1, size)).bytesRead) throw mismatch();
  return bytes;
}

async function writeAt(fd: FileHandle, bytes: Buffer, start: number, end = bytes.length) {
  for (let offset = start; offset < end;) {
    const { bytesWritten } = await fd.write(bytes, offset, end - offset, offset);
    if (!bytesWritten) throw new Error('WRITEBACK_SHORT_WRITE');
    offset += bytesWritten;
  }
}

async function finishWrite(fd: FileHandle, length: number, mode: number) {
  await fd.truncate(length);
  // A write can clear special mode bits. Restore the recorded mode before syncing.
  if ((await fd.stat()).mode !== mode) await fd.chmod(mode & 0o7777);
  await fd.sync();
}

async function clearJournal(path: string) {
  await unlink(path);
  await syncDirectory(dirname(path));
}

export async function commitWriteback(input: WritebackInput, hooks: WritebackHooks = {}): Promise<void> {
  const { path, baseline, output } = input;
  const fd = await openTarget(path, hooks.openTarget);
  try {
    const stat = await fd.stat();
    if (!sameIdentity(stat, baseline) || stat.mode !== baseline.mode) throw mismatch();
    const original = await readFromStart(fd, stat.size);
    const checked = await fd.stat();
    if (!sameIdentity(checked, baseline) || checked.mode !== baseline.mode || checked.ctimeMs !== stat.ctimeMs ||
        sha256(original) !== baseline.sha256) throw mismatch();

    const journal = journalPath(input);
    await persistRecord(journal, { state: 'pending', path, baseline, original: original.toString('base64') }, true);
    if (hooks.onPartialWrite && output.length > 1) {
      await writeAt(fd, output, 0, 1);
      await fd.sync();
      await hooks.onPartialWrite();
      await writeAt(fd, output, 1);
    } else await writeAt(fd, output, 0);
    await finishWrite(fd, output.length, baseline.mode);
    await clearJournal(journal);
  } finally { await fd.close(); }
}

export async function recoverWriteback(location: WritebackLocation): Promise<void> {
  const journal = journalPath(location);
  let text: string;
  try { text = await readFile(journal, 'utf8'); }
  catch (error) { if (isMissing(error)) return; throw error; }
  const { state, path, baseline, original } = journalSchema.parse(JSON.parse(text));
  const bytes = Buffer.from(original, 'base64');
  if (state !== 'pending' || path !== location.path || bytes.toString('base64') !== original || sha256(bytes) !== baseline.sha256) {
    throw new Error('INVALID_WRITEBACK_JOURNAL');
  }
  const fd = await openTarget(path);
  try {
    if (!sameIdentity(await fd.stat(), baseline)) throw mismatch();
    await writeAt(fd, bytes, 0);
    await finishWrite(fd, bytes.length, baseline.mode);
    await clearJournal(journal);
  } finally { await fd.close(); }
}
