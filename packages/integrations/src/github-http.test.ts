import { generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { githubAppToken } from './github-app.js';
import { branchForCase, branchForPublication, GitHubClient, hasIssueMarker, renderReview, verificationCheckName } from './github.js';

import { JsonApi, RemoteError } from './http.js';
import { z } from 'zod';

it.each(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ETIMEDOUT'])(
  'classifies a write transport failure caused by %s', async code => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error('private URL', { cause: { code } }));
    const api = new JsonApi('https://example.invalid', 'fixture', transport);
    await expect(api.write(z.object({}), '/write', 'POST', {})).rejects.toMatchObject({ message: 'TRANSIENT',
      writeRejected: !['ECONNRESET', 'ETIMEDOUT'].includes(code) });
  });

it('does not start writes when installation token acquisition or branch preflight fails', async () => {
  const transport = vi.fn<typeof fetch>();
  const api = new JsonApi('https://example.invalid', async () => { throw new RemoteError('RATE_LIMITED', 5000); }, transport);
  await expect(api.write(z.object({}), '/write', 'POST', {})).rejects.toMatchObject({
    reason: 'RATE_LIMITED', retryAfterMs: 5000, writeRejected: true });
  expect(transport).not.toHaveBeenCalled();
  const { github, call } = setup(new Response(null, { status: 502 }), new Response(null, { status: 502 }));
  await expect(github.publishBranch({ branch, head: headSha })).rejects.toMatchObject({ reason: 'TRANSIENT', writeRejected: true });
  await expect(github.createPullRequest(input)).rejects.toMatchObject({ reason: 'TRANSIENT', writeRejected: true });
  expect([call(0).method, call(1).method]).toEqual(['GET', 'GET']);
});

const repo = 'Rahmat9009/safety-net-date-fns';
const caseId = 'case-http';
const branch = branchForCase(caseId);
const sha = (char: string) => char.repeat(40);
const baseSha = sha('a');
const headSha = sha('b');
const nextSha = sha('c');
const review = { assertion: 'public', testDiff: 'tests', repairDiff: 'repair H1', history: 'none', challenger: 'green', outcomes: 'green',
  limitations: 'local only', replay: 'npm test' };
const input = { caseId, branch, baseSha, headSha, title: '  Review  ', review };
const row = (head = headSha, body: string | null = renderReview(caseId, head, review)) => ({ number: 4, state: 'open', body,
  base: { repo: { full_name: repo }, ref: 'main', sha: baseSha }, head: { repo: { full_name: repo }, ref: branch, sha: head },
  html_url: `https://github.com/${repo}/pull/4`, merged: false, merge_commit_sha: null, merged_by: null });
const ref = (name: string, sha: string) => ({ ref: `refs/heads/${name}`, object: { sha, type: 'commit' } });

function setup(...responses: Response[]) {
  const transport = vi.fn<typeof fetch>();
  for (const response of responses) transport.mockResolvedValueOnce(response);
  const github = new GitHubClient({ repo, allowlist: [repo.toLowerCase()], upstream: ['date-fns/date-fns'], token: 'fixture', fetch: transport, now: () => 1000 });
  const call = (n: number) => {
    const [url, request] = transport.mock.calls[n]!;
    return { url: new URL(String(url)), method: request?.method, body: request?.body && JSON.parse(String(request.body)) as unknown };
  };
  return { github, transport, call };
}

it('canonicalizes GitHub slugs, creates an exact-head PR and lists and reuses that identity', async () => {
  const pr = row();
  const { github, call } = setup(Response.json(ref(branch, headSha)), Response.json(ref('main', baseSha)), Response.json(pr),
    Response.json(pr), Response.json([pr]));
  expect(github.repo).toBe(repo.toLowerCase());
  await expect(github.createPullRequest(input)).resolves.toMatchObject({ number: 4, head: { repo: { full_name: repo.toLowerCase() } } });
  expect(call(2)).toMatchObject({ url: { pathname: `/repos/${repo.toLowerCase()}/pulls` }, method: 'POST',
    body: { title: 'Review', head: branch, base: 'main', body: pr.body } });
  await expect(github.listCasePulls(branch)).resolves.toMatchObject([{ number: 4 }]);
  expect(call(4).url.searchParams.get('head')).toBe(`rahmat9009:${branch}`);
});

