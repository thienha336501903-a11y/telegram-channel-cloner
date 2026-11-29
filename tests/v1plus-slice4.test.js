import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSessionCookie } from '../lib/auth.js';
import { fakeDb, withSupabaseEnv } from './helpers/fake-postgrest.js';

function call(handler, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: 'POST', headers: { cookie: createSessionCookie().split(';')[0] } });
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
import { BACK_LINK_LABEL, INDEX_MAX_CHARS, INDEX_MAX_LINKS, planIndex, renderMainPart, withBackLink } from '../lib/clone-index.js';

// V1+ slice 4: appendix at the end of the destination (design §7).
const SRC = '11111111-1111-1111-1111-111111111111';
const DST = '22222222-2222-2222-2222-222222222222';
const JOB = '44444444-4444-4444-4444-444444444444';
const source = { title: 'Khoá Bánh' };
const destination = { chat_id: '-1004492904064', username: null };

function course(n) {
  const messages = Array.from({ length: n }, (_, i) => ({ source_message_id: i + 1, text: `Bài số ${i + 1} — làm bánh rất ngon\nchi tiết`, media_group_id: null }));
  const mappings = messages.map((m) => ({ source_message_id: m.source_message_id, destination_message_id: 100 + m.source_message_id, status: 'copied' }));
  return { messages, mappings };
}

test('one part: source order (even if destination ids are not), albums as one entry, links to the destination', () => {
  const messages = [
    { source_message_id: 1, text: 'Giới thiệu https://t.me/c/1/2' },
    { source_message_id: 2, caption: 'Album bột', media_group_id: 'A' }, { source_message_id: 3, media_group_id: 'A' },
    { source_message_id: 4, text: 'Bài import muộn' }
  ];
  const mappings = [[1, 10], [2, 11], [3, 12], [4, 9]].map(([s, d]) => ({ source_message_id: s, destination_message_id: d, status: 'copied' }));
  const plan = planIndex({ source, destination, messages, mappings });
  assert.equal(plan.parts.length, 1);
  const p = plan.parts[0];
  assert.match(p.text, /01\. Giới thiệu\n02\. Album bột \(2 bài\)\n03\. Bài import muộn$/);
  assert.ok(!p.text.includes('t.me/c/1/2'), 'source links never appear in titles');
  assert.deepEqual(p.entities.map((e) => e.url), ['https://t.me/c/4492904064/10', 'https://t.me/c/4492904064/11', 'https://t.me/c/4492904064/9']);
  for (const e of p.entities) assert.ok(p.text.slice(e.offset, e.offset + e.length).length > 0);
  assert.equal(plan.highWatermark, 4);
  assert.equal(planIndex({ source, destination, messages, mappings }).hash, plan.hash, 'hash is stable');
  assert.equal(planIndex({ source, destination, messages, mappings, exclude: new Set([4]) }).parts[0].entities.length, 2, 'a source appendix is left out');
});

test('n parts when one does not fit: every part within limits, part 1 links every other part, back links', () => {
  const { messages, mappings } = course(250);
  const plan = planIndex({ source, destination, messages, mappings });
  assert.ok(plan.parts.length >= 3);
  const [main, ...rest] = plan.parts;
  assert.equal(main.main, true);
  for (const p of rest) {
    assert.ok(p.text.length <= INDEX_MAX_CHARS);
    assert.ok(p.entities.length + 1 <= INDEX_MAX_LINKS, 'room for the back link');
  }
  assert.equal(rest.reduce((n, p) => n + p.entities.length, 0), 250, 'every post listed exactly once');
  assert.equal(main.refs.at(-1).to, 250);
  const ids = plan.parts.map((_, i) => 900 + i);
  const body = renderMainPart(main, ids, destination);
  assert.deepEqual(body.entities.map((e) => e.url), rest.map((_, i) => `https://t.me/c/4492904064/${901 + i}`));
  const back = withBackLink(rest[0], 900, destination);
  const last = back.entities.at(-1);
  assert.equal(back.text.slice(last.offset, last.offset + last.length), BACK_LINK_LABEL);
  assert.equal(last.url, 'https://t.me/c/4492904064/900');
});

