// Members (admin only): invite accounts, set AI model access and monthly
// model credits, and remove access. Only invited accounts can use private
// data, the backend workers, and AI model credits.
(function () {
  'use strict';

  var config = window.SUPABASE_CONFIG || {};
  var client = config.url && config.publishableKey && window.supabase && typeof window.supabase.createClient === 'function'
    ? window.supabase.createClient(config.url, config.publishableKey)
    : null;
  var members = { loaded: false, loading: false, error: '', list: [] };

  function isAdmin() {
    var access = window.__AIH_MEMBER_ACCESS;
    return Boolean(window.__AIH_OWNER_SESSION && access && access.member === true && access.role === 'admin');
  }

  function rerender() {
    var content = document.getElementById('content');
    if (content && state.route === 'members') content.innerHTML = membersHTML();
  }

  async function loadMembers() {
    if (members.loading || !client) return;
    members.loading = true; members.error = '';
    try {
      var result = await client.rpc('admin_list_members');
      if (result.error) throw result.error;
      members.list = Array.isArray(result.data) ? result.data : [];
      members.loaded = true;
    } catch (error) {
      members.error = 'Could not load members. Check that the members migration is applied.';
      members.loaded = true;
    } finally {
      members.loading = false;
      rerender();
    }
  }

  function membersHTML() {
    var intro = pageIntro('Access control', 'Members', 'Only accounts you invite can sign in to private data, run the workers, and use AI model credits.',
      '<button class="btn primary" onclick="AIH_members.openInvite()">' + icon('plus') + ' Invite account</button>');
    if (!isAdmin()) return intro + '<div class="notice">Only the admin can manage members.</div>';
    if (!members.loaded) { setTimeout(loadMembers, 0); return intro + '<div class="empty-state">Loading members…</div>'; }
    if (members.error) return intro + '<div class="notice">' + esc(members.error) + '</div>';
    var me = window.__AIH_MEMBER_ACCESS && window.__AIH_MEMBER_ACCESS.user_id;
    return intro + '<div class="panel table-panel"><div class="table-wrap"><table><thead><tr><th>Email</th><th>Role</th><th>AI models</th><th>Credits this month</th><th>Status</th><th></th></tr></thead><tbody>' +
      members.list.map(function (m) {
        var active = !m.revoked_at;
        return '<tr><td>' + esc(m.email) + (m.user_id === me ? ' <span class="pill">You</span>' : '') + '</td><td>' + esc(m.role === 'admin' ? 'Admin' : 'Member') + '</td>' +
          '<td>' + (m.model_access ? 'Allowed' : 'Blocked') + '</td><td>' + esc(m.credits_used) + ' / ' + esc(m.monthly_model_credits) + '</td>' +
          '<td><span class="pill">' + (active ? 'Active' : 'Removed') + '</span></td>' +
          '<td><button class="btn small ghost" onclick="AIH_members.openEdit(\'' + esc(m.user_id) + '\')">Edit</button></td></tr>';
      }).join('') + '</tbody></table></div></div>';
  }

  function openInvite() {
    if (!isAdmin()) { toast('Only the admin can invite accounts.', true); return; }
    modal('Invite an account', 'They receive a sign-in invitation by email. Nobody else can create an account.',
      '<div class="form-grid">' +
      '<div class="field"><label for="member-email">Email</label><input class="input" id="member-email" type="email" placeholder="friend@example.com"/></div>' +
      '<div class="field"><label for="member-role">Role</label><select class="input" id="member-role"><option value="member">Member</option><option value="admin">Admin</option></select></div>' +
      '<div class="field"><label for="member-models">AI model access</label><select class="input" id="member-models"><option value="yes">Allowed</option><option value="no">Blocked</option></select></div>' +
      '<div class="field"><label for="member-credits">Monthly model credits</label><input class="input" id="member-credits" type="number" min="0" max="100000" value="200"/></div>' +
      '</div>',
      '<button class="btn ghost" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="AIH_members.invite()">Send invitation</button>');
  }

  async function invite() {
    var email = document.getElementById('member-email').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Enter a valid email.', true); return; }
    var result = await client.functions.invoke('admin-members', { body: {
      action: 'invite', email: email,
      role: document.getElementById('member-role').value,
      model_access: document.getElementById('member-models').value === 'yes',
      monthly_model_credits: Number(document.getElementById('member-credits').value) || 0,
      redirect_to: window.location.origin + window.location.pathname
    } });
    if (result.error || !result.data || !result.data.ok) { toast('Invitation failed.', true); return; }
    closeModal();
    toast(result.data.invite_email_sent ? 'Invitation sent.' : 'Account already existed; access granted.');
    members.loaded = false; loadMembers();
  }

  function openEdit(userId) {
    var m = members.list.find(function (x) { return x.user_id === userId; });
    if (!m) return;
    window.__AIH_memberEdit = userId;
    modal('Edit ' + esc(m.email), 'Changes apply immediately to private data, workers and model credits.',
      '<div class="form-grid">' +
      '<div class="field"><label for="edit-role">Role</label><select class="input" id="edit-role"><option value="member"' + (m.role === 'member' ? ' selected' : '') + '>Member</option><option value="admin"' + (m.role === 'admin' ? ' selected' : '') + '>Admin</option></select></div>' +
      '<div class="field"><label for="edit-models">AI model access</label><select class="input" id="edit-models"><option value="yes"' + (m.model_access ? ' selected' : '') + '>Allowed</option><option value="no"' + (m.model_access ? '' : ' selected') + '>Blocked</option></select></div>' +
      '<div class="field"><label for="edit-credits">Monthly model credits</label><input class="input" id="edit-credits" type="number" min="0" max="100000" value="' + esc(m.monthly_model_credits) + '"/></div>' +
      '<div class="field"><label for="edit-active">Access</label><select class="input" id="edit-active"><option value="active"' + (m.revoked_at ? '' : ' selected') + '>Active</option><option value="removed"' + (m.revoked_at ? ' selected' : '') + '>Removed</option></select></div>' +
      '</div>',
      '<button class="btn ghost" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="AIH_members.saveEdit()">Save</button>');
  }

  async function saveEdit() {
    var result = await client.rpc('admin_update_member', {
      p_user_id: window.__AIH_memberEdit,
      p_role: document.getElementById('edit-role').value,
      p_model_access: document.getElementById('edit-models').value === 'yes',
      p_monthly_model_credits: Math.max(0, Math.min(100000, Math.round(Number(document.getElementById('edit-credits').value) || 0))),
      p_revoked: document.getElementById('edit-active').value === 'removed'
    });
    if (result.error) {
      toast(/cannot_remove_own_admin_access/.test(result.error.message || '') ? 'You cannot remove your own admin access.' : 'Could not save.', true);
      return;
    }
    closeModal(); toast('Member updated.');
    members.loaded = false; loadMembers();
  }

  if (typeof navItems !== 'undefined' && !navItems.some(function (i) { return i.id === 'members'; })) {
    var at = navItems.findIndex(function (i) { return i.id === 'settings'; });
    navItems.splice(at >= 0 ? at : navItems.length, 0, { id: 'members', label: 'Members', icon: 'shield' });
  }
  var previousSidebar = sidebarHTML;
  sidebarHTML = function () {
    var html = previousSidebar();
    return isAdmin() ? html : html.replace(/<button[^>]*onclick="navigate\('members'\)"[^>]*>.*?<\/button>/, '');
  };
  var previousRouteHTML = routeHTML;
  routeHTML = function () { return state.route === 'members' ? membersHTML() : previousRouteHTML(); };

  var sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.innerHTML = sidebarHTML();
  window.AIH_members = { openInvite: openInvite, invite: invite, openEdit: openEdit, saveEdit: saveEdit, isAdmin: isAdmin };
})();
