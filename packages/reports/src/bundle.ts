import { link, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { bundleIo, checksumsFor, hasCode, inventoryName, listFiles, readEvidence, sha256 } from './files.js';
import { renderHtml } from './html.js';
import { assertFollowup, assertPublic, caseSchema, confirmationSchema, eventSchema, eventsText, jsonLine, makeManifest, makeSummary,
  orderedCases, parseWith, projectEvents, shiftSchema, ShiftBundleError, type CaseEvidence, type LateConfirmation, type PublicCase,
  type ShiftEvidence, type ShiftEvent } from './model.js';
import { casePath, renderMarkdown } from './report.js';

export interface WriteShiftBundleOptions {
  outputDir: string;
  shift: ShiftEvidence;
  cases: readonly CaseEvidence[];
  events: readonly ShiftEvent[];
  lateConfirmations?: readonly LateConfirmation[];
}

async function writeFlushed(path: string, content: string): Promise<void> {
  const file = await open(path, 'wx');
  try { await file.writeFile(content, 'utf8'); await file.sync(); }
  finally { await file.close(); }
}

async function existing(directory: string, files: ReadonlyMap<string, string>): Promise<boolean> {
  let paths: string[];
  try { paths = await listFiles(directory); }
  catch (error) { if (hasCode(error, 'ENOENT')) return false; throw error; }
  if (!paths.length) return false;
  if (paths.length !== files.size) throw new ShiftBundleError('SEALED_CONFLICT');
  for (const path of paths) {
    const content = files.get(path);
    if (content === undefined || !(await readEvidence(directory, path)).equals(Buffer.from(content))) {
      throw new ShiftBundleError('SEALED_CONFLICT');
    }
  }
  return true;
}

async function publish(directory: string, files: ReadonlyMap<string, string>): Promise<void> {
  if (await existing(directory, files)) return;
  await mkdir(dirname(directory), { recursive: true });
  // Private staging on the same volume keeps incomplete exports out of the final directory.
  const staging = await mkdtemp(join(dirname(directory), '.shift-bundle-'));
  try {
    for (const [path, content] of files) {
      const target = join(staging, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFlushed(`${target}.tmp`, content);
      await rename(`${target}.tmp`, target);
    }
    try { await rename(staging, directory); }
    catch (error) {
      if (!hasCode(error, 'EEXIST', 'ENOTEMPTY') || !(await existing(directory, files))) throw error;
    }
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function prepareAddenda(directory: string, shift: ShiftEvidence, cases: readonly PublicCase[], seal: string,
  confirmations: readonly LateConfirmation[]) {
  if (confirmations.length && basename(directory).toLowerCase() === 'followups') throw new ShiftBundleError('INVALID_FOLLOWUP');
  const byId = new Map(cases.map(entry => [entry.caseId, entry]));
  const seen = new Set<string>();
  return confirmations.map(raw => {
    const confirmation = parseWith(confirmationSchema, raw, 'INVALID_FOLLOWUP');
    assertFollowup(shift, byId.get(confirmation.caseId), confirmation);
    const foldedId = confirmation.confirmationId.toLowerCase();
    if (seen.has(foldedId)) throw new ShiftBundleError('INVALID_FOLLOWUP');
    seen.add(foldedId);
    const content = jsonLine({ ...confirmation, schemaVersion: 1, outcome: 'CONFIRMED_FIXED', shiftInventorySha256: seal });
    assertPublic(content);
    return { name: `${confirmation.confirmationId}.json`, content };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

async function appendAddendum(folder: string, name: string, content: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  if (!(await lstat(folder)).isDirectory()) throw new ShiftBundleError('UNSAFE_ENTRY');
  const staging = await mkdtemp(join(folder, '.addendum-'));
  const temporary = join(staging, name);
  try {
    await writeFlushed(temporary, content);
    // Unlike rename, linking into the final name cannot replace a concurrent writer's record.
    try { await link(temporary, join(folder, name)); }
    catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      // A concurrent publisher may not have removed its staging name yet.
      if (!(await readEvidence(folder, name, true)).equals(Buffer.from(content))) throw new ShiftBundleError('FOLLOWUP_CONFLICT');
    }
  } finally { await rm(staging, { recursive: true, force: true }); }
  return join(folder, name);
}

/** Publishes the immutable shift; late confirmations are sibling followups/<id>.json sidecars bound to its seal. */
export async function writeShiftBundle({ outputDir, shift: rawShift, cases: rawCases, events: rawEvents, lateConfirmations = [] }:
  WriteShiftBundleOptions) {
  return bundleIo(async () => {
    const directory = resolve(outputDir);
    const shift = parseWith(shiftSchema, rawShift, 'INVALID_INPUT');
    const cases = orderedCases(shift, rawCases.map(raw => {
      const { history = { status: 'NOT_RUN' }, challenge = { status: 'NOT_RUN' }, ...outcome } =
        parseWith(caseSchema, raw, 'INVALID_INPUT');
      return { ...outcome, history, challenge };
    }));
    const events = projectEvents(shift, cases, rawEvents.map(event => parseWith(eventSchema, event, 'INVALID_EVENT')));
    function render(legacy: boolean) {
      const summary = makeSummary(shift, cases, legacy);
      const manifest = makeManifest(shift, summary);
      const files = new Map<string, string>([['manifest.json', jsonLine(manifest)], ['summary.json', jsonLine(summary)],
        ['events.jsonl', eventsText(events)], ['report.md', renderMarkdown(manifest, summary, cases)],
        ['report.html', renderHtml(manifest, summary, cases)]]);
      for (const { history, challenge, ...outcome } of cases) {
        files.set(casePath(outcome.caseId, 'outcome'), jsonLine(outcome));
        files.set(casePath(outcome.caseId, 'history'), jsonLine(history));
        files.set(casePath(outcome.caseId, 'challenge'), jsonLine(challenge));
      }
      for (const content of files.values()) assertPublic(content);
      const inventory = checksumsFor(files);
      assertPublic(inventory);
      files.set(inventoryName, inventory);
      return { manifest, summary, files, addenda: prepareAddenda(directory, shift, cases, sha256(inventory), lateConfirmations) };
    }
    let rendered = render(false);
    try { await publish(directory, rendered.files); }
    catch (error) {
      if (!(error instanceof ShiftBundleError) || error.code !== 'SEALED_CONFLICT') throw error;
      const legacy = render(true);
      // Only accept a byte-for-byte earlier seal. Never publish a new legacy bundle.
      if (!(await existing(directory, legacy.files))) throw error;
      rendered = legacy;
    }
    const { manifest, summary, addenda } = rendered;
    const followupPaths: string[] = [];
    for (const { name, content } of addenda) followupPaths.push(await appendAddendum(join(dirname(directory), 'followups'), name, content));
    return { manifest, summary, followupPaths };
  });
}
