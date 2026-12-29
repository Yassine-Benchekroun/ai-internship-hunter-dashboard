import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processJob, attachmentName, thinkOption, askModel, JobError, shrinkStep, pagesFrom, createRouter, fitToPage, usablePlan, ollamaFetch, workerCount } from '../scripts/tailor-cvs.mjs';
import http from 'node:http';

const cv = globalThis.AIH_cvCore;
const here = path.dirname(fileURLToPath(import.meta.url));
const form0 = () => cv.parseMaster(readFileSync(path.join(here, 'fixtures/sample_master_cv.tex'), 'utf8'));
const form = form0();
const job = { id: 'j1', user_id: 'u1', mode: 'tailor', model_size: '14b', master_form: form, opportunity: { position: 'ML intern', description: 'PyTorch' } };
const job4b = { ...job, model_size: '4b' };
const plan = { summary: { 'summary-1': 'Student in deep learning.' }, entries: [{ id: 'projects-1', score: 9, bullets: [{ n: 0, score: 8, text: '' }] }], skills: [] };

// A router whose models answer from a script: answers[model] is a list of
// plans or error codes, used in order.
// Email calls are logged apart (emails) and answered with goodEmail.
const goodEmail = { paragraphs: ['I am applying for the ML intern position because I want to build deep learning models for medical images, which is the work I have focused on in my studies.',
  'In my Landmark Detection project I detected 19 cephalometric landmarks with a U-Net heatmap model, and at Acme Labs I trained a 3D CNN in PyTorch on CT scans.'] };
function fakeRouter(answers = {}, options = {}) {
  const asked = [], emails = [];
  const ask = async (model, messages, schema, timeoutMs) => {
    if (messages?.[0]?.content === cv.EMAIL_PROMPT) { emails.push(model); return answers.email ? answers.email.shift() : goodEmail; }
    asked.push(model);
    assert.ok(schema.properties.entries);
    const list = answers[model] || [plan];
    const next = list.length > 1 ? list.shift() : list[0];
    if (typeof next === 'string') throw new JobError(next);
    return next;
  };
  const router = createRouter({ big: 'big', small: 'small', ask, pull: async () => true, unload: async () => {}, ...options });
  return { router, asked, emails };
}

function deps(overrides = {}, answers, options) {
  const calls = { reserve: 0, upload: [] };
  const { router, asked, emails } = fakeRouter(answers, options);
  calls.asked = asked;
  calls.emails = emails;
  return {
    calls,
    reserve: async () => { calls.reserve++; return { allowed: true }; },
    router,
    compile: async (tex) => ({ pdf: Buffer.from('%PDF ' + tex.length), pages: 1 }),
    upload: async (p, pdf) => { calls.upload.push(p); },
    ...overrides
  };
}

test('a tailoring job reserves credits, applies the plan and uploads into the owner folder', async () => {
  const d = deps();
  const result = await processJob(job, d);
  assert.equal(d.calls.reserve, 2, 'the CV plan and the email each reserve a credit');
  assert.deepEqual(d.calls.asked, ['big']);
  assert.deepEqual(d.calls.emails, ['big'], 'the model that made the CV writes the email');
  assert.equal(result.model, 'big');
  assert.equal(result.report.fallback_reason, null);
  assert.match(result.pdf_path, /^u1\/[0-9a-f-]{36}-tailored-cv\.pdf$/);
  assert.equal(result.attachment_name, 'CV_Jane_Doe.pdf');
  assert.match(result.tex, /Landmark Detection/);
  assert.doesNotMatch(result.tex, /Calculator/);
  // The plan picked no experience; the job match brings back the one that
  // shows what the job asks for (ML, PyTorch), so no defaults are needed.
  assert.deepEqual(result.report.added_entries, ['experience-1']);
  assert.equal(result.report.job_terms, 3);
  assert.deepEqual(result.report.fallbacks, []);
});

test('no model call without credits', async () => {
  const d = deps({ reserve: async () => ({ allowed: false, reason: 'monthly_credits_exhausted' }) });
  await assert.rejects(processJob(job, d), (e) => e instanceof JobError && e.code === 'monthly_credits_exhausted');
  assert.deepEqual(d.calls.asked, []);
});

test('render jobs compile the edited form without the model', async () => {
  const d = deps();
  const result = await processJob({ id: 'j2', user_id: 'u1', mode: 'render', input_form: form }, d);
  assert.equal(d.calls.reserve, 0);
  assert.deepEqual(d.calls.asked, []);
  assert.equal(result.tex, cv.render(form));
  await assert.rejects(processJob({ id: 'j3', user_id: 'u1', mode: 'render', input_form: { bad: true } }, d), (e) => e.code === 'form_invalid');
});

