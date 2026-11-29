-- V1+ clone runner foundation (M1). Owner design approval 28/11/2026,
-- handoff docs/cloner/V1PLUS_DESIGN_APPROVED_20261128.md §8.
-- Independent of the Distributor V2 migrations 010–017 (not required, not touched).
-- Additive only and inert for the current code (d862793):
--   * old code never writes the new status/phase values or columns;
--   * new columns default to "off" (auto_run=false, both flags false);
--   * the scheduling trigger only reacts to auto_run jobs, which old code never creates;
--   * nothing here calls cron.schedule; the runner is scheduled later by tgcloner_runner_ensure()
--     only when clone_auto_run_enabled AND scheduler_enabled are true.
-- Safe to run twice. Requires pg_cron + pg_net (already used by 002_shared_scheduler.sql).

begin;
set local lock_timeout = '5s';

-- 0. Scope guard (supplements the code review, does not replace it): fingerprint every public object
-- that is not Cloner, plus cron.job, before any change; step 9 recomputes it and aborts on any drift.
-- Same query as handoff docs/cloner/R0_PRODUCTION_READONLY_20261129.sql R0-3 (+ cron).
create or replace temporary view v1plus_m1_foreign_fp as
with ext as (select objid from pg_depend where deptype = 'e'),
rel as (
  select c.oid from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relname not like 'tgcloner\_%' and c.oid not in (select objid from ext)
),
items as (
  select 'col' as kind, format('%s|%s|%s|%s|%s', table_name, column_name, data_type, is_nullable, coalesce(column_default,'')) as line
  from information_schema.columns where table_schema = 'public' and table_name not like 'tgcloner\_%'
  union all
  select 'rel', c.relname || '|' || c.relkind::text from pg_class c where c.oid in (select oid from rel)
  union all
  select 'idx', indexname || '|' || indexdef from pg_indexes where schemaname = 'public' and tablename not like 'tgcloner\_%'
  union all
  select 'con', r.relname || '|' || x.conname || '|' || pg_get_constraintdef(x.oid)
  from pg_constraint x join pg_class r on r.oid = x.conrelid where r.oid in (select oid from rel)
  union all
  select 'trg', r.relname || '|' || pg_get_triggerdef(g.oid)
  from pg_trigger g join pg_class r on r.oid = g.tgrelid where r.oid in (select oid from rel) and not g.tgisinternal
  union all
  select 'fn', p.oid::regprocedure::text || '|' || md5(pg_get_functiondef(p.oid))
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')
    and p.proname not like 'tgcloner\_%' and p.oid not in (select objid from ext)
  union all
  select 'pol', tablename || '|' || policyname || '|' || cmd || '|' || coalesce(qual,'') || '|' || coalesce(with_check,'')
  from pg_policies where schemaname = 'public' and tablename not like 'tgcloner\_%'
  union all
  select 'view', c.relname || '|' || md5(pg_get_viewdef(c.oid)) from pg_class c where c.oid in (select oid from rel) and c.relkind in ('v','m')
  union all
  select 'rls', c.relname || '|' || c.relrowsecurity::text from pg_class c where c.oid in (select oid from rel) and c.relkind in ('r','p')
  union all
  select 'cron', jobname || '|' || schedule || '|' || active || '|' || md5(command) from cron.job
)
select kind, count(*) as n, md5(string_agg(line, E'\n' order by line)) as fp from items group by kind;
create temporary table v1plus_m1_fp_before on commit drop as select * from v1plus_m1_foreign_fp;

-- 1-2. Widen the two item CHECK constraints after verifying their exact current definition
-- (Production verbatim confirmed by md5 in R0-1, 29/11/2026). The job status CHECK is not changed
-- but must also match Production exactly.
do $$
declare
  v_status text;
  v_phase text;
  c_status_old constant text := 'CHECK ((status = ANY (ARRAY[''queued''::text, ''processing''::text, ''done''::text, ''failed''::text, ''skipped''::text])))';
  c_status_new constant text := 'CHECK ((status = ANY (ARRAY[''queued''::text, ''processing''::text, ''done''::text, ''failed''::text, ''skipped''::text, ''needs_check''::text])))';
  c_phase_old constant text := 'CHECK ((phase = ANY (ARRAY[''copy''::text, ''rewrite''::text, ''pin''::text, ''verify''::text])))';
  c_phase_new constant text := 'CHECK ((phase = ANY (ARRAY[''copy''::text, ''rewrite''::text, ''pin''::text, ''verify''::text, ''index_post''::text, ''index_finalize''::text])))';
