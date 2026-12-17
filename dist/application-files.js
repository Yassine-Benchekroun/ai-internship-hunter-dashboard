// Application History files: the frozen copies of everything that went with
// each application (CV, cover letter, the sent email as .eml, a screenshot
// of an online form after Submit), plus files you attach yourself to
// applications sent outside the app. Files live in the private
// application-files bucket and open through short-lived signed links.
(function () {
  'use strict';

  var config = window.SUPABASE_CONFIG || {};
  var client = config.url && config.publishableKey && window.supabase && typeof window.supabase.createClient === 'function'
    ? window.supabase.createClient(config.url, config.publishableKey)
    : null;
  var BUCKET = 'application-files';
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var ACCEPT = '.pdf,.doc,.docx,.txt,.png,.jpg,.jpeg,.eml';
  var TYPES = {
    pdf: 'application/pdf', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    txt: 'text/plain', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', eml: 'message/rfc822'
  };
  var KIND_LABELS = { cv: 'CV', cover_letter: 'Cover letter', email: 'Sent email', form_screenshot: 'Form after Submit', other: 'File' };
  var CHANNEL_LABELS = { email: 'Sent by email', online_form: 'Online form', manual: 'Added manually' };

  var store = { loaded: false, loading: false, error: '', byApp: {}, apps: {}, userId: null, busy: {} };

  function h(v) { return typeof esc === 'function' ? esc(v) : String(v == null ? '' : v); }
  function notify(message, warn) { if (typeof toast === 'function') toast(message, warn); }

  function rerender() {
    var content = document.getElementById('content');
    if (content && typeof state !== 'undefined' && state.route === 'application-history' && typeof routeHTML === 'function') {
      content.innerHTML = routeHTML();
    }
  }

  async function ownerId() {
    if (!client) return null;
    var result = await client.auth.getSession();
    var user = result && result.data && result.data.session && result.data.session.user;
    if (!user) return null;
    var allowed = typeof window.AIH_isOwnerSession === 'function' ? window.AIH_isOwnerSession(user) : user.id === window.AIH_OWNER_USER_ID;
    return allowed ? user.id : null;
  }

  async function load() {
    if (store.loading || !client) return;
    store.loading = true; store.error = '';
    try {
      store.userId = await ownerId();
      if (!store.userId) return;
      var results = await Promise.all([
        client.from('application_files').select('id,application_id,kind,file_name,storage_path,content_type,size_bytes,created_at').order('created_at'),
        client.from('application_records').select('id,channel,sender_address')
      ]);
      var failed = results.find(function (r) { return r.error; });
      if (failed) throw failed.error;
      var byApp = {};
      (results[0].data || []).forEach(function (f) { (byApp[f.application_id] = byApp[f.application_id] || []).push(f); });
      var apps = {};
      (results[1].data || []).forEach(function (a) { apps[a.id] = a; });
      store.byApp = byApp; store.apps = apps;
      store.loaded = true;
    } catch (error) {
      store.error = 'Application files could not be loaded. Check that the file history migration is applied.';
      store.loaded = true;
    } finally {
      store.loading = false;
      rerender();
    }
  }

  function sizeLabel(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function kindFromName(name) {
    var n = String(name).toLowerCase();
    if (/cover|motivation|lettre/.test(n)) return 'cover_letter';
    if (/\bcv\b|resume|résumé|curriculum/.test(n.replace(/[_\-.]/g, ' '))) return 'cv';
    if (/\.eml$/.test(n)) return 'email';
    return 'other';
  }

  function safeName(name) {
    return String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\.{2,}/g, '.').trim().slice(0, 150) || 'file';
  }

  // Shown inside each Application History row.
  function rowHTML(app) {
    if (!app || app.demo) return '';
    if (!store.loaded && !store.loading) setTimeout(load, 0);
    var meta = store.apps[app.id] || {};
    var files = store.byApp[app.id] || [];
    var channel = CHANNEL_LABELS[meta.channel] || '';
    var head = '<div class="pill-row" style="margin-top:6px">'
      + (channel ? '<span class="pill cyan">' + h(channel) + '</span>' : '')
      + (meta.sender_address ? '<span class="pill">from ' + h(meta.sender_address) + '</span>' : '')
      + '</div>';
    var chips = files.map(function (f) {
      return '<button class="btn small ghost" title="' + h(f.file_name + (f.size_bytes ? ' · ' + sizeLabel(f.size_bytes) : '')) + '" onclick="AIH_appFiles.open(\'' + f.id + '\')">'
        + (typeof icon === 'function' ? icon(f.kind === 'email' ? 'mail' : 'file') : '')
        + ' ' + h(KIND_LABELS[f.kind] || 'File') + ': ' + h(f.file_name) + '</button>';
    }).join('');
    var attach = UUID.test(app.id)
      ? '<button class="btn small" onclick="AIH_appFiles.attach(\'' + app.id + '\')"' + (store.busy[app.id] ? ' disabled' : '') + '>'
        + (typeof icon === 'function' ? icon('plus') : '') + (store.busy[app.id] ? ' Uploading…' : ' Attach file') + '</button>'
      : '';
    var empty = files.length ? '' : '<span class="muted" style="font-size:10px">' + (store.loaded ? 'No files stored for this application.' : 'Loading files…') + '</span>';
    return head + '<div class="app-files" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px">' + chips + empty + attach + '</div>';
  }

  function noticeHTML() {
    return store.error ? '<div class="notice" style="margin-bottom:12px">' + h(store.error) + '</div>' : '';
  }

  function findFile(id) {
    var all = Object.keys(store.byApp).reduce(function (acc, k) { return acc.concat(store.byApp[k]); }, []);
    return all.find(function (f) { return f.id === id; }) || null;
  }

  async function open(id) {
    var file = findFile(id);
    if (!file || !client) return;
    // Open the tab now so pop-up blockers allow it, then point it at the link.
    var view = file.content_type === 'message/rfc822' ? null : window.open('', '_blank');
    var result = await client.storage.from(BUCKET).createSignedUrl(file.storage_path, 300, file.content_type === 'message/rfc822' ? { download: file.file_name } : undefined);
    if (result.error || !result.data) {
      if (view) view.close();
      notify('This file could not be opened. It may have been deleted from storage.', true);
      return;
    }
    if (view) { view.opener = null; view.location = result.data.signedUrl; }
    else window.location.assign(result.data.signedUrl);
  }

  function attach(appId) {
    if (!UUID.test(appId) || !client) return;
    var input = document.createElement('input');
    input.type = 'file'; input.accept = ACCEPT; input.multiple = true;
    input.onchange = function () { upload(appId, Array.from(input.files || [])); };
    input.click();
  }

  async function upload(appId, files) {
    if (!files.length) return;
    store.userId = store.userId || await ownerId();
    if (!store.userId) { notify('Sign in as the owner to attach files.', true); return; }
    store.busy[appId] = true; rerender();
    var added = 0;
    try {
      for (var i = 0; i < files.length; i++) {
        var file = files[i];
        var ext = String(file.name.split('.').pop() || '').toLowerCase();
        var type = TYPES[ext];
        if (!type) { notify(file.name + ': only PDF, Word, text, image and .eml files can be stored.', true); continue; }
        if (file.size > 10 * 1024 * 1024) { notify(file.name + ' is larger than 10 MB.', true); continue; }
        var name = safeName(file.name);
        var path = store.userId + '/applications/' + appId + '/' + Date.now().toString(36) + '-' + name;
        var up = await client.storage.from(BUCKET).upload(path, file, { contentType: type, upsert: false });
        if (up.error) { notify(file.name + ' could not be uploaded.', true); continue; }
        var row = await client.from('application_files').insert({
          user_id: store.userId, application_id: appId, kind: kindFromName(name), file_name: name,
          storage_path: path, content_type: type, size_bytes: file.size
        }).select('id,application_id,kind,file_name,storage_path,content_type,size_bytes,created_at').single();
        if (row.error) {
          await client.storage.from(BUCKET).remove([path]);
          notify(file.name + ' could not be saved. Save the application first, then attach files.', true);
          continue;
        }
        (store.byApp[appId] = store.byApp[appId] || []).push(row.data);
        added++;
      }
    } finally {
      delete store.busy[appId];
      rerender();
    }
    if (added) notify(added + ' file' + (added === 1 ? '' : 's') + ' stored with this application.');
  }

  // Called before applications are deleted, so their copies go too.
  async function removeFor(appIds) {
    if (!client || !appIds || !appIds.length) return;
    var result = await client.from('application_files').select('storage_path').in('application_id', appIds);
    var paths = (result.data || []).map(function (r) { return r.storage_path; });
    if (paths.length) await client.storage.from(BUCKET).remove(paths);
    appIds.forEach(function (id) { delete store.byApp[id]; delete store.apps[id]; });
  }

  function refresh() { store.loaded = false; return load(); }

  window.AIH_appFiles = { rowHTML: rowHTML, noticeHTML: noticeHTML, open: open, attach: attach, removeFor: removeFor, refresh: refresh, _kindFromName: kindFromName, _store: store };
})();
