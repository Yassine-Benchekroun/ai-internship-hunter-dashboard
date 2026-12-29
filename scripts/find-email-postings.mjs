// Finds internship postings that ask for applications by email. Runs in
// GitHub Actions (.github/workflows/email-postings.yml).
//
// Job boards only take applications through their own forms. Postings that
// say "send your CV to rh@..." are usually plain pages (company sites, lab
// pages, announcements) without structured job data, so regular discovery
// skips them. This worker:
//
//   1. collect: searches for such pages (Tavily web search) and/or reads the pages
//      listed in EMAIL_SOURCE_URLS, and keeps only pages whose text publishes
//      an address for applications (the same finder discovery uses);
//   2. extract: an open model (Ollama) reads each kept page into fields
//      (title, organization, country, deadline, skills);
//   3. saves the posting through the same checks as discovery.
//
// Safety rules:
// - The address is never taken from the model. It is the one the finder reads
//   word for word on the page; the model's answer cannot add or change it.
// - The organization and country must also appear on the page.
// - Nothing is sent or scheduled. Each saved posting gets a draft to review.
// - Logs are public: only counts and error codes are printed.
import { writeFile, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { portfolioText } from '../supabase/functions/sync-profile/core.mjs';
import { canonicalUrl, countryName, isInternshipTitle, extractDeadlineFromText, matchesInternshipRules, verifyJob, scoreOpportunity, prepareMaterials, contentKey } from '../supabase/functions/discover-opportunities/core.mjs';
import { applicationEmailsInText } from '../supabase/functions/discover-opportunities/contact.mjs';
import { supabaseHeaders } from './send-due-emails.mjs';
import { askModel } from './tailor-cvs.mjs';

const env = process.env;
const SOURCE_NAME = 'email_postings';
const CANDIDATES_FILE = env.EMAIL_CANDIDATES_FILE || '/tmp/email-postings-candidates.json';
const MAX_PAGES = 120;
const MAX_CANDIDATES = Math.min(Math.max(Number(env.EMAIL_MAX_CANDIDATES || 25), 1), 60);
const MAX_QUERIES = Math.min(Math.max(Number(env.EMAIL_MAX_QUERIES || 12), 0), 16);
const MODEL = env.EXTRACT_MODEL || 'qwen3:4b-instruct-2507-q4_K_M';

// Searches for pages that ask for a CV by email. One Tavily request each,
// counted against the same monthly search budget as discovery.
export const PFA_QUERIES = [
  '"stage PFA" "intelligence artificielle" "envoyer votre CV" Maroc',
  '"stage PFA" ("data science" OR "machine learning") "CV" Casablanca OR Rabat',
  '"stage d\'été" ("intelligence artificielle" OR "deep learning" OR "computer vision") candidature email Maroc',
  '"stage" ("2 mois" OR "3 mois") ("intelligence artificielle" OR "machine learning" OR "data science") "CV" Maroc',
  '"stage" ("2 mois" OR "3 mois") ("intelligence artificielle" OR "computer vision") France "envoyer CV"',
  '"stage" ("intelligence artificielle" OR "computer vision") Inria OR CNRS ("2 mois" OR "3 mois" OR "été") email',
  '"summer internship" ("machine learning" OR "computer vision" OR "AI") "send your CV" laboratory',
  '"AI internship" OR "ML internship" ("2 months" OR "3 months" OR "summer") "send your CV" Europe OR France OR Germany',
  '"machine learning intern" OR "computer vision intern" ("summer" OR "10 weeks" OR "12 weeks") "send your resume" lab',
  '"Praktikum" ("Machine Learning" OR "Künstliche Intelligenz") ("2 Monate" OR "3 Monate") "Bewerbung" email',
  '"summer research internship" ("AI" OR "machine learning") "send your CV" ("UAE" OR "Dubai" OR "KAUST" OR "Saudi")',
  '"prácticas" ("inteligencia artificial" OR "machine learning") ("2 meses" OR "3 meses" OR "verano") "enviar CV" España',
];

export const PFE_QUERIES = [
  '"stage PFE" "intelligence artificielle" "envoyer votre CV" Maroc',
  '"stage PFE" ("data science" OR "machine learning") "CV à" Casablanca OR Rabat',
  '"stage de fin d\'études" ("deep learning" OR "computer vision") candidature email Maroc',
  '"stage PFE" "vision par ordinateur" OR "NLP" "envoyez votre CV" Maroc',
  '"stage M2" ("apprentissage profond" OR "machine learning") laboratoire "envoyer CV"',
  '"stage" ("intelligence artificielle" OR "computer vision") Inria OR CNRS "CV" email',
  '"research internship" ("machine learning" OR "computer vision") "send your CV" laboratory',
  '"AI internship" OR "ML internship" "send your CV" OR "email your CV" Europe OR France OR Germany',
  '"machine learning intern" OR "computer vision intern" "send your resume" university lab',
  '"Praktikum" ("Machine Learning" OR "Künstliche Intelligenz" OR "Computer Vision") "Bewerbung" email',
  '"research internship" ("AI" OR "machine learning") "send your CV" ("UAE" OR "Dubai" OR "KAUST" OR "Saudi")',
  '"prácticas" ("inteligencia artificial" OR "machine learning") "enviar CV" España',
];

export const DEFAULT_QUERIES = PFA_QUERIES;

export function buildEmailSearchQueries(settings) {
  const includePfa = settings?.include_pfa !== false;
  const includePfe = settings?.include_pfe === true;
  if (includePfa && !includePfe) return PFA_QUERIES;
  if (includePfe && !includePfa) return PFE_QUERIES;
  // Both enabled or both off: interleave PFA and PFE queries up to MAX_QUERIES.
  const merged = [];
  for (let i = 0; i < Math.max(PFA_QUERIES.length, PFE_QUERIES.length); i++) {
    if (PFA_QUERIES[i]) merged.push(PFA_QUERIES[i]);
    if (PFE_QUERIES[i]) merged.push(PFE_QUERIES[i]);
  }
  return merged;
}

// Hosts whose pages never publish an application address (applications go
// through the site itself) or that need a sign-in or a bot check.
const SKIP_HOSTS = /(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|workable\.com|myworkdayjobs\.com|linkedin\.com|indeed\.com|glassdoor\.[a-z.]+|welcometothejungle\.com|jobteaser\.com|rekrute\.com|emploi\.ma|dreamjob\.ma|jobsquare\.ma|facebook\.com|instagram\.com|x\.com|twitter\.com|youtube\.com|tiktok\.com)$/i;
const AI_TOPIC = /\b(?:intelligence artificielle|artificial intelligence|machine learning|apprentissage (?:automatique|profond)|deep learning|computer vision|vision par ordinateur|data science|science des données|NLP|traitement (?:automatique )?du langage|LLMs?|IA|AI|ML)\b/i;

// Country names as a page may write them, for the countries the app targets.
const COUNTRY_WORDS = {
  Morocco: /\b(?:maroc|morocco|casablanca|rabat|marrakech|tanger|tangier|f[eè]s|agadir|k[eé]nitra|mekn[eè]s|oujda|t[eé]touan|ben ?guerir|el jadida|mohammedia|sal[eé])\b|المغرب/i,
  France: /\b(?:france|paris|lyon|toulouse|grenoble|marseille|lille|bordeaux|nantes|rennes|sophia antipolis|saclay|montpellier|strasbourg|nice)\b/i,
  Germany: /\b(?:germany|deutschland|allemagne|berlin|munich|münchen|hamburg|stuttgart|frankfurt|cologne|köln|darmstadt|karlsruhe)\b/i,
  Spain: /\b(?:spain|españa|espagne|madrid|barcelona|valencia|sevilla|seville|bilbao)\b/i,
  'United States': /\b(?:united states|usa|u\.s\.a?\.|états-unis)\b/i,
  'United Arab Emirates': /\b(?:united arab emirates|uae|émirats arabes unis|dubai|abu dhabi)\b/i,
  'Saudi Arabia': /\b(?:saudi arabia|arabie saoudite|riyadh|jeddah|thuwal|kaust)\b/i,
  China: /\b(?:china|chine|beijing|shanghai|shenzhen|hangzhou)\b|中国/i,
  Japan: /\b(?:japan|japon|tokyo|osaka|kyoto)\b|日本/i,
};

export const EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    is_opportunity: { type: 'boolean' },
    title: { type: ['string', 'null'] },
    organization: { type: ['string', 'null'] },
    country: { type: ['string', 'null'] },
    city: { type: ['string', 'null'] },
    deadline: { type: ['string', 'null'] },
    skills: { type: 'array', items: { type: 'string' } },
  },
  required: ['is_opportunity', 'title', 'organization', 'country', 'city', 'deadline', 'skills'],
};
const SYSTEM = 'You extract internship and research opportunities from web pages. Reply with JSON only. ' +
  'Use null for anything the page does not state. Never invent facts. Copy the job title and the organization name as written on the page. ' +
  'deadline is the application deadline as YYYY-MM-DD, or null. is_opportunity is false for news, lists of many offers, expired offers and non-internship jobs.';

