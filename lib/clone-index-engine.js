// V1+ appendix cycle (design §7): I2 start, I3/I4 post parts n..2 then part 1 (fenced), I5-I7 finalize.
// Every send creates a message, so it follows the copy rules: claim token, send_started_at right before,
// ambiguous -> needs_check, never re-posted automatically.
import { count, insert, patch, select, selectAll } from './supabase.js';
import { TABLES } from './tables.js';
import { LostClaim, SentUnresolved } from './clone-errors.js';
import { finishItem, getDestinationById, getSourceById, markSendStarted, releaseItem } from './repository.js';
import { planIndex, pointerPart, renderMainPart, withBackLink } from './clone-index.js';
import {
  editTextSafely, getChatSafely, isKnownTelegramFailure, pinMessageSafely, sendTextSafely, unpinMessageSafely
} from './distributor-telegram.js';

const q = encodeURIComponent;
const notModified = (error) => isKnownTelegramFailure(error) && /message is not modified/i.test(error.message);

// Source appendices confirmed for a destination (by any of its clone jobs, design §7). They are never copied
// and get NO message mapping (a 'copied' mapping would make rewrites, live mirror and Clone bổ sung edit
// the appendix itself). Links to them resolve to the destination's current part 1 instead.
export async function sourceIndexTargets(destinationId) {
  const [jobs, current] = await Promise.all([
    // A failed job is a withdrawn duplicate or one whose items never got in: its choice does not count.
    // shortcut: reads whole options of the newest 500 jobs; select the one key if a destination ever grows past that.
    select(TABLES.cloneJobs, `select=options&destination_id=eq.${q(destinationId)}&mode=in.(full_clone,append)&status=neq.failed&order=created_at.desc&limit=500`),
    select(TABLES.destinationIndexes, `select=part_message_ids&destination_id=eq.${q(destinationId)}&status=eq.current&limit=1`)
  ]);
  const ids = new Set((jobs || []).map((j) => Number(j.options?.source_index_message_id || 0)).filter((x) => x > 0));
  const main = Number(current?.[0]?.part_message_ids?.[0] || 0);
  return { ids, main: main > 0 ? main : null };
}

async function loadJob(jobId) {
  const [job] = await select(TABLES.cloneJobs, `select=id,source_id,destination_id,status,mode,auto_run,options&id=eq.${q(jobId)}&limit=1`);
  return job || null;
}