function indexTables({ copies = 'done', active = false, current = null, n = 3 } = {}) {
  const { messages, mappings } = course(n);
  return {
    tgcloner_settings: [{ singleton: true, scheduler_enabled: true, clone_auto_run_enabled: true, clone_index_enabled: true }],
    tgcloner_sources: [{ id: SRC, chat_id: '-1001', title: 'Khoá Bánh', username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: destination.chat_id, source_id: SRC, active }],
    tgcloner_source_messages: messages.map((m) => ({ ...m, id: `m${m.source_message_id}`, source_id: SRC })),
    tgcloner_message_mappings: mappings.map((m) => ({ ...m, source_id: SRC, destination_id: DST })),
    tgcloner_destination_indexes: current ? [current] : [],
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'full_clone', auto_run: false, options: { index: true } }],
    tgcloner_clone_job_items: messages.map((m, i) => ({ id: `c${i}`, job_id: JOB, phase: 'copy', status: copies, source_message_id: m.source_message_id, source_message_ids: [m.source_message_id], created_at: `2026-11-29T00:00:0${i}Z` }))
  };
}

// Telegram stub: numbered sends, pins, edits; getChat returns what was really pinned.
function telegramStub(db, { firstId = 500, failSend = null } = {}) {
  const log = { sends: [], edits: [], pins: [], unpins: [] };
  const sent = new Map();
  let next = firstId;
  let pinned = null;
  const fetch = async (url, init = {}) => {
    if (new URL(String(url)).host !== 'api.telegram.org') return db.fetch(url, init);
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    if (method === 'sendMessage') {
      if (failSend && failSend(log.sends.length)) { log.sends.push(body); throw new TypeError('fetch failed'); }
      const message = { message_id: next++, chat: { id: Number(body.chat_id) }, text: body.text, entities: body.entities };
      sent.set(message.message_id, message);
      log.sends.push(body);
      return Response.json({ ok: true, result: message });
    }
    if (method === 'editMessageText') { log.edits.push(body); if (sent.has(body.message_id)) Object.assign(sent.get(body.message_id), { text: body.text, entities: body.entities }); return Response.json({ ok: true, result: { message_id: body.message_id } }); }
    if (method === 'pinChatMessage') { log.pins.push(body); pinned = body.message_id; return Response.json({ ok: true, result: true }); }
    if (method === 'unpinChatMessage') { log.unpins.push(body); return Response.json({ ok: true, result: true }); }
    if (method === 'getChat') return Response.json({ ok: true, result: { id: Number(body.chat_id), pinned_message: pinned ? sent.get(pinned) : undefined } });
    throw new Error(`unexpected telegram ${method}`);
  };
  return { fetch, log };
}

test('cycle: start after the last copy, post, pin, verify, become current; nothing posted twice', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
  const { maybeStartIndex } = await import('../lib/clone-index-engine.js');
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(indexTables());
  const tg = telegramStub(db);
  global.fetch = tg.fetch;
  const started = await maybeStartIndex({ id: JOB });
  assert.equal(started.started, true, JSON.stringify(started));
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_already_started');
  await runTick({ jobId: JOB });
  const row = db.tables.tgcloner_destination_indexes[0];
  assert.equal(row.status, 'current');
  assert.deepEqual(row.part_message_ids, [500]);
  assert.equal(tg.log.sends.length, 1);
  assert.deepEqual(tg.log.pins.map((p) => p.message_id), [500]);
  const fin = db.tables.tgcloner_clone_job_items.find((i) => i.phase === 'index_finalize');
  assert.equal(fin.status, 'done');
  await runTick({ jobId: JOB });
  assert.equal(tg.log.sends.length, 1, 'a second tick posts nothing');
  const { summarize } = await import('../server/admin/clone-job.js');
  const p = summarize(db.tables.tgcloner_clone_jobs[0], db.tables.tgcloner_clone_job_items);
  assert.equal(p.index.state, 'current');
  assert.equal(p.state, 'complete');
});

