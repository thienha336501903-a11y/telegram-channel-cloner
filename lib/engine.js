import { randomUUID } from 'node:crypto';
import { cloneSafetyConfig } from './env.js';
import {
  copyManySafely, copyOneSafely, editCaptionSafely, editTextSafely, pinMessageSafely,
  isAmbiguousTelegramFailure, isKnownTelegramFailure
} from './distributor-telegram.js';
import { rewriteTextAndEntities } from './links.js';
import { patch, select } from './supabase.js';
import { TABLES } from './tables.js';
import {
  acquireRunnerLease, claimQueuedItems, ensureRunnerScheduled, finishItem, getDestinationById, getMapping, getMappings,
  getSourceById, getSourceMessage, logEvent, markSendStarted, recoverStuckItems, releaseItem, releaseRunnerLease,
  updateJobStatus, upsertMapping
} from './repository.js';

const TELEGRAM_TIMEOUT_MS = 20_000;
const TICK_BUDGET_MS = 35_000;
const MAX_ATTEMPTS = 5;
const MAX_LINK_WAITS = 20;
const tg = { timeoutMs: TELEGRAM_TIMEOUT_MS };

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function errorText(error) { return String(error?.message || error || 'unknown_error').slice(0, 1000); }

import { LostClaim, SentUnresolved } from './clone-errors.js';
import { maybeStartIndex, processIndexFinalize, processIndexPost, sourceIndexTargets } from './clone-index-engine.js';

async function loadContext(item) {
  const job = item.job;
  if (!job) throw new Error('Clone job relation missing');
  // By id: listing every source/destination per item scanned whole tables and missed rows past Max rows (1000).
  const [source, destination] = await Promise.all([getSourceById(job.source_id), getDestinationById(job.destination_id)]);
  if (!source || !destination) throw new Error('Source or destination not found');
  // Never write into any registered source channel, whatever the destination row says.
  const sourceRows = await select(TABLES.sources, `select=id&chat_id=eq.${encodeURIComponent(String(destination.chat_id))}&limit=1`);
  if (sourceRows?.length) return { job, source, destination, destinationIsSource: true };
  // Appendix items post the system's own text, not a source post.
  if (String(item.phase).startsWith('index_')) return { job, source, destination, message: null };
  const message = await getSourceMessage(source.id, item.source_message_id);
  if (!message) throw new Error(`Source message ${item.source_message_id} not indexed`);
  return { job, source, destination, message };
}

// Before a send that creates a new destination message. Returns null to go ahead, or why not.
async function newMessageGuard(item, ctx, ids) {
  const [posting] = await select(TABLES.destinationIndexes, `select=id,job_id&destination_id=eq.${encodeURIComponent(ctx.destination.id)}&status=eq.posting&limit=1`);
  if (posting && !(item.phase === 'index_post' && String(posting.job_id) === String(item.job_id))) return 'destination_index_in_progress';
  for (const id of ids) {
    const unresolved = await select(TABLES.cloneJobItems, `select=id,job:${TABLES.cloneJobs}!inner(destination_id,source_id)&job.destination_id=eq.${encodeURIComponent(ctx.destination.id)}&job.source_id=eq.${encodeURIComponent(ctx.source.id)}&status=eq.needs_check&source_message_ids=cs.${encodeURIComponent(JSON.stringify([id]))}&id=neq.${encodeURIComponent(item.id)}&limit=1`);
    if (unresolved?.length) return 'duplicate_of_unresolved';
  }
  return null;
}

