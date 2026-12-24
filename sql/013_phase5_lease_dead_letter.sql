-- Nexus Control Plane — 013 Phase 5 Expired-Lease Retry Cap & Dead-Letter Recovery
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- Safe & idempotent: preserves FORCE RLS, revokes PUBLIC/anon/authenticated, grants service_role only.

BEGIN;

-- 1. Add bounded lease retry & dead-letter columns to nexus.workflows
ALTER TABLE nexus.workflows
  ADD COLUMN IF NOT EXISTS lease_retry_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_lease_retries integer NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS dead_letter_reason text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'nexus'
       AND t.relname = 'workflows'
       AND c.conname = 'workflows_lease_retry_count_check'
  ) THEN
    ALTER TABLE nexus.workflows
      ADD CONSTRAINT workflows_lease_retry_count_check
      CHECK (lease_retry_count >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'nexus'
       AND t.relname = 'workflows'
       AND c.conname = 'workflows_max_lease_retries_check'
  ) THEN
    ALTER TABLE nexus.workflows
      ADD CONSTRAINT workflows_max_lease_retries_check
      CHECK (max_lease_retries BETWEEN 1 AND 10);
  END IF;
END
$$;

-- 2. Authoritative expired-lease reaper with bounded retry cap -> Escalated dead-letter
CREATE OR REPLACE FUNCTION nexus.reap_expired_workflow_leases(
  p_org_id text DEFAULT 'mbanatao',
  p_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_org text := COALESCE(NULLIF(btrim(p_org_id), ''), 'mbanatao');
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 25), 100));
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_next_retry integer;
  v_max_retries integer;
  v_is_dead_letter boolean;
  v_next_state text;
  v_next_step_idx integer;
  v_reaped_count integer := 0;
  v_dead_lettered_count integer := 0;
  v_dead_lettered_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  FOR v_row IN
    SELECT w.id, w.org_id, w.project_id, w.lease_owner, w.lease_retry_count, w.max_lease_retries
      FROM nexus.workflows w
     WHERE w.org_id = v_clean_org
       AND w.state = 'Running'
       AND w.lease_owner IS NOT NULL
       AND w.lease_expires_at IS NOT NULL
       AND w.lease_expires_at <= v_now
     ORDER BY w.lease_expires_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    v_next_retry := COALESCE(v_row.lease_retry_count, 0) + 1;
    v_max_retries := GREATEST(1, COALESCE(v_row.max_lease_retries, 3));
    v_is_dead_letter := v_next_retry >= v_max_retries;
    v_next_state := CASE WHEN v_is_dead_letter THEN 'Escalated' ELSE 'Authorized' END;

    UPDATE nexus.workflows w
       SET state = v_next_state,
           lease_retry_count = v_next_retry,
           dead_letter_reason = CASE
             WHEN v_is_dead_letter THEN 'max_lease_retries_exceeded'
             ELSE NULL
           END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error_code = CASE
             WHEN v_is_dead_letter THEN 'max_lease_retries_exceeded'
             ELSE 'lease_expired_reaped'
           END,
           last_error_message = CASE
             WHEN v_is_dead_letter THEN 'Workflow dead-lettered after exhausting max_lease_retries.'
             ELSE 'Expired worker lease reaped and returned to Authorized queue.'
           END,
           updated_at = v_now
     WHERE w.id = v_row.id;

    SELECT COALESCE(MAX(ws.step_index) + 1, 100)
      INTO v_next_step_idx
      FROM nexus.workflow_steps ws
     WHERE ws.workflow_id = v_row.id;

    INSERT INTO nexus.workflow_steps (
      org_id,
      project_id,
      workflow_id,
      step_index,
      step_key,
      capability_id,
      state,
      input_payload,
      output_payload,
      cost_usd,
      started_at,
      completed_at
    ) VALUES (
      v_row.org_id,
      v_row.project_id,
      v_row.id,
      v_next_step_idx,
      CASE WHEN v_is_dead_letter THEN 'lease_dead_lettered' ELSE 'lease_reaped' END,
      'nexus.worker.reap_expired_leases',
      v_next_state,
      jsonb_build_object(
        'action', CASE WHEN v_is_dead_letter THEN 'dead_letter_escalated' ELSE 'lease_reaped' END,
        'previous_lease_owner', pg_catalog.left(COALESCE(v_row.lease_owner, ''), 120)
      ),
      jsonb_build_object(
        'lease_retry_count', v_next_retry,
        'max_lease_retries', v_max_retries,
        'new_state', v_next_state,
        'dead_letter_reason', CASE WHEN v_is_dead_letter THEN 'max_lease_retries_exceeded' ELSE NULL END
      ),
      0,
      v_now,
      v_now
    );

    IF v_is_dead_letter THEN
      v_dead_lettered_count := v_dead_lettered_count + 1;
      v_dead_lettered_ids := array_append(v_dead_lettered_ids, v_row.id);
    ELSE
      v_reaped_count := v_reaped_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'org_id', v_clean_org,
    'reaped_count', v_reaped_count,
    'dead_lettered_count', v_dead_lettered_count,
    'dead_lettered_ids', to_jsonb(v_dead_lettered_ids)
  );