begin
  select pg_get_constraintdef(oid) into v_status from pg_constraint
  where conrelid = 'public.tgcloner_clone_job_items'::regclass and conname = 'tgcloner_clone_job_items_status_check';
  select pg_get_constraintdef(oid) into v_phase from pg_constraint
  where conrelid = 'public.tgcloner_clone_job_items'::regclass and conname = 'tgcloner_clone_job_items_phase_check';

  if v_status is distinct from c_status_old and v_status is distinct from c_status_new then
    raise exception 'v1plus_m1_unexpected_status_check: %', coalesce(v_status, '<missing>');
  end if;
  if v_phase is distinct from c_phase_old and v_phase is distinct from c_phase_new then
    raise exception 'v1plus_m1_unexpected_phase_check: %', coalesce(v_phase, '<missing>');
  end if;
  if (select string_agg(md5(pg_get_constraintdef(oid)), ',' order by conname) from pg_constraint
      where conrelid = 'public.tgcloner_clone_jobs'::regclass and contype = 'c')
     is distinct from '8af1df06992849f7a307b46125dd02e4' then
    raise exception 'v1plus_m1_unexpected_job_status_check';
  end if;

  if v_status = c_status_old then
    alter table public.tgcloner_clone_job_items drop constraint tgcloner_clone_job_items_status_check;
    alter table public.tgcloner_clone_job_items add constraint tgcloner_clone_job_items_status_check
      check (status in ('queued','processing','done','failed','skipped','needs_check')) not valid;
    alter table public.tgcloner_clone_job_items validate constraint tgcloner_clone_job_items_status_check;
  end if;
  if v_phase = c_phase_old then
    alter table public.tgcloner_clone_job_items drop constraint tgcloner_clone_job_items_phase_check;
    alter table public.tgcloner_clone_job_items add constraint tgcloner_clone_job_items_phase_check
      check (phase in ('copy','rewrite','pin','verify','index_post','index_finalize')) not valid;
    alter table public.tgcloner_clone_job_items validate constraint tgcloner_clone_job_items_phase_check;
  end if;
end
$$;

-- 3. Columns (nullable or constant defaults: metadata-only).
alter table public.tgcloner_clone_job_items
  add column if not exists claim_token uuid,
  add column if not exists send_started_at timestamptz,
  add column if not exists error_code text;

alter table public.tgcloner_clone_jobs
  add column if not exists auto_run boolean not null default false,
  add column if not exists options jsonb not null default '{}'::jsonb,
  add column if not exists snapshot_high_watermark bigint;

alter table public.tgcloner_settings
  add column if not exists runner_lease_owner uuid,
  add column if not exists runner_lease_until timestamptz,
  add column if not exists runner_warning text,
  add column if not exists runner_stalled_at timestamptz,
  add column if not exists clone_auto_run_enabled boolean not null default false,
  add column if not exists clone_index_enabled boolean not null default false;

-- 4. Destination index (appendix) registry: at most one posting and one current per destination.
create table if not exists public.tgcloner_destination_indexes (
  id uuid primary key default gen_random_uuid(),
  destination_id uuid not null references public.tgcloner_destinations(id) on delete restrict,
  job_id uuid references public.tgcloner_clone_jobs(id) on delete set null,
  status text not null check (status in ('posting','current','superseded','abandoned')),
  part_count integer not null check (part_count between 1 and 20),
  part_message_ids bigint[] not null default '{}',
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  high_watermark bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists tgcloner_destination_indexes_one_posting_idx
  on public.tgcloner_destination_indexes(destination_id) where status = 'posting';
create unique index if not exists tgcloner_destination_indexes_one_current_idx
  on public.tgcloner_destination_indexes(destination_id) where status = 'current';
alter table public.tgcloner_destination_indexes enable row level security;
-- Server-only (service_role), like the 010 tables: no grant for the API roles even with RLS on.
revoke all on table public.tgcloner_destination_indexes from public, anon, authenticated;

-- 5. Runner functions.
create or replace function public.tgcloner_runner_has_work()
returns boolean
language sql
stable
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.tgcloner_clone_job_items i
    join public.tgcloner_clone_jobs j on j.id = i.job_id
    where j.auto_run and j.status <> 'paused' and i.status in ('queued','processing')
  );
