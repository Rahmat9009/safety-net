import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import type { PageId, QueueBucket, ShiftDashboardResponse } from '../types/api';
import {
  classifyQueueBucket,
  queueBucketLabel,
  safeGithubPrUrl,
  unlockCriteriaForCase,
} from '../lib/format';
import { FAST_TRANSITION, PANEL_TRANSITION } from '../lib/motion';
import { InvestigatorCard } from '../components/InvestigatorCard';
import { StatusStamp } from '../components/StatusStamp';

export interface ReviewQueuePageProps {
  readonly data: ShiftDashboardResponse;
  readonly activeBucket: QueueBucket;
  readonly onChangeBucket: (bucket: QueueBucket) => void;
  readonly onInspectCase: (page: PageId, caseId: string) => void;
}

const bucketOrder: readonly QueueBucket[] = ['all', 'ready', 'confirmed', 'awaiting', 'judgment', 'held', 'infra'];

export function ReviewQueuePage({ data, activeBucket, onChangeBucket, onInspectCase }: ReviewQueuePageProps) {
  const reduced = useReducedMotion();
  const { cases, dashboard } = data;
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({});

  const counts = new Map<QueueBucket, number>();
  counts.set('all', cases.length);
  for (const item of cases) {
    const bucket = classifyQueueBucket(item);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }

  const visible = activeBucket === 'all'
    ? cases
    : cases.filter(item => classifyQueueBucket(item) === activeBucket);

  const toggleCase = (caseId: string, current: boolean) => {
    setExpanded(prev => ({ ...prev, [caseId]: !current }));
  };

  return (
    <div className="space-y-6">
      {/* Swiss Header + Shared-Element layoutId Category Tabs */}
      <section>
        <div className="flex flex-wrap items-end justify-between gap-2 pb-3">
          <div>
            <div className="sn-micro text-[var(--sn-vermilion)]">SHEET 05 // HUMAN REVIEW &amp; HELD-CASE AUDIT QUEUE</div>
            <h2 className="mt-1 text-2xl font-bold tracking-tight">Review Queue &amp; Investigator Diagnoses</h2>
          </div>
          <span className="sn-mono text-xs text-[var(--sn-muted)]">
            Showing {visible.length} / {cases.length} case{cases.length === 1 ? '' : 's'}
          </span>
        </div>

        <div
          className="flex overflow-x-auto border-y sn-rule divide-x divide-[var(--sn-rule)]"
          role="group"
          aria-label="Filter review queue"
        >
          {bucketOrder.map(bucket => {
            const count = counts.get(bucket) ?? 0;
            const active = activeBucket === bucket;
            return (
              <button
                key={bucket}
                type="button"
                onClick={() => onChangeBucket(bucket)}
                aria-pressed={active}
                className={`relative shrink-0 sn-micro px-3.5 py-2.5 cursor-pointer transition-colors ${
                  active ? 'text-[var(--sn-ink)]' : 'text-[var(--sn-muted)] hover:text-[var(--sn-ink)]'
                }`}
              >
                <span>
                  {queueBucketLabel(bucket)} ({count})
                </span>
                {active ? (
                  <motion.span
                    layoutId="queue-tab-indicator"
                    transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-[2px] bg-[var(--sn-vermilion)]"
                  />
                ) : null}
              </button>
            );
          })}
        </div>
      </section>

      {/* Dense Linear-Style Hairline Case Audit Rows */}
      {visible.length === 0 ? (
        <section className="border-t sn-rule py-6">
          <p className="text-xs text-[var(--sn-muted)]">
            No cases match <strong className="text-[var(--sn-ink)]">{queueBucketLabel(activeBucket)}</strong> in this sealed shift.
          </p>
        </section>
      ) : (
        <section className="divide-y border-b sn-rule divide-[var(--sn-rule)]">
          {visible.map(entry => {
            const bucket = classifyQueueBucket(entry);
            const projection = dashboard.caseProjections.find(item => item.caseId === entry.caseId);
            const hasDiagnosis = projection?.investigatorDiagnosis.status === 'READY';
            const isOpen = expanded[entry.caseId] ?? (hasDiagnosis || bucket === 'held' || bucket === 'judgment' || bucket === 'infra');
            const prUrl = safeGithubPrUrl(entry.review?.prUrl);

            return (
              <article key={entry.caseId}>
                <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => toggleCase(entry.caseId, isOpen)}
                        aria-expanded={isOpen}
                        className="inline-flex items-center gap-1.5 text-left font-bold cursor-pointer"
                      >
                        {isOpen ? (
                          <ChevronDown className="h-4 w-4 text-[var(--sn-vermilion)]" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="h-4 w-4 text-[var(--sn-muted)]" aria-hidden="true" />
                        )}
                        <code className="sn-mono text-sm">{entry.caseId}</code>
                      </button>
                      {entry.symbol ? <span className="sn-mono text-xs text-[var(--sn-muted)]">{entry.symbol}</span> : null}
                      {entry.issue ? <span className="sn-mono text-xs text-[var(--sn-muted)]">· {entry.issue}</span> : null}
                    </div>
                    <p className="mt-1 pl-5 text-xs text-[var(--sn-muted)]">{entry.reason}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="sn-micro text-[var(--sn-muted)]">{queueBucketLabel(bucket)}</span>
                    <StatusStamp status={entry.outcome} />
                    <button
                      type="button"
                      onClick={() => onInspectCase('evidence', entry.caseId)}
                      className="sn-micro border sn-rule px-2.5 py-1 cursor-pointer hover:border-[var(--sn-vermilion)] hover:text-[var(--sn-vermilion)]"
                    >
                      PROOF LAB
                    </button>
                  </div>
                </div>

                <AnimatePresence initial={false}>
                  {isOpen ? (
                    <motion.div
                      initial={reduced ? { opacity: 1 } : { opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={reduced ? { opacity: 1 } : { opacity: 0, height: 0 }}
                      transition={reduced ? { duration: 0 } : FAST_TRANSITION}
                      className="overflow-hidden border-t sn-rule bg-[var(--sn-surface-2)]"
                    >
                      <div className="space-y-4 p-4">
                        <div className="grid grid-cols-1 divide-y border sn-rule bg-[var(--sn-surface)] text-xs md:grid-cols-2 md:divide-x md:divide-y-0 divide-[var(--sn-rule)]">
                          <div className="p-3.5">
                            <div className="sn-micro text-[var(--sn-muted)]">WHY STOPPED / UNLOCK CRITERIA</div>
                            <p className="mt-1.5 leading-relaxed">{unlockCriteriaForCase(entry)}</p>
                          </div>

                          <div className="p-3.5">
                            <div className="sn-micro text-[var(--sn-muted)]">NEXT ACTION &amp; PULL REQUEST</div>
                            <p className="mt-1.5">{entry.nextAction ?? 'Review stored evidence bundle before taking manual action.'}</p>
                            {prUrl ? (
                              <a
                                href={prUrl}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="sn-mono mt-2 inline-flex items-center gap-1 text-xs font-bold text-[var(--sn-vermilion)] underline underline-offset-4"
                              >
                                <span>{prUrl}</span>
                                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                              </a>
                            ) : (
                              <div className="sn-mono mt-2 text-[11px] text-[var(--sn-muted)]">No public pull request URL recorded.</div>
                            )}
                          </div>
                        </div>

                        {projection ? <InvestigatorCard slot={projection.investigatorDiagnosis} /> : null}
                      </div>
                    </motion.div>
                  ) : null}
                </AnimatePresence>
              </article>
            );
          })}
        </section>
      )}
    </div>
  );
}
