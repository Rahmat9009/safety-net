import { isWithheld, type Manifest, type PublicCase, type Summary } from './model.js';

export const casePath = (caseId: string, kind: 'outcome' | 'history' | 'challenge') => `cases/${caseId}/${kind}.json`;
export const followupNote = 'Post-shift confirmations are separate addenda. They do not change this shift’s recorded outcomes.';

const measured = (value: number | null | undefined) => value ?? 'unknown';
function paid(cents: number | null): string {
  if (cents === null) return 'unknown';
  if (cents === 0) return '$0';
  const exact = BigInt(cents);
  return `$${exact / 100n}.${(exact % 100n).toString().padStart(2, '0')}`;
}

function firstDecision(cases: readonly PublicCase[], legacy: boolean): { headline: string; review: string[] } {
  const ready = cases.find(entry => entry.outcome === 'READY_FOR_REVIEW');
  const confirmed = cases.find(entry => entry.outcome === 'CONFIRMED_FIXED');
  if (ready) {
    return { headline: `${confirmed ? `Main fix confirmed for ${confirmed.caseId}. ` : ''}Review ${ready.caseId} first.`,
      review: [[ready.issue, ready.symbol].filter(Boolean).join(' · ') || ready.caseId, ready.reason,
        ...(ready.review?.missedBehavior ? [`Missed behavior: ${ready.review.missedBehavior}`] : []),
        ...(ready.review?.newTest ? [`New test: ${ready.review.newTest}`] : []),
        ...(ready.review?.checks?.length ? [`Passed checks: ${ready.review.checks.join(', ')}`] : [])] };
  }
  const pending = legacy ? undefined : cases.find(entry => entry.outcome === 'PR_PENDING');
  const next = pending ?? cases.find(isWithheld) ?? cases.find(entry => entry.outcome === 'CARRYOVER') ?? cases[0];
  return { headline: confirmed ? `Main fix confirmed for ${confirmed.caseId}.` : 'No case is ready for review.',
    review: next ? [`${next.caseId}: ${next.reason}`, ...(pending ? caseDetails(pending) : []), `Next action: ${next.nextAction ?? 'inspect the recorded case evidence'}.`] :
      ['No case evidence was recorded. Next action: review target eligibility before another shift.'] };
}

export function reportOverview(manifest: Manifest, summary: Summary, cases: readonly PublicCase[]) {
  const { counts, budget } = summary;
  const { headline, review } = firstDecision(cases, counts.prPending === undefined);
  const faults = counts.faults;
  const duration = Date.parse(manifest.endedAtUtc) - Date.parse(manifest.startedAtUtc);
  return { headline: `Good morning. ${headline}`, review,
    shift: [`${manifest.mode.toUpperCase()} shift ${manifest.shiftId} · isolated timeline`,
      `${manifest.targetRepo} at ${manifest.targetRevision}`, `${manifest.startedAtUtc} to ${manifest.endedAtUtc} UTC`,
      ...(manifest.platformRevision ? [`Platform revision: ${manifest.platformRevision}`] : []),
      `Recorded wall-clock duration: ${duration} ms (not an unattended qualification claim).`,
      `${counts.investigated} investigated · ${counts.readyForReview} ready for review · ${counts.held} held`,
      counts.eligible ? `${counts.eligible} eligible findings out of ${counts.total} recorded cases.` : 'no eligible cases',
      `${counts.uniqueJobs} recorded unique jobs · ${counts.attempts} recorded attempts`],
    budget: [`Observed local calls: ${measured(budget.totalLocalRequests)}`, `Verified free calls: ${measured(budget.verifiedFreeRequests)}`,
      `Paid spend: ${paid(budget.paidSpendUsdCents)}`, `Failed calls: ${measured(budget.failedRequests)}`,
      ...(budget.uncertainRequests === undefined ? [] : [`Uncertain inference calls: ${measured(budget.uncertainRequests)}`]),
      ...(budget.failedMetadataRequests === undefined ? [] : [`Failed or uncertain metadata calls: ${budget.failedMetadataRequests}`]),
      ...(budget.tokens ? Object.entries(budget.tokens).map(([kind, amount]) => `Tokens (${kind}): ${measured(amount)}`) : []),
      ...(budget.requestsByRole ? Object.entries(budget.requestsByRole).map(([role, requests]) => `${role} inference calls: ${requests}`) : []),
      ...(budget.tirionSessions === undefined ? [] : [`Tirion sessions: ${budget.tirionSessions}`]),
      ...(budget.tirionMetadataRequests === undefined ? [] : [`Tirion metadata calls: ${budget.tirionMetadataRequests}`])],
    regression: [`Recorded mutation evidence: ${faults.coveredSurvivors} unique covered survivors · ${faults.newlyCaught} newly caught · ` +
        `${faults.uncovered} uncovered · ${faults.ambiguous} ambiguous · ${faults.timeouts} timeouts · ` +
        `${faults.invalid} invalid · ${faults.inconclusive} inconclusive`, `${counts.alreadyProtected} already protected cases`],
    withheld: [`${counts.withheld} withheld, including ${counts.held} held · ${counts.carryover} carryover`,
      ...cases.filter(entry => isWithheld(entry) || entry.outcome === 'CARRYOVER')
        .map(entry => `${entry.caseId} (${entry.outcome}): ${entry.reason}${entry.nextAction ? ` — Next: ${entry.nextAction}` : ''}`)],
    postMerge: [(counts.prPending === undefined ? '' : `${counts.prPending} PR pending checks · `) +
      `${counts.verifiedPrs} verified PR cases · ${counts.mergedPendingMain} merged, awaiting main analysis · ` +
      `${counts.confirmedFixed} confirmed fixed on main`, followupNote] };
}

