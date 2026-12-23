import { lstat, readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const assetPattern = /^[A-Za-z0-9._-]{1,128}$/u;
const contentTypes: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const moduleDir = dirname(fileURLToPath(import.meta.url));
const defaultRoots = [
  resolve(moduleDir, '../../web/dist'),
  resolve(moduleDir, '../../../../apps/web/dist'),
];

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function resolveWebRoot(explicitDir?: string): Promise<string | undefined> {
  const candidates = explicitDir ? [resolve(explicitDir)] : defaultRoots;
  for (const candidate of candidates) {
    if (await isRegularFile(join(candidate, 'index.html'))) return candidate;
  }
  return undefined;
}

export async function readBuiltWebIndex(explicitDir?: string): Promise<string | undefined> {
  const root = await resolveWebRoot(explicitDir);
  if (!root) return undefined;
  return readFile(join(root, 'index.html'), 'utf8');
}

export async function readBuiltFavicon(explicitDir?: string): Promise<Buffer | undefined> {
  const root = await resolveWebRoot(explicitDir);
  if (!root) return undefined;
  const filePath = resolve(root, 'favicon.svg');
  if (!filePath.startsWith(`${root}${sep}`) || !(await isRegularFile(filePath))) return undefined;
  return readFile(filePath);
}

export async function readBuiltWebAsset(name: string, explicitDir?: string): Promise<{ content: Buffer; contentType: string } | undefined> {
  if (!assetPattern.test(name)) return undefined;
  const contentType = contentTypes[extname(name).toLowerCase()];
  if (!contentType) return undefined;
  const root = await resolveWebRoot(explicitDir);
  if (!root) return undefined;
  const assetsDir = resolve(root, 'assets');
  const filePath = resolve(assetsDir, name);
  if (!filePath.startsWith(`${assetsDir}${sep}`)) return undefined;
  if (!(await isRegularFile(filePath))) return undefined;
  return { content: await readFile(filePath), contentType };
}
