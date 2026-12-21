import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDecisionArtifacts } from './decision-artifacts.js';
import { HandoffLedgerStore, type ArtifactAliasScope } from './handoff-ledger-store.js';

const scope: ArtifactAliasScope = { caseId: 'case', role: 'Scout', scopeKey: 'scout-decision' };
const tagSource = ({ caseId, role, scopeKey }: ArtifactAliasScope) => createHash('sha256')
  .update(`${caseId}\0${role}\0${scopeKey}`).digest('hex').toUpperCase();
const tag = tagSource(scope).slice(0, 4);
const first = { alias: `A1-${tag}`, digest: 'a'.repeat(64) };
const second = { alias: `A2-${tag}`, digest: 'b'.repeat(64) };
let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'local-fixture-artifact-aliases-'));
  path = join(directory, 'case.sqlite');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function withLedger<T>(run: (store: HandoffLedgerStore) => T): T {
  const store = new HandoffLedgerStore(path);
  try { return run(store); } finally { store.close(); }
}

describe('durable artifact aliases', () => {
  it('persists the exact frozen binding in the private WAL database across reopen', () => {
    withLedger(store => {
      expect(store.listArtifactAliases(scope)).toEqual([]);
      expect(store.bindArtifactAliases(scope, [second.digest, first.digest, second.digest])).toEqual([first, second]);
    });
    chmodSync(path, 0o644);
    withLedger(store => {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const loaded = store.listArtifactAliases(scope);
      expect(loaded).toEqual([first, second]);
      expect(Object.isFrozen(loaded)).toBe(true);
      expect(Object.isFrozen(loaded[0])).toBe(true);
      expect(store.bindArtifactAliases(scope, [first.digest, second.digest])).toEqual(loaded);
    });
    const db = new DatabaseSync(path, { readOnly: true });
    try { expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' }); }
    finally { db.close(); }
  });

  it('rejects reassignment, truncation and extension without changing any rows', () => {
    withLedger(store => store.bindArtifactAliases(scope, [first.digest, second.digest]));
    withLedger(store => {
      const extra = 'c'.repeat(64);
      for (const changed of [[extra, second.digest], [first.digest], [first.digest, second.digest, extra]]) {
        expect(() => store.bindArtifactAliases(scope, changed)).toThrow('ARTIFACT_ALIAS_CONFLICT');
        expect(store.listArtifactAliases(scope)).toEqual([first, second]);
      }
    });
  });

  it('keeps records isolated by case, role and scope, and grants no artifact authorization by binding an alias', () => {
    withLedger(store => {
      const others = [{ ...scope, caseId: 'other' }, { ...scope, role: 'Challenger' as const }, { ...scope, scopeKey: 'other' }];
      store.bindArtifactAliases(scope, [first.digest]);
      const aliases = [first.alias];
      for (const other of others) {
        expect(store.listArtifactAliases(other)).toEqual([]);
        const assigned = store.bindArtifactAliases(other, [second.digest]);
        expect(assigned).toEqual([{ alias: expect.stringMatching(/^A1-[0-9A-F]{4}$/u), digest: second.digest }]);
        expect(store.listArtifactAliases(other)).toEqual(assigned);
        aliases.push(assigned[0]!.alias);
      }
      expect(new Set(aliases).size).toBe(4);
      expect(store.listArtifactAliases(scope)).toEqual([first]);
      expect(() => store.listAllowedArtifacts(scope.caseId, 'revision')).toThrow('UNKNOWN_ARTIFACT');
    });
  });

  it('refuses SQL update, delete and insert-or-replace of a bound alias', () => {
    withLedger(store => store.bindArtifactAliases(scope, [first.digest]));
    const db = new DatabaseSync(path);
    try {
      expect(() => db.prepare('UPDATE m6_artifact_aliases SET digest = ?').run(second.digest)).toThrow('ARTIFACT_ALIAS_CONFLICT');
      expect(() => db.exec('DELETE FROM m6_artifact_aliases')).toThrow('ARTIFACT_ALIAS_CONFLICT');
      expect(() => db.prepare('INSERT OR REPLACE INTO m6_artifact_aliases VALUES (?, ?, ?, ?, ?)')
        .run(scope.caseId, scope.role, scope.scopeKey, first.alias, second.digest)).toThrow('ARTIFACT_ALIAS_CONFLICT');
    } finally { db.close(); }
    expect(withLedger(store => store.listArtifactAliases(scope))).toEqual([first]);
  });

  it('resolves all tokens before canonical authorization, then rejects a revoked digest', () => {
    const allowed = new Set([first.digest]);
    const has = vi.spyOn(allowed, 'has');
    expect(resolveDecisionArtifacts([first.alias, 'unknown'], [first, second], allowed))
      .toEqual({ violations: ['artifactRefs.1: unknown_alias'] });
    expect(has).not.toHaveBeenCalled();
    expect(resolveDecisionArtifacts([first.alias, second.alias], [first, second], allowed))
      .toEqual({ violations: ['artifactRefs.1: not_in_allowed_artifacts'] });
    expect(has.mock.calls).toEqual([[first.digest], [second.digest]]);
    expect(resolveDecisionArtifacts([first.alias], [first, second], allowed)).toEqual({ digests: [first.digest] });
  });

  it('skips occupied tag slices and reuses the persisted choice after reopen', () => {
    withLedger(() => {});
    const db = new DatabaseSync(path);
    const hash = tagSource(scope);
    try {
      // Simulate another scope already owning this short tag; its digest is irrelevant to allocation.
      db.prepare('INSERT INTO m6_artifact_alias_scopes VALUES (?, ?, ?, ?)').run('occupied', 'Scout', 'prior', hash.slice(0, 4));
    } finally { db.close(); }
    const expected = [{ ...first, alias: `A1-${hash.slice(4, 8)}` }];
    expect(withLedger(store => store.bindArtifactAliases(scope, [first.digest]))).toEqual(expected);
    expect(withLedger(store => store.listArtifactAliases(scope))).toEqual(expected);
  });

  it('denies empty or noncanonical initial bindings atomically', () => {
    withLedger(store => {
      for (const invalid of [[], [first.digest, second.digest.toUpperCase()], ['A1-1234']]) {
        expect(() => store.bindArtifactAliases(scope, invalid)).toThrow();
        expect(store.listArtifactAliases(scope)).toEqual([]);
      }
    });
  });
});
