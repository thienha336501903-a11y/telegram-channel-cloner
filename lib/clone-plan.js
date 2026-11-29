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

// Posting units in source order: one per single post, one per album (its ids ascending).
export function toUnits(selected) {
  const units = [];
  const albums = new Map();
  for (const m of [...selected].sort((a, b) => Number(a.source_message_id) - Number(b.source_message_id))) {
    const id = Number(m.source_message_id);
    if (!m.media_group_id) { units.push([id]); continue; }
    const key = String(m.media_group_id);
    if (albums.has(key)) { albums.get(key).push(id); continue; }
    const unit = [id];
    albums.set(key, unit);
    units.push(unit);
  }
  return units;
}

// Clone bổ sung (design §6), by set: S = selected posts minus `exclude` (a confirmed source appendix),
// M = `mapped` (source ids already copied into this destination). Fully mapped units are skipped, unmapped
// units are copied; a partly mapped album is reported and skipped unless copyPartialAlbums (then only its
// missing posts are copied). `late` = units older than the newest copied post: they will appear at the end.
export function planAppend(selected, mapped, { copyPartialAlbums = false, exclude = new Set() } = {}) {
  const copy = [];
  const partial = [];
  let already = 0;
  for (const ids of toUnits(selected.filter((m) => !exclude.has(Number(m.source_message_id))))) {
    const missing = ids.filter((id) => !mapped.has(id));
    if (!missing.length) already += 1;
    else if (missing.length === ids.length) copy.push(ids);
    else {
      partial.push({ ids, missing });
      if (copyPartialAlbums) copy.push(missing);
    }
  }
  let newest = 0;
  for (const id of mapped) if (id > newest) newest = id;
  return {
    copy,
    copy_posts: copy.reduce((n, u) => n + u.length, 0),
    already,
    partial,
    late: copy.filter((u) => u[0] < newest).length
  };
}

// Posts a Clone bổ sung must (re)edit for links: new posts with links; already-copied posts that link to a
// post this job copies; already-copied posts whose earlier rewrite deferred or missed a target that is now
// copied or being copied. Edits are rebuilt from the source text, so a repeat is harmless.
// messages: source rows { id, source_message_id, has_internal_links }; links: tgcloner_internal_links rows;
// earlier: [{ source_message_id, targets: [ids] }] from earlier rewrite items into this destination.
export function appendRewriteIds({ copyIds, messages, links, mapped, earlier = [] }) {
  const byDbId = new Map(messages.map((m) => [String(m.id), Number(m.source_message_id)]));
  const out = new Set();
  for (const m of messages) if (m.has_internal_links && copyIds.has(Number(m.source_message_id))) out.add(Number(m.source_message_id));
  for (const link of links) {
    if (!copyIds.has(Number(link.source_message_id))) continue;
    const holder = byDbId.get(String(link.source_message_db_id));
    if (holder !== undefined && mapped.has(holder)) out.add(holder);
  }
  for (const e of earlier) {
    const id = Number(e.source_message_id);
    if (mapped.has(id) && (e.targets || []).some((t) => copyIds.has(Number(t)) || mapped.has(Number(t)))) out.add(id);
  }
  return [...out].sort((a, b) => a - b);
}

// A copy failed by older code (no error_code) may still have posted, unless Telegram itself refused it.
export function isLegacyUnclear(item) {
  if (item?.phase !== 'copy' || item?.status !== 'failed' || item?.error_code) return false;
  return !/^(Bad Request:|Forbidden:)/.test(String(item.last_error || ''));
}
