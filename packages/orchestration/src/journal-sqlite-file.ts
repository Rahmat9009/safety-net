import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';

/** As with NetBuildersStore, the containing directory must be controller-owned, outside worker workspaces. */
export function secureJournalFile(path: string): void {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('UNSAFE_JOURNAL_STORE');
    fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
}
