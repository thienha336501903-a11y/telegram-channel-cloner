import { isAuthenticated } from '../../lib/auth.js';
import { json, method, readJson } from '../../lib/http.js';
import { count, insert, patch, select, selectAll } from '../../lib/supabase.js';
import { TABLES } from '../../lib/tables.js';
import { isReaderChannelAllowed } from '../../lib/channel-allowlist.js';
import { sourceIndexTargets } from '../../lib/clone-index-engine.js';
import { appendRewriteIds, isLegacyUnclear, planAppend, selectRange, sourceIndexCandidates, toUnits } from '../../lib/clone-plan.js';

// Owner decision D7: a clone posts at most 50 messages unless the admin confirms a larger count, never more than 500.
export const CLONE_DEFAULT_MAX_MESSAGES = 50;
export const CLONE_HARD_MAX_MESSAGES = 500;

const unitItem = (jobId, ids) => ({ job_id: jobId, source_message_id: ids[0], source_message_ids: ids, phase: 'copy', status: 'queued' });

// Clone bổ sung inputs shared with the wizard preview: what this destination already holds from the source,
// the source's internal links, and earlier deferred/missing link targets into this destination.
export async function loadAppendContext(sourceId, destinationId) {
  const [mappedRows, links, earlierRows] = await Promise.all([
    selectAll(TABLES.messageMappings, `select=source_message_id&destination_id=eq.${destinationId}&source_id=eq.${sourceId}&status=eq.copied&order=source_message_id.asc`),
    selectAll(TABLES.internalLinks, `select=source_message_db_id,source_message_id&source_id=eq.${sourceId}&order=id.asc`),
    selectAll(TABLES.cloneJobItems, `select=id,source_message_id,result,job:${TABLES.cloneJobs}!inner(destination_id,source_id)&job.destination_id=eq.${destinationId}&job.source_id=eq.${sourceId}&phase=eq.rewrite&error_code=in.(link_target_missing,link_deferred)&order=id.asc`)
  ]);
  return {
    mapped: new Set((mappedRows || []).map((r) => Number(r.source_message_id))),
    links: links || [],
    earlier: (earlierRows || []).map((r) => ({ source_message_id: r.source_message_id, targets: [...(r.result?.deferred_by_range || []), ...(r.result?.deferred_missing || [])] }))
  };
}

const CREATING_MS = 5 * 60 * 1000;

