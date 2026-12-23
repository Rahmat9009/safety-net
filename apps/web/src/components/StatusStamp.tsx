import {
  AlertTriangle,
  Check,
  CircleDashed,
  Clock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';

type Tone = 'emerald' | 'vermilion' | 'cobalt' | 'neutral';

interface StatusSpec {
  readonly tone: Tone;
  readonly label: string;
  readonly icon: 'check' | 'shield' | 'clock' | 'warn' | 'fail' | 'reuse' | 'reconcile' | 'missing';
}

const specs: Readonly<Record<string, StatusSpec>> = {
  CONFIRMED_FIXED: { tone: 'emerald', label: 'Confirmed fixed', icon: 'shield' },
  READY_FOR_REVIEW: { tone: 'emerald', label: 'Ready for review', icon: 'check' },
  APPROVED: { tone: 'emerald', label: 'Approved', icon: 'shield' },
  COMPLETED: { tone: 'emerald', label: 'Completed', icon: 'check' },
  EXECUTED: { tone: 'emerald', label: 'Executed', icon: 'check' },
  VALID: { tone: 'emerald', label: 'Valid', icon: 'check' },
  PASS: { tone: 'emerald', label: 'Pass', icon: 'check' },
  RECONCILED: { tone: 'emerald', label: 'Reconciled', icon: 'reconcile' },
  REUSED: { tone: 'cobalt', label: 'Reused', icon: 'reuse' },
  PR_PENDING: { tone: 'cobalt', label: 'Awaiting checks', icon: 'clock' },
  MERGED_PENDING_MAIN: { tone: 'cobalt', label: 'Merged · awaiting main', icon: 'clock' },
  PENDING: { tone: 'cobalt', label: 'Pending', icon: 'clock' },
  ALREADY_PROTECTED: { tone: 'cobalt', label: 'Already protected', icon: 'shield' },
  RETRIED: { tone: 'vermilion', label: 'Retried', icon: 'warn' },
  HELD: { tone: 'vermilion', label: 'Safely held', icon: 'warn' },
  STALE: { tone: 'vermilion', label: 'Stale', icon: 'warn' },
  CARRYOVER: { tone: 'vermilion', label: 'Carryover', icon: 'clock' },
  DENIED: { tone: 'vermilion', label: 'Denied', icon: 'fail' },
  FAILED: { tone: 'vermilion', label: 'Failed', icon: 'fail' },
  FAIL: { tone: 'vermilion', label: 'Fail', icon: 'fail' },
  INVALID: { tone: 'vermilion', label: 'Invalid', icon: 'fail' },
  INFRA_FAILED: { tone: 'vermilion', label: 'Infra failure', icon: 'fail' },
  INSUFFICIENT: { tone: 'vermilion', label: 'Insufficient', icon: 'warn' },
  OUT_OF_SCOPE: { tone: 'neutral', label: 'Out of scope', icon: 'missing' },
  CLOSED_UNMERGED: { tone: 'neutral', label: 'Closed unmerged', icon: 'missing' },
  DEFERRED: { tone: 'neutral', label: 'Deferred', icon: 'clock' },
  MISSING: { tone: 'neutral', label: 'Missing', icon: 'missing' },
  NOT_RUN: { tone: 'neutral', label: 'Not run', icon: 'missing' },
  UNAVAILABLE: { tone: 'neutral', label: 'Unavailable', icon: 'missing' },
};

const sheetToneClass: Readonly<Record<Tone, string>> = {
  emerald: 'border-l-2 border-l-[var(--sn-emerald)] border-[var(--sn-rule)] bg-[var(--sn-emerald-soft)] text-[var(--sn-emerald)]',
  vermilion: 'border-l-2 border-l-[var(--sn-vermilion)] border-[var(--sn-rule)] bg-[var(--sn-vermilion-soft)] text-[var(--sn-vermilion)]',
  cobalt: 'border-l-2 border-l-[var(--sn-ink)] border-[var(--sn-rule)] bg-[var(--sn-surface-2)] text-[var(--sn-ink)]',
  neutral: 'border-l-2 border-l-[var(--sn-muted)] border-[var(--sn-rule)] bg-[var(--sn-surface-2)] text-[var(--sn-muted)]',
};

const plateToneClass: Readonly<Record<Tone, string>> = {
  emerald: 'border-l-2 border-l-[#22c55e] border-[var(--sn-cobalt-rule)] bg-[rgba(34,197,94,0.12)] text-[#22c55e]',
  vermilion: 'border-l-2 border-l-[#ff4d1c] border-[var(--sn-cobalt-rule)] bg-[rgba(255,77,28,0.16)] text-[#ff4d1c]',
  cobalt: 'border-l-2 border-l-[#8cb0d6] border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] text-[#f1f5f9]',
  neutral: 'border-l-2 border-l-[#47688c] border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] text-[#8cb0d6]',
};

function renderIcon(kind: StatusSpec['icon']) {
  const cls = 'h-3 w-3 shrink-0';
  switch (kind) {
    case 'check': return <Check className={cls} strokeWidth={2.5} aria-hidden="true" />;
    case 'shield': return <ShieldCheck className={cls} strokeWidth={2.2} aria-hidden="true" />;
    case 'clock': return <Clock className={cls} strokeWidth={2.2} aria-hidden="true" />;
    case 'warn': return <AlertTriangle className={cls} strokeWidth={2.2} aria-hidden="true" />;
    case 'fail': return <X className={cls} strokeWidth={2.5} aria-hidden="true" />;
    case 'reuse': return <RotateCcw className={cls} strokeWidth={2.2} aria-hidden="true" />;
    case 'reconcile': return <RefreshCw className={cls} strokeWidth={2.2} aria-hidden="true" />;
    case 'missing': return <CircleDashed className={cls} strokeWidth={2} aria-hidden="true" />;
  }
}

export interface StatusStampProps {
  readonly status: string;
  readonly label?: string;
  readonly onPlate?: boolean;
}

/** Sharp architectural stencil indicator — zero pastel pill spam, always pairs icon + word. */
export function StatusStamp({ status, label, onPlate = false }: StatusStampProps) {
  const normalized = status.toUpperCase();
  const spec = specs[normalized] ?? {
    tone: 'neutral' as const,
    label: status.replaceAll('_', ' '),
    icon: 'missing' as const,
  };
  const palette = onPlate ? plateToneClass[spec.tone] : sheetToneClass[spec.tone];
  return (
    <span className={`sn-micro inline-flex items-center gap-1.5 border px-2 py-0.5 whitespace-nowrap ${palette}`}>
      {renderIcon(spec.icon)}
      <span>{label ?? spec.label}</span>
    </span>
  );
}
