import { chmod, link, lstat, mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runScopedTestEdit, validateCollectedTests, validateTestEdit, type WorkerDriver } from './index.js';
import { withSourceWorkspace, withTestWorkspace } from './workspace.js';

const original = "import { expect, test } from 'vitest';\nimport { threshold } from './source.js';\ntest('old', () => expect(threshold(3)).toBe(true));\n";
const addition = "test('edge', () => expect(threshold(5)).toBe(false));\n";
const ok = { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0,
  outcome: { status: 'completed' }, session_id: 'local' }) };
const request = { files: { 'source.test.ts': original, 'source.ts': 'export const threshold = (n: number) => n < 5;',
  'package.json': '{}', 'package-lock.json': '{}', 'vitest.config.ts': '', 'other.test.ts': '' },
  testPath: 'source.test.ts', publicModule: './source.js', publicSymbol: 'threshold', prompt: 'public task' };
const worker = (edit: (root: string) => Promise<unknown> = async () => undefined): WorkerDriver => async ({ root }) => {
  await writeFile(join(root, request.testPath), original + addition);
  await edit(root);
  return ok;
};

describe('scoped worker', () => {
  it('accepts one additive edit and retains tree fingerprints', async () => {
    const result = await runScopedTestEdit(request, worker());
    expect(result.before).not.toBe(result.after);
    expect(result.addedTests).toEqual(['edge']);
  });
  it.each(['source.ts', 'package.json', 'package-lock.json', '.github/workflows/ci.yml',
    'vitest.config.ts', 'source.test.ts.snap', 'other.test.ts'])( 'B01: denies editing %s', async path => {
    await expect(runScopedTestEdit(request, worker(async root => {
      if (path.startsWith('.github')) await mkdir(join(root, '.github/workflows'), { recursive: true });
      if (Object.hasOwn(request.files, path)) await chmod(join(root, path), 0o644);
      await writeFile(join(root, path), 'changed');
    }))).rejects.toThrow('UNAUTHORIZED_DIFF');
  });
  it.each([
    ['symlink', (root: string) => symlink('/outside', join(root, 'escape'))],
    ['hardlink', (root: string) => link(join(root, 'source.ts'), join(root, 'escape'))],
    ['rename', (root: string) => rename(join(root, 'source.ts'), join(root, 'renamed.ts'))],
    ['dotfile', (root: string) => writeFile(join(root, '.hidden'), 'changed')],
    ['executable', (root: string) => chmod(join(root, 'source.test.ts'), 0o755)],
  ] as const)('B04: denies %s', async (_name, edit) => {
    await expect(runScopedTestEdit(request, worker(edit))).rejects.toThrow(/UNSAFE_ENTRY|UNAUTHORIZED_DIFF/);
  });
  it('B04: refuses an escaping path before opening a worker', async () => {
    await expect(runScopedTestEdit({ ...request, files: { ...request.files, '../escape': 'x' } }, worker()))
      .rejects.toThrow('UNSAFE_PATH');
  });
  it('B12: a successful result and empty diff cannot advance', async () => {
    await expect(runScopedTestEdit(request, async () => ok)).rejects.toThrow('EMPTY_DIFF');
  });
  it.each([['malformed JSON', { ...ok, stdout: '{' }, 'MALFORMED_WORKER_RESULT'],
    ['nonzero exit', { ...ok, code: 1 }, 'WORKER_EXIT']] as const)('B12: refuses %s despite real changes', async (_name, exit, reason) => {
    await expect(runScopedTestEdit(request, async invocation => { await worker()(invocation); return exit; })).rejects.toThrow(reason);
  });
  it('B12: no executable test added by a comments-only diff', async () => {
    await expect(runScopedTestEdit(request, async ({ root }) => {
      await writeFile(join(root, request.testPath), original + '// prose only\n'); return ok;
    })).rejects.toThrow('NO_ADDITIVE_TEST');
  });
});

describe('source workspace path policy', () => {
  const testPath = 'source.test.ts';
  const filesFor = (sourcePath: string) => ({ [sourcePath]: '', [testPath]: original });

  it.each(['test.ts', 'tests/source.ts', 'src/source.spec.ts', 'src/CONFIG/source.ts',
    'src/source-verifier.tsx', 'src/verification.ts', 'src/widget.d.ts', 'src/widget.D.ts'])('rejects %s', sourcePath => {
    expect(() => withSourceWorkspace(filesFor(sourcePath), sourcePath, testPath, async () => true))
      .toThrow('UNSAFE_SOURCE_PATH');
  });

  it.each(['src/source.ts', 'src/testing.ts', 'src/myconfig.ts', 'src/configuration.ts',
    'src/widget.d.tsx', 'src/widget.d.ts/source.ts'])('accepts %s', async sourcePath => {
    await expect(withSourceWorkspace(filesFor(sourcePath), sourcePath, testPath, async () => true)).resolves.toBe(true);
  });
});

