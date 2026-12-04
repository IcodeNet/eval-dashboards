import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export class WorkerSourceError extends Error {
  constructor(readonly code: string, readonly retry: boolean) { super(code); }
}
export interface WorkerScope { tenantId: string; projectId: string }
export interface ArtifactSource { sha256: string; contentBytes: number }

/** Private POSIX root and parents must be service-owned and stable, as with intake. */
export async function readArtifactSource(root: string, scope: WorkerScope, source: ArtifactSource, maxBytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024
    || !Number.isSafeInteger(source.contentBytes) || source.contentBytes < 1 || source.contentBytes > maxBytes)
    throw new WorkerSourceError('SOURCE_SIZE_LIMIT', false);
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  if (!isAbsolute(root) || !uuid.test(scope.tenantId) || !uuid.test(scope.projectId) || !/^[a-f0-9]{64}$/.test(source.sha256))
    throw new WorkerSourceError('SOURCE_IDENTITY_INVALID', false);
  try {
    let path = root;
    for (const segment of ['', 'artifacts', scope.tenantId, scope.projectId]) {
      if (segment) path = join(path, segment);
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.geteuid?.())
        throw new WorkerSourceError('SOURCE_UNAVAILABLE', true);
    }
    const file = await open(join(path, source.sha256), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.geteuid?.())
        throw new WorkerSourceError('SOURCE_UNAVAILABLE', true);
      if (stat.size !== source.contentBytes) throw new WorkerSourceError('SOURCE_SIZE_MISMATCH', false);
      // Bound the actual read as well as stat: a concurrently growing file cannot exhaust memory.
      const bytes = Buffer.alloc(source.contentBytes + 1);
      let size = 0;
      while (size < bytes.length) {
        const next = await file.read(bytes, size, bytes.length - size, null);
        if (!next.bytesRead) break;
        size += next.bytesRead;
      }
      if (size !== source.contentBytes) throw new WorkerSourceError('SOURCE_SIZE_MISMATCH', false);
      const result = bytes.subarray(0, size);
      if (createHash('sha256').update(result).digest('hex') !== source.sha256) throw new WorkerSourceError('SOURCE_DIGEST_MISMATCH', false);
      return result;
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof WorkerSourceError) throw error;
    throw new WorkerSourceError('SOURCE_UNAVAILABLE', true);
  }
}
