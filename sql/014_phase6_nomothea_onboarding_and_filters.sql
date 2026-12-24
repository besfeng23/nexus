-- sql/014_phase6_nomothea_onboarding_and_filters.sql
-- Nexus Phase 6: Idempotent onboarding of nomothea / chief_nomothea +
-- NOM-PRV-001 / NOM-LEG-001 / NOM-CIT-001 block-mode guardrails +
-- project-filtered dashboard summary & worker alert RPCs (service_role only).
-- Zero AWS Bedrock or AWS connector dependencies (forbid_aws_connectors = true).

BEGIN;

-- 1) Ensure idempotent uniqueness on nexus.policy_rules (org_id, rule_key)
CREATE UNIQUE INDEX IF NOT EXISTS policy_rules_org_rule_key_uidx
  ON nexus.policy_rules (org_id, rule_key);

-- 2) Onboard project 'nomothea' (isolated from euroblend & mcpmaster-pandoras-box)
INSERT INTO nexus.projects (
  org_id,
  project_key,
  display_name,
  sensitivity_tier,
  zdr_required,
  is_pilot,
  status,
  metadata
)
VALUES (
  'mbanatao',
  'nomothea',
  'Nomothea (Philippine Legal Platform)',
  'restricted',
  true,
  true,
  'active',
  jsonb_build_object(
    'repo', 'besfeng23/nomothea',
    'domain', 'nomothea.sincera.chat',
    'forbid_aws_connectors', true,
    'ai_provider_policy', 'google_gemini_3x_only'
  )
)
ON CONFLICT (project_key) DO NOTHING;

-- 3) Onboard chief 'chief_nomothea' scoped strictly to 'nomothea'
INSERT INTO nexus.project_chiefs (
  org_id,
  project_id,
  chief_key,
  display_name,
  allowed_capabilities,
  max_plan_risk,
  status
)
SELECT
  'mbanatao',
  p.id,
  'chief_nomothea',
  'Nomothea Chief of Staff',
  ARRAY['github.read', 'memory.read', 'legal.analyze', 'legal.cite', 'privacy.mask'],
  'write',
  'active'
FROM nexus.projects AS p
WHERE p.project_key = 'nomothea'
ON CONFLICT (project_id, chief_key) DO NOTHING;

-- 4) Onboard deterministic Nomothea policy rules (block mode, zero AWS)
INSERT INTO nexus.policy_rules (
  org_id,
  project_id,
  constitution_version_id,
  rule_key,
  precedence_layer,
  effect,
  capability_pattern,
  resource_pattern,
  conditions,
  rationale
)
SELECT
  'mbanatao',
  p.id,
  cv.id,
  v.rule_key,
  'project_overlay',
  v.effect,
  v.capability_pattern,
  'nomothea.*',
  v.conditions,
  v.rationale
FROM nexus.projects AS p
CROSS JOIN LATERAL (
  SELECT id
  FROM nexus.constitution_versions
  WHERE org_id = 'mbanatao' AND status = 'active'
  ORDER BY activated_at DESC NULLS LAST, created_at DESC
  LIMIT 1
) AS cv
CROSS JOIN (
  VALUES
    (
      'NOM-PRV-001',
      'deny',
      'legal.analyze',
      '{"enforcement_mode":"block","require_pii_masking":true,"forbid_aws_connectors":true}'::jsonb,
      'Mask client names and identifiers before AI analysis'
    ),
    (
      'NOM-LEG-001',
      'require_approval',
      'calendar.deadline.write',
      '{"enforcement_mode":"block","require_lawyer_approval":true,"forbid_aws_connectors":true}'::jsonb,
      'Require explicit lawyer approval before calendar deadline saves'
    ),
    (
      'NOM-CIT-001',
      'deny',
      'legal.cite',
      '{"enforcement_mode":"block","require_citations":true,"forbid_aws_connectors":true}'::jsonb,
      'Require verifiable source citations on AI-extracted dates and rules'
    )
) AS v(rule_key, effect, capability_pattern, conditions, rationale)
WHERE p.project_key = 'nomothea'
ON CONFLICT (org_id, rule_key) DO NOTHING;

