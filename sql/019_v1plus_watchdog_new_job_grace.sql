-- V1+ watchdog: no false "stalled" warning for a job created just before the */15 watchdog run.
-- 018's watchdog flagged runner_stalled_at when runnable work existed and no auto_run item had started or
-- finished in 15 minutes; a job created seconds before the run had no tick yet, so the admin page showed
-- "Bộ chạy tự động đang gặp sự cố" for up to 15 minutes (seen on Production 05/12/2026).
-- Only change: a queued item counts toward "stalled" once it is older than 15 minutes.
-- Function body only: no table, data, grant or schedule change. Safe to run twice. Requires 018.
-- Rollback: sql/019_v1plus_watchdog_new_job_grace_down.sql (restores the 018 body).

-- Known limit: an old item that becomes runnable again (resume, manual retry, expired retry_after) can still
-- show the warning once if the watchdog runs before the first tick; it clears on the next run.
-- Re-applying 018 restores the old body: re-apply 019 after it. Rollback order: 019_down before 018_down.

begin;
do $$ begin
  if to_regprocedure('public.tgcloner_runner_has_work()') is null then raise exception 'requires 018'; end if;
end $$;
create or replace function public.tgcloner_runner_watchdog()
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if not public.tgcloner_runner_has_work() then
    update public.tgcloner_settings set runner_stalled_at = null where singleton and runner_stalled_at is not null;
    return false;
  end if;
  perform public.tgcloner_runner_ensure();
  -- Only a runnable, switched-on queue can be "stalled" (not waiting work, not a switched-off runner).
  if coalesce((select clone_auto_run_enabled and scheduler_enabled from public.tgcloner_settings where singleton), false)
     and exists (
       select 1 from public.tgcloner_clone_job_items i join public.tgcloner_clone_jobs j on j.id = i.job_id
       where j.auto_run and j.status <> 'paused' and i.status = 'queued' and (i.retry_after is null or i.retry_after <= now())
         -- a just-created job has had no tick yet: give it one watchdog period before calling it stalled
         and i.created_at < now() - interval '15 minutes'
     )
     and not exists (
    select 1 from public.tgcloner_clone_job_items i
    join public.tgcloner_clone_jobs j on j.id = i.job_id
    where j.auto_run and greatest(i.finished_at, i.started_at) > now() - interval '15 minutes'
  ) then
    update public.tgcloner_settings set runner_stalled_at = coalesce(runner_stalled_at, now()) where singleton;
  else
    update public.tgcloner_settings set runner_stalled_at = null where singleton and runner_stalled_at is not null;
  end if;
  return true;
end;
$$;

revoke all on function public.tgcloner_runner_watchdog() from public, anon, authenticated;
commit;
