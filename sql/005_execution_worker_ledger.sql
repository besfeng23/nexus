-- Nexus Control Plane — 005 Execution Worker Ledger & Owner Lifecycle RPCs
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- DO NOT run without owner review.
-- Preserves: FORCE RLS on all 13 tables, zero grants to PUBLIC/anon/authenticated,
--            service_role SELECT-only on tables + EXECUTE on SECURITY DEFINER RPCs, zero AWS.

BEGIN;

-- 1. Atomically claim one Authorized workflow (or expired-lease Running workflow)
--    using FOR UPDATE SKIP LOCKED. Verifies an approved execution_plan matches
--    workflows.current_plan_hash before transitioning to Running.
CREATE OR REPLACE FUNCTION nexus.claim_next_authorized_workflow(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 300,
  p_org_id text DEFAULT 'mbanatao'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_worker text := btrim(COALESCE(p_worker_id, ''));
  v_clean_org text := btrim(COALESCE(p_org_id, ''));
  v_lease_secs integer := LEAST(GREATEST(COALESCE(p_lease_seconds, 300), 30), 3600);
  v_wf nexus.workflows%ROWTYPE;
  v_plan nexus.execution_plans%ROWTYPE;
  v_lease_expires timestamptz;
BEGIN
  IF v_clean_worker = '' THEN
    RAISE EXCEPTION 'INVALID_WORKER_ID: p_worker_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_org = '' THEN
    RAISE EXCEPTION 'INVALID_ORG_ID: p_org_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT w.*
    INTO v_wf
    FROM nexus.workflows w
   WHERE w.org_id = v_clean_org
     AND w.attempt_count < w.max_attempts
     AND (
       w.state = 'Authorized'
       OR (w.state = 'Running' AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at < now())
     )
     AND EXISTS (
       SELECT 1
         FROM nexus.execution_plans ep
        WHERE ep.workflow_id = w.id
          AND ep.status = 'approved'
          AND ep.plan_hash = w.current_plan_hash
     )
   ORDER BY w.created_at ASC
   LIMIT 1
   FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false);
  END IF;

  SELECT *
    INTO v_plan
    FROM nexus.execution_plans
   WHERE workflow_id = v_wf.id
     AND status = 'approved'
     AND plan_hash = v_wf.current_plan_hash
   ORDER BY plan_version DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false);
  END IF;

  v_lease_expires := now() + make_interval(secs => v_lease_secs);

  UPDATE nexus.workflows
     SET state = 'Running',
         lease_owner = v_clean_worker,
         lease_expires_at = v_lease_expires,
         attempt_count = attempt_count + 1,
         updated_at = now()
   WHERE id = v_wf.id;

  RETURN jsonb_build_object(
    'claimed', true,
    'workflow_id', v_wf.id,
    'project_id', v_wf.project_id,
    'org_id', v_wf.org_id,
    'title', v_wf.title,
    'plan_id', v_plan.id,
    'plan_hash', v_plan.plan_hash,
    'plan_body', v_plan.plan_body,
    'constitution_version_id', v_wf.constitution_version_id,
    'attempt_count', v_wf.attempt_count + 1,
    'lease_expires_at', v_lease_expires
  );
END;
$$;

