import { assertTwoStageCommitTree, buildTwoStageCommits, caseKey, gitSha, systemClock, withPublicationCheckout, type ReviewBody } from '@safety-net/integrations';
import { z } from 'zod';
import { PrivateChallengeStore, sealedDigest } from '../../challenger/src/index.js';
import { Gatekeeper, type GatekeeperOptions } from './gatekeeper.js';
import { GatekeeperStop } from './gatekeeper-policy.js';
import { GatekeeperStore } from './gatekeeper-store.js';
import { gatekeeperPolicy, verifiedCandidate, type GatekeeperResult, type ReviewRecord, type Rework } from './gatekeeper-types.js';
import { HandoffSchema, validateHandoff, type Handoff, type HandoffContext } from './handoff.js';
import { NetBuildersStore } from './net-builders-store.js';
import { repairKey, type AcceptedRepair } from './publication-evidence.js';
import { readPublicationTree, type PublicationTree } from './publication-tree.js';
import { EvidenceDenied, verifyPermission, verifyPublication } from './verify-publication.js';

export const publicationTreeSchema = z.strictObject({ testCommit: gitSha, head: gitSha, testedTree: gitSha });
const requestSchema = z.strictObject({ caseId: caseKey, revision: z.string().min(1).max(160),
  tree: publicationTreeSchema, treeBinding: z.literal('deferred-commits').optional() });
const intentSchema = z.strictObject({ schemaVersion: z.literal(1), request: requestSchema, manifest: z.string().regex(/^[a-f0-9]{64}$/),
  verifiedProofDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() });
export type PublicationRequest = z.infer<typeof requestSchema>;
export type PublicationResult = GatekeeperResult & { prUrl?: string; reviewReceipt?: ReviewRecord; reworkHandoffs?: Handoff[] };
export type PublicationControllerOptions = Omit<GatekeeperOptions, 'store' | 'authorize'> & {
  dbPath: string;
  /** Trusted checkout, never the source writer's working directory. */
  directory: string;
};

function envelope(context: HandoffContext, sender: Handoff['sender'], receiver: Handoff['receiver'], action: string) {
  const { shiftId, caseId, revision, jobKey, deadline, remainingBudget, allowedArtifacts } = context;
  return validateHandoff({ schemaVersion: 1, shiftId, caseId, revision, jobKey, deadline, remainingBudget, sender, receiver,
    requestedAction: action, shortReason: action, artifactDigests: [...allowedArtifacts] }, context);
}

type Feedback = { body: { route: Rework; scan: ReviewRecord['scan']; gate: ReviewRecord['gate'];
  publication: string; caseId: string; shiftId: string; revision: string }; deadline: number };

/** Build verified deterministic two-stage Git commits for a sealed offline PR_PENDING repair before online publication. */
export function buildDeferredPublicationTree(input: {
  dbPath: string;
  directory: string;
  caseId: string;
  revision: string;
}): PublicationTree | undefined {
  const artifacts = new PrivateChallengeStore(input.dbPath);
  const permissions = new NetBuildersStore(input.dbPath);
  try {
    const accepted = artifacts.read<AcceptedRepair>(repairKey(input.caseId, input.revision), 'accepted');
    if (!accepted || accepted.caseId !== input.caseId || accepted.revision !== input.revision || accepted.state !== 'PR_PENDING') {
      return undefined;
    }
    const permit = verifyPermission(permissions, accepted);
    const testPath = permit.lockedTestPath;
    if (!testPath) return undefined;
    const testContent = accepted.files[testPath];
    const tested = accepted.engineering.gitTree;
    if (testContent === undefined || tested?.base !== permit.baselineSha) return undefined;
    const { testCommit, head, testedTree } = buildTwoStageCommits({
      repoDir: input.directory,
      baseSha: permit.baselineSha,
      sourcePath: permit.approvedFile,
      sourceContent: accepted.scope.source,
      testPath,
      testContent,
      timestampSec: Math.floor(accepted.verifiedAtMs / 1_000),
      testMessage: 'test: protect verified behavior',
      sourceMessage: 'refactor: repair verified finding',
      authorName: 'Safety Net',
      authorEmail: 'safety-net@users.noreply.github.com',
    });
    const tree: PublicationTree = { testCommit, head, testedTree };
    assertTwoStageCommitTree(input.directory, tree, permit.baselineSha, permit.approvedFile, testPath);
    if (testedTree !== tested.testedTree) throw new EvidenceDenied('GIT_TREE_MISMATCH');
    return tree;
  } catch (error) {
    if (error instanceof EvidenceDenied) return undefined;
    throw error;
  } finally {
    permissions.close();
    artifacts.close();
  }
}

