import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSessionCookie } from '../lib/auth.js';
import { fakeDb, withSupabaseEnv } from './helpers/fake-postgrest.js';
import { countUnits, linksLeavingRange, selectRange } from '../lib/clone-plan.js';
import { DEFERRED_LINK_TEXT, rewriteTextAndEntities } from '../lib/links.js';

const SRC = '11111111-1111-1111-1111-111111111111';
const DST = '22222222-2222-2222-2222-222222222222';
const JOB = '44444444-4444-4444-4444-444444444444';
const ITEM = '66666666-6666-6666-6666-666666666666';

function call(handler, { method = 'POST', body, query } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, query, headers: { cookie: createSessionCookie().split(';')[0] } });
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const posts = [
  { id: 'm1', source_message_id: 1 }, { id: 'm2', source_message_id: 2 },
  { id: 'm3', source_message_id: 3, media_group_id: 'A' }, { id: 'm4', source_message_id: 4, media_group_id: 'A' }, { id: 'm5', source_message_id: 5, media_group_id: 'A' },
  { id: 'm6', source_message_id: 6 }
];

test('a range never cuts an album and reports the expansion', () => {
  const r = selectRange(posts, { from: 1, to: 3 });
  assert.deepEqual(r.selected.map((m) => m.source_message_id), [1, 2, 3, 4, 5]);
  assert.deepEqual(r.range, { from: 1, to: 5 });
  assert.equal(r.expanded, true);
  assert.deepEqual(countUnits(r.selected), { posts: 5, units: 3, albums: 1 });
  assert.equal(selectRange(posts, { from: 6, to: 6 }).expanded, false);
  assert.throws(() => selectRange(posts, { from: 4, to: 2 }), /clone_range_invalid/);
  assert.equal(selectRange(posts, null).selected.length, 6);
});

test('links leaving the range are split into existing-but-outside and missing targets', () => {
  const selected = selectRange(posts, { from: 1, to: 2 }).selected;
  const links = [
    { source_message_db_id: 'm1', source_message_id: 2 },
    { source_message_db_id: 'm1', source_message_id: 6 },
    { source_message_db_id: 'm2', source_message_id: 99 },
    { source_message_db_id: 'm6', source_message_id: 1 }
  ];
  assert.deepEqual(linksLeavingRange(selected, links, new Set(posts.map((p) => p.source_message_id))), { posts: 2, outside: [6], missing: [99] });
});

test('deferred links: bare URL becomes the placeholder, hidden link keeps its text, entities stay aligned', () => {
  const source = { private_link_id: '3925106279' };
  const destination = { chat_id: '-1004492904064' };
  const text = 'Xem https://t.me/c/3925106279/4 và bài kia nhé';
  const entities = [{ type: 'url', offset: 4, length: 27 }, { type: 'text_link', offset: 35, length: 7, url: 'https://t.me/c/3925106279/9' }, { type: 'bold', offset: 43, length: 3 }];
  const r = rewriteTextAndEntities(text, entities, { source, destination, mappings: new Map(), defer: new Set([4, 9]) });
  assert.equal(r.text, `Xem ${DEFERRED_LINK_TEXT} và bài kia nhé`);
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(r.deferred.sort(), [4, 9]);
  assert.ok(!r.entities.some((e) => e.type === 'url' || e.type === 'text_link'), 'no link to the source remains');
  const bold = r.entities.find((e) => e.type === 'bold');
  assert.equal(r.text.slice(bold.offset, bold.offset + bold.length), 'nhé');
  assert.ok(!r.text.includes('t.me/c/3925106279'));
  const mapped = rewriteTextAndEntities(text, entities, { source, destination, mappings: new Map([[4, 40], [9, 90]]), defer: new Set([4, 9]) });
  assert.match(mapped.text, /(^| )https:\/\/t\.me\/c\/4492904064\/40( |$)/, 'once copied, the real link comes back');
});

