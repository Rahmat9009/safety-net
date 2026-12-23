import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalSerialize, environmentDigest } from '@safety-net/challenger';
import { assertMaterializedGitTree, buildPatchedGitTree, buildTwoStageCommits, gitSha, readPinnedGitFile, type GitPatch, type PublicationTree } from '@safety-net/integrations';
import type { Fault, MutatedRun } from '@safety-net/mutation';
import { digestText, type Candidate, type CandidateSnapshot, type CaseCommitIntent, type DebtSurgeonsOptions,
  type EngineeringEvidence, type FaultMapping, type FrozenFault, type NetBuildersOptions } from '@safety-net/orchestration';
import { z } from 'zod';
import { dateFnsLayout } from './date-fns-inventory.js';
import { applyReportedFault, coupledMutation, exposedArguments, hasNamedControlTest, namedControlTestArguments, observeFailure, runTargetStryker,
  witnessMatcher } from './date-fns-proof.js';
import { createTargetRunner, runVitest, type RunOptions, type TargetWorkspace } from './date-fns-runner.js';

export { dateFnsTestPath, mapSonarIssuesToFindings, readDateFnsFindings, type DateFnsFinding } from './date-fns-inventory.js';

/** An operator-approved public witness and logical map, not a Stryker ID or a writer assertion. */
export interface DateFnsFaultControl {
  issueKey: string;
  mapping: FaultMapping;
  /** Positional arguments; date-fns accepts UTC epoch milliseconds as date arguments. */
  args: readonly z.infer<ReturnType<typeof z.json>>[];
}

export interface DateFnsAdapterOptions extends RunOptions {
  sourcePath: string;
  faultControls?: readonly DateFnsFaultControl[];
  /** Pinned public dependency paths for the existing scoped writer / Challenger module graph. */
  readPaths?: readonly string[];
}

export interface DateFnsAdapters {
  netBuilders: Pick<NetBuildersOptions, 'freeze' | 'verify' | 'files' | 'pinnedSha'>;
  debtSurgeons: Pick<DebtSurgeonsOptions, 'engineering' | 'mapped' | 'mappedFaults'> & { entryPath: string; callStyle: 'spread' };
  publication: { buildCommits(intent: CaseCommitIntent): PublicationTree };
}

