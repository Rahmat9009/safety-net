import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ChevronDown, ChevronRight, Cpu } from 'lucide-react';
import type { ShiftDashboardResponse } from '../types/api';
import { formatMeasuredCount, formatUsdCents, formatUtcTimestamp } from '../lib/format';
import { FAST_TRANSITION, TRACE_TRANSITION } from '../lib/motion';
import { ProgressGauge } from '../components/ProgressGauge';
import { StatusStamp } from '../components/StatusStamp';

export interface AgentActivityPageProps {
  readonly data: ShiftDashboardResponse;
}

interface AgentNodeMeta {
  readonly role: string;
  readonly crew: 'NIGHT DESK' | 'NET BUILDERS' | 'DEBT SURGEONS' | 'OPT-IN READ-ONLY';
  readonly x: number;
  readonly y: number;
  readonly readOnly?: boolean;
}

const schematicNodes: readonly AgentNodeMeta[] = [
  { role: 'Scout', crew: 'NIGHT DESK', x: 20, y: 20 },
  { role: 'Historian', crew: 'NET BUILDERS', x: 165, y: 20 },
  { role: 'Prover', crew: 'NET BUILDERS', x: 310, y: 20 },
  { role: 'Net Builder', crew: 'NET BUILDERS', x: 455, y: 20 },
  { role: 'Fixer', crew: 'DEBT SURGEONS', x: 600, y: 20 },
  { role: 'Challenger', crew: 'DEBT SURGEONS', x: 600, y: 112 },
  { role: 'Gatekeeper', crew: 'NIGHT DESK', x: 380, y: 112 },
  { role: 'Reporter', crew: 'NIGHT DESK', x: 165, y: 112 },
  { role: 'Investigator', crew: 'OPT-IN READ-ONLY', x: 20, y: 112, readOnly: true },
];

