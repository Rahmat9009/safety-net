import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { deserialize, serialize } from 'node:v8';
import ts from 'typescript';

// Loaded as an isolated Node program, not interpolated into a shell command.
const child = String.raw`
const { deserialize, serialize } = require('node:v8');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const task = deserialize(readFileSync(0));
const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
function observe(value, seen = new Set()) {
  if (value === null || ['boolean', 'string', 'undefined', 'number', 'bigint'].includes(typeof value)) return ['primitive', value];
  if (typeof value !== 'object' || seen.has(value) || seen.size > 128) throw Error('unsupported');
  seen.add(value);
  try {
    if (Object.prototype.toString.call(value) === '[object Date]') return ['date', Date.prototype.getTime.call(value)];
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Object.getOwnPropertySymbols(value).length) throw Error('unsupported');
    const entries = Object.entries(descriptors).filter(([key]) => !Array.isArray(value) || key !== 'length');
    if (entries.some(([, desc]) => !('value' in desc) || !desc.enumerable)) throw Error('unsupported');
    if (Array.isArray(value)) return ['array', value.length, entries.map(([key, desc]) => [key, observe(desc.value, seen)])];
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && Object.getPrototypeOf(proto) !== null) throw Error('unsupported');
    return [proto === null ? 'null-object' : 'object', entries.map(([key, desc]) => [key, observe(desc.value, seen)])];
  } finally { seen.delete(value); }
}
(async () => {
  // Deserialize inputs into the target realm without passing host object/function references to it.
  vm.runInContext((task.moduleGraph ? '' : 'const exports = {}; ') + 'const __decodeM4 = (wire) => {' +
    'const [tag, val, entries] = wire;' +
    'if (tag === "number") return Number(val); if (tag === "bigint") return BigInt(val);' +
    'if (tag === "date") return new Date(Number(val)); if (tag === "undefined") return undefined;' +
    'if (tag === "string" || tag === "boolean") return val; if (tag === "null") return null;' +
    'const obj = tag === "array" ? new Array(val) : tag === "null-object" ? Object.create(null) : {};' +
    'for (const [k, v] of (tag === "array" ? entries : val)) Object.defineProperty(obj, k, {value: __decodeM4(v), enumerable: true, writable: true, configurable: true}); return obj; };\n' + task.code, ctx);
  const entry = 'exports[' + JSON.stringify(task.symbol) + ']';
  if (!vm.runInContext('typeof ' + entry + ' === "function"', ctx)) throw Error('missing symbol');
  const outputs = [];
  const checkImports = () => {
    if (task.moduleGraph && vm.runInContext('__deniedM55()', ctx)) throw Error('Unsupported import');
  };
  for (const input of task.inputs) {
    let value;
    const encoded = JSON.stringify(input);
    const spread = task.callStyle === 'spread' ? '...' : '';
    try { value = await vm.runInContext(entry + '(' + spread + '__decodeM4(' + encoded + '))', ctx); }
    catch (error) {
      checkImports();
      if (/Error\]$/.test(Object.prototype.toString.call(error)) && typeof error.message === 'string') {
        outputs.push(['throw', error.constructor.name, error.name, error.message]);
      } else outputs.push(['throw-value', observe(error)]);
      continue;
    }
    checkImports();
    outputs.push(['return', observe(value)]);
  }
  checkImports();
  process.stdout.write(serialize(outputs));
})().catch(() => { process.exitCode = 2; });
`;

