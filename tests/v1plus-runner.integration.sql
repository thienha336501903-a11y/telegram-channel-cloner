\set ON_ERROR_STOP on
-- V1+ M1 (sql/018) on a stock PostgreSQL: pg_cron, pg_net and Vault are replaced by minimal stubs.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then execute 'create role anon nologin'; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'create role authenticated nologin'; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then execute 'create role service_role nologin'; end if;
end
$$;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create schema if not exists cron;
create table if not exists cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text, active boolean not null default true);
create or replace function cron.schedule(p_name text, p_schedule text, p_command text) returns bigint language sql as $$
  insert into cron.job(jobname, schedule, command) values (p_name, p_schedule, p_command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command, active = true
  returning jobid;
$$;
create or replace function cron.unschedule(p_name text) returns boolean language plpgsql as $$
begin
  delete from cron.job where jobname = p_name;
  if not found then raise exception 'could not find valid entry for job ''%''', p_name; end if;
  return true;
end;
$$;

create schema if not exists net;
create table if not exists net.calls (id bigserial primary key, url text, headers jsonb, body jsonb);
create or replace function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer) returns bigint language sql as $$
  insert into net.calls(url, headers, body) values (url, headers, body) returning id;
$$;

\ir ../sql/002_shared_supabase_tgcloner_schema.sql

create table if not exists public.tgcloner_scheduler_nonces (
  token_hash text primary key, expires_at timestamptz not null, used_at timestamptz, created_at timestamptz not null default now()
);
create table if not exists public.tgcloner_settings (
  singleton boolean primary key default true check (singleton),
  scheduler_enabled boolean not null default false,
  scheduler_base_url text,
  updated_at timestamptz not null default now()
);
insert into public.tgcloner_settings(singleton, scheduler_enabled) values (true, false) on conflict (singleton) do nothing;

\ir ../sql/018_v1plus_clone_runner.sql
-- Idempotent: a second run must succeed and change nothing.
\ir ../sql/018_v1plus_clone_runner.sql
\ir ../sql/019_v1plus_watchdog_new_job_grace.sql
\ir ../sql/019_v1plus_watchdog_new_job_grace.sql
\ir ../sql/020_v1plus_dispatch_timeout.sql
\ir ../sql/020_v1plus_dispatch_timeout.sql

create or replace function pg_temp.check(p boolean, m text) returns void language plpgsql as $$
begin if not coalesce(p, false) then raise exception 'v1plus assertion failed: %', m; end if; end;
$$;

insert into public.tgcloner_sources(id, chat_id, title) values ('00000000-0000-4000-8000-000000000001', '-1001', 'S');
insert into public.tgcloner_destinations(id, source_id, chat_id, title, active)
values ('00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-000000000001', '-1002', 'D', false);

-- Widened checks accept the new values.
insert into public.tgcloner_clone_jobs(id, source_id, destination_id, mode, status)
values ('00000000-0000-4000-8000-00000000a001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000d1', 'full_clone', 'running');
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000a001', 5, '[5]', 'copy', 'needs_check'),
       ('00000000-0000-4000-8000-00000000a001', 9, '[9]', 'index_post', 'queued');
select pg_temp.check((select count(*) from cron.job) = 0, 'old-style job (auto_run=false) must not schedule');

