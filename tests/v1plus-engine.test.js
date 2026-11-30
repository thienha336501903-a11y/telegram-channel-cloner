import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSessionCookie } from '../lib/auth.js';
import { fakeDb, withSupabaseEnv } from './helpers/fake-postgrest.js';

const SRC = '11111111-1111-1111-1111-111111111111';
const DST = '22222222-2222-2222-2222-222222222222';
const DST2 = '33333333-3333-3333-3333-333333333333';
const JOB = '44444444-4444-4444-4444-444444444444';
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

function env(t) {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
}

function tables({ autoRun = true, items, jobs } = {}) {
  return {
    tgcloner_settings: [{ singleton: true, scheduler_enabled: true, clone_auto_run_enabled: true, runner_lease_until: null }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1001', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002', source_id: SRC }, { id: DST2, chat_id: '-1003', source_id: SRC }],
    tgcloner_source_messages: [5, 6, 7].map((n) => ({ id: `m${n}`, source_id: SRC, source_message_id: n, text: `post ${n}`, text_entities: [] })),
    tgcloner_message_mappings: [],
    tgcloner_destination_indexes: [],
    tgcloner_clone_jobs: jobs || [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'full_clone', auto_run: autoRun }],
    tgcloner_clone_job_items: items || [{ id: 'i5', job_id: JOB, phase: 'copy', status: 'queued', source_message_id: 5, source_message_ids: [5], attempts: 0, created_at: '1' }]
  };
}

// Supabase fake + Telegram fake on one fetch. `telegram(method, body)` returns { status, json }.
function wire(db, telegram, { failMappingWrite = false } = {}) {
  const sends = [];
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.telegram.org/')) {
      const method = u.split('/').pop();
      const body = JSON.parse(init.body || '{}');
      sends.push({ method, body });
      const r = await telegram(method, body);
      if (r === 'timeout') throw new Error('network down');
      return new Response(JSON.stringify(r.json), { status: r.status });
    }
    if (failMappingWrite && (init.method === 'POST') && u.includes('/tgcloner_message_mappings')) return new Response('{"message":"boom"}', { status: 500 });
    return db.fetch(url, init);
  };
  return sends;
}

const okCopy = (id) => () => ({ status: 200, json: { ok: true, result: { message_id: id } } });
const item = (db, id) => db.tables.tgcloner_clone_job_items.find((i) => i.id === id);

test('runTick needs a scope; the manual endpoint requires a job_id', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  await assert.rejects(runTick(), /run_tick_scope_required/);
  const { default: handler } = await import('../server/admin/run-tick.js');
  const req = Readable.from([Buffer.from('{}')]);
  Object.assign(req, { method: 'POST', headers: { cookie: createSessionCookie().split(';')[0] } });
  const r = await new Promise((resolve) => handler(req, { statusCode: 0, setHeader() {}, end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'job_id_required');
});

test('cron scope only claims auto_run jobs and needs both switches', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(tables({ autoRun: false }));
  const sends = wire(db, okCopy(100));
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'i5').status, 'queued', 'a job without auto_run is never claimed by the cron path');
  assert.equal(sends.length, 0);

  const off = fakeDb(tables());
  off.tables.tgcloner_settings[0].clone_auto_run_enabled = false;
  wire(off, okCopy(100));
  const r = await runTick({ autoOnly: true });
  assert.equal(r.skipped, 'lease_busy_or_switched_off');
  assert.equal(item(off, 'i5').status, 'queued');
});

test('a copy is fenced and mapped; ambiguous send becomes needs_check after exactly one call', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(tables());
  const sends = wire(db, okCopy(900));
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'i5').status, 'done');
  assert.ok(item(db, 'i5').send_started_at, 'send_started_at is written before the send');
  assert.equal(db.tables.tgcloner_message_mappings[0].destination_message_id, 900);
  assert.equal(sends.filter((s) => s.method === 'copyMessage').length, 1);
  assert.equal(db.tables.tgcloner_settings[0].runner_lease_owner, null, 'lease released');

  for (const failure of ['timeout', () => ({ status: 502, json: { ok: false } })]) {
    const amb = fakeDb(tables());
    const calls = wire(amb, failure === 'timeout' ? () => 'timeout' : failure);
    await runTick({ autoOnly: true });
    assert.equal(item(amb, 'i5').status, 'needs_check');
    assert.equal(item(amb, 'i5').error_code, 'ambiguous_send');
    assert.equal(calls.length, 1, 'never retried automatically');
  }
});

