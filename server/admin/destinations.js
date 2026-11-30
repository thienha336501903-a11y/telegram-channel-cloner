import { isAuthenticated } from '../../lib/auth.js';
import { json, method, readJson } from '../../lib/http.js';
import { getBotIdentity, getChat, telegram, TelegramError } from '../../lib/telegram.js';
import { normalizeTelegramSourceRef } from '../../lib/links.js';
import { count, insert, patch, select } from '../../lib/supabase.js';
import { TABLES } from '../../lib/tables.js';

// V1+: add a destination by pasting a post link (or @username / chat id). Shows the bot and its rights.
// Not bound to MASTER: the source is attached when the first clone into it is created.
// Re-registering keeps the existing `active` (live mirror) and source binding.
export default async function handler(req, res) {
  if (!isAuthenticated(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
  if (!method(req, res, ['POST'])) return;
  const body = await readJson(req);
  const raw = String(body.ref ?? body.chat_id ?? '').trim();
  if (!raw) return json(res, 400, { ok: false, error: 'chat_id_required' });
  if (/t\.me\/(\+|joinchat\/)/i.test(raw)) return json(res, 400, { ok: false, error: 'destination_invite_link_not_supported' });
  let chatId;
  try {
    chatId = normalizeTelegramSourceRef(raw).chatId;
  } catch {
    return json(res, 400, { ok: false, error: 'destination_ref_invalid' });
  }

  const bot = await getBotIdentity().catch(() => null);
  let chat;
  try {
    chat = await getChat(chatId);
  } catch (error) {
    if (!(error instanceof TelegramError)) throw error;
    // Typically the bot is not in the channel: say which bot to add instead of a bare "API error".
    return json(res, 400, { ok: false, error: 'destination_not_visible_to_bot', bot_username: bot?.username || null, description: error.message });
  }
  if (chat.type !== 'channel') return json(res, 400, { ok: false, error: 'destination_must_be_channel' });
  // Any registered source channel (allowlisted or not) must never become a write target.
  const sourceRows = await select(TABLES.sources, `select=id&chat_id=eq.${encodeURIComponent(String(chat.id))}&limit=1`);
  if (sourceRows?.length) return json(res, 400, { ok: false, error: 'destination_cannot_equal_source' });

  let rights = null;
  if (bot?.id) {
    const member = await telegram('getChatMember', { chat_id: chat.id, user_id: bot.id }).catch(() => null);
    if (member) {
      const creator = member.status === 'creator';
      rights = {
        is_admin: creator || member.status === 'administrator',
        can_post: creator || member.can_post_messages === true,
        can_edit: creator || member.can_edit_messages === true,
        // In channels pinning is tied to editing rights; report both so the UI can ask for the right toggle.
        can_pin: creator || member.can_pin_messages === true || member.can_edit_messages === true
      };
    }
  }
  const missing = rights ? Object.entries({ is_admin: 'admin', can_post: 'post', can_edit: 'edit', can_pin: 'pin' }).filter(([k]) => !rights[k]).map(([, v]) => v) : null;

  const now = new Date().toISOString();
  const [existing] = await select(TABLES.destinations, `select=id&chat_id=eq.${encodeURIComponent(String(chat.id))}&limit=1`);
  let destination;
  if (existing) {
    [destination] = (await patch(TABLES.destinations, `id=eq.${encodeURIComponent(existing.id)}`, { title: chat.title || null, username: chat.username || null, verified_at: now, updated_at: now })) || [];
  } else {
    // New destinations never mirror live posts until explicitly enabled (fail closed).
    [destination] = (await insert(TABLES.destinations, { chat_id: String(chat.id), title: chat.title || body.title || null, username: chat.username || null, source_id: null, active: false, verified_at: now })) || [];
  }
  const destinationId = destination?.id || existing?.id;
  const posts = destinationId ? await count(TABLES.messageMappings, `destination_id=eq.${encodeURIComponent(destinationId)}`).catch(() => null) : null;
  json(res, 200, { ok: true, destination: destination || existing || null, bot: bot ? { username: bot.username } : null, rights, missing, existing_posts: posts });
}
