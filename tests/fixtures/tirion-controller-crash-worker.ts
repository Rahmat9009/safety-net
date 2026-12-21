import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ModelBudgetStore } from '../../packages/orchestration/src/budget-store.js';
import { createControllerTirionDriver } from '../../packages/orchestration/src/tirion-controller-adapter.js';

async function main() {
  const [directory, root] = process.argv.slice(2);
  if (!directory || !root) throw new Error('Expected fixture directory and workspace');
  const budgetStore = new ModelBudgetStore(join(directory, 'budget.sqlite'));
  try {
    const driver = createControllerTirionDriver({ shiftId: 'shift', caseId: 'case', revision: 'rev', role: 'Net Builder',
      attemptId: 'attempt-1', stateDir: join(directory, 'state'), budgetStore, launch: async staged => {
        await writeFile(join(staged.root, staged.testPath), 'unaccepted partial worker output');
        console.log('IN_WRITER');
        await new Promise(resolve => setTimeout(resolve, 30_000));
        throw new Error('Fixture should have been killed');
      } });
    await driver({ root, testPath: 'source.test.ts', prompt: 'Edit only the test.', timeoutMs: 15_000 });
  } finally { budgetStore.close(); }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