/** The case-ID checkpoint lives in the same SQLite database as grants, revocations and Gatekeeper effects. */
export class PublicationController {
  constructor(private readonly options: PublicationControllerOptions) {}

  start(input: PublicationRequest, options?: { allowPostCutoffReconciliation?: boolean }): Promise<PublicationResult> {
    const parsed = requestSchema.safeParse(input);
    return parsed.success
      ? this.run(parsed.data.caseId, parsed.data, options?.allowPostCutoffReconciliation)
      : Promise.resolve(this.hold('INVALID_PUBLICATION_REQUEST'));
  }

  resume(caseId: string, options?: { allowPostCutoffReconciliation?: boolean }): Promise<PublicationResult> {
    return caseKey.safeParse(caseId).success ? this.run(caseId, undefined, options?.allowPostCutoffReconciliation) : Promise.resolve(this.hold('INVALID_PUBLICATION_REQUEST'));
  }

  /** Validate a delivered C10 envelope against current scan identity and the stored sanitized route, not caller digests. */
  acceptRework(input: unknown): Rework {
    const { dbPath, clock } = this.options;
    const { caseId, artifactDigests } = HandoffSchema.parse(input);
    const [digest] = artifactDigests;
    const store = new GatekeeperStore(dbPath);
    const artifacts = new PrivateChallengeStore(dbPath);
    try {
      const review = store.current(caseId)?.value;
      const saved = artifacts.read<Feedback>(digest!, 'c10');
      if (!review || review.state !== 'PR_PENDING' || review.invalidatedAt !== undefined || !review.scan || !review.gate ||
          !saved || saved.body.caseId !== caseId || sealedDigest(saved.body) !== digest ||
          sealedDigest([review.scan, review.gate]) !== sealedDigest([saved.body.scan, saved.body.gate])) {
        throw new EvidenceDenied('REWORK_EVIDENCE_INVALID');
      }
      const { body, deadline } = saved;
      validateHandoff(input, { shiftId: body.shiftId, caseId, revision: body.revision, jobKey: `c10:${digest}`,
        deadline, remainingBudget: 1, state: 'PR_PENDING', now: (clock?.now ?? systemClock.now)(),
        allowedArtifacts: new Set([digest!]), reworkRole: body.route.role });
      return body.route;
    } finally { artifacts.close(); store.close(); }
  }

  private hold(reason: string): PublicationResult { return { state: 'PR_PENDING', disposition: 'HOLD', reason }; }

