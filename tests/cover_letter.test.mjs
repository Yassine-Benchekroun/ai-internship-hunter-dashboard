import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processJob, createRouter, JobError, writeCoverLetter } from '../scripts/tailor-cvs.mjs';
import { sendOne } from '../scripts/send-due-emails.mjs';

const cv = globalThis.AIH_cvCore;
const here = path.dirname(fileURLToPath(import.meta.url));
const form = cv.parseMaster(readFileSync(path.join(here, 'fixtures/sample_master_cv.tex'), 'utf8'));
const plan = { summary: { 'summary-1': 'Student in deep learning.' }, entries: [{ id: 'projects-1', score: 9, bullets: [{ n: 0, score: 8, text: '' }] }], skills: [] };
const goodLetter = { paragraphs: [
  'I am writing to apply for the ML intern position at Vision Lab. Building models that see and understand images is the work I want to grow in, and this internship matches that goal closely.',
  'At Acme Labs I trained a 3D CNN in PyTorch reaching 92% accuracy on CT scans, and I built a data pipeline with Python and OpenCV. In my Landmark Detection project I detected 19 cephalometric landmarks with a U-Net heatmap model.',
  'I would welcome the chance to discuss how this experience could support your team. Thank you for your time and consideration.'
] };
const opp = (description) => ({ organization: 'Vision Lab', position: 'ML intern', description, requirements: [] });
const job = (description, extra = {}) => ({ id: 'j1', user_id: 'u1', mode: 'tailor', model_size: '4b', master_form: form, opportunity: opp(description), ...extra });

function deps(letterAnswers = [goodLetter]) {
  const calls = { reserve: 0, upload: [], letters: 0, compiled: [] };
  const ask = async (model, messages, schema) => {
    if (schema.properties.paragraphs) {
      calls.letters++;
      const next = letterAnswers.length > 1 ? letterAnswers.shift() : letterAnswers[0];
      if (typeof next === 'string') throw new JobError(next);
      return next;
    }
    return plan;
  };
  return {
    calls,
    reserve: async () => { calls.reserve++; return { allowed: true }; },
    router: createRouter({ big: 'big', small: 'small', ask, pull: async () => true, unload: async () => {} }),
    compile: async (tex) => { calls.compiled.push(tex); return { pdf: Buffer.from('%PDF ' + tex.length), pages: 1 }; },
    upload: async (p) => { calls.upload.push(p); }
  };
}

test('postings that ask for a cover letter are recognised in several languages', () => {
  const asked = ['Please send your CV and a cover letter.', 'Joindre CV et lettre de motivation.', 'Bitte mit Anschreiben bewerben.', 'Include a motivation letter', 'Carta de presentación requerida'];
  for (const d of asked) assert.equal(cv.coverLetterRequest({ description: d }).asked, true, d);
  for (const d of ['Python and PyTorch.', 'No cover letter needed.', 'A cover letter is not required.', 'Sans lettre de motivation.']) {
    assert.equal(cv.coverLetterRequest({ description: d }).asked, false, d);
  }
  assert.equal(cv.coverLetterRequest({ description: 'x', requirements: ['CV', 'Cover letter'] }).asked, true);
});

test('the member chooses when letters are written', () => {
  const ask = { description: 'Send a cover letter.' }, quiet = { description: 'PyTorch.' }, no = { description: 'No cover letter please.' };
  assert.deepEqual([cv.coverLetterDecision(ask).make, cv.coverLetterDecision(ask).required], [true, true]);
  assert.equal(cv.coverLetterDecision(quiet).make, false);
  assert.deepEqual([cv.coverLetterDecision(quiet, 'always').make, cv.coverLetterDecision(quiet, 'always').required], [true, false]);
  assert.equal(cv.coverLetterDecision(no, 'always').make, false);
  assert.equal(cv.coverLetterDecision(ask, 'never').make, false);
});

test('the letter fact guard drops sentences the CV does not support', () => {
  const answer = { paragraphs: [...goodLetter.paragraphs.slice(0, 2), 'I also ran Kubernetes clusters for 5 years. ' + goodLetter.paragraphs[2]] };
  const checked = cv.checkCoverLetter(form, opp('x'), answer);
  assert.equal(checked.ok, true);
  assert.equal(checked.report.dropped_sentences, 1);
  assert.deepEqual(checked.report.terms.sort(), ['5', 'Kubernetes']);
  assert.doesNotMatch(checked.paragraphs.join(' '), /Kubernetes/);
  assert.match(checked.paragraphs.join(' '), /Acme Labs/);
  // Placeholders and almost-empty letters fail.
  assert.equal(cv.checkCoverLetter(form, opp('x'), { paragraphs: ['Dear [Name], I apply.', 'Thanks.'] }).ok, false);
  assert.equal(cv.checkCoverLetter(form, opp('x'), {}).ok, false);
});

