-- Nexus Control Plane — 004 Workflow Composer & Build Theatre Read Grants
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- DO NOT run without owner review.
-- Preserves: FORCE RLS on all 13 tables, zero grants to PUBLIC/anon/authenticated,
--            service_role SELECT-only on tables + EXECUTE on SECURITY DEFINER RPC, zero AWS.
-- Note: nexus.workflows.state CHECK constraint uses PascalCase ('AwaitingApproval').

BEGIN;

-- Idempotent least-privilege SELECT grants for Build Theatre readback
GRANT SELECT ON TABLE nexus.projects TO service_role;
GRANT SELECT ON TABLE nexus.workflows TO service_role;
GRANT SELECT ON TABLE nexus.workflow_steps TO service_role;
GRANT SELECT ON TABLE nexus.evidence_artifacts TO service_role;

-- Atomic workflow + pending execution plan creation (NEVER auto-approves)
CREATE OR REPLACE FUNCTION nexus.create_workflow_with_plan(
  p_org_id text,
  p_project_id uuid,
  p_title text,
  p_idempotency_key text,
  p_requested_by text,
  p_plan_body jsonb,
  p_plan_hash text,
  p_risk_tier text,
  p_requires_mfa boolean DEFAULT false,
  p_mfa_verified boolean DEFAULT false,
  p_mfa_amr text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_org text := btrim(COALESCE(p_org_id, ''));
  v_clean_title text := btrim(COALESCE(p_title, ''));
  v_clean_key text := btrim(COALESCE(p_idempotency_key, ''));
  v_clean_req text := btrim(COALESCE(p_requested_by, ''));
  v_clean_hash text := lower(btrim(COALESCE(p_plan_hash, '')));
  v_clean_risk text := lower(btrim(COALESCE(p_risk_tier, '')));
  v_effective_mfa boolean := COALESCE(p_requires_mfa, false) OR v_clean_risk IN ('high', 'critical');
  v_has_strict_amr boolean := false;
  v_constitution nexus.constitution_versions%ROWTYPE;
  v_existing_wf nexus.workflows%ROWTYPE;
  v_existing_plan nexus.execution_plans%ROWTYPE;
  v_new_wf_id uuid;
  v_new_plan_id uuid;
BEGIN
  IF v_clean_org = '' OR p_project_id IS NULL OR v_clean_title = '' OR v_clean_key = '' OR v_clean_req = '' THEN
    RAISE EXCEPTION 'INVALID_WORKFLOW_INPUT: org_id, project_id, title, idempotency_key, and requested_by are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_risk NOT IN ('low', 'medium', 'high', 'critical') THEN
    RAISE EXCEPTION 'INVALID_RISK_TIER: risk_tier must be low, medium, high, or critical'
      USING ERRCODE = '22023';
  END IF;

  IF p_plan_body IS NULL THEN
    RAISE EXCEPTION 'INVALID_PLAN_BODY: plan_body jsonb is required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_PLAN_HASH: plan_hash must be 64 lowercase hex characters'
      USING ERRCODE = '22023';
  END IF;

  -- Idempotency check: return existing workflow/plan instead of duplicating or erroring
  SELECT *
    INTO v_existing_wf
    FROM nexus.workflows
   WHERE project_id = p_project_id
     AND idempotency_key = v_clean_key
   LIMIT 1;

  IF FOUND THEN
    SELECT *
      INTO v_existing_plan
      FROM nexus.execution_plans
     WHERE workflow_id = v_existing_wf.id
     ORDER BY plan_version DESC
     LIMIT 1;

    RETURN jsonb_build_object(
      'idempotent_replay', true,
      'workflow_id', v_existing_wf.id,
      'plan_id', v_existing_plan.id,
      'state', v_existing_wf.state,
      'plan_hash', v_existing_wf.current_plan_hash
    );
  END IF;

  -- High/critical or MFA-flagged plans require strict AAL2 MFA even to submit
  IF v_effective_mfa THEN
    IF p_mfa_amr IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
          FROM unnest(p_mfa_amr) AS m
         WHERE lower(btrim(m)) IN ('totp', 'webauthn', 'mfa/totp')
      ) INTO v_has_strict_amr;
    END IF;

    IF NOT COALESCE(p_mfa_verified, false) OR NOT v_has_strict_amr THEN
      RAISE EXCEPTION 'MFA_REQUIRED: high/critical or MFA-flagged draft plans require verified MFA (AAL2/TOTP/WebAuthn)'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Verify project exists under org
  IF NOT EXISTS (
    SELECT 1 FROM nexus.projects
     WHERE id = p_project_id AND org_id = v_clean_org AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND: active project % not found for org %', p_project_id, v_clean_org
      USING ERRCODE = 'P0002';
  END IF;

  -- Bind to active constitution version
  SELECT *
    INTO v_constitution
    FROM nexus.constitution_versions
   WHERE org_id = v_clean_org
     AND status = 'active'
   ORDER BY activated_at DESC NULLS LAST, created_at DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONSTITUTION_NOT_FOUND: no active constitution found for org %', v_clean_org
      USING ERRCODE = 'P0002';
  END IF;

  -- Atomic insert: workflow (AwaitingApproval) + execution_plans (v1, pending)
  INSERT INTO nexus.workflows (
    org_id,
    project_id,
    idempotency_key,
    title,
    state,
    requested_by,
    constitution_version_id,
    current_plan_hash
  )
  VALUES (
    v_clean_org,
    p_project_id,
    v_clean_key,
    v_clean_title,
    'AwaitingApproval',
    v_clean_req,
    v_constitution.id,
    v_clean_hash
  )
  RETURNING id INTO v_new_wf_id;

  INSERT INTO nexus.execution_plans (
    org_id,
    project_id,
    workflow_id,
    plan_version,
    plan_body,
    plan_hash,
    risk_tier,
    requires_mfa,
    policy_version,
    status
  )
  VALUES (
    v_clean_org,
    p_project_id,
    v_new_wf_id,
    1,
    p_plan_body,
    v_clean_hash,
    v_clean_risk,
    v_effective_mfa,
    v_constitution.version,
    'pending'
  )
  RETURNING id INTO v_new_plan_id;

  RETURN jsonb_build_object(
    'idempotent_replay', false,
    'workflow_id', v_new_wf_id,
    'plan_id', v_new_plan_id,
    'state', 'AwaitingApproval',
    'plan_hash', v_clean_hash,
    'policy_version', v_constitution.version,
    'requires_mfa', v_effective_mfa
  );
END;
$$;

REVOKE ALL ON FUNCTION nexus.create_workflow_with_plan(text, uuid, text, text, text, jsonb, text, text, boolean, boolean, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.create_workflow_with_plan(text, uuid, text, text, text, jsonb, text, text, boolean, boolean, text[]) TO service_role;

COMMIT;
