import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  extractDurationMonths,
  classifyInternshipTrack,
  matchesInternshipRules,
  adaptSearchQueryForTrack,
  verifyJob,
} from '../supabase/functions/discover-opportunities/core.mjs';
import { buildEmailSearchQueries, worthReading, PFA_QUERIES, PFE_QUERIES } from '../scripts/find-email-postings.mjs';

const baseSettings = {
  target_countries: ['Morocco', 'France', 'United States', 'Germany'],
  opportunity_types: ['internship', 'research'],
  include_pfa: true,
  include_pfe: false,
  duration_min_months: 2,
  duration_max_months: 3,
};

const makeJob = (title, description, country = 'Morocco') => ({
  '@type': 'JobPosting',
  title,
  description,
  hiringOrganization: { name: 'Vision Lab' },
  jobLocation: { address: { addressCountry: country, addressLocality: 'Rabat' } },
});

test('extractDurationMonths parses multilingual month ranges, week ranges, min/max cues, and ignores experience years', () => {
  assert.deepEqual(extractDurationMonths('Duration: 2 to 3 months full-time internship'), { min: 2, max: 3, inferred: false });
  assert.deepEqual(extractDurationMonths('Stage PFA de 2 à 3 mois en IA'), { min: 2, max: 3, inferred: false });
  assert.deepEqual(extractDurationMonths('Stage PFE d\'une durée de 6 mois'), { min: 6, max: 6, inferred: false });
  assert.deepEqual(extractDurationMonths('4-6 Monate Praktikum im Bereich KI'), { min: 4, max: 6, inferred: false });
  assert.deepEqual(extractDurationMonths('Join us for a 10-12 weeks summer internship'), { min: 2.3, max: 2.8, inferred: false });
  assert.deepEqual(extractDurationMonths('Minimum 6 months availability required'), { min: 6, max: 24, inferred: false });
  assert.deepEqual(extractDurationMonths('Summer 2027 AI Research Internship'), { min: 2, max: 3, inferred: true });
  assert.equal(extractDurationMonths('Requires 2 years of experience and 6 months of work experience in Python.'), null);
});

test('matchesInternshipRules enforces PFA-only (2-3 months), PFE-only (4-6 months), both, and both-off', () => {
  // PFA-only 2-3 months: keeps PFA / summer / 2-3m / 10-12 weeks; rejects PFE / PhD / 6 months
  assert.equal(matchesInternshipRules('Stage PFA Intelligence Artificielle', 'Durée : 2 à 3 mois', baseSettings).ok, true);
  assert.equal(matchesInternshipRules('Summer 2027 ML Intern', '10-12 weeks computer vision internship', baseSettings).ok, true);
  assert.equal(matchesInternshipRules('Stage PFE Machine Learning', 'Projet de fin d\'études 6 mois', baseSettings).reason, 'track_not_configured');
  assert.equal(matchesInternshipRules('PhD Research Intern - Deep Learning', 'Doctoral internship in NLP', baseSettings).reason, 'track_not_configured');
  assert.equal(matchesInternshipRules('AI Research Intern', 'Duration: 6 months full-time internship in Paris', baseSettings).reason, 'duration_not_configured');
  assert.equal(matchesInternshipRules('ML Intern', 'Minimum 4 months internship starting January', baseSettings).reason, 'duration_not_configured');

  // PFE-only 4-6 months: keeps PFE / 6 months; rejects PFA / 2 months
  const pfeSettings = { ...baseSettings, include_pfa: false, include_pfe: true, duration_min_months: 4, duration_max_months: 6 };
  assert.equal(matchesInternshipRules('Stage PFE Machine Learning', 'Stage de fin d\'études de 6 mois', pfeSettings).ok, true);
  assert.equal(matchesInternshipRules('Stage PFA Computer Vision', 'Stage d\'été de 2 mois', pfeSettings).reason, 'track_not_configured');
  assert.equal(matchesInternshipRules('ML Intern', 'Duration: 2 months internship', pfeSettings).reason, 'duration_not_configured');

  // Both ON with custom 2-6 months
  const bothSettings = { ...baseSettings, include_pfa: true, include_pfe: true, duration_min_months: 2, duration_max_months: 6 };
  assert.equal(matchesInternshipRules('Stage PFA IA', 'Durée : 2 mois', bothSettings).ok, true);
  assert.equal(matchesInternshipRules('Stage PFE IA', 'Durée : 6 mois', bothSettings).ok, true);
  assert.equal(matchesInternshipRules('AI Intern', '1-year internship program', bothSettings).reason, 'duration_not_configured');

  // Both OFF: no track/duration filter applied
  const offSettings = { ...baseSettings, include_pfa: false, include_pfe: false };
  assert.equal(matchesInternshipRules('Stage PFE IA', 'Durée : 6 mois', offSettings).ok, true);
});

