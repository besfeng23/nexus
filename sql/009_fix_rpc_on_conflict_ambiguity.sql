-- Nexus Slice v12-v13 follow-up: Fix PL/pgSQL 42702 ON CONFLICT ambiguity
-- in record_worker_heartbeat and set_worker_pickup_paused by naming the
-- primary-key constraints explicitly.

begin;

create or replace function nexus.record_worker_heartbeat(
  p_worker_id text,
  p_org_id text default 'mbanatao',
  p_status text default 'idle',
  p_active_workflow_id uuid default null,
  p_last_error text default null,
  p_metadata jsonb default '{}'::jsonb
)
returns table (
  worker_id text,
  status text,
  last_seen_at timestamptz,
  worker_pickup_paused boolean,
  pause_reason text
)
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_clean_worker text;
  v_clean_org text;
  v_now timestamptz := now();
  v_paused boolean := false;
  v_reason text := null;
begin
  v_clean_worker := trim(coalesce(p_worker_id, ''));
  if v_clean_worker !~ '^[a-zA-Z0-9._:-]{3,80}$' then
    raise exception 'invalid_worker_id' using errcode = '22023';
  end if;

  v_clean_org := coalesce(nullif(trim(p_org_id), ''), 'mbanatao');

  if p_status not in ('idle', 'busy', 'paused', 'error') then
    raise exception 'invalid_worker_status:%', p_status using errcode = '22023';
  end if;

  insert into nexus.runtime_controls (org_id, worker_pickup_paused, updated_at)
  values (v_clean_org, false, v_now)
  on conflict on constraint runtime_controls_pkey do nothing;

  select rc.worker_pickup_paused, rc.pause_reason
    into v_paused, v_reason
    from nexus.runtime_controls rc
   where rc.org_id = v_clean_org;

  insert into nexus.worker_heartbeats as wh (
    worker_id,
    org_id,
    status,
    active_workflow_id,
    last_seen_at,
    last_error,
    metadata,
    updated_at
  )
  values (
    v_clean_worker,
    v_clean_org,
    case when v_paused and p_status = 'idle' then 'paused' else p_status end,
    p_active_workflow_id,
    v_now,
    left(nullif(trim(coalesce(p_last_error, '')), ''), 500),
    coalesce(p_metadata, '{}'::jsonb),
    v_now
  )
  on conflict on constraint worker_heartbeats_pkey do update
     set org_id = excluded.org_id,
         status = excluded.status,
         active_workflow_id = excluded.active_workflow_id,
         last_seen_at = excluded.last_seen_at,
         last_error = excluded.last_error,
         metadata = excluded.metadata,
         updated_at = excluded.updated_at;

  return query
  select
    v_clean_worker,
    case when v_paused and p_status = 'idle' then 'paused' else p_status end,
    v_now,
    coalesce(v_paused, false),
    v_reason;
end;
$$;

create or replace function nexus.set_worker_pickup_paused(
  p_org_id text,
  p_paused boolean,
  p_actor_user_id text,
  p_reason text default null
)
returns table (
  org_id text,
  worker_pickup_paused boolean,
  pause_reason text,
  updated_by text,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_clean_org text := coalesce(nullif(trim(p_org_id), ''), 'mbanatao');
  v_clean_actor text := trim(coalesce(p_actor_user_id, ''));
  v_clean_reason text := left(nullif(trim(coalesce(p_reason, '')), ''), 240);
  v_now timestamptz := now();
begin
  if length(v_clean_actor) = 0 then
    raise exception 'actor_user_id_required' using errcode = '22023';
  end if;

  insert into nexus.runtime_controls (
    org_id,
    worker_pickup_paused,
    pause_reason,
    updated_by,
    updated_at
  )
  values (
    v_clean_org,
    coalesce(p_paused, true),
    case when coalesce(p_paused, true) then v_clean_reason else null end,
    v_clean_actor,
    v_now
  )
  on conflict on constraint runtime_controls_pkey do update
     set worker_pickup_paused = excluded.worker_pickup_paused,
         pause_reason = excluded.pause_reason,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at;

  return query
  select
    rc.org_id,
    rc.worker_pickup_paused,
    rc.pause_reason,
    rc.updated_by,
    rc.updated_at
  from nexus.runtime_controls rc
  where rc.org_id = v_clean_org;
end;
$$;

revoke all on function nexus.record_worker_heartbeat(text, text, text, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function nexus.record_worker_heartbeat(text, text, text, uuid, text, jsonb) to service_role;

revoke all on function nexus.set_worker_pickup_paused(text, boolean, text, text) from public, anon, authenticated;
grant execute on function nexus.set_worker_pickup_paused(text, boolean, text, text) to service_role;

commit;
