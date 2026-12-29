import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderApplicationPackHtml,
  buildReviewIssueBody,
  parseApprovalCommand,
  deadlineUrgency,
  processReadyCandidate,
  sanitizePdfName,
  normalizeExternalUrl,
} from '../scripts/publish-inbox-reviews.mjs';

const sampleOpp = {
  id: '11111111-2222-4333-8444-555555555555',
  organization: 'Acme <AI> Lab',
  position: 'Computer Vision Intern',
  city: 'Paris',
  country: 'France',
  deadline: '2027-01-03',
  match_score: 88,
  contact: 'Apply via online form',
  source_url: 'https://jobs.lever.co/acme/12345',
};

const sampleJob = {
  id: 'job-1',
  pdf_path: 'u1/cv.pdf',
  attachment_name: 'CV_Yassine.pdf',
  cover_letter_path: 'u1/cl.pdf',
  cover_letter_name: 'Cover_Letter_Yassine.pdf',
  cover_letter_text: 'Subject: Application for Computer Vision Intern\n\nDear Hiring Manager,\n\nI built a 3D CNN in PyTorch.\n\nThank you for your time and consideration. Yours sincerely,\n\nYassine',
  email_subject: 'Application — Computer Vision Intern',
  email_body: 'Dear Hiring Team,\n\nI built a 3D CNN in PyTorch.\n\nBest,\nYassine',
};

test('renderApplicationPackHtml creates self-contained workspace with rename, drag, form open, and XSS escaping', () => {
  const cvB64 = Buffer.from('%PDF-1.4 CV').toString('base64');
  const clB64 = Buffer.from('%PDF-1.4 CL').toString('base64');
  const html = renderApplicationPackHtml({
    opportunity: sampleOpp,
    job: sampleJob,
    draft: {},
    channel: 'form',
    cvFileName: 'CV_Yassine.pdf',
    coverLetterFileName: 'Cover_Letter_Yassine.pdf',
    cvBase64: cvB64,
    coverLetterBase64: clB64,
    now: new Date('2026-12-29T00:00:00Z'),
  });
  assert.match(html, /Acme &lt;AI&gt; Lab/, 'escapes HTML in organization');
  assert.doesNotMatch(html, /Acme <AI> Lab/);
  assert.match(html, /Due in 6d \(2027-01-03\)/, 'marks approaching deadline as urgent');
  assert.match(html, /id="cv-name" value="CV_Yassine\.pdf"/);
  assert.match(html, /id="cl-name" value="Cover_Letter_Yassine\.pdf"/);
  assert.match(html, /id="drag-cv" draggable="true"/);
  assert.match(html, /id="drag-cl" draggable="true"/);
  assert.match(html, /DownloadURL/);
  assert.match(html, /Open Application Form/);
  assert.match(html, /https:\/\/jobs\.lever\.co\/acme\/12345\/apply/);
  assert.ok(html.includes(cvB64) && html.includes(clB64));

  // Schemeless URLs (like artificialintelligencejobs.co.uk/jobs/...) must get https://
  assert.equal(normalizeExternalUrl('artificialintelligencejobs.co.uk/jobs/ai-intern'), 'https://artificialintelligencejobs.co.uk/jobs/ai-intern');
  assert.equal(normalizeExternalUrl('jobs.lever.co/acme/123'), 'https://jobs.lever.co/acme/123/apply');
  assert.equal(normalizeExternalUrl('javascript:alert(1)'), '');
});