async function processCopy(item, ctx) {
  const ids = Array.isArray(item.source_message_ids) && item.source_message_ids.length
    ? item.source_message_ids.map(Number)
    : [Number(ctx.message.source_message_id)];

  const existingRows = [];
  for (const sourceMessageId of ids) {
    existingRows.push(await getMapping(ctx.source.id, sourceMessageId, ctx.destination.id));
  }
  if (existingRows.every((m) => m?.status === 'copied' && m.destination_message_id)) {
    await finishItem(item.id, { status: 'done', result: { idempotent: true, destination_message_ids: existingRows.map((m) => m.destination_message_id) } });
    return;
  }

  // Destination ids must follow source order: a batch copy never overtakes an earlier copy of its job
  // that is still waiting (retry_after, released, rate limit).
  if (['full_clone', 'append'].includes(ctx.job.mode) && item.created_at) {
    const [earlier] = await select(TABLES.cloneJobItems, `select=id&job_id=eq.${encodeURIComponent(item.job_id)}&phase=eq.copy&status=in.(queued,processing)&created_at=lt.${encodeURIComponent(item.created_at)}&id=neq.${encodeURIComponent(item.id)}&limit=1`);
    if (earlier) {
      await releaseItem(item, { retryAfterMs: 30_000, errorCode: 'waiting_earlier_post' });
      return { released: true };
    }
  }

  const blocked = await newMessageGuard(item, ctx, ids);
  if (blocked === 'duplicate_of_unresolved') {
    await finishItem(item.id, { status: 'skipped', error_code: blocked, last_error: 'An earlier send of this post is waiting for a manual check' });
    return;
  }
  if (blocked) {
    await releaseItem(item, { retryAfterMs: 60_000, errorCode: blocked, lastError: blocked });
    return { released: true };
  }

  // A pause that landed after the claim still wins before anything is sent.
  const [job] = await select(TABLES.cloneJobs, `select=status&id=eq.${encodeURIComponent(item.job_id)}&limit=1`);
  if (job?.status === 'paused') {
    await releaseItem(item, { errorCode: 'job_paused' });
    return { released: true };
  }

  if (!(await markSendStarted(item))) throw new LostClaim();
  const sent = ids.length > 1
    ? await copyManySafely({ sourceChatId: ctx.source.chat_id, sourceMessageIds: ids, destinationChatId: ctx.destination.chat_id }, tg)
    : await copyOneSafely({ sourceChatId: ctx.source.chat_id, sourceMessageId: ids[0], destinationChatId: ctx.destination.chat_id }, tg);
  const destIds = sent.destinationMessageIds;
  // Posted. From here no error may lead to a retry: either done, needs_check, or left in processing
  // with send_started_at set, which recovery turns into needs_check.
  try {
    for (let i = 0; i < ids.length; i++) {
      await upsertMapping({ source_id: ctx.source.id, source_message_id: ids[i], destination_id: ctx.destination.id, destination_message_id: destIds[i], status: 'copied' });
    }
    await finishItem(item.id, { status: 'done', result: ids.length > 1 ? { destination_message_ids: destIds, album: true } : { destination_message_id: destIds[0] } });
  } catch (error) {
    await finishItem(item.id, { status: 'needs_check', error_code: 'mapping_write_failed_after_send', last_error: errorText(error), result: { destination_message_ids: destIds } })
      .catch(() => {});
    throw new SentUnresolved();
  }
}

function notModified(error) {
  return isKnownTelegramFailure(error) && /message is not modified/i.test(error.message);
}

// Bot API kinds whose copy carries a caption. Any other kind is edited as text: the Reader stores a text post
// with a link preview (MTProto MessageMediaWebPage) as type 'other' with its text in `caption`, but its copy is a text message.
const CAPTION_KINDS = new Set(['photo', 'video', 'document', 'audio', 'voice', 'animation']);

function wrongEditKind(error) {
  return isKnownTelegramFailure(error) && /there is no (caption|text) in the message to edit/i.test(error.message);
}

