const replacement = 'REDACTED';
const privateNames = ['privateInputs', 'reserveInputs', 'privateHashes', 'reserveHashes', 'seed', 'privatePlan'];
const privateKeys = new Set(privateNames.map(name => name.toLowerCase()));
const privateField = /\b(?:private[ _-]?(?:inputs|hashes|plan)|reserve[ _-]?(?:inputs|hashes))\b|(?:^|[\s{,"'])\bseed\b["']?\s*[:=]/iu;

const credentials = [
  /\b(?:github_pat_|ghp_|gho_|sk-|AIza)[\w-]+/giu,
  /\b(?:Bearer|Basic)[ \t]+[\w.+/=-]+/giu,
  /\b(?:token|secret|password|api_key)[ \t]*=[ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&"'<>`,;|)\]}]+)/giu,
];
const hostPaths = [
  /\bfile:\/\/[^\s"'<>`|]+/giu,
  /\b[A-Z]:[\\/]+[^\s"'<>`|,;()[\]{}]+/giu,
  /\\{2}[\w.-]+\\+[^\s"'<>`|,;()[\]{}]+/gu,
  /(?:^|(?<=[\s"'`(=:[,]))\/(?:home|Users|tmp|var|etc|opt|usr|root|mnt|srv|workspace|private|proc|sys|dev|run|bin|lib|sbin|Volumes|Library|Applications)(?:\/[^\s"'<>`|,;()[\]{}]+)+/gu,
  /(?:^|(?<=[\s"'`(=:[,]))\/(?:[A-Za-z0-9._~@:-]+\/[A-Za-z0-9._~@:-]+(?:\/[A-Za-z0-9._~@:-]+)+|[A-Za-z0-9._~@:-]+\/[A-Za-z0-9._~@:-]+\.[A-Za-z0-9_-]+)(?=$|[\s"'<>`,;)[\]{}])/gu,
];

export type PublicValue = null | boolean | number | string | PublicValue[] | { [key: string]: PublicValue };
export type PublicLeak = 'CREDENTIAL' | 'HOST_PATH' | 'PRIVATE_FIELD';

function contains(pattern: RegExp, text: string): boolean {
  return new RegExp(pattern.source, pattern.flags.replace('g', '')).test(text);
}

export function redactPublicText(text: string): string {
  // An unstructured mention may carry raw private values even without a delimiter we can parse.
  if (privateField.test(text)) return replacement;
  return [...credentials, ...hostPaths].reduce((value, pattern) => value.replace(pattern, replacement), text);
}

/** Project public JSON, dropping forbidden keys rather than preserving their names or values. */
export function redactPublicValue(value: unknown): PublicValue {
  return project(value, new Set<object>());
}

function project(value: unknown, ancestors: Set<object>): PublicValue {
  if (typeof value === 'string') return redactPublicText(value);
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (typeof value !== 'object' || ancestors.has(value)) throw new TypeError('INVALID_PUBLIC_VALUE');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return Array.from(value, item => project(item, ancestors));
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) throw new TypeError('INVALID_PUBLIC_VALUE');
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => item !== undefined && !privateKeys.has(key.replace(/[_\s-]/gu, '').toLowerCase()) &&
        redactPublicText(key) === key)
      .map(([key, item]) => [key, project(item, ancestors)]));
  } finally {
    ancestors.delete(value);
  }
}

export function scanForLeaks(content: string): PublicLeak[] {
  // Inspect both the raw bytes as text and Unicode escapes used in JSON or log messages.
  const decoded = content.replace(/\\u([a-f0-9]{4})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll('\\/', '/');
  const forms = [content, decoded];
  const leaks: PublicLeak[] = [];
  if (forms.some(text => credentials.some(pattern => contains(pattern, text)))) leaks.push('CREDENTIAL');
  if (forms.some(text => hostPaths.some(pattern => contains(pattern, text)))) leaks.push('HOST_PATH');
  if (forms.some(text => privateField.test(text) || [...text.matchAll(/"([\w -]+)"\s*:/gu)]
    .some(([, key]) => privateKeys.has(key!.replace(/[_\s-]/gu, '').toLowerCase())))) leaks.push('PRIVATE_FIELD');
  return leaks;
}
