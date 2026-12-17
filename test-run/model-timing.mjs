// One-off test: tailors one queued-before job with one model, with no time
// limit, and times each part. Nothing is written to the database except the
// usual model credit reservation. Results (PDF, LaTeX, timings) are
// encrypted with test-run/result-key.pub.pem before they reach the public log.
// Logs print only times and counts.
import { mkdir, writeFile } from 'node:fs/promises';
import { askModel, ollamaFetch, createRouter, processJob, compilePdf } from '../scripts/tailor-cvs.mjs';
import { supabaseHeaders } from '../scripts/send-due-emails.mjs';

const env = process.env;
const URL = (env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = env.SUPABASE_SERVICE_ROLE_KEY || '';
const MODEL = env.TEST_MODEL;
const JOB = env.TEST_JOB_ID;
const sec = (ms) => Math.round(ms / 100) / 10;

async function get(path) {
  const r = await fetch(`${URL}/rest/v1/${path}`, { headers: supabaseHeaders(KEY) });
  if (!r.ok) throw new Error(`get_http_${r.status}`);
  return r.json();
}
async function rpc(name, args) {
  const r = await fetch(`${URL}/rest/v1/rpc/${name}`, { method: 'POST', headers: supabaseHeaders(KEY), body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc_${name}_http_${r.status}`);
  return r.json();
}

const [row] = await get(`cv_tailor_jobs?id=eq.${JOB}&select=id,user_id,opportunity_id`);
const [profile] = await get(`cv_studio_profiles?user_id=eq.${row.user_id}&select=form`);
const [opp] = await get(`opportunity_records?id=eq.${row.opportunity_id}&user_id=eq.${row.user_id}&select=id,organization,position,research_area,opportunity_type,city,country,requirements,description`);
opp.description = (opp.description || '').slice(0, 20000);

const calls = [];
// Keeps Ollama's own counters for each answer (token counts and durations only).
const countingFetch = async (url, init) => {
  const response = await ollamaFetch(url, init);
  const json = response.json;
  response.json = async () => {
    const data = await json();
    calls.push({
      done_reason: data.done_reason, load_s: sec((data.load_duration || 0) / 1e6),
      prompt_tokens: data.prompt_eval_count, prompt_s: sec((data.prompt_eval_duration || 0) / 1e6),
      answer_tokens: data.eval_count, answer_s: sec((data.eval_duration || 0) / 1e6)
    });
    return data;
  };
  return response;
};

let modelMs = 0, compileMs = 0, compiles = 0, pdf = null;
// The production router and limits (14B 30 min, 4B 15 min); each runner has only its own model.
const SIZE = MODEL.endsWith('14b') ? '14b' : '4b';
const router = createRouter({
  big: 'cv-tailor-14b', small: 'cv-tailor-4b',
  ask: async (model, messages, schema, timeoutMs) => {
    const s = Date.now();
    try { return await askModel(messages, schema, { model, timeoutMs, fetchImpl: countingFetch }); } finally { modelMs += Date.now() - s; }
  }
});
const deps = {
  reserve: (userId) => rpc('automation_reserve_model_credits', { p_user_id: userId, p_units: 1 }),
  router,
  compile: async (tex) => { const s = Date.now(); try { return await compilePdf(tex); } finally { compileMs += Date.now() - s; compiles++; } },
  upload: async (_path, bytes) => { pdf = bytes; }
};

const started = Date.now();
let result = null, error = null;
try {
  result = await processJob({ id: row.id, user_id: row.user_id, mode: 'tailor', model_size: SIZE, opportunity: opp, master_form: profile.form }, deps);
} catch (e) {
  error = /^[a-z0-9_]+$/.test(e?.code || '') ? e.code : 'unexpected_error';
}
const timings = { model: MODEL, total_s: sec(Date.now() - started), model_s: sec(modelMs), compile_s: sec(compileMs), compiles, calls, error, pages: result?.report?.pages ?? null };
await mkdir('out', { recursive: true });
await writeFile('out/timings.json', JSON.stringify({ ...timings, report: result?.report ?? null }, null, 2));
if (pdf) await writeFile(`out/${MODEL}.pdf`, pdf);
if (result?.tex) await writeFile(`out/${MODEL}.tex`, result.tex);
const r = result?.report || {};
console.log(`job_terms=${r.job_terms ?? 'none'} added_entries=${(r.added_entries || []).length} fallback=${r.fallback_reason || 'none'}`);
console.log(`model=${MODEL} total_s=${timings.total_s} model_s=${timings.model_s} compile_s=${timings.compile_s} compiles=${compiles} pages=${timings.pages} error=${error || 'none'}`);
for (const c of calls) console.log(`  answer: done=${c.done_reason} load_s=${c.load_s} prompt_tokens=${c.prompt_tokens} prompt_s=${c.prompt_s} answer_tokens=${c.answer_tokens} answer_s=${c.answer_s}`);
