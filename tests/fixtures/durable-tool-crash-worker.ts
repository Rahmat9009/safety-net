import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DurableToolJournal } from '../../packages/orchestration/src/durable-tool-journal.js';

async function main() {
  const [mode, scenario, db, directory] = process.argv.slice(2);
  if ((mode !== 'start' && mode !== 'resume') || (scenario !== 'writer' && scenario !== 'external') || !db || !directory) {
    throw new Error('Expected start/resume, writer/external, database path and fixture directory');
  }
  const journal = await DurableToolJournal.open(db);
  const events = join(directory, 'effects.jsonl');
  const staged = join(directory, 'staged-writer.txt');
  const remote = join(directory, 'remote.jsonl');
  const effectKey = `fixture-${scenario}`;
  const payload = 'expected fixture payload';
  const append = (file: string, value: object) => appendFileSync(file, `${JSON.stringify(value)}\n`, { flush: true });
  const loadRemote = () => existsSync(remote) ? readFileSync(remote, 'utf8').trim().split('\n').map(line =>
    JSON.parse(line) as { remoteId: string; effectKey: string; payload: string }) : [];

  try {
    const result = await journal.executeDurableStep({
      taskId: 'fixture-task', epochId: 'epoch-1', stepId: scenario, stepKind: 'activity', idempotencyKey: effectKey,
      input: { payload },
      execute: async () => {
        append(events, { action: 'launch', pid: process.pid });
        if (scenario === 'writer') writeFileSync(staged, 'unverified partial edit', { flush: true });
        else append(remote, { remoteId: `fixture-remote-${loadRemote().length + 1}`, effectKey, payload });
        if (mode === 'resume') throw new Error('Uncertain work was dispatched again');
        console.log('KILL_BOUNDARY');
        await new Promise(resolve => setTimeout(resolve, 60_000));
        throw new Error('Parent did not SIGKILL at the intended boundary');
      },
      reconcileUncertain: record => {
        if (record.status !== 'running') throw new Error('Expected a persisted running intent');
        append(events, { action: 'reconcile', pid: process.pid, stepId: record.stepId, attempts: record.attempts });
        if (scenario === 'writer') {
          if (!existsSync(staged)) throw new Error('Missing staged writer evidence');
          return { outcome: 'hold', reason: 'PARTIAL_WRITER_REQUIRES_REVIEW' };
        }
        const matches = loadRemote().filter(entry => entry.effectKey === effectKey && entry.payload === payload);
        if (matches.length !== 1 || !matches[0]) return { outcome: 'hold', reason: 'AMBIGUOUS_REMOTE_STATE' };
        return { outcome: 'recovered', result: { remoteId: matches[0].remoteId } };
      },
    });
    console.log(JSON.stringify(result));
  } finally { journal.close(); }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