// I2. Returns { started, reason }. Safe to call often: every condition is re-read.
export async function maybeStartIndex(jobRef, { allowMissing = false } = {}) {
  const job = await loadJob(jobRef.id);
  if (!job?.options?.index) return { started: false, reason: 'index_not_requested' };
  const [settings] = await select(TABLES.settings, 'select=clone_index_enabled&singleton=eq.true&limit=1');
  if (!settings?.clone_index_enabled) return { started: false, reason: 'index_disabled' };
  const jobQ = `job_id=eq.${q(job.id)}`;
  const [indexItems, openCopies, unclearCopies, missingCopies] = await Promise.all([
    count(TABLES.cloneJobItems, `${jobQ}&phase=in.(index_post,index_finalize)`),
    count(TABLES.cloneJobItems, `${jobQ}&phase=eq.copy&status=in.(queued,processing)`),
    count(TABLES.cloneJobItems, `${jobQ}&phase=eq.copy&status=eq.needs_check`),
    count(TABLES.cloneJobItems, `${jobQ}&phase=eq.copy&status=in.(failed,skipped)`)
  ]);
  if (indexItems > 0) return { started: false, reason: 'index_already_started' };
  if (openCopies > 0) return { started: false, reason: 'index_waiting_copies' };
  if (unclearCopies > 0) return { started: false, reason: 'index_blocked_needs_check' };
  if (missingCopies > 0 && !(allowMissing || job.options.index_allow_missing)) return { started: false, reason: 'index_blocked_missing_copies', missing: missingCopies };
  const destination = await getDestinationById(job.destination_id);
  if (!destination) return { started: false, reason: 'index_destination_missing' };
  if (destination.active) return { started: false, reason: 'index_blocked_live_mirror' };
  const [other] = await select(TABLES.cloneJobItems, `select=id,job:${TABLES.cloneJobs}!inner(destination_id)&job.destination_id=eq.${q(destination.id)}&job_id=neq.${q(job.id)}&status=in.(queued,processing)&limit=1`);
  if (other) return { started: false, reason: 'index_waiting_other_jobs' };

  // I1. The whole destination's posts from this source, in source order.
  const source = await getSourceById(job.source_id);
  const [messages, mappings, current] = await Promise.all([
    selectAll(TABLES.sourceMessages, `select=source_message_id,media_group_id,text,caption,text_entities,caption_entities&source_id=eq.${q(source.id)}&order=source_message_id.asc`),
    selectAll(TABLES.messageMappings, `select=source_message_id,destination_message_id,status&source_id=eq.${q(source.id)}&destination_id=eq.${q(destination.id)}&status=eq.copied&order=source_message_id.asc`),
    select(TABLES.destinationIndexes, `select=id,content_hash,high_watermark&destination_id=eq.${q(destination.id)}&status=eq.current&limit=1`)
  ]);
  const exclude = new Set(job.options.source_index_message_id ? [Number(job.options.source_index_message_id)] : []);
  const plan = planIndex({ source, destination, messages, mappings, exclude });
  if (current?.[0]?.content_hash === plan.hash) {
    // Nothing new to list: the current appendix already is this job's appendix (report: not "missing").
    if (!job.options.index_unchanged) await patch(TABLES.cloneJobs, `id=eq.${q(job.id)}`, { options: { ...job.options, index_unchanged: true }, updated_at: new Date().toISOString() }, { returning: false });
    return { started: false, reason: 'index_unchanged' };
  }

  const n = plan.parts.length;
  let row;
  try {
    [row] = await insert(TABLES.destinationIndexes, {
      destination_id: destination.id, job_id: job.id, status: 'posting', part_count: n,
      part_message_ids: Array(n).fill(0), content_hash: plan.hash, high_watermark: plan.highWatermark
    });
  } catch {
    return { started: false, reason: 'index_posting_conflict' }; // one 'posting' per destination (unique index)
  }
  // Parts n..2 first, part 1 last (it links every other part), then the finalize step.
  const order = [...plan.parts.slice(1).reverse(), plan.parts[0]];
  const base = Date.now();
  const items = [
    ...order.map((part) => ({ phase: 'index_post', result: { index_id: row.id, ...part } })),
    { phase: 'index_finalize', result: { index_id: row.id } }
  ].map((x, i) => ({ job_id: job.id, source_message_id: 0, source_message_ids: [], status: 'queued', ...x, created_at: new Date(base + i).toISOString() }));
  try {
    await insert(TABLES.cloneJobItems, items, { returning: false });
  } catch (error) {
    await patch(TABLES.destinationIndexes, `id=eq.${q(row.id)}&status=eq.posting`, { status: 'abandoned', updated_at: new Date().toISOString() }, { returning: false }).catch(() => {});
    throw error;
  }
  return { started: true, index_id: row.id, parts: n };
}

// A part waiting for a person (needs_check) or a failed part: poll rarely, the runner wakes the job anyway
// when the person resolves it (resolve -> ensureRunnerScheduled).
const PERSON_WAIT_MS = 10 * 60_000;
const partsNeedPerson = (jobId) => count(TABLES.cloneJobItems, `job_id=eq.${q(jobId)}&phase=eq.index_post&status=in.(needs_check,failed)`).then((n) => n > 0);

async function postingRow(item) {
  const [row] = await select(TABLES.destinationIndexes, `select=*&id=eq.${q(item.result?.index_id)}&limit=1`);
  return row || null;
}

