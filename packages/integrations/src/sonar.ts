import { z } from 'zod';
import { type Clock, gitSha, JsonApi, opaqueId, positiveInt, RemoteError } from './http.js';

export const DEFAULT_SONAR_HOST = 'https://sonarcloud.io';
const SONAR_HOSTS = new Set([DEFAULT_SONAR_HOST, 'https://sonarqube.us']);
export const projectKeySchema = z.string().regex(/^[a-zA-Z0-9_.:-]{1,400}$/);
const ruleSchema = z.string().regex(/^[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+$/);
const paging = z.object({ pageIndex: positiveInt, pageSize: positiveInt.max(500), total: z.number().int().nonnegative() });
const issue = z.object({ key: opaqueId, project: projectKeySchema, rule: ruleSchema,
  component: z.string().min(1).max(1024), status: z.string().optional(), issueStatus: z.string().optional(),
  resolution: z.string().nullish(), line: positiveInt.optional(),
  message: z.string().optional(),
  textRange: z.object({ startLine: positiveInt, endLine: positiveInt,
    startOffset: z.int().nonnegative().optional(), endOffset: z.int().nonnegative().optional() }).optional(),
}).refine(value => value.status !== undefined || value.issueStatus !== undefined);
const task = z.object({ id: opaqueId, componentKey: projectKeySchema.optional(), analysisId: opaqueId.nullish(),
  status: z.enum(['PENDING', 'IN_PROGRESS', 'SUCCESS', 'FAILED', 'CANCELED']) });
const condition = z.object({ metricKey: z.string().regex(/^[a-zA-Z0-9_]{1,120}$/),
  status: z.enum(['OK', 'ERROR', 'NONE', 'WARN']), comparator: z.enum(['GT', 'LT', 'EQ', 'NE']).optional(),
  actualValue: z.string().max(100).optional(), errorThreshold: z.string().max(100).optional() });
export const sonarGateSchema = z.object({ status: z.enum(['OK', 'ERROR', 'NONE', 'WARN']), conditions: z.array(condition) });
const analysis = z.object({ key: opaqueId, revision: gitSha.nullish() });

export type SonarIssue = z.infer<typeof issue>;
export type SonarTask = z.infer<typeof task>;
export type SonarGate = z.infer<typeof sonarGateSchema>;
export type SonarAnalysis = z.infer<typeof analysis>;

export const scannerTaskSchema = z.strictObject({ projectKey: projectKeySchema, ceTaskId: opaqueId,
  serverUrl: z.enum([DEFAULT_SONAR_HOST, 'https://sonarqube.us']) });
export type ScannerTask = z.infer<typeof scannerTaskSchema>;
function approvedHost(raw: string) {
  const origin = raw.replace(/\/$/, '');
  if (!SONAR_HOSTS.has(origin)) throw new RemoteError('UNAPPROVED_TARGET');
  return origin;
}

export function parseScannerReport(text: string, host = DEFAULT_SONAR_HOST): ScannerTask {
  if (text.length > 16_384) throw new RemoteError('INVALID_RESPONSE');
  const entries = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    const index = line.indexOf('=');
    const key = line.slice(0, index);
    if (index < 1 || entries.has(key)) throw new RemoteError('INVALID_RESPONSE');
    entries.set(key, line.slice(index + 1));
  }
  const serverUrl = approvedHost(entries.get('serverUrl') ?? '');
  if (serverUrl !== approvedHost(host)) throw new RemoteError('UNAPPROVED_TARGET');
  const parsed = scannerTaskSchema.safeParse({ projectKey: entries.get('projectKey'), serverUrl, ceTaskId: entries.get('ceTaskId') });
  if (!parsed.success) throw new RemoteError('INVALID_RESPONSE');
  return parsed.data;
}

export interface IssueQuery { active?: boolean; issueKey?: string; pullRequest?: number; rule?: string }
type MainIssueQuery = Omit<IssueQuery, 'pullRequest'>;
export type MainRead<T> = (analysis: SonarAnalysis, search: (query: MainIssueQuery) => Promise<SonarIssue[]>) => Promise<T>;
type SnapshotResult<T> = { status: 'STABLE'; value: T } | { status: 'MISSING' | 'CHANGED' };

export async function bracketMainAnalysis<T>(revision: string, latest: () => Promise<SonarAnalysis | undefined>,
  search: (query: MainIssueQuery) => Promise<SonarIssue[]>, read: MainRead<T>): Promise<SnapshotResult<T>> {
  const before = await latest();
  if (before?.revision !== revision) return { status: 'MISSING' };
  // Issue search cannot be pinned to an analysis ID. Use this callback for reads only.
  const value = await read(before, search);
  const after = await latest();
  if (after?.revision !== revision || after.key !== before.key) return { status: 'CHANGED' };
  return { status: 'STABLE', value };
}

export interface SonarPort {
  readonly projectKey: string;
  readonly host: string;
  searchIssues(query: IssueQuery): Promise<SonarIssue[]>;
  readTask(scanner: ScannerTask, timeoutMs?: number): Promise<SonarTask>;
  qualityGate(analysisId: string, timeoutMs?: number): Promise<SonarGate>;
  latestMainAnalysis(): Promise<SonarAnalysis | undefined>;
  readMainSnapshot<T>(revision: string, read: MainRead<T>): Promise<SnapshotResult<T>>;
  findMainAnalysis(mergeSha: string): Promise<SonarAnalysis | undefined>;
}

