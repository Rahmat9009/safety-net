import { Bug, GitCommitHorizontal, History, Scale } from 'lucide-react';
import type { SealedCasePayload, ShiftDashboardResponse } from '../types/api';
import { shortDigest } from '../lib/format';
import { CounterfactualInterlock } from '../components/CounterfactualInterlock';
import { DiffViewer, type DiffEntry } from '../components/DiffViewer';
import { InvestigatorCard } from '../components/InvestigatorCard';
import { MutationProofLab } from '../components/MutationProofLab';
import { StatusStamp } from '../components/StatusStamp';

export interface RepairEvidencePageProps {
  readonly data: ShiftDashboardResponse;
  readonly selectedCaseId: string;
  readonly onSelectCase: (caseId: string) => void;
}

function buildEvidenceDiffLines(entry: SealedCasePayload): readonly DiffEntry[] {
  const lines: DiffEntry[] = [];
  if (entry.filePath) {
    lines.push({ lineNumber: 'SRC', kind: 'context', text: `Target source: ${entry.filePath} (${entry.symbol ?? 'symbol not recorded'})` });
  }
  if (entry.review?.missedBehavior) {
    lines.push({ lineNumber: 'GAP', kind: 'mut', text: `Missed behavior: ${entry.review.missedBehavior}` });
  }
  for (const fault of entry.faults ?? []) {
    if (fault.baselineSurvival) {
      lines.push({ lineNumber: 'MUT', kind: 'del', text: `[${fault.faultId}] Baseline survival: ${fault.baselineSurvival}` });
    }
    if (fault.testFailure) {
      lines.push({ lineNumber: 'KIL', kind: 'add', text: `[${fault.faultId}] Strengthened kill: ${fault.testFailure}` });
    }
  }
  if (entry.review?.newTest) {
    lines.push({ lineNumber: 'TST', kind: 'add', text: `Commit A (Tirion test): ${entry.review.newTest} (${shortDigest(entry.review.testCommit, 12)})` });
  }
  if (entry.review?.repairCommit) {
    lines.push({ lineNumber: 'FIX', kind: 'add', text: `Commit B (Tirion repair): ${shortDigest(entry.review.repairCommit, 12)}` });
  }
  return lines;
}

