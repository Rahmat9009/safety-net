import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { shiftModelBudgetSchema } from '@safety-net/orchestration';
import { isPublicId } from '@safety-net/server';
import { z } from 'zod';

export const commands = {
  doctor: ['target'], discover: ['target', 'issue'], plan: ['target', 'issue', 'hours', 'max-cases', 'duration-minutes'],
  run: ['target', 'issue', 'max-cases', 'duration-minutes', 'shift-id', 'fixture'], status: ['run'], resume: ['run', 'target', 'issue'],
  replay: ['case', 'verify'], drill: ['scenario', 'shift-id'], reconcile: ['case', 'target'], report: ['run'], serve: ['run', 'host', 'port'],
  verify: ['run', 'level'], investigate: ['run', 'case'],
} as const;
export type Command = keyof typeof commands;
export type ExitCode = 0 | 2 | 3 | 4 | 5 | 130;
export class CliError extends Error {
  constructor(readonly exitCode: Exclude<ExitCode, 0>, readonly code: string) { super(code); this.name = 'CliError'; }
}
const failUsage = () => new CliError(2, 'INVALID_ARGUMENTS');
const common = ['config', 'mode', 'help', 'json'] as const;
const stringOptions = ['config', 'mode', 'target', 'hours', 'max-cases', 'duration-minutes', 'shift-id', 'fixture', 'run', 'case',
  'scenario', 'host', 'port', 'level'] as const;
const booleanOptions = ['help', 'json', 'verify'] as const;
export function argumentsFor(args: readonly string[]) {
  try {
    const options: Record<string, { type: 'string' | 'boolean'; multiple?: true }> = { issue: { type: 'string', multiple: true },
      ...Object.fromEntries(stringOptions.map(name => [name, { type: 'string' }] as const)),
      ...Object.fromEntries(booleanOptions.map(name => [name, { type: 'boolean' }] as const)) };
    const { values, positionals, tokens } = parseArgs({ args: [...args], options, allowPositionals: true, tokens: true });
    const [name] = positionals;
    if (positionals.length > 1 || (name !== undefined && !Object.hasOwn(commands, name))) throw failUsage();
    const command = name as Command | undefined;
    const allowed = new Set<string>([...common, ...(command === undefined ? [] : commands[command])]);
    const seen = new Set<string>();
    for (const token of tokens) if (token.kind === 'option') {
      if (!allowed.has(token.name) || (token.name !== 'issue' && seen.has(token.name))) throw failUsage();
      seen.add(token.name);
    }
    return { command, get: (key: (typeof stringOptions)[number]) => {
      const value = values[key];
      return typeof value === 'string' ? value : undefined;
    }, issues: Array.isArray(values['issue']) ? values['issue'] as string[] : [], has: (key: (typeof booleanOptions)[number]) => values[key] === true };
  } catch { throw failUsage(); }
}
export type Arguments = ReturnType<typeof argumentsFor>;
const mode = z.enum(['local', 'drill', 'live']);
const target = z.enum(['boundary', 'date-fns']);
const short = z.string().trim().min(1).max(1024);
const host = z.enum(['127.0.0.1', '::1']);
const maxCases = z.int().min(1).max(100);
const duration = z.int().min(1).max(24 * 60);
const port = z.int().min(0).max(65_535);
export const issueKey = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
const issueKeys = z.array(issueKey).max(1000);
const schema = z.strictObject({ schemaVersion: z.literal(1), mode: mode.optional(), target: target.optional(), stateDir: short.optional(),
  maxCases: maxCases.optional(), durationMinutes: duration.optional(), host: host.optional(), port: port.optional(), excludeIssueKeys: issueKeys.optional(),
  budget: shiftModelBudgetSchema.optional(),
  dateFns: z.strictObject({ repoDir: short, targetRevision: z.string().regex(/^[a-f0-9]{40}$/u), snapshot: short.optional(),
    issueKeys: issueKeys.optional(), excludeIssueKeys: issueKeys.optional(), ollamaBaseUrl: short.optional(), tirionBin: short.optional(), harnessDir: short.optional(),
    calibration: short.optional(), publication: z.strictObject({ enabled: z.boolean(), workflowId: z.int().positive().optional() }).optional(),
  }).optional() });