// I3/I4. Part k waits until every part after it has an id (parts n..2, then 1).
export async function processIndexPost(item, ctx, tg) {
  const row = await postingRow(item);
  const k = Number(item.result?.part);
  if (!row || row.status !== 'posting' || !(k >= 1 && k <= row.part_count)) {
    await finishItem(item.id, { status: 'skipped', error_code: 'index_not_posting' });
    return;
  }
  const ids = (row.part_message_ids || []).map(Number);
  if (ids[k - 1] > 0) {
    await finishItem(item.id, { status: 'done', result: { ...item.result, message_id: ids[k - 1], idempotent: true } });
    return;
  }
  if (ids.slice(k).some((id) => !(id > 0))) {
    await releaseItem(item, { retryAfterMs: (await partsNeedPerson(item.job_id)) ? PERSON_WAIT_MS : 15_000, errorCode: 'index_part_order', lastError: 'Waiting for the later appendix parts' });
    return { released: true };
  }
  const [job] = await select(TABLES.cloneJobs, `select=status&id=eq.${q(item.job_id)}&limit=1`);
  if (job?.status === 'paused') {
    await releaseItem(item, { errorCode: 'job_paused' });
    return { released: true };
  }
  const body = item.result.main ? renderMainPart(item.result, ids, ctx.destination) : { text: item.result.text, entities: item.result.entities };
  if (!(await markSendStarted(item))) throw new LostClaim();
  const sent = await sendTextSafely({ chatId: ctx.destination.chat_id, text: body.text, entities: body.entities }, tg);
  const messageId = Number(sent.message_id);
  try {
    ids[k - 1] = messageId;
    const updated = await patch(TABLES.destinationIndexes, `id=eq.${q(row.id)}&status=eq.posting`, { part_message_ids: ids, updated_at: new Date().toISOString() });
    if (!updated?.length) throw new Error('index_row_changed');
    await finishItem(item.id, { status: 'done', result: { ...item.result, message_id: messageId, sent_text: body.text, sent_entities: body.entities } });
  } catch (error) {
    await finishItem(item.id, { status: 'needs_check', error_code: 'index_record_failed_after_send', last_error: String(error?.message || error).slice(0, 1000), result: { ...item.result, message_id: messageId } })
      .catch(() => {});
    throw new SentUnresolved();
  }
}

const urls = (entities) => (entities || []).filter((e) => e.type === 'text_link').map((e) => e.url);

