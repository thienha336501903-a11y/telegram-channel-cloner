import { isAuthenticated } from '../../lib/auth.js';
import { json, method, readJson } from '../../lib/http.js';
import { runTick } from '../../lib/engine.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Manual run of ONE job (V1+): never "everything queued", so a click cannot post an unrelated backlog.
export default async function handler(req, res) {
  if (!isAuthenticated(req)) return json(res, 401, { ok: false, error: 'unauthorized' });
  if (!method(req, res, ['POST'])) return;
  const body = await readJson(req).catch(() => ({}));
  const jobId = String(body?.job_id || '');
  if (!UUID.test(jobId)) return json(res, 400, { ok: false, error: 'job_id_required' });
  const result = await runTick({ jobId });
  json(res, 200, { ok: true, ...result });
}
