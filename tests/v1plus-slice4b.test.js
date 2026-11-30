import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSessionCookie } from '../lib/auth.js';
import { fakeDb, withSupabaseEnv } from './helpers/fake-postgrest.js';
import { sourceIndexCandidates } from '../lib/clone-plan.js';

// V1+ slice 4b: a source appendix (design §7) is suggested, confirmed by the admin, not copied, and replaced by
// the new appendix: its mapping points at part 1 and posts linking to it are edited again.
const SRC = '11111111-1111-1111-1111-111111111111';
const DST = '22222222-2222-2222-2222-222222222222';

function call(handler, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: 'POST', headers: { cookie: createSessionCookie().split(';')[0] } });
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

// Posts 1..8 are lessons. 9 = "MỤC LỤC" linking 1..6. 10 = text linking 1..4 + 3 missing posts (< 80%).
// 11 = a photo caption linking 1..6 (not a text post). Post 2 links to the appendix 9.
const lessons = Array.from({ length: 8 }, (_, i) => ({ id: `m${i + 1}`, source_message_id: i + 1, message_type: 'text', text: `Bài ${i + 1}` }));
const posts = [
  ...lessons,
  { id: 'm9', source_message_id: 9, message_type: 'text', text: '📚 MỤC LỤC khoá học\n1. Bài 1 ...', is_pinned: true },
  { id: 'm10', source_message_id: 10, message_type: 'text', text: 'Tổng hợp\nlink' },
  { id: 'm11', source_message_id: 11, message_type: 'photo', caption: 'Mục lục ảnh' }
];
const link = (holder, target) => ({ source_message_db_id: `m${holder}`, source_message_id: target });
const links = [
  ...[1, 2, 3, 4, 5, 6].map((t) => link(9, t)),
  ...[1, 2, 3, 4, 97, 98, 99].map((t) => link(10, t)),
  ...[1, 2, 3, 4, 5, 6].map((t) => link(11, t)),
  link(2, 9)
];

test('candidates: text posts with >= 5 links, >= 80% to real posts; index-like title and pin rank first', () => {
  const c = sourceIndexCandidates(posts, links);
  assert.deepEqual(c.map((x) => x.source_message_id), [9], '10 has 4/7 real links, 11 is a photo, 2 has 1 link');
  assert.equal(c[0].titled, true);
  assert.equal(c[0].pinned, true);
  assert.equal(c[0].links, 6);
  const plain = [...lessons, { id: 'm12', source_message_id: 12, message_type: 'text', text: 'Danh sách' }, { id: 'm13', source_message_id: 13, message_type: 'text', text: 'MỤC LỤC' }];
  const more = [...[1, 2, 3, 4, 5, 6, 7].map((t) => link(12, t)), ...[1, 2, 3, 4, 5].map((t) => link(13, t))];
  assert.deepEqual(sourceIndexCandidates(plain, more).map((x) => x.source_message_id), [13, 12], 'a title beats more links');
});

