import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import { bundleIo, decodeEvidence, inventoryName, isEvidencePath, listFiles, readEvidence, requiredFiles, sha256 } from './files.js';
import { renderHtml } from './html.js';
import { assertFollowup, assertPublic, challengeSchema, confirmationSchema, eventsText, historySchema, jsonLine, makeManifest, makeSummary, orderedCases,
  outcomeSchema, parseWith, projectEvents, publicEventSchema, shiftSchema, ShiftBundleError, type PublicCase } from './model.js';
import { casePath, renderMarkdown } from './report.js';

function readInventory(inventory: string): Map<string, string> {
  const lines = inventory.split('\n');
  if (lines.pop() !== '') throw new ShiftBundleError('INVALID_CHECKSUMS');
  const files = new Map<string, string>();
  let previous: string | undefined;
  for (const line of lines) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/u.exec(line);
    const path = match?.[2];
    if (!path || !isEvidencePath(path) || (previous !== undefined && previous.localeCompare(path) >= 0)) {
      throw new ShiftBundleError('INVALID_CHECKSUMS');
    }
    files.set(path, match[1]!);
    previous = path;
  }
  return files;
}

function readJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; }
  catch { throw new ShiftBundleError('INVALID_ARTIFACT'); }
}

function artifactReader(files: ReadonlyMap<string, string>) {
  return (path: string): string => {
    const file = files.get(path);
    if (file === undefined) throw new ShiftBundleError('MISSING_FILE');
    return file;
  };
}

function readCases(files: ReadonlyMap<string, string>, get: ReturnType<typeof artifactReader>): PublicCase[] {
  const ids = new Set([...files.keys()].filter(path => path.startsWith('cases/')).map(path => path.split('/')[1]!));
  return [...ids].map(caseId => {
    const outcomeText = get(casePath(caseId, 'outcome'));
    const historyText = get(casePath(caseId, 'history'));
    const challengeText = get(casePath(caseId, 'challenge'));
    const outcome = parseWith(outcomeSchema, readJson(outcomeText), 'INVALID_ARTIFACT');
    const history = parseWith(historySchema, readJson(historyText), 'INVALID_ARTIFACT');
    const challenge = parseWith(challengeSchema, readJson(challengeText), 'INVALID_ARTIFACT');
    if (outcome.caseId !== caseId || outcomeText !== jsonLine(outcome) || historyText !== jsonLine(history) ||
        challengeText !== jsonLine(challenge)) throw new ShiftBundleError('INVALID_ARTIFACT');
    return { ...outcome, history, challenge };
  });
}

function verifyArtifacts(files: ReadonlyMap<string, string>) {
  const get = artifactReader(files);
  const manifestText = get('manifest.json');
  const publicManifest = parseWith(z.record(z.string(), z.unknown()), readJson(manifestText), 'INVALID_ARTIFACT');
  const { schemaVersion, counts, isolatedMode, ...shiftRecord } = publicManifest;
  const shift = parseWith(shiftSchema, shiftRecord, 'INVALID_ARTIFACT');
  if (schemaVersion !== 1 || isolatedMode !== true) throw new ShiftBundleError('INVALID_ARTIFACT');
  const cases = orderedCases(shift, readCases(files, get));
  // Earlier schema-v1 seals did not emit the PR-pending count or the shared case details.
  const legacy = typeof counts === 'object' && counts !== null && !Object.hasOwn(counts, 'prPending');
  const summary = makeSummary(shift, cases, legacy);
  const manifest = makeManifest(shift, summary);
  if (counts === undefined || manifestText !== jsonLine(manifest) || get('summary.json') !== jsonLine(summary)) {
    throw new ShiftBundleError('TOTALS_MISMATCH');
  }
  const log = get('events.jsonl');
  const lines = log.split('\n');
  if (lines.pop() !== '') throw new ShiftBundleError('INVALID_EVENT');
  const events = lines.map(line => {
    const { schemaVersion: version, ...event } = parseWith(publicEventSchema, readJson(line), 'INVALID_EVENT');
    if (version !== 1) throw new ShiftBundleError('INVALID_EVENT');
    return event;
  });
  const publicEvents = projectEvents(shift, cases, events);
  if (log !== eventsText(publicEvents)) throw new ShiftBundleError('INVALID_EVENT');
  // Exact reproduction from validated data rejects *any* foreign markup, not just known-bad tags or protocols.
  if (get('report.html') !== renderHtml(manifest, summary, cases)) throw new ShiftBundleError('UNSAFE_HTML');
  if (get('report.md') !== renderMarkdown(manifest, summary, cases)) throw new ShiftBundleError('INVALID_ARTIFACT');
  return { manifest, summary, cases, events: publicEvents, fileCount: files.size + 1 };
}

/** Returns the verified bytes themselves; consumers must not reopen mutable paths after verification. */
export async function readVerifiedShiftBundle(bundleDir: string) {
  return bundleIo(async () => {
    const directory = resolve(bundleDir);
    const paths = new Set(await listFiles(directory));
    if (!paths.delete(inventoryName)) throw new ShiftBundleError('MISSING_CHECKSUMS');
    const inventoryText = decodeEvidence(await readEvidence(directory, inventoryName));
    const inventory = readInventory(inventoryText);
    assertPublic(inventoryText);
    for (const path of new Set([...requiredFiles, ...inventory.keys()])) {
      if (!paths.has(path) || !inventory.has(path)) throw new ShiftBundleError('MISSING_FILE');
    }
    for (const path of paths) if (!inventory.has(path)) throw new ShiftBundleError('UNLISTED_FILE');
    const files = new Map<string, string>();
    for (const [path, digest] of inventory) {
      const bytes = await readEvidence(directory, path);
      if (sha256(bytes) !== digest) throw new ShiftBundleError('CHECKSUM_MISMATCH');
      const content = decodeEvidence(bytes);
      assertPublic(content);
      files.set(path, content);
    }
    return { ...verifyArtifacts(files), inventorySha256: sha256(inventoryText), artifacts: [...inventory].map(([path, digest]) => ({ path, digest, content: files.get(path)! })) };
  });
}

/** Verifies consistency and integrity, not the authenticity of a replaced inventory or the run itself. */
export async function verifyShiftBundle(bundleDir: string) {
  const { manifest, summary, fileCount } = await readVerifiedShiftBundle(bundleDir);
  return { manifest, summary, fileCount };
}

export async function verifyFollowupAddendum(bundleDir: string, followupPath: string) {
  return bundleIo(async () => {
    const { manifest, cases, inventorySha256 } = await readVerifiedShiftBundle(bundleDir);
    const path = resolve(followupPath);
    const content = decodeEvidence(await readEvidence(dirname(path), basename(path), true));
    assertPublic(content);
    const schema = confirmationSchema.extend({ schemaVersion: z.literal(1), outcome: z.literal('CONFIRMED_FIXED'),
      shiftInventorySha256: z.literal(inventorySha256) });
    const addendum = parseWith(schema, readJson(content), 'INVALID_FOLLOWUP');
    assertFollowup(manifest, cases.find(entry => entry.caseId === addendum.caseId), addendum);
    return addendum;
  });
}