it('publishes the issue marker on the stable issue branch and lists all main PRs', async () => {
  const issueKey = 'sonar-issue';
  const stable = branchForPublication(repo, issueKey);
  const pr = row(headSha, renderReview(caseId, headSha, review, { repo, issueKey }));
  pr.head.ref = stable;
  const { github, call } = setup(Response.json(ref(stable, headSha)), Response.json(ref('main', baseSha)), Response.json(pr),
    Response.json(pr), Response.json([pr]));
  const published = await github.createPullRequest({ ...input, branch: stable, issueKey });
  expect(hasIssueMarker(published, repo, issueKey)).toBe(true);
  expect(call(2).body).toMatchObject({ head: stable, body: pr.body });
  await expect(github.listRepoPulls()).resolves.toMatchObject([{ number: 4 }]);
  expect(Object.fromEntries(call(4).url.searchParams)).toEqual({ state: 'all', base: 'main', per_page: '100', page: '1' });
});

it('rejects PR creation if the deterministic branch, head, base or returned identity does not match', async () => {
  const { github, transport } = setup(Response.json(ref(branch, nextSha)), Response.json(ref(branch, headSha)),
    Response.json(ref('main', nextSha)), Response.json(ref(branch, headSha)), Response.json(ref('main', baseSha)),
    Response.json(row()), Response.json(row(nextSha)));
  await expect(github.createPullRequest({ ...input, branch: branchForCase('other') })).rejects.toThrow('UNAPPROVED_TARGET');
  for (let i = 0; i < 2; i++) await expect(github.createPullRequest(input)).rejects.toThrow('REJECTED');
  await expect(github.createPullRequest(input)).rejects.toThrow('INVALID_RESPONSE');
  expect(transport).toHaveBeenCalledTimes(7);
});

it('updates only the controller block, preserves exact outside bytes and verifies an idempotent replay', async () => {
  const nextReview = { ...review, repairDiff: 'repair H2' };
  const human = 'Reviewer copy\n  \n';
  const ending = '\n\nKeep this note.\n';
  const body = human + renderReview(caseId, nextSha, nextReview) + ending;
  const { github, transport, call } = setup(Response.json(row(nextSha, human + row().body + ending)),
    Response.json(row(nextSha, body)), Response.json(row(nextSha, body)));
  const update = { ...input, headSha: nextSha, number: 4, review: nextReview };
  await expect(github.updatePullEvidence(update)).resolves.toMatchObject({ body });
  expect(call(1)).toMatchObject({ url: { pathname: `/repos/${repo.toLowerCase()}/pulls/4` }, method: 'PATCH', body: { body } });
  await expect(github.updatePullEvidence(update)).resolves.toMatchObject({ body });
  expect(transport).toHaveBeenCalledTimes(3);
});

it.each(['duplicate', 'unterminated', 'missing marker', 'wrong number', 'upstream', 'wrong head', 'closed', 'bad response'])(
  'holds an unsafe PR evidence update (%s)', async scenario => {
    const original = row();
    const pr = structuredClone(original);
    if (scenario === 'duplicate') pr.body += '\n' + pr.body!.slice(pr.body!.indexOf('\n\n') + 2);
    if (scenario === 'unterminated') pr.body = pr.body!.replace('<!-- safety-net:evidence:end -->', '');
    if (scenario === 'missing marker') pr.body = null;
    if (scenario === 'wrong number') pr.number = 5;
    if (scenario === 'upstream') pr.base.repo.full_name = 'date-fns/date-fns';
    if (scenario === 'wrong head') pr.head.sha = nextSha;
    if (scenario === 'closed') pr.state = 'closed';
    const { github, transport } = setup(Response.json(pr), Response.json(original));
    await expect(github.updatePullEvidence({ ...input, number: 4, review: { ...review, repairDiff: 'changed' } }))
      .rejects.toThrow(scenario === 'closed' ? 'REJECTED' : 'INVALID_RESPONSE');
    expect(transport).toHaveBeenCalledTimes(scenario === 'bad response' ? 2 : 1);
  });

const check = { id: 9, name: verificationCheckName, head_sha: headSha, status: 'completed', conclusion: 'success',
  external_id: 'fixture-receipt', app: { id: 3, slug: 'controller' } };
const target = { checkId: 9, head: headSha, externalId: check.external_id, appId: 3, slug: 'controller' };
const failed = { ...check, conclusion: 'failure' };

it('publishes a success once and supersedes that exact check in place, skipping PATCH on replay', async () => {
  const { github, call, transport } = setup(Response.json(check), Response.json(check), Response.json(failed), Response.json(failed));
  await expect(github.publishVerification(headSha, check.external_id)).resolves.toEqual(check);
  expect(call(0)).toMatchObject({ method: 'POST', body: { name: verificationCheckName, head_sha: headSha, external_id: check.external_id,
    status: 'completed', conclusion: 'success' } });
  await github.supersedeVerificationCheck(target);
  expect(call(2)).toMatchObject({ method: 'PATCH', url: { pathname: `/repos/${repo.toLowerCase()}/check-runs/9` },
    body: { status: 'completed', conclusion: 'failure' } });
  await github.supersedeVerificationCheck(target);
  expect(transport).toHaveBeenCalledTimes(4);
});