-- 5) Atomic project-filtered dashboard summary RPC
CREATE OR REPLACE FUNCTION nexus.get_project_dashboard_summary(
  p_project_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_key text := NULL;
  v_project_id uuid := NULL;
  v_utc_day_start timestamptz := pg_catalog.date_trunc('day', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  IF p_project_key IS NOT NULL THEN
    v_key := pg_catalog.btrim(p_project_key);
    IF v_key = '' OR v_key !~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN
      RAISE EXCEPTION 'invalid_project_key' USING ERRCODE = '22023';
    END IF;

    SELECT p.id INTO v_project_id
    FROM nexus.projects AS p
    WHERE p.project_key = v_key;

    IF v_project_id IS NULL THEN
      RAISE EXCEPTION 'unknown_project_key: %', v_key USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'project_key', v_key,
    'project_filter', COALESCE(v_key, 'all'),
    'projects', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'project_key', p.project_key,
            'display_name', p.display_name,
            'status', p.status
          ) ORDER BY p.project_key
        ),
        '[]'::jsonb
      )
      FROM nexus.projects AS p
    ),
    'workflow_counts', (
      SELECT pg_catalog.jsonb_build_object(
        'total', pg_catalog.count(*),
        'awaiting_approval', pg_catalog.count(*) FILTER (WHERE w.state = 'AwaitingApproval'),
        'authorized', pg_catalog.count(*) FILTER (WHERE w.state = 'Authorized'),
        'running', pg_catalog.count(*) FILTER (WHERE w.state = 'Running'),
        'paused', pg_catalog.count(*) FILTER (WHERE w.state = 'Paused'),
        'blocked', pg_catalog.count(*) FILTER (WHERE w.state = 'Blocked'),
        'escalated', pg_catalog.count(*) FILTER (WHERE w.state = 'Escalated'),
        'verifying', pg_catalog.count(*) FILTER (WHERE w.state = 'Verifying'),
        'completed', pg_catalog.count(*) FILTER (WHERE w.state = 'Completed'),
        'failed', pg_catalog.count(*) FILTER (WHERE w.state = 'Failed'),
        'cancelled', pg_catalog.count(*) FILTER (WHERE w.state = 'Cancelled'),
        'dead_lettered', pg_catalog.count(*) FILTER (WHERE w.dead_letter_reason IS NOT NULL)
      )
      FROM nexus.workflows AS w
      WHERE v_project_id IS NULL OR w.project_id = v_project_id
    ),
    'today_utc_spend_usd', (
      SELECT COALESCE(pg_catalog.sum(l.cost_usd), 0)
      FROM nexus.ai_call_ledger AS l
      WHERE l.status = 'ok'
        AND l.created_at >= v_utc_day_start
        AND (v_project_id IS NULL OR l.project_id = v_project_id)
    ),
    'today_utc_calls', (
      SELECT pg_catalog.count(*)
      FROM nexus.ai_call_ledger AS l
      WHERE l.status = 'ok'
        AND l.created_at >= v_utc_day_start
        AND (v_project_id IS NULL OR l.project_id = v_project_id)
    ),
    'active_leases', (
      SELECT pg_catalog.count(*)
      FROM nexus.workflows AS w
      WHERE w.lease_owner IS NOT NULL
        AND w.lease_expires_at > pg_catalog.now()
        AND (v_project_id IS NULL OR w.project_id = v_project_id)
    ),
    'budget_paused_count', (
      SELECT pg_catalog.count(*)
      FROM nexus.workflows AS w
      WHERE w.state = 'Paused'
        AND w.pause_kind = 'budget_cap'
        AND (v_project_id IS NULL OR w.project_id = v_project_id)
    )
  );
END;
$$;

-- 6) Deterministic worker/runtime alert RPC (returns JSONB array; [] when healthy)
CREATE OR REPLACE FUNCTION nexus.get_worker_alerts(
  p_stale_after_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_stale_threshold interval := pg_catalog.make_interval(secs => GREATEST(60, COALESCE(p_stale_after_seconds, 900)));
  v_dead_letter_cnt integer := 0;
  v_budget_paused_wf_cnt integer := 0;
  v_org_spend_paused_cnt integer := 0;
  v_budget_paused_total integer := 0;
  v_total_workers integer := 0;
  v_fresh_workers integer := 0;
  v_stale_worker_cnt integer := 0;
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
    pg_catalog.count(*) FILTER (WHERE last_seen_at >= (pg_catalog.now() - v_stale_threshold))
  INTO v_total_workers, v_fresh_workers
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
        'code', 'provider_quota_exhausted',
        'severity', 'info',
        'count', v_quota_exhausted_cnt,
        'message', pg_catalog.format('%s provider quota_exhausted failover(s) in the last 24h', v_quota_exhausted_cnt)
      ) AS a
      WHERE v_quota_exhausted_cnt > 0
    ) AS sub
  );
END;
$$;

REVOKE ALL ON FUNCTION nexus.get_project_dashboard_summary(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.get_project_dashboard_summary(text) TO service_role;

REVOKE ALL ON FUNCTION nexus.get_worker_alerts(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.get_worker_alerts(integer) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
