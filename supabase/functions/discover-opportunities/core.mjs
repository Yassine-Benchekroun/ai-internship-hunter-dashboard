// Deterministic evidence extraction. Web pages never provide worker instructions.
import { normalizeName, portfolioText } from '../sync-profile/core.mjs';
import { parseHTML } from 'linkedom/worker';
import { findApplicationContact } from './contact.mjs';

const text = (value, max = 12000) => typeof value === 'string' ? portfolioText(value).replace(/# END SECTION/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const list = value => Array.isArray(value) ? value : value == null ? [] : [value];
const countryNames = { US: 'United States', USA: 'United States', FR: 'France', DE: 'Germany', ES: 'Spain', AE: 'United Arab Emirates', SA: 'Saudi Arabia', CN: 'China', JP: 'Japan', MA: 'Morocco', MAR: 'Morocco', MAROC: 'Morocco', MOROCCO: 'Morocco', 'المغرب': 'Morocco' };
export const countryName = value => countryNames[text(value).toUpperCase()] ?? text(value);
export const isInternshipTitle = title => /\b(?:intern(?:ship)?|stages?|stagiaires?|pfe|projet de fin d['’]études?|praktikum|research assistant|research opportunity|visiting student)\b/i.test(title);

const DEADLINE_MONTHS = new Map([
  ['jan', 1], ['january', 1], ['janvier', 1], ['janv', 1], ['januar', 1], ['enero', 1],
  ['feb', 2], ['february', 2], ['fevrier', 2], ['fevr', 2], ['fev', 2], ['februar', 2], ['febrero', 2],
  ['mar', 3], ['march', 3], ['mars', 3], ['marz', 3], ['marzo', 3],
  ['apr', 4], ['april', 4], ['avril', 4], ['avr', 4], ['abril', 4],
  ['may', 5], ['mai', 5], ['mayo', 5],
  ['jun', 6], ['june', 6], ['juin', 6], ['juni', 6], ['junio', 6],
  ['jul', 7], ['july', 7], ['juillet', 7], ['juil', 7], ['juli', 7], ['julio', 7],
  ['aug', 8], ['august', 8], ['aout', 8], ['agosto', 8],
  ['sep', 9], ['sept', 9], ['september', 9], ['septembre', 9], ['septiembre', 9],
  ['oct', 10], ['october', 10], ['octobre', 10], ['oktober', 10], ['okt', 10], ['octubre', 10],
  ['nov', 11], ['november', 11], ['novembre', 11], ['noviembre', 11],
  ['dec', 12], ['december', 12], ['decembre', 12], ['dezember', 12], ['dez', 12], ['diciembre', 12],
]);
const DEADLINE_CUE = /\b(?:application\s+deadline|deadline|apply\s+(?:by|before)|closing\s+date|closes?\s+(?:on|by)|applications?\s+close(?:\s+on)?|submit\s+(?:your\s+application\s+)?(?:by|before)|date\s+limite(?:\s+de\s+candidature)?|avant\s+le|cl[oô]ture(?:\s+des\s+candidatures)?|bewerbungsfrist|fecha\s+l[ií]mite)\b/gi;
const SOFT_DEADLINE_CONTEXT = /\b(?:first\s+round|priority\s+(?:review|deadline|consideration)|early\s+(?:review|consideration|bird))\b/i;

function validIsoDate(year, month, day) {
  if (!Number.isInteger(year) || year < 2020 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDateInWindow(windowText) {
  const folded = windowText.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // 1. ISO YYYY-MM-DD
  let m = /\b(20\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/.exec(folded);
  if (m) return validIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  // 2. Named month: "January 8, 2027" / "Jan 8 2027"
  m = /\b([A-Za-z]{3,12})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,|\s+)\s*(20\d{2})\b/.exec(folded);
  if (m) {
    const month = DEADLINE_MONTHS.get(m[1].toLowerCase());
    if (month) return validIsoDate(Number(m[3]), month, Number(m[2]));
  }
  // 3. Day before month: "31st December 2026" / "20 fevrier 2027" / "15 de marzo de 2027"
  m = /\b(\d{1,2})(?:st|nd|rd|th|er)?\.?\s+(?:of\s+|de\s+)?([A-Za-z]{3,12})\.?\s+(?:de\s+)?(20\d{2})\b/.exec(folded);
  if (m) {
    const month = DEADLINE_MONTHS.get(m[2].toLowerCase());
    if (month) return validIsoDate(Number(m[3]), month, Number(m[1]));
  }
  // 4. European numeric DD/MM/YYYY or DD.MM.YYYY or DD-MM-YYYY
  m = /\b(0?[1-9]|[12]\d|3[01])[/.-](0?[1-9]|1[0-2])[/.-](20\d{2})\b/.exec(folded);
  if (m) return validIsoDate(Number(m[3]), Number(m[2]), Number(m[1]));
  return null;
}

// Extracts an explicit application deadline (YYYY-MM-DD) from posting prose when
// structured validThrough is absent. Past priority/first-round review dates are
// ignored so rolling postings are not falsely rejected as expired.
export function extractDeadlineFromText(rawText, now = new Date()) {
  const source = String(rawText ?? '');
  if (!source) return null;
  let match;
  DEADLINE_CUE.lastIndex = 0;
  let fallback = null;
  while ((match = DEADLINE_CUE.exec(source))) {
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 90);
    const clause = after.split(/[;\n]/)[0];
    const iso = parseDateInWindow(clause);
    if (!iso) continue;
    const isPast = new Date(`${iso}T23:59:59Z`) < now;
    const isSoft = SOFT_DEADLINE_CONTEXT.test(source.slice(Math.max(0, match.index - 40), match.index + match[0].length + 120));
    if (isSoft && isPast) continue;
    if (!isPast) return iso;
    if (!fallback) fallback = iso;
  }
  return fallback;
}

function postingAddress(address) {
  if (address.addressCountry != null || typeof address.streetAddress !== 'string') return address;
  // Some ATSs emit only a formatted city/country pair. Require a known
  // Moroccan city before treating MA as a country code, since US state codes
  // can also appear in this field.
  const pair = /^(Casablanca|Rabat|Ben Guerir|Benguerir|Marrakech|Tanger|F[eè]s|Agadir|Sal[eé]|T[eé]touan|Oujda)\s*,\s*(?:MA|MAR|Maroc|Morocco)$/i.exec(address.streetAddress.trim());
  return pair ? { ...address, addressCountry: 'Morocco', addressLocality: address.addressLocality ?? pair[1] } : address;
}
export function canonicalUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid|gclid)/i.test(key)) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.href.replace(/\/$/, '');
  } catch { return null; }
}
export function jsonLdJobs(html) {
  const jobs = [];
  // Parsing a full page is the costliest step of a run, and most search
  // results are not postings. JSON-LD and microdata both name the type.
  if (!String(html).includes('JobPosting')) return jobs;
  const { document } = parseHTML(String(html));
  const visit = value => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    if (list(value['@type']).includes('JobPosting')) jobs.push(value);
    if (value['@graph']) visit(value['@graph']);
    if (value.itemListElement) for (const item of list(value.itemListElement)) visit(item?.item ?? item);
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { visit(JSON.parse(script.textContent)); } catch { /* Invalid structured data is never guessed. */ }
  }
  // Schema.org microdata is also explicit publisher evidence. Scope each field
  // to its nearest item so organization/address names never become a job title.
  const item = scope => {
    const result = { '@type': (scope.getAttribute('itemtype') ?? '').split('/').pop() };
    for (const element of scope.querySelectorAll('[itemprop]')) {
      if (element.parentElement?.closest('[itemscope]') !== scope) continue;
      const value = element.hasAttribute('itemscope') ? item(element) :
        element.getAttribute('content') ?? element.getAttribute('datetime') ??
        (['A','LINK'].includes(element.tagName) ? element.getAttribute('href') : null) ??
        (element.getAttribute('itemprop') === 'description' ? element.innerHTML : element.textContent);
      for (const key of element.getAttribute('itemprop').split(/\s+/)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        result[key] = result[key] === undefined ? value : [...list(result[key]), value];
      }
    }
    return result;
  };
  for (const scope of document.querySelectorAll('[itemscope][itemtype$="/JobPosting"]')) visit(item(scope));
  return jobs;
}
export function verifyJob(job, sourceUrl, settings, now = new Date()) {
  if (!job || typeof job !== 'object' || !list(job['@type']).includes('JobPosting')) return { rejected: 'invalid_posting_data' };
  const organization = text(typeof job.hiringOrganization === 'string' ? job.hiringOrganization : job.hiringOrganization?.name, 250);
  const position = text(job.title, 250);
  const description = text(job.description);
  const source = canonicalUrl(sourceUrl);
  if (!organization || !position || !description || !source) return { rejected: 'missing_verified_fields' };
  const domain = /\b(?:artificial intelligence|machine learning|deep learning|computer vision|data science|AI|IA|ML|NLP|robotics|software|research scientist|intelligence artificielle|vision par ordinateur|science des données|génie informatique|aprendizaje automático|künstliche intelligenz)\b|人工智能|机器学习|機械学習|コンピュータビジョン/i;
  const isIntern = isInternshipTitle(position);
  const isResearch = /\b(?:research|lab|university)\b/i.test(position);
  const nonTechnicalTitle = /\b(?:accounting|sales|marketing|administrative|change management|communications|content manager|mechanical technician|MBA|operations planning|business development|finance|legal|public policy|human resources|talent acquisition|procurement|event management|investment analyst|investment services|sector analyst|equity support|IT support|technical support|recruitment|enablement|strategic program management|hardware engineer|safety reporting|service designer|UX designer|antenna design|mechanical engineering|satellite programs|thermal\s*&\s*manufacturing)\b/i;
  const unrelatedRole = nonTechnicalTitle.test(position);
  if (!domain.test(`${position} ${description}`) || !isIntern || unrelatedRole) return { rejected: 'domain_irrelevant' };
  const opportunityType = isResearch ? 'research' : 'internship';
  if (!settings.opportunity_types?.includes(opportunityType)) return { rejected: 'type_not_configured' };
  const locations = list(job.jobLocation).filter(item => item && typeof item === 'object')
    .map(item => item.address).filter(address => address && typeof address === 'object').map(postingAddress);
  const countries = locations.map(item => countryName(typeof item.addressCountry === 'object' ? item.addressCountry?.name : item.addressCountry)).filter(Boolean);
  const country = countries.find(item => settings.target_countries?.some(c => c.toLowerCase() === item.toLowerCase()));
  // A remote flag alone does not establish worldwide eligibility.
  const remoteCountries = list(job.applicantLocationRequirements).filter(item => item && typeof item === 'object')
    .map(item => countryName(item.name ?? item.addressCountry)).filter(Boolean);
  const remoteCountry = remoteCountries.find(item => settings.target_countries?.some(c => c.toLowerCase() === item.toLowerCase()));
  if (!country && !remoteCountry && (countries.length || remoteCountries.length)) return { rejected: 'country_not_configured' };
  const structuredDeadline = typeof job.validThrough === 'string' && /^\d{4}-\d{2}-\d{2}/.test(job.validThrough) && Number.isFinite(Date.parse(job.validThrough)) ? job.validThrough.slice(0, 10) : null;
  const deadline = structuredDeadline ?? extractDeadlineFromText(description, now);
  if (deadline && new Date(`${deadline}T23:59:59Z`) < now) return { rejected: 'expired' };
  const requirements = [job.skills, job.qualifications, job.educationRequirements, job.experienceRequirements].flatMap(list)
    .filter(v => v !== null && v !== undefined).map(v => text(typeof v === 'object' ? v.name ?? v.description : v)).filter(Boolean);
  // Raw description keeps mailto links and line breaks that text() flattens.
  const rawDescription = typeof job.description === 'string' ? job.description.replace(/<a\b[^>]*href=["']mailto:([^"'?]+)[^>]*>/gi, ' $1 ') : '';
  const contact = findApplicationContact({ applicationContact: job.applicationContact, description: portfolioText(rawDescription).slice(0, 60000), sourceUrl: source });
  const amount = job.baseSalary?.value;
  const funding = job.baseSalary?.currency && (typeof amount === 'number' || typeof amount?.value === 'number') ? `${typeof amount === 'number' ? amount : amount.value} ${job.baseSalary.currency}${amount?.unitText ? ` / ${text(amount.unitText, 40)}` : ''}` : 'Not listed';
  return { opportunity: {
    organization, position, description, source_url: source, country: country ?? remoteCountry ?? 'Unknown',
    city: text(locations.find(item => countryName(typeof item.addressCountry === 'object' ? item.addressCountry?.name : item.addressCountry) === country)?.addressLocality, 160) || 'Unknown',
    opportunity_type: opportunityType, work_mode: job.jobLocationType === 'TELECOMMUTE' ? 'remote' : 'Unknown',
    deadline, funding, professor_researcher: null, research_area: text(job.occupationalCategory, 300) || 'Not listed', requirements,
    external_id: text(job.identifier && typeof job.identifier === 'object' ? job.identifier.value : job.identifier, 200) || null,
    domain_relevant: true, domain_relevance_reason: 'AI/ML/software research internship evidenced by the source posting.',
    contact: contact.contact, verified_recipient: contact.verified_recipient, recipient_source_url: contact.recipient_source_url,
    recipient_evidence: contact.recipient_evidence, application_channel: contact.application_channel, application_url: contact.application_url,
  } };
}
// Tools and fields postings ask for. Terms the candidate lacks matter as much
// as the ones they have: a list of only common tools made almost every AI
// posting look like a full technical match.
const vocabulary = ['Python','C++','Java','JavaScript','TypeScript','SQL','MATLAB','R','PyTorch','TensorFlow','Keras','scikit-learn','sklearn','OpenCV','Pandas','NumPy','Docker','Kubernetes','Git','Linux','AWS','Azure','GCP','CUDA','ROS','LLM','Hugging Face','LangChain','FastAPI','PostgreSQL','Tableau','Power BI','Airflow','MLOps','Machine Learning','Deep Learning','Reinforcement Learning','Computer Vision','NLP','Robotics','Data Science'];
// Patterns for terms whose plain name is too narrow or too loose.
const TERM_PATTERNS = {
  'ROS': /(?:^|[^a-z0-9])ROS2?(?:[^a-z0-9]|$)/,
  'LLM': /\b(?:LLMs?|large language models?)\b/i,
  'Hugging Face': /\bhugging\s?face\b/i,
  'Power BI': /\bpower\s?bi\b/i,
  'GCP': /\b(?:GCP|google cloud)\b/,
  'AWS': /\bAWS\b/,
  'R': /(?:^|[\s,(/])R(?=$|[\s,)/])/,
};
function mentions(haystack, needle) {
  if (TERM_PATTERNS[needle]) return TERM_PATTERNS[needle].test(haystack);
  return new RegExp(`(^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(haystack);
}
export const MATCH_THRESHOLD = 70;
export function classifyOpportunity(score) {
  return score >= MATCH_THRESHOLD ? 'top' : 'lower';
}
// Weights: technical 40, topic 25, projects 20, education 15 (total 100).
// Eligibility and access are shown as explanations only: they can't be
// established from a posting, and scoring them as 0 used to cap every match
// at 90 and push real matches under the fixed 70 cutoff.
// The score only reads verified facts and the owner's approved Master CV; it
// never turns a missing skill into a claim. Missing evidence on the posting
// side is scored as neutral, not zero.
const TOPICS = ['Machine Learning','Deep Learning','Computer Vision','NLP','Robotics','Data Science'];
const TOPIC_HINTS = {
  'Machine Learning': /\b(?:machine learning|ml|scikit-learn|supervised learning|unsupervised learning|artificial intelligence|ai)\b/i,
  'Deep Learning': /\b(?:deep learning|neural networks?|pytorch|tensorflow|keras)\b/i,
  'Computer Vision': /\b(?:computer vision|opencv|image (?:processing|classification|segmentation)|object detection)\b/i,
  'NLP': /\b(?:nlp|natural language|language models?|llms?|transformers?)\b/i,
  'Robotics': /\b(?:robotics?|ros|arduino|embedded)\b/i,
  'Data Science': /\b(?:data science|data analysis|pandas|numpy|data cleaning|data scraping|statistics)\b/i,
};
// Tools that are clearly part of a topic.
const TOPIC_TOOLS = {
  'Machine Learning': /\b(?:scikit-learn|sklearn|supervised learning|unsupervised learning)\b/i,
  'Deep Learning': /\b(?:pytorch|tensorflow|keras|neural networks?)\b/i,
  'Computer Vision': /\b(?:opencv|image processing|object detection|image segmentation)\b/i,
  'NLP': /\b(?:natural language processing|language models?|llms?)\b/i,
  'Robotics': /\b(?:ros|ros2)\b/i,
  'Data Science': /\b(?:pandas|data analysis)\b/i,
};
// Other names a CV uses for a requested term.
const SKILL_ALIASES = {
  'NLP': /\b(?:nlp|natural language processing)\b/i,
  'scikit-learn': /\b(?:scikit-learn|sklearn)\b/i,
  'Data Science': /\b(?:data science|data analysis)\b/i,
};
// Degree levels, lowest first. A candidate at a level meets any posting that
// asks for that level or a lower one (an engineering-cycle student is at
// master's level, Bac+5, and may apply where a bachelor's student may).
const DEGREE_LEVELS = [
  ['bachelor', /\b(?:bachelor|undergraduate|licence|BSc|B\.S\.)/i],
  ['master', /\b(?:master|graduate student|MSc|M\.S\.|engineering student|ingénieur)/i],
  ['phd', /\b(?:phd|ph\.d|doctoral)/i],
];
const CANDIDATE_LEVELS = {
  bachelor: /\b(?:bachelor|undergraduate|licence|BSc|B\.S\.)/i,
  master: /\b(?:master|MSc|M\.S\.|bac\s*\+\s*5|engineering (?:cycle|degree|student|school)|ingénieur|dipl[oô]me d['’]ing[ée]nieur)/i,
  phd: /\b(?:phd|ph\.d|doctoral|doctorate)/i,
};
// Splits an approved Master CV (plain text) into the parts the score reads.
// Interests and spoken languages are not evidence of skills.
export function cvEvidence(masterText) {
  const result = { skills: '', projects: '', education: '' };
  if (typeof masterText !== 'string' || !masterText.trim()) return result;
  let section = 'header';
  for (const raw of masterText.replace(/\\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const letters = line.replace(/[^A-Za-zÀ-ÿ]/g, '');
    if (!line.startsWith('•') && !line.includes(',') && letters.length >= 4 && letters === letters.toUpperCase() && line.length <= 60) {
      section = /INTEREST|HOBB|INTÉRÊT|INTERET|LANGUES?\b|LANGUAGES?\b|REFERENCE/.test(line) ? 'skip'
        : /PROJE[CT]/.test(line) || /EXPERIENCE|EXPÉRIENCE/.test(line) ? 'projects'
        : /EDUCATION|FORMATION/.test(line) ? 'education' : 'skills';
      continue;
    }
    if (section === 'skip') continue;
    if (section === 'projects') result.projects += `${line}\n`;
    if (section === 'education' || section === 'header') result.education += `${line}\n`;
    result.skills += `${line}\n`;
  }
  return result;
}
export function scoreOpportunity(opportunity, facts, masterText = '') {
  const verified = facts.filter(f => f.verification_status === 'verified');
  const cvText = cvEvidence(typeof masterText === 'string' ? masterText : '');
  const requirementText = opportunity.requirements.join(' ');
  const fullText = `${opportunity.position} ${opportunity.description} ${requirementText}`;
  const requested = [...new Set(vocabulary.filter(term => mentions(requirementText || fullText, term)).map(normalizeName))];
  const skills = verified.filter(f => ['skill','technology','framework','library'].includes(f.category));
  const inCv = term => (SKILL_ALIASES[term] ? SKILL_ALIASES[term].test(cvText.skills) : mentions(cvText.skills, term));
  const matched = requested.filter(term => skills.some(f => normalizeName(f.name).toLowerCase() === term.toLowerCase()) || inCv(term));
  const factText = (f) => `${f.name} ${f.description ?? ''}`;
  const evidenceText = `${verified.map(factText).join(' \n ')}\n${cvText.skills}`;
  const topics = TOPICS.filter(term => mentions(fullText, term) || (term === 'Machine Learning' && /\b(?:AI|artificial intelligence)\b/i.test(fullText)));
  // A topic counts when a verified fact or the CV's skills name it (or a
  // tool that is clearly part of it); a related hobby or neighbouring field
  // (embedded systems for robotics) earns half.
  const namesTopic = (term, text) => mentions(text, term) || Boolean(SKILL_ALIASES[term]?.test(text)) || Boolean(TOPIC_TOOLS[term]?.test(text));
  const matchedTopics = topics.filter(term => namesTopic(term, evidenceText));
  const relatedTopics = topics.filter(term => !matchedTopics.includes(term) && TOPIC_HINTS[term].test(evidenceText));
  // Projects: which of the job's tools and topics the candidate's projects
  // (verified project facts and the CV's project/experience entries) show.
  const projectFacts = verified.filter(f => f.category === 'project');
  const projectText = `${projectFacts.map(factText).join(' \n ')}\n${cvText.projects}`;
  const relevantProjects = projectFacts.filter(f => [...requested, ...topics].some(term => mentions(factText(f), term)) || topics.some(term => TOPIC_HINTS[term].test(factText(f))));
  const jobTerms = [...new Set([...requested, ...topics])];
  const shownByProjects = jobTerms.filter(term => namesTopic(term, projectText));
  const hasProjects = Boolean(projectText.trim());
  const projects = !hasProjects ? 0 : jobTerms.length
    ? Math.round(20 * shownByProjects.length / Math.max(3, jobTerms.length)) : 6;
  // Education: the highest level shown by verified education or the CV.
  const educationText = `${verified.filter(f => f.category === 'education').map(factText).join(' ')}\n${cvText.education}`;
  const levelIndex = name => DEGREE_LEVELS.findIndex(([level]) => level === name);
  const candidateLevel = Math.max(-1, ...Object.keys(CANDIDATE_LEVELS).filter(level => CANDIDATE_LEVELS[level].test(educationText)).map(levelIndex));
  const degrees = DEGREE_LEVELS.filter(([, re]) => re.test(fullText)).map(([level]) => level);
  const degreeMatch = candidateLevel >= 0 && degrees.some(level => levelIndex(level) <= candidateLevel);
  const breakdown = {
    technical: requested.length ? Math.round(40 * (matched.length / requested.length) ** 1.5) : 16,
    topic: topics.length ? Math.round(25 * (matchedTopics.length + relatedTopics.length / 4) / topics.length) : 10,
    projects,
    education: degrees.length ? (degreeMatch ? 15 : 0) : (candidateLevel >= 0 ? 8 : 0),
    eligibility: 0, access: 0,
  };
  const score = Math.min(100, Object.values(breakdown).reduce((sum, value) => sum + value, 0));
  const projectNames = relevantProjects.map(f => f.name);
  return { match_score: score, score_breakdown: { ...breakdown, explanation: {
    technical: { requested, matched }, projects: projectNames, project_terms: shownByProjects, topic: matchedTopics, related_topic: relatedTopics,
    education: degrees.length ? (degreeMatch ? 'Your degree level meets the level the posting asks for; enrollment and graduation dates still need review.' : 'The posting asks for a degree level above yours') : (candidateLevel >= 0 ? 'No degree level stated; credit for your verified education' : 'No degree level stated'),
    eligibility: 'Not scored; no work authorization inferred', access: 'Not scored; target-country preference is not access evidence',
  } }, verified_skills: matched, missing_skills: requested.filter(term => !matched.includes(term)), projects: projectNames,
  classification: classifyOpportunity(score) };
}
export function prepareMaterials(opportunity, facts, master, identity) {
  if (!master?.content?.trim()) throw new Error('master_cv_content_unavailable');
  const relevant = facts.filter(f => f.verification_status === 'verified' && (opportunity.projects.includes(f.name) || opportunity.verified_skills.includes(normalizeName(f.name))));
  const highlighted = relevant.map(f => `- ${f.name}${f.description ? `: ${f.description}` : ''}`).join('\n');
  // The approved CV remains verbatim. The preface only emphasizes verified facts.
  const content = `${identity.sender_identity_name ? `${identity.sender_identity_name}\n\n` : ''}Application focus: ${opportunity.position} — ${opportunity.organization}\n\n${highlighted ? `Relevant verified skills and projects\n${highlighted}\n\n` : ''}${master.content}`;
  const skillLine = opportunity.verified_skills.length ? `My background includes ${opportunity.verified_skills.slice(0, 5).join(', ')}. ` : '';
  const projectLine = opportunity.projects.length ? `Relevant projects include ${opportunity.projects.slice(0, 2).join(' and ')}. ` : '';
  const closing = identity.sender_identity_name || '[Your name — review required]';
  return {
    cv: { content, change_summary: 'Emphasized evidenced skills/projects for this posting; approved Master CV preserved verbatim.' },
    email: { recipient: opportunity.verified_recipient, subject: `Application — ${opportunity.position}`,
      // A first draft. When CV Studio tailors the CV for this posting, the
      // model rewrites this email from that CV and names the real attachments.
      body: `Dear Hiring Team,\n\nI am writing to apply for the ${opportunity.position} position at ${opportunity.organization}.\n\n${skillLine}${projectLine}I would welcome the opportunity to discuss how I could contribute to your team. Please find my CV attached.\n\nBest regards,\n${closing}` },
    readiness: 'Needs review',
  };
}
export async function contentKey(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
