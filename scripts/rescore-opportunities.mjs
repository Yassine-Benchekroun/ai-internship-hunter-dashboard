// Recomputes match scores for saved postings after the scoring rules change.
// Runs in GitHub Actions (.github/workflows/rescore.yml), on demand and when
// the scoring code changes on main. Uses the same evidence as discovery:
// verified profile facts checked within the profile age limit, and the
// approved Master CV. The database reclassifies each score (cutoff 70).
// Logs are public: only counts are printed.
import { scoreOpportunity } from '../supabase/functions/discover-opportunities/core.mjs';
import { supabaseHeaders } from './send-due-emails.mjs';

const env = process.env;

export function freshFacts(facts, maxAgeHours, now = Date.now()) {
  const maxAge = Math.min(Math.max(Number(maxAgeHours) || 168, 1), 2160) * 3600000;
  return facts.filter(f => f.verification_status === 'verified' && now - Date.parse(f.last_verified_at) <= maxAge);
}

export function rescoreAll(opportunities, facts, masterText) {
  const changes = [];
  for (const o of opportunities) {
    const record = { position: o.position || '', description: o.description || '', requirements: Array.isArray(o.requirements) ? o.requirements.map(String) : [] };
    const s = scoreOpportunity(record, facts, masterText);
    if (s.match_score !== o.match_score || JSON.stringify(s.score_breakdown) !== JSON.stringify(o.score_breakdown)) {
      changes.push({ id: o.id, match_score: s.match_score, score_breakdown: s.score_breakdown, verified_skills: s.verified_skills, missing_skills: s.missing_skills, projects: s.projects });
    }
  }
  return changes;
}

async function main() {
  const base = (env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
  const userId = (env.SCHEDULE_OWNER_USER_ID || '').trim();
  if (!base || !key) throw new Error('missing_supabase_configuration');
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error('missing_owner_user_id');
  const get = async (path) => {
    const response = await fetch(`${base}/rest/v1/${path}`, { headers: supabaseHeaders(key) });
    if (!response.ok) throw new Error(`supabase_${response.status}`);
    return response.json();
  };
  const [config] = await get(`schedule_configuration?select=max_profile_age_hours&user_id=eq.${userId}`);
  const facts = freshFacts(await get(`profile_facts?select=category,name,description,verification_status,last_verified_at&user_id=eq.${userId}&verification_status=eq.verified&limit=2000`), config?.max_profile_age_hours);
  const [master] = await get(`master_cv_versions?select=content&user_id=eq.${userId}&is_current=eq.true&limit=1`);
  const opportunities = await get(`opportunity_records?select=id,position,description,requirements,match_score,score_breakdown&user_id=eq.${userId}&limit=5000`);
  const changes = rescoreAll(opportunities, facts, master?.content ?? '');
  let updated = 0;
  for (let i = 0; i < changes.length; i += 200) {
    const response = await fetch(`${base}/rest/v1/rpc/automation_rescore_opportunities`, {
      method: 'POST', headers: supabaseHeaders(key), body: JSON.stringify({ p_user_id: userId, p_scores: changes.slice(i, i + 200) })
    });
    if (!response.ok) throw new Error(`rescore_http_${response.status}`);
    updated += Number(await response.json()) || 0;
  }
  const top = opportunities.filter(o => (changes.find(c => c.id === o.id)?.match_score ?? o.match_score) >= 70).length;
  console.log(`Rescore: postings=${opportunities.length} facts=${facts.length} master_cv=${master?.content ? 1 : 0} changed=${changes.length} updated=${updated} top_matches=${top}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`Rescore failed: ${/^[a-z0-9_]+$/.test(error.message) ? error.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
