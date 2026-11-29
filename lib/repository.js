import { count, insert, patch, rpc, select, selectAll, upsert } from './supabase.js';
import { TABLES } from './tables.js';
import { assertReaderChannelAllowed, isReaderChannelAllowed } from './channel-allowlist.js';

export async function getActiveSource() {
  const rows = await select(TABLES.sources, 'select=*&active=eq.true&limit=1');
  return rows?.[0] || null;
}

export async function getActiveSourceByChatId(chatId) {
  const value = String(chatId ?? '').trim();
  if (!value) return null;
  const rows = await select(TABLES.sources, `select=*&active=eq.true&chat_id=eq.${encodeURIComponent(value)}&limit=1`);
  return rows?.[0] && isReaderChannelAllowed(rows[0]) ? rows[0] : null;
}

// V4 can map many courses to many registered Telegram sources. A source does not
// need to remain the current MASTER to keep receiving/indexing live channel posts.
// The active flag is still used by the clone/mirror subsystem to identify MASTER.
export async function getSourceByChatId(chatId) {
  const value = String(chatId ?? '').trim();
  if (!value) return null;
  const rows = await select(TABLES.sources, `select=*&chat_id=eq.${encodeURIComponent(value)}&limit=1`);
  // Not allowlisted = unknown here: live posts from that chat are ignored by the webhook.
  return rows?.[0] && isReaderChannelAllowed(rows[0]) ? rows[0] : null;
}

export async function getSourceById(id) {
  const rows = await select(TABLES.sources, `select=*&id=eq.${encodeURIComponent(id)}&limit=1`);
  return rows?.[0] || null;
}

export async function getDestinationById(id) {
  const rows = await select(TABLES.destinations, `select=*&id=eq.${encodeURIComponent(id)}&limit=1`);
  return rows?.[0] || null;
}

export async function listSources() {
  return select(TABLES.sources, 'select=*&order=created_at.desc');
}

export async function listDestinations({ activeOnly = false } = {}) {
  const filter = activeOnly ? '&active=eq.true' : '';
  return select(TABLES.destinations, `select=*${filter}&order=created_at.asc`);
}

export async function upsertSource(source) {
  assertReaderChannelAllowed(source);
  return upsert(TABLES.sources, source, { onConflict: 'chat_id' });
}

export async function upsertDestination(destination) {
  return upsert(TABLES.destinations, destination, { onConflict: 'chat_id' });
}

export async function upsertSourceMessage(message) {
  return upsert(TABLES.sourceMessages, message, { onConflict: 'source_id,source_message_id' });
}

export async function getSourceMessage(sourceId, sourceMessageId) {
  const rows = await select(TABLES.sourceMessages, `select=*&source_id=eq.${encodeURIComponent(sourceId)}&source_message_id=eq.${sourceMessageId}&limit=1`);
  return rows?.[0] || null;
}

export async function syncSourceIndexedMessageCount(sourceId) {
  const value = String(sourceId || '').trim();
  if (!value) return null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rows = await select(TABLES.sources, `select=id,indexed_message_count&id=eq.${encodeURIComponent(value)}&limit=1`);
    const source = rows?.[0];
    if (!source) return null;

    const actual = await count(TABLES.sourceMessages, `source_id=eq.${encodeURIComponent(value)}`);
    const rawCurrent = source.indexed_message_count;
    const currentNumber = Number(rawCurrent ?? 0);
    const current = Number.isSafeInteger(currentNumber) && currentNumber >= 0 ? currentNumber : 0;
    if (current === actual) return source;

    const countFilter = rawCurrent === null || rawCurrent === undefined
      ? 'indexed_message_count=is.null'
      : `indexed_message_count=eq.${current}`;
    const updated = await patch(
      TABLES.sources,
      `id=eq.${encodeURIComponent(value)}&${countFilter}`,
      { indexed_message_count: actual, updated_at: new Date().toISOString() }
    );
    if (updated?.length) return updated[0];
  }

  throw new Error('source_index_count_concurrent_update');
}

export async function getMappings(destinationId) {
  const rows = await selectAll(TABLES.messageMappings, `select=source_message_id,destination_message_id&destination_id=eq.${encodeURIComponent(destinationId)}&status=eq.copied&order=source_message_id.asc,source_id.asc`);
  return new Map((rows || []).map((r) => [Number(r.source_message_id), Number(r.destination_message_id)]));
}

export async function getMapping(sourceId, sourceMessageId, destinationId) {
  const rows = await select(TABLES.messageMappings, `select=*&source_id=eq.${encodeURIComponent(sourceId)}&source_message_id=eq.${sourceMessageId}&destination_id=eq.${encodeURIComponent(destinationId)}&limit=1`);
  return rows?.[0] || null;
}

