// Fills in where each saved posting should be sent, for postings discovered
// before discovery looked for application addresses.
//
// - Uses only an address the posting publishes for applications; never guesses.
// - Marks every other posting "Apply via online form".
// - Updates a current AI draft's "To" only when it holds no real address, so
//   an address you typed yourself is never replaced.
// - Sends nothing and schedules nothing.
// - Logs counts only (Actions logs are public on a public repository).
//
// Usage: SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/find-recipients.mjs [--apply]
// Without --apply it only reports what it would change.
import { findApplicationContact } from '../supabase/functions/discover-opportunities/contact.mjs';
import { supabaseHeaders } from './send-due-emails.mjs';

const VALID_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function planRecipientUpdates(opportunities, drafts) {
  const draftsByOpportunity = new Map(drafts.map(draft => [draft.opportunity_id, draft]));
  const opportunityUpdates = [];
  const draftUpdates = [];
  const counts = { postings: opportunities.length, email: 0, form: 0, drafts_updated: 0, drafts_kept: 0 };
  for (const opportunity of opportunities) {
    const found = findApplicationContact({
      applicationContact: opportunity.raw_payload?.applicationContact,
      description: opportunity.description,
      sourceUrl: opportunity.source_url,
    });
    counts[found.application_channel]++;
    if (opportunity.contact !== found.contact) opportunityUpdates.push({ id: opportunity.id, contact: found.contact });
    const draft = draftsByOpportunity.get(opportunity.id);
    if (!draft) continue;
    if (VALID_EMAIL.test(String(draft.recipient ?? '').trim())) { counts.drafts_kept++; continue; }
    if ((draft.recipient ?? null) !== found.verified_recipient) {
      draftUpdates.push({ id: draft.id, recipient: found.verified_recipient });
      counts.drafts_updated++;
    }
  }
  return { opportunityUpdates, draftUpdates, counts };
}

async function rest(base, key, path, init = {}) {
  const response = await fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...supabaseHeaders(key), ...(init.headers ?? {}) } });
  if (!response.ok) throw new Error(`supabase_${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function main() {
  const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
  if (!base || !key) { console.error('missing_supabase_configuration'); process.exit(1); }
  const apply = process.argv.includes('--apply');
  const opportunities = await rest(base, key, 'opportunity_records?select=id,contact,description,source_url,raw_payload&limit=1000');
  const drafts = await rest(base, key, 'email_drafts?select=id,opportunity_id,recipient&is_current=eq.true&limit=1000');
  const plan = planRecipientUpdates(opportunities, drafts);
  if (apply) {
    for (const update of plan.opportunityUpdates) {
      await rest(base, key, `opportunity_records?id=eq.${update.id}`, { method: 'PATCH', body: JSON.stringify({ contact: update.contact }) });
    }
    for (const update of plan.draftUpdates) {
      await rest(base, key, `email_drafts?id=eq.${update.id}`, { method: 'PATCH', body: JSON.stringify({ recipient: update.recipient }) });
    }
  }
  console.log(JSON.stringify({ applied: apply, ...plan.counts, postings_updated: plan.opportunityUpdates.length }));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(error => { console.error(error.message); process.exit(1); });