END;
$$;

-- 3. Strict AAL2 owner manual retry for dead-lettered / blocked / failed workflows
CREATE OR REPLACE FUNCTION nexus.owner_retry_dead_letter_workflow(
  p_workflow_id uuid,
  p_actor_user_id uuid,
  p_mfa_verified boolean,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_wf nexus.workflows%ROWTYPE;
  v_rc nexus.runtime_controls%ROWTYPE;
  v_clean_reason text := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_reason, '')), 300), '');
  v_now timestamptz := pg_catalog.now();
  v_next_step_idx integer;
BEGIN
  -- Strict AAL2 & platform-owner fail-closed gate
  IF p_mfa_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'MFA_REQUIRED: verified AAL2 MFA is required to retry a dead-lettered workflow'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED: p_actor_user_id is required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT (nexus.is_platform_owner() OR current_user = 'postgres') THEN
    RAISE EXCEPTION 'OWNER_REQUIRED: caller is not authorized as platform owner'
      USING ERRCODE = '42501';
  END IF;

  IF p_workflow_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: p_workflow_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_wf
    FROM nexus.workflows w
   WHERE w.id = p_workflow_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_wf.state NOT IN ('Escalated', 'Blocked', 'Failed') THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_RETRYABLE: workflow % is in state %', v_wf.id, v_wf.state
      USING ERRCODE = '22023';
  END IF;

  IF v_wf.current_plan_hash IS NULL THEN
    RAISE EXCEPTION 'MISSING_PLAN_HASH: workflow % has no current_plan_hash', v_wf.id
      USING ERRCODE = '22023';
  END IF;

  -- Never silently bypass org spend_paused safety stop
  SELECT *
    INTO v_rc
    FROM nexus.runtime_controls rc
   WHERE rc.org_id = v_wf.org_id;

  IF FOUND AND COALESCE(v_rc.spend_paused, false) = true THEN
    RAISE EXCEPTION 'SPEND_PAUSED: cannot retry workflow while org spend_paused is active'
      USING ERRCODE = '55000';
  END IF;

  UPDATE nexus.workflows w
     SET state = 'Authorized',
         lease_retry_count = 0,
         dead_letter_reason = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         pause_kind = NULL,
         last_error_code = NULL,
         last_error_message = NULL,
         updated_at = v_now
   WHERE w.id = p_workflow_id;

  SELECT COALESCE(MAX(ws.step_index) + 1, 100)
    INTO v_next_step_idx
    FROM nexus.workflow_steps ws
   WHERE ws.workflow_id = v_wf.id;

  INSERT INTO nexus.workflow_steps (
    org_id,
    project_id,
    workflow_id,
    step_index,
    step_key,
    capability_id,
    state,
    input_payload,
    output_payload,
    cost_usd,
    started_at,
    completed_at
  ) VALUES (
    v_wf.org_id,
    v_wf.project_id,
    v_wf.id,
    v_next_step_idx,
    'owner_retry_dead_letter',
    'nexus.owner.retry_dead_letter',
    'Authorized',
    jsonb_build_object(
      'action', 'owner_retry_dead_letter',
      'actor_user_id', p_actor_user_id::text,
      'previous_state', v_wf.state,
      'previous_dead_letter_reason', v_wf.dead_letter_reason,
      'reason', COALESCE(v_clean_reason, '')
    ),
    jsonb_build_object(
      'new_state', 'Authorized',
      'lease_retry_count', 0,
      'dead_letter_reason', NULL
    ),
    0,
    v_now,
    v_now
  );

  RETURN jsonb_build_object(
    'workflow_id', p_workflow_id,
    'previous_state', v_wf.state,
    'new_state', 'Authorized',
    'lease_retry_count', 0,
    'dead_letter_reason', NULL,
    'actor_user_id', p_actor_user_id::text,
    'reason', COALESCE(v_clean_reason, '')
  );
END;
$$;

REVOKE ALL ON FUNCTION nexus.reap_expired_workflow_leases(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.reap_expired_workflow_leases(text, integer) TO service_role;

REVOKE ALL ON FUNCTION nexus.owner_retry_dead_letter_workflow(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.owner_retry_dead_letter_workflow(uuid, uuid, boolean, text) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