// Page text with mailto links kept as plain addresses.
export function pageText(html) {
  const body = String(html).replace(/<a\b[^>]*href=["']mailto:([^"'?]+)[^>]*>/gi, ' $1 ');
  return portfolioText(body).replace(/# END SECTION/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

// Cheap checks before the model reads a page.
export function worthReading(text, settings = null) {
  if (text.length < 200 || !AI_TOPIC.test(text) || !isInternshipTitle(text)) return false;
  if (settings && !matchesInternshipRules('', text, settings).ok) return false;
  return applicationEmailsInText(text).length > 0;
}

export function allowedPageUrl(value) {
  const url = canonicalUrl(value);
  if (!url) return null;
  const host = new URL(url).hostname;
  if (isIP(host) || host === 'localhost' || host.endsWith('.local') || !host.includes('.') || SKIP_HOSTS.test(host)) return null;
  if (/\.(?:pdf|docx?|pptx?|xlsx?|zip|jpe?g|png)$/i.test(new URL(url).pathname)) return null;
  return url;
}

const clip = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const fold = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const onPage = (text, value) => value.length >= 2 && fold(text).includes(fold(value));

// Turns the model's answer into a schema.org JobPosting that discovery's own
// checks (verifyJob) then accept or reject. Returns { job } or { rejected }.
export function postingFromExtraction(answer, text, url) {
  if (!answer || answer.is_opportunity !== true) return { rejected: 'not_an_opportunity' };
  const title = clip(answer.title, 250);
  const organization = clip(answer.organization, 250);
  if (!title || !isInternshipTitle(title)) return { rejected: 'not_an_internship' };
  if (!organization || !onPage(text, organization)) return { rejected: 'organization_not_on_page' };
  const stated = clip(answer.country, 80);
  const country = stated && Object.keys(COUNTRY_WORDS).find(name => name === countryName(stated) || COUNTRY_WORDS[name].test(stated));
  if (!country || !COUNTRY_WORDS[country].test(text)) return { rejected: 'country_not_on_page' };
  const city = clip(answer.city, 160);
  const modelDeadline = /^\d{4}-\d{2}-\d{2}$/.test(answer.deadline ?? '') && Number.isFinite(Date.parse(answer.deadline)) ? answer.deadline : undefined;
  const deadline = modelDeadline ?? extractDeadlineFromText(text) ?? undefined;
  const skills = Array.isArray(answer.skills) ? answer.skills.map(skill => clip(skill, 60)).filter(skill => skill && onPage(text, skill)).slice(0, 25) : [];
  return { job: {
    '@type': 'JobPosting', title, hiringOrganization: { name: organization }, url,
    // The page text itself: the address finder and every later check read it, not the model.
    description: text.slice(0, 12000),
    jobLocation: { address: { addressCountry: country, ...(city && onPage(text, city) ? { addressLocality: city } : {}) } },
    ...(deadline ? { validThrough: deadline } : {}),
    ...(skills.length ? { skills: skills.join(', ') } : {}),
  } };
}

// ---------------------------------------------------------------- I/O

async function readPage(url, { fetchImpl = fetch, maxBytes = 1500000, timeoutMs = 15000 } = {}) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; internship-finder/1.0)', Accept: 'text/html' } });
    if (response.status >= 300 && response.status < 400) {
      const next = allowedPageUrl(new URL(response.headers.get('location') ?? '', current).href);
      if (!next) throw new Error('redirect_not_allowed');
      current = next; continue;
    }
    if (!response.ok) throw new Error('page_http_error');
    if (!/text\/html|application\/xhtml/i.test(response.headers.get('content-type') ?? '')) throw new Error('page_not_html');
    const body = await response.text();
    if (body.length > maxBytes) throw new Error('page_too_large');
    return { url: current, html: body };
  }
  throw new Error('too_many_redirects');
}

function rest(base, key) {
  return async (path, init = {}) => {
    const response = await fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...supabaseHeaders(key), ...(init.headers ?? {}) } });
    if (!response.ok) throw new Error(`supabase_${response.status}`);
    return response.status === 204 ? null : response.json();
  };
}

