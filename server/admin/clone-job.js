import { isAuthenticated } from '../../lib/auth.js';
import { json, method, readJson } from '../../lib/http.js';
import { patch, select, selectAll, upsert } from '../../lib/supabase.js';
import { TABLES } from '../../lib/tables.js';
import { ensureRunnerScheduled, updateJobStatus } from '../../lib/repository.js';
import { runTick } from '../../lib/engine.js';
import { normalizeTelegramSourceRef } from '../../lib/links.js';
import { isLegacyUnclear } from '../../lib/clone-plan.js';
import { abandonIndex, maybeStartIndex } from '../../lib/clone-index-engine.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMBIGUOUS = new Set(['ambiguous_send', 'mapping_write_failed_after_send', 'ambiguous_stuck_after_send']);
// Failures where Telegram or the database refused before anything was posted: safe to retry by hand.
const RETRYABLE = ['telegram_rejected', 'retry_exhausted', 'pre_send_context', 'stuck_retry_exhausted', 'destination_permission_lost'];
export const REPOST_CONFIRM = 'DANG LAI';

const ids = (item) => (Array.isArray(item.source_message_ids) && item.source_message_ids.length ? item.source_message_ids.map(Number) : [Number(item.source_message_id)]);

// Progress and the report state, computed from the items (never stored).
export function summarize(job, items) {
  const phases = {};
  for (const item of items) {
    const p = (phases[item.phase] ||= { total: 0, done: 0, queued: 0, processing: 0, failed: 0, skipped: 0, needs_check: 0 });
    p.total += 1;
    p[item.status] = (p[item.status] || 0) + 1;
  }
  const copies = items.filter((i) => i.phase === 'copy');
  const posts = {
    total: copies.reduce((n, i) => n + ids(i).length, 0),
    done: copies.filter((i) => i.status === 'done').reduce((n, i) => n + ids(i).length, 0),
    units_total: copies.length,
    units_done: copies.filter((i) => i.status === 'done').length
  };
  const open = items.filter((i) => i.status === 'queued' || i.status === 'processing').length;
  const needsCheck = items.filter((i) => i.status === 'needs_check').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  const skipped = items.filter((i) => i.status === 'skipped').length;
  const linkMissing = items.filter((i) => i.phase === 'rewrite' && i.error_code === 'link_target_missing').length;
  const deferredByRange = items.reduce((n, i) => n + (i.result?.deferred_by_range?.length || 0), 0);
  const permissionLost = items.some((i) => i.error_code === 'destination_permission_lost' && i.status === 'failed');
  const indexItems = items.filter((i) => String(i.phase).startsWith('index_'));
  const index = job.options?.index ? {
    state: !indexItems.length ? (job.options.index_unchanged ? 'current' : 'not_started')
      : indexItems.some((i) => i.phase === 'index_finalize' && i.status === 'done') ? 'current'
        : indexItems.some((i) => i.status === 'queued' || i.status === 'processing') ? 'posting' : 'stopped'
  } : null;
  let state;
  if (job.status === 'paused' && !permissionLost) state = 'paused';
  // The appendix finalize step only waits for its parts: it does not make an unclear job "running".
  else if (needsCheck > 0 || permissionLost) {
    const working = items.filter((i) => (i.status === 'queued' || i.status === 'processing') && i.phase !== 'index_finalize'
      && !(i.phase === 'index_post' && i.status === 'queued' && i.error_code === 'index_part_order')).length;
    state = working > 0 && !permissionLost ? 'running' : 'needs_check';
  }
  else if (open > 0) state = 'running';
  else if (posts.units_total > 0 && posts.units_done === 0) state = 'failed';
  else if (index?.state === 'not_started') state = 'partial'; // an appendix was asked for and is not there
  else if (failed + skipped + linkMissing === 0) state = 'complete';
  else state = 'partial';
  return {
    state,
    percent: posts.total ? Math.floor((posts.done / posts.total) * 100) : 0,
    posts,
    phases,
    counts: { open, needs_check: needsCheck, failed, skipped, link_missing: linkMissing, deferred_links_by_range: deferredByRange },
    index,
    confirmed_once: posts.units_done,
    previously_unclear: items.filter((i) => AMBIGUOUS.has(i.error_code) || i.result?.resolution).length,
    current: items.filter((i) => i.status === 'processing').map((i) => ({ phase: i.phase, source_message_ids: ids(i) })),
    attention: items.filter((i) => ['needs_check', 'failed'].includes(i.status) || (i.status === 'skipped' && i.error_code))
      .slice(0, 50).map((i) => ({ id: i.id, phase: i.phase, status: i.status, error_code: i.error_code || null, last_error: i.last_error || null, source_message_ids: ids(i), result: i.result || null })),
    waiting: items.filter((i) => i.status === 'queued' && i.error_code).slice(0, 20).map((i) => ({ phase: i.phase, error_code: i.error_code, retry_after: i.retry_after }))
  };
}