function tables({ mapped = [] } = {}) {
  return {
    tgcloner_settings: [{ singleton: true, clone_auto_run_enabled: false, clone_index_enabled: true }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1001111', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: '-1002222', source_id: SRC }],
    tgcloner_source_messages: posts.map((p) => ({ has_internal_links: p.id === 'm2', is_pinned: false, media_group_id: null, ...p, source_id: SRC })),
    tgcloner_internal_links: links.map((l, i) => ({ id: i + 1, source_id: SRC, ...l })),
    tgcloner_message_mappings: mapped.map((n) => ({ source_id: SRC, destination_id: DST, source_message_id: n, destination_message_id: 100 + n, status: 'copied' })),
    tgcloner_clone_jobs: [],
    tgcloner_clone_job_items: []
  };
}

test('clone: a confirmed source appendix is not copied, pinned or rewritten; anything else is refused', async (t) => {
  withSupabaseEnv(t);
  const { default: handler } = await import('../server/admin/clone.js');
  let db = fakeDb(tables());
  global.fetch = db.fetch;
  const r = await call(handler, { source_id: SRC, destination_id: DST, max_messages: 20, index: true, source_index_message_id: 9 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const job = db.tables.tgcloner_clone_jobs[0];
  assert.equal(job.options.source_index_message_id, 9);
  const items = db.tables.tgcloner_clone_job_items;
  assert.equal(items.some((i) => i.source_message_ids.includes(9)), false, 'post 9 has no item at all');
  assert.equal(items.filter((i) => i.phase === 'copy').length, 10);

  for (const [body, status, error] of [
    [{ source_index_message_id: 10 }, 400, 'source_index_not_candidate'],
    [{ source_index_message_id: 9, index: false }, 400, 'source_index_needs_index']
  ]) {
    db = fakeDb(tables());
    global.fetch = db.fetch;
    const bad = await call(handler, { source_id: SRC, destination_id: DST, max_messages: 20, index: true, ...body });
    assert.equal(bad.status, status, JSON.stringify(bad.body));
    assert.equal(bad.body.error, error);
    assert.equal(db.tables.tgcloner_clone_jobs.length, 0);
  }
  // Already copied as an ordinary post: its mapping is never overwritten.
  db = fakeDb(tables({ mapped: [9] }));
  global.fetch = db.fetch;
  const held = await call(handler, { source_id: SRC, destination_id: DST, max_messages: 20, index: true, source_index_message_id: 9 });
  assert.equal(held.body.error, 'source_index_already_copied');
  // Index switched off by the Owner: refused, nothing created.
  const off = tables();
  off.tgcloner_settings[0].clone_index_enabled = false;
  db = fakeDb(off);
  global.fetch = db.fetch;
  const r2 = await call(handler, { source_id: SRC, destination_id: DST, max_messages: 20, index: true, source_index_message_id: 9 });
  assert.equal(r2.body.error, 'source_index_needs_index');
  assert.equal(db.tables.tgcloner_clone_jobs.length, 0);
});

test('cycle: the link to the source appendix is held back, then points at part 1; the appendix lists 10 posts', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000', CLONE_MAX_WRITES_PER_TICK: '40' });
  const { default: handler } = await import('../server/admin/clone.js');
  const { runTick } = await import('../lib/engine.js');
  const { maybeStartIndex } = await import('../lib/clone-index-engine.js');
  const db = fakeDb(tables());
  const sends = [];
  const edits = [];
  let next = 500;
  let pinned = null;
  const sent = new Map();
  global.fetch = async (url, init = {}) => {
    if (new URL(String(url)).host !== 'api.telegram.org') return db.fetch(url, init);
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    if (method === 'copyMessage') return Response.json({ ok: true, result: { message_id: next++ } });
    if (method === 'sendMessage') { const m = { message_id: next++, chat: { id: Number(body.chat_id) }, text: body.text, entities: body.entities }; sent.set(m.message_id, m); sends.push(body); return Response.json({ ok: true, result: m }); }
    if (method === 'editMessageText' || method === 'editMessageCaption') { edits.push(body); return Response.json({ ok: true, result: { message_id: body.message_id } }); }
    if (method === 'pinChatMessage') { pinned = body.message_id; return Response.json({ ok: true, result: true }); }
    if (method === 'getChat') return Response.json({ ok: true, result: { id: -1002222, pinned_message: pinned ? sent.get(pinned) : undefined } });
    throw new Error(`unexpected telegram ${method}`);
  };
  const r = await call(handler, { source_id: SRC, destination_id: DST, max_messages: 20, index: true, source_index_message_id: 9 });
  const jobId = r.body.job_id;
  // Post 2's text "Bài 2" has no entity in this fixture: give it a real link to the appendix 9.
  const m2 = db.tables.tgcloner_source_messages.find((m) => m.id === 'm2');
  Object.assign(m2, { text: 'Xem mục lục', text_entities: [{ type: 'text_link', offset: 4, length: 7, url: 'https://t.me/c/1111/9' }] });
  db.tables.tgcloner_sources[0].private_link_id = '1111';
  for (let i = 0; i < 8; i++) {
    for (const item of db.tables.tgcloner_clone_job_items) if (item.status === 'queued') item.retry_after = null;
    await runTick({ jobId });
    if (!db.tables.tgcloner_clone_job_items.some((x) => x.phase.startsWith('index_'))) await maybeStartIndex({ id: jobId });
  }
  const rewrites = db.tables.tgcloner_clone_job_items.filter((i) => i.phase === 'rewrite' && i.source_message_id === 2);
  assert.equal(rewrites[0].error_code, 'link_deferred', 'first edit holds the link back');
  assert.deepEqual(rewrites[0].result.deferred_to_index, [9]);
  assert.deepEqual(rewrites[0].result.deferred_by_range, [], 'not counted as "outside the range"');
  const row = db.tables.tgcloner_destination_indexes[0];
  assert.equal(row.status, 'current');
  const main = row.part_message_ids[0];
  assert.match(sends.at(-1).text, /10 bài đăng · 10 mục/, 'the source appendix itself is no entry');
  assert.equal(db.tables.tgcloner_message_mappings.some((m) => m.source_message_id === 9), false,
    'no mapping for the source appendix: nothing may treat part 1 as a copied post');
  assert.equal(rewrites.length, 2, 'post 2 is edited again after the appendix');
  assert.equal(rewrites[1].status, 'done');
  const last = edits.filter((e) => e.text === 'Xem mục lục').at(-1);
  assert.equal(last.entities.find((e) => e.type === 'text_link')?.url, `https://t.me/c/2222/${main}`);

  // A rewrite of the source appendix itself (live mirror edit, older code) never edits part 1.
  const editsBefore = edits.length;
  db.tables.tgcloner_clone_job_items.push({ id: 'r9', job_id: jobId, phase: 'rewrite', status: 'queued', source_message_id: 9, source_message_ids: [9], created_at: '2030-01-01T00:00:00Z' });
  await runTick({ jobId });
  const r9 = db.tables.tgcloner_clone_job_items.find((i) => i.id === 'r9');
  assert.equal(r9.status, 'skipped');
  assert.equal(r9.error_code, 'source_index_not_copied');
  assert.equal(edits.slice(editsBefore).some((e) => e.message_id === main), false);

  // Cycle 2 (Clone bổ sung): a new lesson and a second source appendix. Neither appendix is copied, no
  // mapping conflict, the new appendix becomes part 1 and the old one a pointer.
  db.tables.tgcloner_source_messages.push(
    { id: 'm12', source_id: SRC, source_message_id: 12, message_type: 'text', text: 'Bài 12', has_internal_links: false, is_pinned: false, media_group_id: null },
    { id: 'm13', source_id: SRC, source_message_id: 13, message_type: 'text', text: 'MỤC LỤC mới', has_internal_links: false, is_pinned: false, media_group_id: null }
  );
  db.tables.tgcloner_internal_links.push(...[1, 2, 3, 4, 12].map((t, i) => ({ id: 100 + i, source_id: SRC, source_message_db_id: 'm13', source_message_id: t })), { id: 200, source_id: SRC, source_message_db_id: 'm9', source_message_id: 12 });
  const r2 = await call(handler, { source_id: SRC, destination_id: DST, max_messages: 20, index: true, scope: 'missing', source_index_message_id: 13 });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const job2 = r2.body.job_id;
  const items2 = db.tables.tgcloner_clone_job_items.filter((i) => i.job_id === job2);
  assert.deepEqual(items2.filter((i) => i.phase === 'copy').map((i) => i.source_message_ids), [[12]], 'only the new lesson: 9 and 13 stay uncopied');
  assert.equal(items2.some((i) => i.source_message_ids.includes(9) || i.source_message_ids.includes(13)), false);
  for (let i = 0; i < 8; i++) {
    for (const item of db.tables.tgcloner_clone_job_items) if (item.status === 'queued') item.retry_after = null;
    await runTick({ jobId: job2 });
    if (!db.tables.tgcloner_clone_job_items.some((x) => x.job_id === job2 && x.phase.startsWith('index_'))) await maybeStartIndex({ id: job2 });
  }
  const rows = db.tables.tgcloner_destination_indexes;
  assert.deepEqual(rows.map((x) => x.status), ['superseded', 'current']);
  assert.equal(db.tables.tgcloner_clone_job_items.filter((i) => i.job_id === job2).every((i) => ['done', 'skipped'].includes(i.status)), true);
  assert.ok(edits.some((e) => e.message_id === main && /Mục lục đã cập nhật/.test(e.text)), 'old part 1 points to the new one');
  assert.equal(db.tables.tgcloner_message_mappings.some((m) => [9, 13].includes(m.source_message_id)), false);
  const newMain = rows[1].part_message_ids[0];
  const relinked = edits.filter((e) => e.text === 'Xem mục lục').at(-1);
  assert.equal(relinked.entities.find((e) => e.type === 'text_link')?.url, `https://t.me/c/2222/${newMain}`, 'links to the earlier source appendix follow the new part 1');

  // Verify: source appendices are replaced, not missing; links to them resolve.
  const { default: verify } = await import('../server/admin/verify.js');
  const report = await new Promise((resolve, reject) => {
    const req = { method: 'GET', query: { destination_id: DST }, headers: { cookie: createSessionCookie().split(';')[0] } };
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve(JSON.parse(text)); } };
    Promise.resolve(verify(req, res)).catch(reject);
  });
  assert.deepEqual(report.missing_message_ids.filter((id) => [9, 13].includes(id)), []);
  assert.deepEqual(report.unresolved_link_targets.filter((id) => [9, 13].includes(id)), []);
});
