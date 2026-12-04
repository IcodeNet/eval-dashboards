import { isAbsolute } from 'node:path';
import { validateEvalReport } from '../../src/model/validate.js';
import type { IntakeQuery } from '../ingestion/store.js';
import { buildArtifactIndex, type IndexPolicy } from './index-facts.js';
import { readArtifactSource, WorkerSourceError, type WorkerScope } from './source.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const codeOf = (error: unknown) => error && typeof error === 'object' && 'code' in error ? error.code : undefined;
export type WorkerResult = { status: 'idle' | 'unavailable' }
  | { status: 'exhausted' | 'completed' | 'lost-lease'; jobId: string }
  | { status: 'processing-error'; jobId: string; code: string };

/** One bounded item per call; a service supplies pool scheduling and query/storage deadlines. */
export function createArtifactIndexer(options: {
  query: IntakeQuery;
  scope: WorkerScope;
  root: string;
  leaseSeconds?: number;
  retryDelaySeconds?: number;
  maxBytes?: number;
  policy?: IndexPolicy;
}) {
  const root = options.root;
  const scope = Object.freeze({ ...options.scope });
  const leaseSeconds = options.leaseSeconds ?? 60, delay = options.retryDelaySeconds ?? 30;
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  if (!validId(scope.tenantId) || !validId(scope.projectId) || !isAbsolute(root)
    || !Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600
    || !Number.isInteger(delay) || delay < 0 || delay > 3600
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024)
    throw new Error('Invalid indexer configuration');
  // Capture a JSON policy snapshot; later caller mutation must not alter indexed decisions.
  const policy: IndexPolicy | undefined = options.policy === undefined ? undefined : JSON.parse(JSON.stringify(options.policy));
  const query = options.query;
  const boundScope = [scope.tenantId, scope.projectId];
  const booleanResult = (rows: unknown[], key: string): boolean => {
    const row = rows[0] as Record<string, unknown> | undefined;
    if (rows.length !== 1 || !row || typeof row[key] !== 'boolean') throw new Error('Invalid worker acknowledgement');
    return row[key] as boolean;
  };

  return async (): Promise<WorkerResult> => {
    let jobId: string | undefined, token: string | undefined;
    try {
      const { rows } = await query(`SELECT outcome,job_id,artifact_id,lease_token,attempts,object_key,
        encode(sha256,'hex') AS sha256,content_bytes::text AS content_bytes,run_id,revision
        FROM eval_hosted.claim_ingestion_job($1::uuid,$2::uuid,$3::integer)`, [...boundScope,leaseSeconds]);
      if (rows.length === 0) return { status: 'idle' };
      const job = rows[0] as Record<string, unknown> | undefined;
      if (rows.length !== 1 || !job || !validId(job.job_id) || !validId(job.artifact_id)) throw new Error('Invalid worker claim');
      jobId = job.job_id;
      if (job.outcome === 'exhausted' && job.lease_token === null) return { status: 'exhausted', jobId };
      if (job.outcome !== 'claimed' || !validId(job.lease_token) || typeof job.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(job.sha256)
        || typeof job.content_bytes !== 'string' || !/^[1-9][0-9]*$/.test(job.content_bytes)
        || !Number.isSafeInteger(Number(job.content_bytes))
        || typeof job.run_id !== 'string' || !Number.isInteger(job.revision) || Number(job.revision) < 1
        || !Number.isInteger(job.attempts) || Number(job.attempts) < 1
        || job.object_key !== `artifacts/${scope.tenantId}/${scope.projectId}/${job.sha256}`) throw new Error('Invalid worker source');
      token = job.lease_token;
      const bytes = await readArtifactSource(root, scope, { sha256: job.sha256, contentBytes: Number(job.content_bytes) }, maxBytes);
      const renewal = await query('SELECT eval_hosted.renew_ingestion_lease($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::integer) IS NOT NULL AS renewed',
        [...boundScope,jobId,token,leaseSeconds]);
      if (!booleanResult(renewal.rows, 'renewed')) return { status: 'lost-lease', jobId };
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new WorkerSourceError('SOURCE_INVALID_JSON', false); }
      const validated = validateEvalReport(parsed);
      if (!validated.ok) throw new WorkerSourceError('ARTIFACT_INVALID', false);
      if (validated.report.run.id !== job.run_id) throw new WorkerSourceError('ARTIFACT_IDENTITY_MISMATCH', false);
      let index: string;
      try { index = JSON.stringify(buildArtifactIndex(validated.report, { sha256: job.sha256, revision: Number(job.revision) }, policy)); }
      catch { throw new WorkerSourceError('POLICY_INVALID', true); }
      if (Buffer.byteLength(index) > 64 * 1024 * 1024) throw new WorkerSourceError('INDEX_SIZE_LIMIT', false);
      const result = await query('SELECT eval_hosted.publish_artifact_index($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::jsonb) AS applied',
        [...boundScope, jobId, token, index]);
      return { status: booleanResult(result.rows, 'applied') ? 'completed' : 'lost-lease', jobId };
    } catch (error) {
      if (jobId && codeOf(error) === 'EVD02') return { status: 'lost-lease', jobId };
      const failure = error instanceof WorkerSourceError ? error
        : codeOf(error) === '22P05' ? new WorkerSourceError('INDEX_ENCODING_UNSUPPORTED', false) : undefined;
      if (!failure || !jobId || !token) return { status: 'unavailable' };
      try {
        const result = await query('SELECT eval_hosted.finish_ingestion_job($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text,NULL,$6::text,$7::integer) AS applied',
          [...boundScope,jobId,token,failure.retry ? 'retry' : 'fail',failure.code,failure.retry ? delay : 0]);
        return booleanResult(result.rows, 'applied') ? { status: 'processing-error', jobId, code: failure.code } : { status: 'lost-lease', jobId };
      } catch { return { status: 'unavailable' }; }
    }
  };
}