it('reconciles a lost check ID by searching all check pages, not GitHub’s latest-only filter', async () => {
  const siblings = Array.from({ length: 100 }, (_, i) => ({ ...check, id: 50 + i, external_id: `other-${i}` }));
  const { github, call } = setup(Response.json({ check_runs: siblings }), Response.json({ check_runs: [check] }), Response.json(failed));
  await github.supersedeVerificationCheck({ ...target, checkId: undefined });
  expect(Object.fromEntries(call(1).url.searchParams)).toEqual({ filter: 'all', per_page: '100', page: '2' });
  expect(call(2).url.pathname).toContain('/check-runs/9');
});

it.each(['wrong id', 'wrong app', 'wrong SHA', 'wrong name', 'wrong external id', 'bad PATCH', 'missing', 'ambiguous'])(
  'never accepts an unbound supersession receipt (%s)', async scenario => {
    const received = structuredClone(check);
    if (scenario === 'wrong id') received.id++;
    if (scenario === 'wrong app') received.app.slug = 'other';
    if (scenario === 'wrong SHA') received.head_sha = nextSha;
    if (scenario === 'wrong name') received.name = 'Other';
    if (scenario === 'wrong external id') received.external_id = 'other';
    const lookup = scenario === 'missing' || scenario === 'ambiguous';
    const { github, transport } = setup(Response.json(lookup ? { check_runs: scenario === 'missing' ? [] : [check, { ...check, id: 10 }] } : received),
      Response.json(check));
    await expect(github.supersedeVerificationCheck(lookup ? { ...target, checkId: undefined } : target))
      .rejects.toThrow(scenario === 'missing' ? 'MISSING' : 'INVALID_RESPONSE');
    expect(transport).toHaveBeenCalledTimes(scenario === 'bad PATCH' ? 2 : 1);
  });

const protectedBranch = { enforce_admins: { enabled: true }, required_status_checks: { strict: true,
  checks: [{ context: verificationCheckName, app_id: 3 }] }, required_pull_request_reviews: { required_approving_review_count: 1 } };

it.each([
  [{}, true], [{ required_pull_request_reviews: undefined }, false], [{ required_pull_request_reviews: null }, false],
  [{ required_pull_request_reviews: {} }, false], [{ required_pull_request_reviews: { required_approving_review_count: 0 } }, false],
  [{ required_pull_request_reviews: { enabled: false, required_approving_review_count: 1 } }, false],
  [{ enforce_admins: { enabled: false } }, false], [{ required_status_checks: null }, false],
  [{ required_status_checks: { ...protectedBranch.required_status_checks, strict: false } }, false],
  [{ required_status_checks: { strict: true, checks: [{ context: verificationCheckName, app_id: null }] } }, false],
  ...[[], ['app'], ['team']].map((entries, index) => [{ required_pull_request_reviews: { required_approving_review_count: 1,
    bypass_pull_request_allowances: { apps: index === 1 ? entries : [], users: [], teams: index === 2 ? entries : [] } } }, index === 0] as const),
] as const)('requires pinned strict checks, admin enforcement and enabled reviews (%j)', async (patch, expected) => {
  const { github } = setup(Response.json({ ...protectedBranch, ...patch }));
  await expect(github.requiredChecks([{ name: verificationCheckName, appId: 3 }])).resolves.toBe(expected);
});

