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
  const calls = { reserve: 0, upload: [], letters: 0, emails: 0, compiled: [] };
  const ask = async (model, messages, schema) => {
    if (messages[0].content === cv.EMAIL_PROMPT) { calls.emails++; return goodLetter; }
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

test('the letter is rendered with the CV preamble, formal layout, and escaped text', () => {
  const tex = cv.renderCoverLetter(
    form,
    { organization: 'R&D Lab', position: 'Intern_1', city: 'Rabat', country: 'Morocco' },
    ['I scored 100% on it.', 'Second paragraph.', 'Third paragraph.', 'Fourth paragraph. Thank you for your time and consideration.'],
    { date: 'May 6, 2026', language: 'en' }
  );
  assert.match(tex, /^\\documentclass\[letterpaper,11pt\]\{article\}/);
  assert.match(tex, /\\ifdefined\\newgeometry\\newgeometry\{margin=1in\}\\fi/);
  assert.match(tex, /\\sffamily/);
  assert.match(tex, /\{\\Large\\textbf\{Jane Doe\}\}/);
  assert.match(tex, /123-456-7890 \\textbar\{\} x@y\.com/);
  assert.match(tex, /May 6, 2026/);
  assert.match(tex, /\\textbf\{To the Attention of the Hiring Manager\}/);
  assert.match(tex, /R\\&D Lab/);
  assert.match(tex, /Rabat, Morocco/);
  assert.match(tex, /\\textbf\{Subject: Application for Intern\\_1\}/);
  assert.match(tex, /Dear Hiring Manager,/);
  assert.match(tex, /100\\% on it/);
  assert.match(tex, /Thank you for your time and consideration\. Yours sincerely,/);
  assert.equal((tex.match(/Thank you for your time and consideration/g) || []).length, 1, 'duplicate closing sentence is stripped');
  assert.match(tex, /\\textbf\{Jane Doe\}\\par\n\\end\{document\}\n$/);
  assert.match(cv.renderCoverLetter(form, {}, ['a', 'b'], { preamble: 'plain' }), /^\\documentclass\[11pt\]\{article\}/);
  const fr = cv.renderCoverLetter(form, { position: 'Stagiaire', description: 'Nous cherchons un stagiaire pour la vision et les données avec vous dans une équipe.' }, ['a', 'b'], { date: '17 décembre 2026' });
  assert.match(fr, /Madame, Monsieur,/);
  assert.match(fr, /Objet/);
  assert.match(fr, /Candidature pour Stagiaire/);
});

test('the formal cover letter parses city, LinkedIn, GitHub, and named recipient from the master CV header', () => {
  const richTex = readFileSync(path.join(here, 'fixtures/sample_master_cv.tex'), 'utf8')
    .replace(
      '\\small 123-456-7890 $|$ \\href{mailto:x@y.com}{\\underline{x@y.com}}',
      'Fes, Morocco $|$ \\small 0600000000 $|$ \\href{mailto:jane@example.org}{\\underline{jane@example.org}} \\\\\n' +
      '    \\href{https://www.linkedin.com/in/jane-doe-123}{\\underline{LinkedIn: linkedin.com/in/jane-doe}} $|$\n' +
      '    \\href{https://github.com/jane-doe}{\\underline{GitHub: github.com/jane-doe}}'
    );
  const richForm = cv.parseMaster(richTex);
  const details = cv.candidateDetails(richForm);
  assert.equal(details.name, 'Jane Doe');
  assert.equal(details.city, 'Fes');
  assert.equal(details.phone, '0600000000');
  assert.equal(details.email, 'jane@example.org');
  assert.equal(details.linkedin.display, 'linkedin.com/in/jane-doe');
  assert.equal(details.github.display, 'github.com/jane-doe');

  const tex = cv.renderCoverLetter(
    richForm,
    { professor_researcher: 'the Director of Population', lab: 'Directorate of Population', organization: 'Ministry of Health', city: 'Rabat', country: 'Morocco', position: 'AI Contributor' },
    ['First paragraph.', 'Second paragraph.', 'Third paragraph.', 'Fourth paragraph.'],
    { date: 'May 6, 2026', language: 'en' }
  );
  assert.match(tex, /\{\\Large\\textbf\{Jane Doe\}\}\\\\\nFes\\\\\n0600000000 \\textbar\{\} jane@example\.org\\\\\nLinkedIn: linkedin\.com\/in\/jane-doe \\textbar\{\}\\\\\nGitHub: github\.com\/jane-doe\\par\}/);
  assert.match(tex, /Fes, May 6, 2026\\par/);
  assert.match(tex, /\\textbf\{To the Attention of the Director of Population\}\\\\\nDirectorate of Population\\\\\nMinistry of Health\\\\\nRabat, Morocco\\par/);
  assert.match(tex, /\\textbf\{Subject: Application for AI Contributor\}\\par/);
  assert.match(tex, /Dear Director of Population,\\par/);
  assert.match(tex, /Thank you for your time and consideration\. Yours sincerely,\\par/);
  assert.match(tex, /\\textbf\{Jane Doe\}\\par\n\\end\{document\}/);
});

