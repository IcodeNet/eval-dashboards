import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { tsImport } from 'tsx/esm/api';

const { createArtifactIntakeHandler } = await tsImport('../hosted/ingestion/http.ts', import.meta.url);
const { privateArtifactFiles } = await tsImport('../hosted/ingestion/private-blobs.ts', import.meta.url);
const { postgresArtifactAcceptance } = await tsImport('../hosted/ingestion/store.ts', import.meta.url);
const { createArtifactIndexer } = await tsImport('../hosted/workers/processor.ts', import.meta.url);
const { buildArtifactIndex } = await tsImport('../hosted/workers/index-facts.ts', import.meta.url);
const { evaluateReportPolicy } = await tsImport('../src/gates/evaluate-policy.ts', import.meta.url);
const { analyzeRun } = await tsImport('../src/analytics/run-analytics.ts', import.meta.url);
const { generateApiCredentialSecret, authenticateApiCredential } = await tsImport('../hosted/auth/api-credentials.ts', import.meta.url);

// Pinned official multi-platform PostgreSQL integration image. The
// database has no network and no host port/volume; only this owned test container
// is removed. No external database URL or production credentials are accepted.
const image = readFileSync(new URL('../hosted/postgres/test/Dockerfile', import.meta.url), 'utf8')
  .match(/^FROM (postgres:[0-9]+@sha256:[a-f0-9]{64})$/m)?.[1];
