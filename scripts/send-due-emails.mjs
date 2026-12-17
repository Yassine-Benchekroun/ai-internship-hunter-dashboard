// Sends scheduled emails whose time has come. Runs in GitHub Actions.
//
// Safety rules:
// - Only rows the owner scheduled in the dashboard are sent.
// - Each row is claimed atomically by the database, so it is sent at most once.
// - Mailbox app passwords come only from GitHub Actions secrets.
// - After a send, a frozen copy of every attached file and of the sent email
//   itself (.eml) is stored under <owner>/applications/email-<id>/ for the
//   Application History. A failed copy never turns a sent email into a
//   failed one.
// - Logs contain counts and error codes only (Actions logs are public on a
//   public repository): never addresses, subjects, bodies or file names.
import nodemailer from 'nodemailer';
import { createHash } from 'node:crypto';

const env = process.env;
const SUPABASE_URL = (env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
const BATCH = Math.min(Math.max(Number(env.OUTBOX_BATCH || 10), 1), 50);

export function supabaseHeaders(key) {
  const headers = { apikey: key, 'Content-Type': 'application/json' };
  // Legacy service_role keys are JWTs and also go in Authorization.
  if (!key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${key}`;
  return headers;
}

export function senderConfig(slot, source = env) {
  const password = source[`SENDER_${slot}_APP_PASSWORD`];
  if (!password) return null;
  return {
    address: String(source[`SENDER_${slot}_ADDRESS`] || '').trim().toLowerCase(),
    host: source[`SENDER_${slot}_SMTP_HOST`] || 'smtp.gmail.com',
    port: Number(source[`SENDER_${slot}_SMTP_PORT`] || 465),
    password
  };
}

export function safeErrorCode(error) {
  const code = String(error?.code || '').toUpperCase();
  const response = Number(error?.responseCode || 0);
  if (code === 'EAUTH' || response === 535 || response === 534) return 'smtp_auth_failed';
  if (code === 'EENVELOPE' || response === 550 || response === 553) return 'recipient_rejected';
  if (response === 421 || response === 450 || response === 451 || response === 452) return 'provider_rate_limited';
  if (code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'EDNS') return 'smtp_unreachable';
  if (error?.message === 'attachment_unavailable') return 'attachment_unavailable';
  return 'send_failed';
}

async function rpc(name, args) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: supabaseHeaders(SERVICE_KEY), body: JSON.stringify(args)
  });
  if (!response.ok) throw new Error(`rpc_${name}_http_${response.status}`);
  return response.json();
}

async function downloadAttachment(path) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/application-files/${encoded}`, {
    headers: supabaseHeaders(SERVICE_KEY)
  });
  if (!response.ok) throw new Error('attachment_unavailable');
  return Buffer.from(await response.arrayBuffer());
}

export function safeFileName(name, fallback) {
  const cleaned = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\.{2,}/g, '.').trim().slice(0, 150);
  return cleaned || fallback;
}

export function historyFolder(row) {
  return `${row.user_id}/applications/email-${row.id}`;
}

// Builds the exact MIME message once, so the copy kept in the history is
// byte for byte what the recipient received.
export async function composeMessage(mail) {
  const info = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' }).sendMail(mail);
  return { raw: info.message, messageId: info.messageId || null, envelope: info.envelope };
}

