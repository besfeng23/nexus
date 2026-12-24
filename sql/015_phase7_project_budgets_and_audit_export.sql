-- Nexus Control Plane — 015 Phase 7 Per-Project Runtime Policies, Budget Guard & Audit Export
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- Safe & idempotent: preserves FORCE RLS, revokes PUBLIC/anon/authenticated, grants service_role only.
-- Keeps sql/002..sql/014 untouched.

BEGIN;

-- 1. Allow 'blocked_project_policy' in nexus.ai_call_ledger status constraint (idempotent)
ALTER TABLE nexus.ai_call_ledger
  DROP CONSTRAINT IF EXISTS ai_call_ledger_status_check;

ALTER TABLE nexus.ai_call_ledger
  ADD CONSTRAINT ai_call_ledger_status_check CHECK (
    status = ANY (
      ARRAY[
        'ok'::text,
        'http_429'::text,
        'http_5xx'::text,
        'http_4xx'::text,
        'timeout'::text,
        'network'::text,
        'skipped_missing_key'::text,
        'blocked_budget'::text,
        'blocked_project_policy'::text,
        'retry_cap_exceeded'::text
      ]
    )
  );

-- 2. Per-project runtime policies table
CREATE TABLE IF NOT EXISTS nexus.project_runtime_policies (
  project_id uuid PRIMARY KEY REFERENCES nexus.projects(id) ON DELETE CASCADE,
  org_id text NOT NULL DEFAULT 'mbanatao',
  daily_spend_cap_usd numeric(12,6) NOT NULL
    CHECK (daily_spend_cap_usd >= 0 AND daily_spend_cap_usd <= 100),
  per_call_cap_usd numeric(12,6) NOT NULL
    CHECK (per_call_cap_usd >= 0 AND per_call_cap_usd <= 25),
  allowed_providers text[] NOT NULL
    CHECK (
      pg_catalog.cardinality(allowed_providers) >= 1
      AND allowed_providers <@ ARRAY['google_gemini', 'openai', 'anthropic']::text[]
    ),
  zdr_required boolean NOT NULL DEFAULT false,
  paused boolean NOT NULL DEFAULT false,
  pause_reason text,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE nexus.project_runtime_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexus.project_runtime_policies FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE nexus.project_runtime_policies FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE nexus.project_runtime_policies TO service_role;

-- Seed conservative V1 defaults for the 3 active projects (idempotent, never overwrites owner changes)
INSERT INTO nexus.project_runtime_policies (
  project_id,
  org_id,
  daily_spend_cap_usd,
  per_call_cap_usd,
  allowed_providers,
  zdr_required,
  paused
)
SELECT
  p.id,
  COALESCE(p.org_id, 'mbanatao'),
  CASE p.project_key
    WHEN 'mcpmaster-pandoras-box' THEN 2.000000
    WHEN 'euroblend'              THEN 1.000000
    WHEN 'nomothea'               THEN 1.000000
    ELSE 0.500000
  END,
  0.250000,
  CASE p.project_key
    WHEN 'nomothea' THEN ARRAY['google_gemini']::text[]
    ELSE ARRAY['google_gemini', 'openai']::text[]
  END,
  CASE p.project_key
    WHEN 'nomothea' THEN true
    ELSE false
  END,
  false
FROM nexus.projects AS p
WHERE p.project_key IN ('mcpmaster-pandoras-box', 'euroblend', 'nomothea')
ON CONFLICT (project_id) DO NOTHING;

-- 3. Pre-flight per-project budget & provider runtime guard (fail-closed)
CREATE OR REPLACE FUNCTION nexus.check_project_runtime_guard(
  p_project_key text,
  p_provider text,
  p_estimated_cost_usd numeric DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_key text := NULLIF(pg_catalog.btrim(COALESCE(p_project_key, '')), '');
  v_clean_provider text := NULLIF(pg_catalog.btrim(COALESCE(p_provider, '')), '');
  v_est numeric(12,6);
  v_project_id uuid;
  v_policy nexus.project_runtime_policies%ROWTYPE;
  v_today_spend numeric(12,6) := 0;
  v_remaining numeric(12,6) := 0;
  v_utc_day_start timestamptz := (pg_catalog.date_trunc('day', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
  v_zdr_supported text[] := ARRAY['google_gemini']::text[];
BEGIN
  IF v_clean_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PROJECT_KEY: p_project_key is required' USING ERRCODE = '22023';
  END IF;

  SELECT p.id
    INTO v_project_id
    FROM nexus.projects p
   WHERE p.project_key = v_clean_key
   LIMIT 1;

  IF v_project_id IS NULL THEN
    RAISE EXCEPTION 'UNKNOWN_PROJECT_KEY: project % does not exist', v_clean_key USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_policy
    FROM nexus.project_runtime_policies prp
   WHERE prp.project_id = v_project_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'missing_project_runtime_policy',
      'project_key', v_clean_key,
      'provider', v_clean_provider,
      'today_utc_spend_usd', 0,
      'daily_spend_cap_usd', 0,
      'per_call_cap_usd', 0,
      'remaining_daily_usd', 0,
      'allowed_providers', '[]'::jsonb,
      'zdr_required', true,
      'paused', true
    );
  END IF;

  SELECT COALESCE(SUM(l.cost_usd), 0)::numeric(12,6)
    INTO v_today_spend
    FROM nexus.ai_call_ledger l
   WHERE l.project_id = v_project_id
     AND l.status = 'ok'
     AND l.created_at >= v_utc_day_start;

  v_remaining := GREATEST(0, v_policy.daily_spend_cap_usd - v_today_spend);
  v_est := COALESCE(p_estimated_cost_usd, 0)::numeric(12,6);

  IF v_policy.paused = true THEN
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'project_paused',
      'project_key', v_clean_key,
      'provider', v_clean_provider,
      'today_utc_spend_usd', v_today_spend,
      'daily_spend_cap_usd', v_policy.daily_spend_cap_usd,
      'per_call_cap_usd', v_policy.per_call_cap_usd,
      'remaining_daily_usd', v_remaining,
      'allowed_providers', pg_catalog.to_jsonb(v_policy.allowed_providers),
      'zdr_required', v_policy.zdr_required,
      'paused', v_policy.paused
    );
  END IF;

  IF v_clean_provider IS NULL OR NOT (v_clean_provider = ANY(v_policy.allowed_providers)) THEN
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'provider_not_allowed',
      'project_key', v_clean_key,
      'provider', v_clean_provider,
      'today_utc_spend_usd', v_today_spend,
      'daily_spend_cap_usd', v_policy.daily_spend_cap_usd,
      'per_call_cap_usd', v_policy.per_call_cap_usd,
      'remaining_daily_usd', v_remaining,
      'allowed_providers', pg_catalog.to_jsonb(v_policy.allowed_providers),
      'zdr_required', v_policy.zdr_required,
      'paused', v_policy.paused
    );
  END IF;

  IF v_policy.zdr_required = true AND NOT (v_clean_provider = ANY(v_zdr_supported)) THEN
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'zdr_provider_blocked',
      'project_key', v_clean_key,
      'provider', v_clean_provider,
      'today_utc_spend_usd', v_today_spend,
      'daily_spend_cap_usd', v_policy.daily_spend_cap_usd,
      'per_call_cap_usd', v_policy.per_call_cap_usd,
      'remaining_daily_usd', v_remaining,
      'allowed_providers', pg_catalog.to_jsonb(v_policy.allowed_providers),
      'zdr_required', v_policy.zdr_required,
      'paused', v_policy.paused
    );
  END IF;

  IF p_estimated_cost_usd IS NULL OR v_est < 0 OR v_est > v_policy.per_call_cap_usd THEN
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'per_call_cap_exceeded',
      'project_key', v_clean_key,
      'provider', v_clean_provider,
      'today_utc_spend_usd', v_today_spend,
      'daily_spend_cap_usd', v_policy.daily_spend_cap_usd,
      'per_call_cap_usd', v_policy.per_call_cap_usd,
      'remaining_daily_usd', v_remaining,
      'allowed_providers', pg_catalog.to_jsonb(v_policy.allowed_providers),
      'zdr_required', v_policy.zdr_required,
      'paused', v_policy.paused
    );
  END IF;

  IF (v_today_spend + v_est) > v_policy.daily_spend_cap_usd THEN
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'daily_spend_cap_exceeded',
      'project_key', v_clean_key,
      'provider', v_clean_provider,
      'today_utc_spend_usd', v_today_spend,
      'daily_spend_cap_usd', v_policy.daily_spend_cap_usd,
      'per_call_cap_usd', v_policy.per_call_cap_usd,
      'remaining_daily_usd', v_remaining,
      'allowed_providers', pg_catalog.to_jsonb(v_policy.allowed_providers),
      'zdr_required', v_policy.zdr_required,
      'paused', v_policy.paused
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'allowed', true,
    'reason', null,
    'project_key', v_clean_key,
    'provider', v_clean_provider,
    'today_utc_spend_usd', v_today_spend,
    'daily_spend_cap_usd', v_policy.daily_spend_cap_usd,
    'per_call_cap_usd', v_policy.per_call_cap_usd,
    'remaining_daily_usd', v_remaining,
    'allowed_providers', pg_catalog.to_jsonb(v_policy.allowed_providers),
    'zdr_required', v_policy.zdr_required,
    'paused', v_policy.paused
  );