async function loadJob(jobId) {
  const [job] = await select(TABLES.cloneJobs, `select=*&id=eq.${encodeURIComponent(jobId)}&limit=1`);
  return job || null;
}

function destinationPostId(link, destination) {
  const ref = normalizeTelegramSourceRef(link);
  const sameChat = ref.kind === 'private_post' ? ref.chatId === String(destination.chat_id)
    : ref.kind === 'public_post' ? Boolean(destination.username) && ref.chatId.toLowerCase() === `@${String(destination.username).replace(/^@/, '').toLowerCase()}` : false;
  if (!sameChat || !ref.messageId) throw new Error('resolve_link_not_in_destination');
  return ref.messageId;
}

// An appendix part whose send was unclear: "exists" records the part's id (one link), "repost" requeues it.
async function resolveIndexPart(res, job, item, body, now) {
  if (item.status !== 'needs_check') return json(res, 409, { ok: false, error: 'item_not_resolvable' });
  const [row] = await select(TABLES.destinationIndexes, `select=*&id=eq.${encodeURIComponent(item.result?.index_id)}&status=eq.posting&limit=1`);
  if (!row) return json(res, 409, { ok: false, error: 'item_not_resolvable' });
  const sameStatus = `id=eq.${encodeURIComponent(item.id)}&status=eq.needs_check`;
  if (body.resolution === 'exists') {
    const [destination] = await select(TABLES.destinations, `select=id,chat_id,username&id=eq.${encodeURIComponent(job.destination_id)}&limit=1`);
    let messageId;
    try {
      messageId = Number(destinationPostId(String((Array.isArray(body.links) ? body.links[0] : body.link) || ''), destination));
    } catch {
      return json(res, 400, { ok: false, error: 'resolve_link_not_in_destination' });
    }
    // I6 edits every part's text: a link to a copied post or another appendix part would overwrite that post.
    const k = Number(item.result.part);
    const ids = (row.part_message_ids || []).map(Number);
    const [copied, newestCopy, otherIndexes] = await Promise.all([
      select(TABLES.messageMappings, `select=id&destination_id=eq.${encodeURIComponent(job.destination_id)}&destination_message_id=eq.${messageId}&limit=1`),
      select(TABLES.messageMappings, `select=destination_message_id&destination_id=eq.${encodeURIComponent(job.destination_id)}&status=eq.copied&order=destination_message_id.desc&limit=1`),
      select(TABLES.destinationIndexes, `select=part_message_ids&destination_id=eq.${encodeURIComponent(job.destination_id)}&id=neq.${encodeURIComponent(row.id)}&limit=200`)
    ]);
    const otherParts = (otherIndexes || []).flatMap((r) => (r.part_message_ids || []).map(Number));
    if (copied?.length || otherParts.includes(messageId) || ids.some((id, i) => i !== k - 1 && id === messageId)) {
      return json(res, 409, { ok: false, error: 'resolve_link_is_other_post' });
    }
    // Parts are posted after every copy; part 1 after every other part.
    const newest = Math.max(0, Number(newestCopy?.[0]?.destination_message_id || 0), ...(k === 1 ? [...otherParts, ...ids.slice(1)] : []));
    if (!(messageId > newest)) return json(res, 409, { ok: false, error: 'resolve_link_too_old', newest });
    ids[k - 1] = messageId;
    const updated = await patch(TABLES.destinationIndexes, `id=eq.${encodeURIComponent(row.id)}&status=eq.posting`, { part_message_ids: ids, updated_at: now });
    if (!updated?.length) return json(res, 409, { ok: false, error: 'item_not_resolvable' });
    // The part's text is not known from Telegram: the back link (I6) and pin check use the planned text.
    await patch(TABLES.cloneJobItems, sameStatus, { status: 'done', result: { ...item.result, message_id: messageId, resolution: 'exists' }, finished_at: now }, { returning: false });
    await wakeIndexWaiters(job);
    await updateJobStatus(job.id);
    return json(res, 200, { ok: true, message_id: messageId });
  }
  if (body.resolution === 'repost') {
    if (String(body.confirm || '') !== REPOST_CONFIRM) return json(res, 400, { ok: false, error: 'repost_confirm_required', confirm: REPOST_CONFIRM });
    await patch(TABLES.cloneJobItems, sameStatus, {
      status: 'queued', attempts: 0, retry_after: null, claim_token: null, send_started_at: null, error_code: 'manual_repost', finished_at: null,
      result: { ...item.result, resolution: 'repost', resolved_at: now }
    }, { returning: false });
    await wakeIndexWaiters(job);
    await updateJobStatus(job.id);
    return json(res, 200, { ok: true });
  }
  return json(res, 400, { ok: false, error: 'resolution_invalid' });
}

