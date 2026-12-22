import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { id, ShiftBundleError } from './model.js';

export const inventoryName = 'checksums.sha256';
export const requiredFiles = ['manifest.json', 'events.jsonl', 'summary.json', 'report.md', 'report.html'] as const;
const rootFiles = new Set<string>(requiredFiles);
export const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

export function isEvidencePath(path: string): boolean {
  if (rootFiles.has(path)) return true;
  const match = /^cases\/([^/]+)\/(?:outcome|history|challenge)\.json$/u.exec(path);
  return match !== null && id.safeParse(match[1]).success;
}

export function checksumsFor(files: ReadonlyMap<string, Buffer | string>): string {
  return [...files.keys()].sort((a, b) => a.localeCompare(b)).map(path => `${sha256(files.get(path)!)}  ${path}\n`).join('');
}

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}

export async function bundleIo<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof ShiftBundleError) throw error;
    throw new ShiftBundleError('IO_ERROR');
  }
}

export async function listFiles(directory: string): Promise<string[]> {
  if (!(await lstat(directory)).isDirectory()) throw new ShiftBundleError('UNSAFE_ENTRY');
  const paths: string[] = [];
  async function descend(relative: string): Promise<void> {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    if (relative && !entries.length) throw new ShiftBundleError('UNLISTED_FILE');
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (path !== 'cases' && !(relative === 'cases' && id.safeParse(entry.name).success)) {
          throw new ShiftBundleError('UNLISTED_FILE');
        }
        await descend(path);
      } else if (entry.isFile()) paths.push(path);
      else throw new ShiftBundleError('UNSAFE_ENTRY');
    }
  }
  await descend('');
  return paths;
}

export async function readEvidence(directory: string, path: string, allowLinkedAddendum = false): Promise<Buffer> {
  // Don't follow the final component or accept pipes/devices or hard links as evidence.
  if (!(await lstat(join(directory, path))).isFile()) throw new ShiftBundleError('UNSAFE_ENTRY');
  const handle = await open(join(directory, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (!allowLinkedAddendum && stat.nlink !== 1)) throw new ShiftBundleError('UNSAFE_ENTRY');
    return await handle.readFile();
  } finally { await handle.close(); }
}

export function decodeEvidence(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new ShiftBundleError('INVALID_ARTIFACT'); }
}