export function caseDetails(entry: PublicCase): string[] {
  const { review, tirionSessions, proofSummary } = entry;
  let pr: string | undefined;
  if (review?.prUrl) {
    try {
      const url = new URL(review.prUrl);
      if (url.protocol === 'https:' && !url.username && !url.password) pr = /\/pull\/([1-9]\d*)\/?$/u.exec(url.pathname)?.[1];
    } catch { /* A non-URL receipt still has an outcome. */ }
  }
  return [
    ...(entry.issue ? [`Issue: ${entry.issue}`] : []), ...(entry.rule ? [`Rule: ${entry.rule}`] : []),
    ...(entry.symbol ? [`Symbol: ${entry.symbol}`] : []), ...(entry.filePath ? [`File: ${entry.filePath}`] : []),
    ...(review?.testCommit ? [`Commit A: ${review.testCommit}`] : []),
    ...(review?.repairCommit ? [`Commit B: ${review.repairCommit}`] : []),
    ...(tirionSessions?.length ? [`Tirion sessions: ${tirionSessions.length} · ` +
      `${tirionSessions.reduce((sum, session) => sum + session.requests, 0)} inference requests · ` +
      `${tirionSessions.reduce((sum, session) => sum + session.metadataRequests, 0)} metadata requests`] : []),
    ...(review?.checks?.length ? [`Passed checks: ${review.checks.join(', ')}`] : []),
    ...(proofSummary ? [`Proof: ${proofSummary.baselineRuns} baseline runs · ${proofSummary.additiveRuns} additive runs · ` +
      `${proofSummary.strengthenedRuns} strengthened runs · test-removal control restored survivor: ${proofSummary.removalRestoredSurvivor ? 'yes' : 'no'}`] : []),
    `Review status: ${entry.outcome}${pr ? ` · PR #${pr}` : ''}`,
  ];
}

export function regressionNotes(entry: PublicCase): string[] {
  const { history, challenge } = entry;
  const observations = challenge.status === 'COMPLETE' && challenge.comparisons ? Object.values(challenge.comparisons)
    .reduce((total, count) => total + count, 0) : undefined;
  return [
    history.status === 'NOT_RUN' ? 'Historian: NOT_RUN' : `Historian: ${history.status}` +
      `${history.searchedScope ? ` · scope: ${history.searchedScope}` : ''}` +
      `${history.priorScenarios ? ` · ${history.priorScenarios.length} verified prior scenarios` : ''}` +
      `${history.limitation ? ` · ${history.limitation}` : ''}`,
    challenge.status === 'NOT_RUN' ? 'Challenger: NOT_RUN' : `Challenger: ${challenge.verdict} · ` +
      `${measured(observations)} completed / ${measured(challenge.plannedDistinct)} planned distinct comparisons` +
      `${challenge.category ? ` · ${challenge.category}` : ''}${challenge.limitation ? ` · ${challenge.limitation}` : ''}`,
    ...(entry.faults ?? []).filter(fault => fault.disposition === 'NEWLY_CAUGHT').map(fault =>
      `${fault.faultId}: baseline survival — ${fault.baselineSurvival}; new test failure — ${fault.testFailure}`),
  ];
}

function mdText(value: string): string {
  return value.replace(/\s+/gu, ' ').replace(/[&<>[\]|`*_~\\]/gu, char => `&#${char.charCodeAt(0)};`);
}

function externalLink(label: string, raw: string | undefined): string[] {
  if (!raw || raw.includes('REDACTED')) return [];
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return [];
    return [`[${label}](<${url.href}>)`];
  } catch { return []; }
}

export function renderMarkdown(manifest: Manifest, summary: Summary, cases: readonly PublicCase[]): string {
  const overview = reportOverview(manifest, summary, cases);
  const section = (title: string, lines: readonly string[]) => [`## ${title}`, '', ...lines.map(line => `- ${mdText(line)}`), ''];
  return [`# ${mdText(overview.headline)}`, '', ...section('Shift and mode isolation', overview.shift),
    ...section('Review first', overview.review), '## Case outcomes', '', '| Case | Outcome | Reason | Evidence |',
    '| --- | --- | --- | --- |', ...cases.map(entry => {
      const links = [`[Outcome](${casePath(entry.caseId, 'outcome')})`, `[History](${casePath(entry.caseId, 'history')})`,
        `[Challenge](${casePath(entry.caseId, 'challenge')})`, ...externalLink('Issue', entry.review?.issueUrl),
        ...externalLink('PR', entry.review?.prUrl), ...externalLink('Replay', entry.review?.replayUrl), ...externalLink('SonarQube', entry.review?.sonarUrl)];
      return `| ${mdText(entry.caseId)} | ${entry.outcome} | ${mdText(entry.reason)} | ${links.join(' · ')} |`;
    }), '', ...(summary.counts.prPending === undefined ? [] : section('Case details', cases.flatMap(entry =>
      caseDetails(entry).map(detail => `${entry.caseId}: ${detail}`)))),
    ...section('Regression checks', [...overview.regression, ...cases.flatMap(entry => regressionNotes(entry)
      .map(note => `${entry.caseId}: ${note}`))]), ...section('Held and carryover', overview.withheld),
    ...section('Post-merge status', overview.postMerge), ...section('Overnight usage', overview.budget),
    '[Evidence log](events.jsonl) · [Shift manifest](manifest.json) · [Checksums](checksums.sha256)', ''].join('\n');
}
