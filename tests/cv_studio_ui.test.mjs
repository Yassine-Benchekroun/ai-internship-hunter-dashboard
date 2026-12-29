import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const OWNER = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

function fakeClient(tables, calls) {
  const query = (table) => {
    const result = () => ({ data: tables[table] || [], error: null });
    const q = {
      select() { return q; }, order() { return q; }, limit() { return q; }, eq() { return q; },
      maybeSingle: async () => ({ data: (tables[table] || [])[0] || null, error: null }),
      single: async () => ({ data: (tables[table] || [])[0] || null, error: null }),
      then(resolve) { resolve(result()); },
      insert(row) {
        calls.push(['insert', table, row]);
        const done = { error: null, data: { id: `${table}-new` } };
        return { select: () => ({ single: async () => done }), then: (resolve) => resolve(done) };
      },
      update(row) { calls.push(['update', table, row]); return { eq: () => Promise.resolve({ error: null }) }; },
      upsert(row, opts) { calls.push(['upsert', table, row, opts]); return Promise.resolve({ error: null }); },
      delete() { return { eq: () => Promise.resolve({ error: null }) }; }
    };
    return q;
  };
  return {
    auth: { getSession: async () => ({ data: { session: { user: { id: OWNER } } } }), onAuthStateChange() {} },
    from: query,
    storage: { from: () => ({ list: async () => ({ data: [{ name: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa-tailored-cv.pdf' }, { name: '11111111-1111-1111-1111-111111111111-CV.pdf' }], error: null }), upload: async () => ({ error: null }), createSignedUrl: async () => ({ data: { signedUrl: 'https://x' } }) }) }
  };
}

async function loadUi(tables, route = 'cv-studio') {
  const calls = [];
  const elements = { sidebar: { innerHTML: '' } };
  const el = (id, value, extra = {}) => (elements[id] = { value, files: [], ...extra });
  const context = {
    console, setTimeout, Promise, Date, Set, Math, Number, String, JSON, crypto, Uint8Array, Object, Array, RegExp, Error,
    state: { route, senderIdentityName: '' },
    navItems: [{ id: 'overview' }, { id: 'emails' }, { id: 'settings' }],
    routeHTML: () => 'other',
    pageIntro: (a, b, c, d = '') => `<h1>${b}</h1>${d}`,
    esc: (v) => String(v ?? '').replace(/[&<>'"]/g, (c) => `&#${c.charCodeAt(0)};`),
    icon: () => '', toast: (m, w) => calls.push(['toast', m, w]), modal: (...a) => calls.push(['modal', ...a]),
    closeModal() {}, confirmModal() {}, render() {},
    sidebarHTML: () => 'nav',
    document: { getElementById: (id) => elements[id] || (id === 'content' ? { innerHTML: '' } : null) }
  };
  context.window = context;
  context.globalThis = context;
  context.AIH_OWNER_USER_ID = OWNER;
  context.SUPABASE_CONFIG = { url: 'https://x.supabase.co', publishableKey: 'pk' };
  context.supabase = { createClient: () => fakeClient(tables, calls) };
  vm.createContext(context);
  for (const file of ['dist/cv-core.js', 'dist/cv-studio.js', 'dist/email-outbox.js']) vm.runInContext(await readFile(file, 'utf8'), context);
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 30));
  return { context, calls, el };
}

test('CV Studio imports the master LaTeX into a form and saves it unchanged', async () => {
  const tex = (await readFile('tests/fixtures/sample_master_cv.tex', 'utf8')).replace(/\r\n/g, '\n');
  const { context, calls, el } = await loadUi({ cv_studio_profiles: [], cv_tailor_jobs: [], email_drafts: [] });
  assert.ok(context.navItems.some((i) => i.id === 'cv-studio'));
  let html = context.routeHTML();
  assert.match(html, /Import your master CV/);
  el('cv-tex', tex);
  context.AIH_cvStudio.importTex();
  html = context.routeHTML();
  assert.match(html, /Master CV form/);
  assert.match(html, /ML Intern/);
  assert.match(html, /AI picks the most relevant/);
  context.AIH_cvStudio.setLimit('projects', 'max_entries', '2');
  el('cv-auto', '', { checked: true });
  await context.AIH_cvStudio.save();
  const upsert = calls.find((c) => c[0] === 'upsert' && c[1] === 'cv_studio_profiles');
  assert.equal(upsert[2].master_tex, tex);
  assert.equal(upsert[2].auto_tailor, true);
  assert.equal(upsert[2].form.sections.find((s) => s.id === 'projects').max_entries, 2);
});

test('a broken LaTeX file shows a clear error', async () => {
  const { context, el } = await loadUi({ cv_studio_profiles: [], cv_tailor_jobs: [], email_drafts: [] });
  el('cv-tex', '\\documentclass{article}\\begin{document}hello\\end{document}');
  context.AIH_cvStudio.importTex();
  assert.match(context.routeHTML(), /Could not read this LaTeX: No \\section/);
});

test('scheduling a draft with a tailored CV queues the job and makes the email wait', async () => {
  const tex = await readFile('tests/fixtures/sample_master_cv.tex', 'utf8');
  const form = (await import('../dist/cv-core.js'), globalThis.AIH_cvCore.parseMaster(tex));
  const tables = {
    cv_studio_profiles: [{ user_id: OWNER, form, auto_tailor: false }],
    cv_tailor_jobs: [],
    email_drafts: [{ id: 'd1', opportunity_id: 'o1', recipient: 'prof@example.org', subject: 'Internship', body: 'Hello', opportunity_records: { organization: 'Lab' } }],
    email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }],
    scheduled_emails: []
  };
  const { context, calls, el } = await loadUi(tables, 'emails');
  assert.doesNotMatch(context.routeHTML(), /tailored-cv\.pdf/, 'generated PDFs are not offered as manual files');
  context.AIH_outbox.compose({ draftId: 'd1' });
  const body = calls.find((c) => c[0] === 'modal')[3];
  assert.match(body, /id="outbox-tailored" checked/);
  el('outbox-to', 'prof@example.org'); el('outbox-subject', 'Internship'); el('outbox-body', 'Hello');
  el('outbox-when', '2027-01-05T09:30'); el('outbox-from', '1'); el('outbox-file', ''); el('outbox-upload', '');
  el('outbox-tailored', '', { checked: true });
  await context.AIH_outbox.saveCompose();
  const job = calls.find((c) => c[0] === 'insert' && c[1] === 'cv_tailor_jobs');
  assert.equal(job[2].opportunity_id, 'o1');
  assert.equal(job[2].email_draft_id, 'd1');
  assert.equal(job[2].model_size, '4b', 'the 4B is the default model');
  const email = calls.find((c) => c[0] === 'insert' && c[1] === 'scheduled_emails')[2];
  assert.equal(email.wait_for_cv, true);
  assert.equal(email.cv_job_id, 'cv_tailor_jobs-new');
  assert.equal(email.attachment_path, null);
});

test('a ready tailored CV is attached directly', async () => {
  const tables = {
    cv_studio_profiles: [{ user_id: OWNER, form: { version: 1, preamble: '', postamble: '', sections: [] } }],
    cv_tailor_jobs: [{ id: 'j9', opportunity_id: 'o1', mode: 'tailor', status: 'done', pdf_path: `${OWNER}/x-tailored-cv.pdf`, attachment_name: 'CV_Jane.pdf', report: { dropped: [], reverted: [], fallbacks: [] }, created_at: '2026-12-15T10:00:00Z' }],
    email_drafts: [{ id: 'd1', opportunity_id: 'o1', recipient: 'prof@example.org', subject: 'Internship', body: 'Hello' }],
    email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }],
    scheduled_emails: []
  };
  const { context, calls, el } = await loadUi(tables, 'emails');
  context.AIH_outbox.compose({ draftId: 'd1' });
  el('outbox-to', 'prof@example.org'); el('outbox-subject', 'Internship'); el('outbox-body', 'Hello');
  el('outbox-when', '2027-01-05T09:30'); el('outbox-from', '1'); el('outbox-file', ''); el('outbox-upload', '');
  el('outbox-tailored', '', { checked: true });
  await context.AIH_outbox.saveCompose();
  assert.ok(!calls.some((c) => c[0] === 'insert' && c[1] === 'cv_tailor_jobs'));
  const email = calls.find((c) => c[0] === 'insert' && c[1] === 'scheduled_emails')[2];
  assert.equal(email.attachment_path, `${OWNER}/x-tailored-cv.pdf`);
  assert.equal(email.attachment_name, 'CV_Jane.pdf');
  assert.equal(email.wait_for_cv, false);
  context.state.route = 'cv-studio';
  assert.match(context.routeHTML(), /Fact check: clean/);
});

test('the member picks the 4B or the 14B for new CVs', async () => {
  const tables = {
    cv_studio_profiles: [{ user_id: OWNER, form: { version: 1, preamble: '', postamble: '', sections: [] }, model_size: '4b' }],
    cv_tailor_jobs: [{ id: 'j1', opportunity_id: 'o1', mode: 'tailor', status: 'queued', model_size: '14b', created_at: '2026-12-17T10:00:00Z', opportunity_records: { organization: 'Lab' } }],
    email_drafts: [{ id: 'd1', opportunity_id: 'o2', opportunity_records: { organization: 'Lab B', position: 'Intern' } }]
  };
  const { context, calls } = await loadUi(tables);
  const html = context.routeHTML();
  assert.match(html, /id="cv-model"/);
  assert.match(html, /<option value="4b" selected>4B model/);
  assert.match(html, /14B model/, 'a queued CV shows the model it asked for');
  await context.AIH_cvStudio.setModel('14b');
  assert.equal(JSON.stringify(calls.find((c) => c[0] === 'update' && c[1] === 'cv_studio_profiles')[2]), '{"model_size":"14b"}');
  assert.match(context.routeHTML(), /<option value="14b" selected>/);
  await context.AIH_cvStudio.queue('o2');
  assert.equal(calls.find((c) => c[0] === 'insert' && c[1] === 'cv_tailor_jobs')[2].model_size, '14b');
});

test('auto-send toggle updates cv_studio_profiles.auto_send_enabled and explains ON/OFF behavior', async () => {
  const tables = {
    cv_studio_profiles: [{ user_id: OWNER, form: { version: 1, preamble: '', postamble: '', sections: [] }, auto_tailor: true, auto_send_enabled: false }],
    cv_tailor_jobs: [],
    email_drafts: []
  };
  const { context, calls } = await loadUi(tables);
  const offHtml = context.routeHTML();
  assert.match(offHtml, /id="cv-auto-send"/);
  assert.match(offHtml, /<strong>OFF<\/strong>.*private GitHub inbox/);

  await context.AIH_cvStudio.setAutoSend(true);
  const updOn = calls.find((c) => c[0] === 'update' && c[1] === 'cv_studio_profiles' && c[2].auto_send_enabled === true);
  assert.ok(updOn, 'auto_send_enabled updated to true');
  const onHtml = context.routeHTML();
  assert.match(onHtml, /id="cv-auto-send" checked/);
  assert.match(onHtml, /<strong>ON<\/strong>.*automatically/);

  await context.AIH_cvStudio.setAutoSend(false);
  const updOff = calls.find((c) => c[0] === 'update' && c[1] === 'cv_studio_profiles' && c[2].auto_send_enabled === false);
  assert.ok(updOff, 'auto_send_enabled updated back to false');
});
