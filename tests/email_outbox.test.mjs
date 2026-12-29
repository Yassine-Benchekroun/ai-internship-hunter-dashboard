import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { safeErrorCode, sendOne, senderConfig, supabaseHeaders, storeHistoryFiles, safeFileName } from '../scripts/send-due-emails.mjs';

const OWNER = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

function fakeClient(tables, calls) {
  const query = (table) => {
    const q = {
      _table: table,
      select() { return q; }, order() { return q; }, limit() { return q; }, eq() { return q; },
      then(resolve) { resolve({ data: tables[table] || [], error: null }); },
      insert(row) { calls.push(['insert', table, row]); return Promise.resolve({ error: null }); },
      update(row) { calls.push(['update', table, row]); return { eq: () => Promise.resolve({ error: null }) }; },
      upsert(row, opts) { calls.push(['upsert', table, row, opts]); return Promise.resolve({ error: null }); },
      delete() { calls.push(['delete', table]); const d = { eq: (k, v) => { calls.push(['delete-eq', table, k, v]); return d; }, then: (resolve) => resolve({ error: null }) }; return d; }
    };
    return q;
  };
  return {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: OWNER } } } }),
      onAuthStateChange() {}
    },
    from: query,
    storage: { from: () => ({ list: async () => ({ data: [{ name: '11111111-1111-1111-1111-111111111111-CV.pdf' }], error: null }), upload: async () => ({ error: null }) }) }
  };
}

async function loadUi(tables) {
  const calls = [];
  const elements = { sidebar: { innerHTML: 'stale' } };
  const el = (id, value) => (elements[id] = { value, files: [] });
  const context = {
    console, setTimeout, Promise, Date, Set, Math, Number, String, crypto,
    state: { route: 'emails', senderIdentityName: '' },
    navItems: [{ id: 'overview' }, { id: 'application-history' }, { id: 'settings' }],
    routeHTML: () => 'other',
    pageIntro: (a, b, c, d) => `<h1>${b}</h1>${d}`,
    esc: (v) => String(v ?? '').replace(/[&<>'"]/g, (c) => `&#${c.charCodeAt(0)};`),
    icon: () => '', toast: (m) => calls.push(['toast', m]), modal: (...a) => calls.push(['modal', ...a]),
    closeModal() {}, confirmModal() {}, render() {},
    sidebarHTML: () => 'nav:' + context.navItems.map((i) => i.id).join(','),
    document: { getElementById: (id) => elements[id] || (id === 'content' ? { innerHTML: '' } : null) }
  };
  context.window = context;
  context.AIH_OWNER_USER_ID = OWNER;
  context.SUPABASE_CONFIG = { url: 'https://x.supabase.co', publishableKey: 'pk' };
  context.supabase = { createClient: () => fakeClient(tables, calls) };
  vm.createContext(context);
  vm.runInContext(await readFile('dist/email-outbox.js', 'utf8'), context);
  return { context, calls, el, elements };
}

test('outbox page is added to navigation and renders owner data safely', async () => {
  const { context } = await loadUi({
    email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }],
    scheduled_emails: [{ id: 'e1', sender_slot: 1, recipient: 'lab@example.org', subject: '<b>Hi</b>', status: 'failed', last_error: 'smtp_auth_failed', send_at: '2027-01-05T09:00:00Z' }],
    email_drafts: [{ id: 'd1', recipient: 'prof@example.org', subject: 'Research internship', opportunity_records: { organization: 'Lab', position: 'Intern' } }]
  });
  assert.ok(context.navItems.some((i) => i.id === 'emails'));
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  const html = context.routeHTML();
  assert.match(html, /Sender accounts/);
  assert.match(html, /apps1@example.org/);
  assert.match(html, /Review &amp; schedule/);
  assert.match(html, /Sender login failed/);
  assert.doesNotMatch(html, /<b>Hi<\/b>/, 'subjects are escaped');
  assert.doesNotMatch(html, /password"\s/i, 'no password field in the page');
  context.state.route = 'overview';
  assert.equal(context.routeHTML(), 'other');
});

test('scheduling an AI draft saves a scheduled row for the chosen sender and time', async () => {
  const { context, calls, el } = await loadUi({
    email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }, { slot: 2, email_address: 'apps2@example.org', daily_limit: 10 }],
    scheduled_emails: [],
    email_drafts: [{ id: 'd1', opportunity_id: 'o1', recipient: 'prof@example.org', subject: 'Research internship', body: 'Dear Professor', opportunity_records: {} }]
  });
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  context.AIH_outbox.compose({ draftId: 'd1' });
  el('outbox-to', 'prof@example.org'); el('outbox-subject', 'Research internship'); el('outbox-body', 'Dear Professor');
  el('outbox-when', '2027-01-05T09:30'); el('outbox-from', '2'); el('outbox-file', `${OWNER}/11111111-1111-1111-1111-111111111111-CV.pdf`); el('outbox-upload', '');
  await context.AIH_outbox.saveCompose();
  const insert = calls.find((c) => c[0] === 'insert' && c[1] === 'scheduled_emails');
  assert.ok(insert, 'row inserted');
  const row = insert[2];
  assert.equal(row.status, 'scheduled');
  assert.equal(row.sender_slot, 2);
  assert.equal(row.email_draft_id, 'd1');
  assert.equal(row.opportunity_id, 'o1');
  assert.equal(row.attachment_name, 'CV.pdf');
  assert.equal(row.send_at, new Date('2027-01-05T09:30').toISOString());
});

