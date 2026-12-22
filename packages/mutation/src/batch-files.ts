import type { Stats } from 'node:fs';

export function isSingleLinkFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1;
}