assert.ok(image, 'Test image must pin an official PostgreSQL tag and digest');
// Freeze a local Docker target for every command; do not follow a remote context
// or a later context switch while creating/removing this disposable container.
const dockerEndpointArgs = (() => {
  const explicitHost = !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST;
  if (explicitHost) {
    assert.match(explicitHost, /^(unix|npipe):\/\//, 'Hosted DB checks require a local Docker socket');
    return ['--host', explicitHost];
  }
  const context = execFileSync('docker', ['context', 'show'], { encoding: 'utf8' }).trim();
  const endpoint = execFileSync('docker', ['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).trim();
  assert.match(endpoint, /^(unix|npipe):\/\//, 'Hosted DB checks require a local Docker socket');
  return ['--context', context];
})();
const container = `eval-hosted-test-${randomUUID()}`;
const tenantA = '10000000-0000-0000-0000-000000000001';
const tenantB = '10000000-0000-0000-0000-000000000002';
const projectA = '20000000-0000-0000-0000-000000000001';
const projectA2 = '20000000-0000-0000-0000-000000000002';
const projectB = '20000000-0000-0000-0000-000000000003';
const artifactA = '30000000-0000-0000-0000-000000000001';
const artifactA2 = '30000000-0000-0000-0000-000000000002';
const artifactB = '30000000-0000-0000-0000-000000000003';
const digest = `decode('${'11'.repeat(32)}', 'hex')`;
let startAttempted = false;
const sql = (input, errorCode, user = 'postgres') => {
  const result = spawnSync('docker', [...dockerEndpointArgs, 'exec', '-i', container, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-U', user, '-d', 'eval_hosted_test'], { input, encoding: 'utf8', timeout: 15_000 });
  if (errorCode) {
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, new RegExp(`ERROR:  ${errorCode}:`));
    return result.stderr;
  }
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
};
const authSql = (input, errorCode) => sql(input, errorCode, 'eval_hosted_auth_test_login');
const appSql = (input, errorCode) => sql(input, errorCode, 'eval_hosted_test_login');
const scoped = (tenant, project, query, errorCode, rollback = false) => appSql(`BEGIN; SET LOCAL ROLE eval_hosted_app;
  SET LOCAL eval_hosted.tenant_id = '${tenant}'; SET LOCAL eval_hosted.project_id = '${project ?? ''}';
  ${query}; ${rollback ? 'ROLLBACK' : 'COMMIT'};`, errorCode);
const artifactInsert = (tenant, project, id, run = 'same-run', revision = 1, hash = digest) =>
  `INSERT INTO eval_hosted.artifacts (tenant_id, project_id, id, external_run_id, revision, schema_version, sha256, content_bytes)
   VALUES ('${tenant}', '${project}', '${id}', '${run}', ${revision}, 'eval-report/v1', ${hash}, 100)`;

before(async () => {
  startAttempted = true;
  execFileSync('docker', [...dockerEndpointArgs, 'run', '--detach', '--name', container, '--network', 'none', '--memory', '256m', '--tmpfs', '/var/lib/postgresql/data:rw', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=eval_hosted_test', image], { stdio: 'pipe', timeout: 120_000 });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    // Wait for the final postmaster, not the temporary initialization server.
    const pid = spawnSync('docker', [...dockerEndpointArgs, 'exec', container, 'cat', '/proc/1/comm'], { encoding: 'utf8', timeout: 5_000 });
    if (pid.status === 0 && pid.stdout.trim() === 'postgres') {
      const probe = spawnSync('docker', [...dockerEndpointArgs, 'exec', container, 'psql', '-XqAt', '-U', 'postgres', '-d', 'eval_hosted_test', '-c', 'SELECT 1'], { encoding: 'utf8', timeout: 5_000 });
      if (probe.status === 0 && probe.stdout.trim() === '1') { ready = true; break; }
    }
    await delay(500);
  }
  assert.ok(ready, 'Isolated PostgreSQL did not become ready');
  // Simulate an existing cluster with permissive defaults. The migration must
  // explicitly remove PUBLIC table access before granting its application role.
  sql('CREATE ROLE eval_hosted_migration_test LOGIN CREATEROLE NOSUPERUSER NOCREATEDB NOREPLICATION NOBYPASSRLS; ALTER DATABASE eval_hosted_test OWNER TO eval_hosted_migration_test');
  sql('ALTER DEFAULT PRIVILEGES FOR ROLE eval_hosted_migration_test GRANT ALL ON TABLES TO PUBLIC');
  sql(readFileSync(new URL('../hosted/postgres/migrations/001-storage-foundation.sql', import.meta.url), 'utf8'), undefined, 'eval_hosted_migration_test');
  assert.equal(sql("SELECT (to_regclass('eval_hosted.api_credentials') IS NULL)::int || ':' || (to_regprocedure('eval_hosted.resolve_api_credential(bytea)') IS NULL)::int"), '1:1');
  console.log('Storage-only baseline has no credential table or resolver; applying credential migration.');
  sql(readFileSync(new URL('../hosted/postgres/migrations/002-api-credentials.sql', import.meta.url), 'utf8'), undefined, 'eval_hosted_migration_test');
  sql(readFileSync(new URL('../hosted/postgres/migrations/003-artifact-intake.sql', import.meta.url), 'utf8'), undefined, 'eval_hosted_migration_test');
  sql(readFileSync(new URL('../hosted/postgres/migrations/004-worker-leases.sql', import.meta.url), 'utf8'), undefined, 'eval_hosted_migration_test');
  sql(readFileSync(new URL('../hosted/postgres/migrations/005-artifact-index.sql', import.meta.url), 'utf8'), undefined, 'eval_hosted_migration_test');
  sql('CREATE ROLE eval_hosted_auth_test_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; GRANT eval_hosted_auth_lookup TO eval_hosted_auth_test_login');
  sql('CREATE ROLE eval_hosted_test_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; GRANT eval_hosted_app TO eval_hosted_test_login');
  console.log(`Migrations applied as ${sql('SELECT current_user', undefined, 'eval_hosted_migration_test')}; non-superuser database owner with CREATEROLE.`);
  console.log(`Real database: ${sql('SHOW server_version')}; isolated container; no external database`);
  sql(`INSERT INTO eval_hosted.tenants (id, name) VALUES ('${tenantA}', 'Synthetic A'), ('${tenantB}', 'Synthetic B');
    INSERT INTO eval_hosted.projects (tenant_id, id, name) VALUES
      ('${tenantA}', '${projectA}', 'A1'), ('${tenantA}', '${projectA2}', 'A2'), ('${tenantB}', '${projectB}', 'B1');
    ${artifactInsert(tenantA, projectA, artifactA)};
    ${artifactInsert(tenantA, projectA2, artifactA2)};
    ${artifactInsert(tenantB, projectB, artifactB)};
    INSERT INTO eval_hosted.accounts (email) VALUES ('synthetic-a@example.invalid'), ('synthetic-b@example.invalid');
    INSERT INTO eval_hosted.idempotency_records VALUES
      ('${tenantA}','${projectA}','same-key','${artifactA}',${digest},now()),
      ('${tenantB}','${projectB}','same-key','${artifactB}',${digest},now());`);
});
after(() => {
  if (!startAttempted) return;
  const removed = spawnSync('docker', [...dockerEndpointArgs, 'rm', '--force', '--volumes', container], { encoding: 'utf8', timeout: 15_000 });
  assert.ok(removed.status === 0 || removed.stderr?.includes('No such container'), removed.stderr || removed.error?.message);
  console.log(removed.status === 0 ? 'Owned PostgreSQL test container removed.' : 'No owned PostgreSQL test container remained.');
});

test('application role cannot bypass RLS and every granted table forces it', () => {
  assert.equal(sql("SELECT rolsuper OR rolbypassrls OR rolcanlogin FROM pg_roles WHERE rolname = 'eval_hosted_app'"), 'f');
  assert.equal(sql("SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'eval_hosted_test_login'"), 'f');
  assert.equal(appSql('SELECT current_user'), 'eval_hosted_test_login');
  assert.equal(sql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eval_hosted' AND c.relname IN ('tenants','memberships','projects','artifacts','idempotency_records','ingestion_jobs') AND c.relrowsecurity AND c.relforcerowsecurity"), '6');
});
test('missing tenant context denies reads and writes', () => {
  assert.equal(appSql('SELECT count(*) FROM eval_hosted.artifacts'), '0');
  appSql(artifactInsert(tenantA, projectA, randomUUID(), 'no-context'), '42501');
});
test('tenant and project context scope reads without caller WHERE filters', () => {
  assert.equal(scoped(tenantA, undefined, 'SELECT count(*) FROM eval_hosted.artifacts'), '2');
  assert.equal(scoped(tenantB, undefined, 'SELECT count(*) FROM eval_hosted.artifacts'), '1');
  assert.equal(scoped(tenantA, projectA, 'SELECT count(*) FROM eval_hosted.artifacts'), '1');
  assert.equal(scoped(tenantA, projectB, 'SELECT count(*) FROM eval_hosted.artifacts'), '0');
});
test('forged tenant or same-tenant project writes fail closed', () => {
  scoped(tenantA, projectA, artifactInsert(tenantB, projectB, randomUUID(), 'forged'), '42501');
  scoped(tenantA, projectA, artifactInsert(tenantA, projectA2, randomUUID(), 'forged'), '42501');
});
test('a UUID-only foreign-key control accepts the mismatch that scoped keys reject', () => {
  const control = sql(`CREATE TEMP TABLE control_projects (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);
    CREATE TEMP TABLE control_artifacts (tenant_id uuid NOT NULL, project_id uuid REFERENCES control_projects(id));
    INSERT INTO control_projects VALUES ('${projectB}', '${tenantB}');
    INSERT INTO control_artifacts VALUES ('${tenantA}', '${projectB}');
    SELECT count(*) FROM control_artifacts a JOIN control_projects p ON p.id=a.project_id WHERE a.tenant_id<>p.tenant_id;`);
  assert.equal(control, '1');
  sql(artifactInsert(tenantA, projectB, randomUUID(), 'same-mismatch'), '23503');
  console.log('Synthetic UUID-only FK control accepted 1 cross-tenant reference; scoped schema rejected the same IDs with SQLSTATE 23503.');
});
test('composite foreign keys block cross-tenant and cross-project references even for the owner', () => {
  for (const artifact of [artifactB, artifactA2]) sql(`INSERT INTO eval_hosted.ingestion_jobs (tenant_id, project_id, artifact_id) VALUES ('${tenantA}', '${projectA}', '${artifact}')`, '23503');
  sql(artifactInsert(tenantA, projectB, randomUUID(), 'wrong-parent'), '23503');
});
test('run identity/revision is unique within a project, while explicit new revisions append', () => {
  sql(artifactInsert(tenantA, projectA, randomUUID(), 'same-run', 1, `decode('${'22'.repeat(32)}','hex')`), '23505');
  scoped(tenantA, projectA, artifactInsert(tenantA, projectA, randomUUID(), 'same-run', 2, `decode('${'22'.repeat(32)}','hex')`), undefined, true);
  assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.artifacts WHERE external_run_id='same-run'"), '1');
});
test('hosted identity/digest bounds reject malformed metadata without changing the portable schema', () => {
  for (const [run, revision, hash] of [
    ['', 1, `decode('${'22'.repeat(32)}','hex')`],
    ['x'.repeat(513), 1, `decode('${'22'.repeat(32)}','hex')`],
    ['bad-revision', 0, `decode('${'22'.repeat(32)}','hex')`],
    ['bad-digest', 1, `decode('${'22'.repeat(31)}','hex')`],
  ]) sql(artifactInsert(tenantA, projectA, randomUUID(), run, revision, hash), '23514');
  const maxId = 'x'.repeat(512);
  const out = scoped(tenantA, projectA, `${artifactInsert(tenantA, projectA, randomUUID(), maxId, 1, `decode('${'22'.repeat(32)}','hex')`)} RETURNING octet_length(external_run_id)`, undefined, true);
  assert.equal(out, '512');
});
test('artifact revisions and idempotency mappings cannot be overwritten', () => {
  sql(`UPDATE eval_hosted.artifacts SET content_bytes=101 WHERE id='${artifactA}'`, '55000');
  scoped(tenantA, projectA, `DELETE FROM eval_hosted.artifacts WHERE id='${artifactA}'`, '42501');
  sql(`BEGIN; INSERT INTO eval_hosted.idempotency_records VALUES ('${tenantA}','${projectA}','immutable','${artifactA}',${digest},now()); UPDATE eval_hosted.idempotency_records SET request_key='changed'`, '55000');
});
test('idempotency keys bind exact artifact digest and project', () => {
  sql(`BEGIN; INSERT INTO eval_hosted.idempotency_records VALUES ('${tenantA}','${projectA}','delivery-1','${artifactA}',${digest},now()); INSERT INTO eval_hosted.idempotency_records VALUES ('${tenantA}','${projectA}','delivery-1','${artifactA}',${digest},now())`, '23505');
  sql(`INSERT INTO eval_hosted.idempotency_records VALUES ('${tenantA}','${projectA}','bad-digest','${artifactA}',decode('${'22'.repeat(32)}','hex'),now())`, '23503');
  sql(`INSERT INTO eval_hosted.idempotency_records VALUES ('${tenantA}','${projectA}','bad-scope','${artifactB}',${digest},now())`, '23503');
});
test('the same delivery key is isolated across tenants and visible only in its scope', () => {
  assert.equal(scoped(tenantA, projectA, 'SELECT count(*) FROM eval_hosted.idempotency_records'), '1');
  assert.equal(scoped(tenantB, projectB, 'SELECT count(*) FROM eval_hosted.idempotency_records'), '1');
  assert.equal(scoped(tenantA, projectB, 'SELECT count(*) FROM eval_hosted.idempotency_records'), '0');
  assert.equal(scoped(tenantA, projectA, `INSERT INTO eval_hosted.idempotency_records VALUES ('${tenantA}','${projectA}','new-key','${artifactA}',${digest},now()) RETURNING request_key`, undefined, true), 'new-key');
});
test('an immutable artifact has one durable job rather than duplicated work records', () => {
  const insert = `INSERT INTO eval_hosted.ingestion_jobs (tenant_id,project_id,artifact_id) VALUES ('${tenantA}','${projectA}','${artifactA}')`;
  sql(`BEGIN; ${insert}; ${insert}`, '23505');
});
test('processing completion can carry failed quality without becoming a processing error', () => {
  const out = scoped(tenantA, projectA, `INSERT INTO eval_hosted.ingestion_jobs (tenant_id,project_id,artifact_id,state,attempts,started_at,finished_at,quality_status)
    VALUES ('${tenantA}','${projectA}','${artifactA}','completed',1,now(),now(),'failed') RETURNING state || ':' || quality_status`, undefined, true);
  assert.equal(out, 'completed:failed');
});
test('a scoped worker can complete a lease and clears lease metadata', () => {
  const out = scoped(tenantA, projectA, `INSERT INTO eval_hosted.ingestion_jobs (tenant_id,project_id,artifact_id,state,attempts,started_at,lease_token,lease_expires_at)
    VALUES ('${tenantA}','${projectA}','${artifactA}','running',1,now(),gen_random_uuid(),now()+interval '1 minute');
    UPDATE eval_hosted.ingestion_jobs SET state='completed',lease_token=NULL,lease_expires_at=NULL,finished_at=now(),quality_status='passed'
    WHERE artifact_id='${artifactA}' RETURNING state`, undefined, true);
  assert.equal(out, 'completed');
});
test('incomplete job metadata cannot carry completed state, quality, or partial leases', () => {
  const base = `INSERT INTO eval_hosted.ingestion_jobs (tenant_id,project_id,artifact_id,state,lease_token,attempts,started_at,finished_at,quality_status) VALUES ('${tenantA}','${projectA}','${artifactA}',`;
  for (const values of ["'completed',NULL,0,NULL,NULL,NULL)", "'queued',NULL,0,NULL,NULL,'passed')", "'running',gen_random_uuid(),1,now(),NULL,NULL)", "'completed',NULL,1,now()+interval '1 day',now(),'passed')"]) sql(base + values, '23514');
});
test('artifact source keys are tenant/project scoped and digest-derived', () => {
  const key = scoped(tenantA, projectA, `SELECT object_key FROM eval_hosted.artifacts WHERE id='${artifactA}'`);
  assert.equal(key, `artifacts/${tenantA}/${projectA}/${'11'.repeat(32)}`);
  assert.notEqual(key, scoped(tenantB, projectB, `SELECT object_key FROM eval_hosted.artifacts WHERE id='${artifactB}'`));
});
test('SET LOCAL tenant/project context disappears after commit and rollback on the same connection', () => {
  assert.equal(appSql(`BEGIN; SET LOCAL ROLE eval_hosted_app; SET LOCAL eval_hosted.tenant_id='${tenantA}'; SELECT count(*) FROM eval_hosted.artifacts; COMMIT;
    BEGIN; SET LOCAL ROLE eval_hosted_app; SELECT count(*) FROM eval_hosted.artifacts; COMMIT;
    BEGIN; SET LOCAL ROLE eval_hosted_app; SET LOCAL eval_hosted.tenant_id='${tenantA}'; SET LOCAL eval_hosted.project_id='${projectA}'; SELECT count(*) FROM eval_hosted.artifacts; ROLLBACK;
    BEGIN; SET LOCAL ROLE eval_hosted_app; SELECT count(*) FROM eval_hosted.artifacts; COMMIT;`), '2\n0\n1\n0');
});
test('global identity records and schema changes are not granted to the application role', () => {
  appSql('SELECT * FROM eval_hosted.accounts', '42501');
  appSql('TRUNCATE eval_hosted.artifacts', '42501');
  appSql('CREATE TABLE eval_hosted.unauthorized (id integer)', '42501');
  appSql('SET ROLE postgres', '42501');
  appSql('SET row_security=off; SELECT * FROM eval_hosted.artifacts', '42501');
});
test('migration reapply fails transactionally and preserves existing artifacts', () => {
  sql(readFileSync(new URL('../hosted/postgres/migrations/001-storage-foundation.sql', import.meta.url), 'utf8'), '42710', 'eval_hosted_migration_test');
  assert.equal(sql('SELECT version FROM eval_hosted.schema_migrations ORDER BY version'), '1\n2\n3\n4\n5');
  assert.equal(sql('SELECT count(*) FROM eval_hosted.artifacts'), '3');
});

// Credential fixtures contain synthetic digests, never real bearer tokens.
const accountA = '40000000-0000-0000-0000-000000000001';
const accountB = '40000000-0000-0000-0000-000000000002';
const credentialId = '50000000-0000-0000-0000-000000000001';
const credentialHash = `decode('${'aa'.repeat(32)}','hex')`;
const credentialFixture = `
  INSERT INTO eval_hosted.accounts (id,email) VALUES ('${accountA}','credential-a@example.invalid'), ('${accountB}','credential-b@example.invalid');
  INSERT INTO eval_hosted.memberships (tenant_id,account_id,role) VALUES ('${tenantA}','${accountA}','editor'), ('${tenantB}','${accountB}','viewer');
  INSERT INTO eval_hosted.api_credentials (id,tenant_id,project_id,account_id,secret_sha256,scopes,expires_at)
  VALUES ('${credentialId}','${tenantA}','${projectA}','${accountA}',${credentialHash},ARRAY['read','ingest'],now()+interval '1 hour');`;
const resolve = `SELECT tenant_id || ':' || project_id || ':' || array_to_string(scopes,',') FROM eval_hosted.resolve_api_credential(${credentialHash})`;
const ownerFixture = (query, code) => sql(`BEGIN; ${credentialFixture} ${query}; ROLLBACK;`, code);
const authFixture = (query, expected) => {
  // Fixture writes are privileged; the lookup itself uses the restricted role.
  const out = ownerFixture(`SET LOCAL ROLE eval_hosted_auth_test_login; ${query}`);
  assert.equal(out, expected);
};

test('credential lookup is callable by a restricted login with no table access', () => {
  assert.equal(sql("SELECT rolcreaterole AND NOT (rolsuper OR rolbypassrls) FROM pg_roles WHERE rolname='eval_hosted_migration_test'"), 't');
  assert.equal(authSql('SELECT current_user'), 'eval_hosted_auth_test_login');
  for (const table of ['api_credentials','memberships','projects','accounts','artifacts']) authSql(`SELECT * FROM eval_hosted.${table}`, '42501');
  authSql('SET ROLE eval_hosted_auth_owner', '42501');
  authSql('SET ROLE eval_hosted_app', '42501');
  appSql(`SELECT * FROM eval_hosted.resolve_api_credential(${credentialHash})`, '42501');
  appSql('SELECT * FROM eval_hosted.api_credentials', '42501');
  assert.equal(sql("SELECT count(*) FROM pg_roles WHERE rolname IN ('eval_hosted_auth_owner','eval_hosted_auth_lookup') AND NOT (rolsuper OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb)"), '2');
  assert.equal(sql("SELECT pg_get_userbyid(proowner) || ':' || prosecdef::text FROM pg_proc WHERE oid='eval_hosted.resolve_api_credential(bytea)'::regprocedure"), 'eval_hosted_auth_owner:true');
  assert.equal(sql("SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='eval_hosted.api_credentials'::regclass"), 't');
  assert.equal(sql("SELECT has_schema_privilege('eval_hosted_auth_owner','eval_hosted','CREATE')"), 'f');
});
test('active credentials resolve only their stored project even under forged context', () => {
  authFixture(`SET LOCAL eval_hosted.tenant_id='${tenantB}'; SET LOCAL eval_hosted.project_id='${projectB}'; ${resolve}`, `${tenantA}:${projectA}:read,ingest`);
});
test('unknown, null, and malformed credential digests return no identity', () => {
  for (const hash of ["NULL", "decode('aa','hex')", `decode('${'bb'.repeat(32)}','hex')`])
    assert.equal(authSql(`SELECT count(*) FROM eval_hosted.resolve_api_credential(${hash})`), '0');
});
test('revoked, expired, and not-yet-valid credentials return no identity', () => {
  for (const update of ["revoked_at=now()", "created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour'", "created_at=now()+interval '1 hour',expires_at=now()+interval '2 hours'"])
    authFixture(`RESET ROLE; UPDATE eval_hosted.api_credentials SET ${update}; SET LOCAL ROLE eval_hosted_auth_test_login; SELECT count(*) FROM eval_hosted.resolve_api_credential(${credentialHash})`, '0');
});
test('membership downgrade removes ingest immediately, and key scopes never escalate', () => {
  const out = ownerFixture(`${resolve}; UPDATE eval_hosted.memberships SET role='viewer' WHERE account_id='${accountA}';
    SET LOCAL ROLE eval_hosted_auth_test_login; ${resolve}; RESET ROLE;
    UPDATE eval_hosted.api_credentials SET scopes=ARRAY['ingest']; SET LOCAL ROLE eval_hosted_auth_test_login;
    SELECT count(*) FROM eval_hosted.resolve_api_credential(${credentialHash}); RESET ROLE;
    UPDATE eval_hosted.memberships SET role='owner' WHERE account_id='${accountA}'; UPDATE eval_hosted.api_credentials SET scopes=ARRAY['read'];
    SET LOCAL ROLE eval_hosted_auth_test_login; ${resolve}`);
  assert.equal(out, `${tenantA}:${projectA}:read,ingest\n${tenantA}:${projectA}:read\n0\n${tenantA}:${projectA}:read`);
});
test('membership removal invalidates credentials and rejoining does not resurrect them', () => {
  authFixture(`RESET ROLE; DELETE FROM eval_hosted.memberships WHERE account_id='${accountA}';
    INSERT INTO eval_hosted.memberships (tenant_id,account_id,role) VALUES ('${tenantA}','${accountA}','editor');
    SET LOCAL ROLE eval_hosted_auth_test_login; SELECT count(*) FROM eval_hosted.resolve_api_credential(${credentialHash})`, '0');
});
test('credential foreign keys reject mismatched tenant membership and project', () => {
  ownerFixture(`UPDATE eval_hosted.api_credentials SET account_id='${accountB}'`, '23503');
  ownerFixture(`UPDATE eval_hosted.api_credentials SET project_id='${projectB}'`, '23503');
});
test('credential bounds reject unknown or duplicate scopes, bad digests and unlimited expiry', () => {
  for (const update of ["scopes=ARRAY['admin']", "scopes=ARRAY[]::text[]", "scopes=ARRAY['read','read']", "scopes=ARRAY['read',NULL]", "secret_sha256=decode('aa','hex')", "expires_at='infinity'", "expires_at=created_at", "revoked_at=created_at-interval '1 second'"])
    ownerFixture(`UPDATE eval_hosted.api_credentials SET ${update}`, '23514');
  ownerFixture(`INSERT INTO eval_hosted.api_credentials (tenant_id,project_id,account_id,secret_sha256,scopes,expires_at)
    SELECT tenant_id,project_id,account_id,secret_sha256,scopes,expires_at FROM eval_hosted.api_credentials`, '23505');
});
test('lookup ignores caller search path and temporary table shadows', () => {
  authFixture(`CREATE TEMP TABLE api_credentials (secret_sha256 bytea); CREATE TEMP TABLE memberships (role text);
    SET LOCAL search_path=pg_temp,public; ${resolve}`, `${tenantA}:${projectA}:read,ingest`);
  assert.equal(sql("SELECT proconfig::text FROM pg_proc WHERE oid='eval_hosted.resolve_api_credential(bytea)'::regprocedure"), '{"search_path=pg_catalog, pg_temp"}');
});
test('credential migration reapply rolls back without changing migration history', () => {
  sql(readFileSync(new URL('../hosted/postgres/migrations/002-api-credentials.sql', import.meta.url), 'utf8'), '42710', 'eval_hosted_migration_test');
  assert.equal(sql('SELECT version FROM eval_hosted.schema_migrations ORDER BY version'), '1\n2\n3\n4\n5');
});

test('a separately connected lookup login resolves an active key without owner privileges', () => {
  sql(credentialFixture);
  try {
    assert.equal(authSql(resolve), `${tenantA}:${projectA}:read,ingest`);
    authSql('TRUNCATE eval_hosted.api_credentials', '42501');
    authSql("CREATE TABLE eval_hosted.forbidden (id integer)", '42501');
  } finally {
    sql(`DELETE FROM eval_hosted.api_credentials WHERE account_id='${accountA}';
      DELETE FROM eval_hosted.memberships WHERE account_id IN ('${accountA}','${accountB}');
      DELETE FROM eval_hosted.accounts WHERE id IN ('${accountA}','${accountB}')`);
  }
});
test('expiry uses each statement time even inside an already-open transaction', () => {
  // Anchor expiry to the old transaction clock, then move past it before any
  // lookup. Scheduler pauses only make it older; no active-key timing race.
  const out = ownerFixture(`SELECT pg_sleep(0.01);
    UPDATE eval_hosted.api_credentials SET expires_at=transaction_timestamp()+interval '1 microsecond';
    SELECT expires_at > transaction_timestamp() AND expires_at < statement_timestamp() FROM eval_hosted.api_credentials;
    SET LOCAL ROLE eval_hosted_auth_test_login; SELECT count(*) FROM eval_hosted.resolve_api_credential(${credentialHash})`);
  assert.deepEqual(out.split('\n').filter(Boolean), ['t','0']);
});

test('generated bearer secrets enforce stored project, current scope and revocation through real lookup', async () => {
  const { token, secretSha256 } = generateApiCredentialSecret();
  sql(credentialFixture);
  try {
    sql(`UPDATE eval_hosted.api_credentials SET secret_sha256=decode('${secretSha256.toString('hex')}','hex')`);
    const lookup = async hash => {
      assert.ok(Buffer.isBuffer(hash)); assert.equal(hash.length, 32);
      // Hex-only test transport through psql; production clients must bind bytea.
      return JSON.parse(authSql(`SELECT coalesce(json_agg(r),'[]'::json) FROM eval_hosted.resolve_api_credential(decode('${hash.toString('hex')}','hex')) AS r`));
    };
    const request = { authorization: `Bearer ${token}`, projectId: projectA, requiredScope: 'ingest', lookup };
    const active = await authenticateApiCredential(request);
    assert.equal(active.status, 'authorized');
    assert.equal(active.principal.tenantId, tenantA);
    assert.equal(active.principal.projectId, projectA);
    assert.ok(!JSON.stringify(active).includes(token));
    assert.deepEqual(await authenticateApiCredential({ ...request, projectId: projectB }), { status: 'forbidden' });
    sql(`UPDATE eval_hosted.memberships SET role='viewer' WHERE account_id='${accountA}'`);
    assert.deepEqual(await authenticateApiCredential(request), { status: 'forbidden' });
    assert.equal((await authenticateApiCredential({ ...request, requiredScope: 'read' })).status, 'authorized');
    sql(`UPDATE eval_hosted.api_credentials SET revoked_at=now()`);
    assert.deepEqual(await authenticateApiCredential(request), { status: 'unauthenticated' });
  } finally {
    sql(`DELETE FROM eval_hosted.api_credentials WHERE account_id='${accountA}';
      DELETE FROM eval_hosted.memberships WHERE account_id IN ('${accountA}','${accountB}');
      DELETE FROM eval_hosted.accounts WHERE id IN ('${accountA}','${accountB}')`);
  }
});

// SQL literals below transport synthetic test values through local psql only.
// The production adapter supplies a bound values array to the actual client.
const literal = value => Buffer.isBuffer(value) ? `decode('${value.toString('hex')}','hex')`
  : typeof value === 'number' ? String(value) : value === null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const intakeCall = (tenant, project, run, revision, hash, key, size = 123) =>
  `SELECT row_to_json(r) FROM eval_hosted.accept_artifact(${[tenant, project, run, revision, Buffer.from(hash, 'hex'), size, key].map(literal).join(',')}) r`;
const intakeHash = createHash('sha256').update('synthetic-intake').digest('hex');
const asyncSql = async input => {
  const { stdout } = await promisify(execFile)('docker', [...dockerEndpointArgs, 'exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'eval_hosted_test_login', '-d', 'eval_hosted_test', '-c', input], { timeout: 15_000 });
  return stdout.trim();
};

test('intake creates one queued job, preserves replay identity, and restores prior context', () => {
  const call = intakeCall(tenantA, projectA, 'intake-retry', 1, intakeHash, 'intake-retry');
  const first = JSON.parse(appSql(call));
  assert.equal(first.processing_state, 'queued'); assert.equal(first.replayed, false);
  const replay = JSON.parse(appSql(call));
  assert.deepEqual(replay, { ...first, replayed: true });
  const aliasKey = JSON.parse(appSql(intakeCall(tenantA, projectA, 'intake-retry', 1, intakeHash, 'second-delivery')));
  assert.deepEqual(aliasKey, replay);
  assert.equal(scoped(tenantA, projectA, `SELECT count(*) FROM eval_hosted.ingestion_jobs WHERE artifact_id='${first.artifact_id}'`), '1');
  assert.equal(appSql(`BEGIN; SET LOCAL eval_hosted.tenant_id='${tenantB}'; SET LOCAL eval_hosted.project_id='${projectB}';
    ${call}; SELECT eval_hosted.current_tenant() || ':' || eval_hosted.current_project(); COMMIT;`).split('\n').at(-1), `${tenantB}:${projectB}`);
  assert.equal(appSql('SELECT count(*) FROM eval_hosted.artifacts'), '0');
});
test('intake conflicts never overwrite bytes, reused keys or existing revisions', () => {
  const changed = createHash('sha256').update('changed').digest('hex');
  for (const [run, revision, hash, key, size] of [
    ['intake-retry', 1, changed, 'new-conflicting-key', 123],
    ['other-run', 1, changed, 'intake-retry', 123],
    ['intake-retry', 2, changed, 'intake-retry', 123],
    ['intake-retry', 1, intakeHash, 'intake-retry', 124],
    ['other-run', 1, intakeHash, 'new-alias', 123],
  ]) appSql(intakeCall(tenantA, projectA, run, revision, hash, key, size), 'EVD01');
  const revision = JSON.parse(appSql(intakeCall(tenantA, projectA, 'intake-retry', 2, changed, 'explicit-revision-2')));
  assert.equal(revision.replayed, false);
  assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.artifacts WHERE external_run_id='intake-retry'"), '2');
});
test('concurrent identical deliveries converge on one artifact and job', async () => {
  const hash = createHash('sha256').update('concurrent').digest('hex');
  const call = intakeCall(tenantA, projectA, 'intake-concurrent', 1, hash, 'intake-concurrent');
  const results = (await Promise.all([asyncSql(call), asyncSql(call), asyncSql(call)])).map(JSON.parse);
  assert.equal(new Set(results.map(r => r.artifact_id)).size, 1);
  assert.equal(new Set(results.map(r => r.job_id)).size, 1);
  assert.equal(results.filter(r => !r.replayed).length, 1);
});
test('intake scoping, restricted privileges, invalid metadata and rollback remain enforced', () => {
  const other = JSON.parse(appSql(intakeCall(tenantB, projectB, 'intake-retry', 1, intakeHash, 'intake-retry')));
  const own = JSON.parse(appSql(intakeCall(tenantA, projectA, 'intake-retry', 1, intakeHash, 'intake-retry')));
  assert.notEqual(other.artifact_id, own.artifact_id);
  authSql(intakeCall(tenantA, projectA, 'denied', 1, intakeHash, 'denied'), '42501');
  appSql(intakeCall(tenantA, projectB, 'wrong-tenant-project', 1, 'dd'.repeat(32), 'wrong-tenant-project'), '23503');
  appSql(intakeCall(tenantA, projectA, '', 1, intakeHash, 'bad'), '22023');
  appSql(intakeCall(tenantA, projectA, 'bad', 0, intakeHash, 'bad'), '22023');
  const hash = 'ee'.repeat(32);
  appSql(`BEGIN; ${intakeCall(tenantA, projectA, 'rolled-back-intake', 1, hash, 'rolled-back-intake')}; ROLLBACK;`);
  assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.artifacts WHERE external_run_id='rolled-back-intake'"), '0');
  assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.idempotency_records WHERE request_key='rolled-back-intake'"), '0');
  sql(readFileSync(new URL('../hosted/postgres/migrations/003-artifact-intake.sql', import.meta.url), 'utf8'), '42723', 'eval_hosted_migration_test');
  assert.equal(sql('SELECT version FROM eval_hosted.schema_migrations ORDER BY version'), '1\n2\n3\n4\n5');
});
test('real HTTP intake validates bytes, persists private files and returns durable PostgreSQL receipts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-hosted-http-'));
  const { token, secretSha256 } = generateApiCredentialSecret();
  sql(credentialFixture);
  sql(`UPDATE eval_hosted.api_credentials SET secret_sha256=decode('${secretSha256.toString('hex')}','hex')`);
  // PREPARE exercises the adapter's actual SQL text/types; EXECUTE values are
  // synthetic psql test transport, not a production database client.
  const query = async (text, values) => {
    try {
      const rows = JSON.parse(appSql(`PREPARE intake AS SELECT coalesce(json_agg(r),'[]'::json) FROM (${text}) r;
        EXECUTE intake(${values.map(literal).join(',')})`));
      return { rows };
    } catch (error) {
      if (String(error.message).includes('EVD01')) throw { code: 'EVD01' };
      throw error;
    }
  };
  const lookup = async hash => JSON.parse(authSql(`SELECT coalesce(json_agg(r),'[]'::json)
    FROM eval_hosted.resolve_api_credential(decode('${hash.toString('hex')}','hex')) r`));
  const handler = createArtifactIntakeHandler({ lookup, saveBytes: privateArtifactFiles(root), accept: postgresArtifactAcceptance(query) });
  const server = createServer(handler);
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/v1/projects/${projectA}/artifacts`;
    const artifact = JSON.parse(readFileSync(new URL('../examples/basic-json/run-001.json', import.meta.url), 'utf8'));
    artifact.run.id = 'http-intake';
    const body = JSON.stringify(artifact);
    const post = async (body, key = 'http-delivery', revision = '1') => {
      const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key, 'x-eval-revision': revision }, body });
      return { status: response.status, body: await response.json() };
    };
    const first = await post(body);
    assert.equal(first.status, 202); assert.equal(first.body.processingStatus, 'queued'); assert.equal(first.body.replayed, false);
    const replay = await post(body);
    assert.deepEqual(replay, { status: 202, body: { ...first.body, replayed: true } });
    assert.equal((await post(body + ' ', 'new-conflicting-key')).status, 409);
    const nextRevision = await post(body + ' ', 'http-explicit-revision-2', '2');
    assert.equal(nextRevision.status, 202, JSON.stringify(nextRevision));
    const count = sql('SELECT count(*) FROM eval_hosted.artifacts');
    assert.equal((await post('{')).status, 422); assert.equal(sql('SELECT count(*) FROM eval_hosted.artifacts'), count);
    const hash = createHash('sha256').update(body).digest('hex');
    assert.equal(await readFile(join(root, 'artifacts', tenantA, projectA, hash), 'utf8'), body);
    assert.equal(scoped(tenantB, projectB, `SELECT count(*) FROM eval_hosted.artifacts WHERE id='${first.body.artifactId}'`), '0');
    assert.equal(scoped(tenantA, projectA, `SELECT count(*) FROM eval_hosted.ingestion_jobs WHERE artifact_id='${first.body.artifactId}' AND state='queued' AND quality_status IS NULL`), '1');
    sql(`UPDATE eval_hosted.api_credentials SET revoked_at=now()`);
    assert.equal((await post(body)).status, 401);
    console.log('Real HTTP intake: 202 queued, exact retry same receipt, changed bytes 409, revision 2 accepted, malformed 422, revoked 401; private bytes verified; cross-tenant read denied.');
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
    sql(`DELETE FROM eval_hosted.api_credentials WHERE account_id='${accountA}'; DELETE FROM eval_hosted.memberships WHERE account_id IN ('${accountA}','${accountB}'); DELETE FROM eval_hosted.accounts WHERE id IN ('${accountA}','${accountB}')`);
  }
});

test('a database failure after artifact insertion rolls back the artifact and delivery key', () => {
  sql(`CREATE FUNCTION eval_hosted.test_reject_intake_job() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic job write failure' USING ERRCODE='23514'; END $$;
    CREATE TRIGGER test_reject_intake_job BEFORE INSERT ON eval_hosted.ingestion_jobs
      FOR EACH ROW EXECUTE FUNCTION eval_hosted.test_reject_intake_job()`);
  try {
    appSql(intakeCall(tenantA, projectA, 'job-write-failure', 1, 'fa'.repeat(32), 'job-write-failure'), '23514');
    assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.artifacts WHERE external_run_id='job-write-failure'"), '0');
    assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.idempotency_records WHERE request_key='job-write-failure'"), '0');
  } finally {
    sql('DROP TRIGGER test_reject_intake_job ON eval_hosted.ingestion_jobs; DROP FUNCTION eval_hosted.test_reject_intake_job()');
  }
});
test('concurrent changed payloads for one revision allow one winner and one conflict', async () => {
  const calls = ['ab','cd'].map((byte, i) => intakeCall(tenantA, projectA, 'intake-competing', 1, byte.repeat(32), `competing-${i}`));
  const results = await Promise.allSettled(calls.map(asyncSql));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected');
  assert.match(rejected.reason.stderr, /Artifact conflict/);
  assert.equal(scoped(tenantA, projectA, "SELECT count(*) FROM eval_hosted.artifacts WHERE external_run_id='intake-competing'"), '1');
});

const workerProject = (count = 1) => {
  const project = randomUUID();
  sql(`INSERT INTO eval_hosted.projects (tenant_id,id,name) VALUES ('${tenantA}','${project}','Synthetic worker queue')`);
  const jobs = [];
  for (let i = 0; i < count; i++) jobs.push(JSON.parse(appSql(intakeCall(tenantA, project,
    `worker-${i}`, 1, createHash('sha256').update(project + i).digest('hex'), `worker-${i}`))));
  return { project, jobs };
};
const claimCall = (project, seconds = 60, tenant = tenantA) =>
  `SELECT coalesce(json_agg(r),'[]'::json) FROM eval_hosted.claim_ingestion_job('${tenant}','${project}',${seconds}) r`;
const claim = (project, seconds = 60) => JSON.parse(appSql(claimCall(project, seconds)))[0];
const renewCall = (project, job, token = job.lease_token, seconds = 60, tenant = tenantA) =>
  `SELECT eval_hosted.renew_ingestion_lease('${tenant}','${project}','${job.job_id}',${literal(token)},${seconds})`;
const finishCall = (project, job, action = 'complete', quality = 'failed', error = null, backoff = 0, token = job.lease_token, tenant = tenantA) =>
  `SELECT eval_hosted.finish_ingestion_job(${[tenant,project,job.job_id,token,action,quality,error,backoff].map(literal).join(',')})`;
const expire = (project, job) => sql(`UPDATE eval_hosted.ingestion_jobs SET created_at=clock_timestamp()-interval '3 seconds', started_at=clock_timestamp()-interval '2 seconds',
  lease_expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id='${tenantA}' AND project_id='${project}' AND id='${job.job_id}'`);

test('worker claims return scoped source metadata with fresh leases and durable attempts', () => {
  const { project, jobs } = workerProject();
  const job = claim(project);
  assert.equal(job.outcome, 'claimed'); assert.equal(job.job_id, jobs[0].job_id);
  assert.equal(job.artifact_id, jobs[0].artifact_id); assert.equal(job.attempts, 1);
  assert.match(job.lease_token, /^[a-f0-9-]{36}$/);
  assert.equal(job.object_key, `artifacts/${tenantA}/${project}/${job.sha256.slice(2)}`);
  assert.equal(job.content_bytes, 123); assert.equal(job.run_id, 'worker-0'); assert.equal(job.revision, 1);
  assert.equal(claim(project), undefined);
  assert.equal(scoped(tenantA, project, 'SELECT max_attempts FROM eval_hosted.ingestion_jobs'), '3');
});
test('concurrent workers claim distinct jobs and cannot duplicate an active lease', async () => {
  const { project } = workerProject(2);
  const results = (await Promise.all([asyncSql(claimCall(project)), asyncSql(claimCall(project)), asyncSql(claimCall(project))])).flatMap(JSON.parse);
  assert.equal(results.length, 2); assert.equal(new Set(results.map(r=>r.job_id)).size, 2);
  assert.equal(new Set(results.map(r=>r.lease_token)).size, 2);
});
test('a locked oldest job does not block claiming the next queued job', async () => {
  const { project } = workerProject(2);
  const ids = scoped(tenantA, project, 'SELECT id FROM eval_hosted.ingestion_jobs ORDER BY created_at,id').split('\n');
  const marker = Math.floor(Math.random()*1_000_000_000)+1;
  const held = asyncSql(`BEGIN; SET LOCAL eval_hosted.tenant_id='${tenantA}'; SET LOCAL eval_hosted.project_id='${project}';
    SELECT id FROM eval_hosted.ingestion_jobs WHERE id='${ids[0]}' FOR UPDATE;
    SELECT pg_advisory_xact_lock(${marker}); SELECT pg_sleep(60); COMMIT;`).then(()=>null,error=>error);
  let pid;
  try {
    for (let i=0; i<30; i++) {
      pid=sql(`SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=${marker}`);
      if (pid) break;
      await delay(10);
    }
    assert.ok(pid, 'Owned test transaction did not acquire its sentinel lock');
    assert.equal(claim(project).job_id, ids[1]);
  } finally {
    if (pid) sql(`SELECT pg_cancel_backend(${Number(pid)})`);
    const error=await held;
    assert.match(error?.stderr ?? '', /canceling statement due to user request/);
  }
});
test('expired leases are reclaimed with a fresh token and stale workers cannot renew or finish', () => {
  const { project } = workerProject(); const first = claim(project);
  expire(project, first);
  assert.equal(appSql(renewCall(project, first)), '');
  assert.equal(appSql(finishCall(project, first)), 'f');
  const second = claim(project);
  assert.equal(second.job_id, first.job_id); assert.equal(second.attempts, 2);
  assert.notEqual(second.lease_token, first.lease_token);
  assert.equal(appSql(renewCall(project, first)), '');
  assert.equal(appSql(finishCall(project, first)), 'f');
  assert.equal(appSql(finishCall(project, second)), 't');
  assert.equal(appSql(finishCall(project, second)), 'f');
  assert.equal(scoped(tenantA, project, "SELECT state || ':' || quality_status || ':' || (lease_token IS NULL)::text FROM eval_hosted.ingestion_jobs"), 'completed:failed:true');
});
test('heartbeat renews an active lease without shortening it and rejects wrong scope or token', () => {
  const { project } = workerProject(); const job = claim(project, 120);
  assert.equal(appSql(renewCall(project, job, randomUUID())), '');
  assert.equal(appSql(renewCall(projectB, job, job.lease_token, 60, tenantB)), '');
  const renewed = Date.parse(appSql(renewCall(project, job, job.lease_token, 1)));
  assert.ok(renewed>=Date.parse(job.lease_expires_at));
  assert.equal(appSql(finishCall(projectB, job, 'complete', 'passed', null, 0, job.lease_token, tenantB)), 'f');
});
test('retry backoff prevents early claims and the last allowed failure becomes terminal', () => {
  const { project } = workerProject(); let job = claim(project);
  assert.equal(appSql(finishCall(project, job, 'retry', null, 'TEMPORARY_IO', 60)), 't');
  assert.equal(claim(project), undefined);
  assert.equal(scoped(tenantA, project, "SELECT state || ':' || last_error_code FROM eval_hosted.ingestion_jobs"), 'queued:TEMPORARY_IO');
  sql(`UPDATE eval_hosted.ingestion_jobs SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE project_id='${project}'`);
  job=claim(project); assert.equal(job.attempts, 2);
  assert.equal(appSql(finishCall(project, job, 'retry', null, 'TEMPORARY_IO')), 't');
  job=claim(project); assert.equal(job.attempts, 3);
  assert.equal(appSql(finishCall(project, job, 'retry', null, 'TEMPORARY_IO')), 't');
  assert.equal(scoped(tenantA, project, "SELECT state || ':' || error_code || ':' || last_error_code FROM eval_hosted.ingestion_jobs"), 'failed:RETRY_EXHAUSTED:TEMPORARY_IO');
  assert.equal(claim(project), undefined);
});
test('an expired final attempt is retired without granting another lease', () => {
  const { project } = workerProject();
  sql(`UPDATE eval_hosted.ingestion_jobs SET max_attempts=1 WHERE project_id='${project}'`);
  const first=claim(project); expire(project,first);
  const retired=claim(project);
  assert.equal(retired.outcome,'exhausted'); assert.equal(retired.attempts,1); assert.equal(retired.lease_token,null);
  assert.equal(claim(project),undefined);
  assert.equal(scoped(tenantA, project, "SELECT state || ':' || error_code || ':' || last_error_code FROM eval_hosted.ingestion_jobs"), 'failed:RETRY_EXHAUSTED:LEASE_EXPIRED');
});
test('lease checks use the wall clock even inside an old transaction', () => {
  const { project }=workerProject(); const job=claim(project);
  const out=sql(`BEGIN; UPDATE eval_hosted.ingestion_jobs SET created_at=transaction_timestamp()-interval '2 seconds', started_at=transaction_timestamp()-interval '1 second',
    lease_expires_at=transaction_timestamp()+interval '1 microsecond' WHERE id='${job.job_id}'; SELECT pg_sleep(0.01);
    SET LOCAL ROLE eval_hosted_app; ${renewCall(project,job)}; ${finishCall(project,job)}; ROLLBACK;`);
  assert.equal(out.trim(),'f');
});
test('worker operations restore existing context and claim rollback does not consume an attempt', () => {
  const { project }=workerProject();
  appSql(`BEGIN; ${claimCall(project)}; ROLLBACK;`);
  const job=claim(project); assert.equal(job.attempts,1);
  const out=appSql(`BEGIN; SET LOCAL eval_hosted.tenant_id='${tenantB}'; SET LOCAL eval_hosted.project_id='${projectB}';
    ${renewCall(project,job)}; SELECT eval_hosted.current_tenant() || ':' || eval_hosted.current_project();
    ${finishCall(project,job,'fail',null,'INVALID_ARTIFACT')}; SELECT eval_hosted.current_tenant() || ':' || eval_hosted.current_project(); COMMIT;`);
  assert.equal(out.split('\n').filter(line=>line===`${tenantB}:${projectB}`).length,2);
  assert.equal(appSql('SELECT count(*) FROM eval_hosted.ingestion_jobs'),'0');
});
test('worker metadata validation, lookup-role denial and migration rollback remain enforced', () => {
  const { project }=workerProject(); const job=claim(project);
  for (const seconds of [0,3601,'NULL']) appSql(claimCall(project,seconds),'22023');
  authSql(claimCall(project),'42501'); authSql(renewCall(project,job),'42501'); authSql(finishCall(project,job),'42501');
  appSql(finishCall(project,job,'complete',null),'22023');
  appSql(finishCall(project,job,'retry','passed','TEMP_IO'),'22023');
  appSql(finishCall(project,job,'retry',null,'contains private text'),'22023');
  appSql(finishCall(project,job,'retry',null,'TEMP_IO',3601),'22023');
  assert.deepEqual(JSON.parse(appSql(claimCall(projectB,60,tenantA))),[]);
  sql(readFileSync(new URL('../hosted/postgres/migrations/004-worker-leases.sql',import.meta.url),'utf8'),'42701','eval_hosted_migration_test');
  assert.equal(sql('SELECT version FROM eval_hosted.schema_migrations ORDER BY version'),'1\n2\n3\n4\n5');
  console.log('Worker leases: concurrent claims distinct; locked work skipped; expired-token writes denied; backoff and three-attempt cap enforced; completed processing may carry failed quality.');
});

// The worker adapter uses its real SQL and bound values contract. This transport
// only substitutes synthetic test values through PREPARE/EXECUTE in local psql.
const indexQuery = async (text, values) => {
  try {
    const rows=JSON.parse(appSql(`PREPARE worker_query AS SELECT coalesce(json_agg(r),'[]'::json) FROM (${text}) r;
      EXECUTE worker_query(${values.map(literal).join(',')})`));
    return { rows };
  } catch (error) {
    const code=String(error.message).match(/ERROR:  ([A-Z0-9]{5}):/)?.[1];
    throw Object.assign(new Error('Synthetic database query failed'),{code});
  }
};
const indexFixture = async (mutate=()=>undefined, rawBytes) => {
  const project=randomUUID(), root=await mkdtemp(join(tmpdir(),'eval-index-db-'));
  sql(`INSERT INTO eval_hosted.projects(tenant_id,id,name) VALUES('${tenantA}','${project}','Synthetic indexing')`);
  const report=JSON.parse(readFileSync(new URL('../examples/basic-json/run-001.json',import.meta.url),'utf8'));
  report.run.id='indexed-run'; mutate(report);
  const bytes=rawBytes??Buffer.from(JSON.stringify(report));
  const sha256=await privateArtifactFiles(root)({tenantId:tenantA,projectId:project},bytes);
  const receipt=JSON.parse(appSql(intakeCall(tenantA,project,report.run.id,1,sha256,'index-delivery',bytes.length)));
  return {root,project,report,bytes,sha256,receipt,
    run:(overrides={})=>createArtifactIndexer({query:indexQuery,scope:{tenantId:tenantA,projectId:project},root,...overrides})(),
    cleanup:()=>rm(root,{recursive:true,force:true})};
};
const publishCall = (project,job,facts,token=job.lease_token,tenant=tenantA) =>
  `SELECT eval_hosted.publish_artifact_index(${[tenant,project,job.job_id,token].map(literal).join(',')},${literal(JSON.stringify(facts))}::jsonb)`;

test('indexer persists shared facts with unknown telemetry and completes one queued job', async () => {
  const f=await indexFixture();
  try {
    assert.deepEqual(await f.run(),{status:'completed',jobId:f.receipt.job_id});
    assert.deepEqual(await f.run(),{status:'idle'});
    const stored=JSON.parse(scoped(tenantA,f.project,'SELECT row_to_json(r) FROM eval_hosted.indexed_runs r'));
    assert.equal(stored.quality_status,'not-evaluated'); assert.equal(stored.row_count,3);
    assert.deepEqual(stored.analytics,JSON.parse(JSON.stringify(analyzeRun(f.report))));
    assert.equal(stored.analytics.telemetry.cost.measured,0); assert.equal(stored.analytics.telemetry.cost.sum,undefined);
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_rows WHERE cost_usd IS NULL AND total_tokens IS NULL AND duration_ms IS NULL'),'3');
    assert.equal(scoped(tenantA,f.project,"SELECT state || ':' || quality_status FROM eval_hosted.ingestion_jobs"),'completed:not-evaluated');
    assert.equal(scoped(tenantB,projectB,'SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
    assert.equal(scoped(tenantB,projectB,'SELECT count(*) FROM eval_hosted.indexed_rows'),'0');
    assert.equal(appSql('SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
    for (const table of ['indexed_runs','indexed_rows']) {
      authSql(`SELECT * FROM eval_hosted.${table}`,'42501');
      scoped(tenantA,f.project,`DELETE FROM eval_hosted.${table}`,'42501');
      scoped(tenantA,f.project,`UPDATE eval_hosted.${table} SET tenant_id=tenant_id`,'42501');
    }
    assert.equal(sql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eval_hosted' AND c.relname IN ('indexed_runs','indexed_rows') AND c.relrowsecurity AND c.relforcerowsecurity"),'2');
  } finally {await f.cleanup();}
});
test('indexing policy decisions match the complete portable evaluator and retain their version', async () => {
  const f=await indexFixture(report=>{report.rows[0].passed=false;report.rows[0].severity='critical';});
  const policy={id:'deployment',version:'v1',gateConfig:{minPassRate:0,zeroCritical:true}};
  try {
    assert.equal((await f.run({policy})).status,'completed');
    const stored=JSON.parse(scoped(tenantA,f.project,'SELECT row_to_json(r) FROM eval_hosted.indexed_runs r'));
    assert.deepEqual(stored.gate_decision,evaluateReportPolicy({current:f.report,gateConfig:policy.gateConfig}).gateDecision);
    assert.equal(stored.quality_status,'failed');assert.deepEqual(stored.policy_snapshot,policy);
    assert.equal(scoped(tenantA,f.project,"SELECT state || ':' || quality_status FROM eval_hosted.ingestion_jobs"),'completed:failed');
  } finally {await f.cleanup();}
});
test('index facts preserve duplicate case IDs and intentional negative observations', async () => {
  const f=await indexFixture(report=>{
    report.rows=[{...report.rows[0],id:'same-id',passed:false,expectedOutcome:'fail'},{...report.rows[0],id:'same-id'}];
    report.suites=[{id:'answer-quality',name:'Answer quality',total:2,passed:1,failed:1}];delete report.suiteManifests;delete report.rubricContracts;
  });
  try {
    assert.equal((await f.run()).status,'completed');
    assert.equal(scoped(tenantA,f.project,"SELECT count(*) || ':' || count(DISTINCT row_id) || ':' || count(*) FILTER (WHERE matched_expectation) FROM eval_hosted.indexed_rows"),'2:1:2');
    assert.equal(scoped(tenantA,f.project,'SELECT row_count || \':\' || passed_count || \':\' || matched_count FROM eval_hosted.indexed_runs'),'2:1:2');
  } finally {await f.cleanup();}
});
test('stale index publishers cannot write facts or overwrite the current attempt', async () => {
  const f=await indexFixture();
  try {
    const first=claim(f.project),facts=buildArtifactIndex(f.report,{sha256:f.sha256,revision:1});
    expire(f.project,first);const second=claim(f.project);
    assert.equal(appSql(publishCall(f.project,first,facts)),'f');
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
    assert.equal(appSql(publishCall(f.project,second,facts)),'t');
    assert.equal(appSql(publishCall(f.project,first,facts)),'f');
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'1');
    assert.equal(appSql(publishCall(projectB,second,facts,second.lease_token,tenantB)),'f');
  } finally {await f.cleanup();}
});
test('lease loss during fact insertion rolls back all facts and completion together', async () => {
  const f=await indexFixture();
  sql(`CREATE FUNCTION eval_hosted.test_expire_index_lease() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN UPDATE eval_hosted.ingestion_jobs SET lease_expires_at=started_at+interval '1 microsecond'
      WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND artifact_id=NEW.artifact_id; RETURN NEW; END $$;
    CREATE TRIGGER test_expire_index_lease BEFORE INSERT ON eval_hosted.indexed_rows
      FOR EACH ROW EXECUTE FUNCTION eval_hosted.test_expire_index_lease()`);
  try {
    const job=claim(f.project),facts=buildArtifactIndex(f.report,{sha256:f.sha256,revision:1});
    appSql(publishCall(f.project,job,facts),'EVD02');
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_rows'),'0');
    assert.equal(scoped(tenantA,f.project,'SELECT state FROM eval_hosted.ingestion_jobs'),'running');
  } finally {
    sql('DROP TRIGGER test_expire_index_lease ON eval_hosted.indexed_rows;DROP FUNCTION eval_hosted.test_expire_index_lease()');
    await f.cleanup();
  }
});
test('fact-write failures and wrong metadata cannot produce a completed job', async () => {
  const f=await indexFixture();
  try {
    const job=claim(f.project),facts=buildArtifactIndex(f.report,{sha256:f.sha256,revision:1});
    appSql(publishCall(f.project,job,{...facts,runId:'wrong'}),'22023');
    appSql(publishCall(f.project,job,{...facts,rows:[{...facts.rows[0],id:null},...facts.rows.slice(1)]}),'23502');
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
    assert.equal(scoped(tenantA,f.project,'SELECT state FROM eval_hosted.ingestion_jobs'),'running');
    authSql(publishCall(f.project,job,facts),'42501');
    const changed=structuredClone(facts);changed.summary.total+=1;
    appSql(publishCall(f.project,job,changed),'22023');
    changed.summary.total-=1;changed.summary.passed=0;
    appSql(publishCall(f.project,job,changed),'22023');
    sql(readFileSync(new URL('../hosted/postgres/migrations/005-artifact-index.sql',import.meta.url),'utf8'),'42P07','eval_hosted_migration_test');
    assert.equal(sql('SELECT version FROM eval_hosted.schema_migrations ORDER BY version'),'1\n2\n3\n4\n5');
  } finally {await f.cleanup();}
});
test('corrupt sources fail processing, while missing sources retry within the attempt cap', async () => {
  const corrupt=await indexFixture(),missing=await indexFixture();
  try {
    const {writeFile}=await import('node:fs/promises');
    await writeFile(join(corrupt.root,'artifacts',tenantA,corrupt.project,corrupt.sha256),Buffer.alloc(corrupt.bytes.length,0x78));
    assert.equal((await corrupt.run()).code,'SOURCE_DIGEST_MISMATCH');
    assert.equal(scoped(tenantA,corrupt.project,"SELECT state || ':' || error_code || ':' || (quality_status IS NULL)::text FROM eval_hosted.ingestion_jobs"),'failed:SOURCE_DIGEST_MISMATCH:true');
    await rm(join(missing.root,'artifacts',tenantA,missing.project,missing.sha256));
    for(let i=0;i<3;i++) assert.equal((await missing.run({retryDelaySeconds:0})).code,'SOURCE_UNAVAILABLE');
    assert.equal(scoped(tenantA,missing.project,"SELECT state || ':' || error_code FROM eval_hosted.ingestion_jobs"),'failed:RETRY_EXHAUSTED');
    assert.equal(scoped(tenantA,missing.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
  } finally {await corrupt.cleanup();await missing.cleanup();}
});
test('source JSON is revalidated and unsupported index text cannot masquerade as eval failure', async () => {
  const invalid=await indexFixture(undefined,Buffer.from('{}'));
  const nul=await indexFixture(report=>{report.rows[0].id='case\u0000id';});
  const evidence=await indexFixture(report=>{report.rows[0].output='private\u0000evidence';});
  try {
    assert.equal((await invalid.run()).code,'ARTIFACT_INVALID');
    assert.equal((await nul.run()).code,'INDEX_ENCODING_UNSUPPORTED');
    assert.equal(scoped(tenantA,nul.project,"SELECT state || ':' || (quality_status IS NULL)::text FROM eval_hosted.ingestion_jobs"),'failed:true');
    assert.equal((await evidence.run()).status,'completed');
    assert.equal(scoped(tenantA,nul.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'0');
  } finally {await invalid.cleanup();await nul.cleanup();await evidence.cleanup();}
});
test('real HTTP upload progresses from queued receipt to indexed completion and retry sees that same job', async () => {
  const f=await indexFixture();
  // Use a fresh scope; indexFixture's first artifact demonstrates exact replay through HTTP too.
  const {token,secretSha256}=generateApiCredentialSecret();
  sql(credentialFixture.replaceAll(projectA,f.project));
  sql(`UPDATE eval_hosted.api_credentials SET secret_sha256=decode('${secretSha256.toString('hex')}','hex')`);
  const lookup=async hash=>JSON.parse(authSql(`SELECT coalesce(json_agg(r),'[]'::json) FROM eval_hosted.resolve_api_credential(decode('${hash.toString('hex')}','hex')) r`));
  const server=createServer(createArtifactIntakeHandler({lookup,saveBytes:privateArtifactFiles(f.root),accept:postgresArtifactAcceptance(indexQuery)}));
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const post=async()=>{
      const response=await fetch(`http://127.0.0.1:${server.address().port}/v1/projects/${f.project}/artifacts`,{
        method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':'index-delivery'},body:f.bytes});
      assert.equal(response.status,202);return response.json();
    };
    const before=await post();assert.equal(before.processingStatus,'queued');
    assert.equal((await f.run()).status,'completed');
    const after=await post();assert.equal(after.processingStatus,'completed');
    assert.equal(after.artifactId,before.artifactId);assert.equal(after.jobId,before.jobId);assert.equal(after.replayed,true);
    assert.equal(scoped(tenantA,f.project,'SELECT count(*) FROM eval_hosted.indexed_runs'),'1');
    console.log('HTTP-to-indexer: queued receipt -> verified private source -> fenced indexed completion; exact replay keeps artifact/job; quality remains not-evaluated without configured policy.');
  } finally {
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await f.cleanup();
    sql(`DELETE FROM eval_hosted.api_credentials WHERE account_id='${accountA}';DELETE FROM eval_hosted.memberships WHERE account_id IN ('${accountA}','${accountB}');DELETE FROM eval_hosted.accounts WHERE id IN ('${accountA}','${accountB}')`);
  }
});
