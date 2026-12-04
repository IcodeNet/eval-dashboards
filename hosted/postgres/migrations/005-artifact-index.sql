-- Derived facts are published only with the matching active worker lease.
BEGIN;
ALTER TABLE eval_hosted.ingestion_jobs ADD CONSTRAINT ingestion_jobs_artifact_reference
  UNIQUE (tenant_id, project_id, id, artifact_id);
CREATE TABLE eval_hosted.indexed_runs (
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  job_id uuid NOT NULL,
  source_sha256 bytea NOT NULL CHECK (octet_length(source_sha256)=32),
  index_version text NOT NULL CHECK (index_version='eval-index/v1'),
  run_id text NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  generated_at text NOT NULL,
  generated_at_ms bigint NOT NULL,
  row_count integer NOT NULL CHECK (row_count>=0),
  passed_count integer NOT NULL CHECK (passed_count BETWEEN 0 AND row_count),
  matched_count integer NOT NULL CHECK (matched_count BETWEEN 0 AND row_count),
  quality_status text NOT NULL CHECK (quality_status IN ('passed','failed','inconclusive','not-evaluated')),
  summary jsonb NOT NULL CHECK (jsonb_typeof(summary)='object'),
  analytics jsonb NOT NULL CHECK (jsonb_typeof(analytics)='object'),
  gate_decision jsonb NOT NULL CHECK (jsonb_typeof(gate_decision)='object'),
  policy_snapshot jsonb,
  indexed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,project_id,artifact_id),
  UNIQUE (tenant_id,project_id,job_id),
  FOREIGN KEY (tenant_id,project_id,artifact_id,source_sha256)
    REFERENCES eval_hosted.artifacts(tenant_id,project_id,id,sha256),
  FOREIGN KEY (tenant_id,project_id,job_id,artifact_id)
    REFERENCES eval_hosted.ingestion_jobs(tenant_id,project_id,id,artifact_id)
);
CREATE TABLE eval_hosted.indexed_rows (
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  position integer NOT NULL CHECK (position>=0),
  row_id text NOT NULL,
  suite text NOT NULL,
  passed boolean NOT NULL,
  matched_expectation boolean NOT NULL,
  kind text,
  severity text,
  category text,
  dataset_id text,
  scenario_id text,
  dataset_version text,
  rubric_version text,
  grader_version text,
  risk_area text,
  prompt_version text,
  agent_version text,
  judge_model text,
  score double precision,
  score_direction text,
  cost_usd double precision CHECK (cost_usd>=0),
  total_tokens double precision CHECK (total_tokens>=0),
  duration_ms double precision CHECK (duration_ms>=0),
  PRIMARY KEY (tenant_id,project_id,artifact_id,position),
  FOREIGN KEY (tenant_id,project_id,artifact_id) REFERENCES eval_hosted.indexed_runs(tenant_id,project_id,artifact_id)
);
DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['indexed_runs','indexed_rows'] LOOP
    EXECUTE format('ALTER TABLE eval_hosted.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE eval_hosted.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY project_scope ON eval_hosted.%I TO eval_hosted_app
      USING (tenant_id=eval_hosted.current_tenant() AND (eval_hosted.current_project() IS NULL OR project_id=eval_hosted.current_project()))
      WITH CHECK (tenant_id=eval_hosted.current_tenant() AND (eval_hosted.current_project() IS NULL OR project_id=eval_hosted.current_project()))',table_name);
  END LOOP;
END $$;
REVOKE ALL ON eval_hosted.indexed_runs,eval_hosted.indexed_rows FROM PUBLIC,eval_hosted_app;
GRANT SELECT,INSERT ON eval_hosted.indexed_runs,eval_hosted.indexed_rows TO eval_hosted_app;
CREATE INDEX indexed_runs_timeline ON eval_hosted.indexed_runs(tenant_id,project_id,generated_at_ms,artifact_id);

CREATE FUNCTION eval_hosted.publish_artifact_index(p_tenant uuid,p_project uuid,p_job uuid,p_token uuid,p_index jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  previous_tenant text:=current_setting('eval_hosted.tenant_id',true);
  previous_project text:=current_setting('eval_hosted.project_id',true);
  job eval_hosted.ingestion_jobs%ROWTYPE;
  source eval_hosted.artifacts%ROWTYPE;
  applied boolean:=false;
BEGIN
  IF p_tenant IS NULL OR p_project IS NULL THEN
    RAISE EXCEPTION 'Invalid worker scope' USING ERRCODE='22023';
  END IF;
  PERFORM set_config('eval_hosted.tenant_id',p_tenant::text,true);
  PERFORM set_config('eval_hosted.project_id',p_project::text,true);
  SELECT j.* INTO job FROM eval_hosted.ingestion_jobs j
    WHERE j.tenant_id=p_tenant AND j.project_id=p_project AND j.id=p_job FOR UPDATE;
  IF FOUND AND job.state='running' AND job.lease_token=p_token AND job.lease_expires_at>clock_timestamp() THEN
    SELECT a.* INTO STRICT source FROM eval_hosted.artifacts a
      WHERE a.tenant_id=p_tenant AND a.project_id=p_project AND a.id=job.artifact_id;
    IF jsonb_typeof(p_index) IS DISTINCT FROM 'object' OR p_index->>'schemaVersion' IS DISTINCT FROM 'eval-index/v1'
      OR p_index->>'runId' IS DISTINCT FROM source.external_run_id
      OR p_index->>'sourceSha256' IS DISTINCT FROM encode(source.sha256,'hex')
      OR (p_index->>'revision')::integer IS DISTINCT FROM source.revision
      OR jsonb_typeof(p_index->'rows') IS DISTINCT FROM 'array'
      OR jsonb_typeof(p_index->'summary') IS DISTINCT FROM 'object'
      OR jsonb_typeof(p_index->'analytics') IS DISTINCT FROM 'object'
      OR jsonb_typeof(p_index->'decision') IS DISTINCT FROM 'object'
      OR (p_index->'decision'->>'status') IS NULL
      OR (p_index->'summary'->>'total')::integer IS DISTINCT FROM jsonb_array_length(p_index->'rows')
      OR (p_index->'summary'->>'passed')::integer IS DISTINCT FROM
        (SELECT count(*)::integer FROM jsonb_array_elements(p_index->'rows') e WHERE (e->>'passed')::boolean)
      OR (p_index->'summary'->>'matchedExpectation')::integer IS DISTINCT FROM
        (SELECT count(*)::integer FROM jsonb_array_elements(p_index->'rows') e WHERE (e->>'matchedExpectation')::boolean) THEN
      RAISE EXCEPTION 'Invalid derived index' USING ERRCODE='22023';
    END IF;
    INSERT INTO eval_hosted.indexed_runs(tenant_id,project_id,artifact_id,job_id,source_sha256,index_version,
      run_id,revision,generated_at,generated_at_ms,row_count,passed_count,matched_count,quality_status,
      summary,analytics,gate_decision,policy_snapshot)
      VALUES(p_tenant,p_project,job.artifact_id,job.id,source.sha256,'eval-index/v1',source.external_run_id,source.revision,
        p_index->>'generatedAt',(p_index->>'generatedAtMs')::bigint,jsonb_array_length(p_index->'rows'),
        (p_index->'summary'->>'passed')::integer,(p_index->'summary'->>'matchedExpectation')::integer,
        p_index->'decision'->>'status',p_index->'summary',p_index->'analytics',p_index->'decision',nullif(p_index->'policy','null'::jsonb));
    INSERT INTO eval_hosted.indexed_rows(tenant_id,project_id,artifact_id,position,row_id,suite,passed,matched_expectation,
      kind,severity,category,dataset_id,scenario_id,dataset_version,rubric_version,grader_version,risk_area,
      prompt_version,agent_version,judge_model,score,score_direction,cost_usd,total_tokens,duration_ms)
      SELECT p_tenant,p_project,job.artifact_id,(ordinality-1)::integer,
        entry->>'id',entry->>'suite',(entry->>'passed')::boolean,(entry->>'matchedExpectation')::boolean,
        entry->>'kind',entry->>'severity',entry->>'category',entry->>'datasetId',entry->>'scenarioId',
        entry->>'datasetVersion',entry->>'rubricVersion',entry->>'graderVersion',entry->>'riskArea',
        entry->>'promptVersion',entry->>'agentVersion',entry->>'judgeModel',(entry->>'score')::double precision,
        entry->>'scoreDirection',(entry->>'costUsd')::double precision,(entry->>'totalTokens')::double precision,(entry->>'durationMs')::double precision
      FROM jsonb_array_elements(p_index->'rows') WITH ORDINALITY AS entries(entry,ordinality);
    -- Recheck expiry after all fact writes. Raising rolls those writes back too.
    IF NOT eval_hosted.finish_ingestion_job(p_tenant,p_project,p_job,p_token,'complete',p_index->'decision'->>'status') THEN
      RAISE EXCEPTION 'Index lease lost' USING ERRCODE='EVD02';
    END IF;
    applied:=true;
  END IF;
  PERFORM set_config('eval_hosted.tenant_id',coalesce(previous_tenant,''),true);
  PERFORM set_config('eval_hosted.project_id',coalesce(previous_project,''),true);
  RETURN applied;
END $$;
REVOKE ALL ON FUNCTION eval_hosted.publish_artifact_index(uuid,uuid,uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eval_hosted.publish_artifact_index(uuid,uuid,uuid,uuid,jsonb) TO eval_hosted_app;
INSERT INTO eval_hosted.schema_migrations(version) VALUES(5);
COMMIT;
