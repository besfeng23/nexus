-- Nexus Control Plane — 002 Approval Inbox Hardening (v3)
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- DO NOT run without owner review.
-- Preserves: FORCE RLS on all 13 tables, zero grants to PUBLIC/anon/authenticated, zero AWS.

BEGIN;

-- 1. Atomic hash-bound approval decision RPC (single transaction, row-locked)
--    SECURITY DEFINER with locked search_path so `service_role` needs ONLY EXECUTE
--    on this function — no raw INSERT/UPDATE table grants required on approvals,
--    execution_plans, or workflows.
CREATE OR REPLACE FUNCTION nexus.decide_execution_plan(
  p_plan_id uuid,
  p_expected_plan_hash text,
  p_decision text,
  p_approver_user_id text,
  p_mfa_verified boolean DEFAULT false,
  p_mfa_amr text[] DEFAULT ARRAY[]::text[],
  p_note text DEFAULT NULL,
  p_approver_aliases text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_plan nexus.execution_plans%ROWTYPE;
  v_workflow nexus.workflows%ROWTYPE;
  v_approval_id uuid;
  v_next_workflow_state text;
  v_clean_approver text := btrim(COALESCE(p_approver_user_id, ''));
  v_clean_expected_hash text := btrim(COALESCE(p_expected_plan_hash, ''));
  v_clean_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_requester_norm text;
  v_alias text;
BEGIN
  IF p_plan_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_PLAN_ID: p_plan_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'INVALID_DECISION: decision must be approved or rejected'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_expected_hash = '' THEN
    RAISE EXCEPTION 'MISSING_PLAN_HASH: p_expected_plan_hash is required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_approver = '' THEN
    RAISE EXCEPTION 'UNAUTHENTICATED_APPROVER: approver_user_id is required'
      USING ERRCODE = '28000';
  END IF;

  -- Lock target plan row first
  SELECT *
    INTO v_plan
    FROM nexus.execution_plans
   WHERE id = p_plan_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PLAN_NOT_FOUND: execution plan % does not exist', p_plan_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_plan.status <> 'pending' THEN
    RAISE EXCEPTION 'PLAN_NOT_PENDING: execution plan % is already %', p_plan_id, v_plan.status
      USING ERRCODE = '55000';
  END IF;

  IF v_plan.plan_hash IS DISTINCT FROM v_clean_expected_hash THEN
    RAISE EXCEPTION 'PLAN_HASH_MISMATCH: expected %, actual %', v_clean_expected_hash, v_plan.plan_hash
      USING ERRCODE = '22023';
  END IF;

  -- Lock parent workflow row and verify state + active plan hash
  SELECT *
    INTO v_workflow
    FROM nexus.workflows
   WHERE id = v_plan.workflow_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_FOUND: workflow % does not exist', v_plan.workflow_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_workflow.state <> 'AwaitingApproval' THEN
    RAISE EXCEPTION 'WORKFLOW_NOT_AWAITING_APPROVAL: workflow % is in state %', v_workflow.id, v_workflow.state
      USING ERRCODE = '55000';
  END IF;

  IF v_workflow.current_plan_hash IS DISTINCT FROM v_plan.plan_hash THEN
    RAISE EXCEPTION 'WORKFLOW_PLAN_HASH_MISMATCH: workflow % current_plan_hash does not match plan %', v_workflow.id, v_plan.id
      USING ERRCODE = '22023';
  END IF;

  -- GLB-SEC-003: forbid self-approval across approver user_id and verified aliases (e.g. email)
  v_requester_norm := lower(btrim(COALESCE(v_workflow.requested_by, '')));
  IF v_requester_norm <> '' THEN
    IF v_requester_norm = lower(v_clean_approver) THEN
      RAISE EXCEPTION 'SELF_APPROVAL_FORBIDDEN: GLB-SEC-003 forbids approver matching requested_by (%)'
        , v_workflow.requested_by
        USING ERRCODE = '42501';
    END IF;

    IF p_approver_aliases IS NOT NULL THEN
      FOREACH v_alias IN ARRAY p_approver_aliases LOOP
        IF lower(btrim(COALESCE(v_alias, ''))) = v_requester_norm THEN
          RAISE EXCEPTION 'SELF_APPROVAL_FORBIDDEN: GLB-SEC-003 forbids approver alias matching requested_by (%)'
            , v_workflow.requested_by
            USING ERRCODE = '42501';
        END IF;
      END LOOP;
    END IF;
  END IF;

  -- GLB-SEC-004: require verified MFA for MFA-gated plans on BOTH approve and reject
  IF v_plan.requires_mfa THEN
    IF NOT COALESCE(p_mfa_verified, false) OR COALESCE(array_length(p_mfa_amr, 1), 0) = 0 THEN
      RAISE EXCEPTION 'MFA_REQUIRED: GLB-SEC-004 requires verified MFA (AAL2/TOTP/WebAuthn) to decide plan %', p_plan_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Atomic writes inside the single transaction
  INSERT INTO nexus.approvals (
    org_id,
    project_id,
    execution_plan_id,
    bound_plan_hash,
    decision,
    approver_user_id,
    mfa_verified,
    mfa_amr,
    note
  )
  VALUES (
    v_plan.org_id,
    v_plan.project_id,
    v_plan.id,
    v_plan.plan_hash,
    p_decision,
    v_clean_approver,
    COALESCE(p_mfa_verified, false),
    COALESCE(p_mfa_amr, ARRAY[]::text[]),
    v_clean_note
  )
  RETURNING id INTO v_approval_id;

  UPDATE nexus.execution_plans
     SET status = p_decision
   WHERE id = v_plan.id;

  v_next_workflow_state := CASE
    WHEN p_decision = 'approved' THEN 'Authorized'
    ELSE 'Cancelled'
  END;

  UPDATE nexus.workflows
     SET state = v_next_workflow_state,
         updated_at = now()
   WHERE id = v_workflow.id;

  RETURN jsonb_build_object(
    'approval_id', v_approval_id,
    'plan_id', v_plan.id,
    'workflow_id', v_workflow.id,
    'bound_plan_hash', v_plan.plan_hash,
    'decision', p_decision,
    'workflow_state', v_next_workflow_state,
    'approver_user_id', v_clean_approver,
    'mfa_verified', COALESCE(p_mfa_verified, false)
  );
END;
$$;

-- 2. Least-privilege function permissions
--    Lock down ALL 6 nexus functions (the 5 existing + decide_execution_plan).
REVOKE ALL ON FUNCTION nexus.set_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.current_org_id() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.current_project_ids() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.is_platform_owner() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.invalidate_prior_approvals() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.decide_execution_plan(uuid, text, text, text, boolean, text[], text, text[]) FROM PUBLIC, anon, authenticated;

-- Grant EXECUTE ONLY on the atomic decision RPC to service_role.
-- service_role retains SELECT-only on tables (no raw INSERT/UPDATE/DELETE table grants needed).
GRANT EXECUTE ON FUNCTION nexus.decide_execution_plan(uuid, text, text, text, boolean, text[], text, text[]) TO service_role;

-- 3. Canonicalize pilot execution plan hash (RFC 8785-style sorted-key compact JSON,
--    integer 0 instead of 0.0 so Postgres jsonb, JS, and Python match byte-for-byte).
--    SHA-256: 5ad6e13e0d861e65f170b0d1c8a5fbe4203565d9d030ba8398696304dd1e2cb0
UPDATE nexus.execution_plans
   SET plan_body = '{"action":"dry_run_brand_guardrail_check","checks":["require_Criollo","forbid_Croillo","forbid_1064","hot_beverages_only"],"estimated_cost_usd":0,"external_writes":false,"mode":"read_only_dry_run","sample_copy":"Discover our warm Criollo cacao blend crafted for hot morning cups.","target_project":"euroblend"}'::jsonb,
       plan_hash = '5ad6e13e0d861e65f170b0d1c8a5fbe4203565d9d030ba8398696304dd1e2cb0'
 WHERE id = 'cec104b0-2b26-4a64-b68b-96cb4b2c4dfa'
   AND status = 'pending';

UPDATE nexus.workflows
   SET current_plan_hash = '5ad6e13e0d861e65f170b0d1c8a5fbe4203565d9d030ba8398696304dd1e2cb0',
       updated_at = now()
 WHERE id = 'c141f7de-b129-445a-98b0-f2105a721f2f';

COMMIT;
