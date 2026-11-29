// Telegram private-channel links: https://t.me/c/<internal-channel-id>/<message-id>
// Public channel links: https://t.me/<username>/<message-id>

const PRIVATE_RE = /https?:\/\/(?:t\.me|telegram\.me)\/c\/(\d+)\/(\d+)(?:\?[^\s<]*)?/gi;
const PUBLIC_RE = /https?:\/\/(?:t\.me|telegram\.me)\/([A-Za-z0-9_]{5,})\/(\d+)(?:\?[^\s<]*)?/gi;
const TELEGRAM_HOSTS = new Set(['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me']);
const USERNAME_RE = /^[A-Za-z0-9_]{5,32}$/;
const CHAT_ID_RE = /^-?\d+$/;

export function normalizeTelegramSourceRef(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('telegram_source_required');

  if (raw.startsWith('@')) {
    const username = raw.slice(1);
    if (!USERNAME_RE.test(username)) throw new Error('telegram_source_invalid');
    return { chatId: `@${username}`, messageId: null, kind: 'username' };
  }
  if (CHAT_ID_RE.test(raw)) {
    return { chatId: raw, messageId: null, kind: 'chat_id' };
  }

  let url;
  try {
    const candidate = /^(?:https?:)?\/\//i.test(raw) ? raw : `https://${raw}`;
    url = new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate);
  } catch {
    throw new Error('telegram_source_invalid');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !TELEGRAM_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error('telegram_source_invalid');
  }

  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0]?.toLowerCase() === 'c' && /^\d+$/.test(parts[1] || '') && /^\d+$/.test(parts[2] || '')) {
    return { chatId: `-100${parts[1]}`, messageId: Number(parts[2]), kind: 'private_post' };
  }

  const offset = parts[0]?.toLowerCase() === 's' ? 1 : 0;
  const username = parts[offset] || '';
  const messageId = parts[offset + 1] || '';
  if (USERNAME_RE.test(username) && /^\d+$/.test(messageId)) {
    return { chatId: `@${username}`, messageId: Number(messageId), kind: 'public_post' };
  }
  throw new Error('telegram_source_invalid');
}

export function botApiChatIdToPrivateLinkId(chatId) {
  const s = String(chatId);
  if (s.startsWith('-100')) return s.slice(4);
  return null;
}

export function destinationMessageLink({ destinationChatId, destinationUsername, messageId }) {
  if (destinationUsername) return `https://t.me/${destinationUsername.replace(/^@/, '')}/${messageId}`;
  const internal = botApiChatIdToPrivateLinkId(destinationChatId);
  if (!internal) throw new Error(`Cannot build private Telegram link for chat id ${destinationChatId}`);
  return `https://t.me/c/${internal}/${messageId}`;
}

export function internalTelegramPostTarget(value, source) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || !TELEGRAM_HOSTS.has(url.hostname.toLowerCase())) return null;

  const parts = url.pathname.split('/').filter(Boolean);
  const sourcePrivateId = source?.private_link_id ? String(source.private_link_id) : null;
  const sourceUsername = source?.username ? String(source.username).replace(/^@/, '').toLowerCase() : null;

  if (parts[0]?.toLowerCase() === 'c' && /^\d+$/.test(parts[1] || '') && /^\d+$/.test(parts[2] || '')) {
    if (!sourcePrivateId || parts[1] !== sourcePrivateId) return null;
    return { source_message_id: Number(parts[2]), kind: 'private', full: raw };
  }

  const offset = parts[0]?.toLowerCase() === 's' ? 1 : 0;
  const username = parts[offset] || '';
  const messageId = parts[offset + 1] || '';
  if (!sourceUsername || username.toLowerCase() !== sourceUsername || !/^\d+$/.test(messageId)) return null;
  return { source_message_id: Number(messageId), kind: 'public', full: raw };
}

export function extractInternalLinks(text, source) {
  if (!text) return [];
  const found = [];
  const sourcePrivateId = source?.private_link_id ? String(source.private_link_id) : null;
  const sourceUsername = source?.username ? String(source.username).replace(/^@/, '').toLowerCase() : null;

  for (const match of text.matchAll(PRIVATE_RE)) {
    if (sourcePrivateId && match[1] === sourcePrivateId) {
      found.push({ full: match[0], source_message_id: Number(match[2]), kind: 'private', index: match.index });
    }
  }
  for (const match of text.matchAll(PUBLIC_RE)) {
    if (match[1].toLowerCase() === 'c') continue;
    if (sourceUsername && match[1].toLowerCase() === sourceUsername) {
      found.push({ full: match[0], source_message_id: Number(match[2]), kind: 'public', index: match.index });
    }
  }
  return found;
}

export function extractInternalEntityLinks(entities, source) {
  const found = [];
  for (const [index, entity] of (Array.isArray(entities) ? entities : []).entries()) {
    if (entity?.type !== 'text_link' || !entity?.url) continue;
    const target = internalTelegramPostTarget(entity.url, source);
    if (target) found.push({ ...target, entity_index: index, full: String(entity.url) });
  }
  return found;
}

