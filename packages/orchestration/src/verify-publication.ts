import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalSerialize, environmentDigest, passingDifferentialDigest, sealedDigest, sourceDigest, verifyPassingDifferential, type PrivateChallengeStore }
  from '../../challenger/src/index.js';
import { SourcePermissionSchema } from '@safety-net/domain';
import { evaluateProof } from '../../mutation/src/index.js';
import { validateSourceEdit } from '../../workers/src/index.js';
import { withSourceWorkspace } from '../../workers/src/workspace.js';
import type { NetBuildersStore, ScopedPermission } from './net-builders-store.js';
import { challengeProbes, historyProbesMatch, proverKey, repairKey, type AcceptedRepair, type ProverArtifact } from './publication-evidence.js';
import { readPublicationTree, type PublicationTree } from './publication-tree.js';
import { engineeringGate, mapCandidateFault, mappedFaultPassed } from './repair-gates.js';

function requireEvidence<T>(value: T, reason: string): asserts value {
  if (!value) throw new EvidenceDenied(reason);
}

export class EvidenceDenied extends Error {}
const same = (a: unknown, b: unknown) => sealedDigest(a) === sealedDigest(b);
const receiptHash = (value: unknown) => sourceDigest(canonicalSerialize(value));

export function verifyPermission(store: NetBuildersStore, accepted: AcceptedRepair): ScopedPermission {
  const p = store.get(accepted.permissionId);
  requireEvidence(p && SourcePermissionSchema.safeParse(p).success && p.permissionId === accepted.permissionId &&
    p.caseId === accepted.caseId && p.caseRevision === accepted.revision && p.revokedAtMs === null &&
    p.consumedAtMs !== null && p.issuedAtMs <= p.consumedAtMs && p.consumedAtMs < p.expiresAtMs &&
    p.consumedAtMs <= accepted.acceptedAtMs && accepted.acceptedAtMs <= accepted.verifiedAtMs &&
    accepted.verifiedAtMs < accepted.deadline && sealedDigest(p) === accepted.permissionDigest, 'PERMISSION_UNVERIFIED');
  return p;
}

function verifyProver(prover: ProverArtifact | undefined, p: ScopedPermission): ProverArtifact {
  requireEvidence(prover, 'PROVER_UNVERIFIED');
  const { evidence, candidate } = prover;
  requireEvidence(sealedDigest(prover) === p.publicationProverDigest && prover.caseId === p.caseId && prover.revision === p.caseRevision && prover.historyDigest === p.historyDigest &&
    candidate.baselineSha === p.baselineSha && candidate.sourceHash === evidence.sourceTree && candidate.symbol === p.approvedSymbol &&
    candidate.start === p.approvedSpan.start && candidate.end === p.approvedSpan.end && candidate.filePath === p.approvedFile &&
    candidate.scope.testPath === p.lockedTestPath && evidence.issue.issueKey === candidate.issueKey && evidence.issue.filePath === p.approvedFile &&
    evidence.issue.contractId === candidate.scope.contractId && evidence.issue.decisionId === candidate.scope.decisionId &&
    receiptHash(evidence) === p.certificateDigest && prover.after === p.testTreeDigest && evidence.environment === p.environmentDigest &&
    same(evidence.restored?.collected, p.lockedTestIds) && same(evidence.mandatoryFaults.map(item => item.fault.fingerprint), p.requiredFaultIds) &&
    evaluateProof(evidence).sourceEligible, 'PROVER_UNVERIFIED');
  return prover;
}