/** Callbacks for one trusted case checkout. Use the controller's live loopback writers and existing Gatekeeper. */
export function createDateFnsAdapters(options: DateFnsAdapterOptions): DateFnsAdapters {
  const { repoDir, targetRevision, sourcePath } = options;
  const baseSha = gitSha.parse(targetRevision);
  const route = dateFnsLayout({ repoDir, targetRevision }).route(sourcePath);
  if (!route) throw new Error('UNSUPPORTED_DATE_FNS_LAYOUT');
  const { entryPath, testPath, symbol: publicSymbol } = route;
  const helperModule = entryPath !== sourcePath;
  const pinned = (path: string) => {
    const contents = readPinnedGitFile(repoDir, baseSha, path);
    if (contents === undefined) throw new Error('DATE_FNS_PINNED_FILE_MISSING');
    return contents;
  };
  const source = pinned(sourcePath);
  const oldTest = pinned(testPath);
  const paths = new Set([sourcePath, entryPath, testPath, ...(route.dependencies ?? []), ...(options.readPaths ?? [])]);
  const files = Object.freeze(Object.fromEntries([...paths].map(path => [path, pinned(path)])));
  const controls = structuredClone(options.faultControls ?? []).map(control => ({ ...control, args: z.array(z.json()).parse(control.args) }));
  const env = environmentDigest(options.environment);
  const withTarget = createTargetRunner(options);
  const patch = (sourceContent: string, testContent: string): GitPatch => ({ repoDir, baseSha, sourcePath, sourceContent, testPath, testContent });
  const observe = (target: TargetWorkspace, current: string, tests: string, testTree = digestText(tests), fullProject = false, coverage = false) =>
    runVitest(target, { testPath, sourcePath, environment: env, sourceTree: digestText(current), testTree, fullProject, coverage });

  function assertCandidate(candidate: Candidate) {
    if (candidate.filePath !== sourcePath || candidate.scope.testPath !== testPath || candidate.baselineSha !== baseSha ||
        candidate.scope.entryPath !== (helperModule ? entryPath : undefined) ||
        (publicSymbol !== undefined && candidate.symbol !== publicSymbol) ||
        candidate.sourceHash !== digestText(source) || !/^[\w$]+$/u.test(candidate.symbol)) throw new Error('DATE_FNS_CANDIDATE_MISMATCH');
  }

  function assertRepair(candidate: CandidateSnapshot) {
    const test = candidate.files[testPath];
    if (candidate.digest !== digestText(candidate.source) || candidate.environment !== env ||
      candidate.files[sourcePath] !== candidate.source || test === undefined || test === oldTest || source === candidate.source ||
      Object.entries(candidate.files).some(([path, bytes]) => path !== sourcePath && path !== testPath && files[path] !== bytes)) {
      throw new Error('DATE_FNS_CANDIDATE_MISMATCH');
    }
    return test;
  }

  function scoped(current: string, tests: string, testTree?: string) {
    return withTarget(async target => {
      if (current !== source) await writeFile(join(target.root, sourcePath), current);
      if (tests !== oldTest) await writeFile(join(target.root, testPath), tests);
      return observe(target, current, tests, testTree);
    });
  }

  function stryker(test: string) {
    return withTarget(async target => {
      if (test !== oldTest) await writeFile(join(target.root, testPath), test);
      const mutation = await runTargetStryker(target, options, sourcePath, testPath);
      if (mutation.files[sourcePath]?.source !== source || Object.keys(mutation.files).length !== 1) {
        throw new Error('DATE_FNS_STRYKER_SOURCE_MISMATCH');
      }
      return mutation;
    });
  }

  const netBuilders = {
    async freeze(candidate) {
      assertCandidate(candidate);
      const baseline = [(await scoped(source, oldTest)).run, (await scoped(source, oldTest)).run];
      if (baseline.some(run => run.outcome !== 'PASS')) return { baseline, faults: [] };
      const configured = controls.filter(control => control.issueKey === candidate.issueKey);
      if (!configured.length || configured.length > 3 || new Set(configured.map(control => control.mapping.originalFaultId)).size !== configured.length) {
        return { baseline, faults: [] };
      }
      const mutation = await stryker(oldTest);
      const faults: FrozenFault[] = [];
      for (const { mapping, args } of configured) {
        const fault = mutation.faults.get(mapping.originalFaultId);
        if (fault?.status !== 'Survived' || !(fault.mutant.static || fault.mutant.coveredBy?.length) || mapping.expected === mapping.actual) {
          return { baseline, faults: [] };
        }
        const mutated = coupledMutation(source, candidate, fault, mapping);
        const expected = witnessMatcher(mapping, mapping.expected);
        const actual = witnessMatcher(mapping, mapping.actual);
        if (!mutated || !expected || !actual) return { baseline, faults: [] };
        // Check public behavior separately, with a controller-authored probe and the exact reported replacement.
        const witnessTest = (matcher: string) => `import { expect, test } from 'vitest';
import { ${candidate.symbol} as subject } from './index.js';
test('controller public witness', () => expect(subject(...${JSON.stringify(args)})).${matcher});\n`;
        if ((await scoped(source, witnessTest(expected))).run.outcome !== 'PASS' ||
            (await scoped(mutated, witnessTest(actual))).run.outcome !== 'PASS') return { baseline, faults: [] };
        const witness = { input: JSON.stringify(args), original: mapping.expected, mutated: mapping.actual };
        const replay = async () => mutationRun(await scoped(mutated, oldTest), fault, mapping, source, witness);
        faults.push({ fault, witness, originalRuns: [await replay(), await replay()], publicTest: { name: mapping.testId, callStyle: 'spread',
          ...(mapping.resultKind === 'date' ? { resultKind: mapping.resultKind } : {}) },
          coupling: { issueKey: candidate.issueKey, filePath: sourcePath, decisionId: candidate.scope.decisionId,
            contractId: candidate.scope.contractId, faultFingerprint: fault.fingerprint, originalTextHash: fault.originalTextHash,
            sourceTree: candidate.sourceHash, evidenceId: digestText(JSON.stringify([candidate.issueKey, fault.fingerprint, witness])) } });
      }
      return { baseline, faults };
    },
    async verify(candidate, gap, tests, added) {
      assertCandidate(candidate);
      const exposedInputs = exposedArguments(oldTest, tests, candidate.symbol);
      const exposed = new Set(exposedInputs.map(input => canonicalSerialize(input)));
      const calibrated = gap.faults.map(({ fault, witness }) => {
        const control = controls.find(item => item.issueKey === candidate.issueKey && item.mapping.originalFaultId === fault.fingerprint);
        if (!control || !witness || !added.includes(control.mapping.testId) || !hasNamedControlTest(oldTest, tests, control.mapping.testId)) {
          throw new Error('DATE_FNS_PROOF_INPUT_MISMATCH');
        }
        const expectedArgKey = canonicalSerialize(control.args);
        const namedArgs = new Set(namedControlTestArguments(oldTest, tests, control.mapping.testId, candidate.symbol)
          .map(input => canonicalSerialize(input)));
        if (!exposed.has(expectedArgKey) || !namedArgs.has(expectedArgKey)) {
          throw new Error('DATE_FNS_PROOF_INPUT_MISMATCH');
        }
        return { fault, witness, mapping: control.mapping };
      });
      const additive = [(await scoped(source, tests)).run, (await scoped(source, tests)).run];
      const report = await stryker(tests);
      const faults = [];
      for (const { fault, witness, mapping } of calibrated) {
        const after = report.faults.get(fault.fingerprint);
        if (after?.status !== 'Killed') throw new Error('DATE_FNS_MUTATION_NOT_KILLED');
        const mutated = applyReportedFault(source, fault);
        const replay = async (test: string) => mutationRun(await scoped(mutated, test), fault, mapping, source, witness);
        faults.push({ fingerprint: fault.fingerprint, intendedAssertion: { testId: mapping.testId, assertionId: mapping.assertionId },
          strengthenedRuns: [await replay(tests), await replay(tests)], removal: { ...await replay(oldTest), disposable: true } });
      }
      return { additive, restored: (await scoped(source, tests)).run, exposedInputs, faults };
    },
  } satisfies Pick<NetBuildersOptions, 'freeze' | 'verify'>;

  const debtSurgeons = {
    async engineering(candidate) {
      const tests = assertRepair(candidate);
      const testedTree = buildPatchedGitTree(patch(candidate.source, tests));
      const evidence: EngineeringEvidence = { gitTree: { base: baseSha, testedTree }, suites: [] };
      for (const job of ['types', 'lint', 'build'] as const) {
        const receipt = await withTarget(async target => {
          const command = await engineeringCommand(target, job);
          if (!command) return undefined;
          const startedAtMs = target.now();
          const { passed } = await target.execute(command.file, command.args);
          assertMaterializedGitTree(repoDir, testedTree, target.root);
          return { startedAtMs, passed, candidateDigest: candidate.digest, environment: env };
        }, testedTree);
        if (receipt) evidence[job] = receipt;
      }
      // Run the full project twice, in separate copies; retain scoped IDs and both whole-project outcomes.
      const suite = (coverage: boolean) => withTarget(async target => {
        const result = await observe(target, candidate.source, tests, candidate.testTree, true, coverage);
        assertMaterializedGitTree(repoDir, testedTree, target.root);
        const lcov = result.lcov.split('\n').map(line => line.startsWith(`SF:${target.root}/`) ?
          `SF:${line.slice(target.root.length + 4)}` : line).join('\n');
        return { ...result, lcov };
      }, testedTree);
      const first = await suite(true);
      const second = await suite(false);
      evidence.suites = [first.run, second.run];
      evidence.coverage = { candidateDigest: candidate.digest, environment: env, startedAtMs: first.run.startedAtMs,
        passed: first.run.outcome === 'PASS' && !!first.lcov, lcov: first.lcov };
      return evidence;
    },
    async mapped(candidate, mutatedSource, mapping) {
      const tests = assertRepair(candidate);
      if (mutatedSource === candidate.source) throw new Error('DATE_FNS_MAPPED_FAULT_UNCHANGED');
      const isNamedAssertion = hasNamedControlTest(oldTest, tests, mapping.testId);
      const replay = async () => {
        const result = await scoped(mutatedSource, tests, candidate.testTree);
        const failure = isNamedAssertion ? observeFailure(result, mapping) : undefined;
        return { ...result.run, ...(failure ? { failure } : {}) };
      };
      return { mutated: [await replay(), await replay()], restored: (await scoped(candidate.source, tests, candidate.testTree)).run };
    },
  } satisfies Pick<DebtSurgeonsOptions, 'engineering' | 'mapped'>;

  return { netBuilders: { ...netBuilders, files, pinnedSha: baseSha },
    debtSurgeons: { ...debtSurgeons, callStyle: 'spread' as const, entryPath, mappedFaults: controls.map(item => item.mapping) },
    publication: { buildCommits(intent: CaseCommitIntent) {
      if (intent.baseSha !== baseSha || intent.sourcePath !== sourcePath || intent.testPath !== testPath) throw new Error('DATE_FNS_COMMIT_SCOPE_MISMATCH');
      return buildTwoStageCommits({ ...intent, repoDir });
    } } };
}

