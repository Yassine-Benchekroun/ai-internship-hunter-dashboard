// Decides what goes into each field of an online application form.
// Pure functions only: no browser, no network, so they are unit-tested.
//
// Rules:
// - Only facts from your reviewed profile file and answers you saved go in.
//   Nothing is guessed or invented.
// - A field that already holds a value is never overwritten.
// - Demographic questions (gender, race, veteran, disability) are filled only
//   from an answer you saved yourself.
// - Anything else is left empty and highlighted for you.

// Sites whose terms forbid automated access. The filler never opens them.
export const BLOCKED_HOSTS = [
  'linkedin.com', 'indeed.com', 'indeed.fr', 'indeed.ma', 'glassdoor.com', 'glassdoor.fr', 'rekrute.com',
  'monster.com', 'monster.fr', 'ziprecruiter.com', 'stepstone.de', 'stepstone.fr', 'welcometothejungle.com',
  'emploi.ma', 'anapec.org', 'bayt.com', 'xing.com',
];

export function blockedHost(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  return BLOCKED_HOSTS.find(blocked => host === blocked || host.endsWith(`.${blocked}`)) ?? null;
}

// The ATS a page belongs to, for the summary and for small per-ATS steps.
export function detectAts(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return 'unknown'; }
  if (/(^|\.)greenhouse\.io$/.test(host)) return 'greenhouse';
  if (/(^|\.)lever\.co$/.test(host)) return 'lever';
  if (/(^|\.)ashbyhq\.com$/.test(host)) return 'ashby';
  if (/(^|\.)myworkdayjobs\.com$|(^|\.)workday\.com$/.test(host)) return 'workday';
  if (/(^|\.)smartrecruiters\.com$/.test(host)) return 'smartrecruiters';
  return 'other';
}

// Where to open a posting. Lever and Ashby keep the form on its own page.
export function formUrl(sourceUrl) {
  let url;
  try { url = new URL(sourceUrl); } catch { return null; }
  // Plain http only for a page on this computer (used for local testing).
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) return null;
  const path = url.pathname.replace(/\/$/, '');
  if (/^jobs(?:\.eu)?\.lever\.co$/i.test(url.hostname) && !/\/apply$/i.test(path)) return `${url.origin}${path}/apply`;
  if (url.hostname === 'jobs.ashbyhq.com' && !/\/application$/i.test(path)) return `${url.origin}${path}/application`;
  return url.href;
}

// A page that says the posting is gone.
export function looksClosed(url, text) {
  if (/[?&]error=true\b/.test(url)) return true;
  return /\b(?:this (?:job|position|posting) (?:is no longer|has been) (?:available|filled|closed)|no longer accepting applications|job (?:not found|is closed)|couldn't find anything here|cette offre n'est plus disponible|offre (?:expirée|pourvue))\b/i.test(String(text ?? '').slice(0, 20000));
}

// A human-verification page. The filler stops and never touches it.
export function looksLikeBotCheck({ frameUrls = [], text = '' }) {
  if (frameUrls.some(u => /recaptcha\/(?:api2|enterprise)\/bframe|hcaptcha\.com\/.*(?:challenge|frame=challenge)|challenges\.cloudflare\.com/i.test(u))) return true;
  return /\b(?:verify (?:that )?you are (?:a )?human|are you a robot|checking your browser|press (?:and|&) hold|vérifiez que vous êtes humain)\b/i.test(String(text).slice(0, 5000));
}

const norm = value => String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[*:]+/g, ' ').replace(/\s+/g, ' ').trim();

// Demographic and legal self-identification. Filled only from saved answers.
const SENSITIVE = /\b(?:gender|sex\b|pronoun|race|ethnic|hispanic|latino|veteran|disab|handicap|sexual orientation|transgender|religio|date of birth|birth ?date|age\b|nationality|citizenship|social security|ssn|passport|national id|salary|compensation|criminal|convicted)/;

// Label patterns, checked in order, mapped to a profile key. Each pattern
// must match the whole meaning of the label, so a question that only
// mentions a word ("Why do you want to work in Munich?") is not caught.
const RULES = [
  [/^(?:legal )?first name$|^given name$|^prenom$|^first$/, 'first_name'],
  [/^preferred (?:first )?name$|^nickname$/, 'preferred_name'],
  [/^(?:legal )?last name$|^surname$|^family name$|^nom(?: de famille)?$|^last$/, 'last_name'],
  [/^(?:full )?name$|^full legal name$|^nom complet$|^your name$/, 'full_name'],
  [/^(?:your )?e-?mail(?: address)?$|^adresse e-?mail$|^courriel$/, 'email'],
  [/^(?:mobile |cell |primary )?phone(?: number)?$|^telephone$|^mobile$|^numero de telephone$/, 'phone'],
  [/^linkedin(?: profile| url| profile url)?$/, 'linkedin'],
  [/^github(?: profile| url)?$/, 'github'],
  [/^(?:personal )?(?:website|portfolio)(?: url| link)?$|^other website$/, 'website'],
  [/^(?:current )?(?:city|location)(?: \(city\))?$|^ville$|^where are you (?:currently )?(?:located|based)\??$/, 'location'],
  [/^country(?: of residence)?$|^pays$/, 'country'],
  [/^(?:school|university|college|institution)(?: name)?$|^universite$|^ecole$/, 'school'],
  [/^degree(?: type)?$|^diplome$/, 'degree'],
  [/^(?:discipline|major|field of study|area of study)$/, 'discipline'],
  [/^(?:expected )?graduation (?:date|year)$|^end date year$/, 'graduation'],
  [/^(?:current )?(?:company|employer)$/, 'current_company'],
  [/^(?:earliest (?:possible )?start(?:ing)? date|when (?:is your earliest possible starting date|can you start)\??|start date|availability)$/, 'start_date'],
];

