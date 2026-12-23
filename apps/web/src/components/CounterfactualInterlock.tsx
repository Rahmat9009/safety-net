import { useEffect, useState } from 'react';
import * as Switch from '@radix-ui/react-switch';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Lock, RotateCcw, ShieldOff, Unlock } from 'lucide-react';
import type { CounterfactualResponse, PermissionSnapshotPayload, ProofReceiptPayload } from '../types/api';
import { shortDigest } from '../lib/format';
import { FAST_TRANSITION, PANEL_TRANSITION } from '../lib/motion';
import { StatusStamp } from './StatusStamp';

export interface CounterfactualInterlockProps {
  readonly shiftId: string;
  readonly caseId: string;
  readonly snapshot: PermissionSnapshotPayload | null;
}

const receiptDescriptions: Readonly<Record<ProofReceiptPayload['id'], string>> = {
  'mutation-proof': 'Baseline survival + two independent strengthened kills + test-removal control.',
  'test-lock': 'SHA-256 locked test tree digest bound to exact target revision and symbol.',
  'required-verification': 'Additive suite green twice, restored original green, Challenger plan sealed.',
  'baseline-corroboration': 'Corroborating receipt only (non-blocking; baseline already inside mutation-proof).',
};

const staleRevisionSentinel = '0'.repeat(40);