-- 2. Record a real workflow step execution event + optional SHA-256 evidence artifact.
--    Verifies caller holds the active lease on the Running workflow and refreshes heartbeat.
CREATE OR REPLACE FUNCTION nexus.record_workflow_step_event(
  p_workflow_id uuid,
  p_worker_id text,
  p_step_index integer,
  p_step_key text,
  p_capability_id text,
  p_state text,
  p_provider_model_used text DEFAULT NULL,
  p_cost_usd numeric DEFAULT 0,
  p_input_payload jsonb DEFAULT '{}'::jsonb,
  p_output_payload jsonb DEFAULT NULL,
  p_artifact_kind text DEFAULT NULL,
  p_artifact_sha256 text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_worker text := btrim(COALESCE(p_worker_id, ''));
  v_clean_step_key text := btrim(COALESCE(p_step_key, ''));
  v_clean_cap text := btrim(COALESCE(p_capability_id, ''));
  v_clean_state text := btrim(COALESCE(p_state, ''));
  v_clean_art_kind text := NULLIF(btrim(COALESCE(p_artifact_kind, '')), '');
  v_clean_art_sha text := NULLIF(lower(btrim(COALESCE(p_artifact_sha256, ''))), '');
  v_wf nexus.workflows%ROWTYPE;
  v_step_id uuid;
  v_artifact_id uuid := NULL;
  v_is_terminal boolean;
BEGIN
  IF p_workflow_id IS NULL OR v_clean_worker = '' OR p_step_index IS NULL OR p_step_index < 0 THEN
    RAISE EXCEPTION 'INVALID_EVENT_INPUT: workflow_id, worker_id, and non-negative step_index are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_step_key = '' OR v_clean_cap = '' THEN
    RAISE EXCEPTION 'INVALID_STEP_IDENTITY: step_key and capability_id are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_state NOT IN (
    'Draft','Planning','AwaitingApproval','Authorized','Running',
    'Paused','Blocked','Failed','Cancelled','Verifying','Completed','Escalated'
  ) THEN
    RAISE EXCEPTION 'INVALID_STEP_STATE: unsupported state %', v_clean_state
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_art_kind IS NOT NULL THEN
    IF v_clean_art_kind NOT IN (
      'ci_run','commit_sha','pr_link','migration_status','readback','verification_bundle'
    ) THEN
      RAISE EXCEPTION 'INVALID_ARTIFACT_KIND: unsupported artifact_kind %', v_clean_art_kind
        USING ERRCODE = '22023';
    END IF;
    IF v_clean_art_sha IS NULL OR v_clean_art_sha !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'INVALID_ARTIFACT_SHA256: 64 lowercase hex characters required'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT *
    INTO v_wf
    FROM nexus.workflows
   WHERE id = p_workflow_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_wf.state <> 'Running' OR v_wf.lease_owner IS DISTINCT FROM v_clean_worker OR v_wf.lease_expires_at IS NULL OR v_wf.lease_expires_at < now() THEN
    RAISE EXCEPTION 'LEASE_LOST: worker % does not hold active lease on Running workflow %', v_clean_worker, p_workflow_id
      USING ERRCODE = '42501';
  END IF;

  v_is_terminal := v_clean_state IN ('Completed', 'Failed', 'Cancelled', 'Blocked', 'Escalated');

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
    provider_model_used,
    cost_usd,
    started_at,
    completed_at
  )
  VALUES (
    v_wf.org_id,
    v_wf.project_id,
    v_wf.id,
    p_step_index,
    v_clean_step_key,
    v_clean_cap,
    v_clean_state,
    COALESCE(p_input_payload, '{}'::jsonb),
    p_output_payload,
    NULLIF(btrim(COALESCE(p_provider_model_used, '')), ''),
    GREATEST(COALESCE(p_cost_usd, 0), 0),
    CASE WHEN v_clean_state IN ('Running','Verifying','Completed','Failed','Blocked','Escalated') THEN now() ELSE NULL END,
    CASE WHEN v_is_terminal THEN now() ELSE NULL END
  )
  ON CONFLICT (workflow_id, step_index) DO UPDATE
    SET step_key = EXCLUDED.step_key,
        capability_id = EXCLUDED.capability_id,
        state = EXCLUDED.state,
        input_payload = COALESCE(EXCLUDED.input_payload, nexus.workflow_steps.input_payload),
        output_payload = COALESCE(EXCLUDED.output_payload, nexus.workflow_steps.output_payload),
        provider_model_used = COALESCE(EXCLUDED.provider_model_used, nexus.workflow_steps.provider_model_used),
        cost_usd = GREATEST(EXCLUDED.cost_usd, 0),
        started_at = COALESCE(nexus.workflow_steps.started_at, EXCLUDED.started_at),
        completed_at = CASE WHEN v_is_terminal THEN now() ELSE nexus.workflow_steps.completed_at END
  RETURNING id INTO v_step_id;

  IF v_clean_art_kind IS NOT NULL AND v_clean_art_sha IS NOT NULL THEN
    INSERT INTO nexus.evidence_artifacts (
      org_id,
      project_id,
      workflow_id,
      step_id,
      artifact_kind,
      content_sha256,
      verified_by,
      verified_at,
      metadata
    )
    VALUES (
      v_wf.org_id,
      v_wf.project_id,
      v_wf.id,
      v_step_id,
      v_clean_art_kind,
      v_clean_art_sha,
      v_clean_worker,
      now(),
      jsonb_build_object('step_index', p_step_index, 'step_key', v_clean_step_key)
    )
    RETURNING id INTO v_artifact_id;
  END IF;

  -- Refresh lease heartbeat
  UPDATE nexus.workflows
     SET lease_expires_at = GREATEST(COALESCE(lease_expires_at, now()), now() + interval '5 minutes'),
         updated_at = now()
   WHERE id = v_wf.id;

  RETURN jsonb_build_object(
    'workflow_id', v_wf.id,
    'step_id', v_step_id,
    'artifact_id', v_artifact_id,
    'state', v_clean_state,
    'step_index', p_step_index
  );
END;
$$;