async function processRewrite(item, ctx) {
  const sourceIndexes = await sourceIndexTargets(ctx.destination.id);
  // A confirmed source appendix is never copied: there is nothing of it to edit (its appendix is ours).
  if (sourceIndexes.ids.has(Number(ctx.message.source_message_id))) {
    await finishItem(item.id, { status: 'skipped', error_code: 'source_index_not_copied', last_error: null });
    return;
  }
  const mapping = await getMapping(ctx.source.id, ctx.message.source_message_id, ctx.destination.id);
  if (!mapping?.destination_message_id) throw new Error('Destination mapping is missing');
  const field = ctx.message.text ? 'text' : ctx.message.caption ? 'caption' : null;
  if (!field) {
    await finishItem(item.id, { status: 'done', last_error: null });
    return;
  }
  const mappings = await getMappings(ctx.destination.id);
  // Links to a source appendix open the destination's current appendix (part 1), once there is one.
  if (sourceIndexes.main) for (const id of sourceIndexes.ids) if (!mappings.has(id)) mappings.set(id, sourceIndexes.main);
  const sourceShape = { private_link_id: ctx.source.private_link_id, username: ctx.source.username };
  const destinationShape = { chat_id: ctx.destination.chat_id, username: ctx.destination.username };
  const rewrite = (defer) => rewriteTextAndEntities(ctx.message[field], ctx.message[`${field}_entities`] || [], { source: sourceShape, destination: destinationShape, mappings, defer });
  let result = rewrite();
  let errorCode = null;
  let deferredInfo = null;
  if (result.unresolved.length) {
    // A target outside the chosen range, or not in the source at all, will never get a mapping in this job:
    // remove the link (keep the text) instead of leaving a link to the source channel. Targets inside the
    // range are only waiting for their copy.
    const range = ctx.job.options?.range;
    // A Clone bổ sung knows its whole copy set: a target outside it will not be copied by this job.
    const copyIds = Array.isArray(ctx.job.options?.copy_ids) ? new Set(ctx.job.options.copy_ids.map(Number)) : null;
    const outside = (id) => (range && (id < Number(range.from) || id > Number(range.to))) || (copyIds && !copyIds.has(id));
    const known = new Set((await select(TABLES.sourceMessages, `select=source_message_id&source_id=eq.${encodeURIComponent(ctx.source.id)}&source_message_id=in.(${result.unresolved.join(',')})`) || []).map((r) => Number(r.source_message_id)));
    // The confirmed source appendix is never copied: its links point at the new appendix once it is finalized.
    const isIndex = (id) => sourceIndexes.ids.has(id) || id === Number(ctx.job.options?.source_index_message_id || 0);
    const toIndex = result.unresolved.filter(isIndex);
    const byRange = result.unresolved.filter((id) => !isIndex(id) && known.has(id) && outside(id));
    const neverComing = copyIds ? result.unresolved.filter((id) => !isIndex(id) && !known.has(id)) : [];
    // Not yet copied, or not (yet) imported: wait. Counted separately from attempts, which older jobs inflated.
    const waiting = result.unresolved.filter((id) => !toIndex.includes(id) && !byRange.includes(id) && !neverComing.includes(id));
    const waits = Number(item.result?.link_waits || 0);
    if (waiting.length && waits < MAX_LINK_WAITS) {
      // 20 waits x 90 s ~= 30 minutes (design §2).
      await finishItem(item.id, { status: 'queued', claim_token: null, retry_after: new Date(Date.now() + 90_000).toISOString(), last_error: `Waiting for mappings: ${waiting.join(',')}`, result: { ...(item.result || {}), link_waits: waits + 1 } });
      return;
    }
    const failedTargets = [...waiting, ...neverComing];
    result = rewrite(new Set(result.unresolved));
    errorCode = failedTargets.length ? 'link_target_missing' : 'link_deferred';
    deferredInfo = { deferred_by_range: byRange, deferred_missing: failedTargets, ...(toIndex.length ? { deferred_to_index: toIndex } : {}) };
  }
  const edit = (asCaption) => asCaption
    ? editCaptionSafely({ chatId: ctx.destination.chat_id, messageId: mapping.destination_message_id, caption: result.text, captionEntities: result.entities }, tg)
    : editTextSafely({ chatId: ctx.destination.chat_id, messageId: mapping.destination_message_id, text: result.text, entities: result.entities }, tg);
  const asCaption = CAPTION_KINDS.has(ctx.message.message_type);
  try {
    try {
      await edit(asCaption);
    } catch (error) {
      // Only 'other' is unsure of its kind; Telegram names the kind the copy really is. One switch, never a loop.
      // A known kind keeps the error: it means the mapping points at the wrong message (e.g. an appendix part).
      if (ctx.message.message_type !== 'other' || !wrongEditKind(error)) throw error;
      await edit(!asCaption);
    }
  } catch (error) {
    if (!notModified(error)) throw error;
  }
  await finishItem(item.id, { status: 'done', last_error: null, error_code: errorCode, ...(deferredInfo ? { result: deferredInfo } : {}) });
}