test('model helpers', async () => {
  assert.deepEqual(thinkOption('qwen3:8b'), { think: false });
  assert.deepEqual(thinkOption('qwen3:4b-instruct-2507-q4_K_M'), {});
  assert.deepEqual(thinkOption('cv-tailor'), {});
  assert.equal(attachmentName({ preamble: '\\begin{document}\n\\textbf{\\Huge \\scshape HAMDA BENCHEKROUN Yassine}' }), 'CV_HAMDA_BENCHEKROUN_Yassine.pdf');
  let sent;
  const fetchImpl = async (url, init) => { sent = JSON.parse(init.body); return { ok: true, json: async () => ({ message: { content: '{"entries":[]}' } }) }; };
  assert.deepEqual(await askModel([], { type: 'object' }, { model: 'm', fetchImpl }), { entries: [] });
  assert.deepEqual(sent.format, { type: 'object' });
  assert.equal(sent.stream, false);
  const bad = async () => ({ ok: true, json: async () => ({ message: { content: 'not json' } }) });
  await assert.rejects(askModel([], {}, { model: 'm', fetchImpl: bad }), (e) => e.code === 'model_bad_json');
  // An answer cut off at the token limit is retried with repetition penalised.
  const bodies = [];
  const loops = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ done_reason: 'length', message: { content: '{"summary":{"s":"again again again' } }) }; };
  await assert.rejects(askModel([], {}, { model: 'm', fetchImpl: loops }), (e) => e.code === 'model_cut_off');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].options.num_predict, 2000);
  assert.ok(bodies[1].options.repeat_penalty >= 1.25 && bodies[1].options.temperature > bodies[0].options.temperature);
  assert.equal(bodies[1].options.num_predict, 3000);
  assert.equal(bodies[1].options.repeat_last_n, 128);
  let n = 0;
  const once = async () => ({ ok: true, json: async () => (n++ ? { done_reason: 'stop', message: { content: '{"entries":[]}' } } : { done_reason: 'length', message: { content: '{"en' } }) });
  assert.deepEqual(await askModel([], {}, { model: 'm', fetchImpl: once }), { entries: [] });
  const missing = async () => ({ ok: false, status: 404 });
  await assert.rejects(askModel([], {}, { model: 'm', fetchImpl: missing }), (e) => e.code === 'model_not_found');
  const oom = async () => ({ ok: false, status: 500 });
  await assert.rejects(askModel([], {}, { model: 'm', fetchImpl: oom }), (e) => e.code === 'model_load_failed');
  const slow = (url, init) => new Promise((resolve, reject) => {
    const keep = setTimeout(() => {}, 5000); // AbortSignal.timeout does not keep the test alive
    init.signal.addEventListener('abort', () => { clearTimeout(keep); reject(init.signal.reason); });
  });
  await assert.rejects(askModel([], {}, { model: 'm', fetchImpl: slow, timeoutMs: 30 }), (e) => e.code === 'model_timeout');
  const down = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(askModel([], {}, { model: 'm', fetchImpl: down }), (e) => e.code === 'model_unavailable');
});

test('the 4B takes over when the 14B times out, for the rest of the run', async () => {
  const d = deps({}, { big: ['model_timeout'] });
  const first = await processJob(job, d);
  assert.equal(first.model, 'small');
  assert.equal(first.report.fallback_reason, 'primary_timeout');
  assert.equal(d.calls.reserve, 3);
  const second = await processJob(job, d);
  assert.equal(second.model, 'small');
  assert.equal(second.report.fallback_reason, 'primary_timeout');
  assert.deepEqual(d.calls.asked, ['big', 'small', 'small']);
  assert.deepEqual(d.calls.emails, ['small', 'small']);
  assert.equal(d.calls.reserve, 5);
});

test('a broken or empty 14B answer is redone by the 4B for that CV only', async () => {
  const d = deps({}, { big: ['model_bad_json', { entries: [{ id: 'nope' }] }, plan] });
  assert.equal((await processJob(job, d)).report.fallback_reason, 'primary_bad_json');
  const cut = deps({}, { big: ['model_cut_off', plan] });
  assert.equal((await processJob(job, cut)).report.fallback_reason, 'primary_cut_off');
  assert.equal((await processJob(job, cut)).model, 'big');
  assert.equal((await processJob(job, d)).report.fallback_reason, 'primary_unusable_plan');
  const third = await processJob(job, d);
  assert.equal(third.model, 'big');
  assert.deepEqual(d.calls.asked, ['big', 'small', 'big', 'small', 'big']);
});