test('n parts are posted n..2 then 1; parts 2..n get the back link; the old appendix becomes a pointer', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000', CLONE_MAX_WRITES_PER_TICK: '20' });
  const { maybeStartIndex } = await import('../lib/clone-index-engine.js');
  const { runTick } = await import('../lib/engine.js');
  const old = { id: 'old-index', destination_id: DST, status: 'current', part_count: 1, part_message_ids: [400], content_hash: 'a'.repeat(64) };
  const db = fakeDb(indexTables({ n: 250, current: old }));
  const tg = telegramStub(db);
  global.fetch = tg.fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).started, true);
  for (let i = 0; i < 6 && db.tables.tgcloner_destination_indexes.find((r) => r.id !== 'old-index')?.status !== 'current'; i++) {
    for (const item of db.tables.tgcloner_clone_job_items) if (item.status === 'queued') item.retry_after = null;
    await runTick({ jobId: JOB });
  }
  const row = db.tables.tgcloner_destination_indexes.find((r) => r.id !== 'old-index');
  assert.equal(row.status, 'current');
  const n = row.part_count;
  assert.ok(n >= 3);
  // Sends: part n first ... part 1 last.
  assert.match(tg.log.sends[0].text, new RegExp(`phần ${n}/${n}`));
  assert.match(tg.log.sends.at(-1).text, /Mục lục gồm/);
  assert.equal(tg.log.sends.length, n, 'each part exactly once');
  assert.ok(row.part_message_ids[0] > Math.max(...row.part_message_ids.slice(1)), 'part 1 is the newest');
  const backs = tg.log.edits.filter((e) => e.text.endsWith(BACK_LINK_LABEL));
  assert.equal(backs.length, n - 1);
  assert.equal(old.status, 'superseded');
  assert.ok(tg.log.edits.some((e) => e.message_id === 400 && /Mục lục đã cập nhật/.test(e.text)), 'old part 1 points to the new one');
  assert.deepEqual(tg.log.unpins.map((u) => u.message_id), [400]);
});

test('start is refused while a copy is unclear, while live mirror is on, and for missing copies unless agreed', async (t) => {
  withSupabaseEnv(t);
  const { maybeStartIndex } = await import('../lib/clone-index-engine.js');
  let tables = indexTables();
  tables.tgcloner_clone_job_items[0].status = 'needs_check';
  global.fetch = fakeDb(tables).fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_blocked_needs_check');
  global.fetch = fakeDb(indexTables({ active: true })).fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_blocked_live_mirror');
  global.fetch = fakeDb(indexTables({ copies: 'queued' })).fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_waiting_copies');
  tables = indexTables();
  tables.tgcloner_clone_job_items[1].status = 'failed';
  const db = fakeDb(tables);
  global.fetch = db.fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_blocked_missing_copies');
  assert.equal((await maybeStartIndex({ id: JOB }, { allowMissing: true })).started, true);
  const settings = indexTables();
  settings.tgcloner_settings[0].clone_index_enabled = false;
  global.fetch = fakeDb(settings).fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_disabled');
});

