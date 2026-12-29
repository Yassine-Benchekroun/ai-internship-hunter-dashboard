// Tailors CVs queued in CV Studio. Runs in GitHub Actions (.github/workflows/cv-tailor.yml).
//
// For each job: reserve model credits, ask the open model (Ollama, JSON schema)
// for a plan, apply it with the fact guard (dist/cv-core.js), render the LaTeX,
// compile the PDF, upload it to the private application-files bucket and let
// the database attach it to the matching scheduled email. When the posting
// asks for a cover letter (or the member chose "always"), the same model
// writes one, a fact guard drops any sentence the CV does not support, and
// its PDF is attached to the same email.
//
// Logs are public on a public repository: only counts and error codes are
// printed, never CV text, job text, model output or LaTeX logs.
import { mkdtemp, writeFile, readFile, rm, appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import http from 'node:http';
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
// The two models a member can choose per CV in CV Studio. The 4B is the
// default; it also redoes a 14B CV the 14B could not answer.
const BIG = env.CV_MODEL || 'qwen3:14b';
const SMALL = env.CV_FALLBACK_MODEL || 'qwen3:4b-instruct-2507-q4_K_M';
const minutes = (v, d, lo, hi) => Math.min(Math.max(Number(v || d), lo), hi) * 60 * 1000;
// Time limits per CV. On the CPU runner a CV takes about 7 to 9 minutes with
// the 4B and 11 to 13 with the 14B; the limits leave room for one retry
// after a looping answer.
const BIG_TIMEOUT_MS = minutes(env.CV_14B_TIMEOUT_MIN, 40, 1, 120);
const SMALL_TIMEOUT_MS = minutes(env.CV_4B_TIMEOUT_MIN, 25, 1, 60);
const RUN_BUDGET_MS = minutes(env.CV_RUN_BUDGET_MIN, 80, 5, 300);
// A cover letter is a shorter answer than a CV plan; an email shorter still.
const LETTER_TIMEOUT_MS = minutes(env.CV_LETTER_TIMEOUT_MIN, 15, 1, 60);
const EMAIL_TIMEOUT_MS = minutes(env.CV_EMAIL_TIMEOUT_MIN, 10, 1, 30);
// Emails for CVs made before emails were written by the model: at most this
// many per run, after the queued CVs.
const EMAIL_BACKFILL_LIMIT = Math.min(Math.max(Number(env.CV_EMAIL_BACKFILL || 15), 0), 60);
// Time one CV needs after the model answered (compiles, upload).
const FINISH_MS = 4 * 60 * 1000;
const LIMIT = Math.min(Math.max(Number(env.CV_JOB_LIMIT || 8), 1), 30);
const LATEX = env.LATEX_ENGINE || 'tectonic';
const PAGE_LIMIT = Math.min(Math.max(Number(env.CV_PAGE_LIMIT || 1), 1), 3);

// Parallel runners for a big queue: about one per CVS_PER_WORKER queued CVs,
// at most CV_MAX_WORKERS (default 8). Each runner claims one CV at a time
// (the claim skips CVs another runner holds), so they never share a CV.
export const CVS_PER_WORKER = 10;
export function workerCount(pending, max = env.CV_MAX_WORKERS) {
  const cap = Math.min(Math.max(Math.floor(Number(max)) || 8, 1), 20);
  const n = Math.max(Math.floor(Number(pending)) || 0, 0);
  return n ? Math.min(Math.ceil(n / CVS_PER_WORKER), cap) : 0;
}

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

// One model answer as JSON, within timeoutMs. A second try is made when the
// answer is not valid JSON or was cut off at the token limit (a small model
// can loop inside a string); it samples a little more freely and penalises
// repetition so it does not loop the same way. Error codes: model_timeout,
// model_not_found (404), model_load_failed (Ollama answered with an error,
// e.g. out of memory), model_unavailable (Ollama not reachable),
// model_cut_off (hit the token limit twice), model_bad_json.
// Real answers take 650 to 1,200 tokens; a cap of 2,000 stops a looping
// answer early enough for the retry to fit in the model's time limit. If an
// answer is cut off at the limit, the retry raises the cap and strengthens the
// repetition penalty so both long valid plans and mild loops recover cleanly.
export const MAX_ANSWER_TOKENS = 2000;
export const RETRY_ANSWER_TOKENS = 3000;

// POST to Ollama without fetch's built-in timeouts. Node's fetch gives up
// after 5 minutes without response headers, and Ollama sends none until a
// non-streamed answer is complete, so a slow CPU answer failed as
// model_unavailable. Only the caller's signal ends the request here.
export function ollamaFetch(url, { method = 'POST', headers = {}, body = '', signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, signal }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(text) });
      });
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}