test('verifyJob rejects PFE and 6-month postings when PFA 2-3 months is active, and accepts PFA 2-3 months', () => {
  const pfaRes = verifyJob(
    makeJob('Stage PFA Deep Learning', 'Stage PFA de 2 à 3 mois en vision par ordinateur et PyTorch.'),
    'https://example.org/pfa-1',
    baseSettings
  );
  assert.ok(pfaRes.opportunity, 'PFA 2-3m accepted');

  const pfeRes = verifyJob(
    makeJob('Stage PFE Machine Learning', 'Stage de fin d\'études en machine learning de 6 mois.'),
    'https://example.org/pfe-1',
    baseSettings
  );
  assert.equal(pfeRes.rejected, 'track_not_configured');

  const longRes = verifyJob(
    makeJob('AI Research Intern', 'A 6-month internship building PyTorch computer vision models.', 'France'),
    'https://example.org/long-1',
    baseSettings
  );
  assert.equal(longRes.rejected, 'duration_not_configured');
});

test('search query adaptation and email-posting collector honor PFA vs PFE toggles', () => {
  const adaptedPfa = adaptSearchQueryForTrack('("stage PFE" OR "internship") "Maroc"', baseSettings);
  assert.match(adaptedPfa, /"stage PFA"/);
  assert.doesNotMatch(adaptedPfa, /"stage PFE"/);

  assert.deepEqual(buildEmailSearchQueries({ include_pfa: true, include_pfe: false }), PFA_QUERIES);
  assert.deepEqual(buildEmailSearchQueries({ include_pfa: false, include_pfe: true }), PFE_QUERIES);

  const pfePage = 'Offre de stage PFE en intelligence artificielle et machine learning au Maroc. Durée de 6 mois. Envoyer votre CV à rh@labo-ia.ma pour postuler dès maintenant à ce projet de fin d\'études complet en vision par ordinateur et deep learning.';
  const pfaPage = 'Offre de stage PFA en intelligence artificielle et machine learning au Maroc. Durée de 2 à 3 mois cet été. Envoyer votre CV à rh@labo-ia.ma pour rejoindre notre équipe en vision par ordinateur et deep learning.';
  assert.equal(worthReading(pfePage, baseSettings), false);
  assert.equal(worthReading(pfaPage, baseSettings), true);
});

test('dashboard UI exposes PFA/PFE toggle switches and conditional months box defaulting to PFA 2-3 months', async () => {
  const ui = await readFile('dist/phase2-ui.js', 'utf8');
  const bridge = await readFile('dist/opportunity-records-bridge.js', 'utf8');
  assert.match(ui, /id="phase2-toggle-pfa"/);
  assert.match(ui, /id="phase2-toggle-pfe"/);
  assert.match(ui, /state\.includePfa \|\| state\.includePfe[\s\S]*id="phase2-duration-box"/);
  assert.match(ui, /id="phase2-duration-min"/);
  assert.match(ui, /id="phase2-duration-max"/);
  assert.match(ui, /toggleInternshipTrack/);
  assert.match(ui, /saveInternshipDuration/);
  assert.match(bridge, /include_pfa/);
  assert.match(bridge, /include_pfe/);
  assert.match(bridge, /duration_min_months/);
  assert.match(bridge, /duration_max_months/);
});