test('mapping write failure after a send is needs_check, never a re-post', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(tables());
  const sends = wire(db, okCopy(901), { failMappingWrite: true });
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'i5').status, 'needs_check');
  assert.equal(item(db, 'i5').error_code, 'mapping_write_failed_after_send');
  assert.deepEqual(item(db, 'i5').result.destination_message_ids, [901]);
  assert.equal(sends.length, 1);
});

test('posted but neither mapping nor needs_check could be written: stays processing, never re-posted', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const { recoverStuckItems } = await import('../lib/repository.js');
  const db = fakeDb(tables());
  const sends = wire(db, okCopy(902), { failMappingWrite: true });
  const inner = global.fetch;
  global.fetch = async (url, init = {}) => {
    if (init.method === 'PATCH' && String(url).includes('/tgcloner_clone_job_items') && /needs_check/.test(String(init.body))) return new Response('{"message":"db down"}', { status: 503 });
    return inner(url, init);
  };
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'i5').status, 'processing', 'left for recovery, not requeued');
  assert.ok(item(db, 'i5').send_started_at);
  assert.equal(sends.length, 1);
  global.fetch = inner;
  item(db, 'i5').started_at = iso(4 * 60_000);
  await recoverStuckItems(Date.now(), { autoOnly: true });
  assert.equal(item(db, 'i5').status, 'needs_check');
  await runTick({ autoOnly: true });
  assert.equal(sends.length, 1, 'still exactly one send');
});

test('a pause that lands after the claim stops the send', async (t) => {
  env(t);
  const { claimQueuedItems } = await import('../lib/repository.js');
  const { processItem } = await import('../lib/engine.js');
  const db = fakeDb(tables());
  const sends = wire(db, okCopy(1));
  const [claimed] = await claimQueuedItems(5, { autoOnly: true, token: 'tok' });
  db.tables.tgcloner_clone_jobs[0].status = 'paused';
  await processItem(claimed);
  assert.equal(item(db, 'i5').status, 'queued');
  assert.equal(item(db, 'i5').error_code, 'job_paused');
  assert.equal(sends.length, 0);
});

test('known Telegram rejections: rate limit, deleted source post, lost permission', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const cases = [
    [{ status: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } }, 'queued', 'telegram_rate_limited'],
    [{ status: 400, json: { ok: false, error_code: 400, description: 'Bad Request: message to copy not found' } }, 'skipped', 'source_deleted'],
    [{ status: 403, json: { ok: false, error_code: 403, description: 'Forbidden: bot is not a member of the channel chat' } }, 'failed', 'destination_permission_lost']
  ];
  for (const [reply, status, code] of cases) {
    const db = fakeDb(tables());
    wire(db, () => reply);
    await runTick({ autoOnly: true });
    assert.equal(item(db, 'i5').status, status, code);
    assert.equal(item(db, 'i5').error_code, code);
    if (status === 'queued') assert.equal(item(db, 'i5').send_started_at, null, 'known failure = not sent');
    if (code === 'destination_permission_lost') assert.equal(db.tables.tgcloner_clone_jobs[0].status, 'paused');
  }
});

test('a pre-send error gives the item back instead of stranding it', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(tables());
  db.tables.tgcloner_source_messages = [];
  const sends = wire(db, okCopy(1));
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'i5').status, 'queued');
  assert.equal(item(db, 'i5').error_code, 'pre_send_context');
  assert.ok(item(db, 'i5').retry_after);
  assert.equal(sends.length, 0);
});

