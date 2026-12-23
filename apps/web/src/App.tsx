import { useCallback, useEffect, useState } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import {
  Activity,
  FileSearch,
  ListChecks,
  Moon,
  RefreshCw,
  RotateCcw,
  Sun,
  Sunrise,
} from 'lucide-react';
import type { PageId, ShiftDashboardResponse, ShiftListResponse } from './types/api';
import { useUrlState } from './hooks/useUrlState';
import { FAST_TRANSITION, PANEL_TRANSITION } from './lib/motion';
import { SafetyNetLogo } from './components/SafetyNetLogo';
import { StatusStamp } from './components/StatusStamp';
import { MorningBriefingPage } from './pages/MorningBriefingPage';
import { AgentActivityPage } from './pages/AgentActivityPage';
import { RepairEvidencePage } from './pages/RepairEvidencePage';
import { RecoveryTimelinePage } from './pages/RecoveryTimelinePage';
import { ReviewQueuePage } from './pages/ReviewQueuePage';

interface NavItem {
  readonly id: PageId;
  readonly code: string;
  readonly label: string;
  readonly icon: typeof Sunrise;
}

const navItems: readonly NavItem[] = [
  { id: 'briefing', code: '01', label: 'Morning Briefing', icon: Sunrise },
  { id: 'agents', code: '02', label: 'Agent Activity', icon: Activity },
  { id: 'evidence', code: '03', label: 'Repair Evidence', icon: FileSearch },
  { id: 'recovery', code: '04', label: 'Recovery Timeline', icon: RotateCcw },
  { id: 'queue', code: '05', label: 'Review Queue', icon: ListChecks },
];

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...(signal ? { signal } : {}) });
  if (!response.ok) {
    throw new Error(`Evidence API returned ${response.status}`);
  }
  return (await response.json()) as T;
}

