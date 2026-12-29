import test from 'node:test';
import assert from 'node:assert/strict';
import { pageText, worthReading, allowedPageUrl, postingFromExtraction, EXTRACTION_SCHEMA, DEFAULT_QUERIES } from '../scripts/find-email-postings.mjs';
import { verifyJob } from '../supabase/functions/discover-opportunities/core.mjs';

const settings = { opportunity_types: ['internship', 'research'], target_countries: ['Morocco', 'France'] };
const html = `<html><body><nav>Accueil</nav><h1>Stage PFE - Ingénieur Intelligence Artificielle</h1>
<p>Acme Analytics, basée à Rabat (Maroc), recherche un stagiaire PFE en machine learning et vision par ordinateur.</p>
<ul><li>Python, PyTorch, OpenCV</li></ul>
<p>Merci d'envoyer votre CV et lettre de motivation à <a href="mailto:stages@acme-analytics.ma">notre équipe RH</a> avant le 31/01/2027.</p>
<p>Données personnelles : dpo@acme-analytics.ma</p></body></html>`;
const url = 'https://acme-analytics.ma/carrieres/stage-pfe-ia';
const answer = { is_opportunity: true, title: 'Stage PFE - Ingénieur Intelligence Artificielle', organization: 'Acme Analytics',
  country: 'Maroc', city: 'Rabat', deadline: '2027-01-31', skills: ['Python', 'PyTorch', 'OpenCV', 'Kubernetes'] };

test('pages are read as text with mailto addresses kept', () => {
  const text = pageText(html);
  assert.match(text, /stages@acme-analytics\.ma/);
  assert.equal(worthReading(text), true);
  assert.equal(worthReading(pageText(html.replace(/mailto:stages@acme-analytics\.ma/, '#'))), false, 'no application address, no model run');
  assert.equal(worthReading('Stage PFE en marketing. Envoyez votre CV à rh@acme.ma. '.repeat(10)), false, 'not an AI posting');
});

test('only public web pages outside job boards are read', () => {
  assert.equal(allowedPageUrl('https://acme-analytics.ma/carrieres/stage?utm_source=x'), 'https://acme-analytics.ma/carrieres/stage');
  for (const bad of ['http://acme.ma/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://www.linkedin.com/jobs/1', 'https://www.dreamjob.ma/stage/x', 'https://jobs.lever.co/a/b', 'https://lab.fr/offre.pdf']) {
    assert.equal(allowedPageUrl(bad), null, bad);
  }
});

test('a page becomes a posting with the address read from the page, never from the model', () => {
  const text = pageText(html);
  const { job } = postingFromExtraction(answer, text, url);
  assert.equal(job.skills, 'Python, PyTorch, OpenCV', 'skills not on the page are dropped');
  assert.deepEqual(job.jobLocation.address, { addressCountry: 'Morocco', addressLocality: 'Rabat' });
  const { opportunity } = verifyJob(job, url, settings, new Date('2026-12-17'));
  assert.equal(opportunity.verified_recipient, 'stages@acme-analytics.ma');
  assert.equal(opportunity.application_channel, 'email');
  assert.equal(opportunity.organization, 'Acme Analytics');
  assert.equal(opportunity.country, 'Morocco');
  assert.equal(opportunity.deadline, '2027-01-31');
  assert.ok(!('email' in EXTRACTION_SCHEMA.properties) && !('contact_email' in EXTRACTION_SCHEMA.properties), 'the model is never asked for an address');
});

test('answers that are not backed by the page are rejected', () => {
  const text = pageText(html);
  assert.equal(postingFromExtraction({ ...answer, is_opportunity: false }, text, url).rejected, 'not_an_opportunity');
  assert.equal(postingFromExtraction({ ...answer, organization: 'Google' }, text, url).rejected, 'organization_not_on_page');
  assert.equal(postingFromExtraction({ ...answer, country: 'Germany' }, text, url).rejected, 'country_not_on_page');
  assert.equal(postingFromExtraction({ ...answer, country: null }, text, url).rejected, 'country_not_on_page');
  assert.equal(postingFromExtraction({ ...answer, title: 'Senior Data Scientist' }, text, url).rejected, 'not_an_internship');
  const expired = postingFromExtraction({ ...answer, deadline: '2026-01-31' }, text, url).job;
  assert.equal(verifyJob(expired, url, settings, new Date('2026-12-17')).rejected, 'expired');
});

test('default searches stay within the search API query length', () => {
  assert.ok(DEFAULT_QUERIES.length >= 10 && DEFAULT_QUERIES.every(q => q.length <= 300));
});

test('deterministic deadline fallback recovers deadline when model returns null', () => {
  const text = pageText(html);
  const { job } = postingFromExtraction({ ...answer, deadline: null }, text, url);
  assert.equal(job.validThrough, '2027-01-31');
  const { opportunity } = verifyJob(job, url, settings, new Date('2026-12-17'));
  assert.equal(opportunity.deadline, '2027-01-31');
});
