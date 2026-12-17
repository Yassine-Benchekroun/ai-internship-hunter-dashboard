import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const OWNER = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
const APP = '11111111-1111-4111-8111-111111111111';

async function loadUi(tables, storageCalls) {
  const content = { innerHTML: '' };
  const toasts = [];
  const query = (table) => {
    const q = {
      select() { return q; }, order() { return q; },
      in(k, v) { storageCalls.push(['in', table, v]); return q; },
      then(resolve) { resolve({ data: tables[table] || [], error: null }); },
      insert(row) { storageCalls.push(['insert', table, row]); return { select: () => ({ single: async () => ({ data: { id: 'new', ...row }, error: null }) }) }; }
    };
    return q;
  };
  const client = {
    auth: { getSession: async () => ({ data: { session: { user: { id: OWNER } } } }) },
    from: query,
    storage: { from: () => ({
      createSignedUrl: async (p, ttl, opts) => { storageCalls.push(['sign', p, opts]); return { data: { signedUrl: 'https://signed/' + p }, error: null }; },
      upload: async (p) => { storageCalls.push(['upload', p]); return { error: null }; },
      remove: async (paths) => { storageCalls.push(['remove', paths]); return { error: null }; }
    }) }
  };
  const opened = [];
  const context = {
    console, setTimeout, Promise, Date, Math, Number, String, Object, Array,
    state: { route: 'application-history' },
    routeHTML: () => context.AIH_appFiles.rowHTML({ id: APP }),
    esc: (v) => String(v ?? '').replace(/[&<>'"]/g, (c) => `&#${c.charCodeAt(0)};`),
    icon: () => '', toast: (m, w) => toasts.push([m, w]),
    document: { getElementById: (id) => (id === 'content' ? content : null) },
    open: () => { const tab = { close() {}, set location(v) { opened.push(v); } }; return tab; },
    location: { assign: (v) => opened.push('download:' + v) }
  };
  context.window = context;
  context.AIH_OWNER_USER_ID = OWNER;
  context.SUPABASE_CONFIG = { url: 'https://x.supabase.co', publishableKey: 'pk' };
  context.supabase = { createClient: () => client };
  vm.createContext(context);
  vm.runInContext(await readFile('dist/application-files.js', 'utf8'), context);
  return { context, content, toasts, opened };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

test('Application History shows the stored files, channel and sender, escaped', async () => {
  const calls = [];
  const { context, content, opened } = await loadUi({
    application_files: [
      { id: 'f1', application_id: APP, kind: 'cv', file_name: '<b>CV</b>.pdf', storage_path: `${OWNER}/applications/email-1/CV.pdf`, content_type: 'application/pdf', size_bytes: 2048 },
      { id: 'f2', application_id: APP, kind: 'email', file_name: 'Sent email.eml', storage_path: `${OWNER}/applications/email-1/Sent email.eml`, content_type: 'message/rfc822' }
    ],
    application_records: [{ id: APP, channel: 'email', sender_address: 'apply@example.org' }]
  }, calls);
  assert.match(context.AIH_appFiles.rowHTML({ id: APP }), /Loading files/);
  await tick();
  assert.match(content.innerHTML, /Sent by email/);
  assert.match(content.innerHTML, /from apply@example\.org/);
  assert.match(content.innerHTML, /CV: &#60;b&#62;CV&#60;\/b&#62;\.pdf/);
  assert.match(content.innerHTML, /Sent email: Sent email\.eml/);
  assert.match(content.innerHTML, /Attach file/);
  assert.equal(context.AIH_appFiles.rowHTML({ id: 'app-demo', demo: true }), '');

  await context.AIH_appFiles.open('f1');
  await context.AIH_appFiles.open('f2');
  assert.deepEqual(opened, [`https://signed/${OWNER}/applications/email-1/CV.pdf`, `download:https://signed/${OWNER}/applications/email-1/Sent email.eml`]);
  assert.equal(calls.filter((c) => c[0] === 'sign')[1][2].download, 'Sent email.eml');

  await context.AIH_appFiles.removeFor([APP]);
  assert.deepEqual([...calls.find((c) => c[0] === 'remove')[1]], [`${OWNER}/applications/email-1/CV.pdf`, `${OWNER}/applications/email-1/Sent email.eml`]);
});

test('attached files are guessed by name', async () => {
  const { context } = await loadUi({}, []);
  assert.equal(context.AIH_appFiles._kindFromName('Yassine_CV_2026.pdf'), 'cv');
  assert.equal(context.AIH_appFiles._kindFromName('Lettre de motivation.docx'), 'cover_letter');
  assert.equal(context.AIH_appFiles._kindFromName('transcript.pdf'), 'other');
});

test('the page loads the history module and the row renders its files', async () => {
  const html = await readFile('dist/index.html', 'utf8');
  assert.match(html, /<script src="\.\/application-files\.js\?v=[^"]+"><\/script>/);
  assert.match(html, /AIH_appFiles\.rowHTML\(a\)/);
});