test('an unclear appendix send becomes needs_check and is never re-posted; "exists" records the part', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
  const { maybeStartIndex } = await import('../lib/clone-index-engine.js');
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(indexTables());
  const tg = telegramStub(db, { failSend: (i) => i === 0 });
  global.fetch = tg.fetch;
  await maybeStartIndex({ id: JOB });
  await runTick({ jobId: JOB });
  const post = db.tables.tgcloner_clone_job_items.find((i) => i.phase === 'index_post');
  assert.equal(post.status, 'needs_check');
  assert.equal(post.error_code, 'ambiguous_send');
  for (const item of db.tables.tgcloner_clone_job_items) if (item.status === 'queued') item.retry_after = null;
  await runTick({ jobId: JOB });
  assert.equal(tg.log.sends.length, 1, 'no automatic second send');
  assert.equal(db.tables.tgcloner_destination_indexes[0].status, 'posting', 'finalize waits');
  const { default: handler, summarize } = await import('../server/admin/clone-job.js');
  assert.equal(summarize(db.tables.tgcloner_clone_jobs[0], db.tables.tgcloner_clone_job_items).state, 'needs_check');
  // A copied course post (101..103) or an old post would get its text replaced by the appendix (I6): refused.
  for (const [id, error] of [[102, 'resolve_link_is_other_post'], [50, 'resolve_link_too_old']]) {
    const bad = await call(handler, { job_id: JOB, action: 'resolve', item_id: post.id, resolution: 'exists', links: [`https://t.me/c/4492904064/${id}`] });
    assert.equal(bad.status, 409, JSON.stringify(bad.body));
    assert.equal(bad.body.error, error);
    assert.equal(post.status, 'needs_check');
  }
  const r = await call(handler, { job_id: JOB, action: 'resolve', item_id: post.id, resolution: 'exists', links: ['https://t.me/c/4492904064/777'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(db.tables.tgcloner_destination_indexes[0].part_message_ids, [777]);
  assert.equal(post.status, 'done');
  assert.equal(tg.log.sends.length, 1, 'resolving never sends');
});

test('nothing new to list: no post, and the report counts the current appendix as this job\'s', async (t) => {
  withSupabaseEnv(t);
  const { maybeStartIndex } = await import('../lib/clone-index-engine.js');
  const { summarize } = await import('../server/admin/clone-job.js');
  const { messages, mappings } = course(3);
  const hash = planIndex({ source, destination, messages, mappings }).hash;
  const db = fakeDb(indexTables({ current: { id: 'cur', destination_id: DST, status: 'current', part_count: 1, part_message_ids: [400], content_hash: hash } }));
  global.fetch = db.fetch;
  assert.equal((await maybeStartIndex({ id: JOB })).reason, 'index_unchanged');
  const job = db.tables.tgcloner_clone_jobs[0];
  assert.equal(job.options.index_unchanged, true);
  assert.equal(summarize({ ...job, status: 'done' }, db.tables.tgcloner_clone_job_items).state, 'complete');
});

test('abandoning an appendix with no current one unpins its part 1', async (t) => {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token' });
  const { abandonIndex } = await import('../lib/clone-index-engine.js');
  const db = fakeDb(indexTables());
  db.tables.tgcloner_destination_indexes.push({ id: 'dở', destination_id: DST, job_id: JOB, status: 'posting', part_count: 2, part_message_ids: [601, 600] });
  const tg = telegramStub(db);
  global.fetch = tg.fetch;
  const r = await abandonIndex(db.tables.tgcloner_clone_jobs[0], { timeoutMs: 1000 });
  assert.equal(r.abandoned, true);
  assert.deepEqual(tg.log.unpins.map((u) => u.message_id), [601]);
  assert.equal(tg.log.edits.length, 0, 'no current appendix to point to');
});

test('wizard: pasted links are split on spaces and commas only (not on the letter s)', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const source = html.match(/raw\.split\((\/[^/]+\/)\)/)?.[1];
  assert.ok(source, 'split regex found');
  const re = new RegExp(source.slice(1, -1)); // the literal from the page
  assert.deepEqual('https://t.me/c/1/45, https://t.me/c/1/46 https://t.me/c/1/47'.split(re).filter(Boolean),
    ['https://t.me/c/1/45', 'https://t.me/c/1/46', 'https://t.me/c/1/47']);
});

test('report: an appendix part waiting on its fence does not hide a needs_check part', async () => {
  const { summarize } = await import('../server/admin/clone-job.js');
  const items = [
    { phase: 'copy', status: 'done', source_message_ids: [1] },
    { phase: 'index_post', status: 'needs_check', source_message_ids: [], result: { part: 3 } },
    { phase: 'index_post', status: 'queued', error_code: 'index_part_order', source_message_ids: [], result: { part: 1 } },
    { phase: 'index_finalize', status: 'queued', source_message_ids: [] }
  ];
  assert.equal(summarize({ status: 'running', options: { index: true } }, items).state, 'needs_check');
});

test('report: an appendix that was asked for but not created is not "complete"', async () => {
  const { summarize } = await import('../server/admin/clone-job.js');
  const items = [{ phase: 'copy', status: 'done', source_message_ids: [1] }];
  assert.equal(summarize({ status: 'done', options: { index: true } }, items).state, 'partial');
  assert.equal(summarize({ status: 'done', options: {} }, items).state, 'complete');
});
