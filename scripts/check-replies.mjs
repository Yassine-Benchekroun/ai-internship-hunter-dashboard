// Checks configured sender mailboxes (Sender 1, Sender 2, and Sender 3 if set)
// via IMAP for real replies or delivery bounces on sent internship applications.
//
// Zero-noise & privacy rules:
// - If NO new real reply (or bounce) is found, nothing is sent to GitHub.
// - Automated receipts ("Thank you for applying") and out-of-office auto-replies
//   are silently recorded for deduplication with zero notifications, unless they
//   also contain clear human/next-step cues (e.g. interview invitation).
// - Real replies open a private GitHub Issue in INBOX_REPO mentioning the owner
//   so GitHub Mobile pushes a notification, and mark the application 'replied'.
// - Public workflow logs print ONLY numeric counts and safe error codes — never
//   addresses, subjects, company names, or message contents.
import { ImapFlow } from 'imapflow';
import { pathToFileURL } from 'node:url';
import { supabaseHeaders } from './send-due-emails.mjs';

const env = process.env;
const SUPABASE_URL = (env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
const INBOX_REPO = (env.INBOX_REPO || env.GITHUB_INBOX_REPO || '').trim();
const INBOX_TOKEN = (env.INBOX_TOKEN || env.GITHUB_INBOX_TOKEN || '').trim();
const INBOX_OWNER = (env.INBOX_OWNER || env.GITHUB_INBOX_OWNER || (INBOX_REPO.includes('/') ? INBOX_REPO.split('/')[0] : '')).trim();
const LOOKBACK_DAYS = Math.min(Math.max(Number(env.REPLY_LOOKBACK_DAYS || 14), 1), 60);
const MAX_MESSAGES_PER_MAILBOX = Math.min(Math.max(Number(env.REPLY_MAX_MESSAGES || 150), 10), 500);

const FREEMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.fr',
  'live.com', 'msn.com', 'yahoo.com', 'yahoo.fr', 'icloud.com', 'me.com',
  'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'laposte.net', 'orange.fr',
]);

const BOUNCE_SENDER_RE = /^(?:mailer-daemon|postmaster|mail-daemon|bounces|bounce)@/i;
const BOUNCE_SUBJECT_RE = /\b(?:delivery status notification|undeliverable|undelivered mail|mail delivery (?:failed|subsystem)|returned mail|failure notice|address not found|message blocked)\b/i;

