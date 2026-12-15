// Tailors CVs queued in CV Studio. Runs in GitHub Actions (.github/workflows/cv-tailor.yml).
//
// For each job: reserve model credits, ask the open model (Ollama, JSON schema)
// for a plan, apply it with the fact guard (dist/cv-core.js), render the LaTeX,
// compile the PDF, upload it to the private application-files bucket and let
// the database attach it to the matching scheduled email.
//
// Logs are public on a public repository: only counts and error codes are
// printed, never CV text, job text, model output or LaTeX logs.
import { mkdtemp, writeFile, readFile, rm, appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import '../dist/cv-core.js';
import { supabaseHeaders } from './send-due-emails.mjs';

const cv = globalThis.AIH_cvCore;
const env = process.env;
const SUPABASE_URL = (env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
const OLLAMA = (env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = env.CV_MODEL || 'qwen3:4b-instruct-2507-q4_K_M';
const LIMIT = Math.min(Math.max(Number(env.CV_JOB_LIMIT || 8), 1), 30);
const LATEX = env.LATEX_ENGINE || 'tectonic';

export class JobError extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function rpc(name, args) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: supabaseHeaders(SERVICE_KEY), body: JSON.stringify(args)
  });
  if (!response.ok) throw new Error(`rpc_${name}_http_${response.status}`);
  return response.json();
}

// Hybrid Qwen3 tags think by default; the instruct and fine-tuned models do not.
export function thinkOption(model) {
  return /^qwen3:(0\.6|1\.7|4|8|14|32)b(-q\w+)?$/.test(model) ? { think: false } : {};
}

export async function askModel(messages, schema, { model = MODEL, fetchImpl = fetch } = {}) {
  let lastError = 'model_bad_json';
  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    try {
      response = await fetchImpl(`${OLLAMA}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, messages, format: schema, stream: false, ...thinkOption(model),
          options: { temperature: 0.2, num_ctx: 8192, num_predict: 1500 }
        }),
        signal: AbortSignal.timeout(15 * 60 * 1000)
      });
    } catch {
      throw new JobError('model_unavailable');
    }
    if (!response.ok) throw new JobError(response.status === 404 ? 'model_not_found' : 'model_unavailable');
    const data = await response.json();
    try {
      return JSON.parse(data?.message?.content || '');
    } catch {
      lastError = 'model_bad_json';
    }
  }
  throw new JobError(lastError);
}

// "CV_First_Last.pdf" from the header's large name, else "CV.pdf".
export function attachmentName(form) {
  const doc = form.preamble.split('\\begin{document}').pop();
  const m = /\\(?:Huge|huge|LARGE|Large)\s*(?:\\scshape\s*|\\bfseries\s*)*([^{}\\]+)/.exec(doc);
  const name = m ? cv.latexToText(m[1]).replace(/[^\p{L}\p{N} .'-]+/gu, '').trim() : '';
  return name ? `CV_${name.replace(/\s+/g, '_').slice(0, 80)}.pdf` : 'CV.pdf';
}

function run(cmd, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(127); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
}

export async function compilePdf(tex, { engine = LATEX } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cv-'));
  try {
    const attempts = [tex];
    // Times New Roman needs Microsoft's fonts; TeX Gyre Termes has the same metrics.
    if (/\\setmainfont\{Times New Roman\}/.test(tex)) attempts.push(tex.replace(/\\setmainfont\{Times New Roman\}/g, '\\setmainfont{TeX Gyre Termes}'));
    for (const source of attempts) {
      await writeFile(path.join(dir, 'cv.tex'), source, 'utf8');
      const code = engine === 'tectonic'
        ? await run('tectonic', ['-X', 'compile', '--keep-logs', 'cv.tex'], dir, 5 * 60 * 1000)
        : await run(engine, ['-interaction=nonstopmode', '-halt-on-error', 'cv.tex'], dir, 5 * 60 * 1000);
      if (code === 0) {
        const pdf = await readFile(path.join(dir, 'cv.pdf'));
        if (pdf.length > 5 * 1024 * 1024) throw new JobError('pdf_too_large');
        return pdf;
      }
    }
    throw new JobError('latex_compile_failed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function uploadPdf(objectPath, pdf) {
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/application-files/${encoded}`, {
    method: 'POST',
    headers: { ...supabaseHeaders(SERVICE_KEY), 'Content-Type': 'application/pdf', 'x-upsert': 'false' },
    body: pdf
  });
  if (!response.ok) throw new JobError('pdf_upload_failed');
}

export async function processJob(job, deps) {
  const { reserve, ask, compile, upload } = deps;
  let form, plan = null, report = null;
  if (job.mode === 'render') {
    if (!cv.validForm(job.input_form)) throw new JobError('form_invalid');
    form = job.input_form;
  } else {
    if (!cv.validForm(job.master_form)) throw new JobError('master_cv_invalid');
    if (!job.opportunity) throw new JobError('opportunity_missing');
    // Every model call goes through the member's credit budget first.
    const credit = await reserve(job.user_id);
    if (!credit?.allowed) throw new JobError(credit?.reason || 'model_credits_refused');
    plan = await ask(cv.buildMessages(job.master_form, job.opportunity), cv.planSchema(job.master_form));
    const applied = cv.applyPlan(job.master_form, plan);
    form = applied.form; report = applied.report;
  }
  const tex = cv.render(form);
  const pdf = await compile(tex);
  const pdfPath = `${job.user_id}/${randomUUID()}-tailored-cv.pdf`;
  await upload(pdfPath, pdf);
  return { plan, report, tailored_form: form, tex, pdf_path: pdfPath, attachment_name: attachmentName(form), model: job.mode === 'render' ? null : MODEL };
}

async function check() {
  if (!SUPABASE_URL || !SERVICE_KEY) { console.log('CV tailor: Supabase secrets are not configured.'); return 0; }
  const pending = Number(await rpc('automation_prepare_cv_jobs', { p_auto_limit: 10 })) || 0;
  console.log(`CV tailor: pending=${pending}`);
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `pending=${pending}\n`);
  return pending;
}