export function rewriteInternalLinks(text, { source, destination, mappings }) {
  if (!text) return { text, rewritten: 0, unresolved: [] };
  const map = mappings instanceof Map ? mappings : new Map(Object.entries(mappings || {}).map(([k, v]) => [Number(k), Number(v)]));
  const links = extractInternalLinks(text, source);
  let output = text;
  let rewritten = 0;
  const unresolved = [];

  for (const link of [...links].sort((a, b) => b.full.length - a.full.length)) {
    const target = map.get(Number(link.source_message_id));
    if (!target) {
      unresolved.push(link.source_message_id);
      continue;
    }
    const replacement = destinationMessageLink({
      destinationChatId: destination.chat_id,
      destinationUsername: destination.username,
      messageId: target
    });
    output = output.split(link.full).join(replacement);
    rewritten += 1;
  }
  return { text: output, rewritten, unresolved: [...new Set(unresolved)] };
}

export function utf16Length(text) {
  return String(text ?? '').length;
}

// Shown instead of a link to a post that is outside the chosen clone range (V1+ link_deferred).
export const DEFERRED_LINK_TEXT = '(bài này sẽ có sau)';

// context.defer (optional Set of source message ids): links to these posts are removed instead of left
// pointing at the source channel — a bare URL becomes DEFERRED_LINK_TEXT, a hidden text_link keeps its text.
// They are reported in `deferred`, never in `unresolved`. The rewrite always starts from the source text,
// so a later clone that copies the target restores the real link.
export function rewriteTextAndEntities(text, entities, context) {
  const defer = context.defer instanceof Set ? context.defer : new Set();
  if (!text) {
    const originalEntities = Array.isArray(entities) ? structuredClone(entities) : [];
    const map = context.mappings instanceof Map ? context.mappings : new Map(Object.entries(context.mappings || {}).map(([k, v]) => [Number(k), Number(v)]));
    let rewritten = 0;
    const unresolved = [];
    const deferred = [];
    for (const entity of originalEntities) {
      if (entity?.type !== 'text_link' || !entity?.url) continue;
      const hidden = internalTelegramPostTarget(entity.url, context.source);
      if (!hidden) continue;
      const target = map.get(Number(hidden.source_message_id));
      if (!target) {
        if (defer.has(Number(hidden.source_message_id))) { deferred.push(hidden.source_message_id); entity.__drop = true; continue; }
        unresolved.push(hidden.source_message_id);
        continue;
      }
      entity.url = destinationMessageLink({
        destinationChatId: context.destination.chat_id,
        destinationUsername: context.destination.username,
        messageId: target
      });
      rewritten += 1;
    }
    return { text, entities: originalEntities.filter((e) => !e.__drop), rewritten, unresolved: [...new Set(unresolved)], deferred: [...new Set(deferred)] };
  }

  const originalEntities = Array.isArray(entities) ? structuredClone(entities) : [];
  const links = extractInternalLinks(text, context.source).sort((a, b) => a.index - b.index);
  const map = context.mappings instanceof Map ? context.mappings : new Map(Object.entries(context.mappings || {}).map(([k, v]) => [Number(k), Number(v)]));
  let output = '';
  let cursor = 0;
  let delta = 0;
  let rewritten = 0;
  const unresolved = [];
  const deferred = [];
  const shifts = [];

  for (const link of links) {
    const start = link.index;
    if (start < cursor) continue; // overlapping match
    const target = map.get(Number(link.source_message_id));
    let replacement = link.full;
    let isDeferred = false;
    if (target) {
      replacement = destinationMessageLink({ destinationChatId: context.destination.chat_id, destinationUsername: context.destination.username, messageId: target });
      rewritten += 1;
    } else if (defer.has(Number(link.source_message_id))) {
      replacement = DEFERRED_LINK_TEXT;
      isDeferred = true;
      deferred.push(link.source_message_id);
    } else {
      unresolved.push(link.source_message_id);
    }
    output += text.slice(cursor, start) + replacement;
    const change = utf16Length(replacement) - utf16Length(link.full);
    shifts.push({ start, end: start + utf16Length(link.full), deltaBefore: delta, change, replacement, isDeferred });
    delta += change;
    cursor = start + link.full.length;
  }
  output += text.slice(cursor);

  const adjusted = originalEntities.map((entity) => {
    const e = { ...entity };
    let shift = 0;
    for (const s of shifts) {
      if (s.start < e.offset) shift += s.change;
      else if (s.end <= e.offset + e.length) {
        // The link lies inside this entity (exactly, or e.g. a bold sentence around it): stretch with it.
        const exact = s.start === e.offset && e.length === (s.end - s.start);
        e.length += s.change;
        // The placeholder is not a URL: drop the auto "url" entity that covered the removed link.
        if (exact && s.isDeferred && e.type === 'url') e.__drop = true;
      }
    }
    e.offset += shift;
    return e;
  });

  for (const entity of adjusted) {
    if (entity?.type !== 'text_link' || !entity?.url) continue;
    const hidden = internalTelegramPostTarget(entity.url, context.source);
    if (!hidden) continue;
    const target = map.get(Number(hidden.source_message_id));
    if (!target) {
      if (defer.has(Number(hidden.source_message_id))) { deferred.push(hidden.source_message_id); entity.__drop = true; continue; }
      unresolved.push(hidden.source_message_id);
      continue;
    }
    entity.url = destinationMessageLink({
      destinationChatId: context.destination.chat_id,
      destinationUsername: context.destination.username,
      messageId: target
    });
    rewritten += 1;
  }

  return { text: output, entities: adjusted.filter((e) => !e.__drop), rewritten, unresolved: [...new Set(unresolved)], deferred: [...new Set(deferred)] };
}
