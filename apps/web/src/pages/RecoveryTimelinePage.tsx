import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import type { ShiftDashboardResponse } from '../types/api';
import { formatMeasuredCount, formatUtcTimestamp } from '../lib/format';
import { FAST_TRANSITION, TRACE_TRANSITION } from '../lib/motion';
import { StatusStamp } from '../components/StatusStamp';

export interface RecoveryTimelinePageProps {
  readonly data: ShiftDashboardResponse;
}

export function RecoveryTimelinePage({ data }: RecoveryTimelinePageProps) {
  const reduced = useReducedMotion();
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const { recoveryTimeline } = data.dashboard;
  const { entries, verifiedSavings } = recoveryTimeline;

  const statusColor = (status: string) => {
    switch (status) {
      case 'REUSED': return '#8cb0d6';
      case 'RECONCILED': return '#22c55e';
      case 'RETRIED': return '#ff4d1c';
      case 'FAILED': return '#ff4d1c';
      case 'HELD': return '#ff4d1c';
      default: return '#f1f5f9';
    }
  };

  return (
    <div className="space-y-8">
      {/* Swiss Hairline Recovery KPI Band (Zero Fabricated Wall-Time Savings) */}
      <section>
        <div className="sn-micro text-[var(--sn-vermilion)]">SHEET 04 // CRASH-RECOVERY &amp; RECONCILIATION AUDIT</div>
        <div
          className="mt-3 grid grid-cols-1 divide-y border-y sn-rule sm:grid-cols-2 lg:grid-cols-12 lg:divide-x lg:divide-y-0 divide-[var(--sn-rule)]"
          aria-label="Recovery verified savings"
        >
          <div className="py-5 pr-4 lg:col-span-3">
            <div className="sn-micro text-[var(--sn-muted)]">REUSED OPERATIONS</div>
            <div className="sn-kpi-numeral mt-2.5">{verifiedSavings.reusedOperations}</div>
            <div className="sn-mono mt-2.5 text-xs text-[var(--sn-muted)]">Explicit JOURNAL reuse receipts</div>
          </div>

          <div className="py-5 sm:pl-4 lg:col-span-3 lg:px-5">
            <div className="sn-micro text-[var(--sn-muted)]">PREVENTED DUPLICATES</div>
            <div className="sn-kpi-numeral mt-2.5 text-[var(--sn-emerald)]">
              {verifiedSavings.preventedDuplicateEffects}
            </div>
            <div className="sn-mono mt-2.5 text-xs text-[var(--sn-muted)]">Reconciled without replay</div>
          </div>

          <div className="py-5 pr-4 lg:col-span-3 lg:px-5">
            <div className="sn-micro text-[var(--sn-muted)]">RECORDED AVOIDED CALLS</div>
            <div className="sn-kpi-numeral mt-2.5">
              {formatMeasuredCount(verifiedSavings.avoidedCalls)}
            </div>
            <div className="sn-mono mt-2.5 text-xs text-[var(--sn-muted)]">
              {verifiedSavings.supportedByReceipts ? 'Receipt-backed count' : 'No savings receipts recorded'}
            </div>
          </div>

          <div className="py-5 sm:pl-4 lg:col-span-3 lg:pl-5">
            <div className="sn-micro text-[var(--sn-muted)]">SAVED WALL TIME</div>
            <div className="sn-mono mt-4 text-lg font-bold text-[var(--sn-muted)]">
              Not inferred (null)
            </div>
            <div className="sn-mono mt-3 text-xs text-[var(--sn-muted)]">
              Clock gaps never imply time saved
            </div>
          </div>
        </div>
      </section>

      {/* Cobalt Blueprint Crash-Recovery Schematic & Expandable Checkpoint Table */}
      <section className="blueprint-plate p-5" aria-labelledby="recovery-timeline-heading">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sn-cobalt-rule)] pb-3">
          <div>
            <div className="sn-micro inline-flex items-center gap-1.5 blueprint-vermilion">
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>DWG-RECOV-04 // OMEGA DURABLE JOURNAL CHRONOLOGY</span>
            </div>
            <h2 id="recovery-timeline-heading" className="mt-1 text-xl font-bold tracking-tight">
              Recovery Timeline · <code className="sn-mono">{recoveryTimeline.shiftId}</code>
            </h2>
          </div>
          <StatusStamp
            status={verifiedSavings.supportedByReceipts ? 'RECONCILED' : 'PENDING'}
            label={verifiedSavings.supportedByReceipts ? 'RECEIPT-VERIFIED RECOVERY' : 'CHRONOLOGY ONLY'}
            onPlate
          />
        </div>

        {entries.length === 0 ? (
          <p className="mt-4 text-xs blueprint-muted">
            No timestamped recovery entries were projected from this sealed shift bundle.
          </p>
        ) : (
          <>
            <div className="blueprint-recess mt-4 p-3 overflow-x-auto">
              <svg
                viewBox={`0 0 ${Math.max(660, entries.length * 108)} 74`}
                className="h-[74px] w-full min-w-[660px] block"
                role="img"
                aria-label={`Chronological recovery track with ${entries.length} recorded entries`}
              >
                <line
                  x1="32"
                  y1="30"
                  x2={Math.max(620, (entries.length - 1) * 108 + 32)}
                  y2="30"
                  stroke="#25476e"
                  strokeWidth="2"
                />
                <motion.line
                  x1="32"
                  y1="30"
                  x2={Math.max(620, (entries.length - 1) * 108 + 32)}
                  y2="30"
                  stroke="#22c55e"
                  strokeWidth="2"
                  initial={reduced ? { pathLength: 1 } : { pathLength: 0 }}
                  animate={{ pathLength: 1 }}
                  transition={reduced ? { duration: 0 } : TRACE_TRANSITION}
                />
                {entries.map((entry, idx) => {
                  const x = 32 + idx * 108;
                  const col = statusColor(entry.status);
                  return (
                    <g key={`${entry.operationType}-${entry.timestamp}-${idx}`}>
                      <circle cx={x} cy="30" r="5.5" fill="#061220" stroke={col} strokeWidth="2.2" />
                      <text x={x} y="15" fill={col} fontSize="8.5" fontWeight="700" textAnchor="middle" className="sn-mono">
                        {entry.status}
                      </text>
                      <text x={x} y="52" fill="#f1f5f9" fontSize="8" textAnchor="middle" className="sn-mono">
                        {entry.operationType.slice(0, 14)}
                      </text>
                      <text x={x} y="64" fill="#8cb0d6" fontSize="7.5" textAnchor="middle" className="sn-mono">
                        {entry.sequence !== undefined ? `#${entry.sequence}` : entry.timestamp.slice(11, 19)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            {/* Expandable Checkpoint Rows */}
            <div className="mt-4 border-t border-[var(--sn-cobalt-rule)] divide-y divide-[var(--sn-cobalt-rule)]">
              {entries.map((entry, idx) => {
                const isOpen = expandedRow === idx;
                return (
                  <div key={`rec-row-${entry.operationType}-${entry.timestamp}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => setExpandedRow(isOpen ? null : idx)}
                      aria-expanded={isOpen}
                      className="grid w-full grid-cols-1 gap-2 py-2.5 text-left text-xs transition-colors hover:bg-[#0e2642] md:grid-cols-12 md:items-center cursor-pointer"
                    >
                      <div className="sn-mono flex items-center gap-2 md:col-span-3">
                        {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 blueprint-vermilion" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 blueprint-muted" aria-hidden="true" />}
                        <span className="blueprint-muted">{formatUtcTimestamp(entry.timestamp).slice(11)}</span>
                      </div>
                      <div className="sn-mono font-bold md:col-span-3">{entry.operationType}</div>
                      <div className="md:col-span-2">
                        <StatusStamp status={entry.status} onPlate />
                      </div>
                      <div className="sn-mono text-[11px] blueprint-muted md:col-span-2">
                        {entry.agent ?? 'Controller'}
                      </div>
                      <div className="sn-mono truncate text-[11px] blueprint-muted md:col-span-2">
                        {entry.evidenceRef}
                      </div>
                    </button>

                    <AnimatePresence initial={false}>
                      {isOpen ? (
                        <motion.div
                          initial={reduced ? { opacity: 1 } : { opacity: 0, height: 0 }}
                          animate={{ opacity: 1, height: 'auto' }}
                          exit={reduced ? { opacity: 1 } : { opacity: 0, height: 0 }}
                          transition={reduced ? { duration: 0 } : FAST_TRANSITION}
                          className="overflow-hidden border-t border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)]"
                        >
                          <dl className="sn-mono grid grid-cols-1 gap-3 p-3.5 text-[11px] sm:grid-cols-3">
                            <div>
                              <dt className="sn-micro blueprint-muted">CASE / OUTCOME</dt>
                              <dd className="mt-1">{entry.caseId ?? 'shift'} · {entry.outcome ?? '—'}</dd>
                            </div>
                            <div>
                              <dt className="sn-micro blueprint-muted">CHECKPOINT / RUN / ATTEMPT</dt>
                              <dd className="mt-1">
                                {entry.checkpointId ?? '—'} · {entry.workflowRunId ?? '—'} · {entry.attemptId ?? '—'}
                              </dd>
                            </div>
                            <div>
                              <dt className="sn-micro blueprint-muted">DURATION / RECEIPT REF</dt>
                              <dd className="mt-1 blueprint-emerald">
                                {entry.durationMs !== undefined ? `${entry.durationMs}ms` : '—'} · {entry.evidenceRef}
                              </dd>
                            </div>
                          </dl>
                        </motion.div>
                      ) : null}
                    </AnimatePresence>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