async function verifyScope(directory: string, tree: PublicationTree, a: AcceptedRepair, p: ScopedPermission, prover: ProverArtifact) {
  const testPath = prover.candidate.scope.testPath;
  const original = a.files[p.approvedFile]!;
  const test = a.files[testPath]!;
  let blob: ReturnType<typeof readPublicationTree>;
  try {
    blob = readPublicationTree(directory, tree, p.baselineSha, p.approvedFile, testPath);
    for (const [path, contents] of Object.entries(a.files)) {
      requireEvidence(blob(tree.testCommit, path) === contents, path === testPath ? 'LOCKED_TEST_MISMATCH' : 'GIT_TREE_MISMATCH');
    }
    requireEvidence(blob(tree.head, p.approvedFile) === a.scope.source && blob(p.baselineSha, p.approvedFile) === original &&
      sourceDigest(original) === prover.evidence.sourceTree, 'GIT_TREE_MISMATCH');
    requireEvidence(blob(tree.head, testPath) === test && sourceDigest(test) === prover.evidence.newTestTree &&
      sourceDigest(blob(p.baselineSha, testPath)) === prover.evidence.oldTestTree, 'LOCKED_TEST_MISMATCH');
  } catch (error) {
    if (error instanceof EvidenceDenied) throw error;
    throw new EvidenceDenied('GIT_TREE_MISMATCH');
  }
  const { entryPath, decisionId } = prover.candidate.scope;
  validateSourceEdit(original, a.scope.source, { symbol: p.approvedSymbol, span: p.approvedSpan,
    ...(entryPath === undefined ? {} : { helperRegexBinding: decisionId }),
    ...(p.privateHelper ? { privateHelper: p.privateHelper } : {}) });
  await withSourceWorkspace(a.files, p.approvedFile, testPath, async workspace => {
    requireEvidence(workspace.acceptedDigest === p.testTreeDigest, 'LOCKED_TEST_MISMATCH');
    await writeFile(join(workspace.root, p.approvedFile), a.scope.source);
    const scope = await workspace.verify();
    requireEvidence(scope.before === a.scope.before && scope.after === a.scope.after && a.scope.testDiffDigest === p.testDiffDigest &&
      p.testDiffDigest === receiptHash([testPath, prover.before, prover.after]) &&
      a.scope.repairDiffDigest === sourceDigest(JSON.stringify([p.approvedFile, scope.before, scope.after])), 'AST_SCOPE_UNVERIFIED');
  });
}