function engineTables(range) {
  return {
    tgcloner_settings: [{ singleton: true, scheduler_enabled: true, clone_auto_run_enabled: true }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1003925106279', private_link_id: '3925106279', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002', source_id: SRC }],
    tgcloner_source_messages: [
      { id: 'm1', source_id: SRC, source_message_id: 1, text: 'Đọc https://t.me/c/3925106279/6', text_entities: [] },
      { id: 'm2', source_id: SRC, source_message_id: 2, text: 'Đọc https://t.me/c/3925106279/3', text_entities: [] },
      { id: 'm3', source_id: SRC, source_message_id: 3, text: 'x', text_entities: [] },
      { id: 'm6', source_id: SRC, source_message_id: 6, text: 'y', text_entities: [] }
    ],
    tgcloner_message_mappings: [{ source_id: SRC, destination_id: DST, source_message_id: 1, destination_message_id: 101, status: 'copied' }, { source_id: SRC, destination_id: DST, source_message_id: 2, destination_message_id: 102, status: 'copied' }],
    tgcloner_destination_indexes: [],
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'full_clone', auto_run: true, options: { range } }],
    tgcloner_clone_job_items: [
      { id: 'r1', job_id: JOB, phase: 'rewrite', status: 'queued', source_message_id: 1, source_message_ids: [1], attempts: 0, created_at: '1' },
      { id: 'r2', job_id: JOB, phase: 'rewrite', status: 'queued', source_message_id: 2, source_message_ids: [2], attempts: 0, created_at: '2' }
    ]
  };
}

test('rewrite: a link outside the range is removed now; a link inside the range waits for its copy', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(engineTables({ from: 1, to: 3 }));
  const edits = [];
  global.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://api.telegram.org/')) { edits.push(JSON.parse(init.body)); return Response.json({ ok: true, result: { message_id: 1 } }); }
    return db.fetch(url, init);
  };
  await runTick({ autoOnly: true });
  const r1 = db.tables.tgcloner_clone_job_items.find((i) => i.id === 'r1');
  const r2 = db.tables.tgcloner_clone_job_items.find((i) => i.id === 'r2');
  assert.equal(r1.status, 'done');
  assert.equal(r1.error_code, 'link_deferred');
  assert.deepEqual(r1.result.deferred_by_range, [6]);
  assert.equal(edits[0].text, `Đọc ${DEFERRED_LINK_TEXT}`);
  assert.equal(r2.status, 'queued', 'post 3 is inside the range: wait for its copy');
  assert.match(r2.last_error, /Waiting for mappings: 3/);
});

test('report states and progress counts come from the items', async () => {
  const { summarize } = await import('../server/admin/clone-job.js');
  const job = { status: 'running' };
  const copy = (status, n = 1, extra = {}) => ({ phase: 'copy', status, source_message_ids: Array.from({ length: n }, (_, i) => i + 1), ...extra });
  assert.equal(summarize(job, [copy('done', 3), copy('queued')]).state, 'running');
  const p = summarize(job, [copy('done', 3), copy('done')]);
  assert.equal(p.state, 'complete');
  assert.deepEqual(p.posts, { total: 4, done: 4, units_total: 2, units_done: 2 });
  assert.equal(p.percent, 100);
  assert.equal(summarize(job, [copy('done'), { phase: 'rewrite', status: 'done', error_code: 'link_deferred', result: { deferred_by_range: [6] } }]).state, 'complete', 'links outside the chosen range are not a failure');
  assert.equal(summarize(job, [copy('done'), { phase: 'rewrite', status: 'done', error_code: 'link_target_missing' }]).state, 'partial');
  assert.equal(summarize(job, [copy('done'), copy('skipped', 1, { error_code: 'source_deleted' })]).state, 'partial');
  assert.equal(summarize(job, [copy('done'), copy('needs_check', 1, { error_code: 'ambiguous_send' })]).state, 'needs_check');
  assert.equal(summarize(job, [copy('failed'), copy('failed')]).state, 'failed');
  assert.equal(summarize({ status: 'paused' }, [copy('queued')]).state, 'paused');
});

