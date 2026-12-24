-- Nexus Control Plane — Additive Schema Migration
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), Postgres 17.6
-- Isolation: Dedicated `nexus` schema with FORCE ROW LEVEL SECURITY on all tables.
-- Zero AWS dependencies. Free-tier Supabase compatible.

BEGIN;

CREATE SCHEMA IF NOT EXISTS nexus;

-- Shared updated_at trigger helper
CREATE OR REPLACE FUNCTION nexus.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = nexus, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Helper to resolve active tenant/project scope from JWT claims
CREATE OR REPLACE FUNCTION nexus.current_org_id()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = nexus, pg_temp
AS $$
  SELECT nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'org_id', '');
$$;

CREATE OR REPLACE FUNCTION nexus.current_project_ids()
RETURNS text[]
LANGUAGE sql
STABLE
SET search_path = nexus, pg_temp
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT jsonb_array_elements_text(
        COALESCE(current_setting('request.jwt.claims', true)::jsonb -> 'project_ids', '[]'::jsonb)
      )
    ),
    ARRAY[]::text[]
  );
$$;

CREATE OR REPLACE FUNCTION nexus.is_platform_owner()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = nexus, pg_temp
AS $$
  SELECT COALESCE((current_setting('request.jwt.claims', true)::jsonb ->> 'role') = 'service_role', false)
      OR COALESCE((current_setting('request.jwt.claims', true)::jsonb ->> 'nexus_role') = 'owner', false);
$$;

-- 1. Projects
CREATE TABLE nexus.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_key text NOT NULL UNIQUE,
  display_name text NOT NULL,
  sensitivity_tier text NOT NULL CHECK (sensitivity_tier IN ('public', 'internal', 'confidential', 'restricted')),
  zdr_required boolean NOT NULL DEFAULT false,
  is_pilot boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_nexus_projects_org ON nexus.projects (org_id, status);

-- 2. Constitution Versions
CREATE TABLE nexus.constitution_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  version text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'active', 'superseded', 'rolled_back')),
  content_yaml text NOT NULL,
  compiled_json jsonb NOT NULL,
  content_sha256 text NOT NULL,
  parent_version_id uuid REFERENCES nexus.constitution_versions (id),
  activated_by text,
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, version)
);
CREATE INDEX idx_nexus_constitution_org_status ON nexus.constitution_versions (org_id, status, created_at DESC);

-- 3. Policy Rules (compiled from Constitution + Project narrowing overlays)
CREATE TABLE nexus.policy_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid REFERENCES nexus.projects (id) ON DELETE CASCADE,
  constitution_version_id uuid NOT NULL REFERENCES nexus.constitution_versions (id) ON DELETE CASCADE,
  rule_key text NOT NULL,
  precedence_layer text NOT NULL CHECK (precedence_layer IN (
    'provider_platform',
    'global_mandatory',
    'global_default',
    'project_overlay',
    'agent_contract',
    'approved_plan_hash'
  )),
  effect text NOT NULL CHECK (effect IN ('allow', 'deny', 'require_approval', 'require_mfa')),
  capability_pattern text NOT NULL,
  resource_pattern text NOT NULL DEFAULT '*',
  conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
  rationale text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_nexus_policy_rules_lookup ON nexus.policy_rules (org_id, project_id, constitution_version_id, precedence_layer);

-- 4. Project Chiefs of Staff
CREATE TABLE nexus.project_chiefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  chief_key text NOT NULL,
  display_name text NOT NULL,
  allowed_capabilities text[] NOT NULL DEFAULT ARRAY[]::text[],
  max_plan_risk text NOT NULL DEFAULT 'write' CHECK (max_plan_risk IN ('read', 'write', 'destructive')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, chief_key)
);

-- 5. Agent Contracts
CREATE TABLE nexus.agent_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  agent_key text NOT NULL,
  version text NOT NULL,
  allowed_capabilities text[] NOT NULL DEFAULT ARRAY[]::text[],
  denied_capabilities text[] NOT NULL DEFAULT ARRAY[]::text[],
  max_sensitivity_tier text NOT NULL CHECK (max_sensitivity_tier IN ('public', 'internal', 'confidential', 'restricted')),
  require_zdr boolean NOT NULL DEFAULT false,
  max_cost_usd_per_run numeric(10, 4) NOT NULL DEFAULT 1.0000,
  contract_sha256 text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, agent_key, version)
);
CREATE INDEX idx_nexus_agent_contracts_project ON nexus.agent_contracts (project_id, status);

-- 6. LLM Providers
CREATE TABLE nexus.providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key IN ('google_gemini', 'openai', 'anthropic')),
  display_name text NOT NULL,
  vault_secret_name text NOT NULL,
  zdr_supported boolean NOT NULL DEFAULT false,
  zdr_verified_at timestamptz,
  circuit_state text NOT NULL DEFAULT 'closed' CHECK (circuit_state IN ('closed', 'open', 'half_open')),
  enabled boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider_key)
);