test('buildReviewIssueBody builds distinct mobile-friendly issues for email-apply and form-apply', () => {
  const emailBody = buildReviewIssueBody({
    opportunity: { ...sampleOpp, contact: 'hr@acme.ai' },
    job: sampleJob,
    draft: { recipient: 'hr@acme.ai' },
    repo: 'Yassine-Benchekroun/ai-internship-inbox',
    folderPath: `reviews/${sampleOpp.id}`,
    channel: 'email',
    mention: 'Yassine-Benchekroun',
    cvFileName: 'CV_Yassine.pdf',
    coverLetterFileName: 'Cover_Letter_Yassine.pdf',
  });
  assert.match(emailBody, /@Yassine-Benchekroun/);
  assert.match(emailBody, /`email-apply`/);
  assert.match(emailBody, /`hr@acme\.ai`/);
  assert.match(emailBody, /Comment \*\*`approve`\*\*/);
  assert.match(emailBody, /apply\.html\?download=/);
  assert.match(emailBody, /CV_Yassine\.pdf\?download=/);
  assert.match(emailBody, /Cover_Letter_Yassine\.pdf\?download=/);
  assert.match(emailBody, /### Direct Download Buttons/);
  assert.match(emailBody, /### Cover Letter Preview/);
  assert.match(emailBody, /Subject: Application for Computer Vision Intern/);

  const formBody = buildReviewIssueBody({
    opportunity: sampleOpp,
    job: sampleJob,
    draft: {},
    repo: 'Yassine-Benchekroun/ai-internship-inbox',
    folderPath: `reviews/${sampleOpp.id}`,
    channel: 'form',
    mention: 'Yassine-Benchekroun',
    cvFileName: 'CV_Yassine.pdf',
    coverLetterFileName: 'Cover_Letter_Yassine.pdf',
    downloadUrls: {
      html: 'https://proj.supabase.co/storage/v1/object/sign/application-files/u1/apply.html?token=abc&download=apply.html',
      cv: 'https://proj.supabase.co/storage/v1/object/sign/application-files/u1/cv.pdf?token=def&download=CV_Yassine.pdf',
      coverLetter: 'https://proj.supabase.co/storage/v1/object/sign/application-files/u1/cl.pdf?token=ghi&download=Cover_Letter_Yassine.pdf',
    },
  });
  assert.match(formBody, /`form-apply`/);
  assert.match(formBody, /comment \*\*`done`\*\*/i);
  assert.match(formBody, /https:\/\/jobs\.lever\.co\/acme\/12345\/apply/);
  assert.match(formBody, /https:\/\/proj\.supabase\.co\/storage\/v1\/object\/sign\/application-files\/u1\/apply\.html\?token=abc&download=apply\.html/);
  assert.match(formBody, /https:\/\/proj\.supabase\.co\/storage\/v1\/object\/sign\/application-files\/u1\/cv\.pdf\?token=def&download=CV_Yassine\.pdf/);
  assert.match(formBody, /https:\/\/proj\.supabase\.co\/storage\/v1\/object\/sign\/application-files\/u1\/cl\.pdf\?token=ghi&download=Cover_Letter_Yassine\.pdf/);
});

test('parseApprovalCommand recognizes approve, reject, done and ignores unrelated notes', () => {
  assert.equal(parseApprovalCommand('approve'), 'approve');
  assert.equal(parseApprovalCommand('/approve looks good'), 'approve');
  assert.equal(parseApprovalCommand('YES'), 'approve');
  assert.equal(parseApprovalCommand('reject'), 'reject');
  assert.equal(parseApprovalCommand('/skip not relevant'), 'reject');
  assert.equal(parseApprovalCommand('done'), 'done');
  assert.equal(parseApprovalCommand('/applied via portal'), 'done');
  assert.equal(parseApprovalCommand('Let me check this tonight'), null);
});

test('sanitizePdfName and deadlineUrgency handle edge cases safely', () => {
  assert.equal(sanitizePdfName('../evil/name', 'CV.pdf'), 'evil_name.pdf');
  assert.equal(sanitizePdfName('My_CV', 'CV.pdf'), 'My_CV.pdf');
  assert.equal(deadlineUrgency(null).tone, 'neutral');
  assert.equal(deadlineUrgency('2026-12-01', new Date('2026-12-29T00:00:00Z')).tone, 'danger');
  assert.equal(deadlineUrgency('2027-02-20', new Date('2026-12-29T00:00:00Z')).tone, 'ok');
});

test('processReadyCandidate respects auto_send ON/OFF for email and always publishes form-apply', async () => {
  const calls = [];
  const enqueueEmail = async (c) => { calls.push(['enqueue', c.opportunity.id]); return { queued: true }; };
  const publishPrivateReview = async (c) => { calls.push(['publish', c.channel, c.opportunity.id]); return { issue_number: 7 }; };

  const r1 = await processReadyCandidate(
    { opportunity: sampleOpp, channel: 'email' },
    { autoSendEnabled: true, inboxConfigured: true, enqueueEmail, publishPrivateReview }
  );
  assert.equal(r1.outcome, 'auto_queued');

  const r2 = await processReadyCandidate(
    { opportunity: sampleOpp, channel: 'email' },
    { autoSendEnabled: false, inboxConfigured: true, enqueueEmail, publishPrivateReview }
  );
  assert.equal(r2.outcome, 'published_email');

  const r3 = await processReadyCandidate(
    { opportunity: sampleOpp, channel: 'form' },
    { autoSendEnabled: true, inboxConfigured: true, enqueueEmail, publishPrivateReview }
  );
  assert.equal(r3.outcome, 'published_form');

  const r4 = await processReadyCandidate(
    { opportunity: sampleOpp, channel: 'email' },
    { autoSendEnabled: false, inboxConfigured: false, enqueueEmail, publishPrivateReview }
  );
  assert.equal(r4.outcome, 'skipped');
  assert.equal(r4.reason, 'inbox_not_configured');

  assert.deepEqual(calls, [
    ['enqueue', sampleOpp.id],
    ['publish', 'email', sampleOpp.id],
    ['publish', 'form', sampleOpp.id],
  ]);
});
