-- V1+ M1 rollback (data-preserving). Owner 29/11/2026: rollback must not delete
-- tgcloner_destination_indexes, the new columns, mappings or any row, and must not narrow the CHECKs.
--
-- Run ONLY after the code rollback (Promote d862793) and after the runner is switched off, in this order
-- (design §10 "Rollback code"):
--   1. flags off + scheduler off + unschedule (this file does it again, idempotently);
--   2. an appendix still 'posting' must be finished or set 'abandoned' by an approved SQL first
--      (this file refuses while one exists: abandoning posted parts is an operator decision);
--   3. open V1+ jobs (auto_run, or created with options) are paused here so d862793 (which skips paused
--      jobs) never runs them; plain jobs without options are what d862793 creates itself and stay as they are;
--   4. a tick still holding the runner lease, or an item in 'processing' for < 3 minutes, makes this file
--      refuse: wait and run again.
-- Removes only behaviour M1 added (triggers, functions, cron entries). Keeps all data and columns.
-- Safe to run twice. Re-applying 018 afterwards is supported.

begin;
set local lock_timeout = '5s';

do $$
begin
  if to_regclass('public.tgcloner_destination_indexes') is not null
     and exists (select 1 from public.tgcloner_destination_indexes where status = 'posting') then
    raise exception 'v1plus_down_refused: an appendix is still posting; finish it or set it abandoned first';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public'
             and table_name = 'tgcloner_settings' and column_name = 'runner_lease_until')
     and exists (select 1 from public.tgcloner_settings where singleton and runner_lease_until > now()) then
    raise exception 'v1plus_down_refused: a runner tick holds the lease; wait for it to expire';
  end if;
  if exists (select 1 from public.tgcloner_clone_job_items
             where status = 'processing' and started_at > now() - interval '3 minutes') then
    raise exception 'v1plus_down_refused: an item is processing; wait 3 minutes and retry';
  end if;
end
$$;

-- 1. Switch everything off (columns are kept, so the values stay readable).
update public.tgcloner_settings set scheduler_enabled = false, updated_at = now() where singleton and scheduler_enabled;
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public'
             and table_name = 'tgcloner_settings' and column_name = 'clone_auto_run_enabled') then
    update public.tgcloner_settings
    set clone_auto_run_enabled = false, clone_index_enabled = false, updated_at = now()
    where singleton and (clone_auto_run_enabled or clone_index_enabled);
  end if;
  if exists (select 1 from cron.job where jobname = 'tgcloner-runner') then
    perform cron.unschedule('tgcloner-runner');
  end if;
  if exists (select 1 from cron.job where jobname = 'tgcloner-runner-watchdog') then
    perform cron.unschedule('tgcloner-runner-watchdog');
  end if;
end
$$;

-- 3. Pause open V1+ jobs (state change only; nothing deleted).
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public'
             and table_name = 'tgcloner_clone_jobs' and column_name = 'auto_run') then
    update public.tgcloner_clone_jobs set status = 'paused', updated_at = now()
    where status in ('queued','running') and (auto_run or options <> '{}'::jsonb);
  end if;
end
$$;

-- 4. Remove M1 behaviour only.
drop trigger if exists tgcloner_items_wake_ins on public.tgcloner_clone_job_items;
drop trigger if exists tgcloner_items_wake_upd on public.tgcloner_clone_job_items;
drop trigger if exists tgcloner_jobs_wake_upd on public.tgcloner_clone_jobs;
drop trigger if exists tgcloner_items_guard_needs_check on public.tgcloner_clone_job_items;
drop trigger if exists tgcloner_destinations_guard_active on public.tgcloner_destinations;

drop function if exists public.tgcloner_runner_wake();
drop function if exists public.tgcloner_guard_needs_check_insert();
drop function if exists public.tgcloner_guard_destination_active();
drop function if exists public.tgcloner_runner_watchdog();
drop function if exists public.tgcloner_runner_kick();
drop function if exists public.tgcloner_runner_dispatch();
drop function if exists public.tgcloner_runner_ensure();
drop function if exists public.tgcloner_runner_has_work();

-- Kept on purpose: tgcloner_destination_indexes (+ rows, indexes), every new column, the widened item
-- CHECKs (rows may hold needs_check/index_post), all mappings and job history.

commit;