it.each([
  [401, {}, 'AUTHENTICATION', undefined], [404, {}, 'MISSING', undefined], [408, {}, 'TRANSIENT', undefined],
  [422, {}, 'REJECTED', undefined], [503, { 'retry-after': 'Thu, 01 Jan 1970 00:00:04 GMT' }, 'TRANSIENT', 3000],
  [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9' }, 'RATE_LIMITED', 8000],
  [429, { 'retry-after': 'bad date' }, 'RATE_LIMITED', undefined],
] as const)('normalizes HTTP %s on a write, distinguishing explicit rate-limit rejection', async (status, headers, reason, retryAfterMs) => {
  const { github } = setup(new Response('not for public output', { status, headers }));
  await expect(github.publishVerification(headSha, check.external_id)).rejects.toMatchObject({ reason, retryAfterMs,
    writeRejected: reason === 'RATE_LIMITED', message: reason });
});

it('parses secondary limits, transport failure, malformed JSON and invalid response schema', async () => {
  const { github, transport } = setup(Response.json({ message: 'secondary rate limit reached' }, { status: 403 }),
    new Response('{'), Response.json({ check_runs: [null] }));
  transport.mockRejectedValueOnce(new Error('private network failure'));
  await expect(github.listChecks(headSha)).rejects.toMatchObject({ reason: 'RATE_LIMITED', retryAfterMs: 60_000, writeRejected: false });
  for (let i = 0; i < 2; i++) await expect(github.listChecks(headSha)).rejects.toThrow('INVALID_RESPONSE');
  await expect(github.listChecks(headSha)).rejects.toThrow('TRANSIENT');
});

it('guards ref and commit response identity and writes only non-forced branch updates', async () => {
  const { github, call } = setup(new Response(null, { status: 404 }), Response.json(ref(branch, headSha)),
    Response.json(ref(branch, headSha)), Response.json(ref(branch, nextSha)), Response.json(ref('main', headSha)),
    Response.json(ref(branch, nextSha)), Response.json(ref(branch, nextSha)), Response.json(ref(branch, headSha)),
    Response.json({ sha: headSha, tree: { sha: baseSha } }), Response.json({ sha: baseSha, tree: { sha: baseSha } }));
  await github.publishBranch({ branch, head: headSha });
  expect(call(1)).toMatchObject({ method: 'POST', body: { ref: `refs/heads/${branch}`, sha: headSha } });
  await github.publishBranch({ branch, head: nextSha, previous: headSha });
  expect(call(3)).toMatchObject({ method: 'PATCH', body: { sha: nextSha, force: false } });
  await expect(github.branchHead(branch)).rejects.toThrow('INVALID_RESPONSE');
  await expect(github.publishBranch({ branch, head: nextSha, previous: headSha })).rejects.toThrow('REJECTED');
  await expect(github.publishBranch({ branch, head: nextSha, previous: nextSha })).rejects.toThrow('INVALID_RESPONSE');
  await expect(github.commitTree(headSha)).resolves.toBe(baseSha);
  await expect(github.commitTree(headSha)).rejects.toThrow('INVALID_RESPONSE');
});

it('requires the same trusted workflow blob at both revisions', async () => {
  const file = (sha: string) => Response.json({ type: 'file', sha });
  const { github, call } = setup(file(headSha), file(headSha), file(headSha), file(baseSha), file(headSha), Response.json({ type: 'symlink', sha: headSha }));
  const path = '.github/workflows/ci.yml';
  await expect(github.workflowUnchanged(path, baseSha, headSha)).resolves.toBe(true);
  expect(call(0).url.searchParams.get('ref')).toBe(baseSha);
  expect(call(1).url.searchParams.get('ref')).toBe(headSha);
  await expect(github.workflowUnchanged(path, baseSha, headSha)).resolves.toBe(false);
  await expect(github.workflowUnchanged(path, baseSha, headSha)).rejects.toThrow('INVALID_RESPONSE');
});

it('ignores comments and other users, but rejects newer owner vetoes and missing review timestamps', async () => {
  const cutoff = '2026-05-01T12:05:00Z';
  const approved = { id: 1, user: { id: 2 }, state: 'APPROVED', commit_id: headSha, submitted_at: '2026-05-01T12:01:00Z' };
  const later = { ...approved, id: 3, state: 'CHANGES_REQUESTED', submitted_at: '2026-05-01T12:04:00Z' };
  const { github } = setup(Response.json([approved, { ...later, user: null }, { ...later, state: 'COMMENTED' }]),
    Response.json([later, approved]), Response.json([approved, { ...later, submitted_at: null }]), Response.json([]), Response.json([approved]));
  await expect(github.ownerApprovalAt(4, headSha, 2, cutoff)).resolves.toMatchObject({ id: 1 });
  for (let i = 0; i < 3; i++) await expect(github.ownerApprovalAt(4, headSha, 2, cutoff)).resolves.toBeUndefined();
  await expect(github.ownerApprovalAt(4, headSha, 2, 'invalid')).resolves.toBeUndefined();
});

it('accepts 390-char dotted GitHub App installation tokens while rejecting unsafe characters', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dotted = `ghs_${'a'.repeat(180)}.${'b'.repeat(180)}-${'c'.repeat(24)}`;
  expect(dotted).toHaveLength(390);
  const expiresAt = '2099-01-01T00:00:00Z';
  const mintWith = (token: string) => githubAppToken({
    repo, allowlist: [repo.toLowerCase()], upstream: ['date-fns/date-fns'], appId: 123, installationId: 456,
    privateKey: async () => privateKey, now: () => 1_000,
    fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ token, expires_at: expiresAt })),
  });
  await expect(mintWith(dotted)()).resolves.toBe(dotted);
  for (const invalid of ['ghs_bad token', 'ghs_bad@token', 'ghs_bad/token']) {
    await expect(mintWith(invalid)()).rejects.toThrow('INVALID_RESPONSE');
  }
});