END;
$$;

-- 4. AAL2-gated per-project policy updater
CREATE OR REPLACE FUNCTION nexus.upsert_project_runtime_policy(
  p_project_key text,
  p_daily_spend_cap_usd numeric,
  p_per_call_cap_usd numeric,
  p_allowed_providers text[],
  p_zdr_required boolean,
  p_paused boolean,
  p_pause_reason text,
  p_actor_user_id uuid,
  p_mfa_verified boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_key text := NULLIF(pg_catalog.btrim(COALESCE(p_project_key, '')), '');
  v_project_id uuid;
  v_org_id text;
  v_bad_provider text;
  v_clean_providers text[];
  v_clean_pause_reason text := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_pause_reason, '')), 300), '');
  v_now timestamptz := pg_catalog.now();
BEGIN
  -- Strict AAL2 & platform-owner fail-closed gate
  IF p_mfa_verified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'MFA_REQUIRED: verified AAL2 MFA is required to update project runtime policy'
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

  IF v_clean_key IS NULL THEN
    RAISE EXCEPTION 'INVALID_PROJECT_KEY: p_project_key is required' USING ERRCODE = '22023';
  END IF;

  SELECT p.id, COALESCE(p.org_id, 'mbanatao')
    INTO v_project_id, v_org_id
    FROM nexus.projects p
   WHERE p.project_key = v_clean_key
   LIMIT 1;

  IF v_project_id IS NULL THEN
    RAISE EXCEPTION 'UNKNOWN_PROJECT_KEY: project % does not exist', v_clean_key USING ERRCODE = '22023';
  END IF;

  IF p_daily_spend_cap_usd IS NULL OR p_daily_spend_cap_usd < 0 OR p_daily_spend_cap_usd > 100 THEN
    RAISE EXCEPTION 'INVALID_DAILY_CAP: daily_spend_cap_usd must be between 0 and 100' USING ERRCODE = '22023';
  END IF;

  IF p_per_call_cap_usd IS NULL OR p_per_call_cap_usd < 0 OR p_per_call_cap_usd > 25 THEN
    RAISE EXCEPTION 'INVALID_PER_CALL_CAP: per_call_cap_usd must be between 0 and 25' USING ERRCODE = '22023';
  END IF;

  IF p_allowed_providers IS NULL OR pg_catalog.cardinality(p_allowed_providers) = 0 THEN
    RAISE EXCEPTION 'INVALID_PROVIDERS: allowed_providers must be non-empty' USING ERRCODE = '22023';
  END IF;

  SELECT x
    INTO v_bad_provider
    FROM pg_catalog.unnest(p_allowed_providers) AS x
   WHERE x IS NULL OR x NOT IN ('google_gemini', 'openai', 'anthropic')
   LIMIT 1;

  IF v_bad_provider IS NOT NULL THEN
    RAISE EXCEPTION 'DISALLOWED_PROVIDER: provider % is not in allowed provider set', v_bad_provider
      USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT x
      FROM pg_catalog.unnest(p_allowed_providers) AS x
     ORDER BY x
  ) INTO v_clean_providers;

  INSERT INTO nexus.project_runtime_policies (
    project_id,
    org_id,
    daily_spend_cap_usd,
    per_call_cap_usd,
    allowed_providers,
    zdr_required,
    paused,
    pause_reason,
    updated_by,
    created_at,
    updated_at
  )
  VALUES (
    v_project_id,
    v_org_id,
    p_daily_spend_cap_usd,
    p_per_call_cap_usd,
    v_clean_providers,
    COALESCE(p_zdr_required, false),
    COALESCE(p_paused, false),
    CASE WHEN COALESCE(p_paused, false) THEN v_clean_pause_reason ELSE NULL END,
    p_actor_user_id,
    v_now,
    v_now
  )
  ON CONFLICT (project_id) DO UPDATE SET
    daily_spend_cap_usd = EXCLUDED.daily_spend_cap_usd,
    per_call_cap_usd    = EXCLUDED.per_call_cap_usd,
    allowed_providers   = EXCLUDED.allowed_providers,
    zdr_required        = EXCLUDED.zdr_required,
    paused              = EXCLUDED.paused,
    pause_reason        = EXCLUDED.pause_reason,
    updated_by          = EXCLUDED.updated_by,
    updated_at          = EXCLUDED.updated_at;

  RETURN pg_catalog.jsonb_build_object(
    'project_id', v_project_id,
    'project_key', v_clean_key,
    'org_id', v_org_id,
    'daily_spend_cap_usd', p_daily_spend_cap_usd,
    'per_call_cap_usd', p_per_call_cap_usd,
    'allowed_providers', pg_catalog.to_jsonb(v_clean_providers),
    'zdr_required', COALESCE(p_zdr_required, false),
    'paused', COALESCE(p_paused, false),
    'pause_reason', CASE WHEN COALESCE(p_paused, false) THEN v_clean_pause_reason ELSE NULL END,
    'updated_by', p_actor_user_id,
    'updated_at', v_now
  );