// I5-I7. Edits and pins only touch existing posts: every step is safe to repeat.
export async function processIndexFinalize(item, ctx, tg) {
  const row = await postingRow(item);
  if (row?.status === 'current') await linkSourceIndex(item, ctx, Number(row.part_message_ids?.[0])); // after a crash
  if (!row || row.status === 'current') {
    await finishItem(item.id, { status: row ? 'done' : 'skipped', error_code: row ? null : 'index_not_posting', result: { ...item.result, idempotent: Boolean(row) } });
    return;
  }
  if (row.status !== 'posting') {
    await finishItem(item.id, { status: 'skipped', error_code: 'index_not_posting' });
    return;
  }
  const jobQ = `job_id=eq.${q(item.job_id)}`;
  const [parts, openEdits] = await Promise.all([
    selectAll(TABLES.cloneJobItems, `select=id,status,result&${jobQ}&phase=eq.index_post&order=created_at.asc`),
    // Pin part 1 after every other pin of this job (design: "sau mọi ghim khác").
    count(TABLES.cloneJobItems, `${jobQ}&phase=in.(pin,rewrite)&status=in.(queued,processing)`)
  ]);
  const ids = (row.part_message_ids || []).map(Number);
  if (openEdits > 0 || ids.some((id) => !(id > 0)) || parts.some((p) => p.status !== 'done')) {
    // Unposted or unclear parts: wait (a person resolves needs_check), never post the set again.
    await releaseItem(item, { retryAfterMs: parts.some((p) => p.status === 'needs_check' || p.status === 'failed') ? PERSON_WAIT_MS : 120_000, errorCode: 'index_waiting_parts', lastError: 'Waiting for every appendix part' });
    return { released: true };
  }
  const mainId = ids[0];
  // Invariant: part 1 is newer than every destination post the system recorded for this destination.
  const [newestCopy, otherIndexes] = await Promise.all([
    select(TABLES.messageMappings, `select=destination_message_id&destination_id=eq.${q(ctx.destination.id)}&status=eq.copied&order=destination_message_id.desc&limit=1`),
    select(TABLES.destinationIndexes, `select=part_message_ids&destination_id=eq.${q(ctx.destination.id)}&id=neq.${q(row.id)}&limit=200`)
  ]);
  const newest = Math.max(0, Number(newestCopy?.[0]?.destination_message_id || 0), ...(otherIndexes || []).flatMap((r) => (r.part_message_ids || []).map(Number)), ...ids.slice(1));
  if (!(mainId > newest)) {
    await finishItem(item.id, { status: 'needs_check', error_code: 'index_not_last', last_error: `Appendix part 1 (${mainId}) is not the newest post (${newest})` });
    return;
  }

  const mainPart = parts.find((p) => Number(p.result?.part) === 1);
  // I6. Parts 2..n get a link back to part 1.
  for (const p of parts) {
    if (Number(p.result?.part) === 1) continue;
    const back = withBackLink({ text: p.result.sent_text ?? p.result.text, entities: p.result.sent_entities ?? p.result.entities }, mainId, ctx.destination);
    try {
      await editTextSafely({ chatId: ctx.destination.chat_id, messageId: ids[Number(p.result.part) - 1], text: back.text, entities: back.entities, disableLinkPreview: true }, tg);
    } catch (error) {
      if (!notModified(error)) throw error;
    }
  }
  await pinMessageSafely({ chatId: ctx.destination.chat_id, messageId: mainId }, tg);
  const chat = await getChatSafely({ chatId: ctx.destination.chat_id }, tg);
  const pinned = chat?.pinned_message;
  // What part 1 says: as sent, or (resolved by hand as "exists") as planned.
  const r = mainPart?.result || {};
  const expected = r.sent_text != null ? { text: r.sent_text, entities: r.sent_entities }
    : r.main ? renderMainPart(r, ids, ctx.destination) : { text: r.text, entities: r.entities };
  if (!pinned || Number(pinned.message_id) !== mainId || pinned.text !== expected.text
      || JSON.stringify(urls(pinned.entities)) !== JSON.stringify(urls(expected.entities))) {
    throw new Error('index_pin_not_verified'); // retried (bounded); a later pin by someone else shows up here
  }

  // The old appendix is remembered on the item first: a crash between the two status writes must not lose I7.
  const remembered = item.result?.superseding_index_id;
  const [old] = remembered
    ? await select(TABLES.destinationIndexes, `select=id,part_message_ids&id=eq.${q(remembered)}&limit=1`)
    : await select(TABLES.destinationIndexes, `select=id,part_message_ids&destination_id=eq.${q(ctx.destination.id)}&status=eq.current&limit=1`);
  const now = new Date().toISOString();
  if (old && !remembered) {
    item.result = { ...item.result, superseding_index_id: old.id };
    await patch(TABLES.cloneJobItems, `id=eq.${q(item.id)}`, { result: item.result }, { returning: false });
  }
  if (old) await patch(TABLES.destinationIndexes, `id=eq.${q(old.id)}&status=eq.current`, { status: 'superseded', updated_at: now }, { returning: false });
  const done = await patch(TABLES.destinationIndexes, `id=eq.${q(row.id)}&status=eq.posting`, { status: 'current', updated_at: now });
  if (!done?.length) throw new Error('index_row_changed');
  await linkSourceIndex(item, ctx, mainId);

  // I7. The previous appendix becomes a pointer and is unpinned. Best effort: the new one is already current.
  let oldCleanup = null;
  if (old) {
    const oldMain = Number(old.part_message_ids?.[0]);
    try {
      const pointer = pointerPart(mainId, ctx.destination);
      try {
        await editTextSafely({ chatId: ctx.destination.chat_id, messageId: oldMain, text: pointer.text, entities: pointer.entities, disableLinkPreview: true }, tg);
      } catch (error) { if (!notModified(error)) throw error; }
      await unpinMessageSafely({ chatId: ctx.destination.chat_id, messageId: oldMain }, tg);
    } catch (error) {
      oldCleanup = String(error?.message || error).slice(0, 300);
    }
  }
  await finishItem(item.id, { status: 'done', last_error: oldCleanup, result: { ...item.result, part_message_ids: ids, pinned_message_id: mainId, superseded_index_id: old?.id || null, old_cleanup_error: oldCleanup } });
}

