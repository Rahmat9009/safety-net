import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { distanceLabel } from '../../../fixtures/boundary/boundary.js';
import { digestText, type CaseControllerOptions, type PublicationControllerOptions } from '@safety-net/orchestration';
import type { SealedShift } from '@safety-net/server';
import { mapSonarIssuesToFindings } from '@safety-net/targets';
import { z } from 'zod';
import { CliError, type Settings } from './options.js';

export type CaseOptions = Omit<CaseControllerOptions, 'caseId' | 'shiftId' | 'dbPath' | 'budget' | 'now'>;
export interface PreparedTarget {
  targetRepo: string;
  targetRevision: string;
  /** Only set by a host which has no paid provider or fallback. */
  paidSpendUsdCents?: 0;
  cases: readonly { key: string; options: CaseOptions; publicationFor?(caseId: string): CaseOptions['publication'] }[];
}
export type Inventory = Awaited<ReturnType<typeof inventory>>;
export interface ReadinessCheck { name: string; ready: boolean; detail: string }
/** Only the trusted host may supply these in-process ports. Configuration and target files cannot load code. */
export interface LivePorts {
  doctor(settings: Settings): Promise<{ ready: boolean; checks?: readonly ReadinessCheck[] }>;
  inventory?(settings: Settings): Promise<Inventory>;
  prepare(input: { settings: Settings; dbPath: string; deadline: number;
    isExcluded?(repo: string, issue: string): boolean }): Promise<PreparedTarget>;
  publication?(input: { settings: Settings; caseId: string; dbPath: string }): PublicationControllerOptions;
  /** Check actual unattended activity, live acceptance, CI/Sonar, and owner-approved submission evidence. */
  verifySubmission?(input: { settings: Settings; evidence: SealedShift }): Promise<{ unmet: readonly string[] }>;
}

const sourcePath = 'fixtures/boundary/boundary.ts';
const testPath = 'fixtures/boundary/boundary.test.ts';
const fixtureIssue = 'local-boundary-control';
const unavailable = async (): Promise<never> => { throw new CliError(5, 'UNAUTHORIZED_FIXTURE_STAGE'); };

export async function fixtureTarget(cwd: string, stateDir: string, deadline: number): Promise<PreparedTarget> {
  const [source, tests] = await Promise.all([sourcePath, testPath].map(path => readFile(join(cwd, path), 'utf8')));
  if (!source || !tests || distanceLabel(3) !== 'short' || distanceLabel(5) !== 'long') throw new CliError(5, 'FIXTURE_CONTROL_FAILED');
  const targetRevision = digestText(JSON.stringify([source, tests]));
  const decision = 'seconds < 5';
  const start = source.indexOf(decision);
  if (start < 0) throw new CliError(5, 'FIXTURE_CONTROL_CHANGED');
  const options: CaseOptions = { executionMode: 'fixture', revision: targetRevision, deadline,
    model: { provider: { id: 'fixture-disabled', supports: ['text'], generate: unavailable } },
    // This lean control checks the boundary and exercises real queue/Omega recovery; it is not mutation or writer proof.
    inventory: { issues: [{ issueKey: fixtureIssue, filePath: sourcePath, baselineSha: targetRevision, symbol: 'distanceLabel',
      start, end: start + decision.length, sourceHash: digestText(source), rule: 'fixture:boundary', message: 'Synthetic control' }],
    scopeFor: () => undefined },
    netBuilders: { files: { [sourcePath]: source, [testPath]: tests }, pinnedSha: targetRevision, allowedGenerators: [], history: unavailable,
      freeze: unavailable, verify: unavailable, challenge: unavailable },
    debtSurgeons: { publicContract: 'Distance label changes at five seconds', environment: { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'local-fixture' },
      historyProbes: [], requiredHistory: [], publicProbes: [], mappedFaults: [], engineering: unavailable, mapped: unavailable,
      shrinkVersion: 'not-run', batchTimeoutMs: 1000 },
    writers: { stateDir, netBuilder: { fixtureDriver: () => unavailable }, fixer: { fixtureDriver: () => unavailable } },
  };
  return { targetRepo: 'local-fixture/boundary', targetRevision, cases: [{ key: fixtureIssue, options }] };
}

const scan = z.strictObject({ schemaVersion: z.literal(1), revision: z.string(), analysisId: z.string().min(1),
  issues: z.array(z.object({ key: z.string(), rule: z.string(), component: z.string(), project: z.string(), message: z.string().optional(),
    textRange: z.object({ startLine: z.int().positive(), endLine: z.int().positive(), startOffset: z.int().nonnegative(), endOffset: z.int().nonnegative() }) })) });

export async function readPinnedInventory(source: { snapshot?: string | undefined; targetRevision: string }) {
  if (!source.snapshot) throw new CliError(3, 'PINNED_DATE_FNS_INVENTORY_REQUIRED');
  const raw = await readFile(source.snapshot, 'utf8').catch(() => { throw new CliError(3, 'PINNED_DATE_FNS_INVENTORY_REQUIRED'); });
  const stored = scan.parse(JSON.parse(raw));
  if (stored.revision !== source.targetRevision || new Set(stored.issues.map(issue => issue.key)).size !== stored.issues.length) {
    throw new CliError(5, 'INVENTORY_BINDING_MISMATCH');
  }
  return stored;
}

export function compareIssues(a: string, b: string) { return a < b ? -1 : Number(a > b); }

export async function inventory(settings: Settings, cwd: string, live?: LivePorts): Promise<{
  schemaVersion: number; target: Settings['target']; revision: string; analysisId?: string;
  candidates: { issueKey: string; filePath: string; symbol: string; rule: string }[];
  exclusions: { issueKey: string; reason: string }[];
}> {
  if (settings.target === 'boundary') {
    if (settings.mode === 'live') throw new CliError(5, 'LIVE_FIXTURE_FORBIDDEN');
    const fixture = await fixtureTarget(cwd, settings.stateDir, 1);
    return { schemaVersion: 1, target: settings.target, revision: fixture.targetRevision, candidates: [],
      exclusions: [{ issueKey: fixtureIssue, reason: 'SYNTHETIC_CONTROL_ONLY' }] };
  }
  if (settings.mode === 'live') {
    if (!live?.inventory) throw new CliError(3, 'AUTHORIZED_LIVE_ADAPTER_REQUIRED');
    return live.inventory(settings);
  }
  const source = settings.dateFns;
  if (!source) throw new CliError(3, 'PINNED_DATE_FNS_INVENTORY_REQUIRED');
  const stored = await readPinnedInventory(source);
  const issues = stored.issues.filter(issue => !settings.issueKeys.length || settings.issueKeys.includes(issue.key));
  const mapped = mapSonarIssuesToFindings({ repoDir: source.repoDir, targetRevision: source.targetRevision, issues });
  const keys = new Set(mapped.map(finding => finding.issueKey));
  return { schemaVersion: 1, target: settings.target, revision: stored.revision, analysisId: stored.analysisId,
    // A mapped location alone is not approval to repair it or allocate a writer.
    candidates: mapped.map(({ issueKey, filePath, symbol, rule }) => ({ issueKey, filePath, symbol, rule }))
      .sort((a, b) => a.issueKey.localeCompare(b.issueKey)),
    exclusions: issues.map(({ key }) => ({ issueKey: key, reason: keys.has(key) ? 'OWNER_SCOPE_REQUIRED' : 'UNMAPPED_FINDING' }))
      .sort((a, b) => a.issueKey.localeCompare(b.issueKey)) };
}
