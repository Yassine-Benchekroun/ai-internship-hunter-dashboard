// CV Studio: import the master CV as LaTeX, edit it as a form, and get a
// tailored PDF for each opportunity. The browser never calls a model: it
// queues jobs that the free GitHub Actions worker (cv-tailor.yml) runs with
// an open model. The design of the CV never changes; only field values do.
(function () {
  'use strict';

  var config = window.SUPABASE_CONFIG || {};
  var client = config.url && config.publishableKey && window.supabase && typeof window.supabase.createClient === 'function'
    ? window.supabase.createClient(config.url, config.publishableKey)
    : null;
  var core = window.AIH_cvCore;
  var BUCKET = 'application-files';
  var studio = { loaded: false, loading: false, error: '', userId: null, profile: null, form: null, dirty: false, jobs: [], drafts: [], pending: false, retries: 0, importError: '' };

  function h(v) { return esc(v); }

  function rerender() {
    var content = document.getElementById('content');
    if (content && state.route === 'cv-studio') content.innerHTML = studioHTML();
  }

  async function memberId() {
    if (!client) return null;
    var result = await client.auth.getSession();
    var user = result && result.data && result.data.session && result.data.session.user;
    if (!user) return null;
    var allowed = typeof window.AIH_isOwnerSession === 'function' ? window.AIH_isOwnerSession(user) : user.id === window.AIH_OWNER_USER_ID;
    if (allowed) return user.id;
    if (window.__AIH_MEMBERSHIP_ENFORCED && !window.__AIH_MEMBER_ACCESS) studio.pending = true;
    return null;
  }

  async function load() {
    if (studio.loading) return;
    studio.loading = true; studio.error = '';
    try {
      studio.pending = false;
      studio.userId = await memberId();
      if (!studio.userId) {
        if (studio.pending && studio.retries < 40) {
          studio.retries++;
          setTimeout(function () { if (state.route === 'cv-studio') load(); }, 500);
          return;
        }
        studio.loaded = true; return;
      }
      studio.retries = 0;
      var results = await Promise.all([
        client.from('cv_studio_profiles').select('*').eq('user_id', studio.userId).maybeSingle(),
        client.from('cv_tailor_jobs').select('id,opportunity_id,email_draft_id,mode,status,report,pdf_path,attachment_name,model,model_size,error,cover_letter_path,cover_letter_name,created_at,finished_at,opportunity_records(organization,position)').order('created_at', { ascending: false }).limit(200),
        client.from('email_drafts').select('id,opportunity_id,opportunity_records(organization,position)').eq('is_current', true).order('updated_at', { ascending: false }).limit(200)
      ]);
      var failed = results.find(function (r) { return r.error; });
      if (failed) throw failed.error;
      studio.profile = results[0].data || null;
      if (!studio.dirty) studio.form = studio.profile && core.validForm(studio.profile.form) ? studio.profile.form : null;
      studio.jobs = results[1].data || [];
      studio.drafts = (results[2].data || []).filter(function (d) { return d.opportunity_id; });
      studio.loaded = true;
    } catch (error) {
      studio.error = 'Could not load CV Studio. Check that the CV Studio migration is applied.';
      studio.loaded = true;
    } finally {
      studio.loading = false;
      rerender();
    }
  }

  function reload() { studio.loaded = false; load(); }

  // ---------------------------------------------------------------------
  // Master CV: import and form editor
  // ---------------------------------------------------------------------

  function importHTML() {
    return '<div class="panel"><div class="panel-head"><div><div class="panel-title">Import your master CV (LaTeX)</div>' +
      '<div class="panel-kicker">One .tex file with everything: all projects, experiences and skills. Its design is kept exactly; each section, entry, bullet and skills group becomes a field below.</div></div></div>' +
      '<div class="field"><label for="cv-tex-file">.tex file</label><input id="cv-tex-file" type="file" accept=".tex,text/x-tex,text/plain" onchange="AIH_cvStudio.readFile()"/></div>' +
      '<div class="field"><label for="cv-tex">or paste the LaTeX</label><textarea class="input" id="cv-tex" rows="10" spellcheck="false" style="font-family:monospace"></textarea></div>' +
      (studio.importError ? '<div class="notice">' + h(studio.importError) + '</div>' : '') +
      '<div style="display:flex;gap:8px;margin-top:8px"><button class="btn primary" onclick="AIH_cvStudio.importTex()">' + icon('file') + ' Import</button>' +
      (studio.form ? '<button class="btn ghost" onclick="AIH_cvStudio.cancelImport()">Cancel</button>' : '') + '</div></div>';
  }

  function readFile() {
    var input = document.getElementById('cv-tex-file');
    var file = input && input.files && input.files[0];
    if (!file) return;
    if (file.size > 200000) { toast('That file is larger than 200 KB.', true); return; }
    file.text().then(function (text) { document.getElementById('cv-tex').value = text; });
  }

  function importTex() {
    var tex = (document.getElementById('cv-tex') || {}).value || '';
    if (!tex.trim()) { toast('Choose or paste your .tex file first.', true); return; }
    try {
      var form = core.parseMaster(tex);
      if (core.render(form) !== tex.replace(/\r\n/g, '\n')) throw new Error('This file could not be split without changing it.');
      studio.form = form; studio.dirty = true; studio.importError = ''; studio.importing = false;
      toast('Imported. Check the fields, then save.');
    } catch (error) {
      studio.importError = 'Could not read this LaTeX: ' + (error.message || 'unknown error');
    }
    rerender();
  }

  function sectionById(id) { return studio.form.sections.find(function (s) { return s.id === id; }); }

  function counts(form) {
    var n = { sections: form.sections.length, entries: 0, bullets: 0, groups: 0 };
    form.sections.forEach(function (s) {
      (s.entries || []).forEach(function (e) { n.entries++; n.bullets += e.bullets.length; });
      n.groups += (s.groups || []).length;
    });
    return n;
  }

  var kindLabels = { text: 'Rewritten for each job', entries: 'Entries', skills: 'Skills groups', raw: 'Kept exactly as written' };

  function sectionControls(s) {
    var mode = s.hidden ? 'hide' : s.tailor;
    var options = s.kind === 'entries'
      ? [['select', 'AI picks the most relevant'], ['keep', 'Always keep all'], ['hide', 'Hide from tailored CVs']]
      : s.kind === 'text' ? [['rewrite', 'AI rewrites for each job'], ['hide', 'Hide']]
      : s.kind === 'skills' ? [['reorder', 'AI picks and orders'], ['hide', 'Hide']]
      : [['keep', 'Keep as written'], ['hide', 'Hide']];
    var html = '<select class="input" style="max-width:230px" onchange="AIH_cvStudio.setMode(\'' + h(s.id) + '\', this.value)">' +
      options.map(function (o) { return '<option value="' + o[0] + '"' + (mode === o[0] ? ' selected' : '') + '>' + h(o[1]) + '</option>'; }).join('') + '</select>';
    if (s.kind === 'entries' && s.tailor === 'select' && !s.hidden) {
      html += ' <label class="table-secondary">max entries <input class="input" type="number" min="1" max="20" style="width:64px" value="' + h(s.max_entries) + '" onchange="AIH_cvStudio.setLimit(\'' + h(s.id) + '\',\'max_entries\',this.value)"/></label>' +
        ' <label class="table-secondary">bullets each <input class="input" type="number" min="1" max="10" style="width:64px" value="' + h(s.max_bullets) + '" onchange="AIH_cvStudio.setLimit(\'' + h(s.id) + '\',\'max_bullets\',this.value)"/></label>';
    }
    return '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' + html + '</div>';
  }

  function bulletEditor(sid, eid, i, b) {
    return '<textarea class="input" rows="2" style="min-height:44px;font-family:monospace" spellcheck="false" onchange="AIH_cvStudio.setBullet(\'' + h(sid) + '\',\'' + h(eid) + '\',' + i + ',this.value)">' + h(b.text) + '</textarea>';
  }

  function sectionHTML(s) {
    var body = '';
    if (s.kind === 'text') {
      body = s.fields.map(function (f, i) {
        return '<div class="field"><label>' + h(f.label || 'Text') + ' <span class="table-secondary">[' + h(f.id) + ']</span></label>' +
          '<textarea class="input" rows="3" style="font-family:monospace" spellcheck="false" onchange="AIH_cvStudio.setText(\'' + h(s.id) + '\',' + i + ',this.value)">' + h(f.text) + '</textarea></div>';
      }).join('');
    } else if (s.kind === 'entries') {
      body = s.entries.map(function (e) {
        return '<div style="border-top:1px solid var(--line);padding-top:10px;margin-top:10px">' +
          '<div><strong>' + h(e.fields[0] || e.id) + '</strong> <span class="table-secondary">' + h(e.fields.slice(1).filter(Boolean).join(' · ')) + ' [' + h(e.id) + ']</span></div>' +
          e.bullets.map(function (b, i) { return bulletEditor(s.id, e.id, i, b); }).join('') + '</div>';
      }).join('');
    } else if (s.kind === 'skills') {
      body = s.groups.map(function (g, i) {
        return '<div class="form-grid" style="margin-top:6px"><div class="field" style="grid-column:span 3"><label>' + h(g.label) + ' <span class="table-secondary">[' + h(g.id) + ']</span></label>' +
          '<input class="input" style="font-family:monospace" value="' + h(g.items.join(', ')) + '" onchange="AIH_cvStudio.setSkills(\'' + h(s.id) + '\',' + i + ',this.value)"/></div>' +
          '<div class="field"><label>&nbsp;</label><label class="table-secondary"><input type="checkbox"' + (g.keep ? ' checked' : '') + ' onchange="AIH_cvStudio.setKeep(\'' + h(s.id) + '\',' + i + ',this.checked)"/> never change</label></div></div>';
      }).join('');
    } else {
      body = '<div class="table-secondary">' + h(core.latexToText(s.raw).slice(0, 400)) + (s.raw.length > 400 ? '…' : '') + '</div>';
    }
    return '<div class="panel" style="margin-top:12px' + (s.hidden ? ';opacity:.55' : '') + '"><div class="panel-head"><div><div class="panel-title">' + h(s.title) + '</div>' +
      '<div class="panel-kicker">' + h(kindLabels[s.kind] || s.kind) + '</div></div>' + sectionControls(s) + '</div>' + body + '</div>';
  }

  function masterHTML() {
    if (!studio.form || studio.importing) return importHTML();
    var n = counts(studio.form);
    var autoOn = studio.profile ? studio.profile.auto_tailor : false;
    var autoSendOn = Boolean(studio.profile && studio.profile.auto_send_enabled);
    return '<div class="panel"><div class="panel-head"><div><div class="panel-title">Master CV form</div>' +
      '<div class="panel-kicker">' + n.sections + ' sections, ' + n.entries + ' entries, ' + n.bullets + ' bullets, ' + n.groups + ' skills groups. ' +
      'The model only picks entries and bullets, rewords them and orders skills; a fact check reverts anything not written here. Edits are LaTeX.</div></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button class="btn primary" onclick="AIH_cvStudio.save()">' + (studio.dirty ? 'Save master CV' : 'Saved') + '</button>' +
      '<button class="btn ghost" onclick="AIH_cvStudio.downloadMaster()">' + icon('file') + ' .tex</button>' +
      '<button class="btn ghost" onclick="AIH_cvStudio.startImport()">Replace</button></div></div>' +
      '<div style="display:flex;flex-direction:column;gap:8px">' +
      '<label class="table-secondary"><input type="checkbox" id="cv-auto"' + (autoOn ? ' checked' : '') + ' onchange="AIH_cvStudio.setAuto(this.checked)"/> Make a tailored CV automatically for every new AI draft</label>' +
      '<label class="table-secondary"><input type="checkbox" id="cv-auto-send"' + (autoSendOn ? ' checked' : '') + ' onchange="AIH_cvStudio.setAutoSend(this.checked)"/> Auto-send ready emails (50/50 split across enabled senders) — ' +
        (autoSendOn
          ? '<strong>ON</strong>: ready email applications queue and send automatically without waiting for phone approval.'
          : '<strong>OFF</strong>: ready applications go to your private GitHub inbox and wait for your approval.') +
      '</label></div>' +
      '</div>' + studio.form.sections.map(sectionHTML).join('');
  }

  function setMode(id, mode) {
    var s = sectionById(id);
    s.hidden = mode === 'hide';
    if (mode !== 'hide') s.tailor = mode;
    studio.dirty = true; rerender();
  }
  function setLimit(id, key, value) {
    var s = sectionById(id);
    s[key] = Math.max(1, Math.min(key === 'max_entries' ? 20 : 10, Math.round(Number(value) || 1)));
    studio.dirty = true; rerender();
  }
  function setBullet(sid, eid, i, value) {
    var e = sectionById(sid).entries.find(function (x) { return x.id === eid; });
    e.bullets[i].text = value; studio.dirty = true; rerender();
  }
  function setText(sid, i, value) { sectionById(sid).fields[i].text = value; studio.dirty = true; rerender(); }
  function setSkills(sid, i, value) {
    sectionById(sid).groups[i].items = value.split(/,(?![^()]*\))/).map(function (x) { return x.trim(); }).filter(Boolean);
    studio.dirty = true; rerender();
  }
  function setKeep(sid, i, on) { sectionById(sid).groups[i].keep = Boolean(on); studio.dirty = true; rerender(); }
  function startImport() { studio.importing = true; rerender(); }
  function cancelImport() { studio.importing = false; studio.importError = ''; rerender(); }

  async function save() {
    if (!studio.userId || !studio.form) return;
    var tex = fullTex(studio.form);
    var autoSendEl = document.getElementById('cv-auto-send');
    var row = {
      user_id: studio.userId,
      master_tex: tex,
      form: studio.form,
      auto_tailor: Boolean(document.getElementById('cv-auto') && document.getElementById('cv-auto').checked),
      auto_send_enabled: autoSendEl ? Boolean(autoSendEl.checked) : Boolean(studio.profile && studio.profile.auto_send_enabled)
    };
    var result = await client.from('cv_studio_profiles').upsert(row, { onConflict: 'user_id' });
    if (result.error) { toast('Could not save the master CV.', true); return; }
    studio.dirty = false;
    toast('Master CV saved.');
    reload();
  }

  async function setAuto(on) {
    if (!studio.profile) { toast('Save the master CV first; the setting is saved with it.'); return; }
    var result = await client.from('cv_studio_profiles').update({ auto_tailor: Boolean(on) }).eq('user_id', studio.userId);
    if (result.error) { toast('Could not change the setting.', true); return; }
    toast(on ? 'A tailored CV will be made for each new AI draft.' : 'Automatic tailoring is off.');
    studio.profile.auto_tailor = Boolean(on);
  }

  async function setAutoSend(on) {
    if (!studio.profile) { toast('Save the master CV first; the setting is saved with it.', true); rerender(); return; }
    var enabled = Boolean(on);
    var result = await client.from('cv_studio_profiles').update({ auto_send_enabled: enabled }).eq('user_id', studio.userId);
    if (result.error) { toast('Could not change auto-send.', true); rerender(); return; }
    studio.profile.auto_send_enabled = enabled;
    toast(enabled
      ? 'Auto-send ON: ready email applications will be split 50/50 and sent automatically.'
      : 'Auto-send OFF: ready applications will wait for your approval in your private GitHub inbox.');
    rerender();
  }

  function downloadText(name, text) {
    var url = URL.createObjectURL(new Blob([text], { type: 'application/x-tex' }));
    var a = document.createElement('a'); a.href = url; a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  // The whole master, hidden sections included.
  function fullTex(form) {
    var copy = JSON.parse(JSON.stringify(form));
    copy.sections.forEach(function (s) { delete s.hidden; });
    return core.render(copy);
  }
  function downloadMaster() { if (studio.form) downloadText('master_cv.tex', fullTex(studio.form)); }

  // ---------------------------------------------------------------------
  // Tailored CVs
  // ---------------------------------------------------------------------

  var jobLabels = { queued: 'Queued', running: 'Tailoring', done: 'Ready', failed: 'Failed', cancelled: 'Cancelled' };
  var jobErrors = {
    master_cv_missing: 'Save your master CV first', master_cv_invalid: 'Master CV form is invalid',
    model_unavailable: 'Model did not start in the runner', model_not_found: 'Model name not found (check CV_MODEL)',
    model_bad_json: 'Model answer was not valid JSON', latex_compile_failed: 'LaTeX did not compile',
    pdf_upload_failed: 'PDF upload failed', monthly_credits_exhausted: 'Monthly AI credits used up',
    model_access_disabled: 'AI model access is off for this account', not_invited: 'Account not invited',
    tailor_interrupted: 'Run was interrupted', opportunity_missing: 'Opportunity was deleted',
    cv_too_long: 'Could not fit on one page', model_timeout: 'Model took too long', model_load_failed: 'Model failed to load in the runner',
    model_unusable_plan: 'Model answer picked nothing from your CV', model_cut_off: 'Model answer was cut off (it repeated itself)',
    cover_letter_unsupported: 'The posting asks for a cover letter, but too little of the model\'s letter passed the fact check',
    cover_letter_model_timeout: 'The posting asks for a cover letter; the model took too long to write it',
    cover_letter_model_bad_json: 'The posting asks for a cover letter; the model\'s letter was not valid JSON',
    cover_letter_model_cut_off: 'The posting asks for a cover letter; the model\'s letter was cut off',
    cover_letter_latex_compile_failed: 'The posting asks for a cover letter; its PDF did not compile'
  };
  function jobError(code) {
    if (jobErrors[code]) return jobErrors[code];
    return /^cover_letter_/.test(code || '') ? 'The posting asks for a cover letter, and it could not be made' : 'Error';
  }

  // Cover letters: by default only when the posting asks for one.
  var LETTER_MODES = [['when_asked', 'Cover letter · only when the posting asks'], ['always', 'Cover letter · for every CV'], ['never', 'Cover letter · never']];
  function letterMode() { var m = studio.profile && studio.profile.cover_letter_mode; return m === 'always' || m === 'never' ? m : 'when_asked'; }
  async function setLetterMode(mode) {
    if (!studio.profile) { toast('Save your master CV first.', true); rerender(); return; }
    mode = mode === 'always' || mode === 'never' ? mode : 'when_asked';
    var result = await client.from('cv_studio_profiles').update({ cover_letter_mode: mode }).eq('user_id', studio.userId);
    if (result.error) { toast('Could not save the cover letter choice.', true); rerender(); return; }
    studio.profile.cover_letter_mode = mode;
    toast(mode === 'always' ? 'New CVs come with a cover letter.' : mode === 'never' ? 'No cover letters.' : 'A cover letter is written when the posting asks for one.');
    rerender();
  }
  var letterReasons = { asked: 'the posting asks for one', always: 'you asked for one with every CV' };
  function letterSummary(j) {
    var c = j.report && j.report.cover_letter;
    if (j.cover_letter_path) return ' · Cover letter (' + (letterReasons[c && c.reason] || 'made') + (c && c.dropped_sentences ? ', ' + c.dropped_sentences + ' unsupported sentence' + (c.dropped_sentences > 1 ? 's' : '') + ' removed' : '') + ')';
    if (c && c.error) return ' · Cover letter could not be made, CV only';
    return '';
  }

  // Why the 4B made a CV the member asked the 14B for.
  var fallbackReasons = {
    primary_timeout: '14B too slow', primary_not_found: '14B missing', primary_load_failed: '14B failed to load',
    primary_bad_json: '14B answer broken', primary_cut_off: '14B answer cut off', primary_unusable_plan: '14B answer unusable', time_budget: 'run almost out of time'
  };
  function modelSummary(j) {
    if (!j.model) return '';
    var why = j.report && j.report.fallback_reason;
    return ' · ' + j.model + (why ? ' (made by the 4B: ' + (fallbackReasons[why] || why) + ')' : '');
  }

  // The model a member picks for new CVs (Tailor, Tailor all, Redo, the
  // Email Outbox and automatic CVs): the 4B is faster, the 14B slower.
  var MODEL_SIZES = [['4b', '4B model · faster (about 8 min per CV)'], ['14b', '14B model · slower (about 13 min per CV)']];
  function modelSize() { return studio.profile && studio.profile.model_size === '14b' ? '14b' : '4b'; }
  async function setModel(size) {
    if (!studio.profile) { toast('Save your master CV first.', true); rerender(); return; }
    size = size === '14b' ? '14b' : '4b';
    var result = await client.from('cv_studio_profiles').update({ model_size: size }).eq('user_id', studio.userId);
    if (result.error) { toast('Could not save the model choice.', true); rerender(); return; }
    studio.profile.model_size = size;
    toast((size === '14b' ? '14B' : '4B') + ' model for new CVs.');
    rerender();
  }

  function guardSummary(report) {
    if (!report) return '';
    var r = (report.reverted || []).length, d = (report.dropped || []).length;
    if (!r && !d && !(report.fallbacks || []).length) return 'Fact check: clean';
    return 'Fact check: ' + [r ? r + ' rewrite' + (r > 1 ? 's' : '') + ' reverted' : '', d ? d + ' unknown item' + (d > 1 ? 's' : '') + ' dropped' : '',
      (report.fallbacks || []).length ? 'used defaults' : ''].filter(Boolean).join(', ');
  }

  function jobsHTML() {
    var withJob = new Set(studio.jobs.filter(function (j) { return j.status !== 'cancelled' && j.mode === 'tailor'; }).map(function (j) { return j.opportunity_id; }));
    var missing = studio.drafts.filter(function (d) { return !withJob.has(d.opportunity_id); });
    var oppOptions = studio.drafts.map(function (d) {
      var o = d.opportunity_records || {};
      return '<option value="' + h(d.opportunity_id) + '">' + h((o.organization || '—') + ' · ' + (o.position || '')) + '</option>';
    }).join('');
    var head = '<div class="panel table-panel" style="margin-top:12px"><div class="panel-head"><div><div class="panel-title">Tailored CVs</div>' +
      '<div class="panel-kicker">The free GitHub runner tailors queued CVs every 15 minutes and attaches each PDF to its scheduled email. ' + missing.length + ' AI draft' + (missing.length === 1 ? '' : 's') + ' without a CV.</div></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<select class="input" id="cv-model" style="max-width:260px" aria-label="Model for new CVs" onchange="AIH_cvStudio.setModel(this.value)">' +
      MODEL_SIZES.map(function (m) { return '<option value="' + m[0] + '"' + (modelSize() === m[0] ? ' selected' : '') + '>' + h(m[1]) + '</option>'; }).join('') + '</select>' +
      '<select class="input" id="cv-letter" style="max-width:290px" aria-label="Cover letters" onchange="AIH_cvStudio.setLetterMode(this.value)">' +
      LETTER_MODES.map(function (m) { return '<option value="' + m[0] + '"' + (letterMode() === m[0] ? ' selected' : '') + '>' + h(m[1]) + '</option>'; }).join('') + '</select>' +
      (studio.drafts.length ? '<select class="input" id="cv-opp" style="max-width:260px">' + oppOptions + '</select><button class="btn small primary" onclick="AIH_cvStudio.queueSelected()">Tailor</button>' : '') +
      (missing.length ? '<button class="btn small" onclick="AIH_cvStudio.queueMissing()">Tailor all ' + missing.length + '</button>' : '') + '</div></div>';
    if (!studio.jobs.length) return head + '<div class="empty-state">No tailored CVs yet.</div></div>';
    return head + '<div class="table-wrap"><table><thead><tr><th>Created</th><th>Opportunity</th><th>Status</th><th>Details</th><th></th></tr></thead><tbody>' +
      studio.jobs.map(function (j) {
        var o = j.opportunity_records || {};
        var size = j.model_size === '14b' ? '14B' : '4B';
        var detail = j.status === 'failed' ? jobError(j.error) : j.status === 'done' ? guardSummary(j.report) + modelSummary(j) + letterSummary(j) : j.mode === 'render' ? 'Rebuild from your edits' : size + ' model';
        return '<tr><td>' + h(new Date(j.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })) + '</td><td>' + h(o.organization || '—') + '<div class="table-secondary">' + h(o.position || '') + '</div></td>' +
          '<td><span class="pill">' + h(jobLabels[j.status] || j.status) + '</span></td><td class="table-secondary">' + h(detail) + '</td><td>' +
          (j.status === 'done' ? '<button class="btn small primary" onclick="AIH_cvStudio.openPdf(\'' + h(j.id) + '\')">PDF</button> <button class="btn small ghost" onclick="AIH_cvStudio.downloadTex(\'' + h(j.id) + '\')">.tex</button> ' : '') +
          (j.status === 'done' && j.cover_letter_path ? '<button class="btn small" onclick="AIH_cvStudio.openLetter(\'' + h(j.id) + '\')">Cover letter</button> ' : '') +
          (j.status === 'queued' ? '<button class="btn small ghost" onclick="AIH_cvStudio.cancelJob(\'' + h(j.id) + '\')">Cancel</button> ' : '') +
          (['done', 'failed', 'cancelled'].indexOf(j.status) >= 0 && j.opportunity_id ? '<button class="btn small ghost" onclick="AIH_cvStudio.queue(\'' + h(j.opportunity_id) + '\')">Redo</button> ' : '') +
          (['done', 'failed', 'cancelled'].indexOf(j.status) >= 0 ? '<button class="btn small danger" onclick="AIH_cvStudio.removeJob(\'' + h(j.id) + '\')">Delete</button>' : '') +
          '</td></tr>';
      }).join('') + '</tbody></table></div></div>';
  }

  async function queue(opportunityId, quiet) {
    if (!studio.userId) return null;
    if (!studio.profile) { toast('Save your master CV first.', true); return null; }
    var draft = studio.drafts.find(function (d) { return d.opportunity_id === opportunityId; });
    var size = modelSize();
    var result = await client.from('cv_tailor_jobs').insert({ user_id: studio.userId, opportunity_id: opportunityId, email_draft_id: draft ? draft.id : null, mode: 'tailor', status: 'queued', model_size: size }).select('id').single();
    if (result.error) { toast('Could not queue the CV.', true); return null; }
    if (!quiet) { toast('Queued with the ' + (size === '14b' ? '14B' : '4B') + ' model. The CV is ready within about ' + (size === '14b' ? '20 to 40' : '15 to 30') + ' minutes.'); reload(); }
    return result.data.id;
  }

  async function queueSelected() { var el = document.getElementById('cv-opp'); if (el && el.value) await queue(el.value); }

  async function queueMissing() {
    var withJob = new Set(studio.jobs.filter(function (j) { return j.status !== 'cancelled' && j.mode === 'tailor'; }).map(function (j) { return j.opportunity_id; }));
    var todo = studio.drafts.filter(function (d) { return !withJob.has(d.opportunity_id); });
    for (var i = 0; i < todo.length; i++) await queue(todo[i].opportunity_id, true);
    toast(todo.length + ' CVs queued.');
    reload();
  }

  async function cancelJob(id) {
    var result = await client.from('cv_tailor_jobs').update({ status: 'cancelled' }).eq('id', id);
    if (result.error) { toast('Could not cancel.', true); return; }
    reload();
  }

  function removeJob(id) {
    confirmModal('Delete this tailored CV?', 'The record is removed from CV Studio. A PDF already attached to an email stays attached.', 'Delete', async function () {
      var result = await client.from('cv_tailor_jobs').delete().eq('id', id);
      if (result.error) { toast('Could not delete.', true); return; }
      reload();
    });
  }

  async function openFile(path) {
    if (!path) return;
    var result = await client.storage.from(BUCKET).createSignedUrl(path, 300);
    if (result.error) { toast('Could not open the PDF.', true); return; }
    window.open(result.data.signedUrl, '_blank', 'noopener');
  }
  function openPdf(id) {
    var job = studio.jobs.find(function (j) { return j.id === id; });
    return openFile(job && job.pdf_path);
  }
  function openLetter(id) {
    var job = studio.jobs.find(function (j) { return j.id === id; });
    return openFile(job && job.cover_letter_path);
  }

  async function downloadTex(id) {
    var result = await client.from('cv_tailor_jobs').select('tex').eq('id', id).single();
    if (result.error || !result.data.tex) { toast('Could not load the LaTeX.', true); return; }
    downloadText('tailored_cv.tex', result.data.tex);
  }

  // Used by the Email Outbox: a tailored CV for this opportunity, or a job
  // that will produce one (the email then waits for it).
  async function attachmentFor(opportunityId) {
    if (!studio.loaded) await load();
    var jobs = studio.jobs.filter(function (j) { return j.opportunity_id === opportunityId && j.mode === 'tailor'; });
    var ready = jobs.find(function (j) { return j.status === 'done' && j.pdf_path; });
    if (ready) return { attachment_path: ready.pdf_path, attachment_name: ready.attachment_name || 'CV.pdf', cover_letter_path: ready.cover_letter_path || null, cover_letter_name: ready.cover_letter_name || null, cv_job_id: ready.id, wait_for_cv: false };
    var open = jobs.find(function (j) { return j.status === 'queued' || j.status === 'running'; });
    var id = open ? open.id : await queue(opportunityId, true);
    if (!id) throw new Error('Could not prepare the tailored CV. Save your master CV in CV Studio first.');
    return { attachment_path: null, attachment_name: null, cover_letter_path: null, cover_letter_name: null, cv_job_id: id, wait_for_cv: true };
  }

  function hasMaster() { return Boolean(studio.profile); }

  // ---------------------------------------------------------------------

  function studioHTML() {
    var intro = pageIntro('Open model · fixed design', 'CV Studio', 'Your master CV as a form. For each opportunity an open model picks and rewords only what is relevant, the design stays the same, and the PDF is attached to the email, with a cover letter when the posting asks for one.');
    if (!client || !core) return intro + '<div class="notice">Cloud backend is not configured.</div>';
    if (studio.loaded && !studio.userId && window.__AIH_OWNER_SESSION) studio.loaded = false;
    if (!studio.loaded) { if (!studio.pending) setTimeout(load, 0); return intro + '<div class="empty-state">Loading CV Studio…</div>'; }
    if (studio.error) return intro + '<div class="notice">' + h(studio.error) + '</div>';
    if (!studio.userId) return intro + '<div class="notice">Sign in with an invited account to use CV Studio.</div>';
    return intro + masterHTML() + jobsHTML();
  }

  if (typeof navItems !== 'undefined' && !navItems.some(function (i) { return i.id === 'cv-studio'; })) {
    var at = navItems.findIndex(function (i) { return i.id === 'emails'; });
    navItems.splice(at >= 0 ? at : navItems.length - 1, 0, { id: 'cv-studio', label: 'CV Studio', icon: 'file' });
  }
  var previousRouteHTML = routeHTML;
  routeHTML = function () { return state.route === 'cv-studio' ? studioHTML() : previousRouteHTML(); };
  if (client) client.auth.onAuthStateChange(function () { studio.loaded = false; if (state.route === 'cv-studio') rerender(); });

  window.AIH_cvStudio = {
    readFile: readFile, importTex: importTex, startImport: startImport, cancelImport: cancelImport, save: save, setAuto: setAuto, setAutoSend: setAutoSend, setModel: setModel, setLetterMode: setLetterMode,
    setMode: setMode, setLimit: setLimit, setBullet: setBullet, setText: setText, setSkills: setSkills, setKeep: setKeep,
    downloadMaster: downloadMaster, queue: queue, queueSelected: queueSelected, queueMissing: queueMissing, cancelJob: cancelJob,
    removeJob: removeJob, openPdf: openPdf, openLetter: openLetter, downloadTex: downloadTex, attachmentFor: attachmentFor, hasMaster: hasMaster, reload: reload,
    preload: function () { if (!studio.loaded && !studio.loading) load(); }
  };
  var sidebar = document.getElementById('sidebar');
  if (sidebar && typeof sidebarHTML === 'function') sidebar.innerHTML = sidebarHTML();
  if (state.route === 'cv-studio' && typeof render === 'function') render();
})();
