import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GatekeeperStore } from './gatekeeper-store.js';
import { NetBuildersStore, type ScopedPermission } from './net-builders-store.js';

it.each([['NetBuildersStore', NetBuildersStore], ['GatekeeperStore', GatekeeperStore]] as const)(
  '%s uses WAL, foreign keys, and FULL synchronization', async (_name, Store) => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-net-builders-store-'));
  try {
    const store = new Store(join(folder, 'controller.db'));
    try {
      const db = store instanceof NetBuildersStore ? store['db'] : store['db'];
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    } finally { store.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('denies a retry after the consumed attempt-1 permission was revoked', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-net-builders-retry-'));
  try {
    const store = new NetBuildersStore(join(folder, 'controller.db'));
    try {
      const permission: ScopedPermission = {
        permissionId: 'permit-1', caseId: 'case-1', caseRevision: 'rev-1', baselineSha: 'a'.repeat(40),
        testTreeDigest: 'tests', approvedFile: 'src/rule.ts', approvedSymbol: 'rule', approvedSpan: { start: 0, end: 3 },
        requiredFaultIds: ['fault-1'], historyDigest: 'history', challengePlanDigest: 'plan',
        finalInputSelectionDigest: 'selection', certificateDigest: 'certificate', environmentDigest: 'environment',
        policyVersion: 'v1', attempt: 1, issuedAtMs: 100, expiresAtMs: 500, consumedAtMs: null, revokedAtMs: null,
      };
      const id = store.issue(permission).permissionId;
      expect(store.consume(id, { ...permission, currentTimeMs: 200 })).toBe(true);
      store.revoke(id, 250);
      expect(store.get(id)).toMatchObject({ consumedAtMs: 200, revokedAtMs: 250 });
      expect(() => store.retry(id, 300, 450)).toThrow('RETRY_NOT_ALLOWED');
      expect(store.get(`${id}:retry`)).toBeUndefined();
    } finally { store.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('fences writeOnce claims/commits and reconciles incomplete NULL receipts only when durable evidence proves safe retry', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-net-builders-reconcile-'));
  try {
    const store = new NetBuildersStore(join(folder, 'controller.db'));
    try {
      const stale = () => { throw new Error('STALE_LEASE_TOKEN'); };
      // Stale lease before claim must never insert a NULL row.
      await expect(store.writeOnce('k-stale-claim', async () => ({ ok: true }), { beforeClaim: stale }))
        .rejects.toThrow('STALE_LEASE_TOKEN');
      expect(store.hasWriterReceiptRow('k-stale-claim')).toBe(false);

      // Stale lease before commit must not commit the payload.
      await expect(store.writeOnce('k-stale-commit', async () => ({ ok: true }), { beforeCommit: stale }))
        .rejects.toThrow('STALE_LEASE_TOKEN');
      expect(store.hasWriterReceiptRow('k-stale-commit')).toBe(true);
      expect(store.readWriterReceipt('k-stale-commit')).toBeUndefined();

      // Without explicit safe-retry proof, an incomplete NULL row fails closed.
      await expect(store.writeOnce('k-stale-commit', async () => ({ ok: 'second' })))
        .rejects.toThrow('WRITER_RECONCILIATION_REQUIRED');
      await expect(store.writeOnce('k-stale-commit', async () => ({ ok: 'second' }), {
        reconcileIncomplete: async () => 'hold' as const,
      })).rejects.toThrow('WRITER_RECONCILIATION_REQUIRED');

      // When durable evidence proves no writer dispatch started, recovery safely executes and commits.
      const recovered = await store.writeOnce('k-stale-commit', async () => ({ ok: 'recovered' }), {
        reconcileIncomplete: async () => 'retry_safe' as const,
      });
      expect(recovered).toEqual({ ok: 'recovered' });
      expect(store.readWriterReceipt('k-stale-commit')).toEqual({ ok: 'recovered' });
    } finally { store.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