function config() {
  const base = (env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
  const userId = (env.SCHEDULE_OWNER_USER_ID || '').trim();
  if (!base || !key) throw new Error('missing_supabase_configuration');
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error('missing_owner_user_id');
  return { db: rest(base, key), userId };
}

// Tavily web search (free plan: 1,000 searches a month, no card). Only the
// result URLs are used; every page is then read and checked itself.
async function search(query, key) {
  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, max_results: 20, search_depth: 'basic', time_range: 'year' }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('search_provider_request_failed');
  const data = await response.json();
  return Array.isArray(data.results) ? data.results.map(item => item?.url) : [];
}

// Phase 1, no model: find pages that publish an application address.
async function collect() {
  const { db, userId } = config();
  const counts = { searches: 0, pages: 0, read: 0, candidates: 0, already_saved: 0 };
  const errors = new Set();
  const saved = new Set((await db(`opportunity_records?select=source_url&user_id=eq.${userId}&limit=5000`)).map(row => canonicalUrl(row.source_url)));
  let settings = null;
  try { settings = await db('rpc/automation_read_settings', { method: 'POST', body: JSON.stringify({ p_user_id: userId }) }); } catch { /* default */ }
  const urls = new Set();
  for (const line of (env.EMAIL_SOURCE_URLS || '').split(/[\s,]+/)) { const url = allowedPageUrl(line); if (url) urls.add(url); }
  const searchKey = env.TAVILY_API_KEY || '';
  const queries = (env.EMAIL_SEARCH_QUERIES ? env.EMAIL_SEARCH_QUERIES.split('\n') : buildEmailSearchQueries(settings)).map(q => q.trim()).filter(q => q && q.length <= 300).slice(0, MAX_QUERIES);
  if (searchKey) {
    for (const query of queries) {
      try {
        const budget = await db('rpc/automation_reserve_discovery_search_request', { method: 'POST', body: JSON.stringify({ p_user_id: userId, p_requested_at: new Date().toISOString() }) });
        if (!budget?.allowed) { errors.add('search_request_budget_exhausted'); break; }
        counts.searches++;
        for (const raw of await search(query, searchKey)) { const url = allowedPageUrl(raw); if (url && urls.size < MAX_PAGES) urls.add(url); }
      } catch (error) { errors.add(/^[a-z_0-9]+$/.test(error.message) ? error.message : 'search_failed'); }
    }
  } else if (!urls.size) errors.add('search_provider_not_configured');
  counts.pages = urls.size;
  const candidates = [];
  const list = [...urls].filter(url => { if (saved.has(url)) { counts.already_saved++; return false; } return true; });
  for (let i = 0; i < list.length && candidates.length < MAX_CANDIDATES; i += 6) {
    const pages = await Promise.allSettled(list.slice(i, i + 6).map(url => readPage(url)));
    for (const page of pages) {
      if (page.status !== 'fulfilled') { errors.add('page_read_failed'); continue; }
      counts.read++;
      const text = pageText(page.value.html);
      if (saved.has(page.value.url) || !worthReading(text, settings)) continue;
      candidates.push({ url: page.value.url, text: text.slice(0, 20000) });
    }
  }
  counts.candidates = Math.min(candidates.length, MAX_CANDIDATES);
  await writeFile(CANDIDATES_FILE, JSON.stringify(candidates.slice(0, MAX_CANDIDATES)));
  if (env.GITHUB_OUTPUT) await writeFile(env.GITHUB_OUTPUT, `candidates=${counts.candidates}\n`, { flag: 'a' });
  console.log(`Email postings (collect): ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}${errors.size ? ` errors=${[...errors].join(',')}` : ''}`);
}