export async function sendOne(row, { transportFor, download, compose = composeMessage }) {
  const config = senderConfig(row.sender_slot);
  if (!config) return { ok: false, error: 'sender_password_missing' };
  // The mailbox password belongs to one address. Never let a dashboard row
  // point that password at a different address (e.g. another member's row).
  if (!config.address || config.address !== String(row.sender_address || '').trim().toLowerCase()) {
    return { ok: false, error: 'sender_not_authorized' };
  }
  const attachments = [];
  const files = [];
  if (row.attachment_path) {
    const filename = safeFileName(row.attachment_name, 'CV.pdf');
    const content = await download(row.attachment_path);
    attachments.push({ filename, content, contentType: 'application/pdf' });
    files.push({ kind: 'cv', file_name: filename, content, content_type: 'application/pdf' });
  }
  if (row.cover_letter_path) {
    const filename = safeFileName(row.cover_letter_name, 'Cover_Letter.pdf');
    const content = await download(row.cover_letter_path);
    attachments.push({ filename, content, contentType: 'application/pdf' });
    files.push({ kind: 'cover_letter', file_name: filename, content, content_type: 'application/pdf' });
  }
  const message = await compose({
    from: row.sender_name ? { name: row.sender_name, address: row.sender_address } : row.sender_address,
    to: row.recipient,
    subject: row.subject,
    text: row.body,
    attachments
  });
  const transport = transportFor(row.sender_address, config);
  const info = await transport.sendMail({ envelope: message.envelope, raw: message.raw });
  files.push({ kind: 'email', file_name: 'Sent email.eml', content: Buffer.from(message.raw), content_type: 'message/rfc822' });
  return { ok: true, messageId: message.messageId || info.messageId || null, files };
}

// Stores the copies; returns the file rows for automation_finish_email.
export async function storeHistoryFiles(row, files, upload) {
  const stored = [];
  const used = new Set();
  for (const file of files || []) {
    let name = file.file_name;
    for (let n = 2; used.has(name); n++) name = file.file_name.replace(/(\.[^.]*)?$/, ` (${n})$1`);
    used.add(name);
    const storagePath = `${historyFolder(row)}/${name}`;
    try {
      await upload(storagePath, file.content, file.content_type);
      stored.push({
        kind: file.kind, file_name: name, storage_path: storagePath, content_type: file.content_type,
        size_bytes: file.content.length, sha256: createHash('sha256').update(file.content).digest('hex')
      });
    } catch { /* the email was sent; a missing copy is reported in the log count */ }
  }
  return stored;
}

async function uploadHistoryFile(storagePath, content, contentType) {
  const encoded = storagePath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/application-files/${encoded}`, {
    method: 'POST',
    headers: { ...supabaseHeaders(SERVICE_KEY), 'Content-Type': contentType, 'x-upsert': 'true' },
    body: content
  });
  if (!response.ok) throw new Error(`history_upload_http_${response.status}`);
}

async function main() {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.log('Outbox: Supabase secrets are not configured; nothing to do.');
    return;
  }
  const transports = new Map();
  const transportFor = (address, config) => {
    if (!transports.has(address)) {
      transports.set(address, nodemailer.createTransport({
        host: config.host, port: config.port, secure: config.port === 465,
        auth: { user: address, pass: config.password }
      }));
    }
    return transports.get(address);
  };
  const counts = { claimed: 0, sent: 0, failed: 0, copies: 0, missingCopies: 0 };
  const errors = new Set();
  const rows = await rpc('automation_claim_due_emails', { p_limit: BATCH });
  counts.claimed = rows.length;
  for (const row of rows) {
    let result;
    try {
      result = await sendOne(row, { transportFor, download: downloadAttachment });
    } catch (error) {
      result = { ok: false, error: safeErrorCode(error) };
    }
    const stored = result.ok ? await storeHistoryFiles(row, result.files, uploadHistoryFile) : [];
    if (result.ok) { counts.copies += stored.length; counts.missingCopies += result.files.length - stored.length; }
    await rpc('automation_finish_email', {
      p_id: row.id, p_ok: result.ok, p_provider_message_id: result.messageId || null, p_error: result.error || null, p_files: stored
    });
    if (result.ok) counts.sent++; else { counts.failed++; errors.add(result.error); }
  }
  for (const transport of transports.values()) transport.close();
  console.log(`Outbox: claimed=${counts.claimed} sent=${counts.sent} failed=${counts.failed} history_copies=${counts.copies}${counts.missingCopies ? ` history_copies_missing=${counts.missingCopies}` : ''}${errors.size ? ` errors=${[...errors].join(',')}` : ''}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`Outbox run failed: ${/^[a-z0-9_]+$/.test(error.message) ? error.message : 'unexpected_error'}`);
    process.exitCode = 1;
  });
}