async function processPin(item, ctx) {
  const mapping = await getMapping(ctx.source.id, ctx.message.source_message_id, ctx.destination.id);
  if (!mapping?.destination_message_id) {
    await finishItem(item.id, { status: 'queued', claim_token: null, retry_after: new Date(Date.now() + 30_000).toISOString(), last_error: 'Waiting for destination mapping before pin' });
    return;
  }
  await pinMessageSafely({ chatId: ctx.destination.chat_id, messageId: mapping.destination_message_id }, tg);
  await finishItem(item.id, { status: 'done', last_error: null, result: { pinned_message_id: mapping.destination_message_id } });
}

const CREATES_MESSAGE = new Set(['copy', 'index_post']);

function retryLater(attempts, errorCode, lastError) {
  return attempts < MAX_ATTEMPTS
    ? { status: 'queued', claim_token: null, send_started_at: null, error_code: errorCode, last_error: lastError, retry_after: new Date(Date.now() + 30_000 * Math.max(1, attempts)).toISOString() }
    : { status: 'failed', error_code: errorCode, last_error: lastError };
}

// An error after the claim. Known Telegram failures (4xx with a description) mean nothing was posted.
async function handleFailure(item, error) {
  const attempts = Number(item.attempts || 0);
  const text = errorText(error);
  if (isAmbiguousTelegramFailure(error) && CREATES_MESSAGE.has(item.phase)) {
    await finishItem(item.id, { status: 'needs_check', error_code: 'ambiguous_send', last_error: text });
    return { status: 'needs_check' };
  }
  if (isKnownTelegramFailure(error)) {
    if (error.retryAfter != null) {
      await finishItem(item.id, { status: 'queued', claim_token: null, send_started_at: null, error_code: 'telegram_rate_limited', last_error: text, retry_after: new Date(Date.now() + (error.retryAfter + 2) * 1000).toISOString() });
      return { status: 'queued', retryAfter: error.retryAfter };
    }
    if (item.phase === 'copy' && /message to (copy|forward) not found|MESSAGE_ID_INVALID/i.test(text)) {
      await finishItem(item.id, { status: 'skipped', error_code: 'source_deleted', last_error: text });
      return { status: 'skipped' };
    }
    if (error.errorCode === 403 || /not enough rights|chat not found|bot is not a member|have no rights/i.test(text)) {
      await finishItem(item.id, { status: 'failed', error_code: 'destination_permission_lost', last_error: text });
      await patch(TABLES.cloneJobs, `id=eq.${encodeURIComponent(item.job_id)}&status=neq.paused`, { status: 'paused', updated_at: new Date().toISOString() }, { returning: false });
      return { status: 'failed', paused: true };
    }
    const values = retryLater(attempts, 'telegram_rejected', text);
    await finishItem(item.id, values);
    return { status: values.status };
  }
  // Not a Telegram send result: a pre-send/DB error, or an ambiguous edit/pin (idempotent). Retry is safe.
  const values = retryLater(attempts, 'retryable_error', text);
  await finishItem(item.id, values);
  return { status: values.status };
}

// After the last copy of an appendix job settles, open the appendix cycle (I2). Never fails the item.
async function startIndexWhenReady(job) {
  if (!job?.options?.index) return;
  const started = await maybeStartIndex(job).catch(() => null);
  if (started?.started) await updateJobStatus(job.id).catch(() => {});
}

