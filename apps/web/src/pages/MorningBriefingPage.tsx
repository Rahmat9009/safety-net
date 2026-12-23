import { motion, useReducedMotion } from 'motion/react';
import { ArrowUpRight } from 'lucide-react';
import type { PageId, ShiftDashboardResponse } from '../types/api';
import {
  formatDuration,
  formatMeasuredCount,
  formatUsdCents,
  formatUtcTimestamp,
  shortDigest,
} from '../lib/format';
import { FAST_TRANSITION, PANEL_TRANSITION } from '../lib/motion';
import { ProgressGauge } from '../components/ProgressGauge';
import { SafetyNetLogo } from '../components/SafetyNetLogo';
import { StatusStamp } from '../components/StatusStamp';

export interface MorningBriefingPageProps {
  readonly data: ShiftDashboardResponse;
  readonly onNavigate: (page: PageId, caseId?: string) => void;
}

function buildHeadline(data: ShiftDashboardResponse): string {
  const { counts } = data.summary;
  if (counts.total === 0) return 'No eligible cases were recorded in this sealed shift.';
  const parts: string[] = [];
  if (counts.readyForReview > 0) parts.push(`${counts.readyForReview} ready for review`);
  if (counts.confirmedFixed > 0) parts.push(`${counts.confirmedFixed} confirmed on main`);
  if (counts.mergedPendingMain > 0) parts.push(`${counts.mergedPendingMain} merged awaiting main`);
  if (counts.held > 0) parts.push(`${counts.held} safely held`);
  const infra = counts.byOutcome['INFRA_FAILED'] ?? 0;
  if (infra > 0) parts.push(`${infra} infra failure${infra === 1 ? '' : 's'}`);
  if (parts.length === 0) return `${counts.investigated} of ${counts.eligible} eligible cases investigated.`;
  return `${parts.join(' · ')} across ${counts.total} recorded case${counts.total === 1 ? '' : 's'}.`;
}