// Parts and the finalize step poll rarely while a part waits for a person: run them again now.
async function wakeIndexWaiters(job) {
  await patch(TABLES.cloneJobItems, `job_id=eq.${encodeURIComponent(job.id)}&phase=in.(index_post,index_finalize)&status=eq.queued&error_code=in.(index_part_order,index_waiting_parts)`, { retry_after: null }, { returning: false });
  if (job.auto_run) await ensureRunnerScheduled().catch(() => {});
}

export default async function handler(req, res) {
  if (!isAuthenticated(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
  if (!method(req, res, ['GET', 'POST'])) return;

  if (req.method === 'GET') {
    const jobId = String(req.query?.job_id || '');
    if (!jobId) {
      const jobs = await select(TABLES.cloneJobs, 'select=id,source_id,destination_id,mode,status,auto_run,options,created_at,updated_at&mode=in.(full_clone,append)&order=created_at.desc&limit=30');
      return json(res, 200, { ok: true, jobs });
    }
    if (!UUID.test(jobId)) return json(res, 400, { ok: false, error: 'job_id_invalid' });
    const job = await loadJob(jobId);
    if (!job) return json(res, 404, { ok: false, error: 'job_not_found' });
    const items = await selectAll(TABLES.cloneJobItems, `select=id,phase,status,error_code,last_error,source_message_id,source_message_ids,retry_after,result,created_at&job_id=eq.${encodeURIComponent(jobId)}&order=created_at.asc`);
    const [settings] = await select(TABLES.settings, 'select=runner_warning,runner_stalled_at,runner_lease_until,clone_auto_run_enabled,scheduler_enabled&singleton=eq.true&limit=1').catch(() => []);
    return json(res, 200, { ok: true, job, progress: summarize(job, items), runner: settings || null });
  }

  const body = await readJson(req);
  const jobId = String(body.job_id || '');
  if (!UUID.test(jobId)) return json(res, 400, { ok: false, error: 'job_id_required' });
  const job = await loadJob(jobId);
  if (!job) return json(res, 404, { ok: false, error: 'job_not_found' });
  const now = new Date().toISOString();
  const action = String(body.action || '');

  if (action === 'pause') {
    await patch(TABLES.cloneJobs, `id=eq.${encodeURIComponent(jobId)}&status=in.(queued,running,failed)`, { status: 'paused', updated_at: now }, { returning: false });
    return json(res, 200, { ok: true });
  }
  if (action === 'resume') {
    await patch(TABLES.cloneJobs, `id=eq.${encodeURIComponent(jobId)}&status=eq.paused`, { status: 'running', updated_at: now }, { returning: false });
    await updateJobStatus(jobId);
    if (job.auto_run) await ensureRunnerScheduled().catch(() => {});
    return json(res, 200, { ok: true });
  }
  if (action === 'run_once') {
    return json(res, 200, { ok: true, ...(await runTick({ jobId })) });
  }
  // Appendix (design §7). Start (or start "with missing entries" after the admin agreed) once copies settled.
  if (action === 'index_start') {
    if (!job.options?.index) return json(res, 409, { ok: false, error: 'index_not_requested' });
    if (body.allow_missing === true && !job.options.index_allow_missing) {
      await patch(TABLES.cloneJobs, `id=eq.${encodeURIComponent(jobId)}`, { options: { ...job.options, index_allow_missing: true }, updated_at: now }, { returning: false });
    }
    let started;
    try {
      started = await maybeStartIndex(job, { allowMissing: body.allow_missing === true });
    } catch (error) {
      return json(res, 409, { ok: false, error: String(error?.message || 'index_start_failed').slice(0, 80) });
    }
    if (started.started) {
      await updateJobStatus(jobId);
      if (job.auto_run) await ensureRunnerScheduled().catch(() => {});
    }
    return json(res, started.started ? 200 : 409, { ok: started.started, error: started.started ? undefined : started.reason, ...started });
  }
  // [Bỏ bản dở]: only for a paused job; posted parts become pointers to the current appendix.
  if (action === 'index_abandon') {
    if (job.status !== 'paused') return json(res, 409, { ok: false, error: 'index_abandon_needs_pause' });
    const [busy] = await select(TABLES.cloneJobItems, `select=id&job_id=eq.${encodeURIComponent(jobId)}&phase=in.(index_post,index_finalize)&status=eq.processing&limit=1`);
    if (busy) return json(res, 409, { ok: false, error: 'index_item_processing' });
    const result = await abandonIndex(job, { timeoutMs: 20_000 });
    await updateJobStatus(jobId);
    return json(res, 200, { ok: true, ...result });
  }
  if (action === 'resolve' && body.item_id) {
    const [indexItem] = await select(TABLES.cloneJobItems, `select=*&id=eq.${encodeURIComponent(String(body.item_id))}&job_id=eq.${encodeURIComponent(jobId)}&phase=eq.index_post&limit=1`).catch(() => []);
    if (indexItem) return resolveIndexPart(res, job, indexItem, body, now);
  }

  // Retry and resolve add new posts: never while the destination's appendix is being posted.
  const [posting] = await select(TABLES.destinationIndexes, `select=id&destination_id=eq.${encodeURIComponent(job.destination_id)}&status=eq.posting&limit=1`).catch(() => []);
  if (posting) return json(res, 409, { ok: false, error: 'destination_index_in_progress' });

  if (action === 'retry_failed') {
    const reset = { status: 'queued', attempts: 0, retry_after: null, claim_token: null, send_started_at: null, error_code: 'manual_retry', finished_at: null };
    const rows = [
      ...((await patch(TABLES.cloneJobItems, `job_id=eq.${encodeURIComponent(jobId)}&status=eq.failed&error_code=in.(${RETRYABLE.join(',')})`, reset)) || []),
      // Edits/pins only change existing posts: any failure of theirs is safe to retry.
      ...((await patch(TABLES.cloneJobItems, `job_id=eq.${encodeURIComponent(jobId)}&status=eq.failed&phase=in.(rewrite,pin)&error_code=eq.retryable_error`, reset)) || [])
    ];
    await updateJobStatus(jobId);
    if (job.auto_run) await ensureRunnerScheduled().catch(() => {});
    return json(res, 200, { ok: true, requeued: Array.isArray(rows) ? rows.length : 0 });
  }

  if (action === 'resolve') {
    const itemId = String(body.item_id || '');
    if (!UUID.test(itemId)) return json(res, 400, { ok: false, error: 'item_id_required' });
    const [item] = await select(TABLES.cloneJobItems, `select=*&id=eq.${encodeURIComponent(itemId)}&job_id=eq.${encodeURIComponent(jobId)}&limit=1`);
    // needs_check, or an older-code copy that was failed for a manual destination check (it may have posted).
    const legacyUnclear = isLegacyUnclear(item);
    if (!item || item.phase !== 'copy' || !(item.status === 'needs_check' || legacyUnclear)) return json(res, 409, { ok: false, error: 'item_not_resolvable' });
    const sameStatus = `id=eq.${encodeURIComponent(itemId)}&status=eq.${item.status}`;
    const sourceIds = ids(item);

    if (body.resolution === 'exists') {
      const [destination] = await select(TABLES.destinations, `select=id,chat_id,username&id=eq.${encodeURIComponent(job.destination_id)}&limit=1`);
      // One link per post. An album may pass a single link only when the send already reported every id.
      const links = Array.isArray(body.links) ? body.links : [body.link];
      let given;
      try {
        given = links.map((l) => destinationPostId(String(l || ''), destination));
      } catch {
        return json(res, 400, { ok: false, error: 'resolve_link_not_in_destination' });
      }
      const known = Array.isArray(item.result?.destination_message_ids) && item.result.destination_message_ids.length === sourceIds.length
        ? item.result.destination_message_ids.map(Number) : null;
      let destIds;
      if (given.length === sourceIds.length) destIds = given;
      else if (known && given.length === 1 && known[0] === given[0]) destIds = known;
      else return json(res, 400, { ok: false, error: 'resolve_album_needs_each_link', posts: sourceIds.length });
      const existing = await select(TABLES.messageMappings, `select=source_message_id,destination_message_id&source_id=eq.${encodeURIComponent(job.source_id)}&destination_id=eq.${encodeURIComponent(job.destination_id)}&source_message_id=in.(${sourceIds.join(',')})&status=eq.copied`);
      if ((existing || []).some((m) => Number(m.destination_message_id) !== destIds[sourceIds.indexOf(Number(m.source_message_id))])) {
        return json(res, 409, { ok: false, error: 'resolve_conflicts_with_mapping' });
      }
      for (let i = 0; i < sourceIds.length; i++) {
        await upsert(TABLES.messageMappings, { source_id: job.source_id, source_message_id: sourceIds[i], destination_id: job.destination_id, destination_message_id: destIds[i], status: 'copied' }, { onConflict: 'source_id,source_message_id,destination_id' });
      }
      await patch(TABLES.cloneJobItems, sameStatus, { status: 'done', error_code: item.error_code, result: { ...(item.result || {}), resolution: 'exists', destination_message_ids: destIds }, finished_at: now }, { returning: false });
      await updateJobStatus(jobId);
      return json(res, 200, { ok: true, destination_message_ids: destIds });
    }

    if (body.resolution === 'repost') {
      if (String(body.confirm || '') !== REPOST_CONFIRM) return json(res, 400, { ok: false, error: 'repost_confirm_required', confirm: REPOST_CONFIRM });
      await patch(TABLES.cloneJobItems, sameStatus, {
        status: 'queued', attempts: 0, retry_after: null, claim_token: null, send_started_at: null, error_code: 'manual_repost', finished_at: null,
        result: { ...(item.result || {}), resolution: 'repost', resolved_at: now }
      }, { returning: false });
      await updateJobStatus(jobId);
      if (job.auto_run) await ensureRunnerScheduled().catch(() => {});
      return json(res, 200, { ok: true });
    }
    return json(res, 400, { ok: false, error: 'resolution_invalid' });
  }

  return json(res, 400, { ok: false, error: 'action_invalid' });
}
