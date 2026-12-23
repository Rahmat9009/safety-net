import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Crosshair } from 'lucide-react';
import type { MutationProofLabProjection } from '../types/api';
import { formatStageLabel, shortDigest } from '../lib/format';
import { FAST_TRANSITION, PANEL_TRANSITION } from '../lib/motion';
import { ProgressGauge } from './ProgressGauge';
import { StatusStamp } from './StatusStamp';

export interface MutationProofLabProps {
  readonly projection: MutationProofLabProjection | null;
}

interface PhaseGroup {
  readonly title: string;
  readonly range: readonly [number, number];
}

const phaseGroups: readonly PhaseGroup[] = [
  { title: '01–03 · DISCOVER', range: [0, 3] },
  { title: '04–10 · PROVE & CONTROL', range: [3, 10] },
  { title: '11–12 · LOCK & AUTHORIZE', range: [10, 12] },
  { title: '13–15 · VERIFY BEHAVIOR', range: [12, 15] },
  { title: '16–19 · PUBLISH & CONFIRM', range: [15, 19] },
];

const stripeByStatus: Readonly<Record<string, string>> = {
  COMPLETED: 'border-l-[#22c55e]',
  PENDING: 'border-l-[#8cb0d6]',
  HELD: 'border-l-[#ff4d1c]',
  FAILED: 'border-l-[#ff4d1c]',
  MISSING: 'border-l-[#25476e] opacity-65',
};

export function MutationProofLab({ projection }: MutationProofLabProps) {
  const reduced = useReducedMotion();
  const [selectedIndex, setSelectedIndex] = useState(0);

  if (!projection) {
    return (
      <section className="blueprint-plate p-5" aria-labelledby="proof-lab-heading">
        <div className="sn-micro blueprint-vermilion">DWG-PROOF-19 // MUTATION PROOF SCHEMATIC RAIL</div>
        <h3 id="proof-lab-heading" className="mt-1 text-xl font-bold">19-Stage Mutation Proof Lab</h3>
        <p className="mt-2 text-xs blueprint-muted">
          No case is selected to project the 19-stage mutation proof ledger.
        </p>
      </section>
    );
  }

  const stages = projection.stages;
  const safeIndex = selectedIndex >= 0 && selectedIndex < stages.length ? selectedIndex : 0;
  const activeStage = stages[safeIndex];
  const completedCount = stages.filter(stage => stage.status === 'COMPLETED').length;
  const failedCount = stages.filter(stage => stage.status === 'FAILED').length;
  const heldCount = stages.filter(stage => stage.status === 'HELD').length;
  const missingCount = stages.filter(stage => stage.status === 'MISSING').length;

  return (
    <section className="blueprint-plate p-5" aria-labelledby="proof-lab-heading">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--sn-cobalt-rule)] pb-3.5">
        <div>
          <div className="sn-micro inline-flex items-center gap-1.5 blueprint-vermilion">
            <Crosshair className="h-3.5 w-3.5" aria-hidden="true" />
            <span>DWG-PROOF-19 // PUBLIC RECEIPTS ONLY · ZERO INFERRED STAGES</span>
          </div>
          <h3 id="proof-lab-heading" className="mt-1 text-xl font-bold tracking-tight">
            19-Stage Mutation Proof Lab · <code className="sn-mono">{projection.caseId}</code>
          </h3>
          <div className="sn-mono mt-1 text-xs blueprint-muted">
            Fault: {shortDigest(projection.faultId ?? undefined, 16)} · {completedCount} / {stages.length} completed · {heldCount} held · {failedCount} failed · {missingCount} missing
          </div>
        </div>

        <div className="w-full max-w-xs">
          <ProgressGauge
            label="Stage Receipt Coverage"
            value={completedCount}
            max={stages.length}
            detail={`${completedCount} / ${stages.length}`}
            tone={failedCount > 0 || heldCount > 0 ? 'vermilion' : 'emerald'}
            onPlate
          />
        </div>
      </div>

      {/* Schematic 19-Stage Rail with Sliding Crosshair layoutId */}
      <div className="mt-4 space-y-3">
        {phaseGroups.map(group => {
          const slice = stages.slice(group.range[0], group.range[1]);
          return (
            <div key={group.title}>
              <div className="sn-micro mb-1.5 blueprint-muted">{group.title}</div>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-4">
                {slice.map((stage, offset) => {
                  const globalIdx = group.range[0] + offset;
                  const isSelected = globalIdx === safeIndex;
                  const stripe = stripeByStatus[stage.status] ?? 'border-l-[#25476e]';
                  return (
                    <button
                      key={stage.stage}
                      type="button"
                      onClick={() => setSelectedIndex(globalIdx)}
                      aria-pressed={isSelected}
                      className={`relative blueprint-recess border-l-4 ${stripe} p-2.5 text-left cursor-pointer hover:bg-[#0e2642]`}
                    >
                      {isSelected ? (
                        <motion.span
                          layoutId="proof-stage-crosshair"
                          transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 border-2 border-[#ff4d1c]"
                        />
                      ) : null}
                      <div className="relative z-10 sn-mono flex items-center justify-between gap-2 text-[10px] blueprint-muted">
                        <span>STG-{String(globalIdx + 1).padStart(2, '0')}</span>
                        <span className={stage.status === 'COMPLETED' ? 'blueprint-emerald' : stage.status === 'FAILED' || stage.status === 'HELD' ? 'blueprint-vermilion' : ''}>
                          {stage.status}
                        </span>
                      </div>
                      <div className="relative z-10 mt-1 text-xs font-semibold leading-snug">
                        {formatStageLabel(stage.stage)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Animated Stage Proof Inspector Drawer */}
      <div className="mt-4 border-t border-[var(--sn-cobalt-rule)] pt-4">
        <AnimatePresence mode="wait">
          {activeStage ? (
            <motion.div
              key={`${projection.caseId}-${activeStage.stage}`}
              initial={reduced ? { opacity: 1 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 1 } : { opacity: 0, y: -4 }}
              transition={reduced ? { duration: 0 } : FAST_TRANSITION}
              className="blueprint-recess grid grid-cols-1 divide-y md:grid-cols-12 md:divide-x md:divide-y-0 divide-[var(--sn-cobalt-rule)]"
            >
              <div className="p-4 md:col-span-8">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="sn-micro blueprint-vermilion">
                    STAGE {String(safeIndex + 1).padStart(2, '0')} / {stages.length}
                  </span>
                  <code className="sn-mono text-xs font-bold">{activeStage.stage}</code>
                  <StatusStamp status={activeStage.status} onPlate />
                </div>
                <p className="mt-2 text-xs leading-relaxed">{activeStage.detail}</p>
              </div>
              <div className="p-4 md:col-span-4">
                <div className="sn-micro blueprint-muted">Public Evidence References</div>
                {activeStage.evidenceRefs.length > 0 ? (
                  <ul className="sn-mono mt-1.5 space-y-1 text-[11px] blueprint-emerald">
                    {activeStage.evidenceRefs.map(ref => (
                      <li key={ref}>{ref}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="sn-mono mt-1.5 text-[11px] blueprint-muted">None recorded</p>
                )}
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </section>
  );
}
