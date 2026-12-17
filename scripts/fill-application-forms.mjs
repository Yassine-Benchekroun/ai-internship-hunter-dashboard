// Fills online application forms for you, then stops so you can check the
// form and press Submit yourself. Runs on your own computer, in a visible
// browser window (Microsoft Edge or Google Chrome).
//
// What it does for each posting marked "Apply via online form":
// 1. Opens the posting's form (Greenhouse, Lever, Ashby, Workday,
//    SmartRecruiters and most company forms).
// 2. Attaches the tailored CV (and cover letter, if one was written) from
//    CV Studio.
// 3. Fills the fields it can answer from your profile file and the answers
//    you saved, and highlights in orange every question it left for you.
// 4. Waits. You review, fix, and press Submit in the browser yourself.
//
// What it never does:
// - press Submit (or any send/confirm button) on a form;
// - type a password, create an account, or touch a CAPTCHA or "are you
//   human" check (it pauses and lets you handle it, or skip);
// - open job boards whose terms forbid bots (LinkedIn, Indeed, ReKrute...);
// - invent an answer: unknown questions stay empty for you.
//
// Usage (from the repository folder):
//   node scripts/fill-application-forms.mjs --init        writes .form-filler/profile.json to review
//   node scripts/fill-application-forms.mjs                 next 5 postings, best match first
//   node scripts/fill-application-forms.mjs --limit 10
//   node scripts/fill-application-forms.mjs --id <opportunity id>
//   node scripts/fill-application-forms.mjs --url <form url> --cv <file.pdf>   any form, no database
// Options: --browser msedge|chrome (default: msedge on Windows, chrome elsewhere)
//
// Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env (never committed)
// for postings, CV files and marking a posting as sent.
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, platform } from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockedHost, detectAts, formUrl, draftProfile } from './form-filler/fields.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = path.join(root, '.form-filler');
const profilePath = path.join(workDir, 'profile.json');
const FORM_CONTACT = 'Apply via online form';
const BANNER = 'Filled by your form helper. Check every field: green = filled from your profile, orange = needs you. Then press Submit yourself.';

export function parseArgs(argv) {
  const args = { limit: 5 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--init') args.init = true;
    else if (a === '--limit') args.limit = Math.min(Math.max(Number(argv[++i]) || 5, 1), 50);
    else if (a === '--id') args.id = argv[++i];
    else if (a === '--url') args.url = argv[++i];
    else if (a === '--cv') args.cv = argv[++i];
    else if (a === '--cover-letter') args.coverLetter = argv[++i];
    else if (a === '--browser') args.browser = argv[++i];
    else throw new Error(`unknown option ${a}`);
  }
  return args;
}

