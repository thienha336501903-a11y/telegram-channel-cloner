// V1+ appendix at the end of a destination (design §7): content only, no I/O.
// One part when it fits (titles shortened 60 -> 24 characters, <= 3,900 characters, <= 90 links).
// Otherwise n parts: parts 2..n hold the entries, part 1 (posted last, so it can link every other part)
// is the main appendix that points to them. Order follows the source, whatever the destination order is.
import { createHash } from 'node:crypto';
import { SOURCE_INDEX_MIN_LINKS, toUnits } from './clone-plan.js';

export const INDEX_MAX_CHARS = 3900;
export const INDEX_MAX_LINKS = 90;
const TITLE_LENGTHS = [60, 48, 36, 24];
export const BACK_LINK_LABEL = '← Phụ lục chính';
export const POINTER_TEXT = '📚 Mục lục đã cập nhật → ';
export const POINTER_LABEL = 'Mở mục lục mới';

function safeLabel(value) {
  return String(value || '')
    .replace(/(?:https?:\/\/|www\.|t\.me\/|telegram\.me\/|tg:\/\/)\S+/gi, '')
    .replace(/[\u202a-\u202e\u2066-\u2069\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// A post that only lists other posts would be named after its first entry ("Bài 1: ..."): name it for what it is.
const POST_LINK = /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:c\/\d+|[A-Za-z0-9_]{5,32})\/\d+/gi;
const bare = (link) => String(link).toLowerCase().replace(/^https?:\/\//, '');

function postLinkCount(m) {
  const found = new Set();
  for (const value of [m?.text, m?.caption]) for (const x of String(value || '').match(POST_LINK) || []) found.add(bare(x));
  for (const e of [...(m?.text_entities || []), ...(m?.caption_entities || [])]) {
    if (e?.type === 'text_link') for (const x of String(e.url || '').match(POST_LINK) || []) found.add(bare(x));
  }
  return found.size;
}

function titleFor(messages, position, maxLength) {
  const links = messages.length === 1 ? postLinkCount(messages[0]) : 0;
  if (links >= SOURCE_INDEX_MIN_LINKS) return `Danh sách bài (${links} link)`;
  const content = messages.map((m) => m?.text || m?.caption || '').find((t) => String(t).trim());
  const firstLine = String(content || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const clean = safeLabel(firstLine) || (messages.length > 1 ? `Album ${position}` : `Bài ${position}`);
  const letters = Array.from(clean);
  return letters.length > maxLength ? `${letters.slice(0, maxLength - 1).join('')}…` : clean;
}

export function destinationLink(destination, messageId) {
  const chat = String(destination.chat_id || '');
  if (!/^-100[1-9]\d+$/.test(chat)) throw new Error('index_destination_not_channel');
  const username = String(destination.username || '').replace(/^@/, '');
  if (username && !/^[A-Za-z0-9_]{5,32}$/.test(username)) throw new Error('index_destination_username_unsafe');
  return username ? `https://t.me/${username}/${messageId}` : `https://t.me/c/${chat.slice(4)}/${messageId}`;
}

// One entry per posting unit (single post or album) the destination holds, in source order.
export function indexEntries({ messages, mappings, exclude = new Set() }) {
  const dest = new Map();
  for (const m of mappings) {
    if (m.status === 'copied' && Number(m.destination_message_id) > 0) dest.set(Number(m.source_message_id), Number(m.destination_message_id));
  }
  const rows = messages.filter((m) => dest.has(Number(m.source_message_id)) && !exclude.has(Number(m.source_message_id)));
  const byId = new Map(rows.map((m) => [Number(m.source_message_id), m]));
  return toUnits(rows).map((ids) => ({ ids, destinationId: Math.min(...ids.map((id) => dest.get(id))), messages: ids.map((id) => byId.get(id)) }));
}

function renderList(head, entries, firstPosition, maxTitle, destination) {
  let text = head;
  const entities = [];
  entries.forEach((e, i) => {
    const position = firstPosition + i;
    const title = titleFor(e.messages, position, maxTitle);
    const label = e.ids.length > 1 ? `${title} (${e.ids.length} bài)` : title;
    text += `${String(position).padStart(2, '0')}. `;
    const offset = text.length; // Bot API offsets are UTF-16 code units, like String#length.
    text += label;
    entities.push({ type: 'text_link', offset, length: label.length, url: destinationLink(destination, e.destinationId) });
    text += '\n';
  });
  return { text: text.trimEnd(), entities };
}

const fits = (part, reserveLinks = 0) => part.text.length <= INDEX_MAX_CHARS && part.entities.length + reserveLinks <= INDEX_MAX_LINKS;

function mainHead(source, posts, units) {
  const title = Array.from(safeLabel(source?.title)).slice(0, 80).join('');
  return `📚 MỤC LỤC\n${title ? `${title}\n` : ''}${posts} bài đăng · ${units} mục theo thứ tự nguồn\n\n`;
}

// Returns { parts, hash, highWatermark, entryCount, postCount }.
// parts[0] is part 1. A single part carries { text, entities }; with n parts, part 1 carries { main: true,
// head, refs: [{ part, from, to }] } and is rendered at send time (renderMainPart) once parts 2..n have ids.
export function planIndex({ source, destination, messages, mappings, exclude = new Set() }) {
  const entries = indexEntries({ messages, mappings, exclude });
  if (!entries.length) throw new Error('index_empty');
  const postCount = entries.reduce((n, e) => n + e.ids.length, 0);
  const head = mainHead(source, postCount, entries.length);
  const highWatermark = Math.max(...entries.flatMap((e) => e.ids));
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  for (const length of TITLE_LENGTHS) {
    const one = renderList(head, entries, 1, length, destination);
    if (fits(one)) return { parts: [{ part: 1, ...one }], hash: digest({ one }), highWatermark, entryCount: entries.length, postCount };
  }
  // Split with the shortest titles; each part keeps one link free for the back link to part 1.
  const chunkHead = (k, n) => `📚 MỤC LỤC — phần ${k}/${n}\n\n`;
  const chunks = [];
  let current = [];
  for (const entry of entries) {
    const first = 1 + chunks.reduce((n, c) => n + c.length, 0);
    const trial = renderList(chunkHead(99, 99), [...current, entry], first, 24, destination);
    if (current.length && !fits(trial, 1)) { chunks.push(current); current = [entry]; } else current.push(entry);
  }
  if (current.length) chunks.push(current);
  const n = chunks.length + 1;
  const parts = [{ part: 1, main: true, head, refs: [] }];
  let position = 1;
  chunks.forEach((chunk, i) => {
    const k = i + 2;
    parts.push({ part: k, ...renderList(chunkHead(k, n), chunk, position, 24, destination) });
    parts[0].refs.push({ part: k, from: position, to: position + chunk.length - 1 });
    position += chunk.length;
  });
  if (parts[0].refs.length > INDEX_MAX_LINKS) throw new Error('index_too_large');
  return { parts, hash: digest({ parts: parts.slice(1), refs: parts[0].refs, head }), highWatermark, entryCount: entries.length, postCount };
}

// partIds: message id per part (index = part - 1).
export function renderMainPart(part, partIds, destination) {
  let text = `${part.head}Mục lục gồm ${part.refs.length} phần:\n`;
  const entities = [];
  for (const ref of part.refs) {
    const label = `Phần ${ref.part} · mục ${ref.from}–${ref.to}`;
    const offset = text.length;
    text += `${label}\n`;
    entities.push({ type: 'text_link', offset, length: label.length, url: destinationLink(destination, partIds[ref.part - 1]) });
  }
  return { text: text.trimEnd(), entities };
}

export function withBackLink(part, mainId, destination) {
  const text = `${part.text}\n\n`;
  return { text: text + BACK_LINK_LABEL, entities: [...part.entities, { type: 'text_link', offset: text.length, length: BACK_LINK_LABEL.length, url: destinationLink(destination, mainId) }] };
}

export function pointerPart(targetId, destination) {
  return { text: POINTER_TEXT + POINTER_LABEL, entities: [{ type: 'text_link', offset: POINTER_TEXT.length, length: POINTER_LABEL.length, url: destinationLink(destination, targetId) }] };
}
