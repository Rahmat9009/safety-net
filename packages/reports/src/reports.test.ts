import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderHtml } from './html.js';
import { jsonLine, makeManifest, makeSummary } from './model.js';
import { renderMarkdown } from './report.js';
import { readVerifiedShiftBundle, redactPublicText, redactPublicValue, scanForLeaks, verifyFollowupAddendum, verifyShiftBundle, writeShiftBundle,
  type LateConfirmation, type ShiftMode, type WriteShiftBundleOptions } from './index.js';

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'safety-net-reports-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

const startedAtUtc = '2026-12-20T03:00:00.000Z';
const endedAtUtc = '2026-12-20T03:01:00.000Z';
const file = (base: string, path: string) => readFile(join(base, path), 'utf8');
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function fixture(mode: ShiftMode = 'local', name: string = mode): WriteShiftBundleOptions {
  const identity = { mode, shiftId: `shift-${mode}` };
  return { outputDir: join(directory, name),
    shift: { ...identity, targetRepo: 'fixture/repo', targetRevision: 'target-revision', startedAtUtc, endedAtUtc,
      budget: { totalLocalRequests: 7, verifiedFreeRequests: 0, paidSpendUsdCents: 0, failedRequests: 1 } },
    cases: [
      { ...identity, caseId: 'pending-main', outcome: 'MERGED_PENDING_MAIN', reason: 'Exact main analysis is pending',
        eligible: true, investigated: true, mergeRevision: 'merge-abc' },
      { ...identity, caseId: 'carry-over', outcome: 'CARRYOVER', reason: 'Dispatch cutoff reached', eligible: false, investigated: false },
      { ...identity, caseId: 'ready', outcome: 'READY_FOR_REVIEW', reason: 'Verified CI and gate', eligible: true, investigated: true,
        issue: 'fixture-issue', symbol: 'boundary', review: { prUrl: 'https://example.invalid/pr/1', missedBehavior: 'Empty input',
          newTest: 'supports empty input', checks: ['CI', 'Sonar'], testCommit: 'test-commit', repairCommit: 'repair-commit' },
        job: { jobKey: 'job-ready', attempts: 2 }, history: { status: 'COMPLETE', searchedScope: 'src/boundary.ts', priorScenarios: ['empty'] },
        challenge: { status: 'COMPLETE', verdict: 'pass', comparisons: { historical: 1, public: 2, hidden: 3 }, plannedDistinct: 6 },
        faults: [{ faultId: 'fault-1', disposition: 'NEWLY_CAUGHT', baselineSurvival: 'baseline result', testFailure: 'new assertion' }] },
      { ...identity, caseId: 'held', outcome: 'HELD', reason: 'Expected behavior is unclear', nextAction: 'Get contract evidence',
        eligible: true, investigated: true, job: { jobKey: 'job-held', attempts: 1 } },
    ],
    events: [
      { ...identity, sequence: 2, ts: '2026-12-20T03:00:01.000Z', kind: 'SHIFT_STARTED', caseId: null, summary: 'Shift started' },
      { ...identity, sequence: 9, ts: '2026-12-20T03:00:04.000Z', kind: 'CASE_VERIFIED', caseId: 'ready', summary: 'Verified CI and gate' },
    ] };
}

