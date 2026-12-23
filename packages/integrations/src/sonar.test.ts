import { expect, it, vi } from 'vitest';
import { pollSonar } from './sonar-poll.js';
import { parseScannerReport, SonarClient } from './sonar.js';
import { RemoteError } from './http.js';

const projectKey = 'fixture_project';
const host = 'https://sonarcloud.io';
const report = `projectKey=${projectKey}\nceTaskId=ce_1\nserverUrl=${host}\nceTaskUrl=https://invalid.example/api/ce/task?id=ce_1\n`;
const scanner = parseScannerReport(report);
const token = 'local-fake-token';

it.each(['https://sonarcloud.io.evil.example', 'https://sonarcloud.io@evil.example', 'http://sonarcloud.io',
  'https://sonarcloud.io:443', 'https://sonarcloud.io/a', 'https://sonarqube.us'])('rejects unapproved report origin %s', server => {
  expect(() => parseScannerReport(report.replace(host, server))).toThrow('UNAPPROVED_TARGET');
});

it('probes the immutable task on expiry, but never beyond the shift deadline', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ task: { id: scanner.ceTaskId, componentKey: projectKey, status: 'SUCCESS', analysisId: 'a1' } }))
    .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK', conditions: [] } }));
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  const clock = { now: () => 2000, random: () => 0.5, sleep: vi.fn(async () => {}) };
  const options = { deadline: 1000, shiftDeadline: 2001, clock, probeOnExpiry: true };
  await expect(pollSonar(sonar, scanner, { ...options, shiftDeadline: 2000 })).rejects.toThrow('POLL_TIMEOUT');
  expect(transport).not.toHaveBeenCalled();
  await expect(pollSonar(sonar, scanner, options)).rejects.toThrow('TRANSIENT');
  await expect(pollSonar(sonar, scanner, options)).resolves.toMatchObject({ status: 'COMPUTED', analysisId: 'a1' });
  expect(transport).toHaveBeenCalledTimes(3);
  expect(clock.sleep).not.toHaveBeenCalled();
});

it('never follows a redirect or uses the URL from report-task.txt', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://invalid.example/' } }));
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.readTask(scanner)).rejects.toThrow('REJECTED');
  expect(String(transport.mock.calls[0]?.[0])).toBe(`${host}/api/ce/task?id=ce_1`);
  expect(transport.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual', headers: { Authorization: `Bearer ${token}` } });
  expect(() => new SonarClient({ projectKey, token, fetch: transport, host: 'https://invalid.example' })).toThrow('UNAPPROVED_TARGET');
  expect(transport).toHaveBeenCalledTimes(1);
});

it('resolves and validates only the exact CE task and quality gate ID, with server-directed backoff', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
  const task = { id: 'ce_1', componentKey: projectKey };
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '9' } }))
    .mockResolvedValueOnce(Response.json({ task: { ...task, status: 'PENDING' } }))
    .mockResolvedValueOnce(Response.json({ task: { ...task, status: 'IN_PROGRESS' } }))
    .mockResolvedValueOnce(Response.json({ task: { ...task, status: 'SUCCESS', analysisId: 'a1' } }))
    .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK', conditions: [] } }));
  const sonar = new SonarClient({ projectKey, token, clock, fetch: transport });
  await expect(pollSonar(sonar, scanner, { deadline: 900_000, clock })).resolves.toMatchObject({ status: 'COMPUTED', analysisId: 'a1' });
  expect(sleeps).toEqual([9000, 5000, 10000]);
  expect(transport.mock.calls.slice(0, 4).every(([url]) => String(url).endsWith('/api/ce/task?id=ce_1'))).toBe(true);
  expect(String(transport.mock.calls.at(-1)?.[0])).toBe(`${host}/api/qualitygates/project_status?analysisId=a1`);
});