test('a 14B that cannot load switches to the 4B for the rest of the run', async () => {
  const d = deps({}, { big: ['model_load_failed'] });
  await processJob(job, d);
  await processJob(job, d);
  assert.deepEqual(d.calls.asked, ['big', 'small', 'small']);
  const gone = deps({}, { big: ['model_not_found'] });
  assert.equal((await processJob(job, gone)).report.fallback_reason, 'primary_not_found');
});

test('a 4B CV is made by the 4B alone, and its errors are the job error', async () => {
  const d = deps();
  const result = await processJob(job4b, d);
  assert.equal(result.model, 'small');
  assert.equal(result.report.model_size, '4b');
  assert.equal(result.report.fallback_reason, null);
  assert.deepEqual(d.calls.asked, ['small']);
  assert.equal(d.calls.reserve, 2);
  // A job without a size (claimed before the choice existed) is a 4B CV.
  const old = deps();
  await processJob({ ...job, model_size: undefined }, old);
  assert.deepEqual(old.calls.asked, ['small']);
  const slow = deps({}, { small: ['model_timeout'] });
  await assert.rejects(processJob(job4b, slow), (e) => e.code === 'model_timeout');
  assert.deepEqual(slow.calls.asked, ['small']);
  const empty = deps({}, { small: [{ entries: [] }] });
  await assert.rejects(processJob(job4b, empty), (e) => e.code === 'model_unusable_plan');
  const other = deps({}, { big: ['model_unavailable'] });
  await assert.rejects(processJob(job, other), (x) => x.code === 'model_unavailable');
  assert.equal(usablePlan(form, { entries: [{ id: 'projects-2' }] }), true);
  assert.equal(usablePlan(form, []), false);
});

test('each model gets its own time limit', async () => {
  const limits = [];
  const router = createRouter({ big: 'big', small: 'small', pull: async () => true, unload: async () => {},
    bigTimeoutMs: 30, smallTimeoutMs: 15, ask: async (model, m, s, timeoutMs) => { limits.push([model, timeoutMs]); return plan; } });
  const charge = async () => {};
  await router.plan(form, [], {}, charge, '14b');
  await router.plan(form, [], {}, charge, '4b');
  assert.deepEqual(limits, [['big', 30], ['small', 15]]);
});

test('a CV that is too long is shortened until it fits one page', async () => {
  // Pretend each compile is two pages until three cuts were made.
  let compiles = 0;
  const d = deps({ compile: async (tex) => ({ pdf: Buffer.from(tex), pages: ++compiles > 3 ? 1 : 2 }) });
  const result = await processJob(job, d);
  assert.equal(result.report.pages, 1);
  assert.equal(result.report.shrunk.length, 3);
  const never = deps({ compile: async () => ({ pdf: Buffer.from('x'), pages: 2 }) });
  await assert.rejects(processJob(job, never), (e) => e.code === 'cv_too_long');
});

test('after the layout, the optimizer drops the least relevant bullets and entries', async () => {
  const scored = { entries: [
    { id: 'projects-1', score: 9, bullets: [{ n: 0, score: 9, text: '' }, { n: 1, score: 2, text: '' }] },
    { id: 'projects-2', score: 3, bullets: [{ n: 0, score: 3, text: '' }] },
    { id: 'experience-1', score: 8, bullets: [{ n: 0, score: 7, text: '' }] }
  ], skills: [{ group: 'skills-2', items: ['PyTorch'] }] };
  const { form: candidates } = cv.applyPlan(form0(), scored);
  let lines = [];
  const compile = async (tex) => { lines.push(tex.length); return { pdf: Buffer.from(tex), pages: lines.length > 4 ? 1 : 2 }; };
  const fit = await fitToPage(candidates, compile);
  const budgets = fit.shrunk.filter((s) => s.startsWith('budget_'));
  assert.ok(budgets.length >= 1);
  assert.ok(fit.shrunk.indexOf(budgets[0]) > fit.shrunk.lastIndexOf('skills_group'));
  // The highest-scoring project and its best bullet are always kept.
  const projects = fit.form.sections.find((s) => s.id === 'projects').entries;
  assert.equal(projects[0].id, 'projects-1');
  assert.equal(projects[0].bullets[0].score, 9);
  for (let i = 1; i < lines.length; i++) assert.ok(lines[i] <= lines[i - 1]);
});