export async function upsertMapping(row) {
  return upsert(TABLES.messageMappings, row, { onConflict: 'source_id,source_message_id,destination_id' });
}

export async function recordInternalLinks(sourceId, sourceMessageDbId, links) {
  if (!links.length) return [];
  return upsert(TABLES.internalLinks, links.map((l) => ({
    source_id: sourceId,
    source_message_db_id: sourceMessageDbId,
    source_message_id: l.source_message_id,
    location: l.location,
    original_url: l.full
  })), { onConflict: 'source_message_db_id,location,original_url' });
}

export async function enqueueForDestinations({ sourceId, sourceMessageId, destinationIds, reason = 'new_message' }) {
  if (!destinationIds.length) return [];
  const jobs = [];
  for (const destinationId of destinationIds) {
    const [job] = await insert(TABLES.cloneJobs, {
      source_id: sourceId,
      destination_id: destinationId,
      mode: reason,
      status: 'queued'
    });
    await insert(TABLES.cloneJobItems, {
      job_id: job.id,
      source_message_id: sourceMessageId,
      phase: 'copy',
      status: 'queued'
    });
    jobs.push(job);
  }
  return jobs;
}

// Claim scope (V1+): the cron runner passes { autoOnly: true } (only auto_run jobs, filtered in SQL via the
// !inner embed); a manual run passes { jobId }. Each claim stamps the tick's token so recovery can tell rows
// claimed by this code from rows left by older code.
export async function claimQueuedItems(limit, { autoOnly = false, jobId = null, token = null } = {}) {
  const now = encodeURIComponent(new Date().toISOString());
  const scope = `${autoOnly ? '&job.auto_run=is.true' : ''}${jobId ? `&job_id=eq.${encodeURIComponent(jobId)}` : ''}`;
  const items = await select(TABLES.cloneJobItems, `select=*,job:${TABLES.cloneJobs}!inner(id,source_id,destination_id,status,mode,auto_run,options)&job.status=neq.paused${scope}&status=eq.queued&or=(retry_after.is.null,retry_after.lte.${now})&order=created_at.asc&limit=${limit}`);
  const claimed = [];
  for (const item of items || []) {
    const values = { status: 'processing', attempts: Number(item.attempts || 0) + 1, started_at: new Date().toISOString() };
    if (token) Object.assign(values, { claim_token: token, send_started_at: null });
    const updated = await patch(TABLES.cloneJobItems, `id=eq.${item.id}&status=eq.queued`, values);
    if (updated?.length) claimed.push({ ...item, ...updated[0] });
  }
  return claimed;
}

// Recovery of items still 'processing' after their tick died (a tick lives at most 60 s).
// Rows claimed by V1+ (claim_token set), stuck > 3 min: a copy/index post that reached send_started_at may have
// posted -> needs_check (never re-posted); anything else had not posted or only edits -> requeue (< 5 attempts).
// Rows left by older code (no claim_token), stuck > 10 min, keep the old rule: rewrite/pin requeue (< 5 attempts),
// everything else failed for a manual destination check.
export const STUCK_PROCESSING_MS = 10 * 60 * 1000;
export const STUCK_V1PLUS_MS = 3 * 60 * 1000;
export async function recoverStuckItems(now = Date.now(), { autoOnly = false, jobId = null } = {}) {
  const at = (ms) => encodeURIComponent(new Date(now - ms).toISOString());
  const finished_at = new Date(now).toISOString();
  const result = { requeued: 0, failed: 0, needs_check: 0 };
  const n = (rows) => (Array.isArray(rows) ? rows.length : 0);

  let scope = jobId ? `&job_id=eq.${encodeURIComponent(jobId)}` : '';
  if (autoOnly) {
    const stuck = await select(TABLES.cloneJobItems, `select=id,job:${TABLES.cloneJobs}!inner(auto_run)&job.auto_run=is.true&status=eq.processing&started_at=lt.${at(STUCK_V1PLUS_MS)}&limit=200`);
    if (!stuck?.length) return result;
    scope = `&id=in.(${stuck.map((r) => r.id).join(',')})`;
  }

  const fresh = `status=eq.processing&claim_token=not.is.null&started_at=lt.${at(STUCK_V1PLUS_MS)}${scope}`;
  result.needs_check += n(await patch(TABLES.cloneJobItems, `${fresh}&phase=in.(copy,index_post)&send_started_at=not.is.null`, {
    status: 'needs_check', error_code: 'ambiguous_stuck_after_send', last_error: 'stuck_after_send_check_destination', finished_at
  }));
  result.requeued += n(await patch(TABLES.cloneJobItems, `${fresh}&attempts=lt.5`, { status: 'queued', error_code: 'requeued_after_stuck', send_started_at: null, claim_token: null }));
  result.failed += n(await patch(TABLES.cloneJobItems, fresh, { status: 'failed', error_code: 'stuck_retry_exhausted', last_error: 'stuck_retry_exhausted', finished_at }));

  const legacy = `status=eq.processing&claim_token=is.null&started_at=lt.${at(STUCK_PROCESSING_MS)}${scope}`;
  result.requeued += n(await patch(TABLES.cloneJobItems, `phase=in.(rewrite,pin)&attempts=lt.5&${legacy}`, {
    status: 'queued',
    last_error: 'requeued_after_stuck_processing'
  }));
  result.failed += n(await patch(TABLES.cloneJobItems, legacy, {
    status: 'failed',
    last_error: 'stuck_processing_check_destination',
    finished_at
  }));
  return result;
}