  private async run(caseId: string, requested?: PublicationRequest, allowPostCutoffReconciliation = false): Promise<PublicationResult> {
    const { dbPath, directory, clock } = this.options;
    const now = clock?.now ?? systemClock.now;
    const permissions = new NetBuildersStore(dbPath);
    try {
      const raw = permissions.publication(caseId);
      const saved = raw === undefined ? undefined : intentSchema.parse(raw);
      if (!requested && !saved) return this.hold('PUBLICATION_NOT_STARTED');
      if (requested && saved && sealedDigest(saved.request) !== sealedDigest(requested)) return this.hold('PUBLICATION_CONFLICT');
      const request = saved?.request ?? requested!;
      const artifacts = new PrivateChallengeStore(dbPath);
      try {
        let entered = false;
        const check = async (checkout: string) => {
          entered = true;
          const { treeBinding, ...input } = request;
          const policy = gatekeeperPolicy.parse(this.options.policy);
          const proof = await verifyPublication({ ...input, directory: checkout, permissions, artifacts, now, policy,
            ...(saved?.verifiedProofDigest ? { bound: { digest: saved.verifiedProofDigest } } : {}),
            ...(treeBinding ? { treeBinding } : {}) }).catch(async (error: unknown) => {
            if (!saved) throw error;
            return this.invalidate(request, error instanceof EvidenceDenied ? error.message : 'PUBLICATION_EVIDENCE_INVALID');
          });
          if ('disposition' in proof) return proof;
          return this.publish(request, proof, permissions, artifacts, now, checkout, saved?.manifest, allowPostCutoffReconciliation,
            !!saved?.verifiedProofDigest && treeBinding === 'deferred-commits');
        };
        try {
          return await (request.treeBinding && !saved?.verifiedProofDigest ? withPublicationCheckout(directory, request.tree.head, check) : check(directory));
        } catch (error) {
          if (!saved || entered) throw error;
          return await this.invalidate(request, 'PUBLICATION_EVIDENCE_INVALID');
        }
      } finally { artifacts.close(); }
    } catch (error) {
      return this.hold(error instanceof EvidenceDenied ? error.message : 'PUBLICATION_EVIDENCE_INVALID');
    } finally { permissions.close(); }
  }

  private async invalidate({ caseId, tree }: PublicationRequest, reason: string): Promise<PublicationResult> {
    const { dbPath, github, sonar, policy, clock } = this.options;
    const store = new GatekeeperStore(dbPath);
    try {
      const record = store.current(caseId)?.value;
      if (!record?.pr || record.candidate.headSha !== tree.head || sealedDigest(record.policy) !== sealedDigest(gatekeeperPolicy.parse(policy))) {
        return this.hold(reason);
      }
      const gatekeeper = new Gatekeeper({ store, github, sonar, policy, ...(clock ? { clock } : {}), authorize: () => {
        throw new GatekeeperStop('PUBLICATION_AUTHORITY_LOST');
      } });
      return await gatekeeper.invalidateLocalEvidence(caseId, tree.head, reason);
    } finally { store.close(); }
  }