function mutationRun(observation: Awaited<ReturnType<typeof runVitest>>, fault: Fault, mapping: FaultMapping, source: string,
  difference: NonNullable<FrozenFault['witness']>): MutatedRun {
  const failure = observeFailure(observation, mapping);
  return { ...observation.run, sourceTree: digestText(source), faultFingerprint: fault.fingerprint,
    covered: !!fault.mutant.coveredBy?.length, status: observation.run.outcome === 'PASS' ? 'Survived' : failure ? 'Killed' : 'RuntimeError',
    ...(failure ? { assertion: { testId: failure.testId, assertionId: failure.assertionId, difference } } : {}) };
}

async function engineeringCommand(target: TargetWorkspace, job: 'types' | 'lint' | 'build') {
  const script = (name: string) => ({ file: process.execPath, args: [npmCli(), 'run', name] });
  if (job === 'types') {
    const name = ['typecheck', 'types'].find(name => Object.hasOwn(target.scripts, name));
    return name ? script(name) : { file: process.execPath, args: [join(target.root, 'node_modules/typescript/bin/tsc'), '--noEmit'] };
  }
  if (Object.hasOwn(target.scripts, job)) return script(job);
  if (job === 'build' && (await lstat(join(target.root, 'scripts/build/package.sh')).catch(() => undefined))?.isFile()) {
    return { file: '/usr/bin/bash', args: ['scripts/build/package.sh'] };
  }
  return undefined;
}

function npmCli() {
  return process.execPath.startsWith('/usr/bin/') ? '/usr/share/nodejs/npm/bin/npm-cli.js' : join(process.execPath, '../../lib/node_modules/npm/bin/npm-cli.js');
}