export function MorningBriefingPage({ data, onNavigate }: MorningBriefingPageProps) {
  const reduced = useReducedMotion();
  const { manifest, summary, cases, dashboard } = data;
  const { counts, budget } = summary;
  const duration = formatDuration(manifest.startedAtUtc, manifest.endedAtUtc);
  const infraCount = counts.byOutcome['INFRA_FAILED'] ?? 0;
  const awaitingCount = (counts.prPending ?? 0) + counts.mergedPendingMain;
  const verifiedTotal = counts.readyForReview + counts.confirmedFixed;

  const actionCases = cases.filter(item =>
    ['READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'PR_PENDING', 'HELD', 'INFRA_FAILED', 'CARRYOVER'].includes(item.outcome),
  );

  return (
    <div className="space-y-8">
      {/* Swiss Editorial Masthead Lockup (40px Bespoke Logo + Asymmetric 12-Col Metadata) */}
      <section className="pt-1">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-end">
          <div className="lg:col-span-8">
            <div className="flex items-center gap-3.5">
              <SafetyNetLogo size={40} />
              <div>
                <div className="sn-micro text-[var(--sn-vermilion)]">
                  SHEET 01 // MORNING BRIEFING · SEALED AUDIT RECORD
                </div>
                <div className="sn-mono mt-0.5 text-xs text-[var(--sn-muted)]">
                  {manifest.targetRepo} @ {shortDigest(manifest.targetRevision, 14)} · {manifest.shiftId}
                </div>
              </div>
            </div>

            <motion.h2
              initial={reduced ? { opacity: 1 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
              className="mt-5 text-2xl font-bold tracking-tight sm:text-3xl md:text-4xl leading-[1.08]"
            >
              {buildHeadline(data)}
            </motion.h2>
          </div>

          <div className="flex flex-col gap-2 border-t sn-rule pt-3 lg:col-span-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
            <div className="flex flex-wrap items-center gap-2">
              <StatusStamp status="PENDING" label={`MODE: ${manifest.mode.toUpperCase()}`} />
              <StatusStamp
                status={budget.paidSpendUsdCents === 0 ? 'APPROVED' : 'UNAVAILABLE'}
                label={`PAID: ${formatUsdCents(budget.paidSpendUsdCents)}`}
              />
            </div>
            <dl className="sn-mono mt-1 space-y-1 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-[var(--sn-muted)]">DURATION</dt>
                <dd className="font-semibold">{duration}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[var(--sn-muted)]">WINDOW</dt>
                <dd>{formatUtcTimestamp(manifest.startedAtUtc).slice(11)} → {formatUtcTimestamp(manifest.endedAtUtc).slice(11)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[var(--sn-muted)]">ELIGIBILITY</dt>
                <dd>{summary.eligibility}</dd>
              </div>
            </dl>
          </div>
        </div>

        {/* Sweeping 1px Architectural Rule */}
        <motion.div
          initial={reduced ? { scaleX: 1 } : { scaleX: 0 }}
          animate={{ scaleX: 1 }}
          transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
          className="sn-origin-left mt-6 h-[2px] w-full bg-[var(--sn-rule-strong)]"
        />

        {/* Josef Müller-Brockmann Asymmetric 12-Col Oversized KPI Band (Zero Card Boxes) */}
        <div
          className="grid grid-cols-1 divide-y border-b sn-rule sm:grid-cols-2 lg:grid-cols-12 lg:divide-x lg:divide-y-0 divide-[var(--sn-rule)]"
          aria-label="Overnight audit totals"
        >
          <motion.div
            initial={reduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reduced ? { duration: 0 } : { ...FAST_TRANSITION, delay: 0.04 }}
            className="py-5 pr-4 lg:col-span-4"
          >
            <div className="sn-micro text-[var(--sn-muted)]">01 · VERIFIED REPAIRS</div>
            <div className="sn-kpi-numeral mt-3 text-[var(--sn-emerald)]">
              {verifiedTotal}
              <span className="text-2xl font-normal text-[var(--sn-muted)]"> / {counts.total}</span>
            </div>
            <div className="sn-mono mt-3 text-xs text-[var(--sn-muted)]">
              {counts.readyForReview} ready · {counts.confirmedFixed} confirmed · {awaitingCount} awaiting checks
            </div>
          </motion.div>

          <motion.div
            initial={reduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reduced ? { duration: 0 } : { ...FAST_TRANSITION, delay: 0.08 }}
            className="py-5 sm:pl-4 lg:col-span-3 lg:px-5"
          >
            <div className="sn-micro text-[var(--sn-muted)]">02 · MUTATION GAINS</div>
            <div className="sn-kpi-numeral mt-3">
              {counts.faults.newlyCaught}
              <span className="text-2xl font-normal text-[var(--sn-muted)]"> / {counts.faults.coveredSurvivors}</span>
            </div>
            <div className="sn-mono mt-3 text-xs text-[var(--sn-muted)]">
              Newly caught / covered · {counts.faults.timeouts} timeout
            </div>
          </motion.div>

          <motion.div
            initial={reduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reduced ? { duration: 0 } : { ...FAST_TRANSITION, delay: 0.12 }}
            className="py-5 pr-4 lg:col-span-3 lg:px-5"
          >
            <div className="sn-micro text-[var(--sn-muted)]">03 · HELD &amp; REJECTED</div>
            <div className="sn-kpi-numeral mt-3 text-[var(--sn-vermilion)]">
              {counts.withheld + counts.carryover}
            </div>
            <div className="sn-mono mt-3 text-xs text-[var(--sn-muted)]">
              {counts.held} held · {infraCount} infra · {counts.carryover} carryover
            </div>
          </motion.div>

          <motion.div
            initial={reduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reduced ? { duration: 0 } : { ...FAST_TRANSITION, delay: 0.16 }}
            className="py-5 sm:pl-4 lg:col-span-2 lg:pl-5"
          >
            <div className="sn-micro text-[var(--sn-muted)]">04 · PAID SPEND</div>
            <div className="sn-kpi-numeral mt-3 text-[var(--sn-emerald)]">
              {formatUsdCents(budget.paidSpendUsdCents)}
            </div>
            <div className="sn-mono mt-3 text-xs text-[var(--sn-muted)]">
              Local: {formatMeasuredCount(budget.totalLocalRequests)} · Tirion: {budget.tirionSessions ?? 0}
            </div>
          </motion.div>
        </div>
      </section>

      {/* Dieter Rams / TE Cobalt Blueprint Funnel Hardware Plate */}
      <section className="blueprint-plate p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sn-cobalt-rule)] pb-2.5">
          <div className="sn-micro blueprint-vermilion">
            DWG-BRIEF-01 // SHIFT THROUGHPUT &amp; BUDGET ACCOUNTING
          </div>
          <div className="sn-mono text-xs blueprint-muted">
            Unique jobs: {counts.uniqueJobs} · Total attempts: {counts.attempts} · Free cloud: {formatMeasuredCount(budget.verifiedFreeRequests)}
          </div>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-5 md:grid-cols-3">
          <ProgressGauge
            label="Eligible Cases Investigated"
            value={counts.investigated}
            max={Math.max(1, counts.eligible)}
            detail={`${counts.investigated} / ${counts.eligible}`}
            tone="cobalt"
            onPlate
          />
          <ProgressGauge
            label="Covered Survivors Killed"
            value={counts.faults.newlyCaught}
            max={Math.max(1, counts.faults.coveredSurvivors)}
            detail={`${counts.faults.newlyCaught} / ${counts.faults.coveredSurvivors}`}
            tone="emerald"
            onPlate
          />
          <ProgressGauge
            label="Verified PR Promotion"
            value={counts.verifiedPrs}
            max={Math.max(1, counts.total)}
            detail={`${counts.verifiedPrs} / ${counts.total}`}
            tone="vermilion"
            onPlate
          />
        </div>
      </section>

      {/* Asymmetric 7 / 5 Swiss Hairline Editorial Split */}
      <section className="grid grid-cols-1 divide-y border-t sn-rule lg:grid-cols-12 lg:divide-x lg:divide-y-0 divide-[var(--sn-rule)]">
        <article className="py-5 lg:col-span-7 lg:pr-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b sn-rule pb-2.5">
            <h3 className="sn-micro text-[var(--sn-ink)]">PRIORITY CASE HIGHLIGHTS</h3>
            <button
              type="button"
              onClick={() => onNavigate('evidence')}
              className="sn-micro inline-flex items-center gap-1 text-[var(--sn-vermilion)] cursor-pointer hover:underline underline-offset-4"
            >
              <span>REPAIR EVIDENCE</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {dashboard.morningBriefing.highlights.length === 0 ? (
            <p className="mt-4 text-xs text-[var(--sn-muted)]">
              No ready or withheld highlight cases were recorded in this sealed bundle.
            </p>
          ) : (
            <ul className="divide-y divide-[var(--sn-rule)]">
              {dashboard.morningBriefing.highlights.map(item => (
                <li key={item.caseId} className="flex flex-wrap items-start justify-between gap-3 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="sn-mono text-xs font-bold">{item.caseId}</code>
                      {item.symbol ? <span className="sn-mono text-xs text-[var(--sn-muted)]">{item.symbol}</span> : null}
                      {item.issue ? <span className="sn-mono text-[11px] text-[var(--sn-muted)]">({item.issue})</span> : null}
                    </div>
                    <p className="mt-1 text-xs text-[var(--sn-muted)]">{item.reason}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusStamp status={item.outcome} />
                    <button
                      type="button"
                      onClick={() => onNavigate('evidence', item.caseId)}
                      className="sn-micro border sn-rule px-2 py-1 cursor-pointer hover:border-[var(--sn-vermilion)] hover:text-[var(--sn-vermilion)]"
                    >
                      INSPECT
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="py-5 lg:col-span-5 lg:pl-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b sn-rule pb-2.5">
            <h3 className="sn-micro text-[var(--sn-ink)]">RECOMMENDED NEXT ACTIONS</h3>
            <button
              type="button"
              onClick={() => onNavigate('queue')}
              className="sn-micro inline-flex items-center gap-1 text-[var(--sn-vermilion)] cursor-pointer hover:underline underline-offset-4"
            >
              <span>REVIEW QUEUE ({cases.length})</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {actionCases.length === 0 ? (
            <p className="mt-4 text-xs text-[var(--sn-muted)]">
              No pending human review or held follow-up actions are open for this sealed shift.
            </p>
          ) : (
            <ol className="divide-y divide-[var(--sn-rule)]">
              {actionCases.slice(0, 6).map((entry, idx) => (
                <li key={entry.caseId} className="flex items-start justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="sn-mono text-xs font-bold">
                      <span className="text-[var(--sn-vermilion)]">{String(idx + 1).padStart(2, '0')}</span> · {entry.caseId}
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--sn-muted)]">{entry.nextAction ?? entry.reason}</p>
                  </div>
                  <StatusStamp status={entry.outcome} />
                </li>
              ))}
            </ol>
          )}
        </article>
      </section>
    </div>
  );
}
