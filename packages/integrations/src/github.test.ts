import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createGitBranchPublisher } from './git-branch.js';
import { branchForCase, caseMarker, GitHubClient, renderReview, type CiRun } from './github.js';

const repo = 'fixture/project';
const head = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const caseId = 'case-1';
const branch = branchForCase(caseId);
const body = { assertion: 'assertion', testDiff: 'tests', repairDiff: 'repair', history: 'considered', challenger: 'pass',
  outcomes: 'measured', limitations: 'local only', replay: 'npm test' };
const run: CiRun = { id: 10, workflow_id: 4, path: '.github/workflows/ci.yml', run_number: 10, run_attempt: 2, head_sha: head, event: 'pull_request', status: 'completed',
  conclusion: 'success', repository: { full_name: repo }, head_repository: { full_name: repo }, pull_requests: [{ number: 3 }] };
const client = (fetch: typeof globalThis.fetch) => new GitHubClient({ repo, allowlist: [repo], upstream: ['upstream/project'], token: 'fixture-token', fetch });

it('rejects unapproved and upstream targets before HTTP, and deterministically renders review sections', () => {
  const transport = vi.fn<typeof fetch>();
  expect(() => new GitHubClient({ repo, allowlist: [repo], upstream: ['Fixture/Project'], token: 'fixture-token', fetch: transport }))
    .toThrow('UNAPPROVED_TARGET');
  expect(() => new GitHubClient({ repo: 'outside/project', allowlist: [repo], upstream: [], token: 'fixture-token', fetch: transport }))
    .toThrow('UNAPPROVED_TARGET');
  expect(branch).toMatch(/^safety-net\/[a-f0-9]{16}$/);
  expect(renderReview(caseId, head, body)).toContain(caseMarker(caseId));
  for (const title of ['Public assertion', 'Diff A', 'Diff B', 'History disposition', 'Challenger verdict', 'Measured outcomes', 'Limitations', 'Replay command']) {
    expect(renderReview(caseId, head, body)).toContain(`## ${title}`);
  }
  expect(transport).not.toHaveBeenCalled();
});

it('requires a fast-forward and exact remote lease to publish new local objects', async () => {
  const run = vi.fn<(args: readonly string[]) => Promise<void>>().mockResolvedValue(undefined);
  const push = createGitBranchPublisher({ directory: '/fixture/controller', repo, allowlist: [repo], upstream: [], token: 'test_token', run });
  await expect(push('upstream/project', { branch, head })).rejects.toThrow('UNAPPROVED_TARGET');
  expect(run).not.toHaveBeenCalled();
  await push(repo, { branch, head, previous: sha });
  expect(run.mock.calls.map(([args]) => args[0])).toEqual(['cat-file', 'merge-base', '-c']);
  expect(run.mock.calls[2]?.[0]).toEqual(expect.arrayContaining([`--force-with-lease=refs/heads/${branch}:${sha}`, `https://github.com/${repo}.git`, `${head}:refs/heads/${branch}`]));
  expect(run.mock.calls[2]?.[0]?.join(' ')).not.toContain('test_token');
  run.mockClear();
  run.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unsafe ancestry'));
  await expect(push(repo, { branch, head, previous: sha })).rejects.toThrow('REJECTED');
  expect(run).toHaveBeenCalledTimes(2);
});

it('searches across open and closed PRs using the controller repository head', async () => {
  const pr = { number: 3, state: 'closed', html_url: 'https://github.com/fixture/project/pull/3', body: caseMarker(caseId),
    head: { sha: head, ref: branch, repo: { full_name: repo } }, base: { sha, ref: 'main', repo: { full_name: repo } } };
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json([pr]));
  await expect(client(transport).listCasePulls(branch)).resolves.toEqual([pr]);
  const url = new URL(String(transport.mock.calls[0]?.[0]));
  expect(url.origin).toBe('https://api.github.com');
  expect(url.searchParams.get('state')).toBe('all');
  expect(url.searchParams.get('head')).toBe(`fixture:${branch}`);
});

it.each([[403, {}, 'PERMISSION_DENIED', undefined], [403, { 'retry-after': '10' }, 'RATE_LIMITED', 10_000],
  [429, { 'retry-after': '37' }, 'RATE_LIMITED', 37_000]] as const)('classifies GitHub HTTP %s without leaking a payload', async (status, headers, reason, retryAfterMs) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ message: 'private' }), { status, headers }));
  await expect(client(transport).listChecks(head)).rejects.toMatchObject({ reason, retryAfterMs, message: reason });
});

function zipJson(bytes: Buffer) {
  const name = Buffer.from('scan.json');
  const entry = Buffer.alloc(30);
  entry.writeUInt32LE(0x04034b50);
  entry.writeUInt32LE(bytes.length, 18);
  entry.writeUInt32LE(bytes.length, 22);
  entry.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt32LE(bytes.length, 20);
  central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(entry.length + name.length + bytes.length, 16);
  return Buffer.concat([entry, name, bytes, central, name, end]);
}