test('a posting that asks for a cover letter gets one attached next to the CV', async () => {
  const d = deps();
  const result = await processJob(job('Send your CV and a cover letter to the lab.'), d);
  assert.equal(d.calls.letters, 1);
  assert.equal(d.calls.reserve, 3, 'the letter and the email reserve their own model credits');
  assert.equal(d.calls.upload.length, 2);
  assert.match(result.cover_letter_path, /^u1\/[0-9a-f-]{36}-cover-letter\.pdf$/);
  assert.equal(result.cover_letter_name, 'Cover_Letter_Jane_Doe.pdf');
  assert.match(result.cover_letter_text, /^Subject: Application for ML intern\n\nDear Hiring Manager,/);
  assert.match(result.cover_letter_text, /Thank you for your time and consideration\. Yours sincerely,/);
  assert.equal(result.report.cover_letter.reason, 'asked');
  assert.equal(result.report.cover_letter.model, 'small');
});

test('no letter is written when the posting does not ask', async () => {
  const d = deps();
  const result = await processJob(job('PyTorch and computer vision.'), d);
  assert.equal(d.calls.letters, 0);
  assert.equal(d.calls.reserve, 2);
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
  // (writeCoverLetter alone: no email call here.)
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

test('the application email is written from the attached CV and names the real attachments', async () => {
  const withLetter = deps();
  const a = await processJob(job('Send your CV and a cover letter to the lab.'), withLetter);
  assert.equal(withLetter.calls.emails, 1);
  assert.equal(a.email_writer, 'model');
  assert.match(a.email_subject, /^Application for ML intern – Jane Doe$/);
  assert.match(a.email_body, /^Dear Hiring Team,\n\n/);
  assert.match(a.email_body, /Please find my CV and cover letter attached\.\n\nKind regards,\nJane Doe\nx@y\.com/);
  assert.doesNotMatch(a.email_body, /prepared for your review|\[/);
  const cvOnly = await processJob(job('PyTorch and computer vision.'), deps());
  assert.match(cvOnly.email_body, /Please find my CV attached\./);
  assert.doesNotMatch(cvOnly.email_body, /cover letter/i);
  assert.equal(cvOnly.report.email.writer, 'model');
});

test('email fact guard: unsupported claims and attachment talk are dropped; a failed model gives the plain email', async () => {
  const checked = cv.checkEmail(form, opp('x'), { paragraphs: [
    'I am applying for the ML intern position at Vision Lab because building models that understand images is the work I want to grow in.',
    'I ran Kubernetes clusters at Google for 5 years. Please find my CV attached! In my Landmark Detection project I detected 19 cephalometric landmarks with a U-Net heatmap model, and at Acme Labs I trained a 3D CNN in PyTorch.'
  ] });
  assert.equal(checked.ok, true);
  assert.equal(checked.report.dropped_sentences, 2);
  assert.doesNotMatch(checked.paragraphs.join(' '), /Kubernetes|attached/);
  // Too little left: the plain version, still with the right attachments.
  const bad = deps();
  const junk = { paragraphs: ['I ran Kubernetes at Google for 5 years.'] };
  const failing = { ...bad, router: createRouter({ big: 'big', small: 'small', pull: async () => true, unload: async () => {},
    ask: async (model, messages, schema) => (messages[0].content === cv.EMAIL_PROMPT ? junk : schema.properties.paragraphs ? goodLetter : plan) }) };
  const plain = await processJob(job('Cover letter required.'), failing);
  assert.equal(plain.email_writer, 'plain');
  assert.equal(plain.report.email.error, 'email_unsupported');
  assert.match(plain.email_body, /I am writing to apply for the ML intern position at Vision Lab\./);
  assert.match(plain.email_body, /Please find my CV and cover letter attached\./);
  const down = { ...bad, router: createRouter({ big: 'big', small: 'small', pull: async () => true, unload: async () => {},
    ask: async (model, messages) => { if (messages[0].content === cv.EMAIL_PROMPT) throw new JobError('model_timeout'); return plan; } }) };
  const timedOut = await processJob(job('PyTorch.'), down);
  assert.equal(timedOut.report.email.error, 'email_model_timeout');
  assert.equal(timedOut.email_writer, 'plain');
});

test('French postings get a French email', () => {
  const fr = { organization: 'Labo Vision', position: 'Stagiaire IA', description: 'Nous cherchons un stagiaire pour la vision et les données avec vous dans une équipe.' };
  assert.match(cv.emailSubject(form, fr), /^Candidature\s: Stagiaire IA – Jane Doe$/);
  const body = cv.emailBody(form, fr, null, { cv: true, cover_letter: true });
  assert.match(body, /^Madame, Monsieur,/);
  assert.match(body, /mon CV et ma lettre de motivation en pièces jointes/);
  assert.match(body, /Cordialement,\nJane Doe/);
});
