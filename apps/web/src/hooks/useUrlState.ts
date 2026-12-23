import { useCallback, useEffect, useState } from 'react';
import type { PageId, QueueBucket, ThemeId } from '../types/api';

const validPages: readonly PageId[] = ['briefing', 'agents', 'evidence', 'recovery', 'queue'];
const validThemes: readonly ThemeId[] = ['audit', 'blueprint'];
const validQueues: readonly QueueBucket[] = ['all', 'ready', 'confirmed', 'awaiting', 'judgment', 'held', 'infra'];

export interface DashboardUrlState {
  readonly page: PageId;
  readonly shift: string;
  readonly caseId: string;
  readonly theme: ThemeId;
  readonly queue: QueueBucket;
}

function readStoredTheme(): ThemeId {
  try {
    const saved = window.localStorage.getItem('safety-net-theme');
    return validThemes.includes(saved as ThemeId) ? (saved as ThemeId) : 'audit';
  } catch {
    return 'audit';
  }
}

function parseUrlState(): DashboardUrlState {
  const params = new URLSearchParams(window.location.search);
  const rawPage = params.get('page');
  const rawTheme = params.get('theme');
  const rawQueue = params.get('queue');
  return {
    page: validPages.includes(rawPage as PageId) ? (rawPage as PageId) : 'briefing',
    shift: params.get('shift') ?? '',
    caseId: params.get('case') ?? '',
    theme: validThemes.includes(rawTheme as ThemeId) ? (rawTheme as ThemeId) : readStoredTheme(),
    queue: validQueues.includes(rawQueue as QueueBucket) ? (rawQueue as QueueBucket) : 'all',
  };
}

function writeUrl(next: DashboardUrlState): void {
  const params = new URLSearchParams();
  if (next.shift) params.set('shift', next.shift);
  if (next.page !== 'briefing') params.set('page', next.page);
  if (next.caseId) params.set('case', next.caseId);
  if (next.theme !== 'audit') params.set('theme', next.theme);
  if (next.queue !== 'all') params.set('queue', next.queue);
  const query = params.toString();
  const target = query ? `${window.location.pathname}?${query}` : window.location.pathname;
  window.history.replaceState(null, '', target);
}

export function useUrlState() {
  const [urlState, setUrlState] = useState<DashboardUrlState>(() => parseUrlState());

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', urlState.theme);
    try {
      window.localStorage.setItem('safety-net-theme', urlState.theme);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }, [urlState.theme]);

  useEffect(() => {
    const onPopState = () => setUrlState(parseUrlState());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const update = useCallback((patch: Partial<DashboardUrlState>) => {
    setUrlState(prev => {
      const next: DashboardUrlState = { ...prev, ...patch };
      writeUrl(next);
      return next;
    });
  }, []);

  return [urlState, update] as const;
}
