// Daily discovery run for GitHub Actions: refresh the verified profile, then
// discover and prepare opportunities (drafts only; nothing is sent).
// Uses the server-key path of the schedule workers (x-schedule-key), so the
// Supabase functions need SCHEDULE_API_KEY and SCHEDULE_OWNER_USER_ID secrets.
// Logs show only status and counts.
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SCHEDULE_API_KEY || '';

async function callWorker(name) {
  const response = await fetch(`${SUPABASE_URL}/functions/v1/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-schedule-key': KEY },
    body: JSON.stringify({ request_id: crypto.randomUUID() }),
    signal: AbortSignal.timeout(170_000)
  });
  let payload = {};
  try { payload = await response.json(); } catch { /* ignore */ }
  const counts = payload.counts && typeof payload.counts === 'object'
    ? Object.entries(payload.counts).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => `${k}=${v}`).join(' ')
    : '';
  const status = typeof payload.status === 'string' ? payload.status : (typeof payload.error === 'string' ? payload.error : 'unknown');
  console.log(`${name}: http=${response.status} status=${/^[a-z_]+$/.test(status) ? status : 'unknown'} ${counts}`.trim());
  return response.ok;
}

if (!SUPABASE_URL || !KEY) {
  console.log('Daily workers: SUPABASE_URL or SCHEDULE_API_KEY secret missing; skipped.');
} else {
  const profileOk = await callWorker('sync-profile');
  const discoveryOk = await callWorker('discover-opportunities');
  if (!profileOk || !discoveryOk) process.exitCode = 1;
}
