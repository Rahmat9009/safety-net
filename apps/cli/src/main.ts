import { runCli } from './index.js';
import { createDateFnsLivePorts } from './live-date-fns.js';

const args = process.argv.slice(2);
const interrupt = new AbortController();
process.once('SIGINT', () => {
  interrupt.abort();
  // The shift/adapter may be in native code. The durable owner and existing lease rules handle hard interruption.
  if (!args.includes('serve') && !args.includes('drill')) process.exit(130);
});
process.exitCode = await runCli(args, {
  write: text => { process.stdout.write(text); }, signal: interrupt.signal, live: createDateFnsLivePorts(),
});