const AUTO_SENDER_RE = /^(?:no-?reply|donotreply|do-not-reply|noreply[-_+.]|automated|auto-?reply|notifications?|mailer|talent-noreply|careers-noreply|jobs-noreply|recruiting-noreply)@/i;
const AUTO_SUBJECT_RE = /\b(?:automatic reply|auto[- ]?reply|out of office|absence du bureau|réponse automatique|automatische antwort|abwesenheitsnotiz|respuesta automática|thank you for (?:applying|your application)|application received|we (?:have )?received your application|accusé de réception|confirmation de candidature|candidature bien reçue|eingangsbestätigung|vielen dank für ihre bewerbung)\b/i;
const AUTO_BODY_RE = /\b(?:this is an automated (?:message|email|response)|please do not reply to this (?:email|message)|do not reply directly|we have received your application|thank you for applying|thank you for your interest in|i am currently out of the office|out of office until|ceci est un message automatique|merci de ne pas répondre|nous avons bien reçu votre candidature|dies ist eine automatische nachricht)\b/i;
const HUMAN_ACTION_CUE_RE = /\b(?:interview|entretien|schedule a (?:call|chat|meeting|time)|book a (?:call|slot|time)|calendly\.com|cal\.com|technical (?:test|assessment|challenge)|coding (?:test|challenge)|take[- ]home|next step(?:s)?|let'?s (?:chat|talk|connect|schedule)|are you available|your availability|vos disponibilités|pourrions-nous échanger|fixer un rendez-vous|vorstellungsgespräch|we would like to (?:invite|speak|meet)|offer letter|congratulations)\b/i;

export function inferImapHost(address) {
  const domain = extractDomain(address);
  if (domain === 'outlook.com' || domain === 'hotmail.com' || domain === 'hotmail.fr' || domain === 'live.com') {
    return 'outlook.office365.com';
  }
  if (domain === 'yahoo.com' || domain === 'yahoo.fr') return 'imap.mail.yahoo.com';
  return 'imap.gmail.com';
}

export function imapConfig(slot, source = env) {
  const address = String(source[`SENDER_${slot}_ADDRESS`] || '').trim().toLowerCase();
  const password = String(source[`SENDER_${slot}_APP_PASSWORD`] || '').trim();
  if (!address || !password) return null;
  return {
    slot: Number(slot),
    address,
    password,
    host: String(source[`SENDER_${slot}_IMAP_HOST`] || '').trim() || inferImapHost(address),
    port: Number(source[`SENDER_${slot}_IMAP_PORT`] || 993),
  };
}

export function extractEmailAddress(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const angle = raw.match(/<([^<>\s@]+@[^<>\s@]+)>/);
  const candidate = angle ? angle[1] : raw;
  const plain = candidate.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return plain ? plain[0].toLowerCase() : '';
}

export function extractDomain(emailOrUrl) {
  const raw = String(emailOrUrl || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('@')) return raw.split('@').pop().replace(/[^a-z0-9.-]/g, '');
  try {
    return new URL(raw).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function normalizeMessageId(value) {
  return String(value || '').trim().replace(/^<|>$/g, '').trim().toLowerCase();
}

export function extractMessageIds(headerValue) {
  if (!headerValue) return [];
  const raw = Array.isArray(headerValue) ? headerValue.join(' ') : String(headerValue);
  const bracketed = [...raw.matchAll(/<([^<>\s]+)>/g)].map((m) => normalizeMessageId(m[1]));
  if (bracketed.length) return [...new Set(bracketed.filter(Boolean))];
  return [...new Set(raw.split(/[\s,]+/).map(normalizeMessageId).filter((v) => v.includes('@')))];
}

export function normalizeSubject(subject) {
  let s = String(subject || '').trim();
  for (let i = 0; i < 5; i++) {
    const next = s.replace(/^(?:re|fwd|fw|aw|tr|sv|rv)\s*(?:\[\d+\])?\s*:\s*/i, '').trim();
    if (next === s) break;
    s = next;
  }
  return s.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g, ' ').trim();
}

function subjectMatches(incomingSubject, sentSubject) {
  const inc = normalizeSubject(incomingSubject);
  const sent = normalizeSubject(sentSubject);
  if (!inc || !sent || sent.length < 4) return false;
  if (inc === sent || inc.includes(sent) || sent.includes(inc)) return true;
  const sentTokens = new Set(sent.split(' ').filter((t) => t.length >= 3));
  if (sentTokens.size < 2) return false;
  const incTokens = new Set(inc.split(' ').filter((t) => t.length >= 3));
  let overlap = 0;
  for (const tok of sentTokens) if (incTokens.has(tok)) overlap++;
  return overlap / sentTokens.size >= 0.6;
}

function decodeQuotedPrintable(input) {
  return String(input || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => {
      try {
        return String.fromCharCode(parseInt(hex, 16));
      } catch {
        return '';
      }
    });
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripQuotedReplyChain(text) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^On .+ wrote:\s*$/i.test(trimmed)) break;
    if (/^Le .+ a écrit\s*:\s*$/i.test(trimmed)) break;
    if (/^Am .+ schrieb .+:\s*$/i.test(trimmed)) break;
    if (/^-{3,}\s*(?:Original Message|Forwarded message|Message d'origine)\s*-{3,}$/i.test(trimmed)) break;
    if (/^>/.test(trimmed)) continue;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function parseHeadersBlock(rawHeaderText) {
  const map = new Map();
  const unfolded = String(rawHeaderText || '').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!map.has(key)) map.set(key, val);
    else map.set(key, `${map.get(key)} ${val}`);
  }
  return map;
}

export function extractPlainTextPreview(rawSource, maxLen = 1400) {
  const raw = Buffer.isBuffer(rawSource) ? rawSource.toString('utf8') : String(rawSource || '');
  if (!raw.trim()) return '';

  const splitIdx = raw.search(/\r?\n\r?\n/);
  if (splitIdx === -1) return stripQuotedReplyChain(raw).slice(0, maxLen);

  const topHeaders = parseHeadersBlock(raw.slice(0, splitIdx));
  const body = raw.slice(splitIdx).replace(/^\r?\n\r?\n/, '');
  const contentType = (topHeaders.get('content-type') || 'text/plain').toLowerCase();
  const encoding = (topHeaders.get('content-transfer-encoding') || '').toLowerCase();

  const decodeBody = (partBody, partEncoding, isHtml) => {
    let text = partBody;
    if (partEncoding.includes('base64')) {
      try {
        text = Buffer.from(partBody.replace(/\s+/g, ''), 'base64').toString('utf8');
      } catch { /* keep raw */ }
    } else if (partEncoding.includes('quoted-printable')) {
      text = decodeQuotedPrintable(partBody);
    }
    return isHtml ? stripHtml(text) : text;
  };

  let extracted = '';
  const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/i);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const parts = body.split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\r?\\n`));
    let htmlFallback = '';
    for (const part of parts) {
      const pSplit = part.search(/\r?\n\r?\n/);
      if (pSplit === -1) continue;
      const pHeaders = parseHeadersBlock(part.slice(0, pSplit));
      const pBody = part.slice(pSplit).replace(/^\r?\n\r?\n/, '').trim();
      const pType = (pHeaders.get('content-type') || '').toLowerCase();
      const pEnc = (pHeaders.get('content-transfer-encoding') || '').toLowerCase();
      if (pType.includes('multipart/')) {
        const nested = extractPlainTextPreview(part, maxLen);
        if (nested) { extracted = nested; break; }
      } else if (pType.includes('text/plain') && !pHeaders.get('content-disposition')?.toLowerCase().includes('attachment')) {
        extracted = decodeBody(pBody, pEnc, false);
        break;
      } else if (pType.includes('text/html') && !htmlFallback) {
        htmlFallback = decodeBody(pBody, pEnc, true);
      }
    }
    if (!extracted) extracted = htmlFallback;
  } else {
    extracted = decodeBody(body, encoding, contentType.includes('text/html'));
  }

  return stripQuotedReplyChain(extracted).replace(/[ \t]+/g, ' ').trim().slice(0, maxLen);
}

export function classifyReply({ fromAddress = '', subject = '', snippet = '', headers = {} }) {
  const from = extractEmailAddress(fromAddress);
  const subj = String(subject || '');
  const text = String(snippet || '');
  const h = (name) => {
    if (headers instanceof Map) return String(headers.get(name.toLowerCase()) || '').trim();
    const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? String(headers[key] || '').trim() : '';
  };

  // 1. Delivery bounces should ALWAYS notify the user so they know the send failed.
  if (BOUNCE_SENDER_RE.test(from) || BOUNCE_SUBJECT_RE.test(subj)) {
    return { kind: 'bounce', isAutoReply: false, reason: 'delivery_bounce' };
  }

  // 2. Strong human / interview action cues override automated-looking senders (e.g. ATS invite).
  const hasHumanActionCue = HUMAN_ACTION_CUE_RE.test(`${subj}\n${text}`);

  // 3. Standard RFC auto-response headers.
  const autoSubmitted = h('auto-submitted').toLowerCase();
  const autoSuppress = h('x-auto-response-suppress');
  const autoReplyHdr = h('x-autoreply') || h('x-autorespond');
  const precedence = h('precedence').toLowerCase();
  const returnPath = h('return-path').trim();

  const headerSignalsAuto =
    (autoSubmitted && autoSubmitted !== 'no')
    || Boolean(autoSuppress)
    || Boolean(autoReplyHdr)
    || /^(?:auto_reply|bulk|junk|list)\b/.test(precedence)
    || returnPath === '<>';

  if (headerSignalsAuto && !hasHumanActionCue) {
    return { kind: 'auto_reply', isAutoReply: true, reason: 'rfc_auto_header' };
  }

  // 4. Automated application receipt / out-of-office templates.
  if (!hasHumanActionCue && (AUTO_SUBJECT_RE.test(subj) || (AUTO_SENDER_RE.test(from) && AUTO_BODY_RE.test(text)))) {
    return { kind: 'auto_reply', isAutoReply: true, reason: 'auto_receipt_or_ooo' };
  }
  if (!hasHumanActionCue && AUTO_BODY_RE.test(text) && text.length < 1600) {
    return { kind: 'auto_reply', isAutoReply: true, reason: 'auto_receipt_body' };
  }

  return { kind: 'human_reply', isAutoReply: false, reason: hasHumanActionCue ? 'human_action_cue' : 'human_reply' };
}

export function matchReplyToApplication(message, sentApps, senderAddress = '') {
  const from = extractEmailAddress(message.fromAddress);
  const own = extractEmailAddress(senderAddress);
  if (!from || (own && from === own)) return null;

  const receivedTs = message.receivedAt ? new Date(message.receivedAt).getTime() : Date.now();
  const refIds = new Set([
    ...extractMessageIds(message.inReplyTo),
    ...extractMessageIds(message.references),
  ]);

  const eligible = (sentApps || []).filter((app) => {
    if (!app.sent_at) return true;
    const sentTs = new Date(app.sent_at).getTime();
    if (!Number.isFinite(sentTs) || !Number.isFinite(receivedTs)) return true;
    // Allow 5 minutes of clock skew between SMTP and IMAP servers.
    return receivedTs >= sentTs - 5 * 60 * 1000;
  });
  if (!eligible.length) return null;

  // Priority 1: Exact RFC thread match (In-Reply-To / References matches provider_message_id).
  if (refIds.size) {
    for (const app of eligible) {
      const sentId = normalizeMessageId(app.provider_message_id);
      if (sentId && refIds.has(sentId)) {
        return { app, matchedBy: 'thread_id' };
      }
    }
  }

  // Priority 2: Bounce referencing one of our sent recipients in body/subject.
  const isBounce = BOUNCE_SENDER_RE.test(from) || BOUNCE_SUBJECT_RE.test(message.subject || '');
  if (isBounce) {
    const haystack = `${message.subject || ''}\n${message.snippet || ''}`.toLowerCase();
    for (const app of eligible) {
      const recip = extractEmailAddress(app.recipient);
      if (recip && haystack.includes(recip)) {
        return { app, matchedBy: 'bounce_recipient' };
      }
    }
  }

  // Priority 3: Exact sender email equals sent recipient email.
  const exactMatches = eligible.filter((app) => extractEmailAddress(app.recipient) === from);
  if (exactMatches.length === 1) return { app: exactMatches[0], matchedBy: 'exact_recipient' };
  if (exactMatches.length > 1) {
    const bySubj = exactMatches.find((app) => subjectMatches(message.subject, app.subject));
    return { app: bySubj || exactMatches[0], matchedBy: 'exact_recipient' };
  }

  // Priority 4: Same non-freemail corporate/university domain + matching subject.
  const fromDomain = extractDomain(from);
  if (fromDomain && !FREEMAIL_DOMAINS.has(fromDomain)) {
    for (const app of eligible) {
      const recipDomain = extractDomain(app.recipient);
      if (recipDomain && recipDomain === fromDomain && subjectMatches(message.subject, app.subject)) {
        return { app, matchedBy: 'domain_and_subject' };
      }
    }
  }

  return null;
}

export function buildReplyIssue({
  senderSlot,
  senderAddress,
  match,
  message,
  classification,
  mention = '',
}) {
  const isBounce = classification?.kind === 'bounce';
  const org = match?.app?.organization || 'Application';
  const pos = match?.app?.position || 'Internship';
  const titlePrefix = isBounce ? '[Bounce]' : '[Reply]';
  const title = `${titlePrefix} ${org} — ${pos} (Sender ${senderSlot})`.slice(0, 240);

  const received = message.receivedAt ? new Date(message.receivedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'Unknown';
  const preview = (message.snippet || '(No plain-text preview available)').trim().slice(0, 1400);
  const quotedPreview = preview.split(/\r?\n/).map((l) => `> ${l}`).join('\n');

  const lines = [
    mention ? `@${mention}` : '',
    isBounce
      ? `### ⚠️ Delivery Bounce on Sender ${senderSlot}`
      : `### 📩 New Recruiter Reply on Sender ${senderSlot}`,
    '',
    '| Field | Value |',
    '|---|---|',
    `| **Mailbox** | Sender ${senderSlot} (\`${senderAddress}\`) |`,
    `| **Organization** | ${org} |`,
    `| **Position** | ${pos} |`,
    `| **From** | \`${message.fromAddress || 'unknown'}\` |`,
    `| **Subject** | ${message.subject || '(no subject)'} |`,
    `| **Received** | ${received} |`,
    `| **Match Signal** | \`${match?.matchedBy || 'matched'}\` |`,
    '',
    '#### Message Preview',
    quotedPreview,
    '',
    isBounce
      ? '_Check the recipient address or resend from the dashboard if needed._'
      : '_Application status was automatically updated to **`replied`** in Supabase. Open your Gmail app on Sender ' + senderSlot + ' to reply directly._',
  ].filter((l) => l !== null);

  return { title, body: lines.join('\n').trim(), labels: ['reply'] };
}

