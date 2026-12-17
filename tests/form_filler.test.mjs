import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planField, pickOption, savedAnswer, blockedHost, formUrl, detectAts, looksClosed, looksLikeBotCheck, draftProfile } from '../scripts/form-filler/fields.mjs';
import { parseArgs, submittedFiles, recordSubmission } from '../scripts/fill-application-forms.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const profile = {
  reviewed: true, first_name: 'Yassine', last_name: 'Benchekroun', email: 'me@example.com', phone: '+212 600000000',
  city: 'Fes', country: 'Morocco', linkedin: 'https://www.linkedin.com/in/example', github: 'https://github.com/example',
  school: 'UEMF', answers: [
    { match: 'willing to relocate', answer: 'Yes' },
    { match: 'require sponsorship', answer: 'No' },
    { match: 'university based', answer: 'Morocco' },
    { match: 'relocate', answer: 'Maybe' },
  ],
};
const files = { cv: '/tmp/cv.pdf' };

test('maps standard fields to profile values', () => {
  assert.deepEqual(planField({ kind: 'text', label: 'First Name' }, profile), { action: 'fill', value: 'Yassine', source: 'first_name' });
  assert.equal(planField({ kind: 'text', label: 'Last Name' }, profile).value, 'Benchekroun');
  assert.equal(planField({ kind: 'text', label: 'Full name' }, profile).value, 'Yassine Benchekroun');
  assert.equal(planField({ kind: 'text', label: 'Email' }, profile).value, 'me@example.com');
  assert.equal(planField({ kind: 'text', label: 'Phone' }, profile).value, '+212 600000000');
  assert.equal(planField({ kind: 'text', label: 'Current location' }, profile).value, 'Fes, Morocco');
  assert.equal(planField({ kind: 'text', label: 'LinkedIn Profile' }, profile).value, 'https://www.linkedin.com/in/example');
  assert.equal(planField({ kind: 'text', label: 'GitHub URL' }, profile).value, 'https://github.com/example');
  assert.equal(planField({ kind: 'text', label: 'Contact', inputType: 'email' }, profile).value, 'me@example.com');
});

test('leaves open, sensitive and unknown questions for the owner', () => {
  assert.equal(planField({ kind: 'textarea', label: 'Why do you want to join us?' }, profile).action, 'ask');
  assert.equal(planField({ kind: 'text', label: 'Why do you want to work in Munich as a first name?' }, profile).action, 'ask');
  assert.deepEqual(planField({ kind: 'select', label: 'Gender' }, profile), { action: 'ask', reason: 'sensitive' });
  assert.equal(planField({ kind: 'select', label: 'Are you a protected veteran?' }, profile).reason, 'sensitive');
  assert.equal(planField({ kind: 'text', label: 'Desired salary' }, profile).reason, 'sensitive');
  assert.equal(planField({ kind: 'text', label: 'Preferred First Name' }, profile).reason, 'profile_missing_preferred_name');
  assert.equal(planField({ kind: 'text', label: 'Password', inputType: 'password' }, profile).reason, 'password');
});

test('a saved answer wins, the most specific one first, even for sensitive questions', () => {
  assert.equal(savedAnswer(profile, 'Are you willing to relocate?*'), 'Yes');
  assert.equal(savedAnswer(profile, 'Can you relocate?'), 'Maybe');
  assert.equal(planField({ kind: 'select', label: 'Gender' }, { ...profile, answers: [{ match: 'gender', answer: 'Male' }] }).value, 'Male');
  assert.equal(savedAnswer(profile, 'Something else'), null);
});

test('files: CV and cover letter go to the right inputs', () => {
  assert.deepEqual(planField({ kind: 'file', label: 'Resume/CV' }, profile, files), { action: 'upload', file: '/tmp/cv.pdf', which: 'cv' });
  assert.equal(planField({ kind: 'file', label: 'Cover Letter' }, profile, files).reason, 'no_cover_letter_file');
  assert.equal(planField({ kind: 'file', label: 'Cover Letter' }, profile, { ...files, cover_letter: '/tmp/cl.pdf' }).file, '/tmp/cl.pdf');
  assert.equal(planField({ kind: 'file', label: 'Transcript of records' }, profile, files).reason, 'unknown_file');
});

test('pickOption matches exactly or uniquely, never loosely', () => {
  assert.equal(pickOption(['Select...', 'Yes', 'No'], 'yes'), 1);
  assert.equal(pickOption(['Morocco', 'Mozambique'], 'Mo'), null);
  assert.equal(pickOption(['Morocco', 'Mozambique'], 'Morocco'), 0);
  assert.equal(pickOption(['Yes, I am authorized', 'No'], 'Yes'), 0);
  assert.equal(pickOption(['Bachelor', 'Master'], 'PhD'), null);
});