export async function processItem(item) {
  let ctx;
  try {
    ctx = await loadContext(item);
  } catch (error) {
    // Before any send: give the item back (bounded) instead of stranding it in processing.
    const attempts = Number(item.attempts || 0);
    if (attempts < MAX_ATTEMPTS) await releaseItem(item, { keepAttempt: true, retryAfterMs: 30_000 * Math.max(1, attempts), errorCode: 'pre_send_context', lastError: errorText(error) });
    else await finishItem(item.id, { status: 'failed', error_code: 'pre_send_context', last_error: errorText(error) });
    const jobId = item.job_id || item.job?.id;
    if (jobId) await updateJobStatus(jobId).catch(() => {});
    return { ok: false, error };
  }
  if (ctx.destinationIsSource) {
    // Final, no retry: a source channel is never a write target.
    await finishItem(item.id, { status: 'failed', last_error: 'destination_is_source', retry_after: null });
    await updateJobStatus(ctx.job.id);
    return { ok: false, error: new Error('destination_is_source') };
  }
  try {
    let outcome;
    if (item.phase === 'copy') outcome = await processCopy(item, ctx);
    else if (item.phase === 'rewrite') outcome = await processRewrite(item, ctx);
    else if (item.phase === 'pin') outcome = await processPin(item, ctx);
    else if (item.phase === 'index_post') outcome = await processIndexPost(item, ctx, tg);
    else if (item.phase === 'index_finalize') outcome = await processIndexFinalize(item, ctx, tg);
    else throw new Error(`Unsupported phase: ${item.phase}`);
    await updateJobStatus(ctx.job.id);
    await startIndexWhenReady(ctx.job);
    if (outcome?.released) return { ok: false, released: true };
    await logEvent({ source_id: ctx.source.id, destination_id: ctx.destination.id, source_message_id: ctx.message?.source_message_id ?? null, event_type: `item_${item.phase}_ok`, payload: {} });
    return { ok: true };
  } catch (error) {
    if (error instanceof LostClaim) return { ok: false, lostClaim: true };
    if (error instanceof SentUnresolved) {
      await updateJobStatus(ctx.job.id).catch(() => {});
      return { ok: false, needsCheck: true };
    }
    const outcome = await handleFailure(item, error);
    await updateJobStatus(ctx.job.id);
    await startIndexWhenReady(ctx.job);
    await logEvent({ source_id: ctx.source.id, destination_id: ctx.destination.id, source_message_id: ctx.message?.source_message_id ?? null, event_type: 'item_error', payload: { error: errorText(error), outcome: outcome.status, retry_after: outcome.retryAfter ?? null } }).catch(() => {});
    return { ok: false, retryAfter: outcome.retryAfter || null, error };
  }
}

// One tick. Scope is mandatory: { autoOnly: true } for the scheduler, { jobId } for a manual run.
export async function runTick({ autoOnly = false, jobId = null } = {}) {
  if (!autoOnly && !jobId) throw new Error('run_tick_scope_required');
  const cfg = cloneSafetyConfig();
  const owner = randomUUID();
  const started = Date.now();
  if (!(await acquireRunnerLease(owner, { autoOnly }))) {
    return { config: cfg, skipped: autoOnly ? 'lease_busy_or_switched_off' : 'lease_busy', processed: 0, results: [] };
  }
  const results = [];
  let items = [];
  let next = 0;
  let recovered = { requeued: 0, failed: 0, needs_check: 0 };
  try {
    recovered = await recoverStuckItems(Date.now(), { autoOnly, jobId }).catch(() => recovered);
    items = await claimQueuedItems(cfg.maxWritesPerTick, { autoOnly, jobId, token: owner });
    const touched = new Set();
    while (next < items.length && Date.now() - started <= TICK_BUDGET_MS) {
      const item = items[next++];
      const destinationId = item.job?.destination_id;
      if (destinationId && !touched.has(destinationId) && touched.size >= cfg.maxDestinationsPerTick) {
        await releaseItem(item, { errorCode: 'destination_limit_per_tick' });
        continue;
      }
      if (destinationId) touched.add(destinationId);
      results.push(await processItem(item));
      await sleep(cfg.minDestinationDelayMs);
    }
  } finally {
    // Claimed but never started (deadline or an exception): give back, never strand in processing.
    // releaseItem only matches rows without send_started_at, so a started send is left for recovery.
    for (const item of items.slice(Math.max(0, next - 1))) await releaseItem(item, { errorCode: 'tick_deadline' }).catch(() => {});
    await releaseRunnerLease(owner).catch(() => {});
  }
  if (autoOnly) await ensureRunnerScheduled().catch(() => {});
  return { config: cfg, recovered, processed: results.length, results: results.map((r) => ({ ok: r.ok, retryAfter: r.retryAfter || null, released: Boolean(r.released) })) };
}