END;
$$;

-- 5. Bounded, secret-scrubbed audit bundle export RPC (max 90 days, max 500 rows)
CREATE OR REPLACE FUNCTION nexus.export_project_audit_bundle(
  p_project_key text DEFAULT NULL,
  p_days integer DEFAULT 30,
  p_limit integer DEFAULT 200
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_clean_key text := NULLIF(pg_catalog.btrim(COALESCE(p_project_key, '')), '');
  v_project_id uuid := NULL;
  v_days integer := COALESCE(p_days, 30);
  v_limit integer := COALESCE(p_limit, 200);
  v_since timestamptz;
  v_workflows jsonb;
  v_steps jsonb;
  v_ai_calls jsonb;
  v_policies jsonb;
  v_row_count integer;
BEGIN
  IF v_clean_key = 'all' THEN
    v_clean_key := NULL;
  END IF;

  IF v_clean_key IS NOT NULL THEN
    SELECT p.id
      INTO v_project_id
      FROM nexus.projects p
     WHERE p.project_key = v_clean_key
     LIMIT 1;
    IF v_project_id IS NULL THEN
      RAISE EXCEPTION 'UNKNOWN_PROJECT_KEY: project % does not exist', v_clean_key USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_days < 1 OR v_days > 90 THEN
    RAISE EXCEPTION 'INVALID_WINDOW_DAYS: p_days must be between 1 and 90' USING ERRCODE = '22023';
  END IF;

  IF v_limit < 1 OR v_limit > 500 THEN
    RAISE EXCEPTION 'INVALID_ROW_LIMIT: p_limit must be between 1 and 500' USING ERRCODE = '22023';
  END IF;

  v_since := pg_catalog.now() - pg_catalog.make_interval(days => v_days);

  SELECT COALESCE(pg_catalog.jsonb_agg(r), '[]'::jsonb)
    INTO v_policies
    FROM (
      SELECT
        p.project_key,
        prp.daily_spend_cap_usd,
        prp.per_call_cap_usd,
        prp.allowed_providers,
        prp.zdr_required,
        prp.paused,
        prp.pause_reason,
        prp.updated_at
      FROM nexus.project_runtime_policies prp
      JOIN nexus.projects p ON p.id = prp.project_id
      WHERE v_project_id IS NULL OR prp.project_id = v_project_id
      ORDER BY p.project_key ASC
    ) r;

  SELECT COALESCE(pg_catalog.jsonb_agg(r), '[]'::jsonb)
    INTO v_workflows
    FROM (
      SELECT
        w.id,
        p.project_key,
        w.title,
        w.state,
        w.requested_by,
        w.spend_usd,
        w.lease_retry_count,
        w.dead_letter_reason,
        w.created_at,
        w.updated_at
      FROM nexus.workflows w
      JOIN nexus.projects p ON p.id = w.project_id
      WHERE w.created_at >= v_since
        AND (v_project_id IS NULL OR w.project_id = v_project_id)
      ORDER BY w.created_at DESC
      LIMIT v_limit
    ) r;

  SELECT COALESCE(pg_catalog.jsonb_agg(r), '[]'::jsonb)
    INTO v_steps
    FROM (
      SELECT
        ws.id,
        ws.workflow_id,
        p.project_key,
        ws.step_index,
        ws.step_key,
        ws.capability_id,
        ws.state,
        ws.provider_model_used,
        ws.cost_usd,
        ws.started_at,
        ws.completed_at,
        ws.created_at
      FROM nexus.workflow_steps ws
      JOIN nexus.projects p ON p.id = ws.project_id
      WHERE ws.created_at >= v_since
        AND (v_project_id IS NULL OR ws.project_id = v_project_id)
      ORDER BY ws.created_at DESC
      LIMIT v_limit
    ) r;

  SELECT COALESCE(pg_catalog.jsonb_agg(r), '[]'::jsonb)
    INTO v_ai_calls
    FROM (
      SELECT
        l.id,
        l.workflow_id,
        p.project_key,
        l.tier,
        l.provider_key,
        l.model_id,
        l.status,
        l.http_status,
        l.latency_ms,
        l.failover_reason,
        l.input_tokens,
        l.output_tokens,
        l.estimated,
        l.cost_usd,
        l.worker_id,
        l.created_at
      FROM nexus.ai_call_ledger l
      JOIN nexus.projects p ON p.id = l.project_id
      WHERE l.created_at >= v_since
        AND (v_project_id IS NULL OR l.project_id = v_project_id)
      ORDER BY l.created_at DESC
      LIMIT v_limit
    ) r;

  v_row_count :=
    pg_catalog.jsonb_array_length(v_workflows)
    + pg_catalog.jsonb_array_length(v_steps)
    + pg_catalog.jsonb_array_length(v_ai_calls);

  RETURN pg_catalog.jsonb_build_object(
    'generated_at', pg_catalog.now(),
    'project_filter', COALESCE(v_clean_key, 'all'),
    'window_days', v_days,
    'row_limit', v_limit,
    'row_count', v_row_count,
    'policies', v_policies,
    'workflows', v_workflows,
    'workflow_steps', v_steps,
    'ai_calls', v_ai_calls
  );
END;
$$;

-- 6. Strict privilege lockdown: service_role only
REVOKE ALL ON FUNCTION nexus.check_project_runtime_guard(text, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.check_project_runtime_guard(text, text, numeric) TO service_role;

REVOKE ALL ON FUNCTION nexus.upsert_project_runtime_policy(text, numeric, numeric, text[], boolean, boolean, text, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.upsert_project_runtime_policy(text, numeric, numeric, text[], boolean, boolean, text, uuid, boolean) TO service_role;

REVOKE ALL ON FUNCTION nexus.export_project_audit_bundle(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.export_project_audit_bundle(text, integer, integer) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