export function safeImapErrorCode(error) {
  const code = String(error?.code || error?.responseStatus || '').toUpperCase();
  const msg = String(error?.message || '').toLowerCase();
  if (code === 'AUTHENTICATIONFAILED' || msg.includes('authentication') || msg.includes('invalid credentials') || msg.includes('application-specific password')) {
    return 'imap_auth_failed';
  }
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ENOTFOUND' || code === 'ESOCKET' || msg.includes('timeout')) {
    return 'imap_unreachable';
  }
  return 'imap_error';
}

// Processes a list of fetched messages for a single mailbox cleanly with
// injected dependencies so the entire silent-unless-reply pipeline is unit-testable.
export async function processMailboxMessages({
  userId,
  senderSlot,
  senderAddress,
  messages,
  sentApps,
  seenUids = new Set(),
  inboxConfigured = false,
  mention = '',
  recordReply,
  createIssue,
  attachIssueToReply,
  deleteUnnotifiedReply,
}) {
  const stats = { scanned: 0, matched: 0, real_replies: 0, auto_replies: 0, notified: 0, duplicates: 0, errors: [] };

  for (const msg of messages || []) {
    const uid = String(msg.uid || '');
    if (!uid || seenUids.has(uid)) continue;
    stats.scanned++;

    const match = matchReplyToApplication(msg, sentApps, senderAddress);
    if (!match) continue;
    stats.matched++;

    const classification = classifyReply(msg);
    const recorded = await recordReply({
      p_user_id: userId,
      p_sender_slot: senderSlot,
      p_message_uid: uid,
      p_from_address: extractEmailAddress(msg.fromAddress) || String(msg.fromAddress || '').slice(0, 254),
      p_subject: String(msg.subject || '').slice(0, 300),
      p_received_at: msg.receivedAt || new Date().toISOString(),
      p_scheduled_email_id: match.app.scheduled_email_id || null,
      p_opportunity_id: match.app.opportunity_id || null,
      p_message_id_header: msg.messageId ? normalizeMessageId(msg.messageId).slice(0, 300) : null,
      p_snippet: String(msg.snippet || '').slice(0, 2000),
      p_is_auto_reply: classification.isAutoReply,
      p_github_issue_number: null,
    });

    if (!recorded?.recorded) {
      stats.duplicates++;
      continue;
    }

    if (classification.isAutoReply) {
      stats.auto_replies++;
      continue;
    }

    stats.real_replies++;
    if (!inboxConfigured) continue;

    try {
      const issuePayload = buildReplyIssue({
        senderSlot,
        senderAddress,
        match,
        message: msg,
        classification,
        mention,
      });
      const issue = await createIssue(issuePayload);
      if (issue?.number && recorded.id && attachIssueToReply) {
        await attachIssueToReply(recorded.id, issue.number);
      }
      stats.notified++;
    } catch (err) {
      // Roll back the dedup row so the next run retries the notification cleanly.
      if (recorded.id && deleteUnnotifiedReply) {
        try { await deleteUnnotifiedReply(recorded.id); } catch { /* best effort */ }
      }
      stats.errors.push(/^[a-z0-9_]+$/i.test(err?.message || '') ? err.message : 'notify_failed');
    }
  }

  return stats;
}