-- 3. Complete or fail a leased workflow and release its lease cleanly.
CREATE OR REPLACE FUNCTION nexus.complete_or_fail_workflow(
  p_workflow_id uuid,
  p_worker_id text,
  p_target_state text,
  p_error_code text DEFAULT NULL,
  p_error_message text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_worker text := btrim(COALESCE(p_worker_id, ''));
  v_clean_target text := btrim(COALESCE(p_target_state, ''));
  v_wf nexus.workflows%ROWTYPE;
BEGIN
  IF p_workflow_id IS NULL OR v_clean_worker = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: workflow_id and worker_id are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_target NOT IN ('Verifying', 'Completed', 'Failed', 'Blocked', 'Escalated') THEN
    RAISE EXCEPTION 'INVALID_TARGET_STATE: target_state must be Verifying, Completed, Failed, Blocked, or Escalated'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_wf
    FROM nexus.workflows
   WHERE id = p_workflow_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_wf.state <> 'Running' OR v_wf.lease_owner IS DISTINCT FROM v_clean_worker OR v_wf.lease_expires_at IS NULL OR v_wf.lease_expires_at < now() THEN
    RAISE EXCEPTION 'LEASE_LOST: worker % does not hold active lease on Running workflow %', v_clean_worker, p_workflow_id
      USING ERRCODE = '42501';
  END IF;

  UPDATE nexus.workflows
     SET state = v_clean_target,
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = CASE
           WHEN v_clean_target IN ('Failed', 'Blocked', 'Escalated')
             THEN NULLIF(btrim(COALESCE(p_error_code, '')), '')
           ELSE NULL
         END,
         last_error_message = CASE
           WHEN v_clean_target IN ('Failed', 'Blocked', 'Escalated')
             THEN NULLIF(btrim(COALESCE(p_error_message, '')), '')
           ELSE NULL
         END,
         updated_at = now()
   WHERE id = v_wf.id;

  RETURN jsonb_build_object(
    'workflow_id', v_wf.id,
    'state', v_clean_target,
    'released_by', v_clean_worker
  );
END;
$$;

-- 4. Owner lifecycle control: Pause, Cancel, or Resume (Paused -> Authorized only with approved plan).
--    Never sets Completed and never skips plan approval.
CREATE OR REPLACE FUNCTION nexus.owner_transition_workflow(
  p_workflow_id uuid,
  p_target_state text,
  p_actor_user_id text,
  p_mfa_verified boolean DEFAULT false,
  p_mfa_amr text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_target text := btrim(COALESCE(p_target_state, ''));
  v_clean_actor text := btrim(COALESCE(p_actor_user_id, ''));
  v_wf nexus.workflows%ROWTYPE;
  v_plan nexus.execution_plans%ROWTYPE;
  v_has_strict_amr boolean := false;
BEGIN
  IF p_workflow_id IS NULL OR v_clean_actor = '' THEN
    RAISE EXCEPTION 'INVALID_INPUT: workflow_id and actor_user_id are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_target NOT IN ('Paused', 'Cancelled', 'Authorized') THEN
    RAISE EXCEPTION 'INVALID_OWNER_TRANSITION: owner may only set Paused, Cancelled, or Authorized (resume)'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_wf
    FROM nexus.workflows
   WHERE id = p_workflow_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_wf.state IN ('Completed', 'Cancelled') THEN
    RAISE EXCEPTION 'WORKFLOW_TERMINAL: workflow % is already %', v_wf.id, v_wf.state
      USING ERRCODE = '55000';
  END IF;

  IF v_clean_target = 'Authorized' THEN
    IF v_wf.state <> 'Paused' THEN
      RAISE EXCEPTION 'RESUME_REQUIRES_PAUSED: only Paused workflows can resume to Authorized (current: %)', v_wf.state
        USING ERRCODE = '55000';
    END IF;

    SELECT *
      INTO v_plan
      FROM nexus.execution_plans
     WHERE workflow_id = v_wf.id
       AND status = 'approved'
       AND plan_hash = v_wf.current_plan_hash
     ORDER BY plan_version DESC
     LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: cannot resume workflow % without an approved plan matching current_plan_hash', v_wf.id
        USING ERRCODE = '42501';
    END IF;

    IF v_plan.requires_mfa THEN
      IF p_mfa_amr IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM unnest(p_mfa_amr) AS m
           WHERE lower(btrim(m)) IN ('totp', 'webauthn', 'mfa/totp')
        ) INTO v_has_strict_amr;
      END IF;
      IF NOT COALESCE(p_mfa_verified, false) OR NOT v_has_strict_amr THEN
        RAISE EXCEPTION 'MFA_REQUIRED: resuming MFA-gated workflow % requires AAL2 TOTP/WebAuthn', v_wf.id
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  UPDATE nexus.workflows
     SET state = v_clean_target,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
   WHERE id = v_wf.id;

  RETURN jsonb_build_object(
    'workflow_id', v_wf.id,
    'previous_state', v_wf.state,
    'state', v_clean_target,
    'actor_user_id', v_clean_actor
  );
END;
$$;

-- Least-privilege locks on all 4 RPCs
REVOKE ALL ON FUNCTION nexus.claim_next_authorized_workflow(text, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.record_workflow_step_event(uuid, text, integer, text, text, text, text, numeric, jsonb, jsonb, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.complete_or_fail_workflow(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.owner_transition_workflow(uuid, text, text, boolean, text[]) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION nexus.claim_next_authorized_workflow(text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION nexus.record_workflow_step_event(uuid, text, integer, text, text, text, text, numeric, jsonb, jsonb, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION nexus.complete_or_fail_workflow(uuid, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION nexus.owner_transition_workflow(uuid, text, text, boolean, text[]) TO service_role;

COMMIT;