export function profileValue(profile, key) {
  if (key === 'full_name') return [profile.first_name, profile.last_name].filter(Boolean).join(' ') || null;
  if (key === 'location') return profile.location || [profile.city, profile.country].filter(Boolean).join(', ') || null;
  if (key === 'preferred_name') return profile.preferred_name || null;
  const value = profile[key];
  return value == null || value === '' ? null : String(value);
}

// A saved answer whose "match" text appears in the label. Longest match wins,
// so a specific answer beats a general one.
export function savedAnswer(profile, label) {
  const text = norm(label);
  let best = null;
  for (const entry of profile.answers ?? []) {
    const match = norm(entry?.match);
    if (!match || entry?.answer == null || entry.answer === '') continue;
    if (text.includes(match) && (!best || match.length > norm(best.match).length)) best = entry;
  }
  return best ? String(best.answer) : null;
}

// field: { kind, label, inputType, accept }
// Returns { action: 'fill' | 'upload' | 'ask', value?, file?, reason? }
export function planField(field, profile, files = {}) {
  const label = norm(field.label);
  if (field.kind === 'file') {
    const which = /cover|motivation|lettre/.test(label) ? 'cover_letter' : /resume|cv\b|curriculum|lebenslauf/.test(label) || !label ? 'cv' : null;
    if (which && files[which]) return { action: 'upload', file: files[which], which };
    return { action: 'ask', reason: which ? `no_${which}_file` : 'unknown_file' };
  }
  if (field.inputType === 'password') return { action: 'ask', reason: 'password' };
  if (!label) return { action: 'ask', reason: 'no_label' };
  const saved = savedAnswer(profile, field.label);
  if (saved != null) return { action: 'fill', value: saved, source: 'saved_answer' };
  if (SENSITIVE.test(label)) return { action: 'ask', reason: 'sensitive' };
  const byType = field.inputType === 'email' ? 'email' : field.inputType === 'tel' ? 'phone' : null;
  const rule = RULES.find(([pattern]) => pattern.test(label));
  const key = rule?.[1] ?? byType;
  if (!key) return { action: 'ask', reason: 'unknown_question' };
  const value = profileValue(profile, key);
  return value ? { action: 'fill', value, source: key } : { action: 'ask', reason: `profile_missing_${key}` };
}

// The option of a select, radio group or dropdown that matches an answer.
// Exact text first, then an option starting with the answer, then one
// containing it as a whole word. Never a loose guess.
export function pickOption(options, answer) {
  const target = norm(answer);
  if (!target) return null;
  const list = options.map((text, index) => ({ index, text: norm(text) })).filter(o => o.text && !/^(?:select|choose|--|please select|selectionnez)/.test(o.text));
  const exact = list.find(o => o.text === target);
  if (exact) return exact.index;
  const starts = list.filter(o => o.text.startsWith(target));
  if (starts.length === 1) return starts[0].index;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`);
  const contains = list.filter(o => word.test(o.text));
  return contains.length === 1 ? contains[0].index : null;
}

// Starter profile from the plain-text master CV. Every value is a guess the
// owner must check: the filler refuses to run until "reviewed" is true.
export function draftProfile(masterText) {
  const text = String(masterText ?? '');
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const email = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/)?.[0] ?? '';
  const phone = text.match(/(?:\+?\d[\d ().-]{7,}\d)/)?.[0]?.trim() ?? '';
  const linkedin = text.match(/linkedin\.com\/in\/[A-Za-z0-9_-]+/i)?.[0] ?? '';
  const github = text.match(/github\.com\/\s*[A-Za-z0-9_-]+(?:\s[A-Za-z0-9_-]+)?/i)?.[0]?.replace(/\s+/g, '') ?? '';
  const nameLine = lines[0] && !/@|\d/.test(lines[0]) ? lines[0] : '';
  const words = nameLine.split(/\s+/).filter(Boolean).map(w => w[0] + w.slice(1).toLowerCase());
  const place = lines[1]?.split('|')[0]?.trim() ?? '';
  const [city = '', country = ''] = place.split(',').map(s => s.trim());
  return {
    reviewed: false,
    first_name: words.at(-1) ?? '', last_name: words.slice(0, -1).join(' '), preferred_name: '',
    email, phone, city, country, location: '',
    linkedin: linkedin ? `https://www.${linkedin}` : '', github: github ? `https://${github}` : '', website: '',
    school: '', degree: '', discipline: '', graduation: '', current_company: '', start_date: '',
    default_cv_path: '',
    answers: [
      { match: 'how did you hear', answer: '' },
      { match: 'require sponsorship', answer: '' },
      { match: 'authorized to work', answer: '' },
      { match: 'willing to relocate', answer: '' },
    ],
  };
}
