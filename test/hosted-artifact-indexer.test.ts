import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArtifactIndexer } from '../hosted/workers/processor.js';
import { buildArtifactIndex } from '../hosted/workers/index-facts.js';
import { readArtifactSource, WorkerSourceError } from '../hosted/workers/source.js';
import { privateArtifactFiles } from '../hosted/ingestion/private-blobs.js';
import { evaluateReportPolicy } from '../src/gates/evaluate-policy.js';
import { analyzeRun } from '../src/analytics/run-analytics.js';
import { rowMatchedExpectation, summarizeReport, type EvalReportV1 } from '../src/model/eval-report-v1.js';
import type { ApiPrincipal } from '../hosted/auth/api-credentials.js';
const scope = { tenantId: '10000000-0000-0000-0000-000000000001', projectId: '20000000-0000-0000-0000-000000000001' };
const principal: ApiPrincipal = { ...scope, accountId: '40000000-0000-0000-0000-000000000001', credentialId: '50000000-0000-0000-0000-000000000001', scopes: ['ingest'] };
const jobId = '60000000-0000-0000-0000-000000000001', artifactId = '30000000-0000-0000-0000-000000000001', token = '70000000-0000-0000-0000-000000000001';
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture(report?: EvalReportV1) {
  const root = await mkdtemp(join(tmpdir(), 'eval-index-test-')); directories.push(root);
  const source = report ?? JSON.parse(await readFile('examples/basic-json/run-001.json', 'utf8')) as EvalReportV1;
  const bytes = Buffer.from(JSON.stringify(source));
  const sha256 = await privateArtifactFiles(root)(principal, bytes);
  const claim = { outcome: 'claimed', job_id: jobId, artifact_id: artifactId, lease_token: token, attempts: 1,
    object_key: `artifacts/${scope.tenantId}/${scope.projectId}/${sha256}`, sha256, content_bytes: String(bytes.length), run_id: source.run.id, revision: 1 };
  const query = vi.fn(async (text: string, _values: unknown[]): Promise<{ rows: unknown[] }> => ({ rows: text.includes('claim_ingestion_job') ? [claim]
    : text.includes('renew_ingestion_lease') ? [{ renewed: true }] : [{ applied: true }] }));
  const indexer = (overrides: Partial<Parameters<typeof createArtifactIndexer>[0]> = {}) => createArtifactIndexer({ root, scope, query, ...overrides });
  return { root, report: source, bytes, sha256, claim, query, indexer,
    path: join(root, 'artifacts', scope.tenantId, scope.projectId, sha256) };
}

describe('shared artifact indexing facts', () => {
  it('uses the exact portable policy and analytics, including a critical failure', async () => {
    const f = await fixture();
    f.report.rows[0].passed = false; f.report.rows[0].severity = 'critical';
    const policy = { id: 'deployment', version: '1', gateConfig: { minPassRate: 0, zeroCritical: true } };
    const facts = buildArtifactIndex(f.report, { sha256: f.sha256, revision: 2 }, policy);
    expect(facts.decision).toEqual(evaluateReportPolicy({ current: f.report, gateConfig: policy.gateConfig }).gateDecision);
    expect(facts.decision.status).toBe('failed'); expect(facts.analytics).toEqual(analyzeRun(f.report));
    const { run: _run, suites: _suites, ...summary } = summarizeReport(f.report);
    expect(facts.summary).toEqual(summary);
    expect(facts.rows.map(row => row.matchedExpectation)).toEqual(f.report.rows.map(rowMatchedExpectation));
  });
  it('keeps unevaluated policy neutral and absent metrics unknown', async () => {
    const f = await fixture(); const facts = buildArtifactIndex(f.report, { sha256: f.sha256, revision: 1 });
    expect(facts.decision.status).toBe('not-evaluated'); expect(facts.policy).toBeNull();
    expect(facts.analytics.telemetry.cost.measured).toBe(0);
    expect(facts.analytics.telemetry.cost.sum).toBeUndefined();
    expect(facts.rows.every(row => row.costUsd === null && row.totalTokens === null && row.durationMs === null)).toBe(true);
    expect(facts.analytics.telemetry.populationCoverage).toEqual({ dataset: 'unknown', production: 'unknown' });
  });
  it('preserves intentional negatives, duplicate IDs and ambiguous suite versions', async () => {
    const f = await fixture(); f.report.rows = [{ ...f.report.rows[0], id: 'duplicate', passed: false, expectedOutcome: 'fail' }, { ...f.report.rows[0], id: 'duplicate' }];
    f.report.suiteManifests!.push({ ...f.report.suiteManifests![0], datasetVersion: 'other' });
    const facts = buildArtifactIndex(f.report, { sha256: f.sha256, revision: 1 });
    expect(facts.rows).toHaveLength(2); expect(facts.rows[0].matchedExpectation).toBe(true);
    expect(facts.rows.every(row => row.datasetVersion === null && row.riskArea === null)).toBe(true);
  });
});