test('skips job boards that forbid bots and recognises ATSs', () => {
  assert.equal(blockedHost('https://www.linkedin.com/jobs/view/1'), 'linkedin.com');
  assert.equal(blockedHost('https://ma.indeed.com/viewjob?jk=1'), 'indeed.com');
  assert.equal(blockedHost('https://www.rekrute.com/offre-1.html'), 'rekrute.com');
  assert.equal(blockedHost('https://job-boards.greenhouse.io/x/jobs/1'), null);
  assert.equal(detectAts('https://job-boards.eu.greenhouse.io/x/jobs/1'), 'greenhouse');
  assert.equal(detectAts('https://acme.wd3.myworkdayjobs.com/en-US/x/job/1'), 'workday');
  assert.equal(formUrl('https://jobs.lever.co/zoox/442845d1'), 'https://jobs.lever.co/zoox/442845d1/apply');
  assert.equal(formUrl('https://jobs.ashbyhq.com/doctolib/1a05'), 'https://jobs.ashbyhq.com/doctolib/1a05/application');
  assert.equal(formUrl('http://insecure.example/job'), null);
});

test('recognises closed postings and human-verification pages', () => {
  assert.equal(looksClosed('https://job-boards.eu.greenhouse.io/agilerobotsse?error=true', ''), true);
  assert.equal(looksClosed('https://x', 'Great job. Apply below.'), false);
  assert.equal(looksClosed('https://x', 'This job is no longer available'), true);
  assert.equal(looksLikeBotCheck({ frameUrls: ['https://www.google.com/recaptcha/api2/anchor?k=1'] }), false);
  assert.equal(looksLikeBotCheck({ frameUrls: ['https://www.google.com/recaptcha/api2/bframe?k=1'] }), true);
  assert.equal(looksLikeBotCheck({ frameUrls: ['https://challenges.cloudflare.com/cdn-cgi/x'] }), true);
  assert.equal(looksLikeBotCheck({ text: 'Please verify you are human' }), true);
});

test('draft profile comes from the master CV and is never pre-approved', () => {
  const draft = draftProfile('JANE DOE\nFes, Morocco | 0612345678 | jane@example.com\nLinkedIn: linkedin.com/in/jane-doe | GitHub: github.com/jane');
  assert.equal(draft.reviewed, false);
  assert.equal(draft.email, 'jane@example.com');
  assert.equal(draft.phone, '0612345678');
  assert.equal(draft.city, 'Fes');
  assert.equal(draft.country, 'Morocco');
  assert.equal(draft.linkedin, 'https://www.linkedin.com/in/jane-doe');
  assert.equal(draft.github, 'https://github.com/jane');
});

test('parses command line options', () => {
  assert.deepEqual(parseArgs(['--limit', '3', '--browser', 'chrome']), { limit: 3, browser: 'chrome' });
  assert.equal(parseArgs(['--limit', '999']).limit, 50);
  assert.throws(() => parseArgs(['--submit']), /unknown option/);
});

// Browser tests run against local copies of Greenhouse- and Lever-style
// forms in a real Chrome, headless. Skipped where no Chrome is installed.
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => existsSync(p));
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const browserTest = CHROME && chromium ? test : test.skip;

async function withPage(fixture, fn) {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(readFileSync(path.join(here, 'fixtures/forms', fixture), 'utf8'));
    return await fn(page);
  } finally { await browser.close(); }
}

const cvFile = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aih-ff-'));
  const file = path.join(dir, 'Yassine_CV.pdf');
  writeFileSync(file, '%PDF-1.4\n%%EOF\n');
  return file;
};

browserTest('fills a Greenhouse-style form and never submits it', async () => {
  const { fillPage } = await import('../scripts/form-filler/browser.mjs');
  await withPage('greenhouse.html', async page => {
    const cv = cvFile();
    const report = await fillPage(page, profile, { cv }, { banner: 'Check and submit yourself' });
    const values = await page.evaluate(() => Object.fromEntries(['first_name', 'last_name', 'email', 'phone', 'preferred_name', 'question_1', 'question_2', 'question_3', 'question_4', 'gender']
      .map(id => [id, document.getElementById(id).value])));
    assert.equal(values.first_name, 'Yassine');
    assert.equal(values.last_name, 'Benchekroun');
    assert.equal(values.email, 'me@example.com');
    assert.equal(values.phone, '+212 600000000');
    assert.equal(values.preferred_name, '');
    assert.equal(values.question_1, 'https://keep.me/already', 'an existing value is kept');
    assert.equal(values.question_2, 'Morocco', 'dropdown answered from a saved answer');
    assert.equal(values.question_3, 'Yes');
    assert.equal(values.question_4, '', 'open question left for the owner');
    assert.equal(values.gender, '', 'demographic question left for the owner');
    assert.deepEqual(report.uploaded, ['cv']);
    assert.equal(await page.evaluate(() => document.getElementById('resume').files[0]?.name), 'Yassine_CV.pdf');
    assert.equal(await page.evaluate(() => document.getElementById('consent').checked), false, 'consents are never ticked');
    const asked = report.ask.map(a => a.label);
    assert.ok(asked.includes('Why do you want to join us?'));
    assert.ok(asked.includes('I agree to the privacy policy'));
    assert.ok(!asked.includes('Gender'), 'optional sensitive fields are not nagged about');
    assert.equal(report.skippedFilled, 2, 'the LinkedIn value and the chosen dropdown are kept');
    assert.ok(!asked.includes('Transcript of records/degree certificate') && !asked.includes(''), 'hidden helper inputs are ignored');
    assert.equal(await page.evaluate(() => Boolean(window.submitted || window.submitClicked)), false);
    assert.equal(await page.locator('#aih-form-filler-banner').count(), 1);
    assert.match(await page.evaluate(() => document.getElementById('question_4').style.outline), /solid/);
  });
});

