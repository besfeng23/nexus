-- Automated Cross-Project RLS Isolation Test for `nexus` schema
-- Run on a disposable database branch inside a rolled-back transaction.

BEGIN;

-- Seed as platform owner
SET LOCAL request.jwt.claims = '{"role":"service_role","org_id":"org_pandora","project_ids":["mcpmaster-pandoras-box","euroblend"]}';

INSERT INTO nexus.projects (id, org_id, project_key, display_name, sensitivity_tier, zdr_required, is_pilot)
VALUES
  ('00000000-0000-4000-8000-000000000001', 'org_pandora', 'mcpmaster-pandoras-box', 'Pandora Gateway', 'confidential', false, true),
  ('00000000-0000-4000-8000-000000000002', 'org_pandora', 'euroblend', 'Euroblend', 'internal', false, true);

INSERT INTO nexus.workflows (id, org_id, project_id, idempotency_key, title, state, requested_by)
VALUES
  ('00000000-0000-4000-8000-000000000101', 'org_pandora', '00000000-0000-4000-8000-000000000001', 'wf-pandora-1', 'Pandora Test Workflow', 'Draft', 'owner'),
  ('00000000-0000-4000-8000-000000000102', 'org_pandora', '00000000-0000-4000-8000-000000000002', 'wf-euroblend-1', 'Euroblend Test Workflow', 'Draft', 'owner');

INSERT INTO nexus.execution_plans (id, org_id, project_id, workflow_id, plan_version, plan_body, plan_hash, risk_tier, requires_mfa, policy_version, status)
VALUES
  ('00000000-0000-4000-8000-000000000201', 'org_pandora', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 1, '{"step":"initial"}'::jsonb, 'hash_v1', 'high', true, 'v1', 'approved');

INSERT INTO nexus.approvals (org_id, project_id, execution_plan_id, bound_plan_hash, decision, approver_user_id, mfa_verified, mfa_amr)
VALUES
  ('org_pandora', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 'hash_v1', 'approved', 'owner', true, ARRAY['totp']);

-- Test 1: Plan edit auto-invalidates prior approval
INSERT INTO nexus.execution_plans (id, org_id, project_id, workflow_id, plan_version, plan_body, plan_hash, risk_tier, requires_mfa, policy_version, status)
VALUES
  ('00000000-0000-4000-8000-000000000202', 'org_pandora', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 2, '{"step":"edited"}'::jsonb, 'hash_v2', 'high', true, 'v1', 'pending');

DO $$
DECLARE
  v_decision text;
  v_old_status text;
BEGIN
  SELECT decision INTO v_decision FROM nexus.approvals WHERE execution_plan_id = '00000000-0000-4000-8000-000000000201';
  SELECT status INTO v_old_status FROM nexus.execution_plans WHERE id = '00000000-0000-4000-8000-000000000201';
  IF v_decision <> 'invalidated' OR v_old_status <> 'superseded' THEN
    RAISE EXCEPTION 'FAIL: Plan edit did not invalidate prior approval (decision=%, status=%)', v_decision, v_old_status;
  END IF;
END;
$$;

-- Test 2: Scoped authenticated user for `euroblend` MUST NOT see `mcpmaster-pandoras-box`
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","org_id":"org_pandora","project_ids":["euroblend"]}';

DO $$
DECLARE
  v_wf_count int;
  v_other_count int;
BEGIN
  SELECT count(*) INTO v_wf_count FROM nexus.workflows;
  SELECT count(*) INTO v_other_count FROM nexus.workflows WHERE project_id = '00000000-0000-4000-8000-000000000001';
  IF v_wf_count <> 1 OR v_other_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Cross-project leak detected (visible=%, pandora_visible=%)', v_wf_count, v_other_count;
  END IF;
END;
$$;

-- Test 3: Different org MUST see 0 rows
SET LOCAL request.jwt.claims = '{"role":"authenticated","org_id":"org_other","project_ids":["euroblend"]}';

DO $$
DECLARE
  v_cnt int;
BEGIN
  SELECT count(*) INTO v_cnt FROM nexus.workflows;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL: Cross-org leak detected (visible=%)', v_cnt;
  END IF;
END;
$$;

ROLLBACK;