export function CounterfactualInterlock({ shiftId, caseId, snapshot }: CounterfactualInterlockProps) {
  const reduced = useReducedMotion();
  const [withheldId, setWithheldId] = useState<string>('');
  const [staleRevision, setStaleRevision] = useState(false);
  const [result, setResult] = useState<CounterfactualResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setWithheldId('');
    setStaleRevision(false);
  }, [shiftId, caseId]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams();
    params.set('case', caseId);
    if (withheldId) params.set('withhold', withheldId);
    if (staleRevision) params.set('targetRevision', staleRevisionSentinel);
    const url = `/api/shifts/${encodeURIComponent(shiftId)}/counterfactual?${params.toString()}`;

    setLoading(true);
    setError(null);
    fetch(url, { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`Counterfactual replay unavailable (${response.status})`);
        return (await response.json()) as CounterfactualResponse;
      })
      .then(data => {
        setResult(data);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Counterfactual replay failed.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [shiftId, caseId, withheldId, staleRevision]);

  const activeSnapshot = result?.snapshot ?? snapshot;
  const replay = result?.replay ?? null;

  if (!activeSnapshot) {
    return (
      <section className="blueprint-plate p-5" aria-labelledby="counterfactual-heading">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sn-cobalt-rule)] pb-3">
          <div>
            <div className="sn-micro blueprint-vermilion">DWG-PERM-01 // MECHANICAL INTERLOCK REPLAY</div>
            <h3 id="counterfactual-heading" className="mt-1 text-lg font-bold tracking-tight">
              What Unlocked the Fix?
            </h3>
          </div>
          <StatusStamp status="UNAVAILABLE" label="NO DECISION SNAPSHOT" onPlate />
        </div>
        <p className="mt-3 text-xs leading-relaxed blueprint-muted">
          No decision-time permission snapshot was recorded for case <code className="sn-mono">{caseId}</code>.
          Counterfactual replay evaluates only sealed <code className="sn-mono">permissionDecisionSnapshot</code> records and never issues a live permit.
        </p>
      </section>
    );
  }

  const receipts = activeSnapshot.receipts;
  const verdict = replay?.hypothetical.verdict ?? activeSnapshot.recorded.verdict;
  const reason = replay?.hypothetical.reason ?? activeSnapshot.recorded.reason;
  const isApproved = verdict === 'APPROVED';

  const receiptActive = (id: ProofReceiptPayload['id']) => {
    const row = receipts.find(item => item.id === id);
    return row?.status === 'VALID' && withheldId !== id;
  };

  const bit = (id: ProofReceiptPayload['id']) => (receiptActive(id) ? '1' : '0');
  const wireFor = (active: boolean, optional = false) =>
    active ? '#22c55e' : optional ? '#8cb0d6' : '#ff4d1c';
  const mainWire = isApproved ? '#22c55e' : '#ff4d1c';

  return (
    <section className="blueprint-plate p-5" aria-labelledby="counterfactual-heading">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--sn-cobalt-rule)] pb-3.5">
        <div>
          <div className="sn-micro blueprint-vermilion">
            DWG-PERM-01 // PRODUCTION PREDICATE MECHANICAL INTERLOCK
          </div>
          <h3 id="counterfactual-heading" className="mt-1 text-xl font-bold tracking-tight">
            What Unlocked the Fix?
          </h3>
          <p className="mt-1 text-xs blueprint-muted">
            Server-side <code className="sn-mono">evaluateCounterfactualPermission</code> replay over decision-time attestations.
            Toggle any hardware switch off to verify whether production editing stays locked. Never issues a permit.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusStamp status="PENDING" label="COUNTERFACTUAL · NO PERMIT" onPlate />
          <button
            type="button"
            onClick={() => {
              setWithheldId('');
              setStaleRevision(false);
            }}
            disabled={!withheldId && !staleRevision}
            className="sn-micro inline-flex items-center gap-1.5 border border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] px-2.5 py-1.5 disabled:opacity-40 cursor-pointer hover:border-[#f1f5f9]"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* Physical Two-Detent Sliding Interlock Bolt */}
      <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="blueprint-recess p-3 lg:col-span-8">
          <div className="flex items-center justify-between gap-2 pb-2">
            <span className="sn-micro blueprint-muted">MECHANICAL INTERLOCK BOLT STATE</span>
            <span className="sn-mono text-[11px] blueprint-muted">
              RECORDED: {activeSnapshot.recorded.verdict} ({activeSnapshot.recorded.reason})
            </span>
          </div>

          <div
            className="grid grid-cols-2 border border-[var(--sn-cobalt-rule)] bg-[#061220] p-1"
            role="status"
            aria-live="polite"
          >
            <div className="relative px-3 py-2.5 text-center">
              {isApproved ? (
                <motion.div
                  layoutId="interlock-bolt"
                  transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
                  className="absolute inset-0 border-2 border-[#22c55e] bg-[rgba(34,197,94,0.18)]"
                />
              ) : null}
              <div className={`relative z-10 sn-micro inline-flex items-center justify-center gap-1.5 ${isApproved ? 'text-[#22c55e]' : 'blueprint-muted opacity-45'}`}>
                <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>SOURCE EDIT PERMITTED</span>
              </div>
            </div>

            <div className="relative px-3 py-2.5 text-center">
              {!isApproved ? (
                <motion.div
                  layoutId="interlock-bolt"
                  transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
                  className="absolute inset-0 border-2 border-[#ff4d1c] bg-[rgba(255,77,28,0.2)]"
                />
              ) : null}
              <div className={`relative z-10 sn-micro inline-flex items-center justify-center gap-1.5 ${!isApproved ? 'text-[#ff4d1c]' : 'blueprint-muted opacity-45'}`}>
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>LOCKED — READ-ONLY</span>
              </div>
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <AnimatePresence mode="wait">
              <motion.div
                key={`${verdict}-${reason}`}
                initial={reduced ? { opacity: 1 } : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduced ? { opacity: 1 } : { opacity: 0, y: -4 }}
                transition={reduced ? { duration: 0 } : FAST_TRANSITION}
                className="flex flex-wrap items-center gap-2"
              >
                <StatusStamp status={verdict} label={`HYPOTHETICAL: ${verdict} · ${reason}`} onPlate />
                {loading ? <span className="sn-mono text-[11px] blueprint-muted">Replaying…</span> : null}
                {error ? <span className="sn-mono text-[11px] blueprint-vermilion">{error}</span> : null}
              </motion.div>
            </AnimatePresence>

            <button
              type="button"
              onClick={() => setStaleRevision(prev => !prev)}
              aria-pressed={staleRevision}
              className={`sn-micro inline-flex items-center gap-1.5 border px-2.5 py-1.5 cursor-pointer ${
                staleRevision
                  ? 'border-[#ff4d1c] bg-[rgba(255,77,28,0.2)] text-[#ff4d1c]'
                  : 'border-[var(--sn-cobalt-rule)] bg-[#061220] text-[#f1f5f9] hover:border-[#ff4d1c]'
              }`}
            >
              <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{staleRevision ? 'Clear Stale SHA' : 'Simulate Stale SHA'}</span>
            </button>
          </div>
        </div>

        {/* Boolean Truth Matrix Bay */}
        <div className="blueprint-recess flex flex-col justify-between p-3 lg:col-span-4">
          <div className="sn-micro blueprint-muted">BOOLEAN GATE TRUTH TABLE</div>
          <div className="sn-mono my-2 space-y-1 text-xs">
            <div className="flex justify-between border-b border-[var(--sn-cobalt-rule)] pb-1">
              <span className="blueprint-muted">MUTATION_PROOF</span>
              <span className={receiptActive('mutation-proof') ? 'blueprint-emerald font-bold' : 'blueprint-vermilion font-bold'}>
                {bit('mutation-proof')} · REQ
              </span>
            </div>
            <div className="flex justify-between border-b border-[var(--sn-cobalt-rule)] pb-1">
              <span className="blueprint-muted">TEST_LOCK</span>
              <span className={receiptActive('test-lock') ? 'blueprint-emerald font-bold' : 'blueprint-vermilion font-bold'}>
                {bit('test-lock')} · REQ
              </span>
            </div>
            <div className="flex justify-between border-b border-[var(--sn-cobalt-rule)] pb-1">
              <span className="blueprint-muted">REQ_VERIFICATION</span>
              <span className={receiptActive('required-verification') ? 'blueprint-emerald font-bold' : 'blueprint-vermilion font-bold'}>
                {bit('required-verification')} · REQ
              </span>
            </div>
            <div className="flex justify-between">
              <span className="blueprint-muted">CORROBORATION</span>
              <span className="blueprint-muted">{bit('baseline-corroboration')} · AUX</span>
            </div>
          </div>
          <div className="sn-mono border-t border-[var(--sn-cobalt-rule)] pt-1.5 text-[11px] blueprint-muted">
            SHA: {shortDigest(activeSnapshot.targetRevision, 14)} · LOCK: {shortDigest(activeSnapshot.lockedTestTreeDigest, 10)}
          </div>
        </div>
      </div>

      {/* Blueprint Schematic Wiring Trace */}
      <div className="blueprint-recess mt-3 p-3 overflow-x-auto">
        <svg
          viewBox="0 0 780 96"
          className="h-[96px] w-full min-w-[620px] block"
          role="img"
          aria-label={`Interlock wiring schematic showing ${verdict} (${reason})`}
        >
          <line x1="16" y1="34" x2="594" y2="34" stroke={mainWire} strokeWidth="2" />
          <path
            d="M 60 34 L 60 76 L 548 76 L 548 34"
            fill="none"
            stroke={wireFor(receiptActive('baseline-corroboration'), true)}
            strokeWidth="1.4"
            strokeDasharray="4 4"
          />
          <rect x="36" y="16" width="146" height="36" fill="#0c213a" stroke={wireFor(receiptActive('mutation-proof'))} strokeWidth="2" />
          <text x="109" y="31" fill="#8cb0d6" fontSize="8.5" textAnchor="middle" className="sn-mono">01 · REQUIRED</text>
          <text x="109" y="45" fill={wireFor(receiptActive('mutation-proof'))} fontSize="10.5" fontWeight="700" textAnchor="middle" className="sn-mono">
            MUTATION {receiptActive('mutation-proof') ? 'CLOSED' : 'OPEN'}
          </text>

          <rect x="210" y="16" width="146" height="36" fill="#0c213a" stroke={wireFor(receiptActive('test-lock'))} strokeWidth="2" />
          <text x="283" y="31" fill="#8cb0d6" fontSize="8.5" textAnchor="middle" className="sn-mono">02 · REQUIRED</text>
          <text x="283" y="45" fill={wireFor(receiptActive('test-lock'))} fontSize="10.5" fontWeight="700" textAnchor="middle" className="sn-mono">
            TEST-LOCK {receiptActive('test-lock') ? 'CLOSED' : 'OPEN'}
          </text>

          <rect x="384" y="16" width="152" height="36" fill="#0c213a" stroke={wireFor(receiptActive('required-verification'))} strokeWidth="2" />
          <text x="460" y="31" fill="#8cb0d6" fontSize="8.5" textAnchor="middle" className="sn-mono">03 · REQUIRED</text>
          <text x="460" y="45" fill={wireFor(receiptActive('required-verification'))} fontSize="10.5" fontWeight="700" textAnchor="middle" className="sn-mono">
            VERIFY {receiptActive('required-verification') ? 'CLOSED' : 'OPEN'}
          </text>

          <rect x="214" y="64" width="234" height="24" fill="#061220" stroke={wireFor(receiptActive('baseline-corroboration'), true)} strokeWidth="1.2" />
          <text x="331" y="79" fill={wireFor(receiptActive('baseline-corroboration'), true)} fontSize="9.5" textAnchor="middle" className="sn-mono">
            AUX CORROBORATION: {receiptActive('baseline-corroboration') ? 'VALID' : 'BYPASSED (NON-BLOCKING)'}
          </text>

          <rect x="574" y="12" width="190" height="44" fill={isApproved ? 'rgba(34,197,94,0.16)' : 'rgba(255,77,28,0.18)'} stroke={mainWire} strokeWidth="2" />
          <text x="669" y="31" fill={mainWire} fontSize="11" fontWeight="700" textAnchor="middle" className="sn-mono">
            {isApproved ? 'PERMITTED' : 'LOCKED'}
          </text>
          <text x="669" y="46" fill="#f1f5f9" fontSize="9" textAnchor="middle" className="sn-mono">
            {reason}
          </text>
        </svg>
      </div>

      {/* 4 Tactile Hardware Receipt Switches */}
      <div className="mt-3 grid grid-cols-1 divide-y border border-[var(--sn-cobalt-rule)] bg-[var(--sn-cobalt-recessed)] md:grid-cols-2 md:divide-x divide-[var(--sn-cobalt-rule)]">
        {receipts.map(receipt => {
          const isPresent = withheldId !== receipt.id;
          const switchId = `receipt-switch-${receipt.id}`;
          return (
            <div key={receipt.id} className="flex items-start justify-between gap-3 p-3.5">
              <label htmlFor={switchId} className="min-w-0 flex-1 cursor-pointer">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="sn-mono text-xs font-bold">{receipt.id}</span>
                  <span className="sn-micro border border-[var(--sn-cobalt-rule)] px-1.5 py-0.5 blueprint-muted">
                    {receipt.required ? 'REQ' : 'AUX'}
                  </span>
                  <StatusStamp status={isPresent ? receipt.status : 'DENIED'} label={isPresent ? receipt.status : 'WITHHELD'} onPlate />
                </div>
                <p className="mt-1.5 text-xs blueprint-muted">{receiptDescriptions[receipt.id]}</p>
              </label>

              <Switch.Root
                id={switchId}
                checked={isPresent}
                onCheckedChange={checked => setWithheldId(checked ? '' : receipt.id)}
                className="te-switch-root mt-0.5"
                aria-label={`Include ${receipt.id} receipt in counterfactual replay`}
              >
                <Switch.Thumb className="te-switch-thumb" />
              </Switch.Root>
            </div>
          );
        })}
      </div>
    </section>
  );
}