test('sender accounts store addresses only, never passwords', async () => {
  const { context, calls, el } = await loadUi({ email_sender_accounts: [], scheduled_emails: [], email_drafts: [] });
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  el('outbox-sender-1-email', 'apps1@example.org'); el('outbox-sender-1-name', 'Applicant'); el('outbox-sender-1-limit', '500');
  await context.AIH_outbox.saveSender(1);
  const upsert = calls.find((c) => c[0] === 'upsert');
  assert.deepEqual(Object.keys(upsert[2]).sort(), ['daily_limit', 'display_name', 'email_address', 'enabled', 'slot', 'user_id']);
  assert.equal(upsert[2].daily_limit, 100, 'limit is capped');
});

test('up to three senders can be added, saved and removed', async () => {
  const { context, calls, el } = await loadUi({
    email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }],
    scheduled_emails: [], email_drafts: []
  });
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  let html = context.routeHTML();
  assert.match(html, /Sender accounts \(1 of 3\)/);
  assert.match(html, /AIH_outbox.addSender\(\)/);
  assert.doesNotMatch(html, /outbox-sender-2-email/, 'only saved senders are shown at first');
  context.AIH_outbox.addSender();
  context.AIH_outbox.addSender();
  html = context.routeHTML();
  assert.match(html, /outbox-sender-2-email/);
  assert.match(html, /outbox-sender-3-email/);
  assert.doesNotMatch(html, /AIH_outbox.addSender\(\)/, 'no add button once three are shown');
  context.AIH_outbox.addSender();
  assert.ok(calls.some((c) => c[0] === 'toast' && /at most 3/.test(c[1])), 'a fourth sender is refused');
  el('outbox-sender-3-email', 'apps3@example.org'); el('outbox-sender-3-name', 'Applicant'); el('outbox-sender-3-limit', '12');
  await context.AIH_outbox.saveSender(3);
  const upsert = calls.find((c) => c[0] === 'upsert');
  assert.equal(upsert[2].slot, 3);
  assert.equal(upsert[2].email_address, 'apps3@example.org');
  context.AIH_outbox.closeSlot(2);
  assert.doesNotMatch(context.routeHTML(), /outbox-sender-2-email/);
  let confirmed;
  context.confirmModal = (t, txt, label, fn) => { confirmed = fn; };
  context.AIH_outbox.removeSender(1);
  await confirmed();
  assert.ok(calls.some((c) => c[0] === 'delete' && c[1] === 'email_sender_accounts'));
  assert.ok(calls.some((c) => c[0] === 'delete-eq' && c[2] === 'slot' && c[3] === 1));
  assert.ok(calls.some((c) => c[0] === 'delete-eq' && c[2] === 'user_id' && c[3] === OWNER));
});

test('compose offers sender 3 and refreshes the sidebar link on load', async () => {
  const { context, calls, elements } = await loadUi({
    email_sender_accounts: [{ slot: 3, email_address: 'apps3@example.org', daily_limit: 10 }],
    scheduled_emails: [], email_drafts: []
  });
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  context.AIH_outbox.compose({});
  const modal = calls.find((c) => c[0] === 'modal');
  assert.match(modal[3], /<option value="3" selected>apps3@example.org<\/option>/);
  assert.match(modal[3], /<option value="1" disabled>/);
  assert.match(elements.sidebar.innerHTML, /emails/, 'sidebar re-rendered with the Email Outbox link');
});

