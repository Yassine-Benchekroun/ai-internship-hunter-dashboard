// Publishes ready tailored applications either straight to the 50/50 outbox
// (when auto_send_enabled = true on email-apply opportunities) or to a private
// GitHub repository as a mobile-friendly Issue + self-contained apply.html pack
// with renameable, draggable CV and Cover Letter PDFs.
//
// Public workflow logs print ONLY numeric counts and error codes — never
// company names, recipient addresses, URLs, or CV text.
import { supabaseHeaders, safeFileName } from './send-due-emails.mjs';
import { applicationFormUrl } from '../supabase/functions/discover-opportunities/contact.mjs';

const env = process.env;
const SUPABASE_URL = (env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
const INBOX_REPO = (env.INBOX_REPO || env.GITHUB_INBOX_REPO || '').trim();
const INBOX_TOKEN = (env.INBOX_TOKEN || env.GITHUB_INBOX_TOKEN || '').trim();
const INBOX_OWNER = (env.INBOX_OWNER || env.GITHUB_INBOX_OWNER || (INBOX_REPO.includes('/') ? INBOX_REPO.split('/')[0] : '')).trim();
const BATCH_LIMIT = Math.min(Math.max(Number(env.INBOX_PUBLISH_LIMIT || 20), 1), 50);

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizePdfName(name, fallback) {
  const cleaned = safeFileName(name, fallback)
    .replace(/\.pdf$/i, '')
    .replace(/^[._-]+/, '');
  return `${cleaned || fallback.replace(/\.pdf$/i, '')}.pdf`;
}

export function normalizeExternalUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(?:javascript|data|vbscript|file):/i.test(s)) return '';
  const withScheme = /^https?:\/\//i.test(s)
    ? s
    : /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|\?|#|$)/i.test(s)
      ? `https://${s}`
      : '';
  if (!withScheme) return '';
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return applicationFormUrl(u.href) || u.href;
  } catch {
    return '';
  }
}

export function parseApprovalCommand(commentBody) {
  const firstLine = String(commentBody ?? '').trim().split(/\r?\n/)[0].trim().toLowerCase();
  if (/^\/?(?:approve|approved|yes|send)\b/.test(firstLine)) return 'approve';
  if (/^\/?(?:reject|rejected|skip|no|cancel)\b/.test(firstLine)) return 'reject';
  if (/^\/?(?:done|applied|submitted)\b/.test(firstLine)) return 'done';
  return null;
}

export function deadlineUrgency(deadline, now = new Date()) {
  if (!deadline) return { label: 'No deadline listed', tone: 'neutral', daysLeft: null };
  const target = new Date(`${deadline}T23:59:59Z`);
  if (!Number.isFinite(target.getTime())) return { label: String(deadline), tone: 'neutral', daysLeft: null };
  const daysLeft = Math.ceil((target.getTime() - now.getTime()) / 86400000);
  if (daysLeft < 0) return { label: `Expired (${deadline})`, tone: 'danger', daysLeft };
  if (daysLeft <= 7) return { label: `Due in ${daysLeft}d (${deadline})`, tone: 'urgent', daysLeft };
  return { label: `Deadline: ${deadline} (${daysLeft}d left)`, tone: 'ok', daysLeft };
}