describe('date-fns workspace paths', () => {
  const testPath = 'src/closestIndexTo/test.ts';
  const sourcePath = 'src/closestIndexTo/index.ts';
  const files = { [testPath]: original, [sourcePath]: 'export function closestIndexTo() { return 0; }' };

  it('accepts the standalone test.ts as the writable test file', async () => {
    const edited = original + addition;
    const diff = await withTestWorkspace(files, testPath, async ({ root, verify }) => {
      for (const path of [root, join(root, 'src'), join(root, 'src/closestIndexTo')]) {
        expect((await lstat(path)).mode & 0o7777).toBe(0o700);
      }
      expect((await lstat(join(root, testPath))).mode & 0o7777).toBe(0o644);
      expect((await lstat(join(root, sourcePath))).mode & 0o7777).toBe(0o444);
      await writeFile(join(root, testPath), edited);
      return verify();
    });
    expect(diff.test).toBe(edited);
  });

  it('accepts index.ts as writable alongside a locked standalone test.ts', async () => {
    const edited = files[sourcePath].replace('return 0', 'return 1');
    const diff = await withSourceWorkspace(files, sourcePath, testPath, async ({ root, verify }) => {
      await writeFile(join(root, sourcePath), edited);
      return verify();
    });
    expect(diff.test).toBe(edited);
  });

  it('rejects standalone test.ts as the source edit path', async () => {
    await expect(async () => withSourceWorkspace(files, testPath, testPath, async () => true))
      .rejects.toThrow('UNSAFE_SOURCE_PATH');
  });
});

describe('date-fns additive test AST policy', () => {
  const baseline = `import { describe, expect, it } from 'vitest';
import { closestIndexTo } from './index.js';
describe('closestIndexTo', () => {
  it('returns the closest index', () => expect(closestIndexTo(0, [0])).toBe(0));
});
`;
  const validate = (candidate: string) => validateTestEdit(baseline, candidate, './index.js', 'closestIndexTo');
  const test = (body: string, name = 'date-fns edge') => `it('${name}', () => { ${body} });\n`;
  const wrap = (body: string) => `describe('date-fns regressions', () => {\n${body}});\n`;

  it('accepts an appended describe block containing an it test', () => {
    expect(validate(baseline + wrap(test('expect(closestIndexTo(0, 0)).toBe(0);')))).toEqual(['date-fns edge']);
  });

  it.each([
    ['Date construction', 'expect(closestIndexTo(new Date(2014, 6, 2))).toBe(0);'],
    ['UTC Date construction', 'expect(closestIndexTo(new Date(Date.UTC(2014, 6, 2)))).toBe(0);'],
    ['NaN argument', 'expect(closestIndexTo(NaN)).toBe(0);'],
    ['undefined argument', 'expect(closestIndexTo(undefined)).toBe(0);'],
    ['array argument', 'expect(closestIndexTo(0, [0, 1])).toBe(0);'],
    ['plain object argument', 'expect(closestIndexTo(0, [0], { flag: true })).toBe(0);'],
    ['structured expected value', 'expect(closestIndexTo(0)).toEqual({ dates: [new Date(2014, 6, 2), NaN, undefined] });'],
    ['local result with toEqual', 'const result = closestIndexTo(0); expect(result).toEqual(0);'],
    ['local result with toBeNaN', 'const result = closestIndexTo(0); expect(result).toBeNaN();'],
    ['local result with toBe(undefined)', 'const result = closestIndexTo(0); expect(result).toBe(undefined);'],
  ])('accepts %s in an appended test', (_name, body) => {
    expect(validate(baseline + test(body))).toEqual(['date-fns edge']);
  });

  it('does not treat a shadowed Date.UTC as pure', () => {
    const shadowed = `${baseline}const Date = { UTC: () => 0 };\n`;
    expect(() => validateTestEdit(shadowed, shadowed + test('expect(closestIndexTo(Date.UTC(2014))).toBe(0);'),
      './index.js', 'closestIndexTo')).toThrow('UNSUPPORTED_ASSERTION');
  });

  it('accepts the combined date-fns pattern inside describe', () => {
    const body = `const result = closestIndexTo(new Date(2014, 6, 2), [new Date(2014, 6, 2), NaN]);
      expect(result).toBeNaN();`;
    expect(validate(baseline + wrap(test(body)))).toEqual(['date-fns edge']);
  });

  it.each([
    ['an edit to an existing test', baseline.replace('.toBe(0)', '.toBe(1)') + test('expect(closestIndexTo(0)).toBe(0);'), 'EXISTING_TEST_CHANGED'],
    ['a duplicate name', baseline + wrap(test('expect(closestIndexTo(0)).toBe(0);', 'returns the closest index')), undefined],
    ['self-comparison', baseline + wrap(test('const result = closestIndexTo(0); expect(result).toBe(result);')), undefined],
    ['a directive', baseline + wrap(test('/* c8 ignore next */ expect(closestIndexTo(0)).toBe(0);')), 'UNSUPPORTED_DIRECTIVE'],
  ])('rejects %s', (_name, candidate, reason) => {
    expect(() => validate(candidate)).toThrow(reason);
  });

  it.each([
    'const result = closestIndexTo(Date.now(), [0]); expect(result).toBe(0);',
    'expect(closestIndexTo(Date.UTC(2014, sideEffect(), 2))).toBe(0);',
    'expect(closestIndexTo(Date["UTC"](2014, 6, 2))).toBe(0);',
    'expect(closestIndexTo(Date?.UTC(2014, 6, 2))).toBe(0);',
    'expect(closestIndexTo(Date.UTC?.(2014, 6, 2))).toBe(0);',
    'const result = closestIndexTo(0, [0], { flag: sideEffect() }); expect(result).toBe(0);',
    'const result = closestIndexTo(0, [0]); expect(result).toEqual([sideEffect()]);',
  ])('rejects non-pure calls in an otherwise additive test: %s', body => {
    expect(() => validate(baseline + test(body))).toThrow();
  });
});