it('bounds transient reads to three retries and enforces a persisted deadline', async () => {
  let now = 0;
  const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 503 }));
  const sonar = new SonarClient({ projectKey, token, clock, fetch: transport });
  await expect(pollSonar(sonar, scanner, { deadline: 900_000, clock })).rejects.toMatchObject({ reason: 'TRANSIENT' });
  expect(transport).toHaveBeenCalledTimes(4);
  await expect(pollSonar(sonar, scanner, { deadline: now, clock })).rejects.toMatchObject({ reason: 'POLL_TIMEOUT' });
  expect(transport).toHaveBeenCalledTimes(4);
});

it('paginates active PR issues with the approved project and can resolve an exact main revision', async () => {
  const merge = 'a'.repeat(40);
  const transport = vi.fn<typeof fetch>().mockImplementation(async raw => {
    const url = new URL(String(raw));
    if (url.pathname === '/api/project_analyses/search') {
      expect(url.searchParams.get('branch')).toBe('main');
      expect(url.searchParams.get('project')).toBe(projectKey);
      return Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 2 },
        analyses: [{ key: 'old', revision: 'b'.repeat(40) }, { key: 'exact', revision: merge }] });
    }
    expect(url.searchParams.get('componentKeys')).toBe(projectKey);
    expect(url.searchParams.get('issueStatuses')).toBe('OPEN,CONFIRMED');
    expect(url.searchParams.get('pullRequest')).toBe('7');
    const pageIndex = Number(url.searchParams.get('p'));
    return Response.json({ paging: { pageIndex, pageSize: 100, total: 101 },
      issues: Array.from({ length: pageIndex === 1 ? 100 : 1 }, (_, index) => ({ key: `${pageIndex}_${index}`, project: projectKey,
        rule: 'ts:S1', component: `${projectKey}:a.ts`, issueStatus: 'OPEN' })) });
  });
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.searchIssues({ pullRequest: 7 })).resolves.toHaveLength(101);
  await expect(sonar.findMainAnalysis(merge)).resolves.toEqual({ key: 'exact', revision: merge });
});

it('restarts a changed main snapshot, holds if it moves again, and rejects malformed or cross-project responses', async () => {
  const analysisPage = (key: string) => Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 1 }, analyses: [{ key }] });
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(analysisPage('first'))
    .mockResolvedValueOnce(Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] }))
    .mockResolvedValueOnce(analysisPage('second'))
    .mockResolvedValueOnce(analysisPage('second'))
    .mockResolvedValueOnce(Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] }))
    .mockResolvedValueOnce(analysisPage('third'))
    .mockResolvedValueOnce(Response.json({ task: { id: 'ce_1', status: 'SUCCESS', componentKey: 'other' } }))
    .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'UNKNOWN' } }));
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.searchIssues({ active: false, issueKey: 'original' })).rejects.toEqual(new RemoteError('TRANSIENT'));
  const query = new URL(String(transport.mock.calls[1]?.[0])).searchParams;
  expect(query.get('issues')).toBe('original');
  expect(query.has('issueStatuses')).toBe(false);
  expect(String(transport.mock.calls[4]?.[0])).toBe(String(transport.mock.calls[1]?.[0]));
  await expect(sonar.readTask(scanner)).rejects.toThrow('INVALID_RESPONSE');
  await expect(sonar.qualityGate('a1')).rejects.toThrow('INVALID_RESPONSE');
});

it.each([
  ['oversize', 'x'.repeat(16_385)], ['duplicate', `${report}ceTaskId=other\n`],
  ['malformed', `${report}not-an-entry\n`], ['missing ID', `projectKey=${projectKey}\nserverUrl=${host}\n`],
  ['untrusted host', `projectKey=${projectKey}\nceTaskId=task\n`],
])('rejects %s scanner metadata before making any request', (kind, metadata) => {
  expect(() => parseScannerReport(metadata)).toThrow(kind === 'untrusted host' ? 'UNAPPROVED_TARGET' : 'INVALID_RESPONSE');
});

it('rejects a task from another configured region or project without sending credentials', async () => {
  const transport = vi.fn<typeof fetch>();
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.readTask({ ...scanner, serverUrl: 'https://sonarqube.us' })).rejects.toThrow('UNAPPROVED_TARGET');
  await expect(sonar.readTask({ ...scanner, projectKey: 'Fixture_project' })).rejects.toThrow('UNAPPROVED_TARGET');
  expect(transport).not.toHaveBeenCalled();
});