export async function askModel(messages, schema, { model, timeoutMs = 15 * 60 * 1000, fetchImpl = ollamaFetch, now = Date.now } = {}) {
  const end = now() + timeoutMs;
  let last = 'model_bad_json';
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = end - now();
    if (left <= 0) throw new JobError('model_timeout');
    const options = attempt === 0
      ? { temperature: 0.2, num_ctx: 8192, num_predict: MAX_ANSWER_TOKENS }
      : {
          temperature: 0.6,
          repeat_penalty: last === 'model_cut_off' ? 1.25 : 1.15,
          repeat_last_n: 128,
          num_ctx: 8192,
          num_predict: last === 'model_cut_off' ? RETRY_ANSWER_TOKENS : MAX_ANSWER_TOKENS
        };
    let response, data;
    try {
      response = await fetchImpl(`${OLLAMA}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, format: schema, stream: false, ...thinkOption(model), options }),
        signal: AbortSignal.timeout(left)
      });
      if (response.ok) data = await response.json();
    } catch (error) {
      throw new JobError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'model_timeout' : 'model_unavailable');
    }
    if (!response.ok) throw new JobError(response.status === 404 ? 'model_not_found' : 'model_load_failed');
    if (data?.done_reason === 'length') { last = 'model_cut_off'; continue; }
    try {
      return JSON.parse(data?.message?.content || '');
    } catch {
      last = 'model_bad_json';
    }
  }
  throw new JobError(last);
}

// Downloads a registry model the first time it is needed (the fallback is
// only pulled when it is used).
export async function pullModel(model, { fetchImpl = ollamaFetch } = {}) {
  try {
    const response = await fetchImpl(`${OLLAMA}/api/pull`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: false }), signal: AbortSignal.timeout(15 * 60 * 1000)
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Frees the main model's memory once the run has switched to the fallback.
async function unloadModel(model, fetchImpl = fetch) {
  try {
    await fetchImpl(`${OLLAMA}/api/generate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(60000)
    });
  } catch { /* not loaded */ }
}

// A plan is usable when it names at least one entry of the CV (or the CV has
// nothing to select).
export function usablePlan(form, plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return false;
  const ids = new Set(form.sections.filter((s) => s.kind === 'entries' && s.tailor === 'select' && !s.hidden).flatMap((s) => s.entries.map((e) => e.id)));
  if (!ids.size) return true;
  return Array.isArray(plan.entries) && plan.entries.some((e) => e && ids.has(e.id));
}