test('worker sends with the slot password and attaches the CV', async () => {
  process.env.SENDER_1_APP_PASSWORD = 'test-app-password';
  process.env.SENDER_1_ADDRESS = 'Apps1@example.org';
  assert.deepEqual(await sendOne({ sender_slot: 1, sender_address: 'someone-else@example.org' }, {}), { ok: false, error: 'sender_not_authorized' });
  const sent = [];
  const result = await sendOne(
    { sender_slot: 1, sender_address: 'apps1@example.org', sender_name: 'Applicant', recipient: 'lab@example.org', subject: 'S', body: 'B', attachment_path: 'u/cv.pdf', attachment_name: 'CV.pdf' },
    {
      transportFor: (address, config) => { assert.equal(config.password, 'test-app-password'); assert.equal(config.host, 'smtp.gmail.com'); return { sendMail: async (m) => { sent.push(m); return { messageId: 'm1' }; } }; },
      download: async () => Buffer.from('%PDF')
    });
  assert.equal(result.ok, true);
  assert.match(result.messageId, /@/, 'message id comes from the composed message');
  const raw = sent[0].raw.toString();
  assert.match(raw, /filename=CV\.pdf|filename="CV\.pdf"/);
  assert.match(raw, /To: lab@example\.org/);
  assert.deepEqual(sent[0].envelope, { from: 'apps1@example.org', to: ['lab@example.org'] });
  assert.deepEqual(result.files.map(f => f.kind), ['cv', 'email']);
  assert.equal(result.files[1].content.toString(), raw, 'history keeps the exact sent message');
  delete process.env.SENDER_1_APP_PASSWORD;
  delete process.env.SENDER_1_ADDRESS;
  assert.deepEqual(await sendOne({ sender_slot: 2 }, {}), { ok: false, error: 'sender_password_missing' });
  assert.deepEqual(await sendOne({ sender_slot: 3 }, {}), { ok: false, error: 'sender_password_missing' });
});

test('sent files are copied into the application history folder', async () => {
  const row = { id: 'e1', user_id: 'u1' };
  const uploads = [];
  const files = [
    { kind: 'cv', file_name: 'CV.pdf', content: Buffer.from('%PDF-cv'), content_type: 'application/pdf' },
    { kind: 'cover_letter', file_name: 'CV.pdf', content: Buffer.from('%PDF-cl'), content_type: 'application/pdf' },
    { kind: 'email', file_name: 'Sent email.eml', content: Buffer.from('raw'), content_type: 'message/rfc822' }
  ];
  const stored = await storeHistoryFiles(row, files, async (p, content, type) => {
    if (type === 'message/rfc822') throw new Error('storage down');
    uploads.push(p);
  });
  assert.deepEqual(uploads, ['u1/applications/email-e1/CV.pdf', 'u1/applications/email-e1/CV (2).pdf']);
  assert.equal(stored.length, 2, 'a failed copy is skipped, not fatal');
  assert.equal(stored[0].sha256.length, 64);
  assert.equal(stored[0].size_bytes, 7);
  assert.equal(safeFileName('../a/b:c.pdf', 'x'), '._a_b_c.pdf');
  assert.equal(safeFileName('', 'CV.pdf'), 'CV.pdf');
});

test('worker errors and keys are mapped safely', () => {
  assert.equal(safeErrorCode({ code: 'EAUTH' }), 'smtp_auth_failed');
  assert.equal(safeErrorCode({ responseCode: 550 }), 'recipient_rejected');
  assert.equal(safeErrorCode(new Error('something with an address a@b.c')), 'send_failed');
  assert.equal(supabaseHeaders('sb_secret_x').Authorization, undefined);
  assert.equal(supabaseHeaders('eyJ.jwt').Authorization, 'Bearer eyJ.jwt');
  assert.equal(senderConfig(1, {}), null);
});

test('automation workflow never prints secrets and keeps the schedule alive', async () => {
  const workflow = await readFile('.github/workflows/automation.yml', 'utf8');
  assert.match(workflow, /\*\/15 \* \* \* \*/);
  assert.match(workflow, /actions\/workflows\/automation.yml\/enable/);
  assert.doesNotMatch(workflow, /echo .*secrets\./);
  const script = await readFile('scripts/send-due-emails.mjs', 'utf8');
  assert.doesNotMatch(script, /console\.log\([^)]*(recipient|subject|body|sender_address)/);
});

test('outbox waits for the invite check instead of asking a signed-in owner to sign in', async () => {
  const { context } = await loadUi({ email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }], scheduled_emails: [], email_drafts: [] });
  // Invite check still running: membership enforced, access not loaded yet.
  context.__AIH_MEMBERSHIP_ENFORCED = true;
  context.__AIH_MEMBER_ACCESS = null;
  context.AIH_isOwnerSession = () => Boolean(context.__AIH_MEMBER_ACCESS);
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(context.routeHTML(), /Loading outbox/);
  assert.doesNotMatch(context.routeHTML(), /Sign in as the owner/);
  context.__AIH_MEMBER_ACCESS = { member: true, role: 'admin' };
  context.__AIH_OWNER_SESSION = { id: OWNER };
  await new Promise((r) => setTimeout(r, 600));
  assert.match(context.routeHTML(), /apps1@example.org/);
});