export function AgentActivityPage({ data }: AgentActivityPageProps) {
  const reduced = useReducedMotion();
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);
  const { dashboard, summary, events, cases } = data;
  const { budget } = summary;
  const activities = dashboard.nineAgentActivity.activities;
  const roster = dashboard.nineAgentActivity.roster;

  const activeByRole = new Map<string, number>();
  for (const act of activities) {
    activeByRole.set(act.agent, (activeByRole.get(act.agent) ?? 0) + 1);
  }
  for (const ev of events) {
    if (ev.agent && !activeByRole.has(ev.agent)) {
      activeByRole.set(ev.agent, 1);
    }
  }

  const tirionSessions = cases.flatMap(entry =>
    (entry.tirionSessions ?? []).map(session => ({ ...session, caseId: entry.caseId })),
  );

  return (
    <div className="space-y-8">
      {/* Cobalt Blueprint 8+1 Agent Handoff Graph with Animated Connector Trace */}
      <section className="blueprint-plate p-5" aria-labelledby="agent-graph-heading">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sn-cobalt-rule)] pb-3">
          <div>
            <div className="sn-micro inline-flex items-center gap-1.5 blueprint-vermilion">
              <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
              <span>DWG-AGENTS-09 // OMEGA ORCHESTRATION PIPELINE</span>
            </div>
            <h2 id="agent-graph-heading" className="mt-1 text-xl font-bold tracking-tight">
              8 Default Agents + Opt-In 9th Investigator Handoff Flow
            </h2>
          </div>
          <span className="sn-micro border border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] px-2.5 py-1 blueprint-muted">
            ROSTER: {roster.length} · RECEIPTS: {activities.length}
          </span>
        </div>

        <div className="blueprint-recess mt-4 p-3 overflow-x-auto">
          <svg
            viewBox="0 0 740 176"
            className="h-[176px] w-full min-w-[660px] block"
            role="img"
            aria-label="Animated handoff trace across eight default Safety Net agents plus read-only opt-in Investigator"
          >
            {/* Base schematic conduit */}
            <path
              d="M 140 46 L 165 46 M 285 46 L 310 46 M 430 46 L 455 46 M 575 46 L 600 46 M 660 72 L 660 112 M 600 138 L 500 138 M 380 138 L 285 138"
              stroke="#25476e"
              strokeWidth="2"
              fill="none"
            />
            {/* Animated mechanical signal trace */}
            <motion.path
              d="M 140 46 L 660 46 L 660 138 L 165 138"
              stroke="#22c55e"
              strokeWidth="2"
              fill="none"
              initial={reduced ? { pathLength: 1 } : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={reduced ? { duration: 0 } : TRACE_TRANSITION}
            />
            {/* Read-only dashed Reporter -> Investigator vermilion fence */}
            <motion.line
              x1="165"
              y1="138"
              x2="140"
              y2="138"
              stroke="#ff4d1c"
              strokeWidth="2"
              strokeDasharray="4 3"
              initial={reduced ? { opacity: 1 } : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={reduced ? { duration: 0 } : { ...FAST_TRANSITION, delay: 0.2 }}
            />

            {schematicNodes.map(node => {
              const observed = activeByRole.get(node.role) ?? 0;
              const roleCalls = budget.requestsByRole?.[node.role];
              const stroke = node.readOnly ? '#ff4d1c' : observed > 0 ? '#22c55e' : '#25476e';
              return (
                <g key={node.role}>
                  <rect
                    x={node.x}
                    y={node.y}
                    width="120"
                    height="52"
                    fill={node.readOnly ? '#061220' : '#0c213a'}
                    stroke={stroke}
                    strokeWidth={observed > 0 || node.readOnly ? '2' : '1.2'}
                    strokeDasharray={node.readOnly ? '4 2' : undefined}
                  />
                  <text x={node.x + 8} y={node.y + 15} fill="#8cb0d6" fontSize="8" className="sn-mono">
                    {node.crew}
                  </text>
                  <text x={node.x + 8} y={node.y + 31} fill="#f1f5f9" fontSize="11.5" fontWeight="700" className="sn-mono">
                    {node.role}
                  </text>
                  <text x={node.x + 8} y={node.y + 44} fill={stroke} fontSize="8.8" className="sn-mono">
                    {observed > 0 ? `${observed} receipt${observed === 1 ? '' : 's'}` : '0 receipts'}
                    {roleCalls !== undefined ? ` · ${roleCalls} req` : ''}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {/* Recessed Budget / Token / Tirion Hardware Strip */}
        <div className="mt-4 grid grid-cols-1 divide-y border border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] md:grid-cols-3 md:divide-x md:divide-y-0 divide-[var(--sn-cobalt-rule)]">
          <div className="p-4">
            <div className="sn-micro blueprint-vermilion">PROVIDER REQUEST LEDGER</div>
            <dl className="sn-mono mt-2.5 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <dt className="blueprint-muted">Local Ollama</dt>
                <dd>{formatMeasuredCount(budget.totalLocalRequests)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="blueprint-muted">Verified Free Cloud</dt>
                <dd>{formatMeasuredCount(budget.verifiedFreeRequests)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="blueprint-muted">Paid Spend</dt>
                <dd className="blueprint-emerald font-bold">{formatUsdCents(budget.paidSpendUsdCents)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="blueprint-muted">Failed / Uncertain</dt>
                <dd>{formatMeasuredCount(budget.failedRequests)} / {formatMeasuredCount(budget.uncertainRequests)}</dd>
              </div>
            </dl>
          </div>

          <div className="p-4">
            <div className="sn-micro blueprint-vermilion">TOKEN TELEMETRY</div>
            {budget.tokens ? (
              <dl className="sn-mono mt-2.5 space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <dt className="blueprint-muted">Input</dt>
                  <dd>{formatMeasuredCount(budget.tokens.input)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="blueprint-muted">Output</dt>
                  <dd>{formatMeasuredCount(budget.tokens.output)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="blueprint-muted">Reasoning</dt>
                  <dd>{formatMeasuredCount(budget.tokens.reasoning)}</dd>
                </div>
                <div className="flex justify-between border-t border-[var(--sn-cobalt-rule)] pt-1 font-bold">
                  <dt>Total</dt>
                  <dd>{formatMeasuredCount(budget.tokens.total)}</dd>
                </div>
              </dl>
            ) : (
              <p className="mt-2.5 text-xs blueprint-muted">
                No per-token counts were recorded in this sealed shift summary.
              </p>
            )}
          </div>

          <div className="p-4">
            <div className="sn-micro blueprint-vermilion">SUPERVISED TIRION SESSIONS</div>
            <div className="mt-2.5">
              <ProgressGauge
                label="Sessions Executed"
                value={budget.tirionSessions ?? tirionSessions.length}
                max={Math.max(6, budget.tirionSessions ?? tirionSessions.length)}
                detail={`${budget.tirionSessions ?? tirionSessions.length} sessions · ${budget.tirionRequests ?? 0} req`}
                tone="vermilion"
                onPlate
              />
            </div>
            <div className="sn-mono mt-2.5 text-[11px] blueprint-muted">
              Metadata calls: {budget.tirionMetadataRequests ?? 0} · Failed: {budget.failedMetadataRequests ?? 0}
            </div>
          </div>
        </div>
      </section>

      {/* Role Request Breakdown */}
      {budget.requestsByRole && Object.keys(budget.requestsByRole).length > 0 ? (
        <section className="border-t sn-rule pt-4">
          <div className="sn-micro text-[var(--sn-muted)]">RECORDED REQUESTS BY AGENT ROLE</div>
          <div className="mt-3 grid grid-cols-2 divide-x divide-y border sn-rule sm:grid-cols-4 lg:grid-cols-8 divide-[var(--sn-rule)]">
            {Object.entries(budget.requestsByRole)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([role, count]) => (
                <div key={role} className="p-3">
                  <div className="sn-micro text-[var(--sn-muted)]">{role}</div>
                  <div className="sn-tabular mt-1 text-2xl font-bold">{count}</div>
                </div>
              ))}
          </div>
        </section>
      ) : null}

      {/* Linear/Geist Dense Expandable Event & Decision Table */}
      <section className="border-t-2 sn-rule-strong pt-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2 pb-3">
          <h3 className="sn-micro text-[var(--sn-ink)]">RECORDED AGENT DECISIONS &amp; HANDOFF LOG</h3>
          <span className="sn-mono text-xs text-[var(--sn-muted)]">
            {events.length} chronological event{events.length === 1 ? '' : 's'} · click row to inspect receipt
          </span>
        </div>

        {events.length === 0 && activities.length === 0 ? (
          <p className="border-t sn-rule py-5 text-xs text-[var(--sn-muted)]">
            No public agent handoffs or shift events were recorded in this sealed bundle.
          </p>
        ) : (
          <div className="border-t sn-rule divide-y divide-[var(--sn-rule)]">
            {events.map(ev => {
              const isOpen = expandedSeq === ev.sequence;
              return (
                <div key={`${ev.sequence}-${ev.ts}`}>
                  <button
                    type="button"
                    onClick={() => setExpandedSeq(isOpen ? null : ev.sequence)}
                    aria-expanded={isOpen}
                    className="grid w-full grid-cols-1 gap-2 py-2.5 text-left text-xs transition-colors hover:bg-[var(--sn-surface-2)] md:grid-cols-12 md:items-center cursor-pointer"
                  >
                    <div className="sn-mono flex items-center gap-2 md:col-span-3">
                      {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--sn-vermilion)]" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--sn-muted)]" aria-hidden="true" />}
                      <span className="font-bold">#{ev.sequence}</span>
                      <span className="text-[var(--sn-muted)]">{formatUtcTimestamp(ev.ts).slice(11)}</span>
                    </div>
                    <div className="md:col-span-2">
                      <span className="font-bold">{ev.agent ?? 'Controller'}</span>
                    </div>
                    <div className="md:col-span-2">
                      {ev.status ? <StatusStamp status={ev.status} /> : <span className="sn-mono text-[11px] text-[var(--sn-muted)]">{ev.kind}</span>}
                    </div>
                    <div className="sn-mono text-[11px] text-[var(--sn-muted)] md:col-span-2">
                      {ev.caseId ?? 'shift'}
                    </div>
                    <div className="truncate md:col-span-3">{ev.summary}</div>
                  </button>

                  <AnimatePresence initial={false}>
                    {isOpen ? (
                      <motion.div
                        initial={reduced ? { opacity: 1 } : { opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={reduced ? { opacity: 1 } : { opacity: 0, height: 0 }}
                        transition={reduced ? { duration: 0 } : FAST_TRANSITION}
                        className="overflow-hidden border-t sn-rule bg-[var(--sn-surface-2)]"
                      >
                        <div className="grid grid-cols-1 gap-3 p-3.5 text-xs md:grid-cols-12">
                          <div className="md:col-span-7">
                            <div className="sn-micro text-[var(--sn-muted)]">DECISION SUMMARY</div>
                            <p className="mt-1">{ev.summary}</p>
                          </div>
                          <dl className="sn-mono space-y-1 text-[11px] md:col-span-5">
                            <div className="flex justify-between gap-2">
                              <dt className="text-[var(--sn-muted)]">KIND / CREW</dt>
                              <dd>{ev.kind} · {ev.crew ?? 'Controller'}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-[var(--sn-muted)]">ELAPSED / ATTEMPT</dt>
                              <dd>{ev.elapsedMs}ms · attempt {ev.attempt ?? 1}</dd>
                            </div>
                            <div className="flex justify-between gap-2">
                              <dt className="text-[var(--sn-muted)]">REASON / REF</dt>
                              <dd>{ev.reasonCode ?? '—'} · events.jsonl#sequence={ev.sequence}</dd>
                            </div>
                          </dl>
                        </div>
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