// Self-contained single-file HTML application pack. Works offline in Chrome/Edge
// and on mobile: opens the online form side-by-side (plus optional embedded
// frame), lets the user rename both PDFs, drag each PDF pill straight into
// upload boxes (via DownloadURL), download with the custom name, preview both
// PDFs inline, and copy email subject/body with one click.
export function renderApplicationPackHtml({
  opportunity = {},
  job = {},
  draft = {},
  channel = 'form',
  cvFileName = 'CV.pdf',
  coverLetterFileName = 'Cover_Letter.pdf',
  cvBase64 = '',
  coverLetterBase64 = '',
  now = new Date(),
}) {
  const org = opportunity.organization || 'Unknown Organization';
  const pos = opportunity.position || 'Internship';
  const loc = [opportunity.city, opportunity.country].filter((v) => v && v !== 'Unknown').join(', ') || 'Location not listed';
  const score = Number.isFinite(opportunity.match_score) ? `${opportunity.match_score}/100` : '—';
  const dl = deadlineUrgency(opportunity.deadline, now);
  const formUrl = normalizeExternalUrl(opportunity.application_url) || normalizeExternalUrl(opportunity.source_url);
  const recipient = (draft.recipient && EMAIL_RE.test(draft.recipient) ? draft.recipient : null)
    || (opportunity.contact && EMAIL_RE.test(opportunity.contact) ? opportunity.contact : '');
  const subject = job.email_subject || draft.subject || `Application — ${pos}`;
  const body = job.email_body || draft.body || '';
  const safeCvName = sanitizePdfName(cvFileName, 'CV.pdf');
  const safeClName = sanitizePdfName(coverLetterFileName, 'Cover_Letter.pdf');
  const hasCv = Boolean(cvBase64);
  const hasCl = Boolean(coverLetterBase64);

  // Escape closing script tags inside JSON payload to prevent script breakout.
  const payloadJson = JSON.stringify({
    cvBase64,
    coverLetterBase64,
    cvDefaultName: safeCvName,
    clDefaultName: safeClName,
    formUrl,
    recipient,
    subject,
    body,
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escHtml(org)} — ${escHtml(pos)} | Application Pack</title>
<style>
  :root {
    --bg: #0f111a; --card: #181c2c; --border: #2a314a; --text: #eef1f8; --muted: #98a2bd;
    --accent: #7c5cff; --accent2: #22c55e; --warn: #f59e0b; --danger: #ef4444;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 20px; }
  .header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 20px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; margin-bottom: 18px; }
  h1 { margin: 0 0 6px; font-size: 1.35rem; }
  .meta { color: var(--muted); font-size: 0.92rem; display: flex; flex-wrap: wrap; gap: 10px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 0.8rem; font-weight: 600; background: #262d47; color: #dbe2ff; }
  .badge.urgent { background: rgba(245,158,11,.18); color: #fbbf24; border: 1px solid rgba(245,158,11,.45); }
  .badge.danger { background: rgba(239,68,68,.18); color: #f87171; border: 1px solid rgba(239,68,68,.45); }
  .badge.ok { background: rgba(34,197,94,.16); color: #4ade80; border: 1px solid rgba(34,197,94,.4); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; margin-bottom: 18px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }
  .card h2 { margin: 0 0 10px; font-size: 1.05rem; }
  .hint { color: var(--muted); font-size: 0.85rem; margin: 0 0 12px; }
  label { display: block; font-size: 0.82rem; color: var(--muted); margin-bottom: 4px; }
  input[type="text"], textarea { width: 100%; background: #101320; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-size: 0.92rem; font-family: inherit; }
  textarea { resize: vertical; min-height: 150px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; align-items: center; }
  .btn { cursor: pointer; border: 1px solid var(--border); background: #232942; color: var(--text); padding: 9px 14px; border-radius: 9px; font-size: 0.88rem; font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.success { background: #166534; border-color: #22c55e; color: #ecfdf5; }
  .drag-pill { cursor: grab; user-select: none; border: 2px dashed var(--accent); background: rgba(124,92,255,.16); color: #e4dcff; padding: 11px 16px; border-radius: 10px; font-weight: 700; display: inline-flex; align-items: center; gap: 8px; transition: transform .12s, background .12s; }
  .drag-pill:active { cursor: grabbing; transform: scale(.98); }
  .drag-pill.dragging { opacity: .65; background: rgba(34,197,94,.22); border-color: var(--accent2); }
  .preview-frame { width: 100%; height: 540px; border: 1px solid var(--border); border-radius: 10px; margin-top: 12px; background: #fff; display: none; }
  .site-frame { width: 100%; height: 680px; border: 1px solid var(--border); border-radius: 10px; margin-top: 12px; background: #fff; display: none; }
  .toast { position: fixed; bottom: 18px; right: 18px; background: #166534; color: #fff; padding: 10px 16px; border-radius: 10px; font-size: 0.9rem; display: none; box-shadow: 0 8px 24px rgba(0,0,0,.4); }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <h1>${escHtml(org)} — ${escHtml(pos)}</h1>
      <div class="meta">
        <span>${escHtml(loc)}</span>
        <span>Match: ${escHtml(score)}</span>
        <span>Channel: ${escHtml(channel === 'email' ? 'Direct Email' : 'Online Form')}</span>
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <span class="badge ${escHtml(dl.tone)}">${escHtml(dl.label)}</span>
      <span class="badge">${escHtml(channel === 'email' ? 'email-apply' : 'form-apply')}</span>
    </div>
  </div>

  ${formUrl ? `<div class="card" style="margin-bottom:18px">
    <h2>1. Application Website</h2>
    <p class="hint">Open the application form in a new tab (mobile) or side-by-side window (desktop), then rename &amp; drag or download your CV and Cover Letter below.</p>
    <input type="text" id="form-url-input" value="${escHtml(formUrl)}" readonly style="margin-bottom:10px;font-size:0.86rem;color:#c7d2fe"/>
    <div class="row">
      <a class="btn primary" href="${escHtml(formUrl)}" target="_blank" rel="noopener noreferrer" id="open-tab-link">Open Application Form</a>
      <button type="button" class="btn" id="open-form-btn">Side-by-Side Window (Desktop)</button>
      <button type="button" class="btn" data-copy="form-url-input">Copy Link</button>
      <button type="button" class="btn" id="toggle-site-frame">Try Embedded View Below</button>
    </div>
    <p class="hint" id="frame-note" style="margin-top:8px;display:none">Note: Many job portals (Greenhouse, Lever, Workday, Apple, etc.) block embedded frames for security. If the box below stays blank or says "refused to connect", tap <strong>Open Application Form</strong> above.</p>
    <iframe id="site-frame" class="site-frame" sandbox="allow-forms allow-scripts allow-same-origin allow-popups"></iframe>
  </div>` : ''}

  <div class="grid">
    <div class="card">
      <h2>2. Tailored CV (PDF)</h2>
      ${hasCv ? `<p class="hint">Rename the file if you like, then drag the purple pill directly into the CV upload box or click Download.</p>
      <label for="cv-name">File name</label>
      <input type="text" id="cv-name" value="${escHtml(safeCvName)}" spellcheck="false"/>
      <div class="row">
        <div class="drag-pill" id="drag-cv" draggable="true" title="Drag onto a file upload box or desktop">Drag CV PDF</div>
        <button type="button" class="btn success" id="dl-cv">Download CV</button>
        <button type="button" class="btn" id="view-cv">Preview PDF</button>
      </div>
      <iframe id="frame-cv" class="preview-frame" title="Tailored CV preview"></iframe>`
      : `<p class="hint">No tailored CV PDF attached yet.</p>`}
    </div>

    <div class="card">
      <h2>3. Tailored Cover Letter (PDF)</h2>
      ${hasCl ? `<p class="hint">Rename the file if you like, then drag the purple pill directly into the Cover Letter upload box or click Download.</p>
      <label for="cl-name">File name</label>
      <input type="text" id="cl-name" value="${escHtml(safeClName)}" spellcheck="false"/>
      <div class="row">
        <div class="drag-pill" id="drag-cl" draggable="true" title="Drag onto a file upload box or desktop">Drag Cover Letter PDF</div>
        <button type="button" class="btn success" id="dl-cl">Download Cover Letter</button>
        <button type="button" class="btn" id="view-cl">Preview PDF</button>
      </div>
      <iframe id="frame-cl" class="preview-frame" title="Cover letter preview"></iframe>`
      : `<p class="hint">No cover letter PDF attached for this job.</p>`}
    </div>
  </div>

  <div class="card">
    <h2>4. Application Email / Motivation Text</h2>
    ${recipient ? `<label for="email-to">Recipient</label><input type="text" id="email-to" value="${escHtml(recipient)}" readonly/>` : ''}
    <label for="email-subject" style="margin-top:10px">Subject</label>
    <input type="text" id="email-subject" value="${escHtml(subject)}" readonly/>
    <label for="email-body" style="margin-top:10px">Message</label>
    <textarea id="email-body" readonly>${escHtml(body)}</textarea>
    <div class="row">
      ${recipient ? `<button type="button" class="btn" data-copy="email-to">Copy Recipient</button>` : ''}
      <button type="button" class="btn" data-copy="email-subject">Copy Subject</button>
      <button type="button" class="btn primary" data-copy="email-body">Copy Message</button>
    </div>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>
const PACK = ${payloadJson};
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.style.display = 'block';
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2400);
}
function cleanPdfName(raw, fallback) {
  const base = String(raw || '').trim().replace(/[\\\\/:*?"<>|]+/g, '_').replace(/\\.pdf$/i, '');
  return (base || fallback.replace(/\\.pdf$/i, '')) + '.pdf';
}
function b64ToBlobUrl(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
}
function wirePdfCard({ base64, defaultName, inputId, dragId, dlId, viewId, frameId }) {
  if (!base64) return;
  const blobUrl = b64ToBlobUrl(base64);
  const dataUrl = 'data:application/pdf;base64,' + base64;
  const input = document.getElementById(inputId);
  const drag = document.getElementById(dragId);
  const dl = document.getElementById(dlId);
  const view = document.getElementById(viewId);
  const frame = document.getElementById(frameId);
  const currentName = () => cleanPdfName(input.value, defaultName);

  drag.addEventListener('dragstart', (e) => {
    const name = currentName();
    drag.classList.add('dragging');
    // Chrome/Edge DownloadURL allows dragging the file out with its renamed filename.
    e.dataTransfer.setData('DownloadURL', 'application/pdf:' + name + ':' + blobUrl);
    e.dataTransfer.setData('text/uri-list', dataUrl);
    e.dataTransfer.setData('text/plain', name);
    e.dataTransfer.effectAllowed = 'copy';
  });
  drag.addEventListener('dragend', () => drag.classList.remove('dragging'));

  dl.addEventListener('click', () => {
    const name = currentName();
    input.value = name;
    const a = document.createElement('a');
    a.href = blobUrl; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    showToast('Downloaded ' + name);
  });

  view.addEventListener('click', () => {
    if (frame.style.display === 'block') { frame.style.display = 'none'; view.textContent = 'Preview PDF'; }
    else { if (!frame.src) frame.src = blobUrl; frame.style.display = 'block'; view.textContent = 'Hide Preview'; }
  });
}
wirePdfCard({ base64: PACK.cvBase64, defaultName: PACK.cvDefaultName, inputId: 'cv-name', dragId: 'drag-cv', dlId: 'dl-cv', viewId: 'view-cv', frameId: 'frame-cv' });
wirePdfCard({ base64: PACK.coverLetterBase64, defaultName: PACK.clDefaultName, inputId: 'cl-name', dragId: 'drag-cl', dlId: 'dl-cl', viewId: 'view-cl', frameId: 'frame-cl' });

const openFormBtn = document.getElementById('open-form-btn');
if (openFormBtn && PACK.formUrl) {
  openFormBtn.addEventListener('click', () => {
    const win = window.open(PACK.formUrl, 'aih_apply_form', 'width=960,height=900,left=520,top=40,noopener');
    if (!win) window.location.href = PACK.formUrl;
  });
}
const toggleSite = document.getElementById('toggle-site-frame');
if (toggleSite && PACK.formUrl) {
  toggleSite.addEventListener('click', () => {
    const frame = document.getElementById('site-frame');
    const note = document.getElementById('frame-note');
    if (frame.style.display === 'block') {
      frame.style.display = 'none'; note.style.display = 'none'; toggleSite.textContent = 'Try Embedded View Below';
    } else {
      if (!frame.src) frame.src = PACK.formUrl;
      frame.style.display = 'block'; note.style.display = 'block'; toggleSite.textContent = 'Hide Embedded View';
    }
  });
}
for (const btn of document.querySelectorAll('[data-copy]')) {
  btn.addEventListener('click', async () => {
    const el = document.getElementById(btn.getAttribute('data-copy'));
    if (!el) return;
    try { await navigator.clipboard.writeText(el.value); showToast('Copied to clipboard'); }
    catch { el.select(); document.execCommand('copy'); showToast('Copied'); }
  });
}
</script>
</body>
</html>`;
}

export function buildReviewIssueBody({
  opportunity = {},
  job = {},
  draft = {},
  repo,
  folderPath,
  channel = 'email',
  mention = '',
  cvFileName = 'CV.pdf',
  coverLetterFileName = null,
  downloadUrls = {},
}) {
  const baseBlob = `https://github.com/${repo}/blob/main/${folderPath}`;
  const baseDownload = `https://github.com/${repo}/raw/refs/heads/main/${folderPath}`;
  const dlHtmlUrl = downloadUrls.html || `${baseDownload}/apply.html?download=`;
  const dlCvUrl = downloadUrls.cv || `${baseDownload}/${encodeURIComponent(cvFileName)}?download=`;
  const dlClUrl = coverLetterFileName ? (downloadUrls.coverLetter || `${baseDownload}/${encodeURIComponent(coverLetterFileName)}?download=`) : null;
  const formUrl = normalizeExternalUrl(opportunity.application_url) || normalizeExternalUrl(opportunity.source_url);
  const recipient = (draft.recipient && EMAIL_RE.test(draft.recipient) ? draft.recipient : null)
    || (opportunity.contact && EMAIL_RE.test(opportunity.contact) ? opportunity.contact : null);
  const subject = job.email_subject || draft.subject || `Application — ${opportunity.position || 'Internship'}`;
  const body = String(job.email_body || draft.body || '').replace(/```/g, "'''");
  const coverLetterText = String(job.cover_letter_text || '').trim().replace(/```/g, "'''");
  const loc = [opportunity.city, opportunity.country].filter((v) => v && v !== 'Unknown').join(', ') || 'Unknown';
  const score = Number.isFinite(opportunity.match_score) ? `${opportunity.match_score}/100` : '—';
  const deadline = opportunity.deadline || 'None listed';
  const ping = mention ? `@${mention} ` : '';

  const buttons = [
    `[![Download apply.html](https://img.shields.io/badge/Download-apply.html-7c5cff?style=for-the-badge)](${dlHtmlUrl})`,
    `[![Download CV PDF](https://img.shields.io/badge/Download-CV_PDF-22c55e?style=for-the-badge)](${dlCvUrl})`,
  ];
  if (dlClUrl) {
    buttons.push(`[![Download Cover Letter PDF](https://img.shields.io/badge/Download-Cover_Letter_PDF-0ea5e9?style=for-the-badge)](${dlClUrl})`);
  }

  const lines = [
    `${ping}New tailored application ready for review.`,
    '',
    '| Field | Value |',
    '|---|---|',
    `| **Organization** | ${opportunity.organization || '—'} |`,
    `| **Position** | ${opportunity.position || '—'} |`,
    `| **Channel** | \`${channel === 'email' ? 'email-apply' : 'form-apply'}\` |`,
    `| **Deadline** | **${deadline}** |`,
    `| **Location** | ${loc} |`,
    `| **Match Score** | ${score} |`,
    channel === 'email'
      ? `| **Recipient** | \`${recipient || 'Missing'}\` |`
      : `| **Application Form** | ${formUrl || '—'} |`,
    '',
    '### Direct Download Buttons',
    buttons.join(' '),
    '',
    '| File | Direct Download | View on GitHub |',
    '|---|---|---|',
    `| **Interactive HTML Workspace** *(open form, rename & drag PDFs)* | [⬇️ Download apply.html](${dlHtmlUrl}) | [View apply.html](${baseBlob}/apply.html) |`,
    `| **Tailored CV** | [⬇️ Download ${cvFileName}](${dlCvUrl}) | [View ${cvFileName}](${baseBlob}/${encodeURIComponent(cvFileName)}) |`,
  ];
  if (coverLetterFileName && dlClUrl) {
    lines.push(`| **Cover Letter** | [⬇️ Download ${coverLetterFileName}](${dlClUrl}) | [View ${coverLetterFileName}](${baseBlob}/${encodeURIComponent(coverLetterFileName)}) |`);
  }
  lines.push('');
  if (coverLetterText) {
    lines.push(
      '### Cover Letter Preview',
      '```text',
      coverLetterText,
      '```',
      ''
    );
  }
  if (channel === 'email') {
    lines.push(
      '### Email Preview',
      `**Subject:** ${subject}`,
      '',
      '```text',
      body,
      '```',
      '',
      '### How to decide from your phone',
      '- Comment **`approve`** to schedule and send (auto-balanced **50/50** across Sender 1 & Sender 2).',
      '- Comment **`reject`** to skip this opportunity.'
    );
  } else {
    lines.push(
      '### How to apply',
      `1. Click **Download apply.html** above ([direct download](${dlHtmlUrl})) and open it in Chrome/Edge to open the form, rename your files, and drag CV + Cover Letter into the upload boxes.`,
      `2. Direct form link: ${formUrl || '—'}`,
      '3. When submitted, comment **`done`** to close this issue (or **`reject`** to skip).'
    );
  }
  return lines.join('\n');
}

// Routes one ready application according to channel and auto_send_enabled.
export async function processReadyCandidate(candidate, deps) {
  const { autoSendEnabled, inboxConfigured, enqueueEmail, publishPrivateReview } = deps;
  if (candidate.channel === 'email' && autoSendEnabled) {
    const res = await enqueueEmail(candidate);
    if (res?.queued) return { outcome: 'auto_queued', result: res };
    return { outcome: 'skipped', reason: res?.reason || 'enqueue_failed' };
  }
  if (!inboxConfigured) return { outcome: 'skipped', reason: 'inbox_not_configured' };
  const published = await publishPrivateReview(candidate);
  return { outcome: candidate.channel === 'email' ? 'published_email' : 'published_form', result: published };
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

async function downloadStorage(objectPath) {
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/application-files/${encoded}`, {
    headers: supabaseHeaders(SERVICE_KEY),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('storage_download_failed');
  return Buffer.from(await response.arrayBuffer());
}

async function uploadStorage(objectPath, buffer, contentType = 'text/plain') {
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/application-files/${encoded}`, {
    method: 'POST',
    headers: { ...supabaseHeaders(SERVICE_KEY), 'Content-Type': contentType, 'x-upsert': 'true' },
    body: buffer,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('storage_upload_failed');
}

async function createSignedDownloadUrl(objectPath, downloadName, expiresIn = 30 * 24 * 60 * 60) {
  if (!objectPath) return null;
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/application-files/${encoded}`, {
    method: 'POST',
    headers: supabaseHeaders(SERVICE_KEY),
    body: JSON.stringify({ expiresIn }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) return null;
  const data = await response.json();
  if (!data?.signedURL) return null;
  const sep = data.signedURL.includes('?') ? '&' : '?';
  return `${SUPABASE_URL}/storage/v1${data.signedURL}${sep}download=${encodeURIComponent(downloadName)}`;
}

async function ghApi(repoPath, { method = 'GET', body } = {}) {
  const response = await fetch(`https://api.github.com${repoPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${INBOX_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-internship-hunter-inbox',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!response.ok) throw new Error(`github_http_${response.status}`);
  return data;
}

async function upsertGithubFile(repo, filePath, contentBuffer, message) {
  let sha;
  try {
    const existing = await ghApi(`/repos/${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`);
    sha = existing?.sha;
  } catch { /* new file */ }
  return ghApi(`/repos/${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'PUT',
    body: {
      message,
      content: contentBuffer.toString('base64'),
      ...(sha ? { sha } : {}),
    },
  });
}

async function main() {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.log('Inbox publisher: Supabase secrets not configured; skipped.');
    return;
  }
  const counts = { candidates: 0, auto_queued: 0, published_email: 0, published_form: 0, skipped: 0 };
  const errors = new Set();
  const inboxConfigured = Boolean(INBOX_REPO && INBOX_TOKEN);

  const profiles = await sbRest('cv_studio_profiles?select=user_id,cover_letter_mode,auto_send_enabled');
  for (const profile of profiles || []) {
    const userId = profile.user_id;
    const requireCoverLetter = profile.cover_letter_mode === 'always';
    const [opps, jobs, drafts, reviews, scheduled] = await Promise.all([
      sbRest(`opportunity_records?select=id,organization,position,city,country,deadline,match_score,contact,source_url,application_status,active&user_id=eq.${userId}&active=eq.true&application_status=eq.not_sent&order=deadline.asc.nullslast,match_score.desc.nullslast&limit=500`),
      sbRest(`cv_tailor_jobs?select=id,opportunity_id,pdf_path,attachment_name,cover_letter_path,cover_letter_name,cover_letter_text,email_subject,email_body,email_writer,finished_at&user_id=eq.${userId}&mode=eq.tailor&status=eq.done&order=finished_at.desc&limit=500`),
      sbRest(`email_drafts?select=id,opportunity_id,recipient,subject,body&user_id=eq.${userId}&is_current=eq.true&limit=500`),
      sbRest(`application_reviews?select=opportunity_id,status&user_id=eq.${userId}&limit=1000`),
      sbRest(`scheduled_emails?select=opportunity_id,status&user_id=eq.${userId}&status=in.(scheduled,sending,sent)&limit=1000`),
    ]);

    const reviewedSet = new Set((reviews || []).map((r) => r.opportunity_id));
    const scheduledSet = new Set((scheduled || []).map((s) => s.opportunity_id));
    const jobByOpp = new Map();
    for (const j of jobs || []) {
      if (j.opportunity_id && j.pdf_path && !jobByOpp.has(j.opportunity_id)) jobByOpp.set(j.opportunity_id, j);
    }
    const draftByOpp = new Map();
    for (const d of drafts || []) {
      if (d.opportunity_id && !draftByOpp.has(d.opportunity_id)) draftByOpp.set(d.opportunity_id, d);
    }

    let processed = 0;
    for (const opp of opps || []) {
      if (processed >= BATCH_LIMIT) break;
      if (reviewedSet.has(opp.id) || scheduledSet.has(opp.id)) continue;
      const job = jobByOpp.get(opp.id);
      if (!job) continue;
      if (requireCoverLetter && !job.cover_letter_path) continue;
      const draft = draftByOpp.get(opp.id) || {};
      const recipient = (draft.recipient && EMAIL_RE.test(draft.recipient) ? draft.recipient : null)
        || (opp.contact && EMAIL_RE.test(opp.contact) ? opp.contact : null);
      const channel = recipient ? 'email' : 'form';
      if (channel === 'email' && !job.email_body && !draft.body) continue;

      counts.candidates++;
      processed++;
      try {
        const res = await processReadyCandidate(
          { userId, opportunity: opp, job, draft, channel },
          {
            autoSendEnabled: Boolean(profile.auto_send_enabled),
            inboxConfigured,
            enqueueEmail: async (c) => sbRest('rpc/automation_enqueue_application_email', {
              method: 'POST',
              body: JSON.stringify({
                p_user_id: c.userId,
                p_opportunity_id: c.opportunity.id,
                p_cv_job_id: c.job.id,
                p_source: 'auto_send',
              }),
            }),
            publishPrivateReview: async (c) => {
              const cvBuf = await downloadStorage(c.job.pdf_path);
              const clBuf = c.job.cover_letter_path ? await downloadStorage(c.job.cover_letter_path) : null;
              const cvFileName = sanitizePdfName(c.job.attachment_name, 'CV.pdf');
              const clFileName = clBuf ? sanitizePdfName(c.job.cover_letter_name, 'Cover_Letter.pdf') : null;
              const folderPath = `reviews/${c.opportunity.id}`;

              await upsertGithubFile(INBOX_REPO, `${folderPath}/${cvFileName}`, cvBuf, `Add CV for ${c.opportunity.id}`);
              if (clBuf && clFileName) {
                await upsertGithubFile(INBOX_REPO, `${folderPath}/${clFileName}`, clBuf, `Add cover letter for ${c.opportunity.id}`);
              }
              const html = renderApplicationPackHtml({
                opportunity: c.opportunity,
                job: c.job,
                draft: c.draft,
                channel: c.channel,
                cvFileName,
                coverLetterFileName: clFileName || 'Cover_Letter.pdf',
                cvBase64: cvBuf.toString('base64'),
                coverLetterBase64: clBuf ? clBuf.toString('base64') : '',
              });
              const htmlBuf = Buffer.from(html, 'utf8');
              await upsertGithubFile(INBOX_REPO, `${folderPath}/apply.html`, htmlBuf, `Add interactive workspace for ${c.opportunity.id}`);

              // Upload apply.html to private Supabase Storage (text/plain with ?download=apply.html)
              // and mint 30-day signed download URLs so 1-tap phone downloads work even when mobile
              // Chrome is not signed into github.com.
              const htmlStoragePath = `${c.userId}/packs/${c.opportunity.id}/apply.html`;
              let htmlDownloadUrl = null;
              try {
                await uploadStorage(htmlStoragePath, htmlBuf, 'text/plain');
                htmlDownloadUrl = await createSignedDownloadUrl(htmlStoragePath, 'apply.html');
              } catch { /* fallback to GitHub raw URL */ }
              const [cvDownloadUrl, clDownloadUrl] = await Promise.all([
                createSignedDownloadUrl(c.job.pdf_path, cvFileName).catch(() => null),
                c.job.cover_letter_path && clFileName ? createSignedDownloadUrl(c.job.cover_letter_path, clFileName).catch(() => null) : null,
              ]);

              const dlTag = c.opportunity.deadline ? ` (Deadline: ${c.opportunity.deadline})` : '';
              const title = `[Review] ${c.opportunity.organization || 'Opportunity'} — ${c.opportunity.position || 'Internship'}${dlTag}`.slice(0, 240);
              const body = buildReviewIssueBody({
                opportunity: c.opportunity,
                job: c.job,
                draft: c.draft,
                repo: INBOX_REPO,
                folderPath,
                channel: c.channel,
                mention: INBOX_OWNER,
                cvFileName,
                coverLetterFileName: clFileName,
                downloadUrls: { html: htmlDownloadUrl, cv: cvDownloadUrl, coverLetter: clDownloadUrl },
              });
              const issue = await ghApi(`/repos/${INBOX_REPO}/issues`, {
                method: 'POST',
                body: {
                  title,
                  body,
                  labels: ['pending-approval', c.channel === 'email' ? 'email-apply' : 'form-apply'],
                },
              });
              await sbRest('application_reviews?on_conflict=user_id,opportunity_id', {
                method: 'POST',
                headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
                body: JSON.stringify({
                  user_id: c.userId,
                  opportunity_id: c.opportunity.id,
                  cv_job_id: c.job.id,
                  status: 'pending_review',
                  channel: c.channel,
                  github_repo: INBOX_REPO,
                  github_issue_number: issue.number,
                  github_issue_url: issue.html_url,
                }),
              });
              return { issue_number: issue.number };
            },
          }
        );
        if (res.outcome in counts) counts[res.outcome]++;
        else counts.skipped++;
      } catch (err) {
        counts.skipped++;
        errors.add(/^[a-z0-9_]+$/i.test(err?.message || '') ? err.message : 'publish_failed');
      }
    }
  }
  const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(`Inbox publisher: ${summary}${errors.size ? ` errors=${[...errors].join(',')}` : ''}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`Inbox publisher failed: ${/^[a-z0-9_]+$/i.test(err?.message || '') ? err.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
