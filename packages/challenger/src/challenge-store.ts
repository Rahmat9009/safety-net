import { constants, closeSync, fchmodSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';
import { createHash } from 'node:crypto';

export class PrivateChallengeStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('UNSAFE_CHALLENGE_DB');
      fchmodSync(fd, 0o600);
    } finally { closeSync(fd); }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS m4_challenge_receipts (
      run TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (run, name));`);
  }
  close() { this.db.close(); }
  read<T>(run: string, name: string): T | undefined {
    const row = this.db.prepare('SELECT digest, bytes FROM m4_challenge_receipts WHERE run = ? AND name = ?').get(run, name);
    if (!row) return undefined;
    const bytes = row['bytes'];
    if (!(bytes instanceof Uint8Array) || this.digest(bytes) !== row['digest']) throw new Error('CORRUPT_CHALLENGE_RECEIPT');
    return deserialize(bytes) as T;
  }
  save<T>(run: string, name: string, value: T, replace = false): void {
    const bytes = serialize(value);
    const digest = this.digest(bytes);
    if (replace) {
      this.db.prepare('INSERT INTO m4_challenge_receipts VALUES (?, ?, ?, ?) ON CONFLICT(run, name) DO UPDATE SET digest = excluded.digest, bytes = excluded.bytes')
        .run(run, name, digest, bytes);
    } else {
      this.db.prepare('INSERT OR IGNORE INTO m4_challenge_receipts VALUES (?, ?, ?, ?)').run(run, name, digest, bytes);
      const row = this.db.prepare('SELECT digest FROM m4_challenge_receipts WHERE run = ? AND name = ?').get(run, name);
      if (row?.['digest'] !== digest) throw new Error('CONFLICTING_CHALLENGE_RECEIPT');
    }
  }
  private digest(bytes: Uint8Array) { return createHash('sha256').update(bytes).digest('hex'); }
}
