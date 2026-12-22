import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MutationBatchStore, runStrykerBatches } from '../../packages/mutation/src/index.js';

const [root, mode] = process.argv.slice(2);
if (!root || !mode) throw new Error('INVALID_FIXTURE_ARGUMENTS');
const store = new MutationBatchStore(join(root, 'mutations.sqlite'));
try {
  const reports = await runStrykerBatches(store, ['one', 'two'].map(batchId => ({
    caseId: 'boundary', batchId, inputDigest: (batchId === 'one' ? 'a' : 'b').repeat(64),
    async prepare(attempt) {
      const scratch = join(root, `${batchId}-${attempt}`);
      await mkdir(scratch);
      const jsonReportPath = join(scratch, 'report.json');
      return { harnessDir: scratch, configPath: join(scratch, 'stryker.conf.json'), jsonReportPath, async exec() {
        await appendFile(join(root, 'executions'), `${batchId}:${attempt}\n`);
        if (mode === 'interrupt' && batchId === 'two') {
          await writeFile(jsonReportPath, '{"partial":');
          console.log('BATCH_TWO_IN_FLIGHT');
          await new Promise<void>(done => setTimeout(done, 60_000));
        }
        await writeFile(jsonReportPath, JSON.stringify({ schemaVersion: '1.0', files: { [`${batchId}.ts`]: {
          language: 'typescript', source: '1', mutants: [{ id: '1', mutatorName: 'NumberLiteral', replacement: '2',
            status: 'Survived', location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }],
        } } }));
        return { stdout: '', stderr: '' };
      } };
    },
  })));
  console.log(JSON.stringify(reports.map(report => ({ files: Object.keys(report.files), count: report.counts.total }))));
} finally { store.close(); }
