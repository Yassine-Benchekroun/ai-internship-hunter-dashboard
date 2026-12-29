// Email Outbox: the owner writes emails or takes AI drafts, picks one of up to three
// dedicated sender accounts, attaches a CV (and a cover letter when the
// posting asks for one) and chooses the send time.
// The browser only schedules. A GitHub Actions job sends due emails.
// Mailbox passwords are never entered here; they live in GitHub secrets.
(function () {
  'use strict';

  var config = window.SUPABASE_CONFIG || {};
  var client = config.url && config.publishableKey && window.supabase && typeof window.supabase.createClient === 'function'
    ? window.supabase.createClient(config.url, config.publishableKey)
    : null;
  var BUCKET = 'application-files';

  var outbox = { loaded: false, loading: false, error: '', userId: null, senders: [], emails: [], drafts: [], reviews: [], files: [], openSlots: [], pending: false, retries: 0 };

  function h(v) { return esc(v); }

  function rerender() {
    var content = document.getElementById('content');
    if (content && state.route === 'emails') content.innerHTML = outboxHTML();
  }

  async function ownerId() {
    if (!client) return null;
    var result = await client.auth.getSession();
    var user = result && result.data && result.data.session && result.data.session.user;
    if (!user) return null;
    var allowed = typeof window.AIH_isOwnerSession === 'function' ? window.AIH_isOwnerSession(user) : user.id === window.AIH_OWNER_USER_ID;
    if (allowed) return user.id;
    // Signed in, but the dashboard is still checking the invite. Try again
    // shortly instead of showing "sign in" to a signed-in owner.
    if (window.__AIH_MEMBERSHIP_ENFORCED && !window.__AIH_MEMBER_ACCESS) outbox.pending = true;
    return null;
  }

  async function loadOutbox() {
    if (outbox.loading) return;
    outbox.loading = true; outbox.error = '';
    try {
      outbox.pending = false;
      outbox.userId = await ownerId();
      if (!outbox.userId) {
        if (outbox.pending && outbox.retries < 40) {
          outbox.retries++;
          setTimeout(function () { if (state.route === 'emails') loadOutbox(); }, 500);
          return;
        }
        outbox.loaded = true; return;
      }
      outbox.retries = 0;
      if (window.AIH_cvStudio) window.AIH_cvStudio.preload();
      var results = await Promise.all([
        client.from('email_sender_accounts').select('*').order('slot'),
        client.from('scheduled_emails').select('*').order('send_at', { ascending: false }).limit(300),
        client.from('email_drafts').select('id,opportunity_id,recipient,subject,body,version,opportunity_records(organization,position,contact,source_url,deadline,application_status)').eq('is_current', true).order('updated_at', { ascending: false }).limit(200),
        client.storage.from(BUCKET).list(outbox.userId, { limit: 100, sortBy: { column: 'created_at', order: 'desc' } }),
        Promise.resolve(client.from('application_reviews').select('opportunity_id,status,channel,github_issue_number,github_issue_url')).catch(function () { return { data: [], error: null }; })
      ]);
      var failed = results.slice(0, 4).find(function (r) { return r && r.error; });
      if (failed) throw failed.error;
      outbox.senders = results[0].data || [];
      outbox.emails = results[1].data || [];
      outbox.drafts = results[2].data || [];
      outbox.files = (results[3].data || []).filter(function (f) { return f.name && f.id && f.name !== '.emptyFolderPlaceholder' && !/-(?:tailored-cv|cover-letter)\.pdf$/.test(f.name); });
      outbox.reviews = (results[4] && !results[4].error && results[4].data) || [];
      outbox.loaded = true;
    } catch (error) {
      outbox.error = 'Could not load the outbox. Check that the Supabase project is active and the outbox migration is applied.';
    } finally {
      outbox.loading = false;
      rerender();
    }
  }

  function sender(slot) { return outbox.senders.find(function (s) { return s.slot === slot; }) || null; }

  function localInputValue(date) {
    var d = new Date(date);
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function defaultSendTime() {
    var d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
    return localInputValue(d);
  }

  function formatTime(value) {
    return value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—';
  }

  var statusLabels = { scheduled: 'Scheduled', sending: 'Sending', sent: 'Sent', failed: 'Failed', cancelled: 'Cancelled' };
  var errorLabels = {
    sender_not_configured: 'Sender account not set up',
    sender_password_missing: 'App password missing in GitHub secrets',
    sender_not_authorized: 'Sender address does not match the GitHub secret SENDER_n_ADDRESS',
    smtp_auth_failed: 'Sender login failed (check the app password)',
    recipient_rejected: 'Recipient address rejected',
    provider_rate_limited: 'Mail provider limit reached',
    smtp_unreachable: 'Mail server unreachable',
    attachment_unavailable: 'Attachment could not be loaded',
    send_interrupted: 'Interrupted while sending (not retried to avoid a duplicate)',
    send_failed: 'Sending failed',
    tailored_cv_failed: 'Tailored CV or cover letter could not be made (see CV Studio)'
  };

  var MAX_SENDERS = 3;
  var SLOTS = [1, 2, 3];

  // Saved senders, plus any empty forms the owner opened with "Add sender".
  function visibleSlots() {
    var shown = SLOTS.filter(function (slot) { return sender(slot) || outbox.openSlots.indexOf(slot) >= 0; });
    if (!shown.length) shown = [1];
    return shown;
  }

  function senderRowHTML(slot) {
    var s = sender(slot) || {};
    return '<div class="form-grid" style="margin-top:10px">' +
      '<div class="field"><label for="outbox-sender-' + slot + '-email">Sender ' + slot + ' email</label><input class="input" id="outbox-sender-' + slot + '-email" type="email" value="' + h(s.email_address || '') + '" placeholder="applications' + slot + '@gmail.com"/></div>' +
      '<div class="field"><label for="outbox-sender-' + slot + '-name">Name shown to recipients</label><input class="input" id="outbox-sender-' + slot + '-name" value="' + h(s.display_name || state.senderIdentityName || '') + '"/></div>' +
      '<div class="field"><label for="outbox-sender-' + slot + '-limit">Max emails per day</label><input class="input" id="outbox-sender-' + slot + '-limit" type="number" min="1" max="100" value="' + h(s.daily_limit || 15) + '"/></div>' +
      '<div class="field"><label>&nbsp;</label><div style="display:flex;gap:8px">' +
        '<button class="btn small primary" onclick="AIH_outbox.saveSender(' + slot + ')">Save sender ' + slot + '</button>' +
        (s.email_address ? '<button class="btn small ghost" onclick="AIH_outbox.removeSender(' + slot + ')">Remove</button>'
          : (slot !== 1 || outbox.openSlots.indexOf(slot) >= 0 ? '<button class="btn small ghost" onclick="AIH_outbox.closeSlot(' + slot + ')">Cancel</button>' : '')) +
      '</div></div>' +
      '</div>';
  }

  function sendersHTML() {
    var shown = visibleSlots();
    var canAdd = shown.length < MAX_SENDERS;
    return '<div class="panel"><div class="panel-head"><div><div class="panel-title">Sender accounts (' + shown.filter(sender).length + ' of ' + MAX_SENDERS + ')</div><div class="panel-kicker">Up to three mailboxes used only for applications. Each password is stored only as the GitHub secret SENDER_&lt;number&gt;_APP_PASSWORD, never here.</div></div>' +
      (canAdd ? '<button class="btn small" onclick="AIH_outbox.addSender()">' + icon('plus') + ' Add sender</button>' : '') + '</div>' +
      shown.map(senderRowHTML).join('') + '</div>';
  }

  function addSender() {
    var free = SLOTS.filter(function (slot) { return visibleSlots().indexOf(slot) < 0; });
    if (!free.length) { toast('You can have at most ' + MAX_SENDERS + ' sender accounts.', true); return; }
    outbox.openSlots.push(free[0]);
    rerender();
  }

  function closeSlot(slot) {
    outbox.openSlots = outbox.openSlots.filter(function (s) { return s !== slot; });
    rerender();
  }

  function removeSender(slot) {
    var s = sender(slot);
    if (!s) return closeSlot(slot);
    confirmModal('Remove sender ' + slot + '?', 'Scheduled emails from ' + s.email_address + ' will fail with "sender not set up" until you add it again. You can also delete its GitHub secrets.', 'Remove', async function () {
      var result = await client.from('email_sender_accounts').delete().eq('slot', slot).eq('user_id', outbox.userId);
      if (result.error) { toast('Could not remove the sender.', true); return; }
      outbox.openSlots = outbox.openSlots.filter(function (x) { return x !== slot; });
      toast('Sender ' + slot + ' removed.');
      outbox.loaded = false; loadOutbox();
    });
  }

  // Postings that publish no application address are applied to through the
  // employer's online form. Mirrors applicationFormUrl in discover-opportunities/contact.mjs.
  function applicationFormUrl(sourceUrl) {
    var url;
    try { url = new URL(sourceUrl); } catch (e) { return null; }
    if (url.protocol !== 'https:') return null;
    var path = url.pathname.replace(/\/$/, '');
    if (/^jobs(?:\.eu)?\.lever\.co$/i.test(url.hostname) && !/\/apply$/i.test(path)) return url.origin + path + '/apply';
    if (url.hostname === 'jobs.ashbyhq.com' && !/\/application$/i.test(path)) return url.origin + path + '/application';
    return url.href;
  }

  function recipientCell(d) {
    if (d.recipient) return h(d.recipient);
    var opp = d.opportunity_records || {};
    var form = applicationFormUrl(opp.source_url);
    return form ? '<a href="' + h(form) + '" target="_blank" rel="noopener noreferrer">Apply via online form</a>' : 'Missing';
  }

  function deadlineCell(deadline, now) {
    if (!deadline) return '<span class="table-secondary">—</span>';
    var target = new Date(String(deadline) + 'T23:59:59Z');
    var ref = now || new Date();
    if (!Number.isFinite(target.getTime())) return h(deadline);
    var days = Math.ceil((target.getTime() - ref.getTime()) / 86400000);
    if (days < 0) return '<span class="pill" style="opacity:.7">Expired · ' + h(deadline) + '</span>';
    if (days <= 7) return '<span class="pill">Due in ' + days + 'd · ' + h(deadline) + '</span>';
    return h(deadline) + ' <span class="table-secondary">(' + days + 'd)</span>';
  }

  function reviewBadge(review) {
    if (!review) return '';
    var labels = { pending_review: 'Pending phone review', approved: 'Approved', rejected: 'Rejected', auto_queued: 'Auto-queued' };
    var label = labels[review.status] || review.status;
    if (review.status === 'pending_review' && review.github_issue_url && /^https:\/\/github\.com\//.test(review.github_issue_url)) {
      return ' <a class="pill" href="' + h(review.github_issue_url) + '" target="_blank" rel="noopener noreferrer">' + h(label) + '</a>';
    }
    return ' <span class="pill">' + h(label) + '</span>';
  }

  // Balances approvals 50/50 across enabled sender accounts with 25-minute
  // spacing and 24h daily-limit rollover (mirrors automation_enqueue_application_email).
  function pickBalancedSlotAndTime(senders, emails, nowDate) {
    var enabled = (senders || []).filter(function (s) { return s && s.email_address && s.enabled !== false; })
      .sort(function (a, b) { return Number(a.slot) - Number(b.slot); });
    if (!enabled.length) return null;
    var nowMs = (nowDate ? new Date(nowDate) : new Date()).getTime();
    var dayMs = 24 * 60 * 60 * 1000;
    var spacingMs = 25 * 60 * 1000;
    var active = (emails || []).filter(function (e) { return e && e.status !== 'cancelled'; });

    var lastCreated = active.slice().sort(function (a, b) {
      return new Date(b.created_at || b.send_at || 0).getTime() - new Date(a.created_at || a.send_at || 0).getTime();
    })[0];
    var lastSlot = lastCreated ? Number(lastCreated.sender_slot) : null;

    var scored = enabled.map(function (s) {
      var slot = Number(s.slot);
      var load = active.filter(function (e) {
        if (Number(e.sender_slot) !== slot) return false;
        if (e.status === 'scheduled' || e.status === 'sending') return true;
        if (e.status === 'sent') {
          var t = new Date(e.sent_at || e.send_at || 0).getTime();
          return Number.isFinite(t) && t > nowMs - dayMs;
        }
        return false;
      }).length;
      return { sender: s, slot: slot, load: load, tieBreak: lastSlot === slot ? 1 : 0 };
    }).sort(function (a, b) {
      return (a.load - b.load) || (a.tieBreak - b.tieBreak) || (a.slot - b.slot);
    });

    var chosen = scored[0].sender;
    var slot = Number(chosen.slot);
    var limit = Math.max(1, Number(chosen.daily_limit) || 15);
    var slotRows = active.filter(function (e) {
      return Number(e.sender_slot) === slot && (e.status === 'scheduled' || e.status === 'sending' || e.status === 'sent');
    });
    var recentTimes = slotRows
      .map(function (e) { return new Date(e.sent_at || e.send_at || 0).getTime(); })
      .filter(function (t) { return Number.isFinite(t) && t > nowMs - dayMs; });

    var sendMs = Math.max(nowMs + 2 * 60 * 1000, recentTimes.length ? Math.max.apply(null, recentTimes) + spacingMs : nowMs + 2 * 60 * 1000);
    for (var guard = 0; guard < 100; guard++) {
      var inWindow = slotRows
        .map(function (e) { return new Date(e.sent_at || e.send_at || 0).getTime(); })
        .filter(function (t) { return Number.isFinite(t) && t > sendMs - dayMs && t <= sendMs; });
      if (inWindow.length < limit || !inWindow.length) break;
      var oldest = Math.min.apply(null, inWindow);
      sendMs = Math.max(sendMs + spacingMs, oldest + dayMs + 5 * 60 * 1000);
    }

    return { slot: slot, email_address: chosen.email_address, send_at: new Date(sendMs).toISOString() };
  }

  function sortDraftsByDeadline(drafts) {
    return (drafts || []).slice().sort(function (a, b) {
      var da = a.opportunity_records && a.opportunity_records.deadline;
      var db = b.opportunity_records && b.opportunity_records.deadline;
      if (da && db) return String(da).localeCompare(String(db));
      if (da) return -1;
      if (db) return 1;
      return 0;
    });
  }

  function draftsHTML() {
    if (!outbox.drafts.length) return '<div class="panel"><div class="panel-title">AI drafts</div><div class="empty-state">No drafts yet. Discovery prepares one per opportunity.</div></div>';
    var scheduledDrafts = new Set(outbox.emails.filter(function (e) { return e.status !== 'cancelled'; }).map(function (e) { return e.email_draft_id; }));
    var scheduledOpps = new Set(outbox.emails.filter(function (e) { return e.status !== 'cancelled' && e.opportunity_id; }).map(function (e) { return e.opportunity_id; }));
    var reviewByOpp = {};
    (outbox.reviews || []).forEach(function (r) { if (r && r.opportunity_id) reviewByOpp[r.opportunity_id] = r; });
    var sorted = sortDraftsByDeadline(outbox.drafts);
    var emailRe = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
    return '<div class="panel table-panel"><div class="panel-head"><div><div class="panel-title">AI drafts ready to review</div><div class="panel-kicker">Sorted by soonest deadline first. Use Approve (50/50) to balance automatically across your senders, or Review &amp; schedule to edit first.</div></div></div><div class="table-wrap"><table><thead><tr><th>Organization</th><th>Position</th><th>Deadline</th><th>Recipient</th><th>Subject</th><th></th></tr></thead><tbody>' +
      sorted.map(function (d) {
        var opp = d.opportunity_records || {};
        var isScheduled = scheduledDrafts.has(d.id) || (d.opportunity_id && scheduledOpps.has(d.opportunity_id));
        var review = d.opportunity_id ? reviewByOpp[d.opportunity_id] : null;
        var hasEmail = Boolean(d.recipient && emailRe.test(String(d.recipient).trim()));
        return '<tr><td>' + h(opp.organization || '—') + '</td><td>' + h(opp.position || '—') + '</td><td>' + deadlineCell(opp.deadline) + '</td><td>' + recipientCell(d) + '</td><td>' + h(d.subject || '') + '</td><td>' +
          (isScheduled
            ? '<span class="pill">Scheduled</span>'
            : (hasEmail ? '<button class="btn small primary" onclick="AIH_outbox.approveBalanced(\'' + h(d.id) + '\')">Approve (50/50)</button> ' : '') +
              '<button class="btn small ' + (hasEmail ? 'ghost' : 'primary') + '" onclick="AIH_outbox.compose({draftId:\'' + h(d.id) + '\'})">Review &amp; schedule</button>' +
              reviewBadge(review)) +
          '</td></tr>';
      }).join('') + '</tbody></table></div></div>';
  }

  function emailsHTML() {
    if (!outbox.emails.length) return '<div class="panel"><div class="panel-title">Outbox</div><div class="empty-state">No scheduled emails.</div></div>';
    return '<div class="panel table-panel"><div class="panel-head"><div><div class="panel-title">Outbox</div><div class="panel-kicker">Emails are sent within about 15 minutes of their time. Each sender respects its daily maximum; extra emails wait for the next free slot.</div></div></div><div class="table-wrap"><table><thead><tr><th>Send time</th><th>From</th><th>To</th><th>Subject</th><th>CV</th><th>Status</th><th></th></tr></thead><tbody>' +
      outbox.emails.map(function (e) {
        var s = sender(e.sender_slot);
        var editable = ['scheduled', 'failed', 'cancelled'].indexOf(e.status) >= 0;
        var status = statusLabels[e.status] || e.status;
        var detail = e.status === 'sent' ? 'Sent ' + formatTime(e.sent_at) : (e.last_error ? (errorLabels[e.last_error] || 'Error') : (e.status === 'scheduled' && e.wait_for_cv && !e.attachment_path ? 'Waiting for its tailored CV' : ''));
        return '<tr><td>' + h(formatTime(e.send_at)) + '</td><td>' + h(s ? s.email_address : 'Sender ' + e.sender_slot) + '</td><td>' + h(e.recipient) + '</td><td>' + h(e.subject) + '</td><td>' + h(e.attachment_name || (e.wait_for_cv ? 'Tailored CV (pending)' : '—')) + (e.cover_letter_path ? '<div class="table-secondary">+ ' + h(e.cover_letter_name || 'Cover letter') + '</div>' : '') + '</td>' +
          '<td><span class="pill">' + h(status) + '</span>' + (detail ? '<div class="table-secondary">' + h(detail) + '</div>' : '') + '</td><td>' +
          (editable ? '<button class="btn small ghost" onclick="AIH_outbox.compose({emailId:\'' + h(e.id) + '\'})">Edit</button> ' : '') +
          (e.status === 'scheduled' ? '<button class="btn small ghost" onclick="AIH_outbox.cancel(\'' + h(e.id) + '\')">Cancel</button> ' : '') +
          (editable ? '<button class="btn small danger" onclick="AIH_outbox.remove(\'' + h(e.id) + '\')">Delete</button>' : '') +
          '</td></tr>';
      }).join('') + '</tbody></table></div></div>';
  }

  function outboxHTML() {
    var intro = pageIntro('Scheduled sending', 'Email Outbox', 'Write emails or approve AI drafts, choose the sender account and the exact time. You stay in control of every send.',
      '<button class="btn primary" onclick="AIH_outbox.compose({})">' + icon('plus') + ' New email</button>');
    if (!client) return intro + '<div class="notice">Cloud backend is not configured.</div>';
    // The dashboard confirmed the owner after this page first loaded: reload.
    if (outbox.loaded && !outbox.userId && window.__AIH_OWNER_SESSION) outbox.loaded = false;
    if (!outbox.loaded) { if (!outbox.pending) setTimeout(loadOutbox, 0); return intro + '<div class="empty-state">Loading outbox…</div>'; }
    if (outbox.error) return intro + '<div class="notice">' + h(outbox.error) + '</div>';
    if (!outbox.userId) return intro + '<div class="notice">Sign in as the owner to manage scheduled emails.</div>';
    return intro + sendersHTML() + draftsHTML() + emailsHTML();
  }

  function compose(options) {
    if (!outbox.userId) { toast('Sign in as the owner first.', true); return; }
    var existing = options.emailId ? outbox.emails.find(function (e) { return e.id === options.emailId; }) : null;
    var draft = options.draftId ? outbox.drafts.find(function (d) { return d.id === options.draftId; }) : null;
    var v = existing || {
      sender_slot: (outbox.senders[0] && outbox.senders[0].slot) || 1,
      recipient: draft ? draft.recipient || '' : '',
      subject: draft ? draft.subject || '' : '',
      body: draft ? draft.body || '' : '',
      attachment_path: null,
      send_at: null
    };
    var fileOptionsFor = function (selected, none) {
      return '<option value="">' + none + '</option>' + outbox.files.map(function (f) {
        var path = outbox.userId + '/' + f.name;
        return '<option value="' + h(path) + '"' + (selected === path ? ' selected' : '') + '>' + h(f.name.replace(/^[0-9a-f-]{36}-/, '')) + '</option>';
      }).join('');
    };
    var fileOptions = fileOptionsFor(v.attachment_path, 'No attachment');
    var tailoredLetter = v.cover_letter_path && /-cover-letter\.pdf$/.test(v.cover_letter_path);
    var letterOptions = (tailoredLetter ? '<option value="' + h(v.cover_letter_path) + '" selected>' + h(v.cover_letter_name || 'Tailored cover letter') + '</option>' : '') +
      fileOptionsFor(tailoredLetter ? null : v.cover_letter_path, 'No cover letter');
    var senderOptions = SLOTS.map(function (slot) {
      var s = sender(slot);
      return '<option value="' + slot + '"' + (Number(v.sender_slot) === slot ? ' selected' : '') + (s ? '' : ' disabled') + '>' + h(s ? s.email_address : 'Sender ' + slot + ' (not set up)') + '</option>';
    }).join('');
    window.__AIH_outboxCompose = { emailId: existing ? existing.id : null, draft: draft, opportunityId: existing ? existing.opportunity_id : (draft ? draft.opportunity_id : null) };
    modal(existing ? 'Edit scheduled email' : 'Schedule an email', 'Review every word. It is sent exactly as written, at the time you choose.',
      '<div class="form-grid">' +
      '<div class="field"><label for="outbox-from">From</label><select class="input" id="outbox-from">' + senderOptions + '</select></div>' +
      '<div class="field"><label for="outbox-to">To</label><input class="input" id="outbox-to" type="email" value="' + h(v.recipient) + '" placeholder="professor@university.edu"/>' +
      (draft && !v.recipient ? '<div class="table-secondary">This posting lists no application email. ' + recipientCell(draft) + ' instead, or enter an address the employer published.</div>' : '') + '</div>' +
      '<div class="field"><label for="outbox-when">Send at (your local time)</label><input class="input" id="outbox-when" type="datetime-local" value="' + h(v.send_at ? localInputValue(v.send_at) : defaultSendTime()) + '"/></div>' +
      '<div class="field"><label for="outbox-file">CV attachment (PDF)</label><select class="input" id="outbox-file">' + fileOptions + '</select><input id="outbox-upload" type="file" accept="application/pdf" style="margin-top:6px"/></div>' +
      '<div class="field"><label for="outbox-letter">Cover letter (PDF, optional)</label><select class="input" id="outbox-letter">' + letterOptions + '</select><input id="outbox-letter-upload" type="file" accept="application/pdf" style="margin-top:6px"/></div>' +
      '</div>' + tailoredOptionHTML(v, existing ? existing.opportunity_id : (draft ? draft.opportunity_id : null)) +
      '<div class="field"><label for="outbox-subject">Subject</label><input class="input" id="outbox-subject" value="' + h(v.subject) + '"/></div>' +
      '<div class="field"><label for="outbox-body">Message</label><textarea class="input" id="outbox-body" rows="12">' + h(v.body) + '</textarea></div>',
      '<button class="btn ghost" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="AIH_outbox.saveCompose()">' + (existing ? 'Save changes' : 'Schedule email') + '</button>', true);
  }

  // CV Studio: attach the CV tailored for this opportunity. If it is not
  // ready yet, the email waits for it and is never sent without it.
  function tailoredOptionHTML(v, opportunityId) {
    if (!opportunityId || !window.AIH_cvStudio) return '';
    var checked = v.wait_for_cv || (v.attachment_path && /-tailored-cv\.pdf$/.test(v.attachment_path)) || (!v.attachment_path && !v.id && window.AIH_cvStudio.hasMaster());
    return '<div class="field"><label class="table-secondary"><input type="checkbox" id="outbox-tailored"' + (checked ? ' checked' : '') + '/> ' +
      'Attach the CV tailored for this opportunity (CV Studio), and the cover letter if the posting asks for one. If they are not ready, they are made first and the email waits for them.</label></div>';
  }

  async function uploadSelectedFile(inputId) {
    var input = document.getElementById(inputId || 'outbox-upload');
    var file = input && input.files && input.files[0];
    if (!file) return null;
    if (file.type !== 'application/pdf' || file.size > 5 * 1024 * 1024) throw new Error('Attach a PDF smaller than 5 MB.');
    var safeName = file.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120);
    var path = outbox.userId + '/' + crypto.randomUUID() + '-' + safeName;
    var result = await client.storage.from(BUCKET).upload(path, file, { contentType: 'application/pdf', upsert: false });
    if (result.error) throw new Error('Upload failed.');
    return { path: path, name: file.name };
  }

  async function saveCompose() {
    var ctx = window.__AIH_outboxCompose || {};
    var recipient = document.getElementById('outbox-to').value.trim();
    var subject = document.getElementById('outbox-subject').value.trim();
    var body = document.getElementById('outbox-body').value;
    var when = document.getElementById('outbox-when').value;
    var slot = Number(document.getElementById('outbox-from').value);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) { toast('Enter a valid recipient email.', true); return; }
    if (!subject || !body.trim()) { toast('Subject and message are required.', true); return; }
    if (!when) { toast('Choose a send time.', true); return; }
    if (!sender(slot)) { toast('Set up that sender account first.', true); return; }
    try {
      var attachmentPath = document.getElementById('outbox-file').value || null;
      var attachmentName = attachmentPath ? attachmentPath.split('/').pop().replace(/^[0-9a-f-]{36}-/, '') : null;
      var uploaded = await uploadSelectedFile();
      if (uploaded) { attachmentPath = uploaded.path; attachmentName = uploaded.name; }
      var letterSelect = document.getElementById('outbox-letter');
      var letterPath = (letterSelect && letterSelect.value) || null;
      var letterName = letterPath ? (letterSelect.options[letterSelect.selectedIndex].text || letterPath.split('/').pop().replace(/^[0-9a-f-]{36}-/, '')) : null;
      var letterUpload = await uploadSelectedFile('outbox-letter-upload');
      if (letterUpload) { letterPath = letterUpload.path; letterName = letterUpload.name; }
      var tailoredBox = document.getElementById('outbox-tailored');
      var tailored = { cv_job_id: null, wait_for_cv: false };
      if (tailoredBox && tailoredBox.checked && !uploaded && ctx.opportunityId) {
        tailored = await window.AIH_cvStudio.attachmentFor(ctx.opportunityId);
        attachmentPath = tailored.attachment_path; attachmentName = tailored.attachment_name;
        // A cover letter made with the tailored CV replaces the one chosen here.
        if (tailored.cover_letter_path && !letterUpload) { letterPath = tailored.cover_letter_path; letterName = tailored.cover_letter_name; }
      }
      var row = {
        user_id: outbox.userId, sender_slot: slot, recipient: recipient, subject: subject, body: body,
        attachment_path: attachmentPath, attachment_name: attachmentName,
        cover_letter_path: letterPath, cover_letter_name: letterName,
        send_at: new Date(when).toISOString(), status: 'scheduled',
        opportunity_id: ctx.opportunityId || null, email_draft_id: ctx.draft ? ctx.draft.id : undefined,
        cv_job_id: tailored.cv_job_id, wait_for_cv: tailored.wait_for_cv
      };
      if (row.email_draft_id === undefined) delete row.email_draft_id;
      var result = ctx.emailId
        ? await client.from('scheduled_emails').update(row).eq('id', ctx.emailId)
        : await client.from('scheduled_emails').insert(row);
      if (result.error) throw new Error('Could not save the email.');
      closeModal();
      toast(row.wait_for_cv ? 'Scheduled. It is sent once its tailored CV is ready (about 15 to 30 minutes), not before ' + formatTime(row.send_at) + '.'
        : new Date(when) <= new Date() ? 'Scheduled. It will be sent within about 15 minutes.' : 'Scheduled for ' + formatTime(row.send_at) + '.');
      outbox.loaded = false; loadOutbox();
    } catch (error) {
      toast(error.message || 'Could not save the email.', true);
    }
  }

  async function approveBalanced(draftId) {
    if (!outbox.userId) { toast('Sign in as the owner first.', true); return; }
    var draft = outbox.drafts.find(function (d) { return d.id === draftId; });
    if (!draft) { toast('Draft not found.', true); return; }
    var recipient = String(draft.recipient || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) { toast('This posting has no verified recipient email. Use the online form instead.', true); return; }
    if (!draft.subject || !String(draft.body || '').trim()) { toast('Open Review & schedule to complete the subject and message first.', true); return; }
    var plan = pickBalancedSlotAndTime(outbox.senders, outbox.emails);
    if (!plan) { toast('Set up at least one sender account first.', true); return; }
    try {
      var tailored = { attachment_path: null, attachment_name: null, cover_letter_path: null, cover_letter_name: null, cv_job_id: null, wait_for_cv: false };
      if (draft.opportunity_id && window.AIH_cvStudio && typeof window.AIH_cvStudio.hasMaster === 'function' && window.AIH_cvStudio.hasMaster()) {
        tailored = await window.AIH_cvStudio.attachmentFor(draft.opportunity_id);
      }
      var row = {
        user_id: outbox.userId,
        sender_slot: plan.slot,
        recipient: recipient,
        subject: draft.subject,
        body: draft.body,
        attachment_path: tailored.attachment_path,
        attachment_name: tailored.attachment_name,
        cover_letter_path: tailored.cover_letter_path,
        cover_letter_name: tailored.cover_letter_name,
        send_at: plan.send_at,
        status: 'scheduled',
        opportunity_id: draft.opportunity_id || null,
        email_draft_id: draft.id,
        cv_job_id: tailored.cv_job_id,
        wait_for_cv: Boolean(tailored.wait_for_cv)
      };
      var result = await client.from('scheduled_emails').insert(row);
      if (result.error) throw new Error('Could not schedule the email.');
      toast('Approved & assigned to Sender ' + plan.slot + ' (' + plan.email_address + ') for ' + formatTime(plan.send_at) + '.');
      outbox.loaded = false; loadOutbox();
    } catch (error) {
      toast(error.message || 'Could not approve the draft.', true);
    }
  }

  async function saveSender(slot) {
    if (!outbox.userId) return;
    var email = document.getElementById('outbox-sender-' + slot + '-email').value.trim();
    var name = document.getElementById('outbox-sender-' + slot + '-name').value.trim();
    var limit = Math.max(1, Math.min(100, Math.round(Number(document.getElementById('outbox-sender-' + slot + '-limit').value) || 15)));
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Enter a valid sender email.', true); return; }
    var result = await client.from('email_sender_accounts').upsert({ user_id: outbox.userId, slot: slot, email_address: email, display_name: name, daily_limit: limit, enabled: true }, { onConflict: 'user_id,slot' });
    if (result.error) { toast('Could not save the sender.', true); return; }
    toast('Sender ' + slot + ' saved. Add its app password as the GitHub secret SENDER_' + slot + '_APP_PASSWORD.');
    outbox.loaded = false; loadOutbox();
  }

  async function cancel(id) {
    var result = await client.from('scheduled_emails').update({ status: 'cancelled' }).eq('id', id);
    if (result.error) { toast('Could not cancel.', true); return; }
    toast('Cancelled. Use Edit to schedule it again.');
    outbox.loaded = false; loadOutbox();
  }

  function remove(id) {
    confirmModal('Delete this email?', 'The scheduled email is removed from the outbox. Sent emails cannot be deleted here.', 'Delete', async function () {
      var result = await client.from('scheduled_emails').delete().eq('id', id);
      if (result.error) { toast('Could not delete.', true); return; }
      outbox.loaded = false; loadOutbox();
    });
  }

  if (typeof navItems !== 'undefined' && !navItems.some(function (i) { return i.id === 'emails'; })) {
    var at = navItems.findIndex(function (i) { return i.id === 'application-history'; });
    navItems.splice(at >= 0 ? at : navItems.length - 1, 0, { id: 'emails', label: 'Email Outbox', icon: 'mail' });
  }
  var previousRouteHTML = routeHTML;
  routeHTML = function () { return state.route === 'emails' ? outboxHTML() : previousRouteHTML(); };
  if (client) client.auth.onAuthStateChange(function () { outbox.loaded = false; if (state.route === 'emails') rerender(); });

  window.AIH_outbox = { compose: compose, saveCompose: saveCompose, approveBalanced: approveBalanced, _pickBalancedSlotAndTime: pickBalancedSlotAndTime, saveSender: saveSender, addSender: addSender, closeSlot: closeSlot, removeSender: removeSender, cancel: cancel, remove: remove, reload: function () { outbox.loaded = false; loadOutbox(); } };
  // The dashboard can render before this file loads. Refresh the sidebar so
  // the Email Outbox link appears without a page reload.
  var sidebar = document.getElementById('sidebar');
  if (sidebar && typeof sidebarHTML === 'function') sidebar.innerHTML = sidebarHTML();
  if (state.route === 'emails' && typeof render === 'function') render();
})();
