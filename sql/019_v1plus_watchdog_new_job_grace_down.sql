-- Rollback of 019: restores the 018 watchdog body. Function body only; safe to run twice.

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