-- Needs-check guard: batch jobs rejected, live mirror accepted.
insert into public.tgcloner_clone_jobs(id, source_id, destination_id, mode, status)
values ('00000000-0000-4000-8000-00000000a002', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000d1', 'full_clone', 'queued'),
       ('00000000-0000-4000-8000-00000000a003', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000d1', 'live_mirror', 'queued');
do $$
begin
  begin
    insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
    values ('00000000-0000-4000-8000-00000000a002', 4, '[4,5]', 'copy', 'queued');
    raise exception 'guard did not fire';
  exception when others then
    if sqlerrm <> 'clone_item_conflicts_with_needs_check' then raise; end if;
  end;
end
$$;
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000a003', 5, '[5]', 'copy', 'queued');
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000a002', 6, '[6]', 'copy', 'queued');

-- Switches off: an auto_run job still does not schedule.
insert into public.tgcloner_clone_jobs(id, source_id, destination_id, mode, status, auto_run)
values ('00000000-0000-4000-8000-00000000b001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000d1', 'append', 'queued', true);
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000b001', 7, '[7]', 'copy', 'queued');
select pg_temp.check((select count(*) from cron.job) = 0, 'flags off must not schedule');

-- Switches on: the next auto_run insert schedules in the same transaction.
update public.tgcloner_settings set scheduler_enabled = true, clone_auto_run_enabled = true, scheduler_base_url = 'https://reader.example.test';
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000b001', 8, '[8]', 'copy', 'queued');
select pg_temp.check((select count(*) from cron.job where jobname = 'tgcloner-runner') = 1, 'auto_run insert must schedule the runner');
select pg_temp.check((select schedule from cron.job where jobname = 'tgcloner-runner') = '45 seconds', 'runner cadence');

-- Kick dispatches with a one-time nonce; no bypass header without Vault.
select pg_temp.check(public.tgcloner_runner_kick() is not null, 'kick dispatches when work is claimable');
select pg_temp.check((select url from net.calls order by id desc limit 1) = 'https://reader.example.test/api/cron/tick', 'dispatch url');
select pg_temp.check((select headers ? 'x-tgcloner-scheduler-token' and not headers ? 'x-vercel-protection-bypass' from net.calls order by id desc limit 1), 'dispatch headers');
select pg_temp.check((select count(*) from public.tgcloner_scheduler_nonces where used_at is null) >= 1, 'nonce stored');
select pg_temp.check(pg_get_functiondef('public.tgcloner_runner_dispatch()'::regprocedure) like '%timeout_milliseconds := 65000%', '020 dispatch timeout');
\ir ../sql/020_v1plus_dispatch_timeout_down.sql
select pg_temp.check(pg_get_functiondef('public.tgcloner_runner_dispatch()'::regprocedure) like '%timeout_milliseconds := 5000%', '020_down restores 5 s');
\ir ../sql/020_v1plus_dispatch_timeout.sql

-- A held lease: kick sends nothing.
update public.tgcloner_settings set runner_lease_until = now() + interval '60 seconds';
select pg_temp.check(public.tgcloner_runner_kick() is null, 'kick must not dispatch while a tick holds the lease');
update public.tgcloner_settings set runner_lease_until = null;

-- Only waiting work: keep schedule, send nothing.
update public.tgcloner_clone_job_items set retry_after = now() + interval '5 minutes' where job_id = '00000000-0000-4000-8000-00000000b001';
select pg_temp.check(public.tgcloner_runner_kick() is null, 'waiting work sends nothing');
select pg_temp.check((select count(*) from cron.job where jobname = 'tgcloner-runner') = 1, 'waiting work keeps the schedule');

-- A tick killed mid-item leaves 'processing': kick must still dispatch so a tick can recover it.
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status, started_at, claim_token)
values ('00000000-0000-4000-8000-00000000b001', 11, '[11]', 'copy', 'processing', now() - interval '5 minutes', gen_random_uuid());
select pg_temp.check(public.tgcloner_runner_kick() is not null, 'stale processing work must dispatch a recovery tick');
update public.tgcloner_clone_job_items set status = 'needs_check' where source_message_id = 11;

-- A needs_check row inserted into a batch job does not trip the guard on itself.
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000a002', 12, '[12]', 'copy', 'needs_check');

-- Paused auto_run job counts as no work: kick unschedules.
update public.tgcloner_clone_jobs set status = 'paused' where id = '00000000-0000-4000-8000-00000000b001';
select public.tgcloner_runner_kick();
select pg_temp.check((select count(*) from cron.job) = 0, 'no runnable work must unschedule');

-- Resume reschedules through the jobs trigger.
update public.tgcloner_clone_jobs set status = 'running' where id = '00000000-0000-4000-8000-00000000b001';
select pg_temp.check((select count(*) from cron.job where jobname = 'tgcloner-runner') = 1, 'resume must reschedule');

-- Lost schedule: the watchdog restores it (no HTTP).
select cron.unschedule('tgcloner-runner');
select pg_temp.check(public.tgcloner_runner_watchdog(), 'watchdog sees work');
select pg_temp.check((select count(*) from cron.job where jobname = 'tgcloner-runner') = 1, 'watchdog must restore the schedule');

-- 019: runnable queue with no recent tick. A just-created item is not stalled yet; a 20-minute-old one is.
update public.tgcloner_clone_job_items set retry_after = null where job_id = '00000000-0000-4000-8000-00000000b001' and status = 'queued';
update public.tgcloner_clone_job_items set started_at = now() - interval '1 hour' where source_message_id = 11;
select public.tgcloner_runner_watchdog();
select pg_temp.check((select runner_stalled_at is null from public.tgcloner_settings), 'fresh queue must not be flagged stalled');
update public.tgcloner_clone_job_items set created_at = now() - interval '20 minutes' where job_id = '00000000-0000-4000-8000-00000000b001' and status = 'queued';
select public.tgcloner_runner_watchdog();
select pg_temp.check((select runner_stalled_at is not null from public.tgcloner_settings), 'idle old queue must be flagged stalled');
\ir ../sql/019_v1plus_watchdog_new_job_grace_down.sql
update public.tgcloner_settings set runner_stalled_at = null;
update public.tgcloner_clone_job_items set created_at = now() where job_id = '00000000-0000-4000-8000-00000000b001' and status = 'queued';
select public.tgcloner_runner_watchdog();
select pg_temp.check((select runner_stalled_at is not null from public.tgcloner_settings), '019_down restores the 018 behaviour');
\ir ../sql/019_v1plus_watchdog_new_job_grace.sql
update public.tgcloner_settings set runner_stalled_at = null;
update public.tgcloner_clone_job_items set retry_after = now() + interval '5 minutes' where job_id = '00000000-0000-4000-8000-00000000b001' and status = 'queued';

-- Flag off: kick unschedules and sends nothing.
update public.tgcloner_settings set clone_auto_run_enabled = false;
select pg_temp.check(public.tgcloner_runner_kick() is null, 'flag off sends nothing');
select pg_temp.check((select count(*) from cron.job) = 0, 'flag off unschedules');

-- pg_cron failure must not break the writer's transaction.
update public.tgcloner_settings set clone_auto_run_enabled = true;
alter function cron.schedule(text, text, text) rename to schedule_off;
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000b001', 10, '[10]', 'copy', 'queued');
select pg_temp.check((select runner_warning like 'ensure:%' from public.tgcloner_settings), 'ensure failure recorded as warning');
alter function cron.schedule_off(text, text, text) rename to schedule;

-- Destination live mirror cannot be switched on while an appendix is posting.
insert into public.tgcloner_destination_indexes(destination_id, job_id, status, part_count, content_hash)
values ('00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-00000000b001', 'posting', 1, repeat('a', 64));
do $$
begin
  begin
    update public.tgcloner_destinations set active = true where id = '00000000-0000-4000-8000-0000000000d1';
    raise exception 'active guard did not fire';
  exception when others then
    if sqlerrm <> 'destination_index_in_progress' then raise; end if;
  end;
end
$$;
do $$
begin
  begin
    insert into public.tgcloner_destination_indexes(destination_id, status, part_count, content_hash)
    values ('00000000-0000-4000-8000-0000000000d1', 'posting', 1, repeat('b', 64));
    raise exception 'one-posting index did not fire';
  exception when unique_violation then null;
  end;
end
$$;

-- M1 scope guard left nothing behind.
select pg_temp.check(to_regclass('pg_temp.v1plus_m1_foreign_fp') is null and to_regclass('pg_temp.v1plus_m1_fp_before') is null, 'M1 scope guard objects dropped');

-- 018_down: refuses while an appendix is posting (the file's transaction aborts and its commit rolls back).
\set ON_ERROR_STOP off
\ir ../sql/018_v1plus_clone_runner_down.sql
\set ON_ERROR_STOP on
select pg_temp.check(to_regprocedure('public.tgcloner_runner_kick()') is not null, 'refused down changed nothing');

-- Operator abandons the appendix; down still refuses while a V1+-claimed item is processing.
update public.tgcloner_destination_indexes set status = 'abandoned' where status = 'posting';
update public.tgcloner_clone_job_items set status = 'processing', claim_token = gen_random_uuid(), started_at = now() - interval '5 minutes'
where source_message_id = 10;
\set ON_ERROR_STOP off
\ir ../sql/018_v1plus_clone_runner_down.sql
\set ON_ERROR_STOP on
select pg_temp.check(to_regprocedure('public.tgcloner_runner_kick()') is not null, 'down refuses while a V1+ item is processing');
update public.tgcloner_clone_job_items set status = 'queued', claim_token = null where source_message_id = 10;

-- A V1+ job marked failed while it still has open items must be paused too.
insert into public.tgcloner_clone_jobs(id, source_id, destination_id, mode, status, auto_run, options)
values ('00000000-0000-4000-8000-00000000c001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000d1', 'append', 'failed', false, '{"scope":"missing"}');
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000c001', 20, '[20]', 'copy', 'queued');

-- A cron schedule exists; down then succeeds and keeps every row.
update public.tgcloner_settings set clone_auto_run_enabled = true, clone_index_enabled = true, scheduler_enabled = true;
select cron.schedule('tgcloner-runner-watchdog', '*/15 * * * *', 'select public.tgcloner_runner_watchdog()');
create temporary table v1plus_rows_before as
  select (select count(*) from public.tgcloner_clone_job_items) as items,
         (select count(*) from public.tgcloner_clone_jobs) as jobs,
         (select count(*) from public.tgcloner_destination_indexes) as idx;
\ir ../sql/018_v1plus_clone_runner_down.sql
\ir ../sql/018_v1plus_clone_runner_down.sql
select pg_temp.check((select items from v1plus_rows_before) = (select count(*) from public.tgcloner_clone_job_items), 'down keeps items');
select pg_temp.check((select jobs from v1plus_rows_before) = (select count(*) from public.tgcloner_clone_jobs), 'down keeps jobs');
select pg_temp.check((select idx from v1plus_rows_before) = (select count(*) from public.tgcloner_destination_indexes), 'down keeps appendix rows');
select pg_temp.check((select count(*) from public.tgcloner_clone_job_items where status = 'needs_check') >= 1, 'down keeps needs_check rows (CHECK still wide)');
select pg_temp.check((select count(*) from cron.job) = 0, 'down unschedules runner and watchdog');
select pg_temp.check((select not (scheduler_enabled or clone_auto_run_enabled or clone_index_enabled) from public.tgcloner_settings), 'down switches off');
select pg_temp.check((select status from public.tgcloner_clone_jobs where id = '00000000-0000-4000-8000-00000000b001') = 'paused', 'down pauses open auto_run job');
select pg_temp.check((select status from public.tgcloner_clone_jobs where id = '00000000-0000-4000-8000-00000000a002') = 'queued', 'down leaves plain jobs alone');
select pg_temp.check((select status from public.tgcloner_clone_jobs where id = '00000000-0000-4000-8000-00000000c001') = 'paused', 'down pauses a failed V1+ job that still has open items');
select pg_temp.check(to_regprocedure('public.tgcloner_runner_kick()') is null and to_regprocedure('public.tgcloner_runner_wake()') is null, 'down drops M1 functions');
select pg_temp.check((select string_agg(tgname, ',' order by tgname) from pg_trigger where tgname like 'tgcloner\_%' and not tgisinternal)
  = 'tgcloner_destinations_guard_active,tgcloner_items_guard_needs_check', 'down drops only the scheduling triggers, keeps both guards');
select pg_temp.check((select count(*) from information_schema.columns where table_schema = 'public'
  and column_name in ('claim_token','send_started_at','error_code','auto_run','options','snapshot_high_watermark','runner_lease_until','clone_auto_run_enabled','clone_index_enabled')) = 9, 'down keeps columns');
-- Old-code writes still work after down (CHECK still accepts old values) ...
insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
values ('00000000-0000-4000-8000-00000000a002', 13, '[13]', 'copy', 'queued');
-- ... but an old-code full clone can still not re-post an unresolved (needs_check) post.
do $$
begin
  begin
    insert into public.tgcloner_clone_job_items(job_id, source_message_id, source_message_ids, phase, status)
    values ('00000000-0000-4000-8000-00000000a002', 5, '[5]', 'copy', 'queued');
    raise exception 'guard gone after down';
  exception when others then
    if sqlerrm <> 'clone_item_conflicts_with_needs_check' then raise; end if;
  end;
end
$$;

-- Re-applying M1 after down works.
\ir ../sql/018_v1plus_clone_runner.sql
\ir ../sql/019_v1plus_watchdog_new_job_grace.sql
select pg_temp.check(to_regprocedure('public.tgcloner_runner_kick()') is not null, 're-apply restores functions');
select pg_temp.check((select count(*) from pg_trigger where tgname like 'tgcloner\_%' and not tgisinternal) = 5, 're-apply restores triggers');

select 'V1PLUS_RUNNER_INTEGRATION_PASS' as result;