function setting<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw failUsage();
  return result.data;
}
const numeric = (raw: string | undefined) => raw === undefined ? undefined : /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
export function publicId(value: string | undefined) {
  if (!value || !isPublicId(value) || /^followups$/iu.test(value)) throw failUsage();
  return value;
}

export async function loadSettings(args: Arguments, cwd: string, env: NodeJS.ProcessEnv) {
  const configPath = args.get('config');
  let input: unknown = { schemaVersion: 1 };
  try { input = JSON.parse(await readFile(resolve(cwd, configPath ?? 'safety-net.local.json'), 'utf8')); }
  catch (error) {
    if (configPath !== undefined || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw new CliError(error instanceof SyntaxError ? 2 : 3, error instanceof SyntaxError ? 'INVALID_CONFIG' : 'CONFIG_UNAVAILABLE');
    }
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new CliError(2, 'INVALID_CONFIG');
  const file = parsed.data;
  if (args.get('hours') !== undefined && args.get('duration-minutes') !== undefined) throw failUsage();
  const hours = numeric(args.get('hours'));
  const chosenMode = setting(mode, args.get('mode') ?? file.mode ?? env['SAFETY_NET_MODE'] ?? 'local');
  const chosenTarget = setting(target, args.get('target') ?? file.target ?? (chosenMode === 'live' ? 'date-fns' : 'boundary'));
  if (args.issues.length && chosenTarget !== 'date-fns' && !(args.command === 'resume' && !args.get('target'))) throw failUsage();
  const dateFns = file.dateFns;
  const path = (value: string) => resolve(cwd, value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : value);
  const selectedIssues = [...new Set(args.issues.length ? setting(issueKeys, args.issues) : dateFns?.issueKeys)];
  return { mode: chosenMode, target: chosenTarget, issueKeys: selectedIssues, budget: file.budget,
    excludeIssueKeys: [...new Set([...(file.excludeIssueKeys ?? []), ...(dateFns?.excludeIssueKeys ?? [])])],
    stateDir: resolve(cwd, setting(short, file.stateDir ?? env['SAFETY_NET_STATE_DIR'] ?? '.safetynet')),
    maxCases: setting(maxCases, numeric(args.get('max-cases')) ?? file.maxCases ?? 1),
    durationMinutes: setting(duration, hours === undefined ? numeric(args.get('duration-minutes')) ?? file.durationMinutes ?? 7 * 60 : hours * 60),
    host: setting(host, args.get('host') ?? file.host ?? '127.0.0.1'), port: setting(port, numeric(args.get('port')) ?? file.port ?? 4317),
    dateFns: dateFns && { ...dateFns, repoDir: path(dateFns.repoDir), snapshot: dateFns.snapshot && path(dateFns.snapshot),
      calibration: dateFns.calibration && path(dateFns.calibration),
      ollamaBaseUrl: dateFns.ollamaBaseUrl ?? env['OLLAMA_BASE_URL'],
      tirionBin: path(dateFns.tirionBin ?? env['TIRION_BIN'] ?? '~/.local/bin/tirion'),
      harnessDir: path(dateFns.harnessDir ?? '~/.cache/safety-net/stryker-vitest1') } };
}
export type Settings = Awaited<ReturnType<typeof loadSettings>>;

export function help(command?: Command): string {
  if (command) return `Usage: sn ${command} [${[...commands[command], ...common].map(name => name === 'issue' ? '--issue <key> (repeatable)' : `--${name}`).join(' | ')}]`;
  return `Safety Net · local-first shift evidence\nUsage: sn <command> [--config <file>] [--mode local|drill|live] [--json]\nCommands: ${Object.keys(commands).join(', ')}\nUse sn <command> --help for its options.`;
}