async function bytesForBundle(base: string) {
  const paths = (await readdir(base, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => relative(base, join(entry.parentPath, entry.name)).split('\\').join('/')).sort((a, b) => a.localeCompare(b));
  return new Map(await Promise.all(paths.map(async path => [path, await readFile(join(base, path))] as const)));
}

async function refreshInventory(base: string) {
  const files = await bytesForBundle(base);
  files.delete('checksums.sha256');
  await writeFile(join(base, 'checksums.sha256'), [...files].map(([path, bytes]) => `${sha256(bytes)}  ${path}\n`).join(''));
}

async function replaceArtifact(base: string, path: string, content: string | Buffer) {
  await writeFile(join(base, path), content);
  await refreshInventory(base);
}

function confirmation({ shift }: WriteShiftBundleOptions): LateConfirmation {
  return { confirmationId: 'main-check-1', caseId: 'pending-main', shiftId: shift.shiftId, mode: shift.mode,
    mergeRevision: 'merge-abc', confirmedAtUtc: '2026-12-20T04:00:00.000Z', summary: 'Main passed and the issue was fixed' };
}

describe('D08: sealed shift and late addenda', () => {
  it('rebuilds every artifact byte-for-byte, independent of input key and case order', async () => {
    const a = fixture();
    const b = { ...fixture('local', 'second'), cases: [...a.cases].reverse(),
      shift: { ...a.shift, budget: { failedRequests: 1, paidSpendUsdCents: 0, verifiedFreeRequests: 0, totalLocalRequests: 7 } } };
    await mkdir(b.outputDir);
    const { manifest, summary } = await writeShiftBundle(a);
    await writeShiftBundle(b);
    const all = await bytesForBundle(a.outputDir);
    expect(all).toEqual(await bytesForBundle(b.outputDir));
    expect(all.get('checksums.sha256')?.toString()).toBe([...all].filter(([path]) => path !== 'checksums.sha256')
      .map(([path, bytes]) => `${sha256(bytes)}  ${path}\n`).join(''));
    expect(manifest).toMatchObject({ schemaVersion: 1, shiftId: a.shift.shiftId, isolatedMode: true, startedAtUtc, endedAtUtc });
    expect(summary.counts).toMatchObject({ total: 4, eligible: 3, investigated: 3, readyForReview: 1, held: 1, withheld: 1,
      carryover: 1, mergedPendingMain: 1, confirmedFixed: 0, verifiedPrs: 2, uniqueJobs: 2, attempts: 3,
      faults: { coveredSurvivors: 1, newlyCaught: 1, uncovered: 0 } });
    const markdown = await file(a.outputDir, 'report.md');
    for (const expected of ['Good morning. Review ready first.', 'isolated timeline', '60000 ms', 'Paid spend: $0',
      'Held and carryover', '6 completed / 6 planned', '[PR](<https://example.invalid/pr/1>)', 'Post-merge status',
      'baseline result', 'new assertion']) expect(markdown).toContain(expected);
    expect(markdown).not.toMatch(/\[[^\]]*\](?!\()/u);
    expect(await file(a.outputDir, 'cases/held/history.json')).toBe('{"status":"NOT_RUN"}\n');
    expect(await file(a.outputDir, 'cases/held/challenge.json')).toBe('{"status":"NOT_RUN"}\n');
    await expect(verifyShiftBundle(a.outputDir)).resolves.toMatchObject({ manifest, summary, fileCount: all.size });
  });

  it('appends a seal-bound addendum without rewriting any sealed byte, including the inventory', async () => {
    const initial = fixture();
    await writeShiftBundle(initial);
    const all = await bytesForBundle(initial.outputDir);
    const before = await lstat(join(initial.outputDir, 'summary.json'), { bigint: true });
    const late = confirmation(initial);
    const { summary, followupPaths } = await writeShiftBundle({ ...initial, lateConfirmations: [late] });
    expect(await bytesForBundle(initial.outputDir)).toEqual(all);
    const after = await lstat(join(initial.outputDir, 'summary.json'), { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
    expect(summary.counts).toMatchObject({ mergedPendingMain: 1, confirmedFixed: 0 });
    const followup = join(directory, 'followups', 'main-check-1.json');
    expect(followupPaths).toEqual([followup]);
    expect(JSON.parse(await readFile(followup, 'utf8'))).toMatchObject({ ...late, outcome: 'CONFIRMED_FIXED',
      shiftInventorySha256: sha256(all.get('checksums.sha256')!) });
    await expect(writeShiftBundle({ ...initial, lateConfirmations: [late] })).resolves.toMatchObject({ followupPaths });
    await expect(writeShiftBundle({ ...initial, lateConfirmations: [{ ...late, summary: 'different conclusion' }] }))
      .rejects.toMatchObject({ code: 'FOLLOWUP_CONFLICT' });
    await expect(writeShiftBundle({ ...initial, cases: [], events: [] })).rejects.toMatchObject({ code: 'SEALED_CONFLICT' });
    await expect(verifyShiftBundle(initial.outputDir)).resolves.toMatchObject({ summary });
  });

  it.each(['PR_PENDING', 'READY_FOR_REVIEW'] as const)('binds a late confirmation to the sealed %s PR', async outcome => {
    const initial = fixture();
    const prUrl = 'https://example.invalid/pull/71';
    const cases = initial.cases.map(entry => entry.caseId === 'ready' ? { ...entry, outcome,
      rule: 'fixture-rule', filePath: 'src/boundary.ts', tirionSessions: [{ sessionKey: 'writer', role: 'Fixer' as const,
        reservedAtMs: 1, requests: 2, metadataRequests: 3 }], review: { ...entry.review, prUrl } } : entry);
    const input = { ...initial, cases: [...cases, { shiftId: initial.shift.shiftId, mode: initial.shift.mode,
      caseId: 'fixed', outcome: 'CONFIRMED_FIXED' as const, reason: 'Fixed on main', eligible: true, investigated: true }] };
    await writeShiftBundle(input);
    const before = await bytesForBundle(input.outputDir);
    const late = { ...confirmation(input), caseId: 'ready', mainAnalysisId: 'main-71' };
    for (const candidate of [late, { ...late, prUrl: 'https://example.invalid/pull/72' }]) {
      await expect(writeShiftBundle({ ...input, lateConfirmations: [candidate] })).rejects.toMatchObject({ code: 'INVALID_FOLLOWUP' });
    }
    const { followupPaths, summary } = await writeShiftBundle({ ...input, lateConfirmations: [{ ...late, prUrl }] });
    expect(await bytesForBundle(input.outputDir)).toEqual(before);
    expect(summary.counts).toMatchObject({ prPending: Number(outcome === 'PR_PENDING'), confirmedFixed: 1 });
    await expect(verifyFollowupAddendum(input.outputDir, followupPaths[0]!)).resolves.toMatchObject({ ...late, prUrl });
    const tampered = join(directory, 'tampered.json');
    await writeFile(tampered, (await readFile(followupPaths[0]!, 'utf8')).replace('/pull/71', '/pull/72'));
    await expect(verifyFollowupAddendum(input.outputDir, tampered)).rejects.toMatchObject({ code: 'INVALID_FOLLOWUP' });
    for (const path of ['report.md', 'report.html']) {
      const report = await file(input.outputDir, path);
      for (const detail of ['PR #71', 'Commit A: test-commit', 'Commit B: repair-commit', 'Passed checks: CI, Sonar',
        'Tirion sessions: 1 · 2 inference requests · 3 metadata requests', 'cases/ready/outcome.json', '1 confirmed fixed on main']) expect(report).toContain(detail);
      if (path.endsWith('.html')) expect(report).not.toContain('https://');
    }
  });

  it('appends to an earlier schema-v1 seal without rebuilding the original reports', async () => {
    const initial = fixture();
    await writeShiftBundle(initial);
    const { cases } = await readVerifiedShiftBundle(initial.outputDir);
    const summary = makeSummary(initial.shift, cases, true);
    const manifest = makeManifest(initial.shift, summary);
    for (const [path, content] of Object.entries({ 'manifest.json': jsonLine(manifest), 'summary.json': jsonLine(summary),
      'report.md': renderMarkdown(manifest, summary, cases), 'report.html': renderHtml(manifest, summary, cases) })) {
      await writeFile(join(initial.outputDir, path), content);
    }
    await refreshInventory(initial.outputDir);
    const before = await bytesForBundle(initial.outputDir);
    const late = { ...confirmation(initial), caseId: 'ready', prUrl: cases.find(entry => entry.caseId === 'ready')!.review!.prUrl! };
    const { followupPaths } = await writeShiftBundle({ ...initial, lateConfirmations: [late] });
    expect(await bytesForBundle(initial.outputDir)).toEqual(before);
    await expect(verifyFollowupAddendum(initial.outputDir, followupPaths[0]!)).resolves.toMatchObject(late);
  });

  it('publishes one seal and one addendum when identical deliveries race', async () => {
    const input = fixture();
    const request = { ...input, lateConfirmations: [confirmation(input)] };
    const [first, second] = await Promise.all([writeShiftBundle(request), writeShiftBundle(request)]);
    expect(first).toEqual(second);
    expect(await readdir(join(directory, 'followups'))).toEqual(['main-check-1.json']);
    await expect(verifyShiftBundle(input.outputDir)).resolves.toMatchObject({ summary: first.summary });
  });

  it.each([{ caseId: 'ready' }, { mergeRevision: 'different-merge' }, { confirmedAtUtc: endedAtUtc }, { caseId: 'unknown' }])(
    'rejects a late claim not bound to the sealed pending case: %j', async changes => {
      const initial = fixture();
      await expect(writeShiftBundle({ ...initial, lateConfirmations: [{ ...confirmation(initial), ...changes }] }))
        .rejects.toMatchObject({ code: 'INVALID_FOLLOWUP' });
      expect(await readdir(directory)).toEqual([]);
    });

  it('states no eligible cases without inventing local usage or percentages', async () => {
    const initial = fixture();
    const shift = { ...initial.shift, budget: { ...initial.shift.budget, totalLocalRequests: null } };
    await writeShiftBundle({ ...initial, shift, cases: [], events: [] });
    const { summary } = await verifyShiftBundle(initial.outputDir);
    expect(summary).toMatchObject({ counts: { eligible: 0, total: 0 }, eligibility: 'no eligible cases' });
    for (const name of ['report.html', 'report.md']) {
      expect(await file(initial.outputDir, name)).toContain('no eligible cases');
      expect(await file(initial.outputDir, name)).toContain('Observed local calls: unknown');
    }
  });
});

describe('D09: evidence mode and timeline isolation', () => {
  const modes: ShiftMode[] = ['local', 'drill', 'live'];
  it.each(modes)('writes one visibly isolated %s timeline, and rejects same-ID records from all other modes', async mode => {
    const initial = fixture(mode);
    await writeShiftBundle(initial);
    const verified = await verifyShiftBundle(initial.outputDir);
    expect(verified.manifest).toMatchObject({ mode, isolatedMode: true });
    expect(await file(initial.outputDir, 'report.html')).toContain(`${mode.toUpperCase()} shift`);
    expect((await file(initial.outputDir, 'events.jsonl')).trimEnd().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { mode, sequence: 2, elapsedMs: 1000, caseId: null }, { mode, sequence: 9, elapsedMs: 4000, caseId: 'ready' },
    ]);
    for (const other of modes.filter(candidate => candidate !== mode)) {
      await expect(writeShiftBundle({ ...initial, events: [{ ...initial.events[0]!, mode: other }] }))
        .rejects.toMatchObject({ code: 'SHIFT_MISMATCH' });
      await expect(writeShiftBundle({ ...initial, cases: [{ ...initial.cases[0]!, mode: other }], events: [] }))
        .rejects.toMatchObject({ code: 'SHIFT_MISMATCH' });
    }
    await expect(writeShiftBundle({ ...initial, events: [initial.events[0]!, { ...initial.events[1]!, shiftId: 'other-shift' }] }))
      .rejects.toMatchObject({ code: 'SHIFT_MISMATCH' });
  });

  it.each([
    { kind: 'IDLE_HEARTBEAT' }, { kind: 'idleHeartbeat' }, { kind: 'tick' }, { elapsedMs: 21_600_000 },
    { sequence: 2 }, { sequence: 1 }, { caseId: 'unknown' }, { ts: '2026-12-20T03:00:00.000Z' }, { ts: '2026-12-20T09:00:00Z' },
  ])('fails on synthetic, orphaned or unordered event evidence: %j', async changes => {
    const initial = fixture('live');
    await expect(writeShiftBundle({ ...initial, events: [initial.events[0]!, { ...initial.events[1]!, ...changes }] }))
      .rejects.toMatchObject({ code: 'INVALID_EVENT' });
    expect(await readdir(directory)).toEqual([]);
  });

  it('also rejects a rehashed timeline that asserts the wrong mode', async () => {
    const initial = fixture('drill');
    await writeShiftBundle(initial);
    const log = await file(initial.outputDir, 'events.jsonl');
    await replaceArtifact(initial.outputDir, 'events.jsonl', log.replace('"mode":"drill"', '"mode":"live"'));
    await expect(verifyShiftBundle(initial.outputDir)).rejects.toMatchObject({ code: 'SHIFT_MISMATCH' });
  });

  it('rejects reversed clocks, charged local budgets and duplicate case IDs', async () => {
    const initial = fixture();
    for (const shift of [{ ...initial.shift, endedAtUtc: '2026-12-19T03:01:00Z' },
      { ...initial.shift, budget: { ...initial.shift.budget, paidSpendUsdCents: 5 } }]) {
      await expect(writeShiftBundle({ ...initial, shift })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    await expect(writeShiftBundle({ ...initial, cases: [...initial.cases, { ...initial.cases[0]!, caseId: 'PENDING-MAIN' }] }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('D12: offline HTML and public-only links', () => {
  it('renders hostile logs inert and only links to existing bundle artifacts or static anchors', async () => {
    const initial = fixture();
    const bad = '<script>alert(1)</script> <img src=x onerror="alert(1)"> https://example.invalid/a /home/user/private/plan.json';
    const challenge = { status: 'COMPLETE' as const, verdict: 'fail' as const, limitation: bad,
      privateReplay: { bareValue: 'private-replay-value' }, privateInputs: ['private-test-value'], privatePlan: '/home/user/private/plan.json',
      seed: 20261220, reserveHashes: ['sealed-reserve-hash'] };
    await writeShiftBundle({ ...initial, cases: initial.cases.map(entry => entry.caseId === 'held' ?
      { ...entry, reason: bad, nextAction: '<a href="javascript:alert(1)">unsafe</a>', challenge } : entry) });
    const html = await file(initial.outputDir, 'report.html');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(html).toContain('&lt;a href=&quot;javascript:alert(1)&quot;&gt;');
    expect(html).not.toMatch(/<(?:script|img|iframe|link|object|base)\b|https?:\/\/|(?:href|src)=(?:"|')\s*(?:\/|javascript:)/iu);
    const files = await bytesForBundle(initial.outputDir);
    const hrefs = [...html.matchAll(/<a href="([^"]+)"/gu)].map(([, url]) => url);
    expect(hrefs).toContain('cases/held/challenge.json');
    expect(hrefs.every(url => url === '#cases' || files.has(url!))).toBe(true);
    expect(hrefs).not.toContain('cases/held/private.json');
    for (const value of files.values()) expect(value.toString()).not.toMatch(/private-test-value|private-replay-value|sealed-reserve-hash|\/home\/user/u);
    for (const required of ['<header>', '<nav ', '<main>', '<footer>', ':focus-visible', 'prefers-reduced-motion:reduce',
      'max-width:768px', 'overflow-wrap:anywhere', '#faf8f5', '#1f2937', '#0f766e', '#b45309', '#b91c1c']) expect(html).toContain(required);
    await expect(verifyShiftBundle(initial.outputDir)).resolves.toMatchObject({ fileCount: files.size });
  });

  it.each(['<script>alert(1)</script>', '<a href="https://example.invalid">out</a>', '<img src="./private.json">',
    '<a href="javascript&#58;alert(1)">out</a>', '<style>@import "//example.invalid";</style>'])(
    'rejects foreign HTML even if it is rehashed: %s', async injected => {
      const { outputDir } = fixture();
      await writeShiftBundle(fixture());
      const html = await file(outputDir, 'report.html');
      await replaceArtifact(outputDir, 'report.html', html.replace('</body>', `${injected}</body>`));
      await expect(verifyShiftBundle(outputDir)).rejects.toMatchObject({ code: 'UNSAFE_HTML' });
    });
});

describe('D13: export redaction and fail-closed integrity', () => {
  const fakeCredentials = ['ghp_fakeSample', 'gho_fakeSample', 'github_pat_fakeSample', 'Bearer fake.sample-123',
    'Basic ZmFrZTpzYW1wbGU=', 'sk-fake_sample', 'AIzaFakeSample', 'token=fake-sample', 'secret="fixture sample"',
    "password='fixture sample'", 'api_key=fake.sample'];
  const fakePaths = ['/home/user/fake-plan.json', '/Users/user/project', '/workspace/private/log', '/tmp/a', '/etc/passwd', '/custom/dir/secret.key', '/dir/file.json', '/a/b/c', 'C:\\Users\\user\\sealed.txt',
    'file:///home/user/fake-plan.json'];
  const fields = ['privateInputs', 'reserveInputs', 'privateHashes', 'reserveHashes', 'seed', 'privatePlan'];

  it.each([...fakeCredentials, ...fakePaths])('redacts the whole sensitive marker in %s', marker => {
    expect(scanForLeaks(marker)).not.toEqual([]);
    expect(redactPublicText(`prefix ${marker} suffix`)).toBe('prefix REDACTED suffix');
    expect(scanForLeaks(redactPublicText(marker))).toEqual([]);
  });

  it.each(['/P+p+/g', "/P+p+|P+|p+|''|'(''|[^'])+('|$)|./g", '/([Z+-].*)$/', '/[T ]/',
    '"/04/1986"', '04/04/1986', 'deterministic seed value'])('preserves benign evidence %s', evidence => {
    expect(scanForLeaks(evidence)).toEqual([]);
    expect(redactPublicText(evidence)).toBe(evidence);
  });

  it('drops private fields recursively, including nested arrays, while leaving public values intact', () => {
    const input = { public: ['result', { ...Object.fromEntries(fields.map(key => [key, 'private-value'])),
      private_inputs: ['another-private-value'], message: `log ${fakeCredentials[0]}` }], count: 6, complete: true };
    expect(redactPublicValue(input)).toEqual({ public: ['result', { message: 'log REDACTED' }], count: 6, complete: true });
    for (const field of fields) {
      expect(redactPublicText(`${field}: ["private-value"]`)).toBe('REDACTED');
      expect(scanForLeaks(`{"${field}":"private-value"}`)).toContain('PRIVATE_FIELD');
    }
    expect(scanForLeaks('{"\\u0073eed":23}')).toContain('PRIVATE_FIELD');
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(() => redactPublicValue(cyclic)).toThrow('INVALID_PUBLIC_VALUE');
  });

  it('redacts credentials and paths before serialization, Markdown, HTML, and checksums', async () => {
    const initial = fixture();
    const summary = [...fakeCredentials, ...fakePaths].join(' · ');
    await writeShiftBundle({ ...initial, events: [{ ...initial.events[0]!, summary }],
      shift: { ...initial.shift, targetRepo: `fixture/repo ${fakePaths[0]}` },
      cases: initial.cases.map(entry => entry.caseId === 'held' ? { ...entry, reason: summary } : entry) });
    const all = await bytesForBundle(initial.outputDir);
    for (const bytes of all.values()) {
      const content = bytes.toString();
      expect(scanForLeaks(content)).toEqual([]);
      for (const marker of [...fakeCredentials, ...fakePaths]) expect(content).not.toContain(marker);
    }
    expect(await file(initial.outputDir, 'events.jsonl')).toContain('REDACTED');
    await expect(verifyShiftBundle(initial.outputDir)).resolves.toMatchObject({ fileCount: all.size });
  });

  it.each([['checksums.sha256', 'MISSING_CHECKSUMS'], ['cases/held/history.json', 'MISSING_FILE']])(
    'fails when %s is missing', async (path, code) => {
      const input = fixture();
      await writeShiftBundle(input);
      await rm(join(input.outputDir, path));
      await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code });
    });

  it('fails for an unlisted file and for altered bytes', async () => {
    const input = fixture();
    await writeShiftBundle(input);
    const unknown = join(input.outputDir, 'unknown.json');
    await writeFile(unknown, '{}');
    await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'UNLISTED_FILE' });
    await rm(unknown);
    const outcome = await file(input.outputDir, 'cases/held/outcome.json');
    await writeFile(join(input.outputDir, 'cases/held/outcome.json'), outcome.replace('HELD', 'STALE'));
    await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  it.each(['password=fake', 'ghp_fakeSample', 'Bearer fakeSample', '/home/user/private', '{"privateInputs":["private"]}',
    '{"message":"\\u0067hp_fakeSample"}'])('rejects a rehashed artifact with a leak: %s', async leaked => {
    const input = fixture();
    await writeShiftBundle(input);
    await replaceArtifact(input.outputDir, 'cases/held/challenge.json', leaked);
    await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'LEAK_DETECTED' });
  });

  it('rejects a forged summary or manifest total even when rehashed', async () => {
    const input = fixture();
    await writeShiftBundle(input);
    for (const path of ['summary.json', 'manifest.json', 'cases/held/outcome.json']) {
      const original = await file(input.outputDir, path);
      await replaceArtifact(input.outputDir, path, path === 'cases/held/outcome.json' ? original.replace('HELD', 'STALE') :
        original.replace('"held":1', '"held":2'));
      await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'TOTALS_MISMATCH' });
      await replaceArtifact(input.outputDir, path, original);
    }
  });

  it.each(['../not-in-bundle.json', '/not-in-bundle.json', 'cases/../report.md', 'checksums.sha256'])(
    'rejects an inventory path outside the supported artifact layout: %s', async path => {
      const input = fixture();
      await writeShiftBundle(input);
      const original = await file(input.outputDir, 'checksums.sha256');
      await writeFile(join(input.outputDir, 'checksums.sha256'), `${sha256('forged')}  ${path}\n${original}`);
      await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'INVALID_CHECKSUMS' });
    });

  it('rejects missing case artifacts even when removed from the inventory', async () => {
    const input = fixture();
    await writeShiftBundle(input);
    await rm(join(input.outputDir, 'cases/held/challenge.json'));
    await refreshInventory(input.outputDir);
    await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'MISSING_FILE' });
  });

  it('rejects symlinks and non-UTF-8 evidence rather than exporting arbitrary file content', async () => {
    const input = fixture();
    await writeShiftBundle(input);
    const summary = join(input.outputDir, 'summary.json');
    const outside = join(directory, 'outside.json');
    await writeFile(outside, await readFile(summary));
    await rm(summary);
    await symlink(outside, summary);
    await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    await rm(summary);
    await replaceArtifact(input.outputDir, 'summary.json', Buffer.from([0xff]));
    await expect(verifyShiftBundle(input.outputDir)).rejects.toMatchObject({ code: 'INVALID_ARTIFACT' });
  });
});
