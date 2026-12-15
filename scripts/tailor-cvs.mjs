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
const PAGE_LIMIT = Math.min(Math.max(Number(env.CV_PAGE_LIMIT || 1), 1), 3);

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

function run(cmd, args, cwd, timeoutMs, capture = false) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: capture ? ['ignore', 'pipe', 'ignore'] : 'ignore' });
    let out = '';
    if (capture) child.stdout.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(capture ? { code: 127, out } : 127); });
    child.on('close', (code) => { clearTimeout(timer); resolve(capture ? { code, out } : code); });
  });
}

// Page count: pdfinfo if installed, else the TeX log, else the PDF objects.
export function pagesFrom({ pdfinfo = '', log = '', pdf = Buffer.alloc(0) }) {
  const a = /^Pages:\s+(\d+)/m.exec(pdfinfo);
  if (a) return Number(a[1]);
  const b = /Output written on \S+ \((\d+) pages?/.exec(log);
  if (b) return Number(b[1]);
  const c = pdf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g);
  return c ? c.length : 0;
}

// One step of shortening a tailored CV that does not fit, least valuable
// content first. Returns { form, step } or null when nothing is left to cut.
export function shrinkStep(input) {
  const form = JSON.parse(JSON.stringify(input));
  const selects = form.sections.filter((s) => s.kind === 'entries' && s.tailor === 'select' && !s.hidden);
  const skills = form.sections.filter((s) => s.kind === 'skills' && !s.hidden);
  const open = () => skills.flatMap((s) => s.groups.map((g, i) => ({ s, g, i }))).filter((x) => !x.g.keep);
  const cap = (n) => {
    const long = open().filter((x) => x.g.items.length > n);
    long.forEach((x) => { x.g.items = x.g.items.slice(0, n); });
    return long.length > 0;
  };
  const entriesLastFirst = selects.slice().reverse().flatMap((s) => s.entries.slice().reverse());
  // 1. Long entries lose their weakest bullet.
  const long = entriesLastFirst.find((e) => e.bullets.length > 2);
  if (long) { long.bullets.pop(); return { form, step: 'bullet' }; }
  // 2. Skills groups the model did not pick for this job go, last first.
  if (open().some((x) => x.g.picked)) {
    const unpicked = open().filter((x) => !x.g.picked).reverse().find((x) => removeGroup(x.s, x.i));
    if (unpicked) return { form, step: 'skills_group' };
  }
  // 3. Shorter skills lists.
  if (cap(6)) return { form, step: 'skills_6' };
  // 4. Sections kept as written (interests, certifications) are hidden, last first.
  const extra = form.sections.slice().reverse().find((s) => s.kind === 'raw' && s.role === 'other' && !s.hidden);
  if (extra) { extra.hidden = true; return { form, step: 'hide_' + extra.id }; }
  if (cap(4)) return { form, step: 'skills_4' };
  // 5. At most 4 skills groups.
  if (open().length > 4 && open().reverse().find((x) => removeGroup(x.s, x.i))) return { form, step: 'skills_group' };
  // 6. The least relevant entries keep one bullet.
  const two = entriesLastFirst.find((e) => e.bullets.length > 1);
  if (two) { two.bullets.pop(); return { form, step: 'bullet' }; }
  // 7. Fewer entries (keep at least 2 projects in a projects-only CV).
  const minimum = selects.length === 1 ? 2 : 1;
  const big = selects.slice().sort((a, b) => b.entries.length - a.entries.length)[0];
  if (big && big.entries.length > minimum) { big.entries.pop(); return { form, step: 'entry' }; }
  return null;
}

// Removes a skills group while keeping the list markup balanced. Each
// group's `before` holds the previous group's closing and its own opening,
// so the first group can only go when its label can be swapped in.
export function removeGroup(section, i) {
  const groups = section.groups;
  if (groups.length < 2) return false;
  if (i > 0) { groups.splice(i, 1); return true; }
  const label = /\\textbf\s*\{[^{}]*\}/g;
  const a = groups[0].before.match(label), b = groups[1].before.match(label);
  if (!a || !b || a.length !== 1 || b.length !== 1) return false;
  groups[1].before = groups[0].before.replace(a[0], () => b[0]);
  groups.splice(0, 1);
  return true;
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
        const info = await run('pdfinfo', ['cv.pdf'], dir, 30000, true);
        const log = await readFile(path.join(dir, 'cv.log'), 'latin1').catch(() => '');
        return { pdf, pages: pagesFrom({ pdfinfo: info.code === 0 ? info.out : '', log, pdf }) };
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
  let tex = cv.render(form);
  let { pdf, pages } = await compile(tex);
  // Tailored CVs must fit the page limit (one page by default): cut the
  // least valuable content and compile again until they do.
  if (job.mode === 'tailor') {
    const shrunk = [];
    while (pages > PAGE_LIMIT && shrunk.length < 25) {
      const next = shrinkStep(form);
      if (!next) break;
      form = next.form; shrunk.push(next.step);
      tex = cv.render(form);
      ({ pdf, pages } = await compile(tex));
    }
    report = { ...report, pages, shrunk };
    if (pages > PAGE_LIMIT) throw new JobError('cv_too_long');
  }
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