$$;

-- Schedules the runner when there is auto_run work and both switches are on. Idempotent.
-- Never fails the caller's transaction (job creation must not break if pg_cron misbehaves).
create or replace function public.tgcloner_runner_ensure()
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if not coalesce((select clone_auto_run_enabled and scheduler_enabled from public.tgcloner_settings where singleton), false) then
    return false;
  end if;
  if not public.tgcloner_runner_has_work() then
    return false;
  end if;
  if exists (select 1 from cron.job where jobname = 'tgcloner-runner' and active) then
    return true;
  end if;
  perform pg_advisory_xact_lock(hashtext('tgcloner_runner'));
  if not exists (select 1 from cron.job where jobname = 'tgcloner-runner' and active) then
    perform cron.schedule('tgcloner-runner', '45 seconds', 'select public.tgcloner_runner_kick()');
  end if;
  return true;
exception when others then
  update public.tgcloner_settings set runner_warning = left('ensure: ' || sqlerrm, 300), updated_at = now() where singleton;
  return false;
end;
$$;

-- Same request as tgcloner_dispatch_tick() (002), plus an optional Vercel protection-bypass header
-- read from Vault (staging only; Production has no such secret and sends no header).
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
    timeout_milliseconds := 5000
  ) into v_request_id;
  return v_request_id;
end;
$$;

-- Runs every 45 s only while scheduled. Unschedules itself when switched off or out of work.
create or replace function public.tgcloner_runner_kick()
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_on boolean;
  v_lease timestamptz;
begin
  perform pg_advisory_xact_lock(hashtext('tgcloner_runner'));
  select clone_auto_run_enabled and scheduler_enabled, runner_lease_until into v_on, v_lease
  from public.tgcloner_settings where singleton;

  if not coalesce(v_on, false)
     or (not public.tgcloner_runner_has_work() and (v_lease is null or v_lease < now())) then
    if exists (select 1 from cron.job where jobname = 'tgcloner-runner') then
      perform cron.unschedule('tgcloner-runner');
    end if;
    return null;
  end if;

  if v_lease is not null and v_lease > now() then
    return null; -- a tick is still running
  end if;
  if not exists (
    select 1 from public.tgcloner_clone_job_items i
    join public.tgcloner_clone_jobs j on j.id = i.job_id
    where j.auto_run and j.status <> 'paused'
      and ((i.status = 'queued' and (i.retry_after is null or i.retry_after <= now()))
           -- a tick killed mid-item leaves 'processing'; only a tick can recover it, so dispatch one
           or (i.status = 'processing' and i.started_at < now() - interval '3 minutes'))
  ) then
    return null; -- only waiting (retry_after) work: keep the schedule, send nothing
  end if;
  return public.tgcloner_runner_dispatch();
end;
$$;

-- Fixed 15-minute SQL-only watchdog (scheduled at enable time, not here). No HTTP.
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

revoke all on function public.tgcloner_runner_has_work() from public, anon, authenticated;
revoke all on function public.tgcloner_runner_ensure() from public, anon, authenticated;
revoke all on function public.tgcloner_runner_dispatch() from public, anon, authenticated;
revoke all on function public.tgcloner_runner_kick() from public, anon, authenticated;
revoke all on function public.tgcloner_runner_watchdog() from public, anon, authenticated;
grant execute on function public.tgcloner_runner_ensure() to service_role;