describe('bounded private source reads', () => {
  it('verifies exact length and digest without following a digest symlink', async () => {
    const f = await fixture();
    expect(await readArtifactSource(f.root, scope, { sha256: f.sha256, contentBytes: f.bytes.length }, f.bytes.length)).toEqual(f.bytes);
    await writeFile(f.path, Buffer.alloc(f.bytes.length, 0x78));
    await expect(readArtifactSource(f.root, scope, { sha256: f.sha256, contentBytes: f.bytes.length }, f.bytes.length)).rejects.toMatchObject({ code: 'SOURCE_DIGEST_MISMATCH', retry: false });
    await rm(f.path); await symlink(join(f.root, 'outside'), f.path);
    await expect(readArtifactSource(f.root, scope, { sha256: f.sha256, contentBytes: f.bytes.length }, f.bytes.length)).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE', retry: true });
  });
  it('rejects mismatched length, oversized metadata, path identity and public roots', async () => {
    const f = await fixture();
    for (const contentBytes of [0, f.bytes.length + 1, Number.MAX_SAFE_INTEGER])
      await expect(readArtifactSource(f.root, scope, { sha256: f.sha256, contentBytes }, f.bytes.length)).rejects.toBeInstanceOf(WorkerSourceError);
    await expect(readArtifactSource(f.root, { ...scope, projectId: '../escape' }, { sha256: f.sha256, contentBytes: f.bytes.length }, f.bytes.length)).rejects.toMatchObject({ code: 'SOURCE_IDENTITY_INVALID' });
    await chmod(f.root, 0o755);
    await expect(readArtifactSource(f.root, scope, { sha256: f.sha256, contentBytes: f.bytes.length }, f.bytes.length)).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
  });
});