it('normalizes GitHub workflow ref-qualified paths and implicit job attempt fields', async () => {
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ total_count: 1, workflow_runs: [{ ...run, path: `${run.path}@refs/pull/3/merge` }] }))
    .mockResolvedValueOnce(Response.json({ jobs: [{ id: 5, name: 'verify', run_id: run.id, status: 'completed', conclusion: 'success' }] }));
  const github = client(transport);
  await expect(github.latestCi(run.workflow_id, head, branch)).resolves.toEqual(run);
  await expect(github.ciJobs(run)).resolves.toEqual([{ id: 5, name: 'verify', run_id: run.id, run_attempt: 2, status: 'completed', conclusion: 'success' }]);
  expect(String(transport.mock.calls[1]?.[0])).toContain('/actions/runs/10/attempts/2/jobs');
});

it('reads complete filtered CI history and fetches an exact historical attempt', async () => {
  const started = '2026-05-01T12:00:00Z';
  const row = { ...run, event: 'push', pull_requests: [], run_started_at: started };
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...row, id: i + 1, run_number: i + 1 }));
  const historical = { ...run, run_attempt: 1, run_started_at: started };
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ total_count: 101, workflow_runs: rows.slice(0, 100) }))
    .mockResolvedValueOnce(Response.json({ total_count: 101, workflow_runs: rows.slice(100) }))
    .mockResolvedValueOnce(Response.json(historical))
    .mockResolvedValueOnce(Response.json({ total_count: 2, workflow_runs: [row] }));
  const github = client(transport);
  await expect(github.ciRuns(run.workflow_id, head, 'main', 'push')).resolves.toEqual(rows);
  const url = new URL(String(transport.mock.calls[1]?.[0]));
  expect(Object.fromEntries(url.searchParams)).toEqual({ event: 'push', head_sha: head, branch: 'main', per_page: '100', page: '2' });
  await expect(github.ciAttempt(run.id, 1)).resolves.toEqual(historical);
  expect(String(transport.mock.calls[2]?.[0])).toContain('/actions/runs/10/attempts/1');
  await expect(github.ciRuns(run.workflow_id, head, 'main', 'push')).rejects.toMatchObject({ reason: 'INVALID_RESPONSE' });
});

it('accepts an exact-head owner review only when its ordering before merge is established', async () => {
  const cutoff = '2026-05-01T12:05:00Z';
  const review = { id: 13, user: { id: 15 }, state: 'APPROVED', commit_id: head, submitted_at: '2026-05-01T12:04:00Z' };
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([review, { ...review, state: 'CHANGES_REQUESTED', id: 14, submitted_at: '2026-05-01T12:06:00Z' }]))
    .mockResolvedValueOnce(Response.json([{ ...review, commit_id: sha }]))
    .mockResolvedValueOnce(Response.json([{ ...review, submitted_at: cutoff }]))
    .mockResolvedValueOnce(Response.json([review, { ...review, state: 'DISMISSED', id: 14 }]));
  const github = client(transport);
  await expect(github.ownerApprovalAt(3, head, 15, cutoff)).resolves.toEqual({ id: 13, ownerId: 15, headSha: head, submittedAt: review.submitted_at });
  for (let i = 0; i < 3; i++) await expect(github.ownerApprovalAt(3, head, 15, cutoff)).resolves.toBeUndefined();
});

it('downloads immutable per-attempt scanner JSON without sending GitHub credentials to storage', async () => {
  const scan = { schemaVersion: 1, repo, pr: 3, headSha: head, baseSha: sha, tree: sha, mergeSnapshotSha: null,
    runId: run.id, attempt: run.run_attempt, reportTask: 'local scanner metadata' };
  const zip = zipJson(Buffer.from(JSON.stringify(scan)));
  const digest = `sha256:${createHash('sha256').update(zip).digest('hex')}`;
  const list = () => Response.json({ total_count: 1, artifacts: [{ id: 20, name: 'sonar-task-10-2', expired: false, digest }] });
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  const storage = 'https://productionresultssa22.blob.core.windows.net/fixture/artifact';
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockResolvedValueOnce(redirect(storage))
    .mockResolvedValueOnce(new Response(new Uint8Array(zip))).mockResolvedValueOnce(list())
    .mockResolvedValueOnce(redirect('https://productionresultssa22.blob.core.windows.net.invalid.example'));
  const github = client(transport);
  await expect(github.readScanArtifact(run)).resolves.toEqual(scan);
  expect(String(transport.mock.calls[2]?.[0])).toBe(storage);
  expect(transport.mock.calls[2]?.[1]?.headers).toBeUndefined();
  await expect(github.readScanArtifact(run)).rejects.toThrow('UNAPPROVED_TARGET');
  expect(transport).toHaveBeenCalledTimes(5);
});