async function earlierCloneInProgress(job, destinationId) {
  const others = await select(TABLES.cloneJobs, `select=id,status,created_at&destination_id=eq.${destinationId}&mode=in.(full_clone,append)&id=neq.${encodeURIComponent(job.id)}&created_at=lte.${encodeURIComponent(job.created_at)}&order=created_at.desc&limit=20`);
  for (const other of others || []) {
    const earlier = other.created_at < job.created_at || (other.created_at === job.created_at && String(other.id) < String(job.id));
    if (!earlier) continue;
    const open = await count(TABLES.cloneJobItems, `job_id=eq.${encodeURIComponent(other.id)}&status=in.(queued,processing)`);
    if (open > 0) return true;
    const any = await count(TABLES.cloneJobItems, `job_id=eq.${encodeURIComponent(other.id)}`);
    // Still being created = queued, no items yet, and recent. A withdrawn or failed-insert job is 'failed' and never blocks.
    if (any === 0 && other.status === 'queued' && Date.parse(job.created_at) - Date.parse(other.created_at) < CREATING_MS) return true;
  }
  return false;
}

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
  if (!method(req, res, ['POST'])) return;
  const body = await readJson(req);
  if (!body.source_id || !body.destination_id) return json(res, 400, { ok: false, error: 'source_id_and_destination_id_required' });

  const maxMessages = body.max_messages === undefined || body.max_messages === null
    ? CLONE_DEFAULT_MAX_MESSAGES
    : Number(body.max_messages);
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > CLONE_HARD_MAX_MESSAGES) {
    return json(res, 400, { ok: false, error: 'max_messages_invalid', hard_limit: CLONE_HARD_MAX_MESSAGES });
  }

  const sourceId = encodeURIComponent(body.source_id);
  const destinationId = encodeURIComponent(body.destination_id);
  const [[source], [destination]] = await Promise.all([
    select(TABLES.sources, `select=id,chat_id,username&id=eq.${sourceId}&limit=1`),
    select(TABLES.destinations, `select=id,chat_id,source_id&id=eq.${destinationId}&limit=1`)
  ]);
  if (!source) return json(res, 404, { ok: false, error: 'source_not_found' });
  if (!isReaderChannelAllowed(source)) return json(res, 403, { ok: false, error: 'reader_channel_not_allowlisted' });
  if (!destination) return json(res, 404, { ok: false, error: 'destination_not_found' });
  // Never post into any registered source channel, not only this clone's own source.
  const [sourceChannel] = await select(TABLES.sources, `select=id&chat_id=eq.${encodeURIComponent(destination.chat_id)}&limit=1`);
  if (sourceChannel || String(destination.chat_id) === String(source.chat_id)) return json(res, 409, { ok: false, error: 'destination_is_source' });
  if (destination.source_id && destination.source_id !== source.id) {
    return json(res, 409, { ok: false, error: 'destination_bound_to_other_source' });
  }
  if (!destination.source_id) {
    // An unbound destination that already holds another source's posts would mix two sources in one
    // mapping table (getMappings keys by source_message_id), so link rewrites could point at the wrong post.
    const [foreign] = await select(TABLES.messageMappings, `select=id&destination_id=eq.${destinationId}&source_id=neq.${sourceId}&limit=1`);
    if (foreign) return json(res, 409, { ok: false, error: 'destination_has_other_source_posts' });
  }

  // One full clone per destination (from any source) while it still has work. Decided by open items, not
  // by job status: a job is marked "failed" as soon as one item fails, yet its other queued items are still
  // claimed and posted (claimQueuedItems does not filter on job status). A job with no open item cannot post.
  // Live-mirror jobs are not full clones and do not block.
  // shortcut: check-then-insert is not atomic; two simultaneous admin clicks can both pass. Needs a DB unique index (Phase 3).
  const [openItem] = await select(TABLES.cloneJobItems, `select=job_id,job:${TABLES.cloneJobs}!inner(id,status,destination_id,mode)&job.destination_id=eq.${destinationId}&job.mode=in.(full_clone,append)&status=in.(queued,processing)&limit=1`);
  if (openItem) return json(res, 409, { ok: false, error: 'clone_job_already_active', job_id: openItem.job_id, status: openItem.job?.status || null });

  // A post whose earlier send into this destination is unclear (needs_check, or failed by older code for a
  // manual destination check) has no mapping, so a new clone would post it again: resolve those first.
  const unclearBase = `select=id,job:${TABLES.cloneJobs}!inner(destination_id,source_id)&job.destination_id=eq.${destinationId}&job.source_id=eq.${sourceId}&phase=eq.copy&limit=1`;
  const [[pending], legacyFailed] = await Promise.all([
    select(TABLES.cloneJobItems, `${unclearBase}&status=eq.needs_check`),
    // Older code wrote failed copies without error_code; only a Telegram refusal proves nothing was posted.
    selectAll(TABLES.cloneJobItems, `${unclearBase.replace('&limit=1', '').replace('select=id,', 'select=id,phase,status,error_code,last_error,')}&status=eq.failed&error_code=is.null&order=id.asc`)
  ]);
  const legacy = (legacyFailed || []).find((i) => isLegacyUnclear(i));
  if (pending || legacy) return json(res, 409, { ok: false, error: 'destination_has_unclear_posts', item_id: (pending || legacy).id });

  // "Chỉ bài còn thiếu" (Clone bổ sung, design §6): the whole source, minus what the destination already holds.
  const append = body.scope === 'missing';
  if (append && body.range) return json(res, 400, { ok: false, error: 'clone_range_invalid' });

  const total = await count(TABLES.sourceMessages, `source_id=eq.${sourceId}`);
  if (total === 0) return json(res, 409, { ok: false, error: 'clone_source_empty' });
  // Without a range the whole source is cloned: refuse before reading a source above the hard limit.
  // A Clone bổ sung reads the whole source but posts only what is missing (limit checked below).
  if (!body.range && !append && total > CLONE_HARD_MAX_MESSAGES) {
    return json(res, 409, { ok: false, error: 'clone_exceeds_hard_limit', source_messages: total, hard_limit: CLONE_HARD_MAX_MESSAGES });
  }

  // Snapshot check: offset paging can repeat or skip a row if an Import adds or Reconcile removes messages
  // mid-read, so require unique rows equal to the count both before and after the read.
  const messages = await selectAll(TABLES.sourceMessages, `select=id,source_message_id,media_group_id,has_internal_links,is_pinned,message_type,text&source_id=eq.${sourceId}&order=source_message_id.asc`);
  const uniqueIds = new Set(messages.map((m) => Number(m.source_message_id))).size;
  const totalAfter = await count(TABLES.sourceMessages, `source_id=eq.${sourceId}`);
  if (messages.length !== total || uniqueIds !== total || totalAfter !== total) {
    return json(res, 409, { ok: false, error: 'clone_source_changed', source_messages: total, read_messages: messages.length, unique_messages: uniqueIds, source_messages_after: totalAfter });
  }
  let plan;
  try {
    plan = selectRange(messages, body.range || null);
  } catch {
    return json(res, 400, { ok: false, error: 'clone_range_invalid' });
  }
  const selected = plan.selected;
  if (!selected.length) return json(res, 409, { ok: false, error: 'clone_range_empty' });

  // A source appendix the admin confirmed (design §7): not copied in place; the new appendix replaces it and
  // links to it are pointed at part 1 when the appendix is finalized.
  let sourceIndexId = null;
  if (body.source_index_message_id !== undefined && body.source_index_message_id !== null) {
    sourceIndexId = Number(body.source_index_message_id);
    if (body.index !== true) return json(res, 400, { ok: false, error: 'source_index_needs_index' });
    const links = await selectAll(TABLES.internalLinks, `select=source_message_db_id,source_message_id&source_id=eq.${sourceId}&order=id.asc`);
    if (!sourceIndexCandidates(messages, links, { limit: Infinity }).some((c) => c.source_message_id === sourceIndexId)) {
      return json(res, 400, { ok: false, error: 'source_index_not_candidate' });
    }
    // Already copied as an ordinary post: its mapping stays as it is (never overwritten).
    const [held] = await select(TABLES.messageMappings, `select=id&destination_id=eq.${destinationId}&source_id=eq.${sourceId}&source_message_id=eq.${sourceIndexId}&status=eq.copied&limit=1`);
    if (held) return json(res, 409, { ok: false, error: 'source_index_already_copied' });
  }
  // Every source appendix confirmed for this destination (earlier jobs too) stays uncopied for good.
  const exclude = new Set([...(await sourceIndexTargets(destination.id)).ids, ...(sourceIndexId ? [sourceIndexId] : [])]);

  let units;
  let rewriteIds;
  let appendInfo = null;
  if (append) {
    const ctx = await loadAppendContext(sourceId, destinationId);
    const set = planAppend(selected, ctx.mapped, { copyPartialAlbums: body.copy_partial_albums === true, exclude });
    const copyIds = new Set(set.copy.flat());
    rewriteIds = appendRewriteIds({ copyIds, messages, links: ctx.links, mapped: ctx.mapped, earlier: ctx.earlier }).filter((id) => !exclude.has(id));
    if (!set.copy.length && !rewriteIds.length) return json(res, 409, { ok: false, error: 'clone_nothing_missing', already_units: set.already, partial_albums: set.partial.length });
    units = set.copy;
    appendInfo = { copy_ids: [...copyIds].sort((a, b) => a - b), already_units: set.already, partial_albums: set.partial, late_units: set.late, copy_partial_albums: body.copy_partial_albums === true };
  } else {
    const kept = selected.filter((m) => !exclude.has(Number(m.source_message_id)));
    if (!kept.length) return json(res, 409, { ok: false, error: 'clone_range_empty' });
    units = toUnits(kept);
    rewriteIds = kept.filter((m) => m.has_internal_links).map((m) => Number(m.source_message_id));
  }
  const postCount = units.reduce((n, u) => n + u.length, 0);
  if (postCount > CLONE_HARD_MAX_MESSAGES) {
    return json(res, 409, { ok: false, error: 'clone_exceeds_hard_limit', source_messages: postCount, hard_limit: CLONE_HARD_MAX_MESSAGES });
  }
  if (postCount > maxMessages) {
    return json(res, 409, { ok: false, error: 'clone_exceeds_confirmed_count', source_messages: postCount, max_messages: maxMessages });
  }
  // Auto-run only when the Owner switched it on (DB flag); otherwise the job runs manually, per job.
  const [settings] = await select(TABLES.settings, 'select=clone_auto_run_enabled,clone_index_enabled&singleton=eq.true&limit=1').catch(() => []);
  const autoRun = settings?.clone_auto_run_enabled === true;
  const options = { range: plan.range, range_expanded: plan.expanded, index: body.index === true && settings?.clone_index_enabled === true };
  if (appendInfo) Object.assign(options, { scope: 'missing', ...appendInfo });
  if (sourceIndexId) {
    if (!options.index) return json(res, 409, { ok: false, error: 'source_index_needs_index' });
    options.source_index_message_id = sourceIndexId;
  }
  const snapshotMax = Number(selected[selected.length - 1].source_message_id);
  const jobRow = { source_id: source.id, destination_id: destination.id, mode: append ? 'append' : 'full_clone', status: 'queued' };
  if (autoRun || plan.range || options.index || append) Object.assign(jobRow, { auto_run: autoRun, options, snapshot_high_watermark: snapshotMax });
  const [job] = await insert(TABLES.cloneJobs, jobRow);

  // Close the check-then-insert race without a migration: two requests that both passed the open-item check
  // now both have a job row (still without items). Each looks for an earlier full clone into this destination
  // that is still open or still being created; the later job (created_at, then id) withdraws before any item
  // exists, so at most one of them ever gets items. A job with no items older than CREATING_MS is dead.
  if (await earlierCloneInProgress(job, destinationId)) {
    await patch(TABLES.cloneJobs, `id=eq.${encodeURIComponent(job.id)}`, { status: 'failed', updated_at: new Date().toISOString() }, { returning: false }).catch(() => {});
    return json(res, 409, { ok: false, error: 'clone_job_already_active', concurrent: true });
  }

  // The source is attached on the first clone (not at registration, not via MASTER); never re-bound.
  if (!destination.source_id) {
    await patch(TABLES.destinations, `id=eq.${destinationId}&source_id=is.null`, { source_id: source.id, updated_at: new Date().toISOString() }, { returning: false });
  }

  const copyItems = units.map((ids) => unitItem(job.id, ids));
  const rewriteItems = rewriteIds.map((id) => ({
    job_id: job.id, source_message_id: id, source_message_ids: [id], phase: 'rewrite', status: 'queued'
  }));
  const copied = new Set(units.flat());
  const pinItems = selected.filter((m) => m.is_pinned && copied.has(Number(m.source_message_id))).map((m) => ({
    job_id: job.id, source_message_id: m.source_message_id, source_message_ids: [Number(m.source_message_id)], phase: 'pin', status: 'queued'
  }));
  // One insert = one transaction: a job never gets only part of its items (a partial job would finish
  // "done" with posts missing). Explicit created_at keeps the queue order: copies in source order, then
  // rewrites, then pins (rows inserted together would otherwise share one now()).
  const base = Date.now();
  const items = [...copyItems, ...rewriteItems, ...pinItems].map((item, i) => ({ ...item, created_at: new Date(base + i).toISOString() }));
  try {
    await insert(TABLES.cloneJobItems, items, { returning: false });
  } catch (error) {
    await patch(TABLES.cloneJobs, `id=eq.${encodeURIComponent(job.id)}`, { status: 'failed', updated_at: new Date().toISOString() }, { returning: false }).catch(() => {});
    return json(res, 500, { ok: false, error: 'clone_items_insert_failed', job_id: job.id });
  }

  json(res, 200, {
    ok: true,
    job_id: job.id,
    snapshot_max_source_message_id: snapshotMax,
    source_messages: postCount,
    scope: append ? 'missing' : null,
    ...(appendInfo ? { already_units: appendInfo.already_units, partial_albums: appendInfo.partial_albums.length, late_units: appendInfo.late_units } : {}),
    range: plan.range,
    range_expanded: plan.expanded,
    auto_run: autoRun,
    copy_items: copyItems.length,
    rewrite_items: rewriteItems.length,
    pin_items: pinItems.length
  });
}
