import { describe, expect, it } from 'vitest';
import { compareMutationReports, parseStrykerReport } from './report.js';

// Redacted structural fixture from the schema 1.0 M2 formatDistance report.
export const fixturePath = 'src/formatDistance/index.ts';
export function reportFixture({ id = '17', status = 'Survived', replacement = 'seconds < 5',
  path = fixturePath, source = 'seconds <= 5\n' } = {}) {
  return {
    files: { [path]: { language: 'typescript', source, mutants: [{
      id, mutatorName: 'EqualityOperator', replacement, status, static: false, testsCompleted: 2,
      coveredBy: ['736'], killedBy: status === 'Killed' ? ['737'] : [],
      location: { end: { column: 13, line: 1 }, start: { column: 1, line: 1 } },
    }] } },
    schemaVersion: '1.0', thresholds: { high: 80, low: 60 }, testFiles: {},
    projectRoot: '/redacted', config: {}, framework: { name: 'StrykerJS', version: 'redacted' },
  };
}

describe('Stryker JSON', () => {
  it('parses the report envelope and validates its version and mandatory shape', () => {
    const report = parseStrykerReport(reportFixture());
    expect(report.counts).toMatchObject({ Survived: 1, total: 1 });
    expect([...report.faults.values()][0]).toMatchObject({ filePath: fixturePath, status: 'Survived' });
    expect(() => parseStrykerReport(reportFixture().files)).toThrow();
    expect(() => parseStrykerReport({ ...reportFixture(), schemaVersion: '2.0' })).toThrow();
    expect(() => parseStrykerReport(reportFixture({ source: 'short' }))).toThrow('span');
  });

  it('preserves static regex mutants with empty coverage in both report views', () => {
    const path = 'src/parseISO/index.ts';
    const regex = '/([Z+-].*)$/';
    const prefix = 'const patterns = { timezone: ';
    const source = `${prefix}${regex} };\n`;
    const mutant = { id: '18', mutatorName: 'Regex', replacement: '/([Z+-].+)$/',
      status: 'Survived', static: true, coveredBy: [],
      location: { start: { line: 1, column: prefix.length + 1 },
        end: { line: 1, column: prefix.length + regex.length + 1 } } };
    const report = parseStrykerReport({ schemaVersion: '1.0', files: {
      [path]: { language: 'typescript', source, mutants: [mutant] },
    } });
    expect.soft(report.files[path]?.mutants).toMatchObject([{ static: true, coveredBy: [] }]);
    expect([...report.faults.values()]).toMatchObject([
      { filePath: path, status: 'Survived', mutant: { static: true, coveredBy: [] } },
    ]);
  });

  it('compares stable identities, not reused or renumbered Stryker IDs', () => {
    const before = parseStrykerReport(reportFixture());
    const fingerprint = [...before.faults.keys()][0]!;
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const same = parseStrykerReport(reportFixture({ id: '99', path: './src\\formatDistance\\index.ts',
      source: 'seconds <= 5\r\n', status: 'Killed' }));
    expect(compareMutationReports(before, same, fingerprint).targetKilled).toBe(true);
    for (const change of [{ replacement: 'seconds > 5' }, { source: 'seconds <= 6\n' },
      { path: 'other/index.ts' }]) {
      const different = parseStrykerReport(reportFixture({ ...change, status: 'Killed' }));
      expect(compareMutationReports(before, different, fingerprint).valid).toBe(false);
    }
    expect(compareMutationReports(before, same, '17').valid).toBe(false);
    expect(compareMutationReports(same, parseStrykerReport({ schemaVersion: '1.0', files: {} }), fingerprint)
      .regressions).toEqual([fingerprint]);
  });
});
