import { readFileSync, writeFileSync } from 'node:fs';
import { GatekeeperStore } from '../../packages/orchestration/src/gatekeeper-store.js';
import { fixture, h1Candidate, review, type PlatformState } from './gatekeeper-platform.js';

const [mode, dbPath, remotePath] = process.argv.slice(2);
if (!mode || !dbPath || !remotePath) throw new Error('INVALID_FIXTURE_ARGUMENTS');
const state = JSON.parse(readFileSync(remotePath, 'utf8')) as PlatformState;
const store = new GatekeeperStore(dbPath);
const f = fixture(store, state, { persist: () => writeFileSync(remotePath, JSON.stringify(state)),
  step: async name => {
    if (name !== mode) return;
    if (name === 'task' && store.current(h1Candidate.caseId)?.value.scan?.scanner.ceTaskId !== 'ce-h1') {
      throw new Error('NO_DURABLE_CE_TASK');
    }
    console.log(`CRASH_POINT:${name}`);
    await new Promise<void>(resolve => setTimeout(resolve, 60_000));
  },
});
try {
  const result = mode === 'task' || mode === 'reconcile'
    ? await f.gatekeeper.reconcile(h1Candidate.caseId, { once: true })
    : await f.gatekeeper.publish(h1Candidate, 'Local fixture', review);
  console.log(JSON.stringify(result));
} finally { store.close(); }
