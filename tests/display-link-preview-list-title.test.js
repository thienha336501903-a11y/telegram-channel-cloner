import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { normalizeReaderMessage } from '../lib/source-message.js';
import { planIndex } from '../lib/clone-index.js';

// P3A follow-ups (03/12): a Reader link-preview post is stored as text; an appendix entry for a post that
// only lists other posts is named "Danh sách bài (N link)" instead of after its first entry.
const SRC = '11111111-1111-1111-1111-111111111111';
const preview = { source_message_id: 60, message_type: 'other', text: null, text_entities: [], caption: 'Bài 1 https://t.me/c/3900000001/10', caption_entities: [{ type: 'url', offset: 6, length: 28 }], raw_message: { from_reader: true } };

test('normalizeReaderMessage: only an Reader "other" with caption and no text becomes text', () => {
  const n = normalizeReaderMessage(preview);
  assert.equal(n.message_type, 'text');
  assert.equal(n.text, preview.caption);
  assert.deepEqual(n.text_entities, preview.caption_entities);
  assert.equal(n.caption, null);
  assert.deepEqual(n.caption_entities, []);
  for (const keep of [
    { ...preview, message_type: 'photo' },
    { ...preview, message_type: 'document' },
    { ...preview, caption: null },
    { ...preview, caption: '' },
    { ...preview, text: 'x' },
    { source_message_id: 1, message_type: 'text', text: 'x' }
  ]) assert.equal(normalizeReaderMessage(keep), keep);
});

function withEnv(t) {
  const names = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'TELEGRAM_BOT_TOKEN', 'READER_INGEST_SECRET', 'READER_CHANNEL_ALLOWLIST', 'TGCLONER_READER_NO_SOURCE_MUTATION', 'TGCLONER_READER_ALLOW_SOURCE_MUTATION'];
  const old = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  const oldFetch = global.fetch;
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SECRET_KEY = ['sb', 'secret', 'display_fix_test_key'].join('_');
  process.env.TELEGRAM_BOT_TOKEN = '123:test';
  process.env.READER_INGEST_SECRET = 'display-fix-secret-0123456789abcdef';
  for (const n of ['SUPABASE_SERVICE_ROLE_KEY', 'READER_CHANNEL_ALLOWLIST', 'TGCLONER_READER_NO_SOURCE_MUTATION', 'TGCLONER_READER_ALLOW_SOURCE_MUTATION']) delete process.env[n];
  t.after(() => {
    global.fetch = oldFetch;
    for (const n of names) { if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n]; }
  });
}

test('ingest stores a Reader link-preview post as text, links still indexed, no Telegram call', async (t) => {
  withEnv(t);
  const saved = [];
  const links = [];
  const telegram = [];
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (new URL(u).hostname === 'api.telegram.org') { telegram.push(u); return Response.json({ ok: true, result: true }); }
    const table = u.split('/rest/v1/')[1].split('?')[0];
    const method = init.method || 'GET';
    if (table === 'tgcloner_sources' && method === 'GET') return Response.json([{ id: SRC, chat_id: '-1003900000001', private_link_id: '3900000001', username: null }]);
    if (table === 'tgcloner_source_messages' && method === 'POST') { saved.push(JSON.parse(init.body)); return Response.json([{ id: 'row-60' }], { status: 201 }); }
    if (table === 'tgcloner_internal_links' && method === 'POST') { links.push(...[].concat(JSON.parse(init.body))); return new Response(null, { status: 201 }); }
    if (method === 'GET') return Response.json([]);
    return new Response(method === 'PATCH' || method === 'DELETE' ? '[]' : null, { status: method === 'POST' ? 201 : 200 });
  };
  const { default: handler } = await import('../api/reader/ingest.js');
  const r = await new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ source_id: SRC, messages: [preview] }))]);
    Object.assign(req, { method: 'POST', headers: { authorization: `Bearer ${process.env.READER_INGEST_SECRET}` } });
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = [].concat(saved[0])[0];
  assert.equal(row.message_type, 'text');
  assert.equal(row.text, preview.caption);
  assert.deepEqual(row.text_entities, preview.caption_entities);
  assert.equal(row.caption, null);
  assert.equal(row.has_internal_links, true);
  assert.equal(r.body.internal_links, 1);
  assert.deepEqual(telegram, [], 'a text post is never hydrated');
});

const source = { title: 'KHÔ BÒ' };
const destination = { chat_id: '-1004492904064', username: null };
const list = (n, field = 'text') => ({ [field]: Array.from({ length: n }, (_, i) => `🌱Bài ${i + 1}: Món ${i + 1}\nhttps://t.me/c/3900000001/${10 + i}`).join('\n') });

test('appendix: a single post with >= 5 distinct post links is "Danh sách bài (N link)"; others keep their first line', () => {
  const messages = [
    { source_message_id: 1, ...list(9) },
    { source_message_id: 2, ...list(4) },
    { source_message_id: 3, caption: 'Mục lục ảnh', caption_entities: Array.from({ length: 6 }, (_, i) => ({ type: 'text_link', offset: 0, length: 3, url: `https://t.me/khobo_channel/${i + 1}` })) },
    { source_message_id: 4, text: 'Trùng link https://t.me/c/1/2 t.me/c/1/2 http://t.me/c/1/2 https://t.me/c/1/3 https://t.me/c/1/4 https://t.me/c/1/5' },
    { source_message_id: 5, ...list(7, 'caption'), media_group_id: 'A' }, { source_message_id: 6, media_group_id: 'A' },
    { source_message_id: 7, ...list(5) }
  ];
  const mappings = messages.map((m) => ({ source_message_id: m.source_message_id, destination_message_id: 200 + m.source_message_id, status: 'copied' }));
  const text = planIndex({ source, destination, messages, mappings }).parts[0].text;
  assert.match(text, /01\. Danh sách bài \(9 link\)\n/);
  assert.match(text, /02\. 🌱Bài 1: Món 1\n/, 'fewer than 5 links: first line as before');
  assert.match(text, /03\. Danh sách bài \(6 link\)\n/, 'hidden text_link entities count');
  assert.match(text, /04\. Trùng link\n/, '4 distinct links only: same link written 3 ways counts once');
  assert.match(text, /05\. 🌱Bài 1: Món 1 \(2 bài\)\n/, 'an album keeps its first line');
  assert.match(text, /06\. Danh sách bài \(5 link\)$/, 'exactly 5 links is a list');
});
