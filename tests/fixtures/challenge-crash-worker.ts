import { constant, integer, record } from 'fast-check';
import { OBSERVATION_COMPARATOR, PrivateChallengeStore, runDifferential } from '../../packages/challenger/src/index.js';

const [path, mode] = process.argv.slice(2);
if (!path || !mode) throw new Error('missing worker arguments');
const store = new PrivateChallengeStore(path);
const receipts: string[] = [];
try {
  const original = 'export function check(input: { n: number }) { return input.n < 0; }';
  const wrong = 'export function check(input: { n: number }) { return input.n <= 0; }';
  const input = Array.from({ length: 9 }, (_, index) => ({ id: `sealed-${index}`, lane: 'hidden' as const,
    input: { n: index === 8 ? 0 : index + 1, padding: 99 } }));
  const result = await runDifferential({ store, planDigest: 'a'.repeat(64), selectionDigest: 'b'.repeat(64),
    revision: 'local-fixture-recovery', original, candidate: mode === 'new-candidate' ? original : wrong, symbol: 'check',
    environment: { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'local-fixture' }, probes: input, requiredHistory: [],
    comparatorVersion: OBSERVATION_COMPARATOR, shrinkVersion: 'record', batchTimeoutMs: 15_000,
    shrink: record({ n: constant(0), padding: integer() }), afterReceipt(stage, index) {
      receipts.push(`${stage}:${index}`);
      if ((mode === 'kill-batch' && stage === 'batch') || (mode === 'kill-reduction' && stage === 'reduction')) {
        process.kill(process.pid, 'SIGKILL');
      }
    } });
  console.log(JSON.stringify({ receipts, summary: result.summary,
    preserved: (result.replay?.original.input as { padding?: number } | undefined)?.padding === 99,
    reduced: (result.replay?.replay.input as { padding?: number } | undefined)?.padding === 0 }));
} finally { store.close(); }