export function RepairEvidencePage({ data, selectedCaseId, onSelectCase }: RepairEvidencePageProps) {
  const { cases, dashboard, manifest } = data;

  if (cases.length === 0) {
    return (
      <section className="border-t-2 sn-rule-strong pt-5">
        <div className="sn-micro text-[var(--sn-vermilion)]">SHEET 03 // REPAIR EVIDENCE</div>
        <h2 className="mt-2 text-2xl font-bold">No cases recorded in this sealed shift</h2>
        <p className="mt-2 text-xs text-[var(--sn-muted)]">
          Select a shift with case evidence to inspect SonarQube findings, mutation proof receipts, Challenger checks, and counterfactual permission replay.
        </p>
      </section>
    );
  }

  const activeCase = cases.find(item => item.caseId === selectedCaseId) ?? cases[0]!;
  const caseProjection = dashboard.caseProjections.find(item => item.caseId === activeCase.caseId);
  const diffLines = buildEvidenceDiffLines(activeCase);

  return (
    <div className="space-y-8">
      {/* Swiss Hairline Case Header & Metadata Grid */}
      <section className="border-b sn-rule pb-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="sn-micro text-[var(--sn-vermilion)]">SHEET 03 // REPAIR EVIDENCE INSPECTOR</div>
            <h2 className="mt-1.5 text-2xl font-bold tracking-tight">
              <code className="sn-mono">{activeCase.caseId}</code>
              {activeCase.symbol ? <span className="ml-2.5 text-lg font-normal text-[var(--sn-muted)]">· {activeCase.symbol}</span> : null}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="evidence-case-select" className="sn-micro text-[var(--sn-muted)]">
              CASE
            </label>
            <select
              id="evidence-case-select"
              value={activeCase.caseId}
              onChange={event => onSelectCase(event.target.value)}
              className="sn-mono border sn-rule bg-[var(--sn-surface-2)] px-2.5 py-1.5 text-xs font-semibold"
            >
              {cases.map(item => (
                <option key={item.caseId} value={item.caseId}>
                  {item.caseId} ({item.outcome})
                </option>
              ))}
            </select>
            <StatusStamp status={activeCase.outcome} />
          </div>
        </div>

        <dl className="sn-mono mt-5 grid grid-cols-1 divide-y border-t sn-rule text-xs sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0 divide-[var(--sn-rule)]">
          <div className="py-3 pr-4">
            <dt className="sn-micro text-[var(--sn-muted)]">SONARQUBE FINDING</dt>
            <dd className="mt-1 font-bold">{activeCase.issue ?? 'Not recorded'}</dd>
            {activeCase.rule ? <dd className="text-[11px] text-[var(--sn-muted)]">Rule: {activeCase.rule}</dd> : null}
          </div>
          <div className="py-3 lg:px-4">
            <dt className="sn-micro text-[var(--sn-muted)]">TARGET FILE &amp; SHA</dt>
            <dd className="mt-1 font-bold">{activeCase.filePath ?? 'Not recorded'}</dd>
            <dd className="text-[11px] text-[var(--sn-muted)]">SHA: {shortDigest(manifest.targetRevision, 14)}</dd>
          </div>
          <div className="py-3 lg:px-4">
            <dt className="sn-micro text-[var(--sn-muted)]">COMMIT A / COMMIT B</dt>
            <dd className="mt-1 font-bold">
              {shortDigest(activeCase.review?.testCommit, 10)} / {shortDigest(activeCase.review?.repairCommit, 10)}
            </dd>
            <dd className="text-[11px] text-[var(--sn-muted)]">
              {activeCase.review?.newTest ? `Test: ${activeCase.review.newTest}` : 'No additive test recorded'}
            </dd>
          </div>
          <div className="py-3 lg:pl-4">
            <dt className="sn-micro text-[var(--sn-muted)]">OUTCOME REASON</dt>
            <dd className="mt-1 font-bold">{activeCase.reason}</dd>
          </div>
        </dl>
      </section>

      {/* Interactive Mechanical Interlock: What Unlocked the Fix? */}
      <CounterfactualInterlock
        shiftId={manifest.shiftId}
        caseId={activeCase.caseId}
        snapshot={caseProjection?.whatUnlockedTheFix.snapshot ?? activeCase.permissionDecisionSnapshot ?? null}
      />

      {/* Interactive 19-Stage Mutation Proof Lab */}
      <MutationProofLab projection={caseProjection?.mutationProofLab ?? null} />

      {/* Public Evidence Diff & Surviving Mutants Split */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <DiffViewer
            title="RECORDED TEST, MUTANT & COMMIT EVIDENCE"
            subtitle="Pure JSX text-node public attestations · zero raw private workspace"
            lines={diffLines}
            emptyMessage="No line-level diff or mutation witness details were exported in this sealed case."
          />
        </div>

        <article className="border-t-2 sn-rule-strong pt-3 lg:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b sn-rule pb-2.5">
            <div className="sn-micro inline-flex items-center gap-1.5 text-[var(--sn-ink)]">
              <Bug className="h-3.5 w-3.5" aria-hidden="true" />
              <span>SURVIVING MUTANTS &amp; PROOF RUNS</span>
            </div>
            {activeCase.proofSummary ? (
              <StatusStamp
                status={activeCase.proofSummary.removalRestoredSurvivor ? 'COMPLETED' : 'FAILED'}
                label={activeCase.proofSummary.removalRestoredSurvivor ? 'REMOVAL RESTORED' : 'REMOVAL FAILED'}
              />
            ) : null}
          </div>

          {activeCase.proofSummary ? (
            <div className="sn-mono grid grid-cols-3 divide-x border-b sn-rule py-3 text-xs divide-[var(--sn-rule)]">
              <div className="pr-3">
                <div className="sn-micro text-[var(--sn-muted)]">BASELINE</div>
                <div className="mt-1 text-2xl font-bold">{activeCase.proofSummary.baselineRuns}</div>
              </div>
              <div className="px-3">
                <div className="sn-micro text-[var(--sn-muted)]">ADDITIVE</div>
                <div className="mt-1 text-2xl font-bold">{activeCase.proofSummary.additiveRuns}</div>
              </div>
              <div className="pl-3">
                <div className="sn-micro text-[var(--sn-muted)]">STRENGTHENED</div>
                <div className="mt-1 text-2xl font-bold">{activeCase.proofSummary.strengthenedRuns}</div>
              </div>
            </div>
          ) : null}

          {activeCase.faults && activeCase.faults.length > 0 ? (
            <ul className="divide-y divide-[var(--sn-rule)]">
              {activeCase.faults.map(fault => (
                <li key={fault.faultId} className="py-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code className="sn-mono font-bold">{shortDigest(fault.faultId, 16)}</code>
                    <StatusStamp status={fault.disposition === 'NEWLY_CAUGHT' ? 'COMPLETED' : 'HELD'} label={fault.disposition} />
                  </div>
                  {fault.baselineSurvival ? <p className="mt-1 text-[var(--sn-muted)]">Baseline: {fault.baselineSurvival}</p> : null}
                  {fault.testFailure ? <p className="mt-0.5 text-[var(--sn-emerald)]">Kill: {fault.testFailure}</p> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-xs text-[var(--sn-muted)]">No mutation fault records were exported for this case.</p>
          )}
        </article>
      </section>

      {/* Challenger & Historian Hairline Split */}
      <section className="grid grid-cols-1 divide-y border-t sn-rule lg:grid-cols-2 lg:divide-x lg:divide-y-0 divide-[var(--sn-rule)]">
        <article className="py-5 lg:pr-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b sn-rule pb-2.5">
            <div className="sn-micro inline-flex items-center gap-1.5 text-[var(--sn-ink)]">
              <Scale className="h-3.5 w-3.5" aria-hidden="true" />
              <span>CHALLENGER INDEPENDENT VERIFICATION</span>
            </div>
            <StatusStamp status={activeCase.challenge.status === 'NOT_RUN' ? 'NOT_RUN' : activeCase.challenge.verdict ?? 'UNAVAILABLE'} />
          </div>

          {activeCase.challenge.status === 'NOT_RUN' ? (
            <p className="mt-3 text-xs text-[var(--sn-muted)]">
              Challenger differential comparison was not run for this case.
            </p>
          ) : (
            <div className="mt-3 space-y-3 text-xs">
              {activeCase.challenge.comparisons ? (
                <div className="sn-mono grid grid-cols-3 divide-x border-b sn-rule pb-3 divide-[var(--sn-rule)]">
                  <div className="pr-3">
                    <div className="sn-micro text-[var(--sn-muted)]">HIDDEN</div>
                    <div className="mt-1 text-2xl font-bold">{activeCase.challenge.comparisons.hidden}</div>
                  </div>
                  <div className="px-3">
                    <div className="sn-micro text-[var(--sn-muted)]">HISTORICAL</div>
                    <div className="mt-1 text-2xl font-bold">{activeCase.challenge.comparisons.historical}</div>
                  </div>
                  <div className="pl-3">
                    <div className="sn-micro text-[var(--sn-muted)]">PUBLIC</div>
                    <div className="mt-1 text-2xl font-bold">{activeCase.challenge.comparisons.public}</div>
                  </div>
                </div>
              ) : null}
              <div className="sn-mono text-[var(--sn-muted)]">
                Category: {activeCase.challenge.category ?? 'NONE'}
                {activeCase.challenge.plannedDistinct !== undefined ? ` · Planned distinct: ${activeCase.challenge.plannedDistinct}` : ''}
              </div>
              {activeCase.challenge.limitation ? <p className="text-[var(--sn-vermilion)]">{activeCase.challenge.limitation}</p> : null}
            </div>
          )}
        </article>

        <article className="py-5 lg:pl-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b sn-rule pb-2.5">
            <div className="sn-micro inline-flex items-center gap-1.5 text-[var(--sn-ink)]">
              <History className="h-3.5 w-3.5" aria-hidden="true" />
              <span>HISTORIAN PROVENANCE &amp; GATE CHECKS</span>
            </div>
            <StatusStamp status={activeCase.history.status === 'COMPLETE' ? 'COMPLETED' : activeCase.history.status} />
          </div>

          {activeCase.history.status === 'NOT_RUN' ? (
            <p className="mt-3 text-xs text-[var(--sn-muted)]">
              Historian prior-regression search was not run for this case.
            </p>
          ) : (
            <div className="mt-3 space-y-2 text-xs">
              {activeCase.history.searchedScope ? (
                <div><span className="font-bold">Scope:</span> {activeCase.history.searchedScope}</div>
              ) : null}
              {activeCase.history.priorScenarios && activeCase.history.priorScenarios.length > 0 ? (
                <ul className="list-disc space-y-1 pl-4 text-[var(--sn-muted)]">
                  {activeCase.history.priorScenarios.map((item, idx) => (
                    <li key={`hist-${idx}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-[var(--sn-muted)]">No matching prior regression scenarios recorded.</p>
              )}
              {activeCase.history.limitation ? <p className="text-[var(--sn-vermilion)]">{activeCase.history.limitation}</p> : null}
            </div>
          )}

          {activeCase.review?.checks && activeCase.review.checks.length > 0 ? (
            <div className="mt-4 border-t sn-rule pt-3">
              <div className="sn-micro inline-flex items-center gap-1.5 text-[var(--sn-muted)]">
                <GitCommitHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                <span>RECORDED CI &amp; SONAR CHECKS</span>
              </div>
              <ul className="sn-mono mt-2 flex flex-wrap gap-1.5 text-[11px]">
                {activeCase.review.checks.map((check, idx) => (
                  <li key={`chk-${idx}`} className="border sn-rule bg-[var(--sn-surface-2)] px-2 py-0.5">
                    {check}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </article>
      </section>

      {caseProjection ? <InvestigatorCard slot={caseProjection.investigatorDiagnosis} /> : null}
    </div>
  );
}