test('outbox reloads when the owner is confirmed after a signed-out first load', async () => {
  const { context } = await loadUi({ email_sender_accounts: [{ slot: 1, email_address: 'apps1@example.org', daily_limit: 10 }], scheduled_emails: [], email_drafts: [] });
  context.AIH_isOwnerSession = () => Boolean(context.__AIH_OWNER_SESSION);
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(context.routeHTML(), /Sign in as the owner/);
  context.__AIH_OWNER_SESSION = { id: OWNER };
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(context.routeHTML(), /apps1@example.org/);
});

test('drafts sort by soonest deadline first, show review badges, and one-click approve balances 50/50 across senders', async () => {
  const senders = [
    { slot: 1, email_address: 'apps1@example.org', daily_limit: 2, enabled: true },
    { slot: 2, email_address: 'apps2@example.org', daily_limit: 2, enabled: true }
  ];
  const { context, calls } = await loadUi({
    email_sender_accounts: senders,
    scheduled_emails: [
      { id: 'e0', sender_slot: 1, status: 'scheduled', send_at: '2026-12-29T10:00:00Z', created_at: '2026-12-29T09:00:00Z' }
    ],
    email_drafts: [
      { id: 'd-none', opportunity_id: 'o-none', recipient: 'a@example.org', subject: 'No deadline', body: 'Body A', opportunity_records: { organization: 'NoDL Lab', position: 'Intern', deadline: null } },
      { id: 'd-late', opportunity_id: 'o-late', recipient: 'b@example.org', subject: 'Later', body: 'Body B', opportunity_records: { organization: 'Later Lab', position: 'Intern', deadline: '2027-02-15' } },
      { id: 'd-soon', opportunity_id: 'o-soon', recipient: 'c@example.org', subject: 'Soonest', body: 'Body C', opportunity_records: { organization: 'Soon Lab', position: 'Intern', deadline: '2027-01-03' } }
    ],
    application_reviews: [
      { opportunity_id: 'o-soon', status: 'pending_review', channel: 'email', github_issue_number: 5, github_issue_url: 'https://github.com/Yassine-Benchekroun/ai-internship-inbox/issues/5' }
    ]
  });
  context.routeHTML();
  await new Promise((r) => setTimeout(r, 20));
  const html = context.routeHTML();
  assert.match(html, /<th>Deadline<\/th>/);
  assert.match(html, /Pending phone review/);
  assert.match(html, /Approve \(50\/50\)/);
  assert.ok(html.indexOf('Soon Lab') < html.indexOf('Later Lab'), 'soonest deadline appears first');
  assert.ok(html.indexOf('Later Lab') < html.indexOf('NoDL Lab'), 'missing deadline appears last');

  // Verify pure 50/50 balancer alternates 1 -> 2 -> 1 -> 2 and respects 25m spacing & daily limit
  const now = new Date('2026-12-29T09:00:00Z');
  const emails = [];
  const chosenSlots = [];
  for (let i = 0; i < 4; i++) {
    const pick = context.AIH_outbox._pickBalancedSlotAndTime(senders, emails, now);
    chosenSlots.push(pick.slot);
    emails.push({ sender_slot: pick.slot, status: 'scheduled', send_at: pick.send_at, created_at: new Date(now.getTime() + i * 1000).toISOString() });
  }
  assert.deepEqual(chosenSlots, [1, 2, 1, 2]);
  const slot1Times = emails.filter((e) => e.sender_slot === 1).map((e) => new Date(e.send_at).getTime());
  assert.ok(slot1Times[1] - slot1Times[0] >= 25 * 60 * 1000, '25-minute anti-spam spacing per sender');
  // 5th email exceeds daily_limit=2 on slot 1 -> rolls past 24h window
  const fifth = context.AIH_outbox._pickBalancedSlotAndTime(senders, emails, now);
  assert.equal(fifth.slot, 1);
  assert.ok(new Date(fifth.send_at).getTime() >= slot1Times[0] + 24 * 60 * 60 * 1000, 'rolls over 24h daily limit');

  // Verify one-click approveBalanced schedules on Sender 2 (since Sender 1 already has e0)
  await context.AIH_outbox.approveBalanced('d-soon');
  const inserted = calls.find((c) => c[0] === 'insert' && c[1] === 'scheduled_emails');
  assert.ok(inserted, 'one-click approve inserts scheduled_emails row');
  assert.equal(inserted[2].sender_slot, 2);
  assert.equal(inserted[2].opportunity_id, 'o-soon');
  assert.equal(inserted[2].email_draft_id, 'd-soon');
  assert.equal(inserted[2].status, 'scheduled');
});
