-- Nexus Phase 4: Worker observability RPC (nexus.get_worker_health) + net schema hardening
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`.
-- Idempotent. Leave sql/002 through sql/010 untouched.
-- Conventions: SECURITY DEFINER, search_path = nexus, pg_temp, REVOKE from public/anon/authenticated,
-- GRANT EXECUTE to service_role only.

begin;

-- Harden pg_net schema & response/queue tables against anon/authenticated access (idempotent).
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'net') then
    revoke all on schema net from public, anon, authenticated;
  end if;
  if to_regclass('net._http_response') is not null then
    revoke all on table net._http_response from public, anon, authenticated;
  end if;
  if to_regclass('net.http_request_queue') is not null then
    revoke all on table net.http_request_queue from public, anon, authenticated;
  end if;
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    revoke all on schema cron from public, anon, authenticated;
  end if;
end;
$$;

create or replace function nexus.get_worker_health(
  p_org_id text default 'mbanatao'
)
returns jsonb
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_org text := coalesce(nullif(btrim(p_org_id), ''), 'mbanatao');
  v_now timestamptz := now();
  v_today date := (v_now at time zone 'UTC')::date;
  v_rc nexus.runtime_controls%rowtype;
  v_queue_depth integer := 0;
  v_active_workflows integer := 0;
  v_budget_paused_count integer := 0;
  v_active_leases integer := 0;
  v_expired_leases integer := 0;
  v_workers jsonb := '[]'::jsonb;
  v_today_spend numeric := 0;
  v_recent_cron_http_errors integer := 0;
begin
  select * into v_rc
    from nexus.runtime_controls rc
   where rc.org_id = v_org;

  select
    count(*) filter (where w.state = 'Authorized'),
    count(*) filter (where w.state in ('Running', 'Verifying')),
    count(*) filter (where w.state = 'Paused' and w.pause_kind = 'budget_cap'),
    count(*) filter (where w.lease_owner is not null and w.lease_expires_at > v_now),
    count(*) filter (where w.lease_owner is not null and w.lease_expires_at <= v_now)
  into
    v_queue_depth,
    v_active_workflows,
    v_budget_paused_count,
    v_active_leases,
    v_expired_leases
  from nexus.workflows w
  where w.org_id = v_org;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'worker_id', wh.worker_id,
        'status', wh.status,
        'last_seen_at', wh.last_seen_at,
        'active_workflow_id', wh.active_workflow_id,
        'last_error', wh.last_error,
        'age_seconds', greatest(0, floor(extract(epoch from (v_now - wh.last_seen_at)))::integer),
        'is_stale', (wh.last_seen_at < v_now - interval '15 minutes')
      )
      order by wh.last_seen_at desc
    ),
    '[]'::jsonb
  )
  into v_workers
  from nexus.worker_heartbeats wh
  where wh.org_id = v_org;

  select coalesce(sum(d.spend_usd), 0)
    into v_today_spend
    from nexus.daily_cost_rollups d
   where d.org_id = v_org
     and d.spend_date = v_today;

  if to_regclass('net._http_response') is not null then
    begin
      execute $q$
        select count(*)::integer
          from net._http_response
         where created >= now() - interval '1 hour'
           and (status_code >= 400 or error_msg is not null)
      $q$ into v_recent_cron_http_errors;
    exception when others then
      v_recent_cron_http_errors := 0;
    end;
  end if;

  return jsonb_build_object(
    'org_id', v_org,
    'checked_at', v_now,
    'worker_pickup_paused', coalesce(v_rc.worker_pickup_paused, false),
    'spend_paused', coalesce(v_rc.spend_paused, false),
    'spend_pause_reason', v_rc.spend_pause_reason,
    'queue_depth', v_queue_depth,
    'active_workflows', v_active_workflows,
    'budget_paused_count', v_budget_paused_count,
    'active_leases', v_active_leases,
    'expired_leases', v_expired_leases,
    'workers', v_workers,
    'today_spend_usd', v_today_spend,
    'max_daily_spend_usd', coalesce(v_rc.max_daily_spend_usd, 5.0),
    'spend_date_utc', v_today,
    'recent_cron_http_errors', coalesce(v_recent_cron_http_errors, 0)
  );
end;
$$;

revoke all on function nexus.get_worker_health(text) from public, anon, authenticated;
grant execute on function nexus.get_worker_health(text) to service_role;

commit;

notify pgrst, 'reload schema';