// Chooses which model answers, from the size the member picked for the CV:
//  - '4b': the 4B answers; if it cannot, the CV fails and can be queued again.
//  - '14b': the 14B answers. The 4B takes over when the 14B gives no answer
//    within its time limit (40 min) or is missing or fails to load (both for
//    the rest of the run), or when its answer was broken JSON or cut off
//    twice, or named no entry (that CV only).
// Each answer says which model gave it and, for a 14B CV made by the 4B, why.
export function createRouter({
  big = BIG, small = SMALL, ask, pull = pullModel, unload = unloadModel,
  bigTimeoutMs = BIG_TIMEOUT_MS, smallTimeoutMs = SMALL_TIMEOUT_MS, letterTimeoutMs = LETTER_TIMEOUT_MS
}) {
  const state = { bigOff: null, pulled: new Set() };
  // Registry tags are pulled on first use; custom models are created by the workflow.
  const ready = async (model) => {
    if (model.includes(':') && !state.pulled.has(model)) { state.pulled.add(model); await pull(model); }
  };
  return {
    state,
    async plan(form, messages, schema, charge, size = '4b') {
      let why = null;
      if (size === '14b') {
        why = state.bigOff;
        if (!why) {
          await ready(big);
          await charge();
          try {
            const plan = await ask(big, messages, schema, bigTimeoutMs);
            if (usablePlan(form, plan)) return { plan, model: big, fallback_reason: null };
            why = 'primary_unusable_plan';
          } catch (error) {
            const code = error instanceof JobError ? error.code : '';
            if (code === 'model_timeout' || code === 'model_not_found' || code === 'model_load_failed') {
              state.bigOff = why = 'primary_' + code.slice(6);
              await unload(big);
            } else if (code === 'model_bad_json' || code === 'model_cut_off') why = 'primary_' + code.slice(6);
            else throw error;
          }
        }
      }
      await ready(small);
      await charge();
      const plan = await ask(small, messages, schema, smallTimeoutMs);
      if (!usablePlan(form, plan)) throw new JobError('model_unusable_plan');
      return { plan, model: small, fallback_reason: why };
    },
    // A cover letter, written by the model that made the CV. A 14B that
    // fails hands the letter to the 4B (a timeout, missing model or load
    // failure also switches the rest of the run to the 4B).
    async letter(messages, schema, charge, model, timeoutMs = letterTimeoutMs) {
      if (model === big && !state.bigOff) {
        await charge();
        try {
          return { answer: await ask(big, messages, schema, Math.min(timeoutMs, bigTimeoutMs)), model: big };
        } catch (error) {
          const code = error instanceof JobError ? error.code : '';
          if (code === 'model_timeout' || code === 'model_not_found' || code === 'model_load_failed') {
            state.bigOff = 'primary_' + code.slice(6);
            await unload(big);
          } else if (code !== 'model_bad_json' && code !== 'model_cut_off') throw error;
        }
      }
      await ready(small);
      await charge();
      return { answer: await ask(small, messages, schema, Math.min(timeoutMs, smallTimeoutMs)), model: small };
    }
  };
}

