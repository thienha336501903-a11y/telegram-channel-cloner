import { isAuthenticated } from '../../lib/auth.js';
import { json, method, readJson } from '../../lib/http.js';
import { count, select, selectAll } from '../../lib/supabase.js';
import { TABLES } from '../../lib/tables.js';
import { isReaderChannelAllowed } from '../../lib/channel-allowlist.js';
import { appendRewriteIds, countUnits, linksLeavingRange, planAppend, selectRange, sourceIndexCandidates } from '../../lib/clone-plan.js';
import { loadAppendContext } from './clone.js';
import { sourceIndexTargets } from '../../lib/clone-index-engine.js';

// Read-only wizard preview: what a clone of this source (and range) into this destination would do.
export default async function handler(req, res) {
  if (!isAuthenticated(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
  if (!method(req, res, ['POST'])) return;
  const body = await readJson(req);
  if (!body.source_id) return json(res, 400, { ok: false, error: 'source_id_required' });
  const sourceId = encodeURIComponent(body.source_id);
  const [source] = await select(TABLES.sources, `select=id,chat_id,title,username&id=eq.${sourceId}&limit=1`);
  if (!source) return json(res, 404, { ok: false, error: 'source_not_found' });

  const [messages, links, readerJobs, settingsRows] = await Promise.all([
    selectAll(TABLES.sourceMessages, `select=id,source_message_id,media_group_id,has_internal_links,is_pinned,message_type,text&source_id=eq.${sourceId}&order=source_message_id.asc`),
    selectAll(TABLES.internalLinks, `select=source_message_db_id,source_message_id&source_id=eq.${sourceId}&order=id.asc`).catch(() => []),
    select(TABLES.readerJobs, `select=status,completed_at,message_count,created_at&source_id=eq.${sourceId}&order=created_at.desc&limit=1`).catch(() => []),
    select(TABLES.settings, 'select=clone_index_enabled&singleton=eq.true&limit=1').catch(() => [])
  ]);
  const append = body.scope === 'missing';
  if (append && (body.range || !body.destination_id)) return json(res, 400, { ok: false, error: 'clone_range_invalid' });
  let plan;
  try {
    plan = selectRange(messages, body.range || null);
  } catch {
    return json(res, 400, { ok: false, error: 'clone_range_invalid' });
  }
  const known = new Set(messages.map((m) => Number(m.source_message_id)));
  const lastRead = readerJobs?.[0] || null;
  // Facts only: never claim the import is "complete" from a count.
  const reader = {
    stored_posts: messages.length,
    newest_post_id: messages.length ? Number(messages[messages.length - 1].source_message_id) : null,
    last_read: lastRead ? { status: lastRead.status, at: lastRead.completed_at || lastRead.created_at, agent_reported_posts: lastRead.message_count } : null,
    count_mismatch: Boolean(lastRead?.status === 'done' && Number.isSafeInteger(lastRead.message_count) && lastRead.message_count !== messages.length)
  };

  let destination = null;
  if (body.destination_id) {
    const destinationId = encodeURIComponent(body.destination_id);
    const [row] = await select(TABLES.destinations, `select=id,chat_id,title,source_id,active&id=eq.${destinationId}&limit=1`);
    if (row) {
      const [foreign, mapped, openItem, needsCheck] = await Promise.all([
        select(TABLES.messageMappings, `select=id&destination_id=eq.${destinationId}&source_id=neq.${sourceId}&limit=1`),
        count(TABLES.messageMappings, `destination_id=eq.${destinationId}&source_id=eq.${sourceId}&status=eq.copied`),
        select(TABLES.cloneJobItems, `select=job_id,job:${TABLES.cloneJobs}!inner(destination_id,mode)&job.destination_id=eq.${destinationId}&job.mode=in.(full_clone,append)&status=in.(queued,processing)&limit=1`),
        count(TABLES.cloneJobItems, `status=eq.needs_check&job_id=in.(${(await select(TABLES.cloneJobs, `select=id&destination_id=eq.${destinationId}&limit=200`)).map((j) => j.id).join(',') || '00000000-0000-0000-0000-000000000000'})`)
      ]);
      destination = {
        id: row.id,
        title: row.title,
        live_mirror_on: row.active === true,
        bound_to_other_source: Boolean(row.source_id && row.source_id !== source.id),
        has_other_source_posts: Boolean(foreign?.length),
        already_copied_from_this_source: mapped,
        open_job_id: openItem?.[0]?.job_id || null,
        needs_check: needsCheck
      };
    }
  }

  // Clone bổ sung: counts describe only what would be posted now.
  let selected = plan.selected;
  let appendInfo = null;
  let leavingLinks = links || [];
  if (append) {
    const ctx = await loadAppendContext(sourceId, encodeURIComponent(body.destination_id));
    // A source appendix confirmed earlier for this destination is never "missing" (it is never copied).
    const exclude = (await sourceIndexTargets(String(body.destination_id))).ids;
    const set = planAppend(plan.selected, ctx.mapped, { copyPartialAlbums: body.copy_partial_albums === true, exclude });
    const copyIds = new Set(set.copy.flat());
    selected = plan.selected.filter((m) => copyIds.has(Number(m.source_message_id)));
    const rewrites = appendRewriteIds({ copyIds, messages, links: links || [], mapped: ctx.mapped, earlier: ctx.earlier });
    // A link to a post the destination already holds resolves to it: not "leaving".
    leavingLinks = leavingLinks.filter((l) => !ctx.mapped.has(Number(l.source_message_id)));
    appendInfo = {
      already_units: set.already,
      partial_albums: set.partial,
      late_units: set.late,
      relink_old_posts: rewrites.filter((id) => !copyIds.has(id)).length
    };
  }

  json(res, 200, {
    ok: true,
    allowlisted: isReaderChannelAllowed(source),
    reader,
    scope: append ? 'missing' : null,
    index_available: settingsRows?.[0]?.clone_index_enabled === true,
    source_index_candidates: settingsRows?.[0]?.clone_index_enabled === true ? sourceIndexCandidates(messages, links || []) : [],
    range: plan.range,
    range_expanded: plan.expanded,
    ...countUnits(selected),
    links_leaving_range: linksLeavingRange(selected, leavingLinks, known),
    pinned_posts: selected.filter((m) => m.is_pinned).length,
    append: appendInfo,
    destination
  });
}
