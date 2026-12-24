-- Nexus Phase 4b: Gemini 3.x-first routing chains + locked-down pg_cron worker tick trigger
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`.
-- Idempotent. Leave sql/002 through sql/011 untouched.
-- Security:
--   - nexus.trigger_worker_tick() is SECURITY DEFINER with set search_path = ''
--   - Reads nexus_cron_secret and nexus_vercel_bypass_secret from vault.decrypted_secrets
--   - Raises fixed error codes only (zero secret values in exceptions or responses)
--   - REVOKE ALL from public, anon, authenticated, service_role (only pg_cron as postgres runs it)
--   - Schedules pg_cron job 'nexus-worker-tick-5m' ONLY when BOTH Vault secrets exist.

begin;

-- 1. Update routing_chains for org_id = 'mbanatao' to Gemini 3.x-first chains.
update nexus.runtime_controls
   set routing_chains = '{
     "fast": [
       {"provider": "google_gemini", "model": "gemini-3.5-flash-lite"},
       {"provider": "openai", "model": "gpt-4o-mini"},
       {"provider": "anthropic", "model": "claude-sonnet-5-6"}
     ],
     "balanced": [
       {"provider": "google_gemini", "model": "gemini-3.8-flash"},
       {"provider": "openai", "model": "gpt-4.1"},
       {"provider": "anthropic", "model": "claude-sonnet-5-6"}
     ],
     "heavy": [
       {"provider": "google_gemini", "model": "gemini-3.8-flash"},
       {"provider": "openai", "model": "gpt-5.5"},
       {"provider": "anthropic", "model": "claude-opus-5-6"}
     ]
   }'::jsonb,
       updated_at = now()
 where org_id = 'mbanatao';

-- 2. Locked-down pg_net trigger invoked only by pg_cron (postgres role).
create or replace function nexus.trigger_worker_tick()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cron_secret text;
  v_bypass_secret text;
  v_request_id bigint;
begin
  select ds.decrypted_secret
    into v_cron_secret
    from vault.decrypted_secrets ds
   where ds.name = 'nexus_cron_secret'
   limit 1;

  if v_cron_secret is null or btrim(v_cron_secret) = '' then
    raise exception 'nexus_cron_secret_missing';
  end if;

  select ds.decrypted_secret
    into v_bypass_secret
    from vault.decrypted_secrets ds
   where ds.name = 'nexus_vercel_bypass_secret'
   limit 1;

  if v_bypass_secret is null or btrim(v_bypass_secret) = '' then
    raise exception 'nexus_vercel_bypass_secret_missing';
  end if;

  select net.http_post(
    url := 'https://nexus.sincera.chat/api/cron/worker-tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_cron_secret,
      'x-vercel-protection-bypass', v_bypass_secret
    ),
    body := '{"source":"pg_cron"}'::jsonb,
    timeout_milliseconds := 15000
  ) into v_request_id;

  return v_request_id;
end;
$$;

revoke all on function nexus.trigger_worker_tick() from public, anon, authenticated, service_role;

-- 3. Idempotently schedule 5-minute pg_cron tick ONLY when both Vault secrets exist.
do $$
declare
  v_job_id bigint;
  v_secret_count integer := 0;
begin
  for v_job_id in
    select j.jobid
      from cron.job j
     where j.jobname = 'nexus-worker-tick-5m'
  loop
    perform cron.unschedule(v_job_id);
  end loop;

  select count(*)::integer
    into v_secret_count
    from vault.secrets s
   where s.name in ('nexus_cron_secret', 'nexus_vercel_bypass_secret');

  if v_secret_count = 2 then
    perform cron.schedule(
      'nexus-worker-tick-5m',
      '*/5 * * * *',
      $cron$select nexus.trigger_worker_tick();$cron$
    );
  else
    raise notice 'pg_cron job deferred until Vault secrets nexus_cron_secret and nexus_vercel_bypass_secret are created';
  end if;
end;
$$;

commit;

notify pgrst, 'reload schema';