export async function finishItem(itemId, values) {
  return patch(TABLES.cloneJobItems, `id=eq.${itemId}`, { ...values, finished_at: new Date().toISOString() });
}

// Fencing write right before a Telegram send: only the tick that still owns the claim may send.
export async function markSendStarted(item) {
  if (!item.claim_token) return true; // legacy direct call without a claim (tests); the runner always claims with a token
  const rows = await patch(TABLES.cloneJobItems, `id=eq.${item.id}&status=eq.processing&claim_token=eq.${item.claim_token}`, { send_started_at: new Date().toISOString() });
  return Boolean(rows?.length);
}

// Give back a claimed item that was not sent (deadline, destination limit, lock, pre-send error).
export async function releaseItem(item, { retryAfterMs = 0, keepAttempt = false, errorCode = null, lastError } = {}) {
  const values = { status: 'queued', send_started_at: null, claim_token: null };
  if (!keepAttempt) values.attempts = Math.max(0, Number(item.attempts || 1) - 1);
  if (retryAfterMs) values.retry_after = new Date(Date.now() + retryAfterMs).toISOString();
  if (errorCode) values.error_code = errorCode;
  if (lastError !== undefined) values.last_error = lastError;
  const filter = item.claim_token ? `&claim_token=eq.${item.claim_token}&send_started_at=is.null` : '';
  return patch(TABLES.cloneJobItems, `id=eq.${item.id}&status=eq.processing${filter}`, values);
}

// One runner at a time (manual or cron). The lease outlives maxDuration (60 s) so a killed tick cannot overlap
// the next one. The cron path also requires both switches in the same atomic update.
export const RUNNER_LEASE_MS = 70_000;
export async function acquireRunnerLease(owner, { autoOnly = false } = {}) {
  const now = new Date();
  const switches = autoOnly ? '&clone_auto_run_enabled=is.true&scheduler_enabled=is.true' : '';
  const rows = await patch(TABLES.settings, `singleton=eq.true${switches}&or=(runner_lease_until.is.null,runner_lease_until.lt.${encodeURIComponent(now.toISOString())})`, {
    runner_lease_owner: owner,
    runner_lease_until: new Date(now.getTime() + RUNNER_LEASE_MS).toISOString()
  });
  return Boolean(rows?.length);
}

export async function releaseRunnerLease(owner) {
  return patch(TABLES.settings, `singleton=eq.true&runner_lease_owner=eq.${owner}`, { runner_lease_owner: null, runner_lease_until: null }, { returning: false });
}

export async function ensureRunnerScheduled() {
  return rpc('tgcloner_runner_ensure', {});
}

export async function updateJobStatus(jobId) {
  // Count per status instead of loading items: a plain select stops at Max rows (1000) and could
  // mark a large job done while items past the cap are still queued or failed.
  const job = `job_id=eq.${encodeURIComponent(jobId)}`;
  const [total, failed, done, queued, processing, skipped, needsCheck] = await Promise.all([
    count(TABLES.cloneJobItems, job),
    count(TABLES.cloneJobItems, `${job}&status=eq.failed`),
    count(TABLES.cloneJobItems, `${job}&status=eq.done`),
    count(TABLES.cloneJobItems, `${job}&status=eq.queued`),
    count(TABLES.cloneJobItems, `${job}&status=eq.processing`),
    count(TABLES.cloneJobItems, `${job}&status=eq.skipped`),
    count(TABLES.cloneJobItems, `${job}&status=eq.needs_check`)
  ]);
  let status = 'running';
  if (queued + processing > 0) status = queued === total ? 'queued' : 'running';
  else if (total === 0) status = 'queued';
  else if (failed + needsCheck > 0) status = 'failed';
  else if (done + skipped === total) status = 'done';
  // Never overwrite a pause: the PATCH only matches a job that is not paused (atomic per row).
  return patch(TABLES.cloneJobs, `id=eq.${jobId}&status=neq.paused`, { status, updated_at: new Date().toISOString() });
}

export async function logEvent(event) {
  return insert(TABLES.syncEvents, event, { returning: false });
}
