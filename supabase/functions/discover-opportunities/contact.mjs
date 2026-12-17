// Finds where to send an application for one posting.
//
// An address is used only when the posting itself publishes it for
// applications (schema.org applicationContact, or wording such as "send your
// CV to"). Addresses published for something else (disability accommodations,
// data privacy, fraud reports) are never used, and no address is ever guessed.
// Postings without one are marked as "apply through the online form", with a
// direct link to that form.

export const FORM_CONTACT = 'Apply via online form';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g;
const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Wording near an address that says it receives applications.
const APPLY_CONTEXT = new RegExp([
  String.raw`\bapply\b`, String.raw`\bapplications?\b`, String.raw`\bsend (?:us )?(?:your |an? )?(?:cv|resume|résumé|application|portfolio)`,
  String.raw`\bsubmit (?:your |an? )?(?:cv|resume|application)`, String.raw`\b(?:cv|resume|résumé)s?\b`, String.raw`\bcover letter\b`,
  String.raw`\bcandidatures?\b`, String.raw`\bpostuler\b`, String.raw`\benvoy(?:er|ez)\b`, String.raw`\blettre de motivation\b`,
  String.raw`\bbewerbung(?:en)?\b`, String.raw`\blebenslauf\b`, String.raw`\bcandidatos?\b`, String.raw`\bpostular\b`,
].join('|'), 'i');

// Wording that marks an address as being for something other than applying.
const OTHER_PURPOSE = new RegExp([
  String.raw`accommodat`, String.raw`disabilit`, String.raw`\bADA\b`, String.raw`accessib`, String.raw`privacy`, String.raw`personal (?:data|information)`,
  String.raw`données personnelles`, String.raw`\bGDPR\b`, String.raw`\bRGPD\b`, String.raw`\bDSGVO\b`, String.raw`datenschutz`, String.raw`fraud`,
  String.raw`\bscam`, String.raw`phishing`, String.raw`unsubscribe`, String.raw`whistleblow`, String.raw`\bpress\b`, String.raw`\bmedia\b`,
  String.raw`\bEEO\b`, String.raw`equal (?:employment )?opportunit`, String.raw`handicap`, String.raw`reasonable adjustment`,
].join('|'), 'i');

const OTHER_LOCAL_PART = /^(?:no-?reply|do-?not-?reply|accommodations?|accessibility|privacy|dpo|gdpr|rgpd|legal|compliance|security|abuse|press|media|fraud|donnees-personnelles|datenschutz|ethics|eeo|benefits|support|help)(?:[._+-].*)?$/i;
const PLACEHOLDER_DOMAIN = /(?:^|\.)(?:domain\.com|email\.com|yourcompany\.com|company\.com)$/i;

function cleanEmail(raw) {
  const email = String(raw ?? '').trim().replace(/^mailto:/i, '').replace(/[.,;:)\]]+$/, '').toLowerCase();
  if (!VALID_EMAIL.test(email) || email.length > 254) return null;
  const [local, domain] = email.split('@');
  if (OTHER_LOCAL_PART.test(local) || PLACEHOLDER_DOMAIN.test(domain)) return null;
  return email;
}

// The sentence (or nearby clause) around a match is what decides its purpose.
function surrounding(text, index, length) {
  const before = text.slice(Math.max(0, index - 220), index);
  const after = text.slice(index + length, index + length + 120);
  const start = Math.max(before.lastIndexOf('. '), before.lastIndexOf('\n'));
  const end = after.search(/\.\s|\n/);
  return `${start >= 0 ? before.slice(start + 1) : before} ${end >= 0 ? after.slice(0, end) : after}`;
}

export function applicationEmailsInText(text) {
  const source = String(text ?? '');
  const found = [];
  for (const match of source.matchAll(EMAIL)) {
    const email = cleanEmail(match[0]);
    if (!email || found.includes(email)) continue;
    const context = surrounding(source, match.index, match[0].length);
    if (OTHER_PURPOSE.test(context) || !APPLY_CONTEXT.test(context)) continue;
    found.push(email);
  }
  return found;
}

// The page where the online application form lives, for the ATSs we read.
export function applicationFormUrl(sourceUrl) {
  let url;
  try { url = new URL(sourceUrl); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  const path = url.pathname.replace(/\/$/, '');
  if (/^jobs(?:\.eu)?\.lever\.co$/i.test(url.hostname) && !/\/apply$/i.test(path)) return `${url.origin}${path}/apply`;
  if (url.hostname === 'jobs.ashbyhq.com' && !/\/application$/i.test(path)) return `${url.origin}${path}/application`;
  return url.href;
}

// job: a schema.org JobPosting (or the stored opportunity), description: its
// plain text, sourceUrl: the canonical posting URL.
export function findApplicationContact({ applicationContact, description, sourceUrl }) {
  const contacts = Array.isArray(applicationContact) ? applicationContact : applicationContact ? [applicationContact] : [];
  for (const contact of contacts) {
    if (contact?.['@type'] !== 'ContactPoint') continue;
    const email = cleanEmail(contact.email);
    if (email && !OTHER_PURPOSE.test(`${contact.contactType ?? ''} ${contact.description ?? ''}`)) {
      return { application_channel: 'email', verified_recipient: email, recipient_source_url: sourceUrl ?? null,
        recipient_evidence: 'structured_application_contact', application_url: applicationFormUrl(sourceUrl), contact: email };
    }
  }
  const [email] = applicationEmailsInText(description);
  if (email) {
    return { application_channel: 'email', verified_recipient: email, recipient_source_url: sourceUrl ?? null,
      recipient_evidence: 'posting_text', application_url: applicationFormUrl(sourceUrl), contact: email };
  }
  return { application_channel: 'form', verified_recipient: null, recipient_source_url: null,
    recipient_evidence: null, application_url: applicationFormUrl(sourceUrl), contact: FORM_CONTACT };
}