function encode(value: unknown, active: Set<object>, wireSeen?: Set<object>): unknown {
  if (value === null) return ['null'];
  if (typeof value === 'number') return ['number', Object.is(value, -0) ? '-0' : String(value)];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (typeof value === 'undefined' || typeof value === 'boolean' || typeof value === 'string') return [typeof value, value];
  if (typeof value !== 'object' || active.has(value) || active.size > 128 || Object.getOwnPropertySymbols(value).length) {
    throw new Error('UNSUPPORTED_DIGEST_VALUE');
  }
  if (wireSeen?.has(value)) throw new Error('UNSUPPORTED_INPUT_ALIAS');
  wireSeen?.add(value);
  if (value instanceof Date) {
    if (Object.getOwnPropertyNames(value).length) throw new Error('UNSUPPORTED_DATE_PROPERTIES');
    return ['date', String(value.getTime())];
  }
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error('UNSUPPORTED_DIGEST_VALUE');
  }
  active.add(value);
  try {
    const keys = Object.keys(value);
    if (Object.getOwnPropertyNames(value).length !== keys.length + Number(Array.isArray(value))) throw new Error('UNSUPPORTED_PROPERTY');
    const entries = keys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in descriptor)) throw new Error('UNSUPPORTED_DIGEST_VALUE');
      return [key, encode(descriptor.value, active, wireSeen)];
    });
    return Array.isArray(value) ? ['array', value.length, entries] :
      [Object.getPrototypeOf(value) === null ? 'null-object' : 'object', entries];
  } finally { active.delete(value); }
}

export const sealedDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(encode(value, new Set()))).digest('hex');
export const sourceDigest = (source: string) => createHash('sha256').update(source).digest('hex');
export interface ExecutionEnvironment { timezone: 'UTC'; locale: 'C.UTF-8'; isolation: 'linux' | 'local-fixture' }
export const environmentDigest = (env: ExecutionEnvironment) => sealedDigest(['node-v1', process.version, process.platform,
  process.arch, ts.version, env.timezone, env.locale, env.isolation]);

export function compileSubject(source: string, fileName = 'subject.ts'): string {
  const result = ts.transpileModule(source, { fileName, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } });
  if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) throw new Error('SUBJECT_COMPILE');
  return result.outputText;
}

export type CallStyle = 'single' | 'spread';

export async function observeBatch(code: string, symbol: string, inputs: readonly unknown[], env: ExecutionEnvironment,
  timeout: number, callStyle: CallStyle = 'single', moduleGraph = false): Promise<readonly unknown[]> {
  if (!inputs.length || inputs.length > 8 || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120_000 ||
      env.timezone !== 'UTC' || env.locale !== 'C.UTF-8' || !['linux', 'local-fixture'].includes(env.isolation) ||
      !/^[\w$]+$/.test(symbol) || (callStyle !== 'single' && callStyle !== 'spread') ||
      (callStyle === 'spread' && !inputs.every(Array.isArray))) throw new Error('UNSUPPORTED_EXECUTION');
  const task = serialize({ code, symbol, callStyle, moduleGraph, inputs: inputs.map(input => encode(input, new Set(), new Set())) });
  if (task.length > 1_048_576) throw new Error('EXECUTION_INPUT_LIMIT');
  const args = ['--max-old-space-size=96', '-e', child];
  const sandboxed = env.isolation === 'linux';
  const executable = sandboxed ? '/usr/bin/bwrap' : process.execPath;
  const scratch = '/scratch'; // Private mount inside the sandbox, not the host temp directory.
  const argv = sandboxed ? ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', scratch, '--ro-bind', process.execPath, '/node', '--chdir', scratch,
    '--', '/node', ...args] : args;
  return new Promise((resolve, reject) => {
    const proc = execFile(executable, argv, { encoding: 'buffer', timeout, killSignal: 'SIGKILL', maxBuffer: 1_048_576,
      env: { HOME: sandboxed ? scratch : tmpdir(), PATH: '/usr/bin:/bin', TZ: env.timezone, LANG: env.locale } }, (error, stdout) => {
      if (error) { reject(new Error('EXECUTION_INSUFFICIENT')); return; }
      try {
        const observed: unknown = deserialize(stdout);
        if (!Array.isArray(observed) || observed.length !== inputs.length) throw new Error();
        resolve(observed);
      } catch { reject(new Error('INVALID_OBSERVATIONS')); }
    });
    proc.stdin?.on('error', () => undefined);
    proc.stdin?.end(task);
  });
}