async function loadDotEnv() {
  let text;
  try { text = await readFile(path.join(root, '.env'), 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

function supabase() {
  const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
  if (!base || !key) return null;
  const headers = { apikey: key, 'Content-Type': 'application/json' };
  if (!key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${key}`;
  const rest = async (p, init = {}) => {
    const r = await fetch(`${base}/rest/v1/${p}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
    if (!r.ok) throw new Error(`supabase_${r.status}`);
    return r.status === 204 ? null : r.json();
  };
  const download = async (objectPath, dest) => {
    const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
    const r = await fetch(`${base}/storage/v1/object/application-files/${encoded}`, { headers });
    if (!r.ok) throw new Error(`storage_${r.status}`);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, Buffer.from(await r.arrayBuffer()));
    return dest;
  };
  return { rest, download };
}

const exists = p => access(p).then(() => true, () => false);
const safeName = name => String(name || 'file.pdf').replace(/[^\w .()-]+/g, '_').slice(0, 120);

async function init(db) {
  await mkdir(workDir, { recursive: true });
  if (await exists(profilePath)) { console.log(`${path.relative(root, profilePath)} already exists. Edit it, then set "reviewed": true.`); return; }
  let master = '';
  if (db) {
    const rows = await db.rest('master_cv_versions?select=content&is_current=eq.true&limit=1');
    master = rows[0]?.content ?? '';
  }
  await writeFile(profilePath, `${JSON.stringify(draftProfile(master), null, 2)}\n`);
  console.log(`Wrote ${path.relative(root, profilePath)}${master ? ' from your master CV' : ''}.`);
  console.log('Open it, correct every value, fill the answers you want reused, then set "reviewed": true.');
}

async function loadProfile() {
  let profile;
  try { profile = JSON.parse(await readFile(profilePath, 'utf8')); } catch {
    throw new Error('No profile yet. Run: node scripts/fill-application-forms.mjs --init');
  }
  if (profile.reviewed !== true) throw new Error(`Review ${path.relative(root, profilePath)} and set "reviewed": true first.`);
  return profile;
}

async function postings(db, args) {
  if (args.url) return [{ id: null, organization: '', position: '', source_url: args.url }];
  if (!db) throw new Error('missing_supabase_configuration (add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to .env)');
  const select = 'select=id,organization,position,source_url,match_score';
  if (args.id) return db.rest(`opportunity_records?${select}&id=eq.${encodeURIComponent(args.id)}`);
  return db.rest(`opportunity_records?${select}&contact=eq.${encodeURIComponent(FORM_CONTACT)}&application_status=in.(not_sent,ready)&active=not.is.false&order=match_score.desc.nullslast&limit=${args.limit}`);
}

async function filesFor(db, posting, args, profile) {
  const files = {};
  if (args.cv) files.cv = path.resolve(args.cv);
  if (args.coverLetter) files.cover_letter = path.resolve(args.coverLetter);
  if (!files.cv && db && posting.id) {
    const [job] = await db.rest(`cv_tailor_jobs?select=pdf_path,attachment_name,cover_letter_path,cover_letter_name&opportunity_id=eq.${posting.id}&pdf_path=not.is.null&order=finished_at.desc.nullslast&limit=1`);
    const dir = path.join(workDir, 'files', posting.id);
    if (job?.pdf_path) files.cv = await db.download(job.pdf_path, path.join(dir, safeName(job.attachment_name || 'CV.pdf')));
    if (job?.cover_letter_path && !files.cover_letter) files.cover_letter = await db.download(job.cover_letter_path, path.join(dir, safeName(job.cover_letter_name || 'Cover letter.pdf')));
  }
  if (!files.cv && profile.default_cv_path) files.cv = path.resolve(profile.default_cv_path);
  return files;
}

async function launch(browserName) {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); } catch {
    throw new Error('playwright-core is not installed. Run: npm install');
  }
  const channel = browserName || (platform === 'win32' ? 'msedge' : 'chrome');
  // A separate profile kept between runs, so sign-ins to Workday and other
  // career sites stay signed in. Your everyday browser profile is not used.
  return chromium.launchPersistentContext(path.join(workDir, 'browser'), {
    channel, headless: false, viewport: null, acceptDownloads: false,
  });
}

function printReport(report) {
  const parts = [];
  if (report.uploaded.length) parts.push(`attached ${report.uploaded.map(w => w === 'cv' ? 'CV' : 'cover letter').join(' and ')}`);
  parts.push(`filled ${report.filled.length} field${report.filled.length === 1 ? '' : 's'}`);
  if (report.skippedFilled) parts.push(`kept ${report.skippedFilled} already filled`);
  console.log(`  ${parts.join(', ')}.`);
  if (report.ask.length) {
    console.log(`  ${report.ask.length} left for you (orange in the browser):`);
    for (const a of report.ask.slice(0, 15)) console.log(`   - ${a.label || '(unlabelled field)'}${a.required ? ' *' : ''}`);
    if (report.ask.length > 15) console.log(`   - and ${report.ask.length - 15} more`);
  }
}