async function main() {
  if (!SUPABASE_URL || !SERVICE_KEY) { console.log('CV tailor: Supabase secrets are not configured; nothing to do.'); return; }
  const deps = {
    reserve: async (userId) => rpc('automation_reserve_model_credits', { p_user_id: userId, p_units: 1 }),
    ask: (messages, schema) => askModel(messages, schema),
    compile: (tex) => compilePdf(tex),
    upload: uploadPdf
  };
  const counts = { claimed: 0, done: 0, failed: 0, attached: 0, reverted: 0 };
  const errors = new Set();
  const jobs = await rpc('automation_claim_cv_jobs', { p_limit: LIMIT });
  counts.claimed = jobs.length;
  for (const job of jobs) {
    try {
      const result = await processJob(job, deps);
      const finished = await rpc('automation_finish_cv_job', { p_id: job.id, p_ok: true, p_result: result });
      counts.done++;
      counts.attached += Number(finished?.attached_emails || 0);
      counts.reverted += result.report ? result.report.reverted.length : 0;
    } catch (error) {
      const code = error instanceof JobError && /^[a-z][a-z0-9_]{0,79}$/.test(error.code) ? error.code : 'tailor_failed';
      await rpc('automation_finish_cv_job', { p_id: job.id, p_ok: false, p_result: { error: code, model: MODEL } });
      counts.failed++; errors.add(code);
    }
  }
  console.log(`CV tailor: claimed=${counts.claimed} done=${counts.done} failed=${counts.failed} attached_emails=${counts.attached} reverted_rewrites=${counts.reverted}${errors.size ? ` errors=${[...errors].join(',')}` : ''}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (process.argv.includes('--check') ? check() : main()).catch((error) => {
    console.error(`CV tailor run failed: ${/^[a-z0-9_]+$/.test(error.message) ? error.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
