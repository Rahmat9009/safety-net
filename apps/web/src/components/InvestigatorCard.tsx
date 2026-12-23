import { Microscope } from 'lucide-react';
import type { InvestigatorDiagnosisSlot } from '../types/api';
import { shortDigest } from '../lib/format';
import { StatusStamp } from './StatusStamp';

export interface InvestigatorCardProps {
  readonly slot: InvestigatorDiagnosisSlot;
}

export function InvestigatorCard({ slot }: InvestigatorCardProps) {
  if (slot.status !== 'READY') {
    return (
      <div className="border-t sn-rule bg-[var(--sn-surface-2)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="sn-micro inline-flex items-center gap-2 text-[var(--sn-muted)]">
            <Microscope className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Agent 09 · Investigator Diagnosis (Read-Only · Opt-In)</span>
          </div>
          <StatusStamp status={slot.status} />
        </div>
        <p className="mt-2 text-xs text-[var(--sn-muted)]">{slot.detail}</p>
      </div>
    );
  }

  const diag = slot.diagnosis;
  return (
    <div className="blueprint-plate p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sn-cobalt-rule)] pb-2.5">
        <div className="sn-micro inline-flex items-center gap-2 blueprint-vermilion">
          <Microscope className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Agent 09 · Investigator Diagnosis · Read-Only Post-Shift</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {diag ? <StatusStamp status="PENDING" label={`STAGE: ${diag.failedStage}`} onPlate /> : null}
          {diag ? <StatusStamp status="HELD" label={diag.category} onPlate /> : null}
          {diag ? <StatusStamp status="REUSED" label={diag.diagnosisSource} onPlate /> : null}
          {diag ? <StatusStamp status="MISSING" label={`RETRY: ${diag.retryClassification}`} onPlate /> : null}
        </div>
      </div>

      <p className="mt-3 text-sm font-medium leading-relaxed">{slot.summary}</p>

      {diag ? (
        <div className="mt-3 grid grid-cols-1 divide-y border border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] md:grid-cols-2 md:divide-x md:divide-y-0 divide-[var(--sn-cobalt-rule)]">
          <div className="p-3">
            <div className="sn-micro blueprint-emerald">Confirmed Causes · Public Receipts</div>
            {diag.confirmedCauses.length > 0 ? (
              <ul className="mt-2 list-disc space-y-1 pl-4 text-xs">
                {diag.confirmedCauses.map((item, index) => (
                  <li key={`cause-${index}`}>{item}</li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-xs blueprint-muted">None confirmed from public receipts.</p>
            )}
          </div>

          <div className="p-3">
            <div className="sn-micro blueprint-muted">Hypotheses &amp; Missing Evidence</div>
            {diag.hypotheses.length > 0 ? (
              <ul className="mt-2 list-disc space-y-1 pl-4 text-xs blueprint-muted">
                {diag.hypotheses.map((item, index) => (
                  <li key={`hyp-${index}`}>{item}</li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-xs blueprint-muted">No speculative hypotheses recorded.</p>
            )}
            {diag.missingEvidence.length > 0 ? (
              <div className="mt-2.5 border-t border-[var(--sn-cobalt-rule)] pt-2">
                <div className="sn-micro blueprint-vermilion">Missing Evidence</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs blueprint-muted">
                  {diag.missingEvidence.map((item, index) => (
                    <li key={`miss-${index}`}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sn-cobalt-rule)] pt-2.5 text-xs">
        {diag ? (
          <div>
            <span className="sn-micro blueprint-vermilion">Recommended Action: </span>
            <span>{diag.recommendedAction}</span>
          </div>
        ) : null}
        <div className="sn-mono text-[11px] blueprint-muted">
          Refs: {slot.evidence.map(item => item.evidenceRef).join(', ') || 'none'}
          {diag ? ` · sha256 ${shortDigest(diag.evidenceDigest)}` : ''}
        </div>
      </div>
    </div>
  );
}