function cloneTables() {
  return {
    tgcloner_sources: [{ id: SRC, chat_id: '-1001', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002', source_id: null }],
    tgcloner_source_messages: posts.map((p) => ({ ...p, source_id: SRC, has_internal_links: false, is_pinned: false, media_group_id: p.media_group_id || null })),
    tgcloner_message_mappings: [],
    tgcloner_clone_jobs: [],
    tgcloner_clone_job_items: []
  };
}

test('clone with a range: only the selected posts, album whole, destination bound on first clone', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone.js');
  const db = fakeDb(cloneTables());
  global.fetch = db.fetch;
  const r = await call(handler, { body: { source_id: SRC, destination_id: DST, range: { from: 2, to: 3 } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.range, { from: 2, to: 5 });
  assert.equal(r.body.range_expanded, true);
  assert.equal(r.body.auto_run, false, 'no switch -> manual');
  const copies = db.tables.tgcloner_clone_job_items.filter((i) => i.phase === 'copy');
  assert.deepEqual(copies.map((i) => i.source_message_ids), [[2], [3, 4, 5]]);
  assert.equal(db.tables.tgcloner_destinations[0].source_id, SRC);
  assert.deepEqual(db.tables.tgcloner_clone_jobs[0].options.range, { from: 2, to: 5 });
});

test('clone refuses while a post into that destination is unclear (needs_check or older-code check)', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone.js');
  for (const unclear of [{ status: 'needs_check' }, { status: 'failed', last_error: 'stuck_processing_check_destination' }, { status: 'failed', last_error: 'fetch failed' }, { status: 'failed', last_error: 'Album copy count mismatch: source=3 destination=2' }]) {
    const tables = cloneTables();
    tables.tgcloner_clone_jobs.push({ id: 'old', source_id: SRC, destination_id: DST, mode: 'full_clone', status: 'failed', created_at: '2026-01-01T00:00:00Z' });
    tables.tgcloner_clone_job_items.push({ id: 'u', job_id: 'old', phase: 'copy', ...unclear });
    global.fetch = fakeDb(tables).fetch;
    const r = await call(handler, { body: { source_id: SRC, destination_id: DST } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'destination_has_unclear_posts');
  }
});

test('resolve needs_check: "exists" records the mapping; "repost" needs the typed confirmation', async (t) => {
  withSupabaseEnv(t);
  const { default: handler, REPOST_CONFIRM } = await import('../server/admin/clone-job.js');
  const tables = {
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'failed', mode: 'full_clone', auto_run: false }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1004492904064', username: null }],
    tgcloner_destination_indexes: [],
    tgcloner_message_mappings: [],
    tgcloner_clone_job_items: [{ id: ITEM, job_id: JOB, phase: 'copy', status: 'needs_check', error_code: 'ambiguous_send', source_message_id: 3, source_message_ids: [3, 4] }]
  };
  const db = fakeDb(tables);
  global.fetch = db.fetch;
  const wrong = await call(handler, { body: { job_id: JOB, action: 'resolve', item_id: ITEM, resolution: 'exists', link: 'https://t.me/c/1111/5' } });
  assert.equal(wrong.body.error, 'resolve_link_not_in_destination');
  const single = await call(handler, { body: { job_id: JOB, action: 'resolve', item_id: ITEM, resolution: 'exists', link: 'https://t.me/c/4492904064/193' } });
  assert.equal(single.body.error, 'resolve_album_needs_each_link', 'an album needs one link per post (no guessing)');
  const ok = await call(handler, { body: { job_id: JOB, action: 'resolve', item_id: ITEM, resolution: 'exists', links: ['https://t.me/c/4492904064/193', 'https://t.me/c/4492904064/194'] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.destination_message_ids, [193, 194]);
  assert.deepEqual(db.tables.tgcloner_message_mappings.map((m) => m.destination_message_id), [193, 194]);
  assert.equal(db.tables.tgcloner_clone_job_items[0].status, 'done');

  db.tables.tgcloner_clone_job_items[0].status = 'needs_check';
  const noConfirm = await call(handler, { body: { job_id: JOB, action: 'resolve', item_id: ITEM, resolution: 'repost' } });
  assert.equal(noConfirm.body.error, 'repost_confirm_required');
  const repost = await call(handler, { body: { job_id: JOB, action: 'resolve', item_id: ITEM, resolution: 'repost', confirm: REPOST_CONFIRM } });
  assert.equal(repost.status, 200);
  assert.equal(db.tables.tgcloner_clone_job_items[0].status, 'queued');
});

test('pause wins over status updates; retry only requeues failures that posted nothing', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone-job.js');
  const tables = {
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'full_clone', auto_run: false }],
    tgcloner_destination_indexes: [],
    tgcloner_clone_job_items: [
      { id: 'a', job_id: JOB, phase: 'copy', status: 'failed', error_code: 'telegram_rejected' },
      { id: 'b', job_id: JOB, phase: 'copy', status: 'needs_check', error_code: 'ambiguous_send' },
      { id: 'c', job_id: JOB, phase: 'copy', status: 'failed', error_code: null, last_error: 'stuck_processing_check_destination' }
    ]
  };
  const db = fakeDb(tables);
  global.fetch = db.fetch;
  await call(handler, { body: { job_id: JOB, action: 'pause' } });
  assert.equal(db.tables.tgcloner_clone_jobs[0].status, 'paused');
  const r = await call(handler, { body: { job_id: JOB, action: 'retry_failed' } });
  assert.equal(r.body.requeued, 1);
  const byId = Object.fromEntries(db.tables.tgcloner_clone_job_items.map((i) => [i.id, i.status]));
  assert.deepEqual(byId, { a: 'queued', b: 'needs_check', c: 'failed' });
  assert.equal(db.tables.tgcloner_clone_jobs[0].status, 'paused', 'retry does not undo a pause');
  db.tables.tgcloner_destination_indexes.push({ id: 'x', destination_id: DST, status: 'posting' });
  const locked = await call(handler, { body: { job_id: JOB, action: 'retry_failed' } });
  assert.equal(locked.body.error, 'destination_index_in_progress');
});

test('destination by link: invite links refused, unseen channel names the bot, re-register keeps live mirror', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token' });
  const { default: handler } = await import('../server/admin/destinations.js');
  const invite = await call(handler, { body: { ref: 'https://t.me/+AbCdEf' } });
  assert.equal(invite.body.error, 'destination_invite_link_not_supported');

  const tables = { tgcloner_sources: [], tgcloner_destinations: [{ id: DST, chat_id: '-1004492904064', source_id: SRC, active: true }], tgcloner_message_mappings: [] };
  const db = fakeDb(tables);
  let visible = false;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (new URL(u).host === 'api.telegram.org') {
      const m = u.split('/').pop();
      if (m === 'getMe') return Response.json({ ok: true, result: { id: 42, username: 'yeunauan_channel_cloner_bot' } });
      if (m === 'getChat') return visible ? Response.json({ ok: true, result: { id: -1004492904064, type: 'channel', title: 'TEST CLONE C' } }) : Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, { status: 400 });
      if (m === 'getChatMember') return Response.json({ ok: true, result: { status: 'administrator', can_post_messages: true, can_edit_messages: true } });
    }
    return db.fetch(url, init);
  };
  const unseen = await call(handler, { body: { ref: 'https://t.me/c/4492904064/193' } });
  assert.equal(unseen.status, 400);
  assert.equal(unseen.body.error, 'destination_not_visible_to_bot');
  assert.equal(unseen.body.bot_username, 'yeunauan_channel_cloner_bot');
  visible = true;
  const ok = await call(handler, { body: { ref: 'https://t.me/c/4492904064/193' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.missing, []);
  assert.equal(db.tables.tgcloner_destinations[0].active, true, 're-registering never switches live mirror off');
  assert.equal(db.tables.tgcloner_destinations[0].source_id, SRC);
});