export async function verifyPublication(input: { caseId: string; revision: string; directory: string; tree: PublicationTree;
  permissions: NetBuildersStore; artifacts: PrivateChallengeStore; now: () => number; treeBinding?: 'deferred-commits'; bound?: { digest: string }; policy: unknown }) {
  const { caseId, revision, directory, tree, permissions, artifacts, now, treeBinding } = input;
  const accepted = artifacts.read<AcceptedRepair>(repairKey(caseId, revision), 'accepted');
  requireEvidence(accepted?.schemaVersion === 1 && accepted.state === 'PR_PENDING' && accepted.caseId === caseId &&
    accepted.revision === revision, 'REPAIR_NOT_ACCEPTED');
  const p = verifyPermission(permissions, accepted);
  requireEvidence(same(permissions.readWriterReceipt(accepted.writerReceiptKey), { edit: accepted.scope, acceptedAtMs: accepted.acceptedAtMs }),
    'AST_SCOPE_UNVERIFIED');
  const prover = verifyProver(artifacts.read<ProverArtifact>(proverKey(caseId, revision, p.certificateDigest), 'prover'), p);
  requireEvidence(historyProbesMatch(prover, accepted.challenge.publicProbes.filter(probe => probe.lane === 'historical'),
    accepted.challenge.requiredHistory), 'HISTORY_PROBES_UNVERIFIED');
  if (input.bound) {
    try { readPublicationTree(directory, tree, p.baselineSha, p.approvedFile, p.lockedTestPath!, { objectsOnly: treeBinding === 'deferred-commits' }); }
    catch { throw new EvidenceDenied('GIT_TREE_MISMATCH'); }
  } else await verifyScope(directory, tree, accepted, p, prover);
  const tested = accepted.engineering.gitTree;
  requireEvidence(tested && tested.base === p.baselineSha && tested.testedTree === tree.testedTree &&
    ((tested.testCommit === tree.testCommit && tested.head === tree.head) ||
      (treeBinding === 'deferred-commits' && tested.testCommit === undefined && tested.head === undefined)), 'GIT_TREE_MISMATCH');
  const candidate = accepted.scope.source;
  const candidateDigest = sourceDigest(candidate);
  const tests = p.lockedTestIds!;
  requireEvidence(!engineeringGate(accepted.engineering, { candidateDigest, environment: p.environmentDigest, testTree: p.testTreeDigest,
    tests, sourcePath: p.approvedFile, afterMs: accepted.acceptedAtMs, now: accepted.verifiedAtMs }), 'ENGINEERING_UNVERIFIED');
  requireEvidence(same(accepted.mapped.map(({ fault }) => fault.originalFaultId), p.requiredFaultIds) &&
    accepted.mapped.every(({ fault, observation }) => {
      const mutation = mapCandidateFault(candidate, p.approvedSymbol, p.privateHelper, fault, {
        original: accepted.files[p.approvedFile]!, span: p.approvedSpan, decisionId: prover.candidate.scope.decisionId,
        helperModule: prover.candidate.scope.entryPath !== undefined,
      });
      return mutation && tests.includes(fault.testId) && mappedFaultPassed(observation, fault, { environment: p.environmentDigest,
        testTree: p.testTreeDigest, tests, restored: candidateDigest, mutated: sourceDigest(mutation) });
    }), 'MAPPED_FAULT_UNVERIFIED');
  const plan = p.selectionRef && permissions.readPlan(p.selectionRef);
  requireEvidence(plan && sealedDigest(plan) === prover.selection && plan.status === 'READY' && plan.caseId === caseId && plan.revision === revision &&
    plan.planDigest === p.challengePlanDigest && plan.selectionDigest === p.finalInputSelectionDigest &&
    plan.historyDigest === p.historyDigest && environmentDigest(accepted.challenge.environment) === p.environmentDigest, 'SEALED_PLAN_MISMATCH');
  const probes = challengeProbes(accepted.challenge.publicProbes, plan);
  const { entryPath, sourcePath, files } = accepted.challenge;
  const publicEntry = prover.candidate.scope.entryPath;
  requireEvidence(entryPath === undefined ? publicEntry === undefined && files === undefined && sourcePath === undefined :
    entryPath === (publicEntry ?? p.approvedFile) && sourcePath === (publicEntry === undefined ? undefined : p.approvedFile) &&
    (publicEntry === undefined || publicEntry !== p.approvedFile) && files &&
    Object.entries(files).every(([path, source]) => Object.hasOwn(accepted.files, path) && accepted.files[path] === source),
  'CHALLENGE_GRAPH_UNVERIFIED');
  const differential = { ...accepted.challenge, store: artifacts, planDigest: plan.planDigest,
    selectionDigest: plan.selectionDigest, original: accepted.files[p.approvedFile]!, candidate, symbol: p.approvedSymbol,
    probes, deadline: now() + 120_000, now };
  const challenger = input.bound ? passingDifferentialDigest(differential, accepted.summary)
    : await verifyPassingDifferential(differential, accepted.summary);
  requireEvidence(challenger, 'CHALLENGER_UNVERIFIED');
  const verifiedProofDigest = sealedDigest([sealedDigest(accepted), sealedDigest(p), sealedDigest(prover),
    sealedDigest(plan), tree, input.policy, challenger]);
  requireEvidence(!input.bound || input.bound.digest === verifiedProofDigest, 'PUBLICATION_EVIDENCE_CHANGED');
  function assertCurrent() {
    verifyPermission(permissions, accepted!);
    requireEvidence(same(artifacts.read(repairKey(caseId, revision), 'accepted'), accepted) &&
      same(artifacts.read(proverKey(caseId, revision, p.certificateDigest), 'prover'), prover) &&
      same(permissions.readWriterReceipt(accepted!.writerReceiptKey), { edit: accepted!.scope, acceptedAtMs: accepted!.acceptedAtMs }) &&
      same(permissions.readPlan(p.selectionRef!), plan) && passingDifferentialDigest(differential, accepted!.summary) === challenger,
    'PUBLICATION_EVIDENCE_CHANGED');
  }
  assertCurrent();
  return { accepted, prover, permit: p, challenger, verifiedProofDigest, assertCurrent };
}