-- 7. Models
CREATE TABLE nexus.models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  provider_id uuid NOT NULL REFERENCES nexus.providers (id) ON DELETE CASCADE,
  model_id text NOT NULL,
  display_name text NOT NULL,
  context_window_tokens integer NOT NULL,
  max_output_tokens integer NOT NULL,
  input_usd_per_1m numeric(10, 4) NOT NULL,
  output_usd_per_1m numeric(10, 4) NOT NULL,
  supports_structured_output boolean NOT NULL DEFAULT true,
  supports_tool_calling boolean NOT NULL DEFAULT true,
  zdr_eligible boolean NOT NULL DEFAULT false,
  deprecated_at timestamptz,
  replacement_model_id text,
  enabled boolean NOT NULL DEFAULT true,
  verified_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, model_id)
);
CREATE INDEX idx_nexus_models_routing ON nexus.models (org_id, enabled, zdr_eligible);

-- 8. Workflows (12-state durable engine)
CREATE TABLE nexus.workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  title text NOT NULL,
  state text NOT NULL DEFAULT 'Draft' CHECK (state IN (
    'Draft', 'Planning', 'AwaitingApproval', 'Authorized', 'Running',
    'Paused', 'Blocked', 'Failed', 'Cancelled', 'Verifying', 'Completed', 'Escalated'
  )),
  requested_by text NOT NULL,
  constitution_version_id uuid REFERENCES nexus.constitution_versions (id),
  current_plan_hash text,
  lease_owner text,
  lease_expires_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, idempotency_key)
);
-- Queue polling index for stateless Fly.io worker (FOR UPDATE SKIP LOCKED)
CREATE INDEX idx_nexus_workflows_queue ON nexus.workflows (state, lease_expires_at, created_at)
  WHERE state IN ('Authorized', 'Running', 'Verifying');
CREATE INDEX idx_nexus_workflows_project_state ON nexus.workflows (project_id, state, updated_at DESC);

-- 9. Workflow Steps
CREATE TABLE nexus.workflow_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES nexus.workflows (id) ON DELETE CASCADE,
  step_index integer NOT NULL,
  step_key text NOT NULL,
  capability_id text NOT NULL,
  state text NOT NULL DEFAULT 'Draft' CHECK (state IN (
    'Draft', 'Planning', 'AwaitingApproval', 'Authorized', 'Running',
    'Paused', 'Blocked', 'Failed', 'Cancelled', 'Verifying', 'Completed', 'Escalated'
  )),
  input_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_payload jsonb,
  provider_model_used text,
  cost_usd numeric(10, 6) NOT NULL DEFAULT 0,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, step_index)
);
CREATE INDEX idx_nexus_workflow_steps_wf ON nexus.workflow_steps (workflow_id, step_index);

-- 10. Execution Plans (hash-bound)
CREATE TABLE nexus.execution_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES nexus.workflows (id) ON DELETE CASCADE,
  plan_version integer NOT NULL DEFAULT 1,
  plan_body jsonb NOT NULL,
  plan_hash text NOT NULL,
  risk_tier text NOT NULL CHECK (risk_tier IN ('low', 'medium', 'high', 'critical')),
  requires_mfa boolean NOT NULL DEFAULT false,
  policy_version text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'superseded', 'rejected', 'executed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, plan_version)
);
CREATE INDEX idx_nexus_execution_plans_hash ON nexus.execution_plans (project_id, plan_hash);

-- 11. Approvals (auto-invalidated on plan edit via plan_hash check)
CREATE TABLE nexus.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  execution_plan_id uuid NOT NULL REFERENCES nexus.execution_plans (id) ON DELETE CASCADE,
  bound_plan_hash text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected', 'invalidated')),
  approver_user_id text NOT NULL,
  mfa_verified boolean NOT NULL DEFAULT false,
  mfa_amr text[] NOT NULL DEFAULT ARRAY[]::text[],
  note text,
  audit_event_hash text,
  decided_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_nexus_approvals_plan ON nexus.approvals (execution_plan_id, decision, decided_at DESC);

-- Auto-invalidate prior approvals whenever a new plan version is inserted
CREATE OR REPLACE FUNCTION nexus.invalidate_prior_approvals()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = nexus, pg_temp
AS $$
BEGIN
  UPDATE nexus.approvals a
     SET decision = 'invalidated'
    FROM nexus.execution_plans p
   WHERE a.execution_plan_id = p.id
     AND p.workflow_id = NEW.workflow_id
     AND p.id <> NEW.id
     AND a.decision = 'approved';

  UPDATE nexus.execution_plans
     SET status = 'superseded'
   WHERE workflow_id = NEW.workflow_id
     AND id <> NEW.id
     AND status IN ('pending', 'approved');

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_nexus_invalidate_approvals
AFTER INSERT ON nexus.execution_plans
FOR EACH ROW EXECUTE FUNCTION nexus.invalidate_prior_approvals();

-- 12. Evidence Artifacts (SHA-256 verified outputs)
CREATE TABLE nexus.evidence_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES nexus.workflows (id) ON DELETE CASCADE,
  step_id uuid REFERENCES nexus.workflow_steps (id) ON DELETE SET NULL,
  artifact_kind text NOT NULL CHECK (artifact_kind IN ('ci_run', 'commit_sha', 'pr_link', 'migration_status', 'readback', 'verification_bundle')),
  content_sha256 text NOT NULL,
  verified_by text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX idx_nexus_evidence_wf ON nexus.evidence_artifacts (workflow_id, artifact_kind);