// ---------------------------------------------------------------- I/O

async function sbRest(path, init = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { ...supabaseHeaders(SERVICE_KEY), ...(init.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`supabase_${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function createGithubIssue(payload) {
  const response = await fetch(`https://api.github.com/repos/${INBOX_REPO}/issues`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${INBOX_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-internship-hunter-replies',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`github_http_${response.status}`);
  return response.json();
}

async function fetchRecentImapMessages(cfg, seenUids, { fetchBodies = true } = {}) {
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 993,
    auth: { user: cfg.address, pass: cfg.password },
    logger: false,
    connectionTimeout: 20000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });

  const messages = [];
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    if (!fetchBodies) return messages;
    const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000);
    const uids = await client.search({ since }, { uid: true });
    const unseen = (uids || [])
      .map((u) => String(u))
      .filter((u) => !seenUids.has(u))
      .slice(-MAX_MESSAGES_PER_MAILBOX);

    if (unseen.length) {
      const uidRange = unseen.join(',');
      for await (const msg of client.fetch(
        uidRange,
        { uid: true, envelope: true, internalDate: true, headers: ['auto-submitted', 'x-auto-response-suppress', 'x-autoreply', 'x-autorespond', 'precedence', 'return-path', 'in-reply-to', 'references'], source: { start: 0, maxLength: 65536 } },
        { uid: true }
      )) {
        const fromEntry = msg.envelope?.from?.[0];
        const fromAddress = fromEntry?.address || '';
        const headers = parseHeadersBlock(msg.headers ? msg.headers.toString('utf8') : '');
        const snippet = extractPlainTextPreview(msg.source || '');
        messages.push({
          uid: String(msg.uid),
          messageId: msg.envelope?.messageId || '',
          inReplyTo: msg.envelope?.inReplyTo || headers.get('in-reply-to') || '',
          references: headers.get('references') || '',
          fromAddress,
          subject: msg.envelope?.subject || '',
          receivedAt: (msg.internalDate || msg.envelope?.date || new Date()).toISOString(),
          headers,
          snippet,
        });
      }
    }
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
  return messages;
}