-- 6. Scheduling triggers: only auto_run work wakes the runner (same transaction as the work).
create or replace function public.tgcloner_runner_wake()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if TG_TABLE_NAME = 'tgcloner_clone_job_items' then
    if exists (select 1 from new_rows n join public.tgcloner_clone_jobs j on j.id = n.job_id
               where j.auto_run and n.status = 'queued') then
      perform public.tgcloner_runner_ensure();
    end if;
  elsif exists (select 1 from new_rows n where n.auto_run and n.status in ('queued','running')) then
    perform public.tgcloner_runner_ensure();
  end if;
  return null;
end;
$$;
revoke all on function public.tgcloner_runner_wake() from public, anon, authenticated;

drop trigger if exists tgcloner_items_wake_ins on public.tgcloner_clone_job_items;
create trigger tgcloner_items_wake_ins after insert on public.tgcloner_clone_job_items
  referencing new table as new_rows for each statement execute function public.tgcloner_runner_wake();
drop trigger if exists tgcloner_items_wake_upd on public.tgcloner_clone_job_items;
create trigger tgcloner_items_wake_upd after update on public.tgcloner_clone_job_items
  referencing new table as new_rows for each statement execute function public.tgcloner_runner_wake();
drop trigger if exists tgcloner_jobs_wake_upd on public.tgcloner_clone_jobs;
create trigger tgcloner_jobs_wake_upd after update on public.tgcloner_clone_jobs
  referencing new table as new_rows for each statement execute function public.tgcloner_runner_wake();

-- 7. Never insert a copy for a post whose earlier send is unresolved (needs_check) into the same
-- destination. Only user-created batch jobs (full_clone/append): their insert is one statement and
-- clone.js turns the rejection into a failed job with no items. Live mirror is guarded before send.
create or replace function public.tgcloner_guard_needs_check_insert()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if exists (
    select 1
    from new_rows n
    join public.tgcloner_clone_jobs nj on nj.id = n.job_id
    join public.tgcloner_clone_jobs xj on xj.destination_id = nj.destination_id and xj.source_id = nj.source_id
    join public.tgcloner_clone_job_items x on x.job_id = xj.id and x.status = 'needs_check'
    where n.phase in ('copy','index_post')
      and x.id not in (select id from new_rows)
      and nj.mode in ('full_clone','append')
      and exists (
        select 1 from jsonb_array_elements_text(n.source_message_ids) a
        join jsonb_array_elements_text(x.source_message_ids) b on a.value = b.value
      )
  ) then
    raise exception 'clone_item_conflicts_with_needs_check' using errcode = 'P0001';
  end if;
  return null;
end;
$$;
revoke all on function public.tgcloner_guard_needs_check_insert() from public, anon, authenticated;

drop trigger if exists tgcloner_items_guard_needs_check on public.tgcloner_clone_job_items;
create trigger tgcloner_items_guard_needs_check after insert on public.tgcloner_clone_job_items
  referencing new table as new_rows for each statement execute function public.tgcloner_guard_needs_check_insert();

-- 8. Live mirror cannot be switched on for a destination while its appendix is being posted.
create or replace function public.tgcloner_guard_destination_active()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.active and not coalesce(old.active, false) and exists (
    select 1 from public.tgcloner_destination_indexes where destination_id = new.id and status = 'posting'
  ) then
    raise exception 'destination_index_in_progress' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke all on function public.tgcloner_guard_destination_active() from public, anon, authenticated;

drop trigger if exists tgcloner_destinations_guard_active on public.tgcloner_destinations;
create trigger tgcloner_destinations_guard_active before update on public.tgcloner_destinations
  for each row execute function public.tgcloner_guard_destination_active();

-- 9. Scope guard: nothing outside Cloner (and no cron job) may have changed.
do $$
declare v_drift text;
begin
  select string_agg(kind, ',' order by kind) into v_drift from (
    (select * from pg_temp.v1plus_m1_foreign_fp except select * from pg_temp.v1plus_m1_fp_before)
    union
    (select * from pg_temp.v1plus_m1_fp_before except select * from pg_temp.v1plus_m1_foreign_fp)
  ) d;
  if v_drift is not null then
    raise exception 'v1plus_m1_touched_non_cloner_objects: %', v_drift;
  end if;
end
$$;
drop view pg_temp.v1plus_m1_foreign_fp;

commit;
