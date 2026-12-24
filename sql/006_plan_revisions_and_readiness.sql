-- Nexus Slice v7: Execution plan revisions, approval invalidation, and UNION ALL audit timeline
-- Leave sql/002 through sql/005 untouched. No new tables.

begin;

create or replace function nexus.revise_execution_plan(
  p_workflow_id uuid,
  p_actor_user_id text,
  p_plan_body jsonb,
  p_plan_hash text,
  p_risk_tier text default null,
  p_requires_mfa boolean default null,
  p_policy_version text default null,
  p_mfa_verified boolean default false,
  p_mfa_amr text[] default array[]::text[],
  p_reason text default null
)
returns table (
  workflow_id uuid,
  workflow_state text,
  current_plan_hash text,
  superseded_plan_id uuid,
  new_plan_id uuid,
  new_plan_version integer,
  invalidated_approvals_count integer
)
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_wf nexus.workflows%rowtype;
  v_current_plan nexus.execution_plans%rowtype;
  v_effective_risk text;
  v_effective_mfa boolean;
  v_effective_policy text;
  v_clean_hash text;
  v_new_plan_id uuid;
  v_new_version integer;
  v_invalidated_count integer := 0;
  v_amr_lower text[];
begin
  if p_actor_user_id is null or length(trim(p_actor_user_id)) = 0 then
    raise exception 'actor_user_id_required' using errcode = '22023';
  end if;

  v_clean_hash := lower(trim(coalesce(p_plan_hash, '')));
  if v_clean_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_plan_hash' using errcode = '22023';
  end if;

  select *
    into v_wf
    from nexus.workflows
   where id = p_workflow_id
     for update;

  if not found then
    raise exception 'workflow_not_found' using errcode = 'P0002';
  end if;

  if v_wf.state in ('Completed', 'Cancelled') then
    raise exception 'workflow_terminal_state:%', v_wf.state using errcode = 'P0001';
  end if;

  select *
    into v_current_plan
    from nexus.execution_plans ep
   where ep.workflow_id = p_workflow_id
   order by ep.plan_version desc, ep.created_at desc
   limit 1
   for update;

  if not found then
    raise exception 'execution_plan_not_found' using errcode = 'P0002';
  end if;

  if v_current_plan.status not in ('pending', 'rejected')
     and v_wf.state not in ('AwaitingApproval', 'Paused', 'Blocked') then
    raise exception 'plan_revision_not_allowed:status=%:state=%', v_current_plan.status, v_wf.state
      using errcode = 'P0001';
  end if;

  v_effective_risk := coalesce(nullif(trim(p_risk_tier), ''), v_current_plan.risk_tier);
  if v_effective_risk not in ('low', 'medium', 'high', 'critical') then
    raise exception 'invalid_risk_tier:%', v_effective_risk using errcode = '22023';
  end if;

  v_effective_mfa := coalesce(p_requires_mfa, v_current_plan.requires_mfa, false);
  v_effective_policy := coalesce(nullif(trim(p_policy_version), ''), v_current_plan.policy_version);

  if v_effective_risk in ('high', 'critical') or v_effective_mfa then
    select coalesce(array_agg(lower(trim(x))), array[]::text[])
      into v_amr_lower
      from unnest(coalesce(p_mfa_amr, array[]::text[])) as x;

    if not coalesce(p_mfa_verified, false)
       or not (v_amr_lower && array['totp', 'webauthn', 'mfa/totp']) then
      raise exception 'aal2_amr_required' using errcode = '42501';
    end if;
  end if;

  update nexus.execution_plans
     set status = 'superseded'
   where id = v_current_plan.id
     and status in ('pending', 'rejected', 'approved');

  with invalidated as (
    update nexus.approvals
       set decision = 'invalidated',
           decided_at = coalesce(decided_at, now()),
           note = case
             when p_reason is not null and length(trim(p_reason)) > 0
               then coalesce(note || ' | ', '') || 'invalidated by plan revision: ' || trim(p_reason)
             else coalesce(note || ' | ', '') || 'invalidated by plan revision'
           end
     where execution_plan_id = v_current_plan.id
       and decision = 'approved'
    returning 1
  )
  select count(*)::integer into v_invalidated_count from invalidated;

  select coalesce(max(ep.plan_version), 0) + 1
    into v_new_version
    from nexus.execution_plans ep
   where ep.workflow_id = p_workflow_id;

  insert into nexus.execution_plans (
    org_id,
    project_id,
    workflow_id,
    plan_version,
    plan_body,
    plan_hash,
    risk_tier,
    requires_mfa,
    policy_version,
    status,
    created_at
  )
  values (
    v_wf.org_id,
    v_wf.project_id,
    p_workflow_id,
    v_new_version,
    coalesce(p_plan_body, v_current_plan.plan_body),
    v_clean_hash,
    v_effective_risk,
    v_effective_mfa,
    v_effective_policy,
    'pending',
    now()
  )
  returning id into v_new_plan_id;

  update nexus.workflows
     set current_plan_hash = v_clean_hash,
         state = 'AwaitingApproval',
         lease_owner = null,
         lease_expires_at = null,
         updated_at = now()
   where id = p_workflow_id;

  return query
  select
    p_workflow_id,
    'AwaitingApproval'::text,
    v_clean_hash,
    v_current_plan.id,
    v_new_plan_id,
    v_new_version,
    v_invalidated_count;