browserTest('fills a Lever-style form, including radio answers', async () => {
  const { fillPage } = await import('../scripts/form-filler/browser.mjs');
  await withPage('lever.html', async page => {
    const report = await fillPage(page, profile, { cv: cvFile() });
    const v = await page.evaluate(() => ({
      name: document.querySelector('[name=name]').value, email: document.querySelector('[name=email]').value,
      location: document.querySelector('[name=location]').value, github: document.querySelector('[name="urls[GitHub]"]').value,
      sponsorship: document.querySelector('[name="cards[0][field0]"]:checked')?.value ?? null,
      resume: document.querySelector('[name=resume]').files[0]?.name ?? null, comments: document.querySelector('[name=comments]').value,
    }));
    assert.deepEqual(v, { name: 'Yassine Benchekroun', email: 'me@example.com', location: 'Fes, Morocco', github: 'https://github.com/example', sponsorship: 'No', resume: 'Yassine_CV.pdf', comments: '' });
    assert.ok(report.ask.some(a => a.label === 'Additional information'));
    assert.equal(await page.evaluate(() => Boolean(window.submitted)), false);
  });
});

browserTest('stops at a sign-in page without typing anything', async () => {
  const { fillPage } = await import('../scripts/form-filler/browser.mjs');
  await withPage('login.html', async page => {
    const report = await fillPage(page, profile, {});
    assert.equal(report.stop, 'sign_in');
    assert.equal(await page.evaluate(() => document.getElementById('u').value + document.getElementById('p').value), '');
  });
});

browserTest('opens a form hidden behind an Apply button, but only when no form is shown', async () => {
  const { openFormIfHidden, fillPage } = await import('../scripts/form-filler/browser.mjs');
  await withPage('job-page.html', async page => {
    assert.equal(await openFormIfHidden(page), true);
    await fillPage(page, profile, {});
    assert.equal(await page.inputValue('#fn'), 'Yassine');
    assert.equal(await openFormIfHidden(page), false, 'never clicks again once a form is visible');
    assert.equal(await page.evaluate(() => Boolean(window.submitted)), false);
  });
});

browserTest('stops when a human-verification challenge is on screen, ignores hidden ones', async () => {
  const { fillPage } = await import('../scripts/form-filler/browser.mjs');
  await withPage('lever.html', async page => {
    await page.evaluate(() => {
      const f = document.createElement('iframe');
      f.style.cssText = 'width:300px;height:300px';
      f.setAttribute('src', 'data:text/html,challenges.cloudflare.com');
      document.body.appendChild(f);
    });
    const report = await fillPage(page, profile, {});
    assert.equal(report.stop, 'bot_check');
    assert.equal(await page.evaluate(() => document.querySelector('[name=name]').value), '', 'nothing typed');
  });
});

test('a submitted form keeps copies of its files in Application History', async () => {
  const fakeRead = async p => { if (p.includes('missing')) throw new Error('ENOENT'); return Buffer.from(`content of ${path.basename(p)}`); };
  const entries = await submittedFiles({ cv: '/tmp/x/My CV.pdf', cover_letter: '/tmp/x/missing.pdf' }, Buffer.from('png'), fakeRead);
  assert.deepEqual(entries.map(e => [e.kind, e.file_name, e.content_type]), [
    ['cv', 'My CV.pdf', 'application/pdf'],
    ['form_screenshot', 'Page after Submit.png', 'image/png']
  ]);
  const uploads = [];
  const calls = [];
  const db = {
    upload: async (p, content, type) => { if (type === 'image/png') throw new Error('storage_413'); uploads.push(p); },
    rest: async (p, init) => { calls.push([p, JSON.parse(init.body)]); return { application_id: 'a1' }; }
  };
  const result = await recordSubmission(db, { id: 'o1', user_id: 'u1' }, 'https://jobs.example.org/apply', entries);
  assert.deepEqual(result, { stored: 1, wanted: 2, applicationId: 'a1' });
  assert.match(uploads[0], /^u1\/applications\/form-[0-9a-f-]{36}\/My CV\.pdf$/);
  assert.equal(calls[0][0], 'rpc/automation_record_form_application');
  assert.equal(calls[0][1].p_opportunity_id, 'o1');
  assert.equal(calls[0][1].p_form_url, 'https://jobs.example.org/apply');
  assert.equal(calls[0][1].p_files[0].kind, 'cv');
  assert.equal(calls[0][1].p_files[0].sha256.length, 64);
});