// I5 for a confirmed source appendix: the posts linking to it are edited again (rewrite items, rebuilt from
// the source text, safe to repeat); the link now resolves to part 1 (sourceIndexTargets). No mapping is
// written. Runs once per finalize item.
async function linkSourceIndex(item, ctx, mainId) {
  if (item.result?.source_index_linked || !(mainId > 0)) return;
  const destQ = `destination_id=eq.${q(ctx.destination.id)}&source_id=eq.${q(ctx.source.id)}`;
  // Every source appendix of the destination (an earlier one may never have got an appendix of its own):
  // posts linking to any of them now resolve to this part 1.
  const indexIds = [...(await sourceIndexTargets(ctx.destination.id)).ids];
  // A crash after the insert below and before the mark: do not queue the same edits again.
  const queued = indexIds.length ? await count(TABLES.cloneJobItems, `job_id=eq.${q(item.job_id)}&phase=eq.rewrite&error_code=eq.source_index_relink`) : 0;
  if (indexIds.length && queued === 0) {
    const links = await selectAll(TABLES.internalLinks, `select=source_message_db_id&source_id=eq.${q(ctx.source.id)}&source_message_id=in.(${indexIds.join(',')})&order=id.asc`);
    const dbIds = [...new Set((links || []).map((l) => String(l.source_message_db_id)))];
    const holders = dbIds.length ? await selectAll(TABLES.sourceMessages, `select=source_message_id&id=in.(${dbIds.map(q).join(',')})&order=source_message_id.asc`) : [];
    const holderIds = (holders || []).map((h) => Number(h.source_message_id)).filter((id) => !indexIds.includes(id));
    const mapped = holderIds.length ? await selectAll(TABLES.messageMappings, `select=source_message_id&${destQ}&status=eq.copied&source_message_id=in.(${holderIds.join(',')})&order=source_message_id.asc`) : [];
    const base = Date.now();
    const rewrites = (mapped || []).map((m, i) => ({
      job_id: item.job_id, source_message_id: Number(m.source_message_id), source_message_ids: [Number(m.source_message_id)],
      phase: 'rewrite', status: 'queued', error_code: 'source_index_relink', created_at: new Date(base + i).toISOString()
    }));
    if (rewrites.length) await insert(TABLES.cloneJobItems, rewrites, { returning: false });
  }
  item.result = { ...item.result, source_index_linked: true };
  await patch(TABLES.cloneJobItems, `id=eq.${q(item.id)}`, { result: item.result }, { returning: false });
}

// [Bỏ bản dở]: a paused job's unfinished appendix is abandoned; posted parts become pointers to the
// current appendix when there is one. Nothing is deleted.
export async function abandonIndex(job, tg) {
  const [row] = await select(TABLES.destinationIndexes, `select=*&destination_id=eq.${q(job.destination_id)}&job_id=eq.${q(job.id)}&status=eq.posting&limit=1`);
  if (!row) return { abandoned: false };
  const now = new Date().toISOString();
  const updated = await patch(TABLES.destinationIndexes, `id=eq.${q(row.id)}&status=eq.posting`, { status: 'abandoned', updated_at: now });
  if (!updated?.length) return { abandoned: false };
  await patch(TABLES.cloneJobItems, `job_id=eq.${q(job.id)}&phase=in.(index_post,index_finalize)&status=eq.queued`, { status: 'skipped', error_code: 'index_abandoned', finished_at: now }, { returning: false });
  const [current] = await select(TABLES.destinationIndexes, `select=part_message_ids&destination_id=eq.${q(job.destination_id)}&status=eq.current&limit=1`);
  const target = Number(current?.part_message_ids?.[0] || 0);
  const destination = await getDestinationById(job.destination_id);
  const pointed = [];
  if (target > 0 && destination) {
    const pointer = pointerPart(target, destination);
    for (const id of (row.part_message_ids || []).map(Number).filter((x) => x > 0)) {
      try {
        await editTextSafely({ chatId: destination.chat_id, messageId: id, text: pointer.text, entities: pointer.entities, disableLinkPreview: true }, tg);
        pointed.push(id);
      } catch { /* best effort */ }
    }
  }
  // The finalize step may have pinned part 1 before its check failed: an abandoned appendix stays unpinned.
  const main = Number(row.part_message_ids?.[0] || 0);
  if (main > 0 && destination) await unpinMessageSafely({ chatId: destination.chat_id, messageId: main }, tg).catch(() => {});
  return { abandoned: true, index_id: row.id, pointed };
}
