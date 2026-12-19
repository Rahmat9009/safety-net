import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NetBuildersStore } from './net-builders-store.js';

it('uses WAL, foreign keys, and FULL synchronization on the controller connection', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-net-builders-store-'));
  try {
    const store = new NetBuildersStore(join(folder, 'controller.db'));
    try {
      const db = store['db'];
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    } finally { store.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
