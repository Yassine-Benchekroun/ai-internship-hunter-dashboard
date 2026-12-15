import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processJob, attachmentName, thinkOption, askModel, JobError, shrinkStep, pagesFrom } from '../scripts/tailor-cvs.mjs';

const cv = globalThis.AIH_cvCore;
const here = path.dirname(fileURLToPath(import.meta.url));
const form0 = () => cv.parseMaster(readFileSync(path.join(here, 'fixtures/sample_master_cv.tex'), 'utf8'));
const form = form0();
const job = { id: 'j1', user_id: 'u1', mode: 'tailor', master_form: form, opportunity: { position: 'ML intern', description: 'PyTorch' } };
const plan = { summary: { 'summary-1': 'Student in deep learning.' }, entries: [{ id: 'projects-1', bullets: [{ n: 0, text: '' }] }], skills: [] };

function deps(overrides = {}) {
  const calls = { reserve: 0, ask: 0, upload: [] };
  return {
    calls,
    reserve: async () => { calls.reserve++; return { allowed: true }; },
    ask: async (messages, schema) => { calls.ask++; assert.ok(schema.properties.entries); return plan; },
    compile: async (tex) => ({ pdf: Buffer.from('%PDF ' + tex.length), pages: 1 }),
    upload: async (p, pdf) => { calls.upload.push(p); },
    ...overrides
  };
}

test('a tailoring job reserves credits, applies the plan and uploads into the owner folder', async () => {
  const d = deps();
  const result = await processJob(job, d);
  assert.equal(d.calls.reserve, 1);
  assert.equal(d.calls.ask, 1);
  assert.match(result.pdf_path, /^u1\/[0-9a-f-]{36}-tailored-cv\.pdf$/);
  assert.equal(result.attachment_name, 'CV_Jane_Doe.pdf');
  assert.match(result.tex, /Landmark Detection/);
  assert.doesNotMatch(result.tex, /Calculator/);
  // The plan picked no experience, so the first ones are kept and reported.
  assert.deepEqual(result.report.fallbacks, [{ section: 'experience', why: 'no_entries_picked' }]);
});

test('no model call without credits', async () => {
  const d = deps({ reserve: async () => ({ allowed: false, reason: 'monthly_credits_exhausted' }) });
  await assert.rejects(processJob(job, d), (e) => e instanceof JobError && e.code === 'monthly_credits_exhausted');
  assert.equal(d.calls.ask, 0);
});

test('render jobs compile the edited form without the model', async () => {
  const d = deps();
  const result = await processJob({ id: 'j2', user_id: 'u1', mode: 'render', input_form: form }, d);
  assert.equal(d.calls.reserve, 0);
  assert.equal(d.calls.ask, 0);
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

test('shrinking cuts unpicked skills groups first and keeps the markup valid', () => {
  const { form } = cv.applyPlan(form0(), { entries: [{ id: 'projects-1', bullets: [{ n: 0, text: '' }, { n: 1, text: '' }] }], skills: [{ group: 'skills-2', items: ['PyTorch'] }] });
  const first = shrinkStep(form);
  assert.equal(first.step, 'skills_group');
  const tex = cv.render(first.form);
  assert.doesNotMatch(tex, /\\textbf\{Languages\}/);
  assert.match(tex, /\\small\{\\item\{\n {5}\\textbf\{Frameworks\}\{: PyTorch\}/);
  let f = form, steps = [];
  for (let s; (s = shrinkStep(f)); ) { f = s.form; steps.push(s.step); }
  assert.ok(steps.length > 3 && steps.length < 40);
  assert.equal(f.sections.find((s) => s.id === 'projects').entries.length >= 1, true);
});

test('page count from pdfinfo, the TeX log or the PDF', () => {
  assert.equal(pagesFrom({ pdfinfo: 'Title: x\nPages:          2\n' }), 2);
  assert.equal(pagesFrom({ log: 'Output written on cv.xdv (1 page, 2000 bytes).' }), 1);
  assert.equal(pagesFrom({ pdf: Buffer.from('<< /Type /Pages /Count 2 >> << /Type /Page >> << /Type/Page >>') }), 2);
});