  private async publish(request: PublicationRequest, proof: Awaited<ReturnType<typeof verifyPublication>>, permissions: NetBuildersStore,
    artifacts: PrivateChallengeStore, now: () => number, directory: string, priorManifest?: string, allowPostCutoffReconciliation = false,
    objectsOnly = false): Promise<PublicationResult> {
    const { dbPath, github, sonar, clock } = this.options;
    const policy = gatekeeperPolicy.parse(this.options.policy);
    const { caseId, revision, tree } = request;
    const { accepted, permit, prover, challenger } = proof;
    if (prover.target?.repo !== policy.repo || prover.target.project !== policy.project) return this.hold('PUBLICATION_TARGET_MISMATCH');
    if (!allowPostCutoffReconciliation && priorManifest === undefined && now() >= accepted.deadline) {
      return this.hold('PUBLICATION_DEADLINE_EXPIRED');
    }
    const artifact = sealedDigest(accepted);
    const context: HandoffContext = { shiftId: prover.shiftId, caseId, revision, jobKey: `m5:${artifact}`,
      state: 'PR_PENDING', deadline: accepted.deadline, remainingBudget: 1, allowedArtifacts: new Set([artifact, permit.certificateDigest, challenger]),
      now: priorManifest === undefined && !allowPostCutoffReconciliation ? now() : accepted.verifiedAtMs };
    const handoff = envelope(context, 'Debt Surgeons', 'Gatekeeper', 'PUBLISH_VERIFIED_REPAIR');
    const manifest = sealedDigest([request, policy, handoff]);
    if ((priorManifest !== undefined && priorManifest !== manifest) || !permissions.bindPublication(caseId, permit.permissionId,
      { schemaVersion: 1, request, manifest, verifiedProofDigest: proof.verifiedProofDigest },
      priorManifest === undefined ? undefined : { schemaVersion: 1, request, manifest })) return this.hold('PUBLICATION_CONFLICT');
    const { candidate: finding } = prover;
    const candidate = verifiedCandidate.parse({ caseId, repo: policy.repo, project: policy.project, baseSha: permit.baselineSha,
      headSha: tree.head, testedTree: tree.testedTree, prover: permit.certificateDigest, challenger, permissionId: permit.permissionId,
      issueKey: finding.issueKey, rule: finding.rule, sourcePath: permit.approvedFile, testPath: permit.lockedTestPath });
    const review: ReviewBody = {
      assertion: `The new public test detects the required fault in \`${permit.approvedSymbol}\` on unchanged source.`,
      testDiff: `Test-only commit \`${tree.testCommit}\`.`, repairDiff: `Source-only commit \`${tree.head}\`.`,
      history: `Historian disposition: ${prover.history}.`, challenger: `Fresh differential replay passed ${accepted.summary.comparisons.hidden} sealed comparisons.`,
      outcomes: `${accepted.mapped.length} required fault checks passed; build, types, lint, coverage and full suite passed.`,
      limitations: 'Sealed inputs and raw replay observations are not public. Merge requires operator review.',
      replay: `Controller publication case: \`${caseId}\`; evidence manifest: \`${manifest}\`.`,
    };
    const store = new GatekeeperStore(dbPath);
    try {
      const authorize: GatekeeperOptions['authorize'] = current => {
        try {
          if (sealedDigest(current) !== sealedDigest(candidate) || (!allowPostCutoffReconciliation && !store.current(caseId)?.value.pr && now() >= accepted.deadline)) {
            throw new EvidenceDenied('PUBLICATION_BINDING_CHANGED');
          }
          proof.assertCurrent();
          readPublicationTree(directory, tree, candidate.baseSha, candidate.sourcePath, candidate.testPath!, { objectsOnly });
        } catch { throw new GatekeeperStop('PUBLICATION_AUTHORITY_LOST'); }
        return true;
      };
      const gatekeeper = new Gatekeeper({ store, github, sonar, policy, authorize, ...(clock ? { clock } : {}) });
      const bound = store.current(caseId)?.value;
      if (bound && sealedDigest(bound.candidate) !== sealedDigest(candidate)) return this.hold('PUBLICATION_CONFLICT');
      if (!allowPostCutoffReconciliation && !bound?.pr && now() >= accepted.deadline) return this.hold('PUBLICATION_DEADLINE_EXPIRED');
      let result = bound?.pr ? undefined : await gatekeeper.publish(candidate, 'Safety Net: verified repair', review);
      if (result === undefined || result.reason === 'PR_BOUND') result = await gatekeeper.reconcile(caseId, { once: true });
      const receipt = store.current(caseId)?.value;
      const handoffs = receipt && result.routes?.map(route => this.rework(route, receipt, context, artifacts, now()));
      return { ...result, ...(receipt?.prUrl ? { prUrl: receipt.prUrl, reviewReceipt: receipt } : {}),
        ...(handoffs ? { reworkHandoffs: handoffs } : {}) };
    } finally { store.close(); }
  }

  private rework(route: Rework, review: ReviewRecord, context: HandoffContext, artifacts: PrivateChallengeStore, now: number) {
    const body: Feedback['body'] = { route, scan: review.scan, gate: review.gate, publication: context.jobKey,
      caseId: context.caseId, shiftId: context.shiftId, revision: context.revision };
    const digest = sealedDigest(body);
    const saved = artifacts.read<Feedback>(digest, 'c10');
    const deadline = saved?.deadline ?? now + 900_000;
    if (saved && sealedDigest(saved.body) !== digest) throw new EvidenceDenied('REWORK_EVIDENCE_INVALID');
    if (!saved) artifacts.save(digest, 'c10', { body, deadline });
    return envelope({ ...context, jobKey: `c10:${digest}`, reworkRole: route.role, now, deadline, allowedArtifacts: new Set([digest]) },
      'Gatekeeper', route.role, route.role === 'Net Builder' ? 'C10_TEST_REWORK' : 'C10_SOURCE_REWORK');
  }
}
