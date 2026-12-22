export const dashboardHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Safety Net · Shift evidence</title><link rel="stylesheet" href="/dashboard.css"><script src="/dashboard.js" defer></script></head>
<body><a class="skip" href="#evidence">Skip to evidence</a><header><h1>Safety Net · Shift evidence</h1>
<p>Stored, sealed evidence. This view does not run checks or modify cases.</p>
<label for="shift">Shift</label> <select id="shift"><option value="">No shift selected</option></select>
<p id="status" role="status">Loading sealed shifts…</p></header>
<main id="evidence" tabindex="-1"><section aria-labelledby="summary-heading"><h2 id="summary-heading">Shift summary</h2><dl id="summary"></dl></section>
<section aria-labelledby="cases-heading"><h2 id="cases-heading">Cases</h2><ul id="cases"></ul></section>
<section aria-labelledby="events-heading"><h2 id="events-heading">Recorded events</h2><ol id="events"></ol></section>
<section aria-labelledby="artifacts-heading"><h2 id="artifacts-heading">Public artifacts</h2><ul id="artifacts"></ul></section></main>
<footer>Loopback only · no external resources</footer></body></html>`;

export const dashboardCss = `:root{color-scheme:light;--paper:#faf8f5;--ink:#1f2937;--teal:#0f766e;--amber:#b45309;--red:#b91c1c}
*{box-sizing:border-box}body{margin:auto;max-width:90rem;padding:clamp(1rem,4vw,3rem);background:var(--paper);color:var(--ink);font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
header,footer{padding:.5rem 0}a{color:var(--teal)}.skip:not(:focus){position:absolute;clip-path:inset(50%)}
:focus-visible{outline:3px solid var(--teal);outline-offset:4px}select{font:inherit;max-width:100%}
main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}section{min-width:0;border:1px solid #d6d3d1;border-radius:.6rem;padding:1rem}
h1,h2{line-height:1.2;margin:.2em 0 .6em}li+li{margin-top:.5rem}dd{margin-inline-start:1rem}
.badge{display:inline-block;padding:.15rem .45rem;border-radius:.3rem;background:var(--amber);color:white}.good{background:var(--teal)}.failed{background:var(--red)}
@media(max-width:768px){main{grid-template-columns:minmax(0,1fr)}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none;transition:none;scroll-behavior:auto}}
`;

export const dashboardJs = `"use strict";
const byId = id => document.getElementById(id);
const picker = byId('shift');
const api = '/api/v1/';
let generation = 0;
let cursor = null;
let polling = false;
function text(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}
async function json(path) {
  const response = await fetch(api + path, { cache: 'no-store' });
  if (!response.ok) throw new Error('Evidence unavailable (' + response.status + ').');
  return response.json();
}
const selected = () => 'shifts/' + encodeURIComponent(picker.value);
const status = message => { byId('status').textContent = message; };
function showSummary(data) {
  const { manifest, summary } = data;
  const rows = { Mode: manifest.mode, Target: manifest.targetRepo, Revision: manifest.targetRevision,
    Start: manifest.startedAtUtc, End: manifest.endedAtUtc, Total: summary.counts.total,
    Eligible: summary.counts.eligible, Investigated: summary.counts.investigated, Held: summary.counts.held,
    'Ready for review': summary.counts.readyForReview, 'Confirmed on main': summary.counts.confirmedFixed,
    Carryover: summary.counts.carryover, 'Local requests': summary.budget.totalLocalRequests ?? 'unknown' };
  const list = byId('summary');
  for (const [label, value] of Object.entries(rows)) list.append(text('dt', label), text('dd', String(value)));
}
function showCases(data) {
  const list = byId('cases');
  if (!data.total) list.append(text('li', 'No case evidence was recorded.'));
  for (const entry of data.cases) {
    const good = entry.outcome === 'CONFIRMED_FIXED';
    const failed = entry.outcome === 'INFRA_FAILED';
    const badge = text('span', (good ? '✓ ' : failed ? '✕ ' : '◆ ') + entry.outcome.replaceAll('_', ' '));
    badge.className = 'badge' + (good ? ' good' : failed ? ' failed' : '');
    const row = document.createElement('li');
    row.append(text('code', entry.caseId), text('span', ' '), badge, text('p', entry.reason));
    list.append(row);
  }
  if (data.total > data.cases.length) list.append(text('li', 'Showing ' + data.cases.length + ' of ' + data.total + ' cases.'));
}
function showArtifacts(artifacts) {
  for (const item of artifacts) {
    if (!/^[a-f0-9]{64}$/.test(item.digest)) continue;
    const link = text('a', item.path);
    link.href = api + 'artifacts/' + item.digest;
    const row = document.createElement('li');
    row.append(link);
    byId('artifacts').append(row);
  }
}
async function updateEvents(version) {
  const query = cursor === null ? '' : '?after=' + cursor;
  const page = await json(selected() + '/events' + query);
  if (version !== generation) return;
  const list = byId('events');
  if (cursor === null) list.replaceChildren();
  for (const event of page.events) {
    if (cursor !== null && event.sequence <= cursor) continue;
    cursor = event.sequence;
    list.append(text('li', event.sequence + ' · ' + event.kind + ' · ' + event.summary));
  }
  if (cursor === null) list.append(text('li', 'No recorded events.'));
}
async function selectShift() {
  const version = ++generation;
  cursor = null;
  polling = false;
  for (const id of ['summary', 'cases', 'events', 'artifacts']) byId(id).replaceChildren();
  if (!picker.value) { status('No shift selected.'); return; }
  status('Loading stored shift…');
  try {
    const [data, cases] = await Promise.all([json(selected()), json(selected() + '/cases')]);
    if (version !== generation) return;
    showSummary(data);
    showCases(cases);
    showArtifacts(data.artifacts);
    await updateEvents(version);
    if (version === generation) { polling = true; status(data.manifest.mode + ' · verified stored evidence'); }
  } catch (error) { if (version === generation) status(error.message); }
}
async function refreshShifts() {
  const data = await json('shifts');
  if (!data.total) { status('No sealed shifts.'); return; }
  for (const { manifest } of data.shifts) {
    const option = text('option', manifest.mode + ' · ' + manifest.shiftId);
    option.value = manifest.shiftId;
    picker.append(option);
  }
  picker.value = data.shifts[0].manifest.shiftId;
  await selectShift();
}
picker.addEventListener('change', selectShift);
refreshShifts().catch(error => status(error.message));
let busy = false;
setInterval(async () => {
  if (busy || !polling) return;
  const version = generation;
  busy = true;
  try { await updateEvents(version); }
  catch (error) { if (version === generation) status(error.message); }
  finally { busy = false; }
}, 2500);
`;
