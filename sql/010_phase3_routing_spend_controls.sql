-- Nexus Phase 3: Multi-AI routing, per-attempt AI call ledger, daily cost rollups,
-- hard spend caps with automatic budget-cap pausing, and owner spend controls.
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`.
-- Idempotent. Leave sql/002 through sql/009 untouched. Does NOT modify nexus.providers rows.
-- Conventions: FORCE RLS, no grants to public/anon/authenticated, service_role SELECT-only on
-- new tables + EXECUTE on SECURITY DEFINER RPCs, ON CONFLICT ON CONSTRAINT <table>_pkey.
-- Day boundary: "today" is the UTC calendar date, computed as (now() at time zone 'UTC')::date
-- in every RPC below.

begin;

-- 1. Spend & routing controls on the existing runtime_controls row (one per org).
alter table nexus.runtime_controls
  add column if not exists max_workflow_spend_usd numeric(12,6) not null default 1.000000,
  add column if not exists max_daily_spend_usd numeric(12,6) not null default 5.000000,
  add column if not exists max_step_retries integer not null default 3,
  add column if not exists routing_chains jsonb not null default '{
    "fast": [
      {"provider": "google_gemini", "model": "gemini-2.5-flash"},
      {"provider": "openai", "model": "gpt-4o-mini"},
      {"provider": "anthropic", "model": "claude-sonnet-5-6"}
    ],
    "balanced": [
      {"provider": "openai", "model": "gpt-4.1"},
      {"provider": "google_gemini", "model": "gemini-2.5-pro"},
      {"provider": "anthropic", "model": "claude-sonnet-5-6"}
    ],
    "heavy": [
      {"provider": "openai", "model": "gpt-5.5"},
      {"provider": "anthropic", "model": "claude-opus-5-6"},
      {"provider": "google_gemini", "model": "gemini-2.5-pro"}
    ]
  }'::jsonb,
  add column if not exists spend_paused boolean not null default false,
  add column if not exists spend_pause_reason text null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'runtime_controls_max_step_retries_check'
       and conrelid = 'nexus.runtime_controls'::regclass
  ) then
    alter table nexus.runtime_controls
      add constraint runtime_controls_max_step_retries_check
      check (max_step_retries between 1 and 10);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'runtime_controls_spend_caps_check'
       and conrelid = 'nexus.runtime_controls'::regclass
  ) then
    alter table nexus.runtime_controls
      add constraint runtime_controls_spend_caps_check
      check (max_workflow_spend_usd > 0 and max_daily_spend_usd > 0);
  end if;
end;
$$;

-- 2. Workflow cumulative AI spend + pause classification.
alter table nexus.workflows
  add column if not exists spend_usd numeric(12,6) not null default 0,
  add column if not exists pause_kind text null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'workflows_pause_kind_check'
       and conrelid = 'nexus.workflows'::regclass
  ) then
    alter table nexus.workflows
      add constraint workflows_pause_kind_check
      check (pause_kind is null or pause_kind in ('budget_cap', 'owner', 'system'));
  end if;
end;
$$;

-- 3. Per-attempt AI call ledger (audit ledger for routing, failover, tokens, cost).
create table if not exists nexus.ai_call_ledger (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  project_id uuid not null references nexus.projects(id) on delete cascade,
  workflow_id uuid not null references nexus.workflows(id) on delete cascade,
  step_id uuid null references nexus.workflow_steps(id) on delete set null,
  step_index integer not null check (step_index >= 0),
  attempt_no integer null,
  tier text not null check (tier in ('fast', 'balanced', 'heavy')),
  provider_key text null check (provider_key is null or provider_key in ('google_gemini', 'openai', 'anthropic')),
  model_id text null,
  status text not null check (status in (
    'ok', 'http_429', 'http_5xx', 'http_4xx', 'timeout', 'network',
    'skipped_missing_key', 'blocked_budget', 'retry_cap_exceeded'
  )),
  http_status integer null,
  latency_ms integer null,
  failover_reason text null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  estimated boolean not null default false,
  cost_usd numeric(12,6) not null default 0,
  worker_id text null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Only real provider attempts carry attempt_no; skip/blocked markers keep attempt_no NULL,
-- so repeated markers never collide. NULLs are distinct in a unique constraint anyway.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'ai_call_ledger_attempt_key'
       and conrelid = 'nexus.ai_call_ledger'::regclass
  ) then
    alter table nexus.ai_call_ledger
      add constraint ai_call_ledger_attempt_key unique (workflow_id, step_index, attempt_no);
  end if;
end;
$$;

create index if not exists idx_nexus_ai_call_ledger_wf
  on nexus.ai_call_ledger (workflow_id, step_index, created_at desc);
create index if not exists idx_nexus_ai_call_ledger_org_created
  on nexus.ai_call_ledger (org_id, created_at desc);

-- 4. Daily cost rollups (UTC day, per provider).
create table if not exists nexus.daily_cost_rollups (
  org_id text not null,
  spend_date date not null,
  provider_key text not null check (provider_key in ('google_gemini', 'openai', 'anthropic')),
  spend_usd numeric(14,6) not null default 0,
  input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  call_count integer not null default 0,
  updated_at timestamptz not null default now(),
  constraint daily_cost_rollups_pkey primary key (org_id, spend_date, provider_key)
);

alter table nexus.ai_call_ledger enable row level security;
alter table nexus.ai_call_ledger force row level security;
alter table nexus.daily_cost_rollups enable row level security;
alter table nexus.daily_cost_rollups force row level security;

revoke all on table nexus.ai_call_ledger from public, anon, authenticated;
revoke all on table nexus.daily_cost_rollups from public, anon, authenticated;
grant select on table nexus.ai_call_ledger to service_role;
grant select on table nexus.daily_cost_rollups to service_role;

insert into nexus.runtime_controls (org_id, worker_pickup_paused, updated_at)
values ('mbanatao', false, now())
on conflict on constraint runtime_controls_pkey do nothing;

-- 5. Owner MFA gate shared by Phase 3 owner mutations: verified flag AND strict AAL2 AMR.
create or replace function nexus.phase3_owner_mfa_ok(
  p_mfa_verified boolean,
  p_mfa_amr text[]
)
returns boolean
language sql
immutable
set search_path = nexus, pg_temp
as $$
  select coalesce(p_mfa_verified, false)
     and exists (
       select 1
         from unnest(coalesce(p_mfa_amr, array[]::text[])) as m
        where lower(btrim(m)) in ('totp', 'webauthn', 'mfa/totp')
     );
$$;

revoke all on function nexus.phase3_owner_mfa_ok(boolean, text[]) from public, anon, authenticated;
grant execute on function nexus.phase3_owner_mfa_ok(boolean, text[]) to service_role;

-- 6. Pre-dispatch budget reservation. Serializes concurrent workers on the org controls row.
create or replace function nexus.reserve_ai_call_budget(
  p_workflow_id uuid,
  p_worker_id text,
  p_step_index integer,
  p_tier text,
  p_estimated_cost numeric default 0
)
returns jsonb
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_clean_worker text := btrim(coalesce(p_worker_id, ''));
  v_tier text := lower(btrim(coalesce(p_tier, '')));
  v_est numeric := greatest(coalesce(p_estimated_cost, 0), 0);
  v_wf nexus.workflows%rowtype;
  v_rc nexus.runtime_controls%rowtype;
  v_today date := (now() at time zone 'UTC')::date;
  v_daily numeric := 0;
  v_attempts integer := 0;
  v_reason text := null;
  v_message text := null;
begin
  if p_workflow_id is null or v_clean_worker = '' or p_step_index is null or p_step_index < 0 then
    raise exception 'INVALID_RESERVE_INPUT: workflow_id, worker_id and non-negative step_index are required'
      using errcode = '22023';
  end if;
  if v_tier not in ('fast', 'balanced', 'heavy') then
    raise exception 'INVALID_TIER: tier must be fast, balanced, or heavy' using errcode = '22023';
  end if;

  select * into v_wf from nexus.workflows w where w.id = p_workflow_id;
  if not found then
    raise exception 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id using errcode = 'P0002';
  end if;

  insert into nexus.runtime_controls (org_id, worker_pickup_paused, updated_at)
  values (v_wf.org_id, false, now())
  on conflict on constraint runtime_controls_pkey do nothing;

  -- Lock order is always runtime_controls -> workflows.
  select * into v_rc from nexus.runtime_controls rc where rc.org_id = v_wf.org_id for update;
  select * into v_wf from nexus.workflows w where w.id = p_workflow_id for update;

  if v_wf.state <> 'Running' or v_wf.lease_owner is distinct from v_clean_worker
     or v_wf.lease_expires_at is null or v_wf.lease_expires_at < now() then
    return jsonb_build_object('allowed', false, 'reason', 'lease_lost', 'workflow_state', v_wf.state);
  end if;

  select coalesce(sum(d.spend_usd), 0) into v_daily
    from nexus.daily_cost_rollups d
   where d.org_id = v_wf.org_id and d.spend_date = v_today;

  select count(*)::integer into v_attempts
    from nexus.ai_call_ledger l
   where l.workflow_id = v_wf.id
     and l.step_index = p_step_index
     and l.attempt_no is not null;

  if v_rc.worker_pickup_paused then
    v_reason := 'worker_pickup_paused';
  elsif v_rc.spend_paused then
    v_reason := 'spend_paused';
  elsif v_wf.spend_usd >= v_rc.max_workflow_spend_usd
     or v_wf.spend_usd + v_est > v_rc.max_workflow_spend_usd then
    v_reason := 'budget_cap_workflow';
  elsif v_daily >= v_rc.max_daily_spend_usd
     or v_daily + v_est > v_rc.max_daily_spend_usd then
    v_reason := 'budget_cap_daily';
  elsif v_attempts >= v_rc.max_step_retries then
    v_reason := 'retry_cap_exceeded';
  end if;

  if v_reason in ('budget_cap_workflow', 'budget_cap_daily') then
    v_message := format(
      'Budget cap hit before AI call: workflow spend $%s / cap $%s; daily spend (UTC %s) $%s / cap $%s. Workflow %s paused.',
      v_wf.spend_usd, v_rc.max_workflow_spend_usd, v_today, v_daily, v_rc.max_daily_spend_usd, v_wf.id
    );
    update nexus.workflows w
       set state = 'Paused',
           pause_kind = 'budget_cap',
           lease_owner = null,
           lease_expires_at = null,
           last_error_code = v_reason,
           last_error_message = left(v_message, 500),
           updated_at = now()
     where w.id = v_wf.id;

    insert into nexus.ai_call_ledger (
      org_id, project_id, workflow_id, step_index, attempt_no, tier, status, worker_id, detail
    ) values (
      v_wf.org_id, v_wf.project_id, v_wf.id, p_step_index, null, v_tier, 'blocked_budget', v_clean_worker,
      jsonb_build_object(
        'phase', 'pre_call', 'reason', v_reason,
        'workflow_spend_usd', v_wf.spend_usd, 'max_workflow_spend_usd', v_rc.max_workflow_spend_usd,
        'daily_spend_usd', v_daily, 'max_daily_spend_usd', v_rc.max_daily_spend_usd,
        'spend_date_utc', v_today, 'paused_workflow_id', v_wf.id
      )
    );
  elsif v_reason = 'retry_cap_exceeded' then
    insert into nexus.ai_call_ledger (
      org_id, project_id, workflow_id, step_index, attempt_no, tier, status, worker_id, detail
    ) values (
      v_wf.org_id, v_wf.project_id, v_wf.id, p_step_index, null, v_tier, 'retry_cap_exceeded', v_clean_worker,
      jsonb_build_object('attempts_used', v_attempts, 'max_step_retries', v_rc.max_step_retries)
    );
  end if;

  return jsonb_build_object(
    'allowed', v_reason is null,
    'reason', v_reason,
    'workflow_id', v_wf.id,
    'workflow_state', case when v_reason in ('budget_cap_workflow', 'budget_cap_daily') then 'Paused' else v_wf.state end,
    'budget_paused', coalesce(v_reason in ('budget_cap_workflow', 'budget_cap_daily'), false),
    'next_attempt_no', v_attempts + 1,
    'attempts_used', v_attempts,
    'max_step_retries', v_rc.max_step_retries,
    'routing_chains', v_rc.routing_chains,
    'workflow_spend_usd', v_wf.spend_usd,
    'daily_spend_usd', v_daily,
    'max_workflow_spend_usd', v_rc.max_workflow_spend_usd,
    'max_daily_spend_usd', v_rc.max_daily_spend_usd,
    'spend_date_utc', v_today
  );
end;
$$;

-- 7. Post-attempt settlement: ledger + spend + rollups + step cost, then cap re-check.
create or replace function nexus.settle_ai_call(
  p_workflow_id uuid,
  p_worker_id text,
  p_step_index integer,
  p_tier text,
  p_provider_key text,
  p_model_id text,
  p_status text,
  p_http_status integer default null,
  p_latency_ms integer default null,
  p_failover_reason text default null,
  p_input_tokens integer default 0,
  p_output_tokens integer default 0,
  p_estimated boolean default false,
  p_cost_usd numeric default 0,
  p_step_key text default null,
  p_detail jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_clean_worker text := btrim(coalesce(p_worker_id, ''));
  v_tier text := lower(btrim(coalesce(p_tier, '')));
  v_provider text := lower(btrim(coalesce(p_provider_key, '')));
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_wf nexus.workflows%rowtype;
  v_rc nexus.runtime_controls%rowtype;
  v_today date := (now() at time zone 'UTC')::date;
  v_daily numeric := 0;
  v_attempt_no integer := null;
  v_cost numeric := 0;
  v_in integer := greatest(coalesce(p_input_tokens, 0), 0);
  v_out integer := greatest(coalesce(p_output_tokens, 0), 0);
  v_ledger_id uuid;
  v_step_id uuid;
  v_reason text := null;
  v_message text;
  v_new_spend numeric;
begin
  if p_workflow_id is null or v_clean_worker = '' or p_step_index is null or p_step_index < 0 then
    raise exception 'INVALID_SETTLE_INPUT: workflow_id, worker_id and non-negative step_index are required'
      using errcode = '22023';
  end if;
  if v_tier not in ('fast', 'balanced', 'heavy') then
    raise exception 'INVALID_TIER: tier must be fast, balanced, or heavy' using errcode = '22023';
  end if;
  if v_provider not in ('google_gemini', 'openai', 'anthropic') then
    raise exception 'INVALID_PROVIDER: %', v_provider using errcode = '22023';
  end if;
  if v_status not in ('ok', 'http_429', 'http_5xx', 'http_4xx', 'timeout', 'network', 'skipped_missing_key') then
    raise exception 'INVALID_CALL_STATUS: %', v_status using errcode = '22023';
  end if;

  select * into v_wf from nexus.workflows w where w.id = p_workflow_id;
  if not found then
    raise exception 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id using errcode = 'P0002';
  end if;

  select * into v_rc from nexus.runtime_controls rc where rc.org_id = v_wf.org_id for update;
  select * into v_wf from nexus.workflows w where w.id = p_workflow_id for update;

  -- Settlement records a call that was already dispatched under this worker's lease.
  -- Accept it while the lease is held, or if the owner paused/cancelled mid-call (cost is still real).
  if not (
    (v_wf.lease_owner is not distinct from v_clean_worker and v_wf.state = 'Running')
    or v_wf.state in ('Paused', 'Cancelled')
  ) then
    raise exception 'LEASE_LOST: worker % cannot settle AI call on workflow % (state %)', v_clean_worker, p_workflow_id, v_wf.state
      using errcode = '42501';
  end if;

  if v_status <> 'skipped_missing_key' then
    select coalesce(max(l.attempt_no), 0) + 1 into v_attempt_no
      from nexus.ai_call_ledger l
     where l.workflow_id = v_wf.id and l.step_index = p_step_index and l.attempt_no is not null;
  end if;

  if v_status = 'ok' then
    v_cost := greatest(coalesce(p_cost_usd, 0), 0);
  end if;

  select ws.id into v_step_id
    from nexus.workflow_steps ws
   where ws.workflow_id = v_wf.id and ws.step_index = p_step_index;

  insert into nexus.ai_call_ledger (
    org_id, project_id, workflow_id, step_id, step_index, attempt_no, tier,
    provider_key, model_id, status, http_status, latency_ms, failover_reason,
    input_tokens, output_tokens, estimated, cost_usd, worker_id, detail
  ) values (
    v_wf.org_id, v_wf.project_id, v_wf.id, v_step_id, p_step_index, v_attempt_no, v_tier,
    v_provider, nullif(btrim(coalesce(p_model_id, '')), ''), v_status, p_http_status, p_latency_ms,
    nullif(btrim(coalesce(p_failover_reason, '')), ''),
    case when v_status = 'ok' then v_in else 0 end,
    case when v_status = 'ok' then v_out else 0 end,
    coalesce(p_estimated, false), v_cost, v_clean_worker,
    coalesce(p_detail, '{}'::jsonb) || jsonb_build_object('step_key', nullif(btrim(coalesce(p_step_key, '')), ''))
  )
  returning id into v_ledger_id;

  v_new_spend := v_wf.spend_usd;

  if v_status = 'ok' then
    update nexus.workflows w
       set spend_usd = w.spend_usd + v_cost,
           updated_at = now()
     where w.id = v_wf.id
    returning w.spend_usd into v_new_spend;

    insert into nexus.daily_cost_rollups as dcr (
      org_id, spend_date, provider_key, spend_usd, input_tokens, output_tokens, call_count, updated_at
    ) values (
      v_wf.org_id, v_today, v_provider, v_cost, v_in, v_out, 1, now()
    )
    on conflict on constraint daily_cost_rollups_pkey do update
       set spend_usd = dcr.spend_usd + excluded.spend_usd,
           input_tokens = dcr.input_tokens + excluded.input_tokens,
           output_tokens = dcr.output_tokens + excluded.output_tokens,
           call_count = dcr.call_count + 1,
           updated_at = now();

    update nexus.workflow_steps ws
       set cost_usd = ws.cost_usd + v_cost,
           provider_model_used = v_provider || ':' || coalesce(nullif(btrim(coalesce(p_model_id, '')), ''), 'unknown')
     where ws.workflow_id = v_wf.id and ws.step_index = p_step_index;
  end if;

  select coalesce(sum(d.spend_usd), 0) into v_daily
    from nexus.daily_cost_rollups d
   where d.org_id = v_wf.org_id and d.spend_date = v_today;

  if v_status = 'ok' and v_wf.state = 'Running' then
    if v_new_spend >= v_rc.max_workflow_spend_usd then
      v_reason := 'budget_cap_workflow';
    elsif v_daily >= v_rc.max_daily_spend_usd then
      v_reason := 'budget_cap_daily';
    end if;
  end if;

  if v_reason is not null then
    v_message := format(
      'Budget cap reached after AI call: workflow spend $%s / cap $%s; daily spend (UTC %s) $%s / cap $%s. Workflow %s paused.',
      v_new_spend, v_rc.max_workflow_spend_usd, v_today, v_daily, v_rc.max_daily_spend_usd, v_wf.id
    );
    update nexus.workflows w
       set state = 'Paused',
           pause_kind = 'budget_cap',
           lease_owner = null,
           lease_expires_at = null,
           last_error_code = v_reason,
           last_error_message = left(v_message, 500),
           updated_at = now()
     where w.id = v_wf.id;

    insert into nexus.ai_call_ledger (
      org_id, project_id, workflow_id, step_index, attempt_no, tier, status, worker_id, detail
    ) values (
      v_wf.org_id, v_wf.project_id, v_wf.id, p_step_index, null, v_tier, 'blocked_budget', v_clean_worker,
      jsonb_build_object(
        'phase', 'post_call', 'reason', v_reason,
        'workflow_spend_usd', v_new_spend, 'max_workflow_spend_usd', v_rc.max_workflow_spend_usd,
        'daily_spend_usd', v_daily, 'max_daily_spend_usd', v_rc.max_daily_spend_usd,
        'spend_date_utc', v_today, 'paused_workflow_id', v_wf.id, 'settled_ledger_id', v_ledger_id
      )
    );
  end if;

  return jsonb_build_object(
    'ledger_id', v_ledger_id,
    'attempt_no', v_attempt_no,
    'status', v_status,
    'cost_usd', v_cost,
    'workflow_spend_usd', v_new_spend,
    'daily_spend_usd', v_daily,
    'budget_paused', v_reason is not null,
    'reason', v_reason,
    'workflow_state', case when v_reason is not null then 'Paused' else v_wf.state end,
    'spend_date_utc', v_today
  );
end;
$$;

-- 8. Dashboard readback.
create or replace function nexus.get_spend_routing_overview(
  p_org_id text default 'mbanatao'
)
returns jsonb
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_org text := coalesce(nullif(btrim(p_org_id), ''), 'mbanatao');
  v_rc nexus.runtime_controls%rowtype;
  v_today date := (now() at time zone 'UTC')::date;
  v_total numeric := 0;
  v_by_provider jsonb;
  v_recent jsonb;
  v_paused jsonb;
begin
  select * into v_rc from nexus.runtime_controls rc where rc.org_id = v_org;

  select coalesce(sum(d.spend_usd), 0) into v_total
    from nexus.daily_cost_rollups d
   where d.org_id = v_org and d.spend_date = v_today;

  select coalesce(jsonb_object_agg(p.provider_key, jsonb_build_object(
           'spend_usd', coalesce(d.spend_usd, 0),
           'input_tokens', coalesce(d.input_tokens, 0),
           'output_tokens', coalesce(d.output_tokens, 0),
           'call_count', coalesce(d.call_count, 0)
         )), '{}'::jsonb)
    into v_by_provider
    from (values ('google_gemini'), ('openai'), ('anthropic')) as p(provider_key)
    left join nexus.daily_cost_rollups d
      on d.org_id = v_org and d.spend_date = v_today and d.provider_key = p.provider_key;

  select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc), '[]'::jsonb)
    into v_recent
    from (
      select l.id, l.created_at, l.workflow_id, l.step_index, l.attempt_no, l.tier,
             l.provider_key, l.model_id, l.status, l.http_status, l.latency_ms,
             l.failover_reason, l.cost_usd, l.detail
        from nexus.ai_call_ledger l
       where l.org_id = v_org
         and (l.status <> 'ok' or l.failover_reason is not null)
       order by l.created_at desc
       limit 20
    ) r;

  select coalesce(jsonb_agg(to_jsonb(x) order by x.updated_at desc), '[]'::jsonb)
    into v_paused
    from (
      select w.id as workflow_id, w.title, w.state, w.pause_kind, w.spend_usd,
             w.last_error_code, w.last_error_message, w.updated_at
        from nexus.workflows w
       where w.org_id = v_org and w.state = 'Paused' and w.pause_kind = 'budget_cap'
    ) x;

  return jsonb_build_object(
    'org_id', v_org,
    'spend_date_utc', v_today,
    'controls', jsonb_build_object(
      'max_workflow_spend_usd', coalesce(v_rc.max_workflow_spend_usd, 1.0),
      'max_daily_spend_usd', coalesce(v_rc.max_daily_spend_usd, 5.0),
      'max_step_retries', coalesce(v_rc.max_step_retries, 3),
      'routing_chains', v_rc.routing_chains,
      'worker_pickup_paused', coalesce(v_rc.worker_pickup_paused, false),
      'spend_paused', coalesce(v_rc.spend_paused, false),
      'spend_pause_reason', v_rc.spend_pause_reason,
      'updated_by', v_rc.updated_by,
      'updated_at', v_rc.updated_at
    ),
    'today_spend_usd', v_total,
    'by_provider', v_by_provider,
    'recent_events', v_recent,
    'budget_paused_workflows', v_paused
  );
end;
$$;

-- 9. Owner update of caps, retries, chains. Requires strict AAL2 MFA.
create or replace function nexus.update_spend_routing_controls(
  p_org_id text,
  p_actor_user_id text,
  p_max_workflow_spend_usd numeric,
  p_max_daily_spend_usd numeric,
  p_max_step_retries integer,
  p_routing_chains jsonb,
  p_mfa_verified boolean default false,
  p_mfa_amr text[] default array[]::text[]
)
returns jsonb
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_org text := coalesce(nullif(btrim(p_org_id), ''), 'mbanatao');
  v_actor text := btrim(coalesce(p_actor_user_id, ''));
  v_tier text;
  v_chain jsonb;
  v_entry jsonb;
begin
  if not nexus.phase3_owner_mfa_ok(p_mfa_verified, p_mfa_amr) then
    raise exception 'MFA_REQUIRED: updating spend and routing controls requires verified AAL2 MFA (TOTP/WebAuthn)'
      using errcode = '42501';
  end if;
  if v_actor = '' then
    raise exception 'actor_user_id_required' using errcode = '22023';
  end if;
  if p_max_workflow_spend_usd is null or p_max_workflow_spend_usd <= 0 or p_max_workflow_spend_usd > 10000
     or p_max_daily_spend_usd is null or p_max_daily_spend_usd <= 0 or p_max_daily_spend_usd > 100000 then
    raise exception 'INVALID_SPEND_CAP: caps must be > 0 (workflow <= 10000, daily <= 100000)' using errcode = '22023';
  end if;
  if p_max_step_retries is null or p_max_step_retries < 1 or p_max_step_retries > 10 then
    raise exception 'INVALID_MAX_STEP_RETRIES: must be between 1 and 10' using errcode = '22023';
  end if;

  if p_routing_chains is not null then
    if jsonb_typeof(p_routing_chains) <> 'object' then
      raise exception 'INVALID_ROUTING_CHAINS: must be a JSON object' using errcode = '22023';
    end if;
    foreach v_tier in array array['fast', 'balanced', 'heavy'] loop
      v_chain := p_routing_chains -> v_tier;
      if v_chain is null or jsonb_typeof(v_chain) <> 'array'
         or jsonb_array_length(v_chain) < 1 or jsonb_array_length(v_chain) > 6 then
        raise exception 'INVALID_ROUTING_CHAINS: tier % must be an array of 1..6 entries', v_tier using errcode = '22023';
      end if;
      for v_entry in select * from jsonb_array_elements(v_chain) loop
        if jsonb_typeof(v_entry) <> 'object'
           or coalesce(v_entry ->> 'provider', '') not in ('google_gemini', 'openai', 'anthropic')
           or coalesce(v_entry ->> 'model', '') !~ '^[A-Za-z0-9._:-]{1,80}$' then
          raise exception 'INVALID_ROUTING_CHAINS: tier % has an invalid provider/model entry', v_tier using errcode = '22023';
        end if;
      end loop;
    end loop;
  end if;

  insert into nexus.runtime_controls as rc (
    org_id, max_workflow_spend_usd, max_daily_spend_usd, max_step_retries, routing_chains, updated_by, updated_at
  ) values (
    v_org, p_max_workflow_spend_usd, p_max_daily_spend_usd, p_max_step_retries,
    coalesce(p_routing_chains, '{
    "fast": [
      {"provider": "google_gemini", "model": "gemini-2.5-flash"},
      {"provider": "openai", "model": "gpt-4o-mini"},
      {"provider": "anthropic", "model": "claude-sonnet-5-6"}
    ],
    "balanced": [
      {"provider": "openai", "model": "gpt-4.1"},
      {"provider": "google_gemini", "model": "gemini-2.5-pro"},
      {"provider": "anthropic", "model": "claude-sonnet-5-6"}
    ],
    "heavy": [
      {"provider": "openai", "model": "gpt-5.5"},
      {"provider": "anthropic", "model": "claude-opus-5-6"},
      {"provider": "google_gemini", "model": "gemini-2.5-pro"}
    ]
  }'::jsonb),
    v_actor, now()
  )
  on conflict on constraint runtime_controls_pkey do update
     set max_workflow_spend_usd = excluded.max_workflow_spend_usd,
         max_daily_spend_usd = excluded.max_daily_spend_usd,
         max_step_retries = excluded.max_step_retries,
         routing_chains = case when p_routing_chains is null then rc.routing_chains else excluded.routing_chains end,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at;

  return nexus.get_spend_routing_overview(v_org);
end;
$$;

-- 10. Owner resume of a budget-cap paused workflow. Requires strict AAL2 MFA.
create or replace function nexus.owner_resume_budget_paused_workflow(
  p_workflow_id uuid,
  p_actor_user_id text,
  p_mfa_verified boolean default false,
  p_mfa_amr text[] default array[]::text[]
)
returns jsonb
language plpgsql
security definer
set search_path = nexus, pg_temp
as $$
declare
  v_actor text := btrim(coalesce(p_actor_user_id, ''));
  v_wf nexus.workflows%rowtype;
  v_rc nexus.runtime_controls%rowtype;
  v_today date := (now() at time zone 'UTC')::date;
  v_daily numeric := 0;
begin
  if not nexus.phase3_owner_mfa_ok(p_mfa_verified, p_mfa_amr) then
    raise exception 'MFA_REQUIRED: resuming a budget-paused workflow requires verified AAL2 MFA (TOTP/WebAuthn)'
      using errcode = '42501';
  end if;
  if p_workflow_id is null or v_actor = '' then
    raise exception 'INVALID_INPUT: workflow_id and actor_user_id are required' using errcode = '22023';
  end if;

  select * into v_wf from nexus.workflows w where w.id = p_workflow_id;
  if not found then
    raise exception 'WORKFLOW_NOT_FOUND: workflow % does not exist', p_workflow_id using errcode = 'P0002';
  end if;

  select * into v_rc from nexus.runtime_controls rc where rc.org_id = v_wf.org_id for update;
  select * into v_wf from nexus.workflows w where w.id = p_workflow_id for update;

  if v_wf.state <> 'Paused' or v_wf.pause_kind is distinct from 'budget_cap' then
    raise exception 'NOT_BUDGET_PAUSED: workflow % is % (pause_kind %)', v_wf.id, v_wf.state, coalesce(v_wf.pause_kind, 'null')
      using errcode = '55000';
  end if;

  if not exists (
    select 1 from nexus.execution_plans ep
     where ep.workflow_id = v_wf.id and ep.status = 'approved' and ep.plan_hash = v_wf.current_plan_hash
  ) then
    raise exception 'APPROVAL_REQUIRED: cannot resume workflow % without an approved plan matching current_plan_hash', v_wf.id
      using errcode = '42501';
  end if;

  select coalesce(sum(d.spend_usd), 0) into v_daily
    from nexus.daily_cost_rollups d
   where d.org_id = v_wf.org_id and d.spend_date = v_today;

  if v_wf.spend_usd >= v_rc.max_workflow_spend_usd then
    raise exception 'BUDGET_STILL_EXCEEDED: workflow spend $% has reached cap $%; raise max_workflow_spend_usd first',
      v_wf.spend_usd, v_rc.max_workflow_spend_usd using errcode = '55000';
  end if;
  if v_daily >= v_rc.max_daily_spend_usd then
    raise exception 'BUDGET_STILL_EXCEEDED: daily spend $% (UTC %) has reached cap $%; raise max_daily_spend_usd first',
      v_daily, v_today, v_rc.max_daily_spend_usd using errcode = '55000';
  end if;

  update nexus.workflows w
     set state = 'Authorized',
         pause_kind = null,
         lease_owner = null,
         lease_expires_at = null,
         last_error_code = null,
         last_error_message = null,
         updated_at = now()
   where w.id = v_wf.id;

  return jsonb_build_object(
    'workflow_id', v_wf.id, 'previous_state', v_wf.state, 'state', 'Authorized',
    'actor_user_id', v_actor, 'workflow_spend_usd', v_wf.spend_usd, 'daily_spend_usd', v_daily
  );
end;
$$;

-- 11. Audit timeline: keep existing 4 sources and add ai_call_ledger events.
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

  union all

  select
    l.created_at as occurred_at,
    'ai_call_ledger'::text as source_table,
    l.id as record_id,
    ('ai_call_' || l.status) as event_label,
    coalesce(l.provider_key || ':' || coalesce(l.model_id, 'unknown'), l.worker_id) as actor,
    jsonb_build_object(
      'step_index', l.step_index,
      'attempt_no', l.attempt_no,
      'tier', l.tier,
      'provider_key', l.provider_key,
      'model_id', l.model_id,
      'status', l.status,
      'http_status', l.http_status,
      'latency_ms', l.latency_ms,
      'failover_reason', l.failover_reason,
      'input_tokens', l.input_tokens,
      'output_tokens', l.output_tokens,
      'estimated', l.estimated,
      'cost_usd', l.cost_usd,
      'detail', l.detail
    ) as detail
  from nexus.ai_call_ledger l
  where l.workflow_id = p_workflow_id

  order by occurred_at desc nulls last, record_id desc;
$$;

revoke all on function nexus.reserve_ai_call_budget(uuid, text, integer, text, numeric) from public, anon, authenticated;
grant execute on function nexus.reserve_ai_call_budget(uuid, text, integer, text, numeric) to service_role;

revoke all on function nexus.settle_ai_call(uuid, text, integer, text, text, text, text, integer, integer, text, integer, integer, boolean, numeric, text, jsonb) from public, anon, authenticated;
grant execute on function nexus.settle_ai_call(uuid, text, integer, text, text, text, text, integer, integer, text, integer, integer, boolean, numeric, text, jsonb) to service_role;

revoke all on function nexus.get_spend_routing_overview(text) from public, anon, authenticated;
grant execute on function nexus.get_spend_routing_overview(text) to service_role;

revoke all on function nexus.update_spend_routing_controls(text, text, numeric, numeric, integer, jsonb, boolean, text[]) from public, anon, authenticated;
grant execute on function nexus.update_spend_routing_controls(text, text, numeric, numeric, integer, jsonb, boolean, text[]) to service_role;

revoke all on function nexus.owner_resume_budget_paused_workflow(uuid, text, boolean, text[]) from public, anon, authenticated;
grant execute on function nexus.owner_resume_budget_paused_workflow(uuid, text, boolean, text[]) to service_role;

revoke all on function nexus.list_audit_timeline(uuid) from public, anon, authenticated;
grant execute on function nexus.list_audit_timeline(uuid) to service_role;

commit;

notify pgrst, 'reload schema';