it('accepts a legacy reopened active issue and refuses closed or misclassified records', async () => {
  const row = { key: 'case', project: projectKey, rule: 'ts:S1', component: `${projectKey}:a.ts` };
  const page = (issues: unknown[]) => Response.json({ paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues });
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(page([{ ...row, status: 'REOPENED' }]))
    .mockResolvedValueOnce(page([{ ...row, issueStatus: 'REOPENED' }]))
    .mockResolvedValueOnce(page([{ ...row, issueStatus: 'FIXED' }]))
    .mockResolvedValueOnce(page([{ ...row, issueStatus: 'OPEN', project: 'foreign-project' }]))
    .mockResolvedValueOnce(page([{ ...row, issueStatus: 'OPEN', key: 'wrong-key' }]))
    .mockResolvedValueOnce(page([{ ...row, issueStatus: 'OPEN', rule: 'ts:S2' }]))
    .mockResolvedValueOnce(page([row]));
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.searchIssues({ pullRequest: 2 })).resolves.toMatchObject([{ status: 'REOPENED' }]);
  for (let i = 0; i < 6; i++) {
    await expect(sonar.searchIssues({ pullRequest: 2, issueKey: 'case', rule: 'ts:S1' })).rejects.toThrow('INVALID_RESPONSE');
  }
});

it.each(['duplicate key', 'changed total', 'wrong page', 'wrong page size', 'incomplete', 'oversized'])('refuses unsafe Sonar pagination (%s)', async variant => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ key: `row${i}`, project: projectKey, rule: 'ts:S1', component: `${projectKey}:a.ts`, issueStatus: 'OPEN' }));
  const first = { pageIndex: variant === 'wrong page' ? 2 : 1, pageSize: variant === 'wrong page size' ? 99 : 100, total: variant === 'oversized' ? 10_001 : 101 };
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ paging: first, issues: variant === 'incomplete' ? rows.slice(1) : rows }))
    .mockResolvedValueOnce(Response.json({ paging: { pageIndex: 2, pageSize: 100, total: variant === 'changed total' ? 102 : 101 }, issues: [rows[0]] }));
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.searchIssues({ pullRequest: 4 })).rejects.toThrow('INVALID_RESPONSE');
  expect(transport).toHaveBeenCalledTimes(['duplicate key', 'changed total'].includes(variant) ? 2 : 1);
});

it('keeps the main search bracket for general inventory and refuses to search a missing snapshot', async () => {
  const revision = 'f'.repeat(40);
  const analyses = (...rows: unknown[]) => Response.json({ paging: { pageIndex: 1, pageSize: 100, total: rows.length }, analyses: rows });
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(analyses({ key: 'main', revision }))
    .mockResolvedValueOnce(Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] }))
    .mockResolvedValueOnce(analyses({ key: 'main', revision })).mockResolvedValueOnce(analyses()).mockResolvedValueOnce(analyses());
  const sonar = new SonarClient({ projectKey, token, fetch: transport });
  await expect(sonar.searchIssues({})).resolves.toEqual([]);
  await expect(sonar.searchIssues({})).rejects.toThrow('MISSING');
  await expect(sonar.findMainAnalysis(revision)).resolves.toBeUndefined();
});

it.each([{ pageIndex: 2, pageSize: 100, total: 1 }, { pageIndex: 1, pageSize: 50, total: 1 }, { pageIndex: 1, pageSize: 100, total: 2 }])(
  'rejects a malformed latest-analysis page before exposing a snapshot (%j)', async paging => {
    const revision = 'e'.repeat(40);
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ paging, analyses: [{ key: 'main', revision }] }));
    const sonar = new SonarClient({ projectKey, token, fetch: transport });
    const read = vi.fn();
    await expect(sonar.readMainSnapshot(revision, read)).rejects.toThrow('INVALID_RESPONSE');
    expect(read).not.toHaveBeenCalled();
  });
