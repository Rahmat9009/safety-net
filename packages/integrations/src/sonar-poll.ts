import { type Clock, RemoteError, systemClock } from './http.js';
import type { ScannerTask, SonarGate, SonarPort } from './sonar.js';

export const SONAR_POLL_LIMIT_MS = 15 * 60_000;
const INITIAL_DELAY_MS = 5000;
const MAX_DELAY_MS = 60_000;

export type SonarPollResult = { status: 'PENDING' | 'CANCELED' | 'FAILED' | 'MISSING' } |
  { status: 'COMPUTED'; analysisId: string; gate: SonarGate };

function jitter(delay: number, clock: Clock) {
  return Math.min(MAX_DELAY_MS, Math.round(delay * (0.8 + 0.4 * clock.random())));
}

async function wait(ms: number, deadline: number, clock: Clock) {
  if (clock.now() + ms >= deadline) throw new RemoteError('POLL_TIMEOUT');
  await clock.sleep(ms);
}

async function read<T>(operation: (remaining: number) => Promise<T>, deadline: number, clock: Clock, budget: { retries: number }) {
  for (;;) {
    try {
      const remaining = deadline - clock.now();
      if (remaining <= 0) throw new RemoteError('POLL_TIMEOUT');
      const result = await operation(Math.min(30_000, remaining));
      if (clock.now() >= deadline) throw new RemoteError('POLL_TIMEOUT');
      return result;
    } catch (error) {
      if (!(error instanceof RemoteError) || !['TRANSIENT', 'RATE_LIMITED'].includes(error.reason) || budget.retries >= 3) throw error;
      await wait(Math.max(error.retryAfterMs ?? 0, jitter(INITIAL_DELAY_MS * 2 ** budget.retries++, clock)), deadline, clock);
    }
  }
}

/** A restart uses the same task and original deadline, not a fresh 15-minute budget. */
export async function pollSonar(sonar: SonarPort, scanner: ScannerTask, options: {
  deadline: number; clock?: Clock; once?: boolean; probeOnExpiry?: boolean; shiftDeadline?: number;
}): Promise<SonarPollResult> {
  const clock = options.clock ?? systemClock;
  const deadline = Math.min(options.deadline, clock.now() + SONAR_POLL_LIMIT_MS, options.shiftDeadline ?? Infinity);
  const probe = options.probeOnExpiry && clock.now() >= options.deadline;
  const timeout = () => {
    const remaining = (options.shiftDeadline ?? Infinity) - clock.now();
    if (remaining <= 0) throw new RemoteError('POLL_TIMEOUT');
    return Math.min(30_000, Math.max(1, remaining));
  };
  const probeRead = async <T>(operation: (ms: number) => Promise<T>) => {
    const result = await operation(timeout());
    timeout(); // Do not accept a result arriving after the shift cutoff.
    return result;
  };
  let delay = INITIAL_DELAY_MS;
  try {
    for (;;) {
      const budget = { retries: 0 };
      const task = probe ? await probeRead(ms => sonar.readTask(scanner, ms)) : await read(ms => sonar.readTask(scanner, ms), deadline, clock, budget);
      if (task.id !== scanner.ceTaskId || task.componentKey !== scanner.projectKey) throw new RemoteError('INVALID_RESPONSE');
      if (task.status === 'FAILED' || task.status === 'CANCELED') return { status: task.status };
      if (task.status === 'SUCCESS') {
        const analysisId = task.analysisId;
        if (!analysisId) return { status: 'MISSING' };
        const gate = probe ? await probeRead(ms => sonar.qualityGate(analysisId, ms)) : await read(ms => sonar.qualityGate(analysisId, ms), deadline, clock, budget);
        return { status: 'COMPUTED', analysisId, gate };
      }
      if (probe) throw new RemoteError('POLL_TIMEOUT');
      if (options.once) return { status: 'PENDING' };
      await wait(jitter(delay, clock), deadline, clock);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    }
  } catch (error) {
    if (error instanceof RemoteError && error.reason === 'MISSING') return { status: 'MISSING' };
    throw error;
  }
}
