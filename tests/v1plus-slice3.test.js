import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSessionCookie } from '../lib/auth.js';
import { fakeDb, withSupabaseEnv } from './helpers/fake-postgrest.js';
import { appendRewriteIds, planAppend, toUnits } from '../lib/clone-plan.js';
import { DEFERRED_LINK_TEXT } from '../lib/links.js';

// V1+ slice 3: Clone bổ sung by set (design §6).
const SRC = '11111111-1111-1111-1111-111111111111';
const DST = '22222222-2222-2222-2222-222222222222';
const OLD = '33333333-3333-3333-3333-333333333333';
const JOB = '44444444-4444-4444-4444-444444444444';

function call(handler, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: 'POST', headers: { cookie: createSessionCookie().split(';')[0] } });
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

// 1, 2 singles; album A = 3,4,5; 6 single; album B = 7,8; 9 single.
const posts = [
  { id: 'm1', source_message_id: 1 }, { id: 'm2', source_message_id: 2, has_internal_links: true },
  { id: 'm3', source_message_id: 3, media_group_id: 'A' }, { id: 'm4', source_message_id: 4, media_group_id: 'A' }, { id: 'm5', source_message_id: 5, media_group_id: 'A' },
  { id: 'm6', source_message_id: 6, is_pinned: true },
  { id: 'm7', source_message_id: 7, media_group_id: 'B' }, { id: 'm8', source_message_id: 8, media_group_id: 'B' },
  { id: 'm9', source_message_id: 9, has_internal_links: true }
];

test('units keep albums whole and in source order', () => {
  assert.deepEqual(toUnits([...posts].reverse()), [[1], [2], [3, 4, 5], [6], [7, 8], [9]]);
});

test('planAppend: mapped units skipped, empty units copied, partial album asked (default skip), late units counted', () => {
  const mapped = new Set([1, 3, 6, 7, 8]); // album A only partly mapped, album B fully
  const p = planAppend(posts, mapped);
  assert.deepEqual(p.copy, [[2], [9]]);
  assert.equal(p.copy_posts, 2);
  assert.equal(p.already, 3); // 1, 6, B
  assert.deepEqual(p.partial, [{ ids: [3, 4, 5], missing: [4, 5] }]);
  assert.equal(p.late, 1, 'post 2 is older than the newest copied post (8): it will appear at the end');
  assert.deepEqual(planAppend(posts, mapped, { copyPartialAlbums: true }).copy, [[2], [4, 5], [9]], 'opt-in copies only the missing album posts');
  assert.deepEqual(planAppend(posts, new Set()).copy, toUnits(posts), 'nothing mapped = whole source');
  assert.deepEqual(planAppend(posts, new Set(), { exclude: new Set([9]) }).copy.flat().includes(9), false, 'a confirmed source appendix is excluded');
});

test('appendRewriteIds: new linked posts, old posts linking to a new copy, earlier deferred links now resolvable', () => {
  const copyIds = new Set([2, 9]);
  const mapped = new Set([1, 3, 6]);
  const links = [
    { source_message_db_id: 'm1', source_message_id: 9 }, // old post 1 links to new post 9 -> re-edit 1
    { source_message_db_id: 'm4', source_message_id: 9 }, // holder 4 is not copied -> nothing to edit
    { source_message_db_id: 'm6', source_message_id: 5 } // target not copied -> not because of this link
  ];
  const earlier = [
    { source_message_id: 6, targets: [2] }, // deferred target 2 is copied now -> re-edit 6
    { source_message_id: 3, targets: [99] } // still missing -> leave it
  ];
  assert.deepEqual(appendRewriteIds({ copyIds, messages: posts, links, mapped, earlier }), [1, 2, 6, 9]);
});

