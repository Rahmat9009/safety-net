import type { Arbitrary } from 'fast-check';
import { PrivateChallengeStore } from './challenge-store.js';
import { compileSubject, environmentDigest, observeBatch, sealedDigest, sourceDigest, type CallStyle, type ExecutionEnvironment } from './observations.js';
import { compileModuleGraph } from './module-graph.js';

export type Lane = 'historical' | 'public' | 'hidden';
export interface Probe { id: string; lane: Lane; input: unknown; expectedObservation?: unknown }
export interface DifferentialOptions {
  store: PrivateChallengeStore;
  planDigest: string;
  selectionDigest: string;
  revision: string;
  original: string;
  candidate: string;
  symbol: string;
  callStyle?: CallStyle;
  entryPath?: string;
  /** When supplied, replace this module instead of the public entrypoint. */
  sourcePath?: string;
  files?: Readonly<Record<string, string>>;
  environment: ExecutionEnvironment;
  probes: readonly Probe[];
  requiredHistory: readonly string[];
  comparatorVersion: string;
  batchTimeoutMs: number;
  deadline?: number;
  shrink?: Arbitrary<unknown>;
  shrinkVersion: string;
  maxReductions?: number;
  now?: () => number;
  afterReceipt?: (stage: 'batch' | 'reduction', index: number) => void;
}

export const OBSERVATION_COMPARATOR = 'typed-node-observation-v1';
type Comparison = { id: string; lane: Lane; input: unknown; original: unknown; candidate: unknown };
type Batch = { rows: Comparison[]; mismatch?: Comparison; deadline: number; historyConflict: boolean };
type Reduction = { best: Comparison; attempts: number; reproduced: boolean; done: boolean };
export interface PrivateReplayBundle {
  identity: string; planDigest: string; candidateDigest: string; environmentDigest: string;
  revision: string; original: Comparison; replay: Comparison; bundleDigest: string;
}
export type PublicChallengeResult = {
  verdict: 'pass' | 'fail' | 'insufficient'; category: 'NONE' | 'BEHAVIOR_DIFFERENCE' | 'EVIDENCE_INSUFFICIENT';
  comparisons: Record<Lane, number>; batches: number; reductions: number;
};

const sha = /^[a-f0-9]{64}$/;
function identity(options: DifferentialOptions) {
  return sealedDigest(['challenge-v1', options.planDigest, options.selectionDigest, options.revision,
    sourceDigest(options.original), sourceDigest(options.candidate), options.symbol, environmentDigest(options.environment),
    options.probes, options.requiredHistory, options.comparatorVersion, options.shrinkVersion,
    options.batchTimeoutMs, options.maxReductions ?? 100,
    ...(options.callStyle === undefined && options.entryPath === undefined && options.files === undefined ? [] : [
      [options.callStyle ?? 'single', options.entryPath, options.files && Object.entries(options.files)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, source]) => [path, sourceDigest(source)])],
    ]), ...(options.sourcePath === undefined ? [] : [['edited-module', options.sourcePath]])]);
}

const equal = (a: unknown, b: unknown) => sealedDigest(a) === sealedDigest(b);
const different = (row: Comparison) => !equal(row.original, row.candidate);
const failureShape = (row: Comparison) => [row.original, row.candidate].map(value =>
  Array.isArray(value) && value[0] === 'throw' ? value.slice(0, 3) : Array.isArray(value) ? value[0] : undefined);

function compareBatch(options: DifferentialOptions) {
  const { entryPath, files, callStyle, sourcePath } = options;
  const compile = (source: string) => entryPath !== undefined && files !== undefined
    ? compileModuleGraph(entryPath, files, source, sourcePath) : compileSubject(source);
  const original = compile(options.original);
  const candidate = compile(options.candidate);
  return async (probes: readonly Probe[], deadline: number): Promise<Comparison[]> => {
    const timeout = Math.min(options.batchTimeoutMs, Math.floor(deadline - (options.now ?? Date.now)()));
    const inputs = probes.map(probe => probe.input);
    const execution = [options.symbol, inputs, options.environment, timeout, callStyle, entryPath !== undefined] as const;
    const [left, right] = await Promise.all([observeBatch(original, ...execution), observeBatch(candidate, ...execution)]);
    return probes.map((probe, index) => ({ id: probe.id, lane: probe.lane, input: probe.input,
      original: left[index], candidate: right[index] }));
  };
}