async function main() {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.log('Reply checker: Supabase secrets not configured; skipped.');
    return;
  }

  const totals = { mailboxes_checked: 0, scanned: 0, matched: 0, real_replies: 0, auto_replies: 0, notified: 0 };
  const errors = new Set();
  const inboxConfigured = Boolean(INBOX_REPO && INBOX_TOKEN);

  const accounts = await sbRest('email_sender_accounts?select=user_id,slot,email_address,enabled&enabled=eq.true&order=slot.asc');
  const byUser = new Map();
  for (const acc of accounts || []) {
    if (!byUser.has(acc.user_id)) byUser.set(acc.user_id, []);
    byUser.get(acc.user_id).push(acc);
  }

  for (const [userId, userAccounts] of byUser.entries()) {
    const [sentEmails, appRecords, opps, existingEvents] = await Promise.all([
      sbRest(`scheduled_emails?select=id,sender_slot,opportunity_id,recipient,subject,sent_at,provider_message_id&user_id=eq.${userId}&status=eq.sent&order=sent_at.desc&limit=500`),
      sbRest(`application_records?select=opportunity_id,organization,position,recipient_email,email_subject,sent_at,provider_message_id,scheduled_email_id,sender_address&user_id=eq.${userId}&order=sent_at.desc&limit=500`),
      sbRest(`opportunity_records?select=id,organization,position&user_id=eq.${userId}&limit=1000`),
      sbRest(`mailbox_reply_events?select=sender_slot,message_uid&user_id=eq.${userId}&limit=2000`),
    ]);

    const oppMap = new Map((opps || []).map((o) => [o.id, o]));
    const seenBySlot = new Map();
    for (const ev of existingEvents || []) {
      const slot = Number(ev.sender_slot);
      if (!seenBySlot.has(slot)) seenBySlot.set(slot, new Set());
      seenBySlot.get(slot).add(String(ev.message_uid));
    }

    const allUserAddrs = new Map(
      userAccounts.map((a) => [String(a.email_address || '').trim().toLowerCase(), Number(a.slot)])
    );

    for (const acc of userAccounts) {
      const cfg = imapConfig(acc.slot);
      if (!cfg) continue;
      // Enforce same mailbox-ownership guard as send-due-emails.mjs.
      const dbAddr = String(acc.email_address || '').trim().toLowerCase();
      if (cfg.address !== dbAddr) {
        if (allUserAddrs.has(cfg.address)) errors.add('sender_slots_swapped');
        else if (extractEmailAddress(cfg.address) === dbAddr) errors.add(`sender_slot_${acc.slot}_has_display_name`);
        else errors.add(`sender_slot_${acc.slot}_mismatch`);
        continue;
      }

      const slotApps = [];
      const seenKeys = new Set();
      for (const se of sentEmails || []) {
        if (Number(se.sender_slot) !== Number(acc.slot)) continue;
        const opp = oppMap.get(se.opportunity_id) || {};
        slotApps.push({
          scheduled_email_id: se.id,
          opportunity_id: se.opportunity_id,
          recipient: se.recipient,
          subject: se.subject,
          sent_at: se.sent_at,
          provider_message_id: se.provider_message_id,
          organization: opp.organization || null,
          position: opp.position || null,
        });
        if (se.id) seenKeys.add(se.id);
      }
      for (const ar of appRecords || []) {
        if (ar.scheduled_email_id && seenKeys.has(ar.scheduled_email_id)) continue;
        const arSender = extractEmailAddress(ar.sender_address);
        if (arSender && arSender !== cfg.address) continue;
        if (!ar.recipient_email) continue;
        slotApps.push({
          scheduled_email_id: ar.scheduled_email_id || null,
          opportunity_id: ar.opportunity_id || null,
          recipient: ar.recipient_email,
          subject: ar.email_subject || '',
          sent_at: ar.sent_at,
          provider_message_id: ar.provider_message_id,
          organization: ar.organization || oppMap.get(ar.opportunity_id)?.organization || null,
          position: ar.position || oppMap.get(ar.opportunity_id)?.position || null,
        });
      }

      const seenUids = seenBySlot.get(Number(acc.slot)) || new Set();
      let fetched;
      try {
        fetched = await fetchRecentImapMessages(cfg, seenUids, { fetchBodies: slotApps.length > 0 });
        totals.mailboxes_checked++;
      } catch (err) {
        errors.add(safeImapErrorCode(err));
        continue;
      }

      if (!slotApps.length || !fetched.length) continue;

      const stats = await processMailboxMessages({
        userId,
        senderSlot: Number(acc.slot),
        senderAddress: cfg.address,
        messages: fetched,
        sentApps: slotApps,
        seenUids,
        inboxConfigured,
        mention: INBOX_OWNER,
        recordReply: (args) => sbRest('rpc/automation_record_reply', { method: 'POST', body: JSON.stringify(args) }),
        createIssue: (payload) => createGithubIssue(payload),
        attachIssueToReply: (id, issueNumber) => sbRest(`mailbox_reply_events?id=eq.${id}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ github_issue_number: issueNumber, notified_at: new Date().toISOString() }),
        }),
        deleteUnnotifiedReply: (id) => sbRest(`mailbox_reply_events?id=eq.${id}`, {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        }),
      });

      totals.scanned += stats.scanned;
      totals.matched += stats.matched;
      totals.real_replies += stats.real_replies;
      totals.auto_replies += stats.auto_replies;
      totals.notified += stats.notified;
      for (const e of stats.errors) errors.add(e);
    }
  }

  const summary = Object.entries(totals).map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(`Reply checker: ${summary}${errors.size ? ` errors=${[...errors].join(',')}` : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Reply checker failed: ${/^[a-z0-9_]+$/i.test(err?.message || '') ? err.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