function appendTables() {
  return {
    tgcloner_settings: [{ singleton: true, clone_auto_run_enabled: false, clone_index_enabled: false }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1001', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002', source_id: SRC }],
    tgcloner_source_messages: posts.map((p) => ({ has_internal_links: false, is_pinned: false, media_group_id: null, ...p, source_id: SRC })),
    tgcloner_internal_links: [{ id: 1, source_id: SRC, source_message_db_id: 'm1', source_message_id: 9 }],
    tgcloner_message_mappings: [1, 3, 6, 7, 8].map((n) => ({ source_id: SRC, destination_id: DST, source_message_id: n, destination_message_id: 100 + n, status: 'copied' })),
    tgcloner_clone_jobs: [{ id: OLD, source_id: SRC, destination_id: DST, mode: 'full_clone', status: 'done', created_at: '2026-01-01T00:00:00Z' }],
    tgcloner_clone_job_items: [{ id: 'old-r6', job_id: OLD, phase: 'rewrite', status: 'done', source_message_id: 6, error_code: 'link_deferred', result: { deferred_by_range: [2] } }]
  };
}

test('clone "missing": append job with only the missing units, old posts re-linked, pins only for new copies', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone.js');
  const db = fakeDb(appendTables());
  global.fetch = db.fetch;
  const r = await call(handler, { source_id: SRC, destination_id: DST, scope: 'missing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.source_messages, 2);
  assert.equal(r.body.partial_albums, 1);
  const job = db.tables.tgcloner_clone_jobs.find((j) => j.id !== OLD);
  assert.equal(job.mode, 'append');
  assert.equal(job.auto_run, false);
  assert.deepEqual(job.options.copy_ids, [2, 9]);
  assert.equal(job.options.scope, 'missing');
  const items = db.tables.tgcloner_clone_job_items.filter((i) => i.job_id === job.id);
  assert.deepEqual(items.filter((i) => i.phase === 'copy').map((i) => i.source_message_ids), [[2], [9]]);
  assert.deepEqual(items.filter((i) => i.phase === 'rewrite').map((i) => i.source_message_id), [1, 2, 6, 9]);
  assert.deepEqual(items.filter((i) => i.phase === 'pin'), [], 'post 6 is pinned but already copied');
});

test('clone "missing" with nothing to do is refused; a range cannot be combined with it', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone.js');
  const tables = appendTables();
  tables.tgcloner_message_mappings = posts.map((p) => ({ source_id: SRC, destination_id: DST, source_message_id: p.source_message_id, destination_message_id: 200 + p.source_message_id, status: 'copied' }));
  tables.tgcloner_clone_job_items = [];
  global.fetch = fakeDb(tables).fetch;
  const none = await call(handler, { source_id: SRC, destination_id: DST, scope: 'missing' });
  assert.equal(none.status, 409);
  assert.equal(none.body.error, 'clone_nothing_missing');
  const ranged = await call(handler, { source_id: SRC, destination_id: DST, scope: 'missing', range: { from: 1, to: 2 } });
  assert.equal(ranged.status, 400);
});

