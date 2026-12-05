-- V1+ runner dispatch: pg_net timeout 5 s -> 65 s.
-- A tick runs up to ~35-60 s, so every dispatch was recorded in net._http_response as a timeout error
-- (status_code NULL) although Vercel finished the tick. Harmless, but it hides real HTTP failures.
-- Function body only: no table, data, grant or schedule change. Safe to run twice. Requires 018.
-- Re-applying 018 restores the old body: re-apply 020 after it. Rollback: 020_down before 018_down.

begin;
do $$ begin
  if to_regprocedure('public.tgcloner_runner_dispatch()') is null then raise exception 'requires 018'; end if;
end $$;
create or replace function public.tgcloner_runner_dispatch()
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public, extensions, net
as $$
declare
  v_base_url text;
  v_token text;
  v_bypass text;
  v_headers jsonb;
  v_request_id bigint;
begin
  select scheduler_base_url into v_base_url
  from public.tgcloner_settings where singleton and scheduler_enabled;
  if v_base_url is null or btrim(v_base_url) = '' then
    return null;
  end if;

  delete from public.tgcloner_scheduler_nonces
  where expires_at < now() - interval '10 minutes' or used_at < now() - interval '10 minutes';

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.tgcloner_scheduler_nonces(token_hash, expires_at)
  values (encode(extensions.digest(v_token, 'sha256'), 'hex'), now() + interval '2 minutes');

  v_headers := jsonb_build_object('Content-Type', 'application/json', 'x-tgcloner-scheduler-token', v_token);
  begin
    execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
      into v_bypass using 'tgcloner_vercel_bypass';
  exception when others then
    v_bypass := null;
  end;
  if v_bypass is not null and v_bypass <> '' then
    v_headers := v_headers || jsonb_build_object('x-vercel-protection-bypass', v_bypass);
  end if;

  select net.http_post(
    url := rtrim(btrim(v_base_url), '/') || '/api/cron/tick',
    headers := v_headers,
    body := jsonb_build_object('source', 'tgcloner_runner', 'time', now()),
    -- longer than the tick's 60 s maxDuration, so pg_net records the real reply instead of a timeout
    timeout_milliseconds := 65000
  ) into v_request_id;
  return v_request_id;
end;
$$;

revoke all on function public.tgcloner_runner_dispatch() from public, anon, authenticated;
commit;