test('the letter is rendered with the CV preamble and escaped text', () => {
  const tex = cv.renderCoverLetter(form, { organization: 'R&D Lab', position: 'Intern_1' }, ['I scored 100% on it.', 'Second.'], { date: '17 December 2026', language: 'en' });
  assert.match(tex, /^\\documentclass\[letterpaper,11pt\]\{article\}/);
  assert.match(tex, /R\\&D Lab/);
  assert.match(tex, /Application for Intern\\_1/);
  assert.match(tex, /100\\% on it/);
  assert.match(tex, /\{\\Large\\textbf\{Jane Doe\}\}/);
  assert.match(tex, /x@y\.com/);
  assert.match(tex, /\\end\{document\}\n$/);
  assert.match(cv.renderCoverLetter(form, {}, ['a', 'b'], { preamble: 'plain' }), /^\\documentclass\[11pt\]\{article\}/);
  const fr = cv.renderCoverLetter(form, { position: 'Stagiaire', description: 'Nous cherchons un stagiaire pour la vision et les données avec vous dans une équipe.' }, ['a', 'b'], { date: '17 décembre 2026' });
  assert.match(fr, /Madame, Monsieur,/);
  assert.match(fr, /Candidature/);
});

test('a posting that asks for a cover letter gets one attached next to the CV', async () => {
  const d = deps();
  const result = await processJob(job('Send your CV and a cover letter to the lab.'), d);
  assert.equal(d.calls.letters, 1);
  assert.equal(d.calls.reserve, 2, 'the letter reserves its own model credit');
  assert.equal(d.calls.upload.length, 2);
  assert.match(result.cover_letter_path, /^u1\/[0-9a-f-]{36}-cover-letter\.pdf$/);
  assert.equal(result.cover_letter_name, 'Cover_Letter_Jane_Doe.pdf');
  assert.match(result.cover_letter_text, /^Dear Hiring Team,/);
  assert.equal(result.report.cover_letter.reason, 'asked');
  assert.equal(result.report.cover_letter.model, 'small');
});

test('no letter is written when the posting does not ask', async () => {
  const d = deps();
  const result = await processJob(job('PyTorch and computer vision.'), d);
  assert.equal(d.calls.letters, 0);
  assert.equal(d.calls.reserve, 1);
  assert.equal(result.cover_letter_path, undefined);
  assert.equal(result.report.cover_letter.reason, 'not_asked');
});

test('a requested letter that fails the fact check fails the job, so the email never goes without it', async () => {
  const d = deps([{ paragraphs: ['I ran Kubernetes for 5 years.', 'Docker at Google.'] }]);
  await assert.rejects(processJob(job('Cover letter required.'), d), (e) => e.code === 'cover_letter_unsupported');
  assert.equal(d.calls.upload.length, 0);
  const t = deps(['model_timeout']);
  await assert.rejects(processJob(job('Cover letter required.'), t), (e) => e.code === 'cover_letter_model_timeout');
});

test('a letter made only because the member chose "always" may fail alone', async () => {
  const d = deps(['model_bad_json']);
  const result = await processJob(job('PyTorch.', { cover_letter_mode: 'always' }), d);
  assert.equal(result.cover_letter_path, undefined);
  assert.equal(result.report.cover_letter.error, 'model_bad_json');
  assert.equal(d.calls.upload.length, 1);
});

test('a 14B letter that fails is written by the 4B, and LaTeX falls back to a plain preamble', async () => {
  const asked = [];
  const ask = async (model, messages, schema) => { asked.push(model); if (model === 'big') throw new JobError('model_cut_off'); return goodLetter; };
  const router = createRouter({ big: 'big', small: 'small', ask, pull: async () => true, unload: async () => {} });
  let compiles = 0;
  const compile = async (tex) => { compiles++; if (compiles === 1) throw new JobError('latex_compile_failed'); assert.match(tex, /^\\documentclass\[11pt\]/); return { pdf: Buffer.from('%PDF'), pages: 1 }; };
  const letter = await writeCoverLetter(job('Cover letter.'), 'big', { router, compile, charge: async () => {} });
  assert.deepEqual(asked, ['big', 'small']);
  assert.equal(letter.report.model, 'small');
  assert.equal(compiles, 2);
});

test('the sender attaches the CV and the cover letter', async () => {
  process.env.SENDER_1_APP_PASSWORD = 'pw';
  process.env.SENDER_1_ADDRESS = 'apps1@example.org';
  const sent = [];
  const downloads = [];
  const result = await sendOne(
    { sender_slot: 1, sender_address: 'apps1@example.org', recipient: 'lab@example.org', subject: 'S', body: 'B',
      attachment_path: 'u/cv.pdf', attachment_name: 'CV.pdf', cover_letter_path: 'u/letter.pdf', cover_letter_name: 'Cover_Letter.pdf' },
    { transportFor: () => ({ sendMail: async (m) => { sent.push(m); return { messageId: 'm1' }; } }), download: async (p) => { downloads.push(p); return Buffer.from('%PDF'); } });
  assert.equal(result.ok, true);
  const raw = sent[0].raw.toString();
  assert.match(raw, /filename=CV\.pdf/);
  assert.match(raw, /filename=Cover_Letter\.pdf/);
  assert.deepEqual(downloads, ['u/cv.pdf', 'u/letter.pdf']);
  assert.deepEqual(result.files.map((f) => [f.kind, f.file_name]), [['cv', 'CV.pdf'], ['cover_letter', 'Cover_Letter.pdf'], ['email', 'Sent email.eml']]);
  delete process.env.SENDER_1_APP_PASSWORD;
  delete process.env.SENDER_1_ADDRESS;
});