-- 13. Memory Refs (pointers only — canonical Memory stays in Tokyo xyefkykwuppbweabvvmk)
CREATE TABLE nexus.memory_refs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES nexus.projects (id) ON DELETE CASCADE,
  workflow_id uuid REFERENCES nexus.workflows (id) ON DELETE SET NULL,
  canonical_memory_key text NOT NULL,
  canonical_memory_hash text,
  access_mode text NOT NULL CHECK (access_mode IN ('read', 'proposal')),
  proposal_status text CHECK (proposal_status IN ('pending', 'accepted', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_nexus_memory_refs_project ON nexus.memory_refs (project_id, access_mode, created_at DESC);

-- Updated-at triggers
CREATE TRIGGER trg_nexus_projects_updated BEFORE UPDATE ON nexus.projects FOR EACH ROW EXECUTE FUNCTION nexus.set_updated_at();
CREATE TRIGGER trg_nexus_chiefs_updated BEFORE UPDATE ON nexus.project_chiefs FOR EACH ROW EXECUTE FUNCTION nexus.set_updated_at();
CREATE TRIGGER trg_nexus_providers_updated BEFORE UPDATE ON nexus.providers FOR EACH ROW EXECUTE FUNCTION nexus.set_updated_at();
CREATE TRIGGER trg_nexus_workflows_updated BEFORE UPDATE ON nexus.workflows FOR EACH ROW EXECUTE FUNCTION nexus.set_updated_at();

-- FORCE ROW LEVEL SECURITY on every table in `nexus`
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'projects',
    'constitution_versions',
    'policy_rules',
    'project_chiefs',
    'agent_contracts',
    'providers',
    'models',
    'workflows',
    'workflow_steps',
    'execution_plans',
    'approvals',
    'evidence_artifacts',
    'memory_refs'
  ] LOOP
    EXECUTE format('ALTER TABLE nexus.%I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE nexus.%I FORCE ROW LEVEL SECURITY;', t);
  END LOOP;
END;
$$;

-- Org-level policies (projects, constitution_versions, providers, models)
CREATE POLICY p_projects_isolation ON nexus.projects
  USING (nexus.is_platform_owner() OR (org_id = nexus.current_org_id() AND project_key = ANY(nexus.current_project_ids())))
  WITH CHECK (nexus.is_platform_owner() OR (org_id = nexus.current_org_id() AND project_key = ANY(nexus.current_project_ids())));

CREATE POLICY p_constitution_isolation ON nexus.constitution_versions
  USING (nexus.is_platform_owner() OR org_id = nexus.current_org_id())
  WITH CHECK (nexus.is_platform_owner() OR org_id = nexus.current_org_id());

CREATE POLICY p_providers_isolation ON nexus.providers
  USING (nexus.is_platform_owner() OR org_id = nexus.current_org_id())
  WITH CHECK (nexus.is_platform_owner() OR org_id = nexus.current_org_id());

CREATE POLICY p_models_isolation ON nexus.models
  USING (nexus.is_platform_owner() OR org_id = nexus.current_org_id())
  WITH CHECK (nexus.is_platform_owner() OR org_id = nexus.current_org_id());

-- Project-scoped policies (strict cross-project isolation)
CREATE POLICY p_policy_rules_isolation ON nexus.policy_rules
  USING (
    nexus.is_platform_owner()
    OR (
      org_id = nexus.current_org_id()
      AND (
        project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM nexus.projects p
          WHERE p.id = policy_rules.project_id
            AND p.project_key = ANY(nexus.current_project_ids())
        )
      )
    )
  )
  WITH CHECK (
    nexus.is_platform_owner()
    OR (
      org_id = nexus.current_org_id()
      AND (
        project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM nexus.projects p
          WHERE p.id = policy_rules.project_id
            AND p.project_key = ANY(nexus.current_project_ids())
        )
      )
    )
  );

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'project_chiefs',
    'agent_contracts',
    'workflows',
    'workflow_steps',
    'execution_plans',
    'approvals',
    'evidence_artifacts',
    'memory_refs'
  ] LOOP
    EXECUTE format($fmt$
      CREATE POLICY p_%1$s_isolation ON nexus.%1$I
      USING (
        nexus.is_platform_owner()
        OR (
          org_id = nexus.current_org_id()
          AND EXISTS (
            SELECT 1 FROM nexus.projects p
            WHERE p.id = %1$I.project_id
              AND p.project_key = ANY(nexus.current_project_ids())
          )
        )
      )
      WITH CHECK (
        nexus.is_platform_owner()
        OR (
          org_id = nexus.current_org_id()
          AND EXISTS (
            SELECT 1 FROM nexus.projects p
            WHERE p.id = %1$I.project_id
              AND p.project_key = ANY(nexus.current_project_ids())
          )
        )
      );
    $fmt$, t);
  END LOOP;
END;
$$;

COMMIT;
