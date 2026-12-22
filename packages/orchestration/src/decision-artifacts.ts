import { canonicalSerialize, sha256Hex } from '../../challenger/src/plan.js';
import type { ArtifactAlias, ArtifactAliasScope } from './handoff-ledger-store.js';

type DecisionStage = 'scout' | 'challenger-plan' | 'challenger-review';
interface DecisionBinding { shiftId: string; caseId: string; revision: string; artifactScopeKey: string }

export function decisionArtifactScope({ shiftId, caseId, revision, artifactScopeKey }: DecisionBinding,
  stage: DecisionStage, subject?: string): ArtifactAliasScope {
  return { caseId, role: stage === 'scout' ? 'Scout' : 'Challenger',
    scopeKey: sha256Hex(canonicalSerialize(['m6-decision-artifacts-v1', shiftId, caseId, revision, artifactScopeKey, stage, subject ?? null])) };
}

/** Resolve the entire model output literally before authorizing any canonical digest. */
export function resolveDecisionArtifacts(
  refs: readonly string[], persisted: readonly ArtifactAlias[], allowed: ReadonlySet<string>,
): { digests: string[] } | { violations: string[] } {
  const seen = new Set<string>();
  const lookup = new Map(persisted.map(({ alias, digest }) => [alias, digest]));
  const digests: string[] = [];
  const violations: string[] = [];
  for (const [index, alias] of refs.entries()) {
    if (seen.has(alias)) {
      violations.push(`artifactRefs.${index}: duplicate_alias`);
      continue;
    }
    seen.add(alias);
    const digest = lookup.get(alias);
    if (digest === undefined) violations.push(`artifactRefs.${index}: unknown_alias`);
    else digests.push(digest);
  }
  if (violations.length > 0) return { violations };
  const denied = digests.flatMap((digest, index) => allowed.has(digest) ? [] : [`artifactRefs.${index}: not_in_allowed_artifacts`]);
  return denied.length > 0 ? { violations: denied } : { digests };
}
