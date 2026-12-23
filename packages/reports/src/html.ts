import type { Manifest, PublicCase, Summary } from './model.js';
import { caseDetails, casePath, regressionNotes, reportOverview } from './report.js';

const entities: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value: string): string {
  return value.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|\bwww\.)[^\s<>"']*/giu, 'REMOTE_URL_OMITTED')
    .replace(/[&<>"']/gu, char => entities[char]!);
}

function badge(outcome: PublicCase['outcome']): string {
  if (outcome === 'CONFIRMED_FIXED') return '<span class="badge confirmed">✓ Confirmed fixed</span>';
  if (outcome === 'INFRA_FAILED') return '<span class="badge failed">✕ Infrastructure failed</span>';
  return `<span class="badge review">◆ ${escapeHtml(outcome.replaceAll('_', ' ').toLowerCase())}</span>`;
}

const css = `
:root{color-scheme:light;--paper:#faf8f5;--ink:#1f2937;--teal:#0f766e;--amber:#b45309;--red:#b91c1c}
*{box-sizing:border-box}
body{max-width:90rem;margin:auto;padding:clamp(1rem,3vw,3rem);background:var(--paper);color:var(--ink);font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.2;margin-block:0 0.65em}h1{font-size:clamp(1.65rem,4vw,3rem)}
main{display:grid;gap:1rem;grid-template-columns:repeat(2,minmax(0,1fr));margin-block:1rem}
section,article{border:1px solid #d6d3d1;border-radius:0.65rem;padding:1rem;min-width:0}
article+article{margin-top:0.75rem}.wide{grid-column:1/-1}
nav,article div{display:flex;gap:0.75rem;flex-wrap:wrap}
nav a,article a{padding:0.25rem 0}a{color:var(--teal);text-underline-offset:0.18em}
:focus-visible{outline:3px solid var(--teal);outline-offset:4px}
code{font-family:ui-monospace,monospace}.badge{color:#fff;border-radius:0.4rem;padding:0.25rem 0.55rem;display:inline-block}
.confirmed{background:var(--teal)}.review{background:var(--amber)}.failed{background:var(--red)}
ul{padding-inline-start:1.4rem;margin-block:0.4rem}footer{border-top:1px solid #d6d3d1;padding-top:1rem}
@media(max-width:768px){main{grid-template-columns:minmax(0,1fr)}body{padding:1rem}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{scroll-behavior:auto;transition:none;animation:none}}
`;

function card(entry: PublicCase, legacy: boolean): string {
  return `<article><h3><code>${escapeHtml(entry.caseId)}</code></h3>${badge(entry.outcome)}
<p>${escapeHtml(entry.reason)}</p><ul>${[...legacy ? [] : caseDetails(entry), ...regressionNotes(entry)].map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul>
<div><a href="${escapeHtml(casePath(entry.caseId, 'outcome'))}">Outcome</a>
<a href="${escapeHtml(casePath(entry.caseId, 'history'))}">History</a>
<a href="${escapeHtml(casePath(entry.caseId, 'challenge'))}">Challenge</a></div></article>`;
}

/** The only links in the offline renderer are fixed anchors and validated, bundle-relative artifacts. */
export function renderHtml(manifest: Manifest, summary: Summary, cases: readonly PublicCase[]): string {
  const overview = reportOverview(manifest, summary, cases);
  const section = (title: string, lines: readonly string[]) => `<section><h2>${escapeHtml(title)}</h2><ul>${lines.map(line =>
    `<li>${escapeHtml(line)}</li>`).join('')}</ul></section>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Safety Net Morning Report</title><style>${css}</style></head>
<body><header><p>Safety Net · Morning Report</p><h1>${escapeHtml(overview.headline)}</h1>
<nav aria-label="Report evidence"><a href="#cases">Case outcomes</a><a href="events.jsonl">Evidence log</a>
<a href="manifest.json">Shift manifest</a><a href="checksums.sha256">Checksums</a></nav></header>
<main>${section('Review first', overview.review)}${section('Shift and mode isolation', overview.shift)}
<section id="cases" class="wide"><h2>Case outcomes</h2>${cases.length ? cases.map(entry => card(entry, summary.counts.prPending === undefined)).join('\n') : '<p>No case evidence was recorded.</p>'}</section>
${section('Held and carryover', overview.withheld)}${section('Regression checks', overview.regression)}
${section('Post-merge status', overview.postMerge)}${section('Overnight usage', overview.budget)}</main>
<footer>Static offline report · Links stay inside this bundle.</footer></body></html>
`;
}
