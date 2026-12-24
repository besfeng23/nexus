-- Nexus Phase 8 (slice 2) — Decoupled Memory evidence outbox + strict plan-hash CHECK guards + backup-tier worker alerts
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- Strictly additive & idempotent. Does NOT modify sql/002..sql/016 files, create_workflow_with_plan, or revise_execution_plan.
-- Gemini draft adapted: numbered 017 (016 = canonical JSON hash helpers), plain COALESCE (unqualified).
-- No Tokyo Memory service_role key, no external HTTP from the database.

BEGIN;

-- 1) Outbox table -------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nexus.memory_evidence_outbox (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES nexus.workflows(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES nexus.projects(id) ON DELETE CASCADE,
  artifact_kind text NOT NULL CHECK (artifact_kind IN (
    'ci_run','commit_sha','pr_link','migration_status','readback','verification_bundle'
  )),
  verification_sha256 text NOT NULL CHECK (verification_sha256 ~ '^[0-9a-f]{64}$'),
  summary_payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(summary_payload) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','submitted','failed','skipped')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  submitted_at timestamptz,
  UNIQUE (workflow_id, verification_sha256)
);

CREATE INDEX IF NOT EXISTS memory_evidence_outbox_pending_idx
  ON nexus.memory_evidence_outbox (created_at)
  WHERE status = 'pending';

ALTER TABLE nexus.memory_evidence_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexus.memory_evidence_outbox FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE nexus.memory_evidence_outbox FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE nexus.memory_evidence_outbox TO service_role;

COMMENT ON TABLE nexus.memory_evidence_outbox IS
  'Phase 8: sanitized, decoupled Memory evidence candidates. Writes only via nexus.enqueue_memory_evidence_candidate (SECURITY DEFINER). service_role SELECT-only.';

-- 2) Idempotent enqueue RPC (called best-effort only after a workflow is Completed with a verification_bundle)
CREATE OR REPLACE FUNCTION nexus.enqueue_memory_evidence_candidate(
  p_workflow_id uuid,
  p_artifact_kind text,
  p_verification_sha256 text,
  p_summary_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_wf nexus.workflows%ROWTYPE;
  v_outbox_id uuid;
  v_kind text := pg_catalog.btrim(COALESCE(p_artifact_kind, ''));
  v_payload jsonb := COALESCE(p_summary_payload, '{}'::jsonb);
BEGIN
  IF p_verification_sha256 IS NULL OR p_verification_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_verification_sha256' USING ERRCODE = '22023';
  END IF;

  IF v_kind NOT IN ('ci_run','commit_sha','pr_link','migration_status','readback','verification_bundle') THEN
    RAISE EXCEPTION 'invalid_artifact_kind' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(v_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid_summary_payload' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.pg_column_size(v_payload) > 8192 THEN
    RAISE EXCEPTION 'summary_payload_too_large' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_wf
  FROM nexus.workflows
  WHERE id = p_workflow_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'workflow_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_wf.state <> 'Completed' THEN
    RAISE EXCEPTION 'workflow_not_completed' USING ERRCODE = '22023';
  END IF;

  -- Only evidence that was actually written as a verification_bundle for this workflow may be enqueued.
  IF v_kind = 'verification_bundle' AND NOT EXISTS (
    SELECT 1 FROM nexus.evidence_artifacts ea
    WHERE ea.workflow_id = v_wf.id
      AND ea.artifact_kind = 'verification_bundle'
      AND ea.content_sha256 = p_verification_sha256
  ) THEN
    RAISE EXCEPTION 'verification_bundle_not_found' USING ERRCODE = '22023';
  END IF;

  INSERT INTO nexus.memory_evidence_outbox (
    workflow_id, project_id, artifact_kind, verification_sha256, summary_payload
  )
  VALUES (
    v_wf.id, v_wf.project_id, v_kind, p_verification_sha256, v_payload
  )
  ON CONFLICT (workflow_id, verification_sha256) DO NOTHING
  RETURNING id INTO v_outbox_id;

  RETURN pg_catalog.jsonb_build_object(
    'enqueued', v_outbox_id IS NOT NULL,
    'outbox_id', v_outbox_id,
    'workflow_id', v_wf.id,
    'verification_sha256', p_verification_sha256
  );
END;
$$;

-- 3) Read pending outbox candidates (bounded, read-only)
CREATE OR REPLACE FUNCTION nexus.list_pending_memory_outbox(
  p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_lim integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
BEGIN
  RETURN pg_catalog.jsonb_build_object(
    'pending_count', (
      SELECT pg_catalog.count(*) FROM nexus.memory_evidence_outbox WHERE status = 'pending'
    ),
    'limit', v_lim,
    'items', (
      SELECT COALESCE(pg_catalog.jsonb_agg(r ORDER BY r.created_at ASC), '[]'::jsonb)
      FROM (
        SELECT o.id, o.workflow_id, p.project_key, o.artifact_kind, o.verification_sha256,
               o.summary_payload, o.status, o.attempt_count, o.created_at
        FROM nexus.memory_evidence_outbox AS o
        JOIN nexus.projects AS p ON p.id = o.project_id
        WHERE o.status = 'pending'
        ORDER BY o.created_at ASC
        LIMIT v_lim
      ) AS r
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION nexus.enqueue_memory_evidence_candidate(uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.enqueue_memory_evidence_candidate(uuid, text, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION nexus.list_pending_memory_outbox(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.list_pending_memory_outbox(integer) TO service_role;

-- 4) Strict 64-char lowercase hex plan-hash guards at the table level --------------------------------
-- create_workflow_with_plan and revise_execution_plan already reject non-hex hashes (22023) after
-- lower(btrim()). These CHECK constraints close the remaining gap for any other write path.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'execution_plans_plan_hash_hex_chk'
      AND conrelid = 'nexus.execution_plans'::regclass
  ) THEN
    ALTER TABLE nexus.execution_plans
      ADD CONSTRAINT execution_plans_plan_hash_hex_chk
      CHECK (plan_hash ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'workflows_current_plan_hash_hex_chk'
      AND conrelid = 'nexus.workflows'::regclass
  ) THEN
    ALTER TABLE nexus.workflows
      ADD CONSTRAINT workflows_current_plan_hash_hex_chk
      CHECK (current_plan_hash IS NULL OR current_plan_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

-- 5) Backup-tier worker alerts ----------------------------------------------------------------------
-- gha-nexus-worker-01 (GitHub Actions, throttled free schedule) is backup-tier.
-- When a fresh PRIMARY worker exists, a stale backup worker is reported as severity 'info'
-- (code backup_worker_stale) instead of contributing to a degraded-fleet signal.
-- worker_stale (medium) semantics are unchanged: only when NO worker is fresh.
CREATE OR REPLACE FUNCTION nexus.get_worker_alerts(p_stale_after_seconds integer DEFAULT 900)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'nexus', 'pg_temp'
AS $function$
DECLARE
  v_stale_threshold interval := pg_catalog.make_interval(secs => GREATEST(60, COALESCE(p_stale_after_seconds, 900)));
  v_dead_letter_cnt integer := 0;
  v_budget_paused_wf_cnt integer := 0;
  v_org_spend_paused_cnt integer := 0;
  v_budget_paused_total integer := 0;
  v_total_workers integer := 0;
  v_fresh_workers integer := 0;
  v_stale_worker_cnt integer := 0;
  v_fresh_primary_cnt integer := 0;
  v_stale_backup_cnt integer := 0;
  v_quota_exhausted_cnt integer := 0;
BEGIN
  SELECT pg_catalog.count(*) INTO v_dead_letter_cnt
  FROM nexus.workflows
  WHERE dead_letter_reason IS NOT NULL
    AND state IN ('Escalated', 'Blocked');

  SELECT pg_catalog.count(*) INTO v_budget_paused_wf_cnt
  FROM nexus.workflows
  WHERE state = 'Paused'
    AND pause_kind = 'budget_cap';

  SELECT pg_catalog.count(*) INTO v_org_spend_paused_cnt
  FROM nexus.runtime_controls
  WHERE spend_paused = true;

  v_budget_paused_total := v_budget_paused_wf_cnt + v_org_spend_paused_cnt;

  -- Fleet is stale only when no worker has reported a fresh heartbeat within the threshold.
  -- Avoids false-positive noise when primary vercel-cron-01 is healthy and a secondary runner is idle.
  SELECT
    pg_catalog.count(*),
    pg_catalog.count(*) FILTER (WHERE last_seen_at >= (pg_catalog.now() - v_stale_threshold)),
    pg_catalog.count(*) FILTER (
      WHERE worker_id NOT IN ('gha-nexus-worker-01')
        AND last_seen_at >= (pg_catalog.now() - v_stale_threshold)
    ),
    pg_catalog.count(*) FILTER (
      WHERE worker_id IN ('gha-nexus-worker-01')
        AND last_seen_at < (pg_catalog.now() - v_stale_threshold)
    )
  INTO v_total_workers, v_fresh_workers, v_fresh_primary_cnt, v_stale_backup_cnt
  FROM nexus.worker_heartbeats;

  IF v_total_workers > 0 AND v_fresh_workers = 0 THEN
    v_stale_worker_cnt := v_total_workers;
  END IF;

  SELECT pg_catalog.count(*) INTO v_quota_exhausted_cnt
  FROM nexus.ai_call_ledger
  WHERE failover_reason = 'quota_exhausted'
    AND created_at >= (pg_catalog.now() - interval '24 hours');

  RETURN (
    SELECT COALESCE(pg_catalog.jsonb_agg(a), '[]'::jsonb)
    FROM (
      SELECT pg_catalog.jsonb_build_object(
        'code', 'dead_letter_present',
        'severity', 'high',
        'count', v_dead_letter_cnt,
        'message', pg_catalog.format('%s dead-letter workflow(s) require owner AAL2 retry', v_dead_letter_cnt)
      ) AS a
      WHERE v_dead_letter_cnt > 0
      UNION ALL
      SELECT pg_catalog.jsonb_build_object(
        'code', 'budget_paused_present',
        'severity', 'medium',
        'count', v_budget_paused_total,
        'message', pg_catalog.format('%s budget-paused control/workflow(s) active', v_budget_paused_total)
      ) AS a
      WHERE v_budget_paused_total > 0
      UNION ALL
      SELECT pg_catalog.jsonb_build_object(
        'code', 'worker_stale',
        'severity', 'medium',
        'count', v_stale_worker_cnt,
        'message', pg_catalog.format('No fresh worker heartbeat in the last %s seconds', GREATEST(60, COALESCE(p_stale_after_seconds, 900)))
      ) AS a
      WHERE v_stale_worker_cnt > 0
      UNION ALL
      SELECT pg_catalog.jsonb_build_object(
        'code', 'backup_worker_stale',
        'severity', 'info',
        'count', v_stale_backup_cnt,
        'message', pg_catalog.format('%s backup-tier worker(s) idle beyond %s seconds; primary worker is fresh', v_stale_backup_cnt, GREATEST(60, COALESCE(p_stale_after_seconds, 900)))
      ) AS a
      WHERE v_stale_backup_cnt > 0 AND v_fresh_primary_cnt > 0
      UNION ALL
      SELECT pg_catalog.jsonb_build_object(
        'code', 'provider_quota_exhausted',
        'severity', 'info',
        'count', v_quota_exhausted_cnt,
        'message', pg_catalog.format('%s provider quota_exhausted failover(s) in the last 24h', v_quota_exhausted_cnt)
      ) AS a
      WHERE v_quota_exhausted_cnt > 0
    ) AS sub
  );
END;
$function$;

REVOKE ALL ON FUNCTION nexus.get_worker_alerts(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.get_worker_alerts(integer) TO service_role;

COMMIT;