async function main() {
  await loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const db = supabase();
  if (args.init) return init(db);
  const profile = await loadProfile();
  const list = await postings(db, args);
  if (!list.length) { console.log('No postings marked "Apply via online form" are waiting.'); return; }
  const rl = createInterface({ input: stdin, output: stdout });
  const context = await launch(args.browser);
  const learned = new Map();
  await context.exposeBinding('aihRemember', (_source, label, value) => {
    if (typeof label === 'string' && label && typeof value === 'string' && value && value.length <= 2000) learned.set(label, value);
  });
  const page = context.pages()[0] ?? await context.newPage();
  const summary = { submitted: 0, skipped: 0 };
  try {
    for (const [index, posting] of list.entries()) {
      const title = [posting.organization, posting.position].filter(Boolean).join(' — ') || posting.source_url;
      console.log(`\n[${index + 1}/${list.length}] ${title}`);
      const blocked = blockedHost(posting.source_url);
      if (blocked) { console.log(`  Skipped: ${blocked} forbids automated access. Apply there yourself.`); summary.skipped++; continue; }
      const url = formUrl(posting.source_url);
      if (!url) { console.log('  Skipped: no https link to a form.'); summary.skipped++; continue; }
      let files;
      try { files = await filesFor(db, posting, args, profile); } catch (error) { console.log(`  Could not fetch the CV (${error.message}).`); files = {}; }
      if (!files.cv) console.log('  No tailored CV found: attach one yourself, or queue it in CV Studio first.');
      console.log(`  ${detectAts(url)} form: ${url}`);
      try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch { console.log('  The page did not load.'); }
      await page.waitForTimeout(2500);
      const { openFormIfHidden, fillPage, scanPage } = await import('./form-filler/browser.mjs');
      const first = await scanPage(page);
      if (first.closed) { console.log('  This posting looks closed. Skipping.'); summary.skipped++; continue; }
      await openFormIfHidden(page);
      learned.clear();
      let answer = 'f';
      while (answer === 'f') {
        const report = await fillPage(page, profile, files, { banner: BANNER });
        if (report.stop === 'bot_check') console.log('  The site shows a human-verification check. Complete it yourself in the browser if you want to continue, then type f.');
        else if (report.stop === 'sign_in') console.log('  The site asks you to sign in or create an account. Do that yourself in the browser, then type f to fill the form.');
        else printReport(report);
        answer = (await rl.question('  Review the form and press Submit yourself. Then type  s = I submitted it,  f = fill again (next step),  n = next posting,  q = quit: ')).trim().toLowerCase()[0] || 'n';
      }
      if (learned.size) {
        console.log('  Answers you typed for questions it could not fill:');
        for (const [label, value] of learned) console.log(`   - ${label}: ${value.slice(0, 80)}`);
        const save = (await rl.question('  Save these so they are filled for you next time? (y/n): ')).trim().toLowerCase();
        if (save === 'y') {
          profile.answers = [...(profile.answers ?? []).filter(a => !learned.has(a.match)), ...[...learned].map(([match, value]) => ({ match: match.toLowerCase(), answer: value }))];
          await writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`);
        }
      }
      if (answer === 's') {
        summary.submitted++;
        if (db && posting.id) {
          await db.rest(`opportunity_records?id=eq.${posting.id}`, { method: 'PATCH', body: JSON.stringify({ application_status: 'sent', sent: true, sent_date: new Date().toISOString().slice(0, 10) }) })
            .then(() => console.log('  Marked as sent in your dashboard.'), error => console.log(`  Could not mark it as sent (${error.message}).`));
        }
      } else summary.skipped++;
      if (answer === 'q') break;
    }
  } finally {
    rl.close();
    await context.close().catch(() => {});
  }
  console.log(`\nDone: ${summary.submitted} submitted by you, ${summary.skipped} skipped or left for later.`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('fill-application-forms.mjs')) {
  main().catch(error => { console.error(error.message); process.exit(1); });
}
