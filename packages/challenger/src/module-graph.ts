import ts from 'typescript';
import { compileSubject } from './observations.js';

const extension = /\.(?:ts|tsx|js)$/;
const safeSegment = (part: string) => part.length > 0 && !/[^\w.-]/.test(part);
const unsafeGraph = () => new Error('UNSUPPORTED_MODULE_GRAPH');

function resolveImport(from: string, specifier: string, indexes: ReadonlyMap<string, number>): number {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) throw unsafeGraph();
  const path = from.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '.') continue;
    if (part === '..') {
      if (!path.length) throw unsafeGraph();
      path.pop();
    } else {
      if (!safeSegment(part)) throw unsafeGraph();
      path.push(part);
    }
  }
  const target = path.join('/');
  const exact = indexes.get(target);
  if (exact !== undefined) return exact;
  const stem = target.endsWith('.js') ? target.slice(0, -3) : target;
  const matches = ['.ts', '.tsx', '.js'].map(ext => indexes.get(stem + ext)).filter(index => index !== undefined);
  if (matches.length !== 1) throw unsafeGraph();
  return matches[0]!;
}

function dependencies(code: string, path: string, indexes: ReadonlyMap<string, number>) {
  const imports = new Map<string, number>();
  const file = ts.createSourceFile(path + '.js', code, ts.ScriptTarget.ES2022, true);
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) throw unsafeGraph();
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const [specifier] = node.arguments;
      if (node.arguments.length !== 1 || !specifier || !ts.isStringLiteralLike(specifier)) throw unsafeGraph();
      imports.set(specifier.text, resolveImport(path, specifier.text, indexes));
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...imports];
}

/** Generate a closed CommonJS loader. Factories, cache and require functions are all VM-local. */
export function compileModuleGraph(entryPath: string, files: Readonly<Record<string, string>>, source: string, sourcePath = entryPath): string {
  const paths = Object.keys(files).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const indexes = new Map(paths.map((path, index) => [path, index]));
  const entry = indexes.get(entryPath);
  const edited = indexes.get(sourcePath);
  if (entry === undefined || edited === undefined || paths.some(path => !extension.test(path) || path.split('/').some(part =>
    !safeSegment(part) || part === '.' || part === '..'))) throw unsafeGraph();
  const codes = paths.map(path => compileSubject(path === sourcePath ? source : files[path]!, path));
  const imports = codes.map((code, index) => dependencies(code, paths[index]!, indexes));
  const reached = new Set<number>();
  function visit(index: number) {
    if (reached.has(index)) return;
    reached.add(index);
    for (const [, dependency] of imports[index]!) visit(dependency);
  }
  visit(entry);
  if (!reached.has(edited)) throw unsafeGraph();
  const factories = codes.map(code => `function (exports, module, require) {\n${code}\n}`);
  return `const [exports, __deniedM55] = ((factories, imports) => {
    const cache = new Map();
    const maps = imports.map(entries => new Map(entries));
    const get = Map.prototype.get.bind(cache);
    const set = Map.prototype.set.bind(cache);
    const lookup = Function.prototype.call.bind(Map.prototype.get);
    const fail = Error;
    let denied = false;
    function load(index) {
      const cached = get(index);
      if (cached) return cached.exports;
      const module = { exports: {} };
      set(index, module);
      const factory = factories[index];
      factory(module.exports, module, specifier => {
        const target = lookup(maps[index], specifier);
        if (target === undefined) { denied = true; throw new fail('Unsupported import'); }
        return load(target);
      });
      return module.exports;
    }
    const entry = load(${entry});
    if (denied) throw new fail('Unsupported import');
    return [entry, () => denied];
  })([${factories.join(',\n')}], ${JSON.stringify(imports)});`;
}