test('a known Telegram refusal from older code does not block; links that prefix each other and enclosing entities stay correct', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone.js');
  const tables = cloneTables();
  tables.tgcloner_clone_jobs.push({ id: 'old', source_id: SRC, destination_id: DST, mode: 'full_clone', status: 'failed', created_at: '2026-01-01T00:00:00Z' });
  tables.tgcloner_clone_job_items.push({ id: 'k', job_id: 'old', phase: 'copy', status: 'failed', error_code: null, last_error: 'Bad Request: message to copy not found' });
  global.fetch = fakeDb(tables).fetch;
  assert.equal((await call(handler, { body: { source_id: SRC, destination_id: DST } })).status, 200);

  const source = { private_link_id: '39' };
  const destination = { chat_id: '-1007' };
  const text = 'A https://t.me/c/39/55 B https://t.me/c/39/5 C';
  const bold = { type: 'bold', offset: 0, length: text.length };
  const r = rewriteTextAndEntities(text, [bold], { source, destination, mappings: new Map([[55, 1055]]), defer: new Set([5]) });
  assert.equal(r.text, `A https://t.me/c/7/1055 B ${DEFERRED_LINK_TEXT} C`);
  assert.equal(r.entities[0].length, r.text.length, 'an entity around the links stretches with them');
  assert.deepEqual(r.deferred, [5]);
});