describe('one-item indexer with fenced publication', () => {
  it('binds stored scope, renews, publishes projected facts and strips raw evidence', async () => {
    const f = await fixture(); expect(await f.indexer()()).toEqual({ status: 'completed', jobId });
    expect(f.query.mock.calls.map(call => call[0].match(/eval_hosted\.([a-z_]+)/)![1])).toEqual(['claim_ingestion_job', 'renew_ingestion_lease', 'publish_artifact_index']);
    expect(f.query.mock.calls[0][1]).toEqual([scope.tenantId, scope.projectId, 60]);
    const payload = JSON.parse(f.query.mock.calls[2][1][4] as string);
    expect(payload.rows).toHaveLength(f.report.rows.length); expect(payload.decision.status).toBe('not-evaluated');
    expect(payload.rows[0]).not.toHaveProperty('input'); expect(payload.rows[0]).not.toHaveProperty('output');
    expect(f.query.mock.calls[2][1].slice(0,4)).toEqual([scope.tenantId, scope.projectId, jobId, token]);
  });
  it('captures configuration and policy snapshots against caller mutation', async () => {
    const f = await fixture(); const policy = { id: 'policy', version: 'v1', gateConfig: { minPassRate: 0.99 } };
    const options = { root: f.root, scope: { ...scope }, query: f.query, policy };
    const run = createArtifactIndexer(options); options.root = '/invalid'; options.scope.projectId = artifactId; policy.gateConfig.minPassRate = 0;
    expect(await run()).toEqual({ status: 'completed', jobId });
    expect(JSON.parse(f.query.mock.calls[2][1][4] as string).policy.gateConfig.minPassRate).toBe(0.99);
  });
  it('returns idle/exhausted without reading or publishing', async () => {
    const f = await fixture();
    for (const [rows, result] of [[[], { status: 'idle' }], [[{ outcome: 'exhausted', job_id: jobId, artifact_id: artifactId, lease_token: null }], { status: 'exhausted', jobId }]] as const) {
      const query = vi.fn(async () => ({ rows: [...rows] }));
      expect(await f.indexer({ query })()).toEqual(result); expect(query).toHaveBeenCalledTimes(1);
    }
  });
  it('discards stale work when renewal or publication loses its fence', async () => {
    const f = await fixture();
    f.query.mockResolvedValueOnce({ rows: [f.claim] }).mockResolvedValueOnce({ rows: [{ renewed: false }] });
    expect(await f.indexer()()).toEqual({ status: 'lost-lease', jobId }); expect(f.query).toHaveBeenCalledTimes(2);
    f.query.mockClear(); f.query.mockResolvedValueOnce({ rows: [f.claim] }).mockResolvedValueOnce({ rows: [{ renewed: true }] }).mockResolvedValueOnce({ rows: [{ applied: false }] });
    expect(await f.indexer()()).toEqual({ status: 'lost-lease', jobId });
    f.query.mockResolvedValueOnce({ rows: [f.claim] }).mockResolvedValueOnce({ rows: [{ renewed: true }] }).mockRejectedValueOnce({ code: 'EVD02' });
    expect(await f.indexer()()).toEqual({ status: 'lost-lease', jobId });
  });
  it('records corrupt source as permanent processing failure without publishing', async () => {
    const f = await fixture(); await writeFile(f.path, Buffer.alloc(f.bytes.length, 0x78));
    expect(await f.indexer()()).toEqual({ status: 'processing-error', jobId, code: 'SOURCE_DIGEST_MISMATCH' });
    expect(f.query.mock.calls[1][0]).toContain('finish_ingestion_job');
    expect(f.query.mock.calls[1][1]).toEqual([scope.tenantId,scope.projectId,jobId,token,'fail','SOURCE_DIGEST_MISMATCH',0]);
  });
  it('records missing source as retryable without leaking filesystem paths', async () => {
    const f = await fixture(); await rm(f.path);
    expect(await f.indexer()()).toEqual({ status: 'processing-error', jobId, code: 'SOURCE_UNAVAILABLE' });
    expect(f.query.mock.calls[1][1].slice(4)).toEqual(['retry','SOURCE_UNAVAILABLE',30]);
  });
  it.each([Buffer.from('{'), Buffer.from([0xff]), Buffer.from('{}')])('revalidates source UTF-8, JSON and contract (%#)', async bytes => {
    const f = await fixture(); const sha256 = await privateArtifactFiles(f.root)(principal, bytes);
    f.claim.sha256 = sha256; f.claim.content_bytes = String(bytes.length); f.claim.object_key = `artifacts/${scope.tenantId}/${scope.projectId}/${sha256}`;
    const result = await f.indexer()(); expect(result.status).toBe('processing-error');
    expect(f.query.mock.calls.some(call => call[0].includes('publish_artifact_index'))).toBe(false);
  });
  it('denies mismatched run identity and never exposes backend errors or tokens', async () => {
    const f = await fixture(); f.claim.run_id = 'different';
    expect(await f.indexer()()).toEqual({ status: 'processing-error', jobId, code: 'ARTIFACT_IDENTITY_MISMATCH' });
    const query = vi.fn(async () => { throw new Error(`private SQL ${token}`); });
    expect(await f.indexer({ query })()).toEqual({ status: 'unavailable' });
  });
  it('rejects malformed/ambiguous claim or acknowledgement data', async () => {
    const f = await fixture();
    for (const rows of [[f.claim,f.claim], [{ ...f.claim, object_key: '../../escape' }], [{ ...f.claim, content_bytes: '9007199254740993' }], [{ ...f.claim, lease_token: 'bad' }]]) {
      const query = vi.fn(async () => ({ rows }));
      expect(await f.indexer({ query })()).toEqual({ status: 'unavailable' }); expect(query).toHaveBeenCalledTimes(1);
    }
    f.query.mockResolvedValueOnce({ rows: [f.claim] }).mockResolvedValueOnce({ rows: [{ renewed: true }] }).mockResolvedValueOnce({ rows: [{ applied: 'true' }] });
    expect(await f.indexer()()).toEqual({ status: 'unavailable' });
  });
  it('categorizes unsupported PostgreSQL text encoding without exposing the payload', async () => {
    const f = await fixture(); f.query.mockResolvedValueOnce({ rows: [f.claim] }).mockResolvedValueOnce({ rows: [{ renewed: true }] }).mockRejectedValueOnce({ code: '22P05' });
    expect(await f.indexer()()).toEqual({ status: 'processing-error', jobId, code: 'INDEX_ENCODING_UNSUPPORTED' });
  });
});
