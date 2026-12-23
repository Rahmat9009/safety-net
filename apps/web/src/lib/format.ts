import type { QueueBucket, SealedCasePayload } from '../types/api';

export function formatDuration(startedAtUtc: string, endedAtUtc: string | null | undefined): string {
  const start = Date.parse(startedAtUtc);
  const end = endedAtUtc ? Date.parse(endedAtUtc) : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 'Not recorded';
  const totalSeconds = Math.floor((end - start) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

export function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Not recorded';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toISOString().replace('T', ' ').replace('.000Z', 'Z');
}

export function formatUsdCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return 'Unmeasured';
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatMeasuredCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'Unmeasured';
  return String(value);
}

export function shortDigest(value: string | undefined, length = 12): string {
  if (!value) return '—';
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

export function formatStageLabel(stage: string): string {
  return stage
    .split('_')
    .map(part => (part.length > 0 ? part[0] + part.slice(1).toLowerCase() : ''))
    .join(' ');
}

export function classifyQueueBucket(entry: SealedCasePayload): Exclude<QueueBucket, 'all'> {
  if (entry.outcome === 'READY_FOR_REVIEW') return 'ready';
  if (entry.outcome === 'CONFIRMED_FIXED') return 'confirmed';
  if (entry.outcome === 'PR_PENDING' || entry.outcome === 'MERGED_PENDING_MAIN') return 'awaiting';
  if (entry.outcome === 'INFRA_FAILED') return 'infra';
  const judgmentSignal = /CONFLICT|AMBIGU|EQUIVALENT|JUDGMENT|CONTRACT|HISTORY/iu.test(entry.reason);
  if (entry.outcome === 'HELD' && judgmentSignal) return 'judgment';
  return 'held';
}

export function queueBucketLabel(bucket: QueueBucket): string {
  switch (bucket) {
    case 'all': return 'All cases';
    case 'ready': return 'Ready for review';
    case 'confirmed': return 'Confirmed fixed';
    case 'awaiting': return 'Awaiting external checks';
    case 'judgment': return 'Needs human judgment';
    case 'held': return 'Safely held';
    case 'infra': return 'Infrastructure failure';
  }
}

export function unlockCriteriaForCase(entry: SealedCasePayload): string {
  switch (entry.outcome) {
    case 'READY_FOR_REVIEW':
      return 'Automated proof, Challenger comparison, CI, and SonarQube PR gate satisfied. Awaiting human maintainer review and merge.';
    case 'CONFIRMED_FIXED':
      return 'Complete. Owner-reviewed merge confirmed fixed on a subsequent main SonarQube analysis.';
    case 'MERGED_PENDING_MAIN':
      return 'Merged revision recorded; waiting for a main-branch SonarQube analysis covering this exact merge commit.';
    case 'PR_PENDING':
      return 'Waiting for matching branch head CI checks and SonarQube PR quality gate OK.';
    case 'INFRA_FAILED':
      return 'Infrastructure or runner execution failed; requires verified host capacity and clean rerun without weakening gates.';
    case 'STALE':
      return 'Target base or artifact binding drifted; redo discovery and proof on the current pinned revision.';
    case 'ALREADY_PROTECTED':
      return 'Existing test suite already caught the targeted fault; no new-test gain claimed.';
    case 'HELD':
      return 'Production editing was withheld by policy. Resolve the recorded proof, history, or verification gap before re-queuing.';
    default:
      return 'Inspect recorded case receipts and outcome reason before taking manual action.';
  }
}

export function safeGithubPrUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/u.test(url) ? url : undefined;
}
