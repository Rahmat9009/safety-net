// One controller process is the shift's compute owner. Stryker and supervised model calls
// share the same lane even when the process has multiple cases in flight.
let tail = Promise.resolve();

export async function runCaseComputeExclusive<T>(run: () => Promise<T>): Promise<T> {
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await run(); }
  finally { release(); }
}
