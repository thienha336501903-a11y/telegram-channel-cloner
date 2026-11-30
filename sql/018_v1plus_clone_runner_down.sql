-- V1+ M1 rollback (data-preserving). Owner 29/11/2026: rollback must not delete
-- tgcloner_destination_indexes, the new columns, mappings or any row, and must not narrow the CHECKs.
--
-- Order (design §10 "Rollback code"): pausing must happen BEFORE d862793 is live, because d862793 claims
-- the items of every job that is not paused (and knows neither ranges nor copy sets):
--   A. run this file while the V1+ code is still live (V1+ code honours 'paused');
--   B. Promote d862793;
--   C. run this file again (idempotent): pauses any V1+ job created between A and B.
-- What it does:
--   1. flags off + scheduler off + unschedule runner and watchdog;
--   2. refuses while an appendix is still 'posting' (finish it or set it 'abandoned' by an approved SQL:
--      abandoning posted parts is an operator decision);
--   3. pauses every V1+ job (auto_run, or created with options) that is not paused and is open or still
--      has open items; plain jobs without options are what d862793 creates itself and stay as they are;
--   4. refuses while a tick holds the runner lease or any V1+-claimed item (claim_token) is processing.
-- Removes only the scheduling behaviour M1 added. KEEPS the two guard triggers: the needs_check insert
-- guard is what stops d862793's clone.js from re-posting an unresolved post (it does not check needs_check
-- itself), and the destination guard only refuses switching live mirror on during an appendix posting.
-- Keeps all data and columns. Re-applying 018 afterwards is supported.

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
  if exists (select 1 from information_schema.columns where table_schema = 'public'
             and table_name = 'tgcloner_clone_job_items' and column_name = 'claim_token')
     and exists (select 1 from public.tgcloner_clone_job_items where status = 'processing' and claim_token is not null) then
    raise exception 'v1plus_down_refused: a V1+ item is processing; let recovery settle it (3 minutes) and retry';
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
    update public.tgcloner_clone_jobs j set status = 'paused', updated_at = now()
    where j.status <> 'paused' and (j.auto_run or j.options <> '{}'::jsonb)
      and (j.status in ('queued','running') or exists (
        select 1 from public.tgcloner_clone_job_items i where i.job_id = j.id and i.status in ('queued','processing')));
  end if;
end
$$;

-- 4. Remove the scheduling behaviour only (guards stay, see header).
drop trigger if exists tgcloner_items_wake_ins on public.tgcloner_clone_job_items;
drop trigger if exists tgcloner_items_wake_upd on public.tgcloner_clone_job_items;
drop trigger if exists tgcloner_jobs_wake_upd on public.tgcloner_clone_jobs;

drop function if exists public.tgcloner_runner_wake();
drop function if exists public.tgcloner_runner_watchdog();
drop function if exists public.tgcloner_runner_kick();
drop function if exists public.tgcloner_runner_dispatch();
drop function if exists public.tgcloner_runner_ensure();
drop function if exists public.tgcloner_runner_has_work();

-- Kept on purpose: tgcloner_destination_indexes (+ rows, indexes), every new column, the widened item
-- CHECKs (rows may hold needs_check/index_post), the two guard triggers, all mappings and job history.
-- Note: scheduler_enabled stays false afterwards (it is also the switch of the older 002 dispatcher).

commit;