function valid(options: DifferentialOptions) {
  const { probes, requiredHistory, revision, comparatorVersion, batchTimeoutMs } = options;
  const histories = probes.filter(probe => probe.lane === 'historical');
  const max = options.maxReductions ?? 100;
  return sha.test(options.planDigest) && sha.test(options.selectionDigest) && revision.trim() &&
    (options.environment.isolation !== 'local-fixture' || revision.startsWith('local-fixture')) &&
    comparatorVersion === OBSERVATION_COMPARATOR && probes.some(probe => probe.lane === 'hidden') &&
    probes.length <= 4096 && probes.every(probe => probe.id.trim() && ['historical', 'public', 'hidden'].includes(probe.lane)) &&
    new Set(probes.map(probe => probe.id)).size === probes.length &&
    new Set(requiredHistory).size === requiredHistory.length && requiredHistory.length === histories.length &&
    histories.every(probe => requiredHistory.includes(probe.id) && Object.hasOwn(probe, 'expectedObservation')) &&
    Number.isSafeInteger(batchTimeoutMs) && batchTimeoutMs > 0 && batchTimeoutMs <= 120_000 &&
    Number.isSafeInteger(max) && max >= 0 && max <= 100 &&
    (options.callStyle === undefined || options.callStyle === 'single' ||
      (options.callStyle === 'spread' && probes.every(probe => Array.isArray(probe.input)))) &&
    ((options.entryPath === undefined && options.files === undefined && options.sourcePath === undefined) ||
      (typeof options.entryPath === 'string' && options.files && Object.hasOwn(options.files, options.entryPath) &&
        (options.sourcePath === undefined || (Object.hasOwn(options.files, options.sourcePath) && options.files[options.sourcePath] === options.original)) &&
        Object.values(options.files).every(source => typeof source === 'string')));
}

export async function runDifferential(options: DifferentialOptions): Promise<{ summary: PublicChallengeResult; replay?: PrivateReplayBundle }> {
  const summary: PublicChallengeResult = { verdict: 'insufficient', category: 'EVIDENCE_INSUFFICIENT',
    comparisons: { historical: 0, public: 0, hidden: 0 }, batches: 0, reductions: 0 };
  try {
    const frozenProbes = structuredClone(options.probes);
    if (sealedDigest(frozenProbes) !== sealedDigest(options.probes)) return { summary };
    options = { ...options, environment: { ...options.environment }, probes: frozenProbes,
      requiredHistory: [...options.requiredHistory],
      ...(options.files === undefined ? {} : { files: structuredClone(options.files) }) };
  } catch { return { summary }; }
  if (!valid(options)) return { summary };
  const now = options.now ?? Date.now;
  let key: string;
  let compare: ReturnType<typeof compareBatch>;
  try { key = identity(options); compare = compareBatch(options); } catch { return { summary }; }
  for (let offset = 0; offset < options.probes.length; offset += 8) {
    const probes = options.probes.slice(offset, offset + 8);
    let receipt: Batch;
    let performed = false;
    try {
      const prior = options.store.read<Batch>(key, `batch:${offset}`);
      if (prior) receipt = prior;
      else {
        const deadline = Math.min(options.deadline ?? Infinity, now() + options.batchTimeoutMs);
        const rows = await compare(probes, deadline);
        const mismatch = rows.find(different);
        receipt = { rows, deadline, historyConflict: probes.some((probe, index) =>
          Object.hasOwn(probe, 'expectedObservation') && !equal(probe.expectedObservation, rows[index]?.original)),
          ...(mismatch ? { mismatch } : {}) };
        options.store.save(key, `batch:${offset}`, receipt);
        performed = true;
      }
    } catch { return { summary }; }
    // Hooks are controller-only; an interruption here leaves a complete batch and any original mismatch durable.
    if (performed) options.afterReceipt?.('batch', offset / 8);
    summary.batches++;
    for (const row of receipt.rows) summary.comparisons[row.lane]++;
    if (receipt.historyConflict) return { summary };
    if (!receipt.mismatch) continue;
    const original = receipt.mismatch;
    // The persisted batch deadline is diagnostic only; replay gets a fresh budget on each invocation.
    const replayDeadline = Math.min(options.deadline ?? Infinity, now() + options.batchTimeoutMs);
    let progress: Reduction;
    const probe = (input: unknown): Probe => ({ id: original.id, lane: original.lane, input });
    try {
      progress = options.store.read<Reduction>(key, 'reduction') ?? { best: original, attempts: 0, reproduced: false, done: false };
      if (!progress.reproduced) {
        for (let i = 0; i < 2; i++) {
          const [again] = await compare([probe(original.input)], replayDeadline);
          if (!again || !equal(original, again)) return { summary };
        }
        progress = { ...progress, reproduced: true };
        options.store.save(key, 'reduction', progress, true);
      }
    } catch { return { summary }; }
    summary.verdict = 'fail';
    summary.category = 'BEHAVIOR_DIFFERENCE';
    const limit = options.maxReductions ?? 100;
    const shrink = options.shrink;
    if (shrink && !progress.done) {
      while (progress.attempts < limit && now() < replayDeadline) {
        let candidates: Iterator<{ value: unknown }>;
        try {
          if (!shrink.canShrinkWithoutContext(progress.best.input)) break;
          candidates = shrink.shrink(progress.best.input, undefined)[Symbol.iterator]();
        } catch { break; }
        let improved = false;
        let unsettled = false;
        while (progress.attempts < limit && now() < replayDeadline) {
          let next: IteratorResult<{ value: unknown }>;
          try { next = candidates.next(); } catch { break; }
          if (next.done || now() >= replayDeadline) break;
          progress.attempts++;
          options.store.save(key, 'reduction', progress, true);
          try {
            const [row] = await compare([probe(next.value.value)], replayDeadline);
            if (row && different(row) && equal(failureShape(row), failureShape(original))) {
              const [check] = await compare([probe(next.value.value)], replayDeadline);
              if (check && equal(row, check)) { progress.best = row; improved = true; }
            }
          } catch { unsettled = true; }
          options.store.save(key, 'reduction', progress, true);
          options.afterReceipt?.('reduction', progress.attempts);
          if (improved || unsettled) break;
        }
        if (!improved || unsettled) break;
      }
    }
    progress.done = true;
    options.store.save(key, 'reduction', progress, true);
    summary.reductions = progress.attempts;
    const envelope = { identity: key, planDigest: options.planDigest, revision: options.revision,
      candidateDigest: sourceDigest(options.candidate), environmentDigest: environmentDigest(options.environment), original,
      replay: progress.best };
    return { summary, replay: { ...envelope, bundleDigest: sealedDigest(envelope) } };
  }
  return { summary: { ...summary, verdict: 'pass', category: 'NONE' } };
}

