import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function loadMembersUi(access, rpcResult = { data: [], error: null }) {
  const calls = [];
  const context = {
    console, setTimeout, Promise,
    state: { route: 'members' },
    navItems: [{ id: 'overview' }, { id: 'settings' }],
    sidebarHTML: () => '<button class="nav-btn" onclick="navigate(\'members\')">Members</button><button onclick="navigate(\'overview\')">Overview</button>',
    routeHTML: () => 'other',
    pageIntro: (a, b) => `<h1>${b}</h1>`,
    esc: (v) => String(v ?? '').replace(/[&<>'"]/g, (c) => `&#${c.charCodeAt(0)};`),
    icon: () => '', toast: (m) => calls.push(['toast', m]), modal() {}, closeModal() {},
    document: { getElementById: () => null },
    __AIH_OWNER_SESSION: access ? { id: 'u1' } : null,
    __AIH_MEMBER_ACCESS: access,
    SUPABASE_CONFIG: { url: 'https://x.supabase.co', publishableKey: 'pk' }
  };
  context.window = context;
  context.supabase = { createClient: () => ({ rpc: async (name, args) => { calls.push([name, args]); return rpcResult; }, functions: { invoke: async () => ({ data: { ok: true } }) } }) };
  vm.createContext(context);
  vm.runInContext(await readFile('dist/members-admin.js', 'utf8'), context);
  return { context, calls };
}

test('members page and nav are visible only to admins', async () => {
  const member = await loadMembersUi({ member: true, role: 'member', user_id: 'u1' });
  assert.doesNotMatch(member.context.sidebarHTML(), /navigate\('members'\)/);
  assert.match(member.context.routeHTML(), /Only the admin can manage members/);
  const admin = await loadMembersUi({ member: true, role: 'admin', user_id: 'u1' }, { data: [{ user_id: 'u2', email: '<x>@example.org', role: 'member', model_access: true, monthly_model_credits: 200, credits_used: 5 }], error: null });
  assert.match(admin.context.sidebarHTML(), /navigate\('members'\)/);
  admin.context.routeHTML();
  await new Promise((r) => setTimeout(r, 10));
  const html = admin.context.routeHTML();
  assert.match(html, /5 \/ 200/);
  assert.doesNotMatch(html, /<x>/, 'emails are escaped');
});

test('dashboard grants private data only to invited members once membership is enforced', async () => {
  const html = await readFile('dist/index.html', 'utf8');
  assert.match(html, /client\.rpc\('current_member_access'\)/);
  assert.match(html, /if\(window\.__AIH_MEMBERSHIP_ENFORCED\)return Boolean\(access&&access\.user_id===user\.id&&access\.member===true\)/);
  assert.match(html, /shouldCreateUser: false/, 'sign-in never creates accounts; only invitations do');
});

test('admin invite function requires an admin and registers through the service role', async () => {
  const source = await readFile('supabase/functions/admin-members/index.ts', 'utf8');
  assert.match(source, /access\?\.role !== "admin"/);
  assert.match(source, /inviteUserByEmail/);
  assert.match(source, /automation_register_member/);
  const config = await readFile('supabase/config.toml', 'utf8');
  assert.match(config, /\[functions\.admin-members\]\r?\nverify_jwt = true/);
});
