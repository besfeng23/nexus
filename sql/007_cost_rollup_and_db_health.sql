-- Nexus Slice v8: Control-plane health, workflow cost rollup, and latest plans
-- No new tables. Leave sql/002 through sql/006 untouched.

begin;

create or replace function nexus.get_control_plane_health()
returns table (
  db_ok boolean,
  rpc_count integer,
  workflow_count integer,
  pending_plan_count integer,
  active_lease_count integer
)
language sql
security definer
set search_path = nexus, pg_temp
as $$
  select
    true as db_ok,
    (
      select count(*)::integer
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'nexus'
        and p.prosecdef = true
    ) as rpc_count,
    (
      select count(*)::integer
      from nexus.workflows w
    ) as workflow_count,
    (
      select count(*)::integer
      from nexus.execution_plans ep
      where ep.status = 'pending'
    ) as pending_plan_count,
    (
      select count(*)::integer
      from nexus.workflows w
      where w.lease_owner is not null
        and w.lease_expires_at is not null
        and w.lease_expires_at > now()
    ) as active_lease_count;
$$;

create or replace function nexus.get_workflow_cost_summary(
  p_workflow_id uuid
)
returns table (
  workflow_id uuid,
  step_count integer,
  completed_step_count integer,
  failed_step_count integer,
  total_cost_usd numeric,
  artifact_count integer
)
language sql
security definer
set search_path = nexus, pg_temp
as $$
  select
    p_workflow_id as workflow_id,
    coalesce(s.step_count, 0)::integer as step_count,
    coalesce(s.completed_step_count, 0)::integer as completed_step_count,
    coalesce(s.failed_step_count, 0)::integer as failed_step_count,
    coalesce(s.total_cost_usd, 0)::numeric as total_cost_usd,
    coalesce(a.artifact_count, 0)::integer as artifact_count
  from (
    select
      count(*)::integer as step_count,
      count(*) filter (where ws.state = 'Completed')::integer as completed_step_count,
      count(*) filter (where ws.state = 'Failed')::integer as failed_step_count,
      coalesce(sum(ws.cost_usd), 0)::numeric as total_cost_usd
    from nexus.workflow_steps ws
    where ws.workflow_id = p_workflow_id
  ) s
  cross join (
    select count(*)::integer as artifact_count
    from nexus.evidence_artifacts ea
    where ea.workflow_id = p_workflow_id
  ) a;
$$;

create or replace function nexus.list_latest_plans_for_workflows()
returns table (
  workflow_id uuid,
  plan_id uuid,
  plan_version integer,
  risk_tier text,
  requires_mfa boolean,
  policy_version text,
  status text,
  plan_hash text
)
language sql
security definer
set search_path = nexus, pg_temp
as $$
  select distinct on (ep.workflow_id)
    ep.workflow_id,
    ep.id as plan_id,
    ep.plan_version,
    ep.risk_tier,
    ep.requires_mfa,
    ep.policy_version,
    ep.status,
    ep.plan_hash
  from nexus.execution_plans ep
  order by ep.workflow_id, ep.plan_version desc, ep.created_at desc, ep.id desc;
$$;

revoke all on function nexus.get_control_plane_health() from public, anon, authenticated;
grant execute on function nexus.get_control_plane_health() to service_role;

revoke all on function nexus.get_workflow_cost_summary(uuid) from public, anon, authenticated;
grant execute on function nexus.get_workflow_cost_summary(uuid) to service_role;

revoke all on function nexus.list_latest_plans_for_workflows() from public, anon, authenticated;
grant execute on function nexus.list_latest_plans_for_workflows() to service_role;

commit;