describe('test AST policy', () => {
  const validate = (candidate: string, baseline = original) => validateTestEdit(baseline, candidate, './source.js', 'threshold');

  it.each(['c8 ignore next', 'biome-ignore lint/suspicious/noExplicitAny: fixture'])('rejects appended %s', directive => {
    expect(() => validate(`${original}/* ${directive} */\n${addition}`)).toThrow('UNSUPPORTED_DIRECTIVE');
  });

  it('rejects an added test that reuses an original test name', () => {
    expect(() => validate(original + addition.replace("'edge'", "'old'"))).toThrow('DUPLICATE_TEST');
  });
  it.each([
    ['removed assertion', original.replace('expect(threshold(3)).toBe(true)', '{}')],
    ['weakened assertion', original.replace('.toBe(true)', '.toBeTruthy()')],
    ['skip', original + addition.replace('test(', 'test.skip(')],
    ['only', original + addition.replace('test(', 'test.only(')],
    ['global mock', original + "vi.mock('./source.js');\n" + addition],
    ['global spy', original + "vi.spyOn(Math, 'random');\n" + addition],
    ['global mutation', original + "globalThis['flag'] = true;\n" + addition],
    ['environment directive', original + '// @vitest-' + 'environment jsdom\n' + addition],
  ])('B02: refuses %s', (_name, candidate) => expect(() => validate(candidate)).toThrow());
  it.each(['beforeEach', 'afterEach', 'beforeAll', 'afterAll'])('B02: refuses changes to %s', hook => {
    const baseline = `${original}${hook}(() => setup());\n`;
    expect(() => validate(baseline.replace('setup()', 'other()') + addition, baseline)).toThrow('EXISTING_TEST_CHANGED');
  });
  it('B02: refuses a collected-test drop even with a new test', () => {
    expect(() => validateCollectedTests(['old', 'another'], ['old', 'edge'], ['edge'])).toThrow('COLLECTION_CHANGED');
  });
  it.each([
    ['source read sync', "expect(readFileSync('source.ts')).toBe('x')"],
    ['source read async', "expect(readFile('source.ts')).toBe('x')"],
    ['mutation aware', 'expect(__stryker__.activeMutant).toBe(0)'],
    ['self comparison', 'expect(threshold(5) === threshold(5)).toBe(true)'],
    ['computed expectation', 'expect(threshold(5)).toBe(threshold(5))'],
    ['empty', '{}'],
  ])('B03: refuses %s', (_name, expression) => expect(() => validate(`${original}test('edge', () => ${expression});\n`)).toThrow());
});