test('shrinking cuts unpicked skills groups first and keeps the markup valid', () => {
  const { form } = cv.applyPlan(form0(), { entries: [{ id: 'projects-1', bullets: [{ n: 0, text: '' }, { n: 1, text: '' }] }], skills: [{ group: 'skills-2', items: ['PyTorch'] }] });
  const first = shrinkStep(form);
  assert.equal(first.step, 'skills_group');
  const tex = cv.render(first.form);
  assert.doesNotMatch(tex, /\\textbf\{Languages\}/);
  assert.match(tex, /\\small\{\\item\{\n {5}\\textbf\{Frameworks\}\{: PyTorch\}/);
  let f = form, steps = [];
  for (let s; (s = shrinkStep(f)); ) { f = s.form; steps.push(s.step); }
  assert.ok(steps.length >= 2 && steps.length < 40);
  // Entries are left to the optimizer.
  assert.deepEqual(f.sections.find((s) => s.id === 'projects').entries, form.sections.find((s) => s.id === 'projects').entries);
});

test('page count from pdfinfo, the TeX log or the PDF', () => {
  assert.equal(pagesFrom({ pdfinfo: 'Title: x\nPages:          2\n' }), 2);
  assert.equal(pagesFrom({ log: 'Output written on cv.xdv (1 page, 2000 bytes).' }), 1);
  assert.equal(pagesFrom({ pdf: Buffer.from('<< /Type /Pages /Count 2 >> << /Type /Page >> << /Type/Page >>') }), 2);
});

test('Ollama calls wait for a late answer and stop only on their own signal', async () => {
  // A non-streamed answer sends no headers until it is complete.
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => setTimeout(() => res.end(JSON.stringify({ got: JSON.parse(body) })), 300));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/api/chat`;
  try {
    const response = await ollamaFetch(url, { body: JSON.stringify({ a: 1 }) });
    assert.equal(response.ok, true);
    assert.deepEqual(await response.json(), { got: { a: 1 } });
    await assert.rejects(ollamaFetch(url, { body: '{}', signal: AbortSignal.timeout(50) }), (e) => e.name === 'AbortError' || e.name === 'TimeoutError');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a big queue is shared between parallel runners, one per 10 CVs, capped', () => {
  assert.equal(workerCount(0, 8), 0);
  assert.equal(workerCount(1, 8), 1);
  assert.equal(workerCount(10, 8), 1);
  assert.equal(workerCount(11, 8), 2);
  assert.equal(workerCount(230, 8), 8);
  assert.equal(workerCount(230, 50), 20);
  assert.equal(workerCount(30, 'x'), 3);
  assert.equal(workerCount(-5, 8), 0);
});

test('the workflow runs the parallel runners and restarts itself only after progress', () => {
  const yml = readFileSync(path.join(here, '../.github/workflows/cv-tailor.yml'), 'utf8');
  assert.match(yml, /worker: \$\{\{ fromJSON\(needs\.plan\.outputs\.worker_list\) \}\}/);
  assert.match(yml, /fromJSON\(steps\.check\.outputs\.pending\) < fromJSON\(needs\.plan\.outputs\.pending\)/);
  assert.match(yml, /gh workflow run cv-tailor\.yml/);
});

test('emails for CVs made earlier: rescoring and backfill helpers', async () => {
  const { writeEmail } = await import('../scripts/tailor-cvs.mjs');
  const { router } = fakeRouter();
  const tailored = cv.applyPlan(form0(), plan).form;
  const item = { id: 'b1', user_id: 'u1', mode: 'email', opportunity: { organization: 'Vision Lab', position: 'ML intern', description: 'PyTorch' } };
  const email = await writeEmail(item, tailored, 'small', { router, charge: async () => {}, coverLetter: false });
  assert.equal(email.writer, 'model');
  assert.match(email.body, /Please find my CV attached\./);
  // No credits: no model call, and the error stops the run.
  await assert.rejects(writeEmail(item, tailored, 'small', { router, charge: async () => { throw new JobError('monthly_credits_exhausted'); }, coverLetter: false }),
    (e) => e.code === 'monthly_credits_exhausted');
  const { rescoreAll, freshFacts } = await import('../scripts/rescore-opportunities.mjs');
  const now = Date.parse('2026-12-18T00:00:00Z');
  const facts = freshFacts([
    { category: 'technology', name: 'Python', verification_status: 'verified', last_verified_at: '2026-12-17T00:00:00Z' },
    { category: 'technology', name: 'PyTorch', verification_status: 'verified', last_verified_at: '2026-10-01T00:00:00Z' },
  ], 168, now);
  assert.deepEqual(facts.map((f) => f.name), ['Python']);
  const changes = rescoreAll([{ id: 'o1', position: 'ML intern', description: 'Python', requirements: [], match_score: 10, score_breakdown: {} }], facts, '');
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].verified_skills, ['Python']);
});
