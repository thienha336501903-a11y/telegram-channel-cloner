// V1+ clone range: which source posts a clone takes, shared by the wizard preview and job creation.

// messages: [{ source_message_id, media_group_id, ... }]; range: { from, to } source message ids or null (= all).
// A range never cuts an album: any album touched by the range is taken whole.
export function selectRange(messages, range) {
  const ordered = [...messages].sort((a, b) => Number(a.source_message_id) - Number(b.source_message_id));
  if (!range) return { selected: ordered, range: null, expanded: false };
  const from = Number(range.from);
  const to = Number(range.to);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) throw new Error('clone_range_invalid');
  const inside = ordered.filter((m) => Number(m.source_message_id) >= from && Number(m.source_message_id) <= to);
  const albums = new Set(inside.filter((m) => m.media_group_id).map((m) => String(m.media_group_id)));
  const selected = ordered.filter((m) => (Number(m.source_message_id) >= from && Number(m.source_message_id) <= to)
    || (m.media_group_id && albums.has(String(m.media_group_id))));
  if (!selected.length) return { selected, range: { from, to }, expanded: false };
  const realFrom = Number(selected[0].source_message_id);
  const realTo = Number(selected[selected.length - 1].source_message_id);
  return { selected, range: { from: Math.min(from, realFrom), to: Math.max(to, realTo) }, expanded: realFrom < from || realTo > to };
}

// Internal links from the selected posts to posts that will not be in this clone.
// links: rows of tgcloner_internal_links (source_message_db_id = post holding the link, source_message_id = target).
// knownIds: every source_message_id stored for the source.
export function linksLeavingRange(selected, links, knownIds) {
  const selectedDbIds = new Set(selected.map((m) => String(m.id)));
  const selectedIds = new Set(selected.map((m) => Number(m.source_message_id)));
  const outside = new Set();
  const missing = new Set();
  const posts = new Set();
  for (const link of links) {
    if (!selectedDbIds.has(String(link.source_message_db_id))) continue;
    const target = Number(link.source_message_id);
    if (selectedIds.has(target)) continue;
    posts.add(String(link.source_message_db_id));
    if (knownIds.has(target)) outside.add(target);
    else missing.add(target);
  }
  return { posts: posts.size, outside: [...outside].sort((a, b) => a - b), missing: [...missing].sort((a, b) => a - b) };
}

export function countUnits(selected) {
  const albums = new Set(selected.filter((m) => m.media_group_id).map((m) => String(m.media_group_id)));
  const singles = selected.filter((m) => !m.media_group_id).length;
  return { posts: selected.length, units: singles + albums.size, albums: albums.size };
}

// A copy failed by older code (no error_code) may still have posted, unless Telegram itself refused it.
export function isLegacyUnclear(item) {
  if (item?.phase !== 'copy' || item?.status !== 'failed' || item?.error_code) return false;
  return !/^(Bad Request:|Forbidden:)/.test(String(item.last_error || ''));
}
