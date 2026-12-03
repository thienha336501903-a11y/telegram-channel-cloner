import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb, withSupabaseEnv } from './helpers/fake-postgrest.js';
import { DEFERRED_LINK_TEXT } from '../lib/links.js';

// P3A canary 01/12: post #60 is a text post with a link preview. The Reader stores it as message_type 'other'
// with its text in `caption`; its copy is a text message, so editMessageCaption fails with "there is no caption".
const SRC = '11111111-1111-1111-1111-111111111111';
const DST = '22222222-2222-2222-2222-222222222222';
const JOB = '44444444-4444-4444-4444-444444444444';
const SRC_LINK = '3900000001';
const DST_CHAT = '-1009000000002';
const IN_RANGE = [50, 54];
const OUTSIDE = [10, 11, 12, 13, 14, 15, 16];

// 9 bare t.me links as `url` entities, mixed in-range and outside, with Vietnamese text around them.
function post60() {
  let caption = 'Món mới tuần này:\n';
  const entities = [];
  for (const id of [10, 50, 11, 12, 54, 13, 14, 15, 16]) {
    caption += `Bài ${id} `;
    const url = `https://t.me/c/${SRC_LINK}/${id}`;
    entities.push({ type: 'url', offset: caption.length, length: url.length });
    caption += `${url}\n`;
  }
  return { caption, entities };
}

function tables(messageType) {
  const { caption, entities } = post60();
  return {
    tgcloner_settings: [{ singleton: true, scheduler_enabled: false, clone_auto_run_enabled: false, clone_index_enabled: false }],
    tgcloner_sources: [{ id: SRC, chat_id: `-100${SRC_LINK}`, private_link_id: SRC_LINK, username: null }],
    tgcloner_destinations: [{ id: DST, chat_id: DST_CHAT, source_id: SRC, active: false }],
    tgcloner_source_messages: [
      { id: 'm60', source_id: SRC, source_message_id: 60, message_type: messageType, text: null, text_entities: [], caption, caption_entities: entities },
      ...[...OUTSIDE, ...IN_RANGE].map((n) => ({ id: `m${n}`, source_id: SRC, source_message_id: n, message_type: 'photo', text: null, caption: null }))
    ],
    tgcloner_message_mappings: [[50, 201], [54, 205], [60, 211]].map(([n, d]) => ({ source_id: SRC, destination_id: DST, source_message_id: n, destination_message_id: d, status: 'copied' })),
    tgcloner_destination_indexes: [],
    tgcloner_clone_jobs: [{ id: JOB, source_id: SRC, destination_id: DST, status: 'running', mode: 'full_clone', auto_run: false, options: { range: { from: 50, to: 60 } } }],
    tgcloner_clone_job_items: [{ id: 'r60', job_id: JOB, phase: 'rewrite', status: 'queued', source_message_id: 60, source_message_ids: [60], attempts: 1, error_code: 'telegram_rejected', created_at: '1' }]
  };
}

// `copyIs` is what the destination message really is; Telegram refuses the other edit method.
function fakeTelegram(db, copyIs) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    if (new URL(String(url)).host !== 'api.telegram.org') return db.fetch(url, init);
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'editMessageCaption' && copyIs === 'text') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: there is no caption in the message to edit' }, { status: 400 });
    if (method === 'editMessageText' && copyIs === 'caption') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: there is no text in the message to edit' }, { status: 400 });
    if (method === 'editMessageText' && copyIs === 'caption_same') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: there is no text in the message to edit' }, { status: 400 });
    if (method === 'editMessageCaption' && copyIs === 'caption_same') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message' }, { status: 400 });
    if (method === 'editMessageText' && copyIs === 'gone') return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: body.message_id } });
  };
  return calls;
}

async function run(t, messageType, copyIs) {
  withSupabaseEnv(t, { TELEGRAM_BOT_TOKEN: 'test-token', CLONE_MIN_DESTINATION_DELAY_MS: '1000' });
  const { runTick } = await import('../lib/engine.js');
  const db = fakeDb(tables(messageType));
  const calls = fakeTelegram(db, copyIs);
  await runTick({ jobId: JOB });
  return { calls, item: db.tables.tgcloner_clone_job_items.find((i) => i.id === 'r60'), db };
}

function assertRewritten(body, field, entitiesField) {
  const text = body[field];
  const entities = body[entitiesField];
  // 2 in-range links now open the destination copies; 7 outside links are replaced, the text around them stays.
  assert.equal(entities.length, 2);
  assert.deepEqual(entities.map((e) => text.slice(e.offset, e.offset + e.length)), ['https://t.me/c/9000000002/201', 'https://t.me/c/9000000002/205']);
  assert.ok(entities.every((e) => e.type === 'url'));
  assert.equal(text.split(DEFERRED_LINK_TEXT).length - 1, 7);
  assert.equal(text.includes(`t.me/c/${SRC_LINK}/`), false, 'no link to the source channel is left');
  assert.ok(text.startsWith('Món mới tuần này:\nBài 10 '));
  for (const id of [10, 50, 11, 12, 54, 13, 14, 15, 16]) assert.ok(text.includes(`Bài ${id} `));
}

test("rewrite of a link-preview text post stored as 'other' + caption: editMessageText, preview kept, never editMessageCaption", async (t) => {
  const { calls, item } = await run(t, 'other', 'text');
  assert.deepEqual(calls.map((c) => c.method), ['editMessageText']);
  assert.equal(calls[0].body.message_id, 211);
  assert.deepEqual(calls[0].body.link_preview_options, { is_disabled: false });
  assertRewritten(calls[0].body, 'text', 'entities');
  assert.equal(item.status, 'done');
  assert.equal(item.error_code, 'link_deferred');
  assert.deepEqual(item.result.deferred_by_range.sort((a, b) => a - b), OUTSIDE);
});

test('a known media kind rejected with "no caption" does not switch: the mapping may point at the wrong message', async (t) => {
  const { calls, item } = await run(t, 'document', 'text');
  assert.deepEqual(calls.map((c) => c.method), ['editMessageCaption']);
  assert.equal(item.status, 'queued');
  assert.equal(item.error_code, 'telegram_rejected');
});

test("'other' switched to editMessageCaption that answers \"not modified\" is done", async (t) => {
  const { calls, item } = await run(t, 'other', 'caption_same');
  assert.deepEqual(calls.map((c) => c.method), ['editMessageText', 'editMessageCaption']);
  assert.equal(item.status, 'done');
});

test("the reverse: 'other' that is really a caption ('no text') switches to editMessageCaption", async (t) => {
  const { calls, item } = await run(t, 'other', 'caption');
  assert.deepEqual(calls.map((c) => c.method), ['editMessageText', 'editMessageCaption']);
  assertRewritten(calls[1].body, 'caption', 'caption_entities');
  assert.equal(item.status, 'done');
});

test('any other Telegram rejection is not retried with the other method: item queued for retry as before', async (t) => {
  const { calls, item, db } = await run(t, 'other', 'gone');
  assert.deepEqual(calls.map((c) => c.method), ['editMessageText']);
  assert.equal(item.status, 'queued');
  assert.equal(item.error_code, 'telegram_rejected');
  assert.equal(item.attempts, 2);
  assert.equal(db.tables.tgcloner_message_mappings.length, 3, 'no mapping written');
});