export function App() {
  const reduced = useReducedMotion();
  const [urlState, setUrlState] = useUrlState();
  const [shifts, setShifts] = useState<ShiftListResponse | null>(null);
  const [bundle, setBundle] = useState<ShiftDashboardResponse | null>(null);
  const [statusMessage, setStatusMessage] = useState('Loading sealed shifts…');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const activeShiftId = urlState.shift || shifts?.shifts[0]?.manifest.shiftId || '';

  useEffect(() => {
    const controller = new AbortController();
    setErrorMessage(null);
    setStatusMessage('Loading sealed shifts…');
    fetchJson<ShiftListResponse>('/api/shifts', controller.signal)
      .then(data => {
        setShifts(data);
        if (data.total === 0) {
          setBundle(null);
          setStatusMessage('No sealed shifts recorded.');
        } else if (data.shifts[0]) {
          const currentShift = new URLSearchParams(window.location.search).get('shift');
          if (!currentShift) {
            setUrlState({ shift: data.shifts[0].manifest.shiftId });
          }
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setErrorMessage(error instanceof Error ? error.message : 'Unable to reach read-only evidence API.');
        setStatusMessage('Evidence API unavailable.');
      });
    return () => controller.abort();
  }, [refreshTick, setUrlState]);

  useEffect(() => {
    if (!activeShiftId) return;
    const controller = new AbortController();
    const caseParam = urlState.caseId ? `?case=${encodeURIComponent(urlState.caseId)}` : '';
    setErrorMessage(null);
    setStatusMessage(`Loading sealed shift ${activeShiftId}…`);

    fetchJson<ShiftDashboardResponse>(
      `/api/shifts/${encodeURIComponent(activeShiftId)}/dashboard${caseParam}`,
      controller.signal,
    )
      .then(data => {
        setBundle(data);
        setStatusMessage(`${data.manifest.mode} · verified stored evidence`);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setBundle(null);
        setErrorMessage(error instanceof Error ? error.message : 'Failed to load shift dashboard.');
        setStatusMessage('Unable to load sealed shift.');
      });

    return () => controller.abort();
  }, [activeShiftId, urlState.caseId, refreshTick]);

  const handleNavigate = useCallback(
    (page: PageId, caseId?: string) => {
      setUrlState(caseId !== undefined ? { page, caseId } : { page });
    },
    [setUrlState],
  );

  const toggleTheme = () => {
    setUrlState({ theme: urlState.theme === 'audit' ? 'blueprint' : 'audit' });
  };

  const renderActivePage = () => {
    if (!bundle) return null;
    switch (urlState.page) {
      case 'briefing':
        return <MorningBriefingPage data={bundle} onNavigate={handleNavigate} />;
      case 'agents':
        return <AgentActivityPage data={bundle} />;
      case 'evidence':
        return (
          <RepairEvidencePage
            data={bundle}
            selectedCaseId={urlState.caseId || bundle.dashboard.repairExplorer.selectedCaseId || ''}
            onSelectCase={caseId => setUrlState({ caseId })}
          />
        );
      case 'recovery':
        return <RecoveryTimelinePage data={bundle} />;
      case 'queue':
        return (
          <ReviewQueuePage
            data={bundle}
            activeBucket={urlState.queue}
            onChangeBucket={queue => setUrlState({ queue })}
            onInspectCase={handleNavigate}
          />
        );
    }
  };

  return (
    <MotionConfig reducedMotion="user">
      <Tooltip.Provider delayDuration={250}>
        <div className="sn-shell min-h-screen flex flex-col">
          {/* Precision Top Navigation & Bespoke 20px Logo Lockup */}
          <header className="border-b sn-rule bg-[var(--sn-surface)]">
            <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-8">
              <div className="flex items-center gap-3">
                <SafetyNetLogo size={20} />
                <div className="flex flex-wrap items-baseline gap-2.5">
                  <h1 className="text-base font-bold tracking-tight uppercase">SAFETY NET</h1>
                  <span className="sn-micro text-[var(--sn-muted)]">NIGHT DESK // AUDIT</span>
                </div>
                <span role="status" className="sn-mono hidden border-l sn-rule pl-3 text-[11px] text-[var(--sn-muted)] lg:inline">
                  {statusMessage}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {bundle ? <StatusStamp status="PENDING" label={bundle.manifest.mode.toUpperCase()} /> : null}

                <label htmlFor="shift-selector" className="sr-only">
                  Select sealed shift
                </label>
                <select
                  id="shift-selector"
                  value={activeShiftId}
                  onChange={event => setUrlState({ shift: event.target.value, caseId: '' })}
                  disabled={!shifts || shifts.shifts.length === 0}
                  className="sn-mono border sn-rule bg-[var(--sn-surface-2)] px-2.5 py-1.5 text-xs font-semibold max-w-[240px]"
                >
                  {!shifts || shifts.shifts.length === 0 ? (
                    <option value="">No sealed shifts</option>
                  ) : (
                    shifts.shifts.map(item => (
                      <option key={item.manifest.shiftId} value={item.manifest.shiftId}>
                        {item.manifest.mode} · {item.manifest.shiftId}
                      </option>
                    ))
                  )}
                </select>

                <Tooltip.Root>
                  <Tooltip.Trigger asChild>
                    <button
                      type="button"
                      onClick={() => setRefreshTick(prev => prev + 1)}
                      aria-label="Reload sealed evidence"
                      className="sn-micro inline-flex items-center gap-1.5 border sn-rule bg-[var(--sn-surface)] px-2.5 py-1.5 cursor-pointer hover:border-[var(--sn-vermilion)] hover:text-[var(--sn-vermilion)]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="hidden sm:inline">Reload</span>
                    </button>
                  </Tooltip.Trigger>
                  <Tooltip.Portal>
                    <Tooltip.Content className="blueprint-plate sn-mono px-2 py-1 text-[11px]" sideOffset={5}>
                      Re-read sealed bundle from loopback API
                    </Tooltip.Content>
                  </Tooltip.Portal>
                </Tooltip.Root>

                <button
                  type="button"
                  onClick={toggleTheme}
                  aria-pressed={urlState.theme === 'blueprint'}
                  className="sn-micro inline-flex items-center gap-1.5 border sn-rule bg-[var(--sn-surface)] px-2.5 py-1.5 cursor-pointer hover:border-[var(--sn-vermilion)] hover:text-[var(--sn-vermilion)]"
                >
                  {urlState.theme === 'audit' ? (
                    <>
                      <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Blueprint</span>
                    </>
                  ) : (
                    <>
                      <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Audit Light</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* 5-Page Architectural Nav Bar with Shared layoutId Sliding Indicator */}
            <nav
              aria-label="Safety Net dashboard views"
              className="border-t sn-rule bg-[var(--sn-surface-2)]"
            >
              <div
                role="tablist"
                aria-label="Dashboard pages"
                className="mx-auto flex max-w-[1440px] overflow-x-auto px-4 md:px-8"
              >
                {navItems.map(item => {
                  const Icon = item.icon;
                  const active = urlState.page === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setUrlState({ page: item.id })}
                      className={`relative shrink-0 sn-micro inline-flex items-center gap-2 border-r sn-rule first:border-l px-4 py-3 cursor-pointer transition-colors ${
                        active ? 'text-[var(--sn-ink)]' : 'text-[var(--sn-muted)] hover:text-[var(--sn-ink)]'
                      }`}
                    >
                      <span className={active ? 'text-[var(--sn-vermilion)]' : 'opacity-60'}>{item.code}</span>
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{item.label}</span>
                      {active ? (
                        <motion.span
                          layoutId="nav-active-bar"
                          transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
                          aria-hidden="true"
                          className="absolute inset-x-0 bottom-0 h-[2px] bg-[var(--sn-vermilion)]"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </nav>
          </header>

          <main id="evidence" tabIndex={-1} className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 md:px-8">
            {errorMessage ? (
              <section className="border-l-4 border-l-[var(--sn-vermilion)] border-y border-r sn-rule p-5" role="alert">
                <div className="sn-micro text-[var(--sn-vermilion)]">READ-ONLY EVIDENCE ERROR</div>
                <p className="mt-1.5 text-sm font-medium">{errorMessage}</p>
                <p className="sn-mono mt-2 text-xs text-[var(--sn-muted)]">
                  Verify that the loopback Safety Net server is running and serving valid sealed shift bundles.
                </p>
              </section>
            ) : !shifts ? (
              <section className="border-t sn-rule py-6">
                <p className="sn-micro text-[var(--sn-muted)]">LOADING SEALED SHIFT CATALOG…</p>
              </section>
            ) : shifts.total === 0 ? (
              <section className="border-t-2 sn-rule-strong py-6">
                <div className="sn-micro text-[var(--sn-vermilion)]">EMPTY SEALED CATALOG</div>
                <h2 className="mt-2 text-2xl font-bold tracking-tight">No sealed shifts found</h2>
                <p className="mt-2 max-w-2xl text-xs leading-relaxed text-[var(--sn-muted)]">
                  This dashboard displays only verified, sealed shift bundles from the local state directory and never invents demo data.
                  Run a local control shift or drill to generate a sealed shift bundle.
                </p>
              </section>
            ) : !bundle ? (
              <section className="border-t sn-rule py-6">
                <p className="sn-micro text-[var(--sn-muted)]">LOADING SEALED SHIFT EVIDENCE…</p>
              </section>
            ) : (
              <AnimatePresence mode="wait">
                <motion.div
                  key={`${bundle.manifest.shiftId}-${urlState.page}`}
                  initial={reduced ? { opacity: 1 } : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduced ? { opacity: 1 } : { opacity: 0, y: -4 }}
                  transition={reduced ? { duration: 0 } : FAST_TRANSITION}
                >
                  {renderActivePage()}
                </motion.div>
              </AnimatePresence>
            )}
          </main>

          <footer className="border-t sn-rule bg-[var(--sn-surface-2)]">
            <div className="sn-mono mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[11px] text-[var(--sn-muted)] md:px-8">
              <span>SAFETY NET // COVER FIRST, THEN FIX · LOOPBACK READ-ONLY</span>
              <span>ZERO REMOTE RESOURCES · PUBLIC RECEIPTS ONLY · NO LIVE PERMITS ISSUED</span>
            </div>
          </footer>
        </div>
      </Tooltip.Provider>
    </MotionConfig>
  );
}