test('preview "missing": counts only what would be posted, links to held posts are not "leaving"', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone-preview.js');
  const tables = appendTables();
  tables.tgcloner_internal_links.push({ id: 2, source_id: SRC, source_message_db_id: 'm9', source_message_id: 3 }, { id: 3, source_message_db_id: 'm9', source_id: SRC, source_message_id: 4 });
  tables.tgcloner_reader_jobs = [];
  global.fetch = fakeDb(tables).fetch;
  const r = await call(handler, { source_id: SRC, destination_id: DST, scope: 'missing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.posts, 2);
  assert.equal(r.body.units, 2);
  assert.equal(r.body.append.already_units, 3);
  assert.equal(r.body.append.partial_albums.length, 1);
  assert.equal(r.body.append.relink_old_posts, 2, 'posts 1 and 6');
  assert.deepEqual(r.body.links_leaving_range.outside, [4], 'link 9->3 resolves to the held post; 9->4 is outside');
});

test('engine in an append job: a target outside the copy set is removed at once; inside it waits', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb({
    tgcloner_settings: [{ singleton: true, scheduler_enabled: true, clone_auto_run_enabled: true }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1003925106279', private_link_id: '3925106279', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002', source_id: SRC }],
    tgcloner_source_messages: [
      { id: 'm1', source_id: SRC, source_message_id: 1, text: 'A https://t.me/c/3925106279/5 B https://t.me/c/3925106279/77', text_entities: [] },
      { id: 'm2', source_id: SRC, source_message_id: 2, text: 'C https://t.me/c/3925106279/9', text_entities: [] },
      { id: 'm5', source_id: SRC, source_message_id: 5, text: 'x', text_entities: [] },
      { id: 'm9', source_id: SRC, source_message_id: 9, text: 'y', text_entities: [] }
    ],
    tgcloner_message_mappings: [1, 2].map((n) => ({ source_id: SRC, destination_id: DST, source_message_id: n, destination_message_id: 100 + n, status: 'copied' })),
    tgcloner_destination_indexes: [],
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'append', auto_run: true, options: { scope: 'missing', copy_ids: [9] } }],
    tgcloner_clone_job_items: [
      { id: 'r1', job_id: JOB, phase: 'rewrite', status: 'queued', source_message_id: 1, source_message_ids: [1], attempts: 0, created_at: '1' },
      { id: 'r2', job_id: JOB, phase: 'rewrite', status: 'queued', source_message_id: 2, source_message_ids: [2], attempts: 0, created_at: '2' }
    ]
  });
  const edits = [];
  global.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://api.telegram.org/')) { edits.push(JSON.parse(init.body)); return Response.json({ ok: true, result: { message_id: 1 } }); }
    return db.fetch(url, init);
  };
  await runTick({ autoOnly: true });
  const r1 = db.tables.tgcloner_clone_job_items.find((i) => i.id === 'r1');
  const r2 = db.tables.tgcloner_clone_job_items.find((i) => i.id === 'r2');
  assert.equal(r1.status, 'done');
  assert.equal(r1.error_code, 'link_target_missing', 'target 77 is not in the source');
  assert.deepEqual(r1.result.deferred_by_range, [5], 'target 5 exists but this job does not copy it');
  assert.deepEqual(r1.result.deferred_missing, [77]);
  assert.equal(edits[0].text, `A ${DEFERRED_LINK_TEXT} B ${DEFERRED_LINK_TEXT}`);
  assert.equal(r2.status, 'queued', 'target 9 is in the copy set: wait for it');
});

test('engine keeps source order: a later copy waits while an earlier copy of the job is rate limited', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb({
    tgcloner_settings: [{ singleton: true, scheduler_enabled: true, clone_auto_run_enabled: true }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1001', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002', source_id: SRC }],
    tgcloner_source_messages: [1, 2].map((n) => ({ id: `m${n}`, source_id: SRC, source_message_id: n, text: 'x', text_entities: [] })),
    tgcloner_message_mappings: [],
    tgcloner_destination_indexes: [],
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'append', auto_run: true, options: { scope: 'missing', copy_ids: [1, 2] } }],
    tgcloner_clone_job_items: [1, 2].map((n) => ({ id: `c${n}`, job_id: JOB, phase: 'copy', status: 'queued', source_message_id: n, source_message_ids: [n], attempts: 0, created_at: `2026-11-29T00:00:0${n}Z` }))
  });
  const sends = [];
  global.fetch = async (url, init = {}) => {
    if (new URL(String(url)).host === 'api.telegram.org') {
      sends.push(JSON.parse(init.body));
      return Response.json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 5', parameters: { retry_after: 5 } }, { status: 429 });
    }
    return db.fetch(url, init);
  };
  await runTick({ autoOnly: true });
  const [c1, c2] = ['c1', 'c2'].map((id) => db.tables.tgcloner_clone_job_items.find((i) => i.id === id));
  assert.equal(sends.length, 1, 'only the first copy reached Telegram');
  assert.equal(c1.error_code, 'telegram_rate_limited');
  assert.equal(c2.status, 'queued');
  assert.equal(c2.error_code, 'waiting_earlier_post');
});