test('appendix lock and unresolved duplicates block new posts before any send', async (t) => {
  env(t);
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(tables());
  db.tables.tgcloner_destination_indexes.push({ id: 'x1', destination_id: DST, job_id: 'other-job', status: 'posting' });
  const sends = wire(db, okCopy(1));
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'i5').status, 'queued');
  assert.equal(item(db, 'i5').error_code, 'destination_index_in_progress');
  assert.equal(item(db, 'i5').attempts, 0, 'a lock wait does not use up attempts');
  assert.equal(sends.length, 0);

  const dup = fakeDb(tables({ items: [
    { id: 'old', job_id: JOB, phase: 'copy', status: 'needs_check', source_message_ids: [5], created_at: '0' },
    { id: 'i5', job_id: JOB, phase: 'copy', status: 'queued', source_message_id: 5, source_message_ids: [5], attempts: 0, created_at: '1' }
  ] }));
  const dupSends = wire(dup, okCopy(1));
  await runTick({ autoOnly: true });
  assert.equal(item(dup, 'i5').status, 'skipped');
  assert.equal(item(dup, 'i5').error_code, 'duplicate_of_unresolved');
  assert.equal(dupSends.length, 0);
});

test('recovery: V1+ rows by send fence, older rows keep the old rule', async (t) => {
  env(t);
  const { recoverStuckItems } = await import('../lib/repository.js');
  const db = fakeDb(tables({ items: [
    { id: 'sent', job_id: JOB, phase: 'copy', status: 'processing', claim_token: 't', send_started_at: iso(200_000), started_at: iso(200_000), attempts: 1 },
    { id: 'unsent', job_id: JOB, phase: 'copy', status: 'processing', claim_token: 't', send_started_at: null, started_at: iso(200_000), attempts: 1 },
    { id: 'legacy', job_id: JOB, phase: 'copy', status: 'processing', claim_token: null, started_at: iso(5 * 60_000), attempts: 1 },
    { id: 'recent', job_id: JOB, phase: 'copy', status: 'processing', claim_token: 't', send_started_at: null, started_at: iso(10_000), attempts: 1 }
  ] }));
  global.fetch = db.fetch;
  const r = await recoverStuckItems(Date.now(), { autoOnly: true });
  assert.deepEqual(r, { requeued: 1, failed: 0, needs_check: 1 }, 'a 5-minute-old row from older code is left alone (10-minute rule)');
  assert.equal(item(db, 'sent').status, 'needs_check');
  assert.equal(item(db, 'unsent').status, 'queued');
  assert.equal(item(db, 'recent').status, 'processing');
  assert.equal(item(db, 'legacy').status, 'processing');
  const legacy = await recoverStuckItems(Date.now() + 6 * 60_000, { jobId: JOB });
  assert.equal(legacy.failed, 1);
  assert.equal(item(db, 'legacy').last_error, 'stuck_processing_check_destination');
});

test('items over the destination limit are given back, not stranded; a held lease skips the tick', async (t) => {
  env(t);
  process.env.CLONE_MAX_DESTINATIONS_PER_TICK = '1';
  t.after(() => { delete process.env.CLONE_MAX_DESTINATIONS_PER_TICK; });
  const { runTick } = await import('../lib/engine.js');
  const JOB2 = '55555555-5555-5555-5555-555555555555';
  const db = fakeDb(tables({
    jobs: [
      { id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'full_clone', auto_run: true },
      { id: JOB2, source_id: SRC, destination_id: DST2, status: 'running', mode: 'full_clone', auto_run: true }
    ],
    items: [
      { id: 'a', job_id: JOB, phase: 'copy', status: 'queued', source_message_id: 5, source_message_ids: [5], attempts: 0, created_at: '1' },
      { id: 'b', job_id: JOB2, phase: 'copy', status: 'queued', source_message_id: 6, source_message_ids: [6], attempts: 0, created_at: '2' }
    ]
  }));
  wire(db, okCopy(77));
  await runTick({ autoOnly: true });
  assert.equal(item(db, 'a').status, 'done');
  assert.equal(item(db, 'b').status, 'queued', 'second destination given back');
  assert.equal(item(db, 'b').attempts, 0);

  db.tables.tgcloner_settings[0].runner_lease_until = new Date(Date.now() + 60_000).toISOString();
  db.tables.tgcloner_settings[0].runner_lease_owner = 'someone';
  // The fake ignores PostgREST `or=`, so emulate a held lease by switching the flag off for the cron path.
  db.tables.tgcloner_settings[0].clone_auto_run_enabled = false;
  const r = await runTick({ autoOnly: true });
  assert.equal(r.processed, 0);
  assert.equal(item(db, 'b').status, 'queued');
});