// "CV_First_Last.pdf" from the header's large name, else "CV.pdf".
export function attachmentName(form, prefix = 'CV') {
  const name = cv.candidateName(form);
  return name ? `${prefix}_${name.replace(/\s+/g, '_').slice(0, 80)}.pdf` : `${prefix}.pdf`;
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

// One step of shortening the layout of a tailored CV that does not fit:
// skills and the sections kept as written. Entries and bullets are chosen by
// the optimizer (cv.optimize). Returns { form, step } or null when nothing
// is left to cut.
export function shrinkStep(input) {
  const form = JSON.parse(JSON.stringify(input));
  const skills = form.sections.filter((s) => s.kind === 'skills' && !s.hidden);
  const open = () => skills.flatMap((s) => s.groups.map((g, i) => ({ s, g, i }))).filter((x) => !x.g.keep);
  const cap = (n) => {
    const long = open().filter((x) => x.g.items.length > n);
    long.forEach((x) => { x.g.items = x.g.items.slice(0, n); });
    return long.length > 0;
  };
  // 1. Skills groups the model did not pick for this job go, last first.
  if (open().some((x) => x.g.picked)) {
    const unpicked = open().filter((x) => !x.g.picked).reverse().find((x) => removeGroup(x.s, x.i));
    if (unpicked) return { form, step: 'skills_group' };
  }
  // 2. Shorter skills lists.
  if (cap(6)) return { form, step: 'skills_6' };
  // 3. Sections kept as written (interests, certifications) are hidden, last first.
  const extra = form.sections.slice().reverse().find((s) => s.kind === 'raw' && s.role === 'other' && !s.hidden);
  if (extra) { extra.hidden = true; return { form, step: 'hide_' + extra.id }; }
  if (cap(4)) return { form, step: 'skills_4' };
  // 4. At most 4 skills groups.
  if (open().length > 4 && open().reverse().find((x) => removeGroup(x.s, x.i))) return { form, step: 'skills_group' };
  return null;
}

// Fits a tailored CV on the page limit. The plan's candidates (with
// relevance scores) go to the optimizer, which keeps the highest-scoring
// entries and bullets within a line budget. While the PDF is too long, the
// layout is shortened first; then the budget is lowered so the optimizer
// drops the least relevant bullet or entry, and the PDF is compiled again.
export async function fitToPage(candidates, compile, { pageLimit = PAGE_LIMIT, maxCompiles = 30 } = {}) {
  let base = candidates, budget = null;
  let picked = cv.optimize(base, budget);
  if (!picked) throw new JobError('cv_too_long');
  let tex = cv.render(picked.form);
  let { pdf, pages } = await compile(tex);
  const shrunk = [];
  for (let n = 1; pages > pageLimit && n < maxCompiles; n++) {
    const next = shrinkStep(base);
    if (next) {
      base = next.form; shrunk.push(next.step);
      picked = cv.optimize(base, budget) || picked;
    } else {
      budget = picked.cost - 1;
      picked = cv.optimize(base, budget);
      if (!picked) break;
      shrunk.push('budget_' + budget);
    }
    tex = cv.render(picked.form);
    ({ pdf, pages } = await compile(tex));
  }
  if (!picked || pages > pageLimit) throw new JobError('cv_too_long');
  return { form: picked.form, tex, pdf, pages, shrunk, lines: picked.cost };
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
  // Many runners upload at once: retry a dropped or busy upload. The path is
  // new for every CV, so "already exists" on a retry means the first try worked.
  for (let attempt = 1; attempt <= 3; attempt++) {
    let status = 0;
    try {
      const response = await fetch(`${SUPABASE_URL}/storage/v1/object/application-files/${encoded}`, {
        method: 'POST',
        headers: { ...supabaseHeaders(SERVICE_KEY), 'Content-Type': 'application/pdf', 'x-upsert': 'false' },
        body: pdf
      });
      status = response.status;
      if (response.ok || (attempt > 1 && status === 409)) return;
    } catch { status = 0; }
    if (status && status < 500 && status !== 429 && status !== 409) break;
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
  }
  throw new JobError('pdf_upload_failed');
}

export async function processJob(job, deps) {
  const { reserve, router, compile, upload } = deps;
  let form, tex, pdf, plan = null, report = null, model = null, letter = null;
  // Every model call goes through the member's credit budget first.
  const charge = async () => {
    const credit = await reserve(job.user_id);
    if (!credit?.allowed) throw new JobError(credit?.reason || 'model_credits_refused');
  };
  if (job.mode === 'render') {
    if (!cv.validForm(job.input_form)) throw new JobError('form_invalid');
    form = job.input_form;
    tex = cv.render(form);
    ({ pdf } = await compile(tex));
  } else {
    if (!cv.validForm(job.master_form)) throw new JobError('master_cv_invalid');
    if (!job.opportunity) throw new JobError('opportunity_missing');
    const size = job.model_size === '14b' ? '14b' : '4b';
    const answer = await router.plan(job.master_form, cv.buildMessages(job.master_form, job.opportunity), cv.planSchema(job.master_form), charge, size);
    plan = answer.plan; model = answer.model;
    // The job's exact tools and skills are weighed in before the plan is applied.
    const weighed = cv.weighPlan(job.master_form, plan, job.opportunity);
    const applied = cv.applyPlan(job.master_form, weighed.plan);
    // Tailored CVs must fit the page limit (one page by default).
    const fit = await fitToPage(applied.form, compile);
    form = fit.form; tex = fit.tex; pdf = fit.pdf;
    report = { ...applied.report, pages: fit.pages, shrunk: fit.shrunk, lines: fit.lines, fallback_reason: answer.fallback_reason,
      model_size: size, job_terms: weighed.report.terms, added_entries: weighed.report.added };
    // Cover letter: when the posting asks for one, the CV is not delivered
    // without it (the job fails and the email is never sent half-done).
    // A letter made only because the member chose "always" may fail alone.
    const decision = cv.coverLetterDecision(job.opportunity, job.cover_letter_mode);
    report.cover_letter = { reason: decision.reason, required: decision.required };
    if (decision.make) {
      try {
        letter = await writeCoverLetter(job, answer.model, { router, compile, charge });
        report.cover_letter = { ...report.cover_letter, ...letter.report };
      } catch (error) {
        const code = error instanceof JobError ? error.code : 'cover_letter_failed';
        if (decision.required) throw new JobError(code.startsWith('cover_letter_') ? code : 'cover_letter_' + code);
        report.cover_letter.error = code;
      }
    }
  }
  // The application email, written from the CV that is attached. It never
  // fails the CV: without a usable model answer the plain version is used.
  const email = job.mode === 'render' ? null
    : await writeEmail(job, form, model, { router, charge, coverLetter: Boolean(letter) });
  if (email) report.email = email.report;
  const pdfPath = `${job.user_id}/${randomUUID()}-tailored-cv.pdf`;
  await upload(pdfPath, pdf);
  const result = { plan, report, tailored_form: form, tex, pdf_path: pdfPath, attachment_name: attachmentName(form), model };
  if (email) Object.assign(result, { email_subject: email.subject, email_body: email.body, email_writer: email.writer });
  if (letter) {
    const letterPath = `${job.user_id}/${randomUUID()}-cover-letter.pdf`;
    await upload(letterPath, letter.pdf);
    Object.assign(result, { cover_letter_path: letterPath, cover_letter_name: attachmentName(job.master_form, 'Cover_Letter'), cover_letter_text: letter.text });
  }
  return result;
}

// Writes, checks and compiles the cover letter. Error codes:
// cover_letter_unsupported (too little left after the fact guard), the
// model's own codes, latex_compile_failed.
export async function writeCoverLetter(job, model, { router, compile, charge }) {
  const form = job.master_form, opp = job.opportunity;
  const { answer, model: used } = await router.letter(cv.letterMessages(form, opp), cv.letterSchema(), charge, model);
  const checked = cv.checkCoverLetter(form, opp, answer);
  if (!checked.ok) throw new JobError('cover_letter_unsupported');
  let built = null;
  for (const preamble of ['cv', 'plain']) {
    try {
      built = await compile(cv.renderCoverLetter(form, opp, checked.paragraphs, { preamble }));
      break;
    } catch (error) {
      if (!(error instanceof JobError) || error.code !== 'latex_compile_failed' || preamble === 'plain') throw error;
    }
  }
  return {
    pdf: built.pdf,
    text: cv.coverLetterText(opp, checked.paragraphs, cv.candidateName(form)),
    report: { model: used, pages: built.pages, words: checked.report.words, dropped_sentences: checked.report.dropped_sentences, unsupported_terms: checked.report.terms.length }
  };
}

// Writes the application email for a tailored CV. form: the tailored CV
// (what is attached). Returns { subject, body, writer, report }; writer is
// 'model' when the model's paragraphs passed the fact guard, else 'plain'.
// Only the credit check can throw: no credits means no model call at all.
export async function writeEmail(job, form, model, { router, charge, coverLetter, timeoutMs = EMAIL_TIMEOUT_MS }) {
  const opp = job.opportunity || {};
  const attachments = { cv: true, cover_letter: Boolean(coverLetter) };
  const subject = cv.emailSubject(form, opp);
  let paragraphs = null, report = { writer: 'plain' };
  try {
    const { answer, model: used } = await router.letter(cv.emailMessages(form, opp), cv.emailSchema(), charge, model || SMALL, timeoutMs);
    const checked = cv.checkEmail(form, opp, answer);
    report = { writer: checked.ok ? 'model' : 'plain', model: used, words: checked.report.words,
      dropped_sentences: checked.report.dropped_sentences, unsupported_terms: checked.report.terms.length };
    if (checked.ok) paragraphs = checked.paragraphs;
    else report.error = 'email_unsupported';
  } catch (error) {
    const code = error instanceof JobError ? error.code : 'email_failed';
    if (/credits|not_invited|access/.test(code)) throw error;
    report.error = code.startsWith('email_') ? code : 'email_' + code;
  }
  return { subject, body: cv.emailBody(form, opp, paragraphs, attachments), writer: report.writer, report };
}

// How many CVs are queued, and how many of them asked for the 14B (the
// workflow downloads the 14B only then).
async function check() {
  if (!SUPABASE_URL || !SERVICE_KEY) { console.log('CV tailor: Supabase secrets are not configured.'); return 0; }
  const queued = Number(await rpc('automation_prepare_cv_jobs', { p_auto_limit: 10 })) || 0;
  // Emails still to write for CVs made before the model wrote emails. Before
  // the database has the backfill functions this is simply 0.
  let backlog = 0;
  if (EMAIL_BACKFILL_LIMIT) {
    try { backlog = Number(await rpc('automation_count_email_backfill', {})) || 0; } catch { backlog = 0; }
  }
  const pending = queued + backlog;
  let big = 0;
  if (queued) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/cv_tailor_jobs?status=eq.queued&model_size=eq.14b&select=id`, { headers: supabaseHeaders(SERVICE_KEY) });
    if (!response.ok) throw new Error(`queued_14b_http_${response.status}`);
    big = (await response.json()).length;
  }
  const workers = workerCount(pending);
  console.log(`CV tailor: pending=${pending} queued_cvs=${queued} emails_to_write=${backlog} pending_14b=${big} workers=${workers}`);
  const list = JSON.stringify(Array.from({ length: workers }, (_, i) => i + 1));
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `pending=${pending}\npending_14b=${big}\nworkers=${workers}\nworker_list=${list}\n`);
  return pending;
}

async function main() {
  if (!SUPABASE_URL || !SERVICE_KEY) { console.log('CV tailor: Supabase secrets are not configured; nothing to do.'); return; }
  const started = Date.now();
  const deadline = started + RUN_BUDGET_MS;
  const router = createRouter({
    ask: (model, messages, schema, timeoutMs) => askModel(messages, schema, { model, timeoutMs })
  });
  const deps = {
    reserve: async (userId) => rpc('automation_reserve_model_credits', { p_user_id: userId, p_units: 1 }),
    router,
    compile: (tex) => compilePdf(tex),
    upload: uploadPdf
  };
  const counts = { claimed: 0, done: 0, failed: 0, attached: 0, reverted: 0, small: 0, big: 0, fallback: 0, letters: 0, emails: 0, plain_emails: 0, rewritten: 0 };
  const errors = new Set(), reasons = new Set();
  // One job at a time, so jobs that do not fit in this run stay queued. A
  // 14B CV is only started while its time limit still fits in the run.
  while (counts.claimed < LIMIT) {
    const left = deadline - Date.now();
    if (left <= SMALL_TIMEOUT_MS + FINISH_MS) break;
    const sizes = left > BIG_TIMEOUT_MS + FINISH_MS || router.state.bigOff ? null : ['4b'];
    const [job] = await rpc('automation_claim_cv_jobs', { p_limit: 1, p_sizes: sizes });
    if (!job) break;
    counts.claimed++;
    try {
      const result = await processJob(job, deps);
      const finished = await rpc('automation_finish_cv_job', { p_id: job.id, p_ok: true, p_result: result });
      counts.done++;
      if (result.cover_letter_path) counts.letters++;
      if (result.report?.cover_letter?.error) errors.add(result.report.cover_letter.error);
      counts.attached += Number(finished?.attached_emails || 0);
      counts.rewritten += Number(finished?.rewritten_emails || 0);
      if (result.email_writer === 'plain') counts.plain_emails++;
      if (result.report?.email?.error) errors.add(result.report.email.error);
      counts.reverted += result.report ? result.report.reverted.length : 0;
      if (result.model === BIG) counts.big++;
      else if (result.model) counts.small++;
      if (result.report?.fallback_reason) counts.fallback++;
      if (result.report?.fallback_reason) reasons.add(result.report.fallback_reason);
    } catch (error) {
      const code = error instanceof JobError && /^[a-z][a-z0-9_]{0,79}$/.test(error.code) ? error.code : 'tailor_failed';
      await rpc('automation_finish_cv_job', { p_id: job.id, p_ok: false, p_result: { error: code, model: job.model_size === '14b' && !router.state.bigOff ? BIG : SMALL } });
      counts.failed++; errors.add(code);
    }
  }
  // Then emails for CVs made before the model wrote emails, with the 4B.
  const charge = (userId) => async () => {
    const credit = await deps.reserve(userId);
    if (!credit?.allowed) throw new JobError(credit?.reason || 'model_credits_refused');
  };
  while (counts.emails < EMAIL_BACKFILL_LIMIT && deadline - Date.now() > EMAIL_TIMEOUT_MS + 60 * 1000) {
    let item;
    try { [item] = await rpc('automation_claim_email_backfill', { p_limit: 1 }); } catch { errors.add('email_backfill_unavailable'); break; }
    if (!item) break;
    try {
      if (!cv.validForm(item.tailored_form)) throw new JobError('form_invalid');
      const email = await writeEmail(item, item.tailored_form, SMALL, { router, charge: charge(item.user_id), coverLetter: item.cover_letter });
      // A model that is not running would turn every email into the plain
      // version: keep the claim free for a later run instead.
      if (/^email_model_(unavailable|not_found|load_failed)$/.test(email.report.error || '')) throw new JobError(email.report.error);
      await rpc('automation_save_job_email', { p_id: item.id, p_result: { email_subject: email.subject, email_body: email.body, email_writer: email.writer } });
      counts.emails++;
      if (email.writer === 'plain') counts.plain_emails++;
    } catch (error) {
      const code = error instanceof JobError && /^[a-z][a-z0-9_]{0,79}$/.test(error.code) ? error.code : 'email_backfill_failed';
      errors.add(code);
      await rpc('automation_save_job_email', { p_id: item.id, p_result: {} }).catch(() => {});
      break;
    }
  }
  const tail = [errors.size ? `errors=${[...errors].join(',')}` : '', reasons.size ? `fallback_reasons=${[...reasons].join(',')}` : ''].filter(Boolean).join(' ');
  console.log(`CV tailor: claimed=${counts.claimed} done=${counts.done} failed=${counts.failed} model_4b=${counts.small} model_14b=${counts.big} fallbacks=${counts.fallback} attached_emails=${counts.attached} cover_letters=${counts.letters} backfilled_emails=${counts.emails} plain_emails=${counts.plain_emails} rewritten_scheduled_emails=${counts.rewritten} reverted_rewrites=${counts.reverted} minutes=${Math.round((Date.now() - started) / 60000)}${tail ? ' ' + tail : ''}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (process.argv.includes('--check') ? check() : main()).catch((error) => {
    console.error(`CV tailor run failed: ${/^[a-z0-9_]+$/.test(error.message) ? error.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
