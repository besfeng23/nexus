-- Nexus Slice v12-v13: Worker heartbeats, global kill switch, and expired lease recovery
-- Leave sql/002 through sql/007 untouched.

begin;

create table if not exists nexus.worker_heartbeats (
  worker_id text primary key,
  org_id text not null default 'mbanatao',
  status text not null check (status in ('idle', 'busy', 'paused', 'error')),
  active_workflow_id uuid null references nexus.workflows(id) on delete set null,
  last_seen_at timestamptz not null default now(),
  last_error text null,
  metadata jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists nexus.runtime_controls (
  org_id text primary key,
  worker_pickup_paused boolean not null default false,
  pause_reason text null,
  updated_by text null,
  updated_at timestamptz not null default now()
);

alter table nexus.worker_heartbeats enable row level security;
alter table nexus.worker_heartbeats force row level security;

alter table nexus.runtime_controls enable row level security;
alter table nexus.runtime_controls force row level security;

revoke all on table nexus.worker_heartbeats from public, anon, authenticated;
revoke all on table nexus.runtime_controls from public, anon, authenticated;

grant select, insert, update, delete on table nexus.worker_heartbeats to service_role;
grant select, insert, update, delete on table nexus.runtime_controls to service_role;

insert into nexus.runtime_controls (org_id, worker_pickup_paused, pause_reason, updated_by, updated_at)
values ('mbanatao', false, null, 'system:migration-008', now())
on conflict (org_id) do nothing;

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
  on conflict (org_id) do nothing;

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
  on conflict (worker_id) do update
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
  on conflict (org_id) do update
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

create or replace function nexus.get_worker_fleet_status(
  p_org_id text default 'mbanatao'
)
returns table (
  org_id text,
  worker_pickup_paused boolean,
  pause_reason text,
  control_updated_by text,
  control_updated_at timestamptz,
  workers jsonb
)
language sql
security definer
set search_path = nexus, pg_temp
as $$
  with ctrl as (
    select
      rc.org_id,
      rc.worker_pickup_paused,
      rc.pause_reason,
      rc.updated_by,
      rc.updated_at
    from nexus.runtime_controls rc
    where rc.org_id = coalesce(nullif(trim(p_org_id), ''), 'mbanatao')
  ),
  fleet as (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'worker_id', wh.worker_id,
          'status', wh.status,
          'active_workflow_id', wh.active_workflow_id,
          'last_seen_at', wh.last_seen_at,
          'last_error', wh.last_error,
          'metadata', wh.metadata
        )
        order by wh.last_seen_at desc, wh.worker_id asc
      ),
      '[]'::jsonb
    ) as workers_json
    from nexus.worker_heartbeats wh
    where wh.org_id = coalesce(nullif(trim(p_org_id), ''), 'mbanatao')
  )
  select
    coalesce(c.org_id, coalesce(nullif(trim(p_org_id), ''), 'mbanatao')) as org_id,
    coalesce(c.worker_pickup_paused, false) as worker_pickup_paused,
    c.pause_reason as pause_reason,
    c.updated_by as control_updated_by,
    c.updated_at as control_updated_at,
    f.workers_json as workers
  from fleet f
  left join ctrl c on true;
$$;

create or replace function nexus.recover_expired_leases(
  p_org_id text default 'mbanatao',
  p_limit integer default 25
)
returns table (
  recovered_workflow_id uuid,
  new_state text,
  new_attempt_count integer,
  max_attempts integer
)
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_clean_org text := coalesce(nullif(trim(p_org_id), ''), 'mbanatao');
  v_limit integer := greatest(1, least(coalesce(p_limit, 25), 100));
  v_row record;
  v_next_attempt integer;
  v_max_attempts integer;
  v_next_state text;
begin
  for v_row in
    select w.id, w.attempt_count, w.max_attempts
      from nexus.workflows w
     where w.org_id = v_clean_org
       and w.state = 'Running'
       and w.lease_expires_at is not null
       and w.lease_expires_at <= now()
     order by w.lease_expires_at asc
     limit v_limit
     for update skip locked
  loop
    v_next_attempt := coalesce(v_row.attempt_count, 0) + 1;
    v_max_attempts := greatest(1, coalesce(v_row.max_attempts, 3));
    v_next_state := case when v_next_attempt >= v_max_attempts then 'Escalated' else 'Authorized' end;

    update nexus.workflows w
       set state = v_next_state,
           attempt_count = v_next_attempt,
           lease_owner = null,
           lease_expires_at = null,
           last_error_code = 'lease_expired',
           last_error_message = 'Worker lease expired before completion; recovered automatically.',
           updated_at = now()
     where w.id = v_row.id;

    recovered_workflow_id := v_row.id;
    new_state := v_next_state;
    new_attempt_count := v_next_attempt;
    max_attempts := v_max_attempts;
    return next;
  end loop;
end;
$$;

revoke all on function nexus.record_worker_heartbeat(text, text, text, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function nexus.record_worker_heartbeat(text, text, text, uuid, text, jsonb) to service_role;

revoke all on function nexus.set_worker_pickup_paused(text, boolean, text, text) from public, anon, authenticated;
grant execute on function nexus.set_worker_pickup_paused(text, boolean, text, text) to service_role;

revoke all on function nexus.get_worker_fleet_status(text) from public, anon, authenticated;
grant execute on function nexus.get_worker_fleet_status(text) to service_role;

revoke all on function nexus.recover_expired_leases(text, integer) from public, anon, authenticated;
grant execute on function nexus.recover_expired_leases(text, integer) to service_role;

commit;