interface Page<T> { paging: z.infer<typeof paging>; rows: T[] }
async function* pages<T>(read: (page: number) => Promise<Page<T>>, identify: (row: T) => string) {
  let expectedTotal: number | undefined;
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const { paging, rows } = await read(page);
    expectedTotal ??= paging.total;
    if (paging.pageIndex !== page || paging.pageSize !== 100 || paging.total !== expectedTotal ||
        paging.total > 10_000 || rows.length !== Math.min(100, Math.max(0, paging.total - seen.size))) {
      throw new RemoteError('INVALID_RESPONSE');
    }
    for (const row of rows) {
      const id = identify(row);
      if (seen.has(id)) throw new RemoteError('INVALID_RESPONSE');
      seen.add(id);
      yield row;
    }
    if (seen.size === expectedTotal) return;
  }
}

export class SonarClient implements SonarPort {
  readonly projectKey: string;
  readonly host: string;
  private readonly api: JsonApi;
  constructor(config: { projectKey: string; host?: string; token: string; fetch?: typeof fetch; clock?: Clock }) {
    this.host = approvedHost(config.host ?? DEFAULT_SONAR_HOST);
    this.projectKey = projectKeySchema.parse(config.projectKey);
    this.api = new JsonApi(this.host, config.token, config.fetch, config.clock?.now);
  }

  async searchIssues(query: IssueQuery): Promise<SonarIssue[]> {
    if (query.pullRequest !== undefined) return this.readIssues(query, query.pullRequest);
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await this.latestMainAnalysis();
      if (!before) throw new RemoteError('MISSING');
      const issues = await this.readIssues(query);
      const after = await this.latestMainAnalysis();
      if (after?.key === before.key && after.revision === before.revision) return issues;
    }
    throw new RemoteError('TRANSIENT');
  }

  readMainSnapshot<T>(revision: string, read: MainRead<T>) {
    return bracketMainAnalysis(gitSha.parse(revision), () => this.latestMainAnalysis(),
      query => this.readIssues(query), read);
  }

  private async readIssues({ active = true, issueKey, rule }: MainIssueQuery, pullRequest?: number): Promise<SonarIssue[]> {
    const params = { componentKeys: this.projectKey, ps: '100',
      ...(active ? { issueStatuses: 'OPEN,CONFIRMED' } : {}),
      ...(issueKey === undefined ? {} : { issues: opaqueId.parse(issueKey) }),
      ...(rule === undefined ? {} : { rules: ruleSchema.parse(rule) }),
      ...(pullRequest === undefined ? { branch: 'main' } : { pullRequest: String(positiveInt.parse(pullRequest)) }) };
    const issues: SonarIssue[] = [];
    for await (const row of pages(async page => {
      const data = await this.api.read(z.object({ paging, issues: z.array(issue) }), '/api/issues/search', { ...params, p: String(page) });
      return { paging: data.paging, rows: data.issues };
    }, row => row.key)) {
      if (row.project !== this.projectKey || (issueKey !== undefined && row.key !== issueKey) || (rule && row.rule !== rule)) {
        throw new RemoteError('INVALID_RESPONSE');
      }
      const status = row.issueStatus ?? row.status;
      if (active && status !== 'OPEN' && status !== 'CONFIRMED' && !(status === 'REOPENED' && row.issueStatus === undefined)) {
        throw new RemoteError('INVALID_RESPONSE');
      }
      issues.push(row);
    }
    return issues;
  }

  async readTask(scanner: ScannerTask, timeoutMs?: number): Promise<SonarTask> {
    if (approvedHost(scanner.serverUrl) !== this.host || scanner.projectKey !== this.projectKey) {
      throw new RemoteError('UNAPPROVED_TARGET');
    }
    const { task: result } = await this.api.read(z.object({ task }), '/api/ce/task', { id: opaqueId.parse(scanner.ceTaskId) }, timeoutMs);
    if (result.id !== scanner.ceTaskId || result.componentKey !== this.projectKey) throw new RemoteError('INVALID_RESPONSE');
    return result;
  }

  async qualityGate(analysisId: string, timeoutMs?: number): Promise<SonarGate> {
    return (await this.api.read(z.object({ projectStatus: sonarGateSchema }), '/api/qualitygates/project_status',
      { analysisId: opaqueId.parse(analysisId) }, timeoutMs)).projectStatus;
  }

  private analyses(page: number) {
    return this.api.read(z.object({ paging, analyses: z.array(analysis) }), '/api/project_analyses/search',
      { project: this.projectKey, branch: 'main', p: String(page), ps: '100' });
  }

  async latestMainAnalysis() {
    const { paging, analyses } = await this.analyses(1);
    if (paging.pageIndex !== 1 || paging.pageSize !== 100 || analyses.length !== Math.min(100, paging.total)) {
      throw new RemoteError('INVALID_RESPONSE');
    }
    return analyses[0];
  }

  async findMainAnalysis(mergeSha: string) {
    gitSha.parse(mergeSha);
    for await (const row of pages(async page => {
      const data = await this.analyses(page);
      return { paging: data.paging, rows: data.analyses };
    }, row => row.key)) {
      if (row.revision === mergeSha) return row;
    }
    return undefined;
  }
}
