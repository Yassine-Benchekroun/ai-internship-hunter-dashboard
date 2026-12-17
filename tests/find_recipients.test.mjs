import test from 'node:test';
import assert from 'node:assert/strict';
import { applicationEmailsInText, applicationFormUrl, findApplicationContact, FORM_CONTACT } from '../supabase/functions/discover-opportunities/contact.mjs';
import { verifyJob, prepareMaterials } from '../supabase/functions/discover-opportunities/core.mjs';
import { planRecipientUpdates } from '../scripts/find-recipients.mjs';

const settings = { opportunity_types: ['internship', 'research'], target_countries: ['Morocco', 'United States'] };

test('addresses published for applications are used', () => {
  assert.deepEqual(applicationEmailsInText('Merci d\'envoyer votre CV et lettre de motivation à rh.stages@acme.ma avant le 15 janvier.'), ['rh.stages@acme.ma']);
  assert.deepEqual(applicationEmailsInText('To apply, send your resume to Internships@Lab.edu.'), ['internships@lab.edu']);
  assert.deepEqual(applicationEmailsInText('Bewerbung bitte an jobs@firma.de'), ['jobs@firma.de']);
});

test('addresses published for other purposes are never used', () => {
  // These are the only addresses in the current saved postings.
  assert.deepEqual(applicationEmailsInText('If you feel you need a reasonable accommodation pursuant to the ADA, you are encouraged to contact us at recruiting@allenai.org. Benefits: medical.'), []);
  assert.deepEqual(applicationEmailsInText('Applicants who need accommodations during the application process can email accommodations@scale.com.'), []);
  assert.deepEqual(applicationEmailsInText('Pour exercer vos droits sur vos données personnelles, écrivez à donnees-personnelles.gsc.morocco@sgcib.com. Postulez en ligne.'), []);
  assert.deepEqual(applicationEmailsInText('Questions about your application? Write to no-reply@company.io.'), []);
  assert.deepEqual(applicationEmailsInText('Our team at hello@startup.io builds robots.'), [], 'no application wording, no address');
});

test('postings without an address point to the online form', () => {
  assert.equal(applicationFormUrl('https://jobs.lever.co/zoox/0b5e7d1c-1111-2222-3333-444455556666'), 'https://jobs.lever.co/zoox/0b5e7d1c-1111-2222-3333-444455556666/apply');
  assert.equal(applicationFormUrl('https://jobs.ashbyhq.com/doctolib/abc'), 'https://jobs.ashbyhq.com/doctolib/abc/application');
  assert.equal(applicationFormUrl('https://job-boards.greenhouse.io/celonis/jobs/123'), 'https://job-boards.greenhouse.io/celonis/jobs/123');
  assert.equal(applicationFormUrl('http://insecure.example/jobs/1'), null);
  const found = findApplicationContact({ description: 'Machine learning internship. Apply online.', sourceUrl: 'https://jobs.lever.co/acme/x' });
  assert.deepEqual([found.application_channel, found.verified_recipient, found.contact], ['form', null, FORM_CONTACT]);
});

test('structured application contacts win; accommodation contact points do not', () => {
  const structured = findApplicationContact({ applicationContact: { '@type': 'ContactPoint', email: 'hiring@lab.org' }, description: '', sourceUrl: 'https://lab.org/j/1' });
  assert.equal(structured.verified_recipient, 'hiring@lab.org');
  assert.equal(structured.recipient_evidence, 'structured_application_contact');
  const accommodation = findApplicationContact({ applicationContact: { '@type': 'ContactPoint', email: 'help@lab.org', contactType: 'Disability accommodations' }, description: '', sourceUrl: 'https://lab.org/j/1' });
  assert.equal(accommodation.application_channel, 'form');
});

test('discovery stores the address or the form flag, and the draft uses only a real address', () => {
  const job = { '@type': 'JobPosting', title: 'Stage PFE Machine Learning', hiringOrganization: { name: 'Acme Maroc' },
    description: '<p>Stage en intelligence artificielle.</p><p>Envoyez votre CV à <a href="mailto:stages@acme.ma">nous</a>.</p>',
    jobLocation: { address: { addressLocality: 'Rabat', addressCountry: 'MA' } } };
  const withEmail = verifyJob(job, 'https://acme.ma/jobs/1', settings).opportunity;
  assert.equal(withEmail.verified_recipient, 'stages@acme.ma');
  assert.equal(withEmail.contact, 'stages@acme.ma');
  assert.equal(withEmail.application_channel, 'email');
  const formOnly = verifyJob({ ...job, description: '<p>Stage en intelligence artificielle. Postulez en ligne.</p>' }, 'https://acme.ma/jobs/1', settings).opportunity;
  assert.equal(formOnly.verified_recipient, null);
  assert.equal(formOnly.contact, FORM_CONTACT);
  assert.equal(formOnly.application_url, 'https://acme.ma/jobs/1');
  const materials = prepareMaterials({ ...formOnly, projects: [], verified_skills: [] }, [], { content: 'CV' }, {});
  assert.equal(materials.email.recipient, null);
});

test('backfill fills placeholders, keeps typed addresses, and never touches anything else', () => {
  const opportunities = [
    { id: 'a', contact: 'Contact not listed', description: 'Send your CV to jobs@acme.ma.', source_url: 'https://acme.ma/j/1' },
    { id: 'b', contact: 'Contact not listed', description: 'Apply online. Accommodations: accommodations@big.com', source_url: 'https://jobs.lever.co/big/1' },
    { id: 'c', contact: 'Contact not listed', description: 'Apply online.', source_url: 'https://jobs.lever.co/big/2' },
  ];
  const drafts = [
    { id: 'da', opportunity_id: 'a', recipient: 'Contact not listed' },
    { id: 'db', opportunity_id: 'b', recipient: 'Contact not listed' },
    { id: 'dc', opportunity_id: 'c', recipient: 'me-typed@company.org' },
  ];
  const plan = planRecipientUpdates(opportunities, drafts);
  assert.deepEqual(plan.opportunityUpdates, [
    { id: 'a', contact: 'jobs@acme.ma' }, { id: 'b', contact: FORM_CONTACT }, { id: 'c', contact: FORM_CONTACT },
  ]);
  assert.deepEqual(plan.draftUpdates, [{ id: 'da', recipient: 'jobs@acme.ma' }, { id: 'db', recipient: null }]);
  assert.deepEqual(plan.counts, { postings: 3, email: 1, form: 2, drafts_updated: 2, drafts_kept: 1 });
});
