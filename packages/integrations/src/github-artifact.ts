import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { scanArtifact } from './github-contract.js';
import { RemoteError } from './http.js';

const MAX_ARCHIVE_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 32 * 1024;

export async function readArtifactResponse(response: Response) {
  if (!response.ok || !response.body) throw new RemoteError('INVALID_RESPONSE');
  const stream = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await stream.read();
      if (chunk.done) return Buffer.concat(chunks, length);
      length += chunk.value.length;
      if (length > MAX_ARCHIVE_BYTES) {
        await stream.cancel();
        throw new RemoteError('INVALID_RESPONSE');
      }
      chunks.push(chunk.value);
    }
  } catch { throw new RemoteError('INVALID_RESPONSE'); }
  finally { stream.releaseLock(); }
}

/** Only the single, bounded JSON member produced by the pinned upload action is supported. Never extract paths. */
export function parseArtifactZip(zip: Buffer, digest: string) {
  try {
    if (`sha256:${createHash('sha256').update(zip).digest('hex')}` !== digest) throw new Error();
    const end = zip.length - 22;
    if (zip.readUInt32LE(end) !== 0x06054b50 || zip.readUInt32LE(end + 4) !== 0 ||
        zip.readUInt16LE(end + 8) !== 1 || zip.readUInt16LE(end + 10) !== 1 || zip.readUInt16LE(end + 20) !== 0) throw new Error();
    const central = zip.readUInt32LE(end + 16);
    if (central + zip.readUInt32LE(end + 12) !== end || zip.readUInt32LE(central) !== 0x02014b50 ||
        zip.readUInt32LE(central + 42) !== 0 || zip.readUInt32LE(0) !== 0x04034b50) throw new Error();
    const flag = zip.readUInt16LE(central + 8);
    const method = zip.readUInt16LE(central + 10);
    const compressed = zip.readUInt32LE(central + 20);
    const size = zip.readUInt32LE(central + 24);
    const name = Buffer.from('scan.json');
    const offset = 30 + name.length + zip.readUInt16LE(28);
    if ((flag & ~0x080e) !== 0 || ![0, 8].includes(method) || size > MAX_JSON_BYTES ||
        zip.readUInt16LE(8) !== method || zip.readUInt16LE(26) !== name.length ||
        zip.readUInt16LE(central + 28) !== name.length || !zip.subarray(30, 30 + name.length).equals(name) ||
        !zip.subarray(central + 46, central + 46 + name.length).equals(name) || offset + compressed > central) throw new Error();
    const bytes = zip.subarray(offset, offset + compressed);
    const json = method === 8 ? inflateRawSync(bytes, { maxOutputLength: MAX_JSON_BYTES }) : bytes;
    if (json.length !== size) throw new Error();
    return scanArtifact.parse(JSON.parse(json.toString('utf8')));
  } catch { throw new RemoteError('INVALID_RESPONSE'); }
}

export function approvedArtifactLocation(raw: string | null) {
  if (!raw) throw new RemoteError('INVALID_RESPONSE');
  const url = URL.parse(raw);
  // GitHub-hosted Actions artifact storage. The signed URL itself is never logged.
  if (url?.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !/^productionresultssa[0-9]+\.blob\.core\.windows\.net$/.test(url.hostname)) {
    throw new RemoteError('UNAPPROVED_TARGET');
  }
  return url;
}