end;
$$;

create or replace function nexus.list_audit_timeline(
  p_workflow_id uuid
)
returns table (
  occurred_at timestamptz,
  source_table text,
  record_id uuid,
  event_label text,
  actor text,
  detail jsonb
)
language sql
security definer
set search_path = nexus, pg_temp
as $$
  select
    ep.created_at as occurred_at,
    'execution_plans'::text as source_table,
    ep.id as record_id,
    ('plan_v' || ep.plan_version::text || '_' || ep.status) as event_label,
    ep.policy_version as actor,
    jsonb_build_object(
      'plan_version', ep.plan_version,
      'status', ep.status,
      'risk_tier', ep.risk_tier,
      'requires_mfa', ep.requires_mfa,
      'plan_hash', ep.plan_hash
    ) as detail
  from nexus.execution_plans ep
  where ep.workflow_id = p_workflow_id

  union all

  select
    a.decided_at as occurred_at,
    'approvals'::text as source_table,
    a.id as record_id,
    ('approval_' || a.decision) as event_label,
    a.approver_user_id as actor,
    jsonb_build_object(
      'execution_plan_id', a.execution_plan_id,
      'bound_plan_hash', a.bound_plan_hash,
      'mfa_verified', a.mfa_verified,
      'mfa_amr', a.mfa_amr,
      'note', a.note
    ) as detail
  from nexus.approvals a
  join nexus.execution_plans ep on ep.id = a.execution_plan_id
  where ep.workflow_id = p_workflow_id
    and a.decided_at is not null

  union all

  select
    coalesce(ws.completed_at, ws.started_at, ws.created_at) as occurred_at,
    'workflow_steps'::text as source_table,
    ws.id as record_id,
    ('step_' || ws.step_index::text || '_' || ws.step_key || '_' || ws.state) as event_label,
    ws.provider_model_used as actor,
    jsonb_build_object(
      'step_index', ws.step_index,
      'step_key', ws.step_key,
      'capability_id', ws.capability_id,
      'state', ws.state,
      'cost_usd', ws.cost_usd
    ) as detail
  from nexus.workflow_steps ws
  where ws.workflow_id = p_workflow_id

  union all

  select
    ea.verified_at as occurred_at,
    'evidence_artifacts'::text as source_table,
    ea.id as record_id,
    ('evidence_' || ea.artifact_kind) as event_label,
    ea.verified_by as actor,
    jsonb_build_object(
      'step_id', ea.step_id,
      'content_sha256', ea.content_sha256,
      'metadata', ea.metadata
    ) as detail
  from nexus.evidence_artifacts ea
  where ea.workflow_id = p_workflow_id

  order by occurred_at desc nulls last, record_id desc;
$$;

revoke all on function nexus.revise_execution_plan(uuid, text, jsonb, text, text, boolean, text, boolean, text[], text) from public, anon, authenticated;
grant execute on function nexus.revise_execution_plan(uuid, text, jsonb, text, text, boolean, text, boolean, text[], text) to service_role;

revoke all on function nexus.list_audit_timeline(uuid) from public, anon, authenticated;
grant execute on function nexus.list_audit_timeline(uuid) to service_role;

commit;