// Phase 2: the model reads each kept page; checks decide what is saved.
async function extract() {
  const { db, userId } = config();
  const candidates = JSON.parse(await readFile(CANDIDATES_FILE, 'utf8').catch(() => '[]'));
  const counts = { candidates: candidates.length, saved: 0, drafts: 0, rejected: 0 };
  const rejected = new Map(); const errors = new Set();
  if (!candidates.length) { console.log('Email postings (extract): candidates=0'); return; }
  const call = (fn, args) => db(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
  const settings = await call('automation_read_settings', { p_user_id: userId });
  const facts = await db(`profile_facts?select=id,category,name,description,verification_status&user_id=eq.${userId}&verification_status=eq.verified&limit=2000`);
  const [master] = await db(`master_cv_versions?select=id,revision,content&user_id=eq.${userId}&is_current=eq.true&limit=1`);
  const reject = code => { counts.rejected++; rejected.set(code, (rejected.get(code) ?? 0) + 1); };
  for (const candidate of candidates) {
    let answer;
    try {
      answer = await askModel([{ role: 'system', content: SYSTEM }, { role: 'user', content: candidate.text.slice(0, 12000) }], EXTRACTION_SCHEMA, { model: MODEL, timeoutMs: 6 * 60 * 1000 });
    } catch (error) { errors.add(error?.code || 'model_failed'); continue; }
    const built = postingFromExtraction(answer, candidate.text, candidate.url);
    if (built.rejected) { reject(built.rejected); continue; }
    const verified = verifyJob(built.job, candidate.url, settings);
    if (verified.rejected) { reject(verified.rejected); continue; }
    const opportunity = verified.opportunity;
    if (opportunity.application_channel !== 'email') { reject('no_application_address'); continue; }
    const record = { ...opportunity, ...scoreOpportunity(opportunity, facts, master?.content ?? ''), source_is_single_posting: true,
      domain_relevance_reason: 'AI/ML internship posting that asks for applications by email; fields read from the page.' };
    try {
      const ingested = await call('automation_ingest_opportunities', { p_payload: { user_id: userId, source_name: SOURCE_NAME, opportunities: [record] } });
      if (ingested?.accepted_count !== 1) { reject('ingestion_rejected'); continue; }
      counts.saved++;
      const opportunityId = ingested.accepted[0].opportunity_id;
      // Without a Master CV only the email draft is made; CV Studio makes the CV.
      const materials = master?.content?.trim() ? prepareMaterials(record, facts, master, settings)
        : { cv: null, email: prepareMaterials(record, facts, { content: 'unused' }, settings).email };
      const prepared = await call('automation_prepare_artifacts', { p_user_id: userId, p_opportunity_id: opportunityId,
        p_cv: materials.cv, p_email: materials.email, p_content_key: await contentKey(materials) });
      counts.drafts += prepared?.email_created ? 1 : 0;
    } catch { errors.add('save_failed'); }
  }
  const why = [...rejected].map(([k, v]) => `${k}:${v}`).join(',');
  console.log(`Email postings (extract): ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}${why ? ` rejected_because=${why}` : ''}${errors.size ? ` errors=${[...errors].join(',')}` : ''}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (process.argv.includes('--collect') ? collect() : extract()).catch((error) => {
    console.error(`Email postings run failed: ${/^[a-z0-9_]+$/.test(error.message) ? error.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