function passingBatches(options: DifferentialOptions, summary: PublicChallengeResult) {
  if (!valid(options)) return undefined;
  const key = identity(options);
  const counts = { historical: 0, public: 0, hidden: 0 };
  for (const probe of options.probes) counts[probe.lane]++;
  if (!equal(summary, { verdict: 'pass', category: 'NONE', comparisons: counts,
    batches: Math.ceil(options.probes.length / 8), reductions: 0 })) return undefined;
  const batches: Batch[] = [];
  for (let offset = 0; offset < options.probes.length; offset += 8) {
    const batch = options.store.read<Batch>(key, `batch:${offset}`);
    if (!batch || batch.historyConflict !== false || batch.mismatch !== undefined) return undefined;
    batches.push(batch);
  }
  return batches;
}

export function passingDifferentialDigest(options: DifferentialOptions, summary: PublicChallengeResult) {
  const batches = passingBatches(options, summary);
  return batches && sealedDigest([identity(options), summary, batches]);
}

/** Reopen the passing batches and replay their complete ordered observations in fresh processes. */
export async function verifyPassingDifferential(options: DifferentialOptions, summary: PublicChallengeResult) {
  const batches = passingBatches(options, summary);
  if (!batches) return undefined;
  const compare = compareBatch(options);
  const now = options.now ?? Date.now;
  for (const [index, batch] of batches.entries()) {
    const probes = options.probes.slice(index * 8, index * 8 + 8);
    const replay = await compare(probes, Math.min(options.deadline ?? Infinity, now() + options.batchTimeoutMs));
    if (!equal(batch.rows, replay) || replay.some(different) || probes.some((probe, i) =>
      Object.hasOwn(probe, 'expectedObservation') && !equal(probe.expectedObservation, replay[i]?.original))) return undefined;
  }
  return sealedDigest([identity(options), summary, batches]);
}

/** expectedBundleDigest is obtained separately from the controller's immutable receipt, never from the bundle itself. */
export async function verifyPrivateReplay(options: DifferentialOptions, bundle: PrivateReplayBundle,
  expectedBundleDigest: string): Promise<boolean> {
  try {
    const { bundleDigest, ...body } = bundle;
    if (!valid(options) || bundleDigest !== expectedBundleDigest || sealedDigest(body) !== expectedBundleDigest ||
        body.identity !== identity(options) || body.planDigest !== options.planDigest || body.revision !== options.revision ||
        body.environmentDigest !== environmentDigest(options.environment) || body.candidateDigest !== sourceDigest(options.candidate) ||
        !options.probes.some(probe => probe.id === body.original.id && probe.lane === body.original.lane && equal(probe.input, body.original.input)) ||
        body.original.id !== body.replay.id || body.original.lane !== body.replay.lane || !different(body.replay) || !different(body.original)) return false;
    const [observed] = await compareBatch(options)([body.replay], (options.now ?? Date.now)() + options.batchTimeoutMs);
    return observed !== undefined && equal(body.replay, observed);
  } catch { return false; }
}
