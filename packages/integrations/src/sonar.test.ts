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
