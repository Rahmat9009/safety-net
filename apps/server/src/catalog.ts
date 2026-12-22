import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readVerifiedShiftBundle, scanForLeaks, type ShiftMode } from '@safety-net/reports';

export const shiftModes = ['local', 'drill', 'live'] as const;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const isPublicId = (value: string) => idPattern.test(value) && scanForLeaks(value).length === 0;
export const bundlePath = (root: string, mode: ShiftMode, id: string) => join(root, mode, 'runs', id);

export class CatalogError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'AMBIGUOUS_ID' | 'INVALID_EVIDENCE') { super(code); this.name = 'CatalogError'; }
}

interface Entry { id: string; mode: ShiftMode; directory: string }
export type SealedShift = Awaited<ReturnType<typeof readVerifiedShiftBundle>>;
export interface BundleCatalog {
  byShift(id: string): Promise<SealedShift>;
  byCase(id: string): Promise<SealedShift['cases'][number]>;
  artifact(digest: string): Promise<SealedShift['artifacts'][number]>;
  list(offset?: number, limit?: number): Promise<{ shifts: Pick<SealedShift, 'manifest' | 'summary'>[]; total: number }>;
}

async function existsDirectory(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new CatalogError('INVALID_EVIDENCE');
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

export function createBundleCatalog(stateDir: string, onlyShift?: string, onlyMode?: ShiftMode): BundleCatalog {
  const root = resolve(stateDir);
  if (onlyShift !== undefined && !isPublicId(onlyShift)) throw new CatalogError('INVALID_EVIDENCE');
  async function entries(): Promise<Entry[]> {
    const result: Entry[] = [];
    if (!await existsDirectory(root)) return result;
    for (const mode of onlyMode ? [onlyMode] : shiftModes) {
      if (!await existsDirectory(join(root, mode))) continue;
      const runs = join(root, mode, 'runs');
      if (!await existsDirectory(runs)) continue;
      for (const entry of await readdir(runs, { withFileTypes: true })) {
        if (entry.name === 'followups' || !isPublicId(entry.name) || (onlyShift && entry.name !== onlyShift)) continue;
        if (!entry.isDirectory()) throw new CatalogError('INVALID_EVIDENCE');
        result.push({ id: entry.name, mode, directory: join(runs, entry.name) });
      }
    }
    return result.sort((a, b) => a.id.localeCompare(b.id) || a.mode.localeCompare(b.mode));
  }

  async function load(entry: Entry): Promise<SealedShift> {
    try {
      const shift = await readVerifiedShiftBundle(entry.directory);
      if (shift.manifest.mode !== entry.mode || shift.manifest.shiftId !== entry.id) throw new CatalogError('INVALID_EVIDENCE');
      return shift;
    } catch { throw new CatalogError('INVALID_EVIDENCE'); }
  }

  async function byShift(id: string): Promise<SealedShift> {
    const matches = (await entries()).filter(entry => entry.id === id);
    if (matches.length > 1) throw new CatalogError('AMBIGUOUS_ID');
    if (!matches[0]) throw new CatalogError('NOT_FOUND');
    return load(matches[0]);
  }

  async function byCase(id: string) {
    const matches = [];
    for (const entry of await entries()) {
      const shift = await load(entry);
      const found = shift.cases.find(item => item.caseId === id);
      if (found) matches.push(found);
      if (matches.length > 1) throw new CatalogError('AMBIGUOUS_ID');
    }
    if (!matches[0]) throw new CatalogError('NOT_FOUND');
    return matches[0];
  }

  async function artifact(digest: string) {
    for (const entry of await entries()) {
      const shift = await load(entry);
      const found = shift.artifacts.find(item => item.digest === digest);
      if (found) return found;
    }
    throw new CatalogError('NOT_FOUND');
  }

  async function list(offset = 0, limit = 100) {
    const all = await entries();
    const shifts = [];
    for (const entry of all.slice(offset, offset + limit)) {
      const { manifest, summary } = await load(entry);
      shifts.push({ manifest, summary });
    }
    return { shifts, total: all.length };
  }
  return { byShift, byCase, artifact, list };
}
