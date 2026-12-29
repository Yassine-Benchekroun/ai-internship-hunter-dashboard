// Phase 2 dashboard behavior and UI refinements.
// This is deliberately additive: the existing dashboard remains the shell,
// while this layer connects normalized profile data and clarifies state.
(function () {
  'use strict';

  var profileCategories = [
    ['skills', 'Skills'],
    ['projects', 'Projects'],
    ['technologies', 'Technologies'],
    ['experience', 'Experience'],
    ['education', 'Education'],
    ['certifications', 'Certifications'],
    ['languages', 'Languages']
  ];

  function ensurePhase2State() {
    state.profileFacts = Array.isArray(state.profileFacts) ? state.profileFacts : [];
    state.profileSync = state.profileSync && typeof state.profileSync === 'object' ? state.profileSync : null;
    state.scheduleConfiguration = state.scheduleConfiguration && typeof state.scheduleConfiguration === 'object' ? state.scheduleConfiguration : null;
    state.runHealth = state.runHealth && typeof state.runHealth === 'object'
      ? state.runHealth
      : { profileSync: null, opportunityIngestion: null, applicationMonitor: null };
    state.connectedEmail = typeof state.connectedEmail === 'string' ? state.connectedEmail : '';
    state.providerConnectionStatus = state.providerConnectionStatus || (state.emailProviderConnected ? 'connected' : 'not_connected');
    state.emailProviderConnected = state.providerConnectionStatus === 'connected';
    // Keep the legacy UI flag derived from the real provider state. Older
    // dashboard payloads used `connected` for sender identity only.
    state.connected = state.providerConnectionStatus === 'connected';
    state.emailProvider = state.emailProvider || '';
    state.countries = Array.isArray(state.countries) ? state.countries : [];
    state.approvedProfileSources = Array.isArray(state.approvedProfileSources) ? state.approvedProfileSources : [];
    state.domainRelevanceEnabled = state.domainRelevanceEnabled !== false;
    state.opportunityTypes = Array.isArray(state.opportunityTypes) ? state.opportunityTypes : ['internship', 'research'];
    state.includePfa = state.includePfa !== false;
    state.includePfe = state.includePfe === true;
    var minM = Number(state.durationMinMonths);
    var maxM = Number(state.durationMaxMonths);
    state.durationMinMonths = Number.isFinite(minM) ? Math.max(1, Math.min(24, Math.round(minM))) : 2;
    state.durationMaxMonths = Number.isFinite(maxM) ? Math.max(state.durationMinMonths, Math.min(24, Math.round(maxM))) : Math.max(state.durationMinMonths, 3);
    state.qualityTarget = Number.isFinite(Number(state.qualityTarget)) ? Math.max(0, Math.min(1000, Math.round(Number(state.qualityTarget)))) : 30;
    state.senderIdentityName = typeof state.senderIdentityName === 'string' ? state.senderIdentityName : '';
    (state.opportunities || []).forEach(function (opportunity) {
      var sections = opportunity.activeSections;
      if (!Array.isArray(sections) || sections.includes('new') || !sections.some(function (section) { return section === 'top' || section === 'lower'; })) return;
      setScoreClassification(opportunity);
    });
  }

  function isApplicationStatus(status) {
    return ['Needs review', 'Ready', 'Already Sent', 'Sent', 'Waiting', 'Replied', 'Interview', 'Offer', 'Rejected', 'No Response', 'Follow-up needed', 'Closed'].includes(status);
  }

  function applicationStatusLabel(status) {
    return isApplicationStatus(status) ? status : 'Needs review';
  }

  function classificationForOpportunity(opportunity) {
    if (Array.isArray(opportunity.activeSections) && opportunity.activeSections.includes('new')) return 'new';
    return Number(opportunity.score || 0) >= MATCH_THRESHOLD ? 'top' : 'lower';
  }

  function classificationLabel(classification) {
    return classification === 'top' ? 'Top Match' : classification === 'lower' ? 'Lower Match' : 'New / Unreviewed';
  }

  function classificationBadge(opportunity) {
    var classification = classificationForOpportunity(opportunity);
    var css = classification === 'top' ? 'cyan' : classification === 'lower' ? 'blue' : 'yellow';
    return '<span class="pill phase2-classification ' + css + '">' + esc(classificationLabel(classification)) + '</span>';
  }

  function applicationBadge(status) {
    var value = applicationStatusLabel(status);
    var css = ['Ready', 'Replied', 'Interview', 'Offer'].includes(value) ? 'green' : value === 'Already Sent' ? 'cyan' : value === 'Needs review' ? 'yellow' : '';
    return '<span class="pill phase2-application-status ' + css + '"><span class="phase2-pill-label">Application</span> ' + esc(value) + '</span>';
  }

  function setScoreClassification(opportunity) {
    var sections = Array.isArray(opportunity.activeSections) ? opportunity.activeSections : [];
    var rank = Number(opportunity.score || 0) >= MATCH_THRESHOLD ? 'top' : 'lower';
    opportunity.activeSections = sections.filter(function (section) {
      return section !== 'new' && section !== 'top' && section !== 'lower';
    });
    opportunity.activeSections.push(rank);
    opportunity.classification = rank;
  }

  function applyScoreClassification(opportunity) {
    if (!opportunity) return;
    setScoreClassification(opportunity);
    if (opportunity.classification === 'top' && !opportunity.sent && applicationStatusLabel(opportunity.status) === 'Needs review') {
      opportunity.status = 'Ready';
    }
  }

  function classifyByScore(id) {
    var opportunity = typeof opp === 'function' ? opp(id) : null;
    if (!opportunity) return;
    applyScoreClassification(opportunity);
    persist();
    render();
    toast('Classified ' + opportunity.org + ' as ' + classificationLabel(opportunity.classification) + '. Application status remains separate.');
  }

  function reclassifySentOpportunities() {
    (state.opportunities || []).forEach(function (opportunity) {
      if (opportunity.sent) applyScoreClassification(opportunity);
    });
  }

  function profileStatus(status, verified) {
    if (status === 'verified' || verified === true) return { label: 'Verified', css: 'verified' };
    if (status === 'source_missing') return { label: 'Source Missing', css: 'source-missing' };
    if (status === 'unverified') return { label: 'New', css: 'new' };
    return { label: 'Needs Review', css: 'needs-review' };
  }

  function profileCategoryKey(category) {
    var normalized = String(category || '').toLowerCase().replace(/[\s_-]+/g, '');
    if (normalized === 'skill' || normalized === 'skills') return 'skills';
    if (normalized === 'project' || normalized === 'projects') return 'projects';
    if (normalized === 'technology' || normalized === 'technologies' || normalized === 'library' || normalized === 'libraries' || normalized === 'framework' || normalized === 'frameworks') return 'technologies';
    if (normalized === 'experience' || normalized === 'workexperience' || normalized === 'researchexperience') return 'experience';
    if (normalized === 'education' || normalized === 'educational') return 'education';
    if (normalized === 'certification' || normalized === 'certifications') return 'certifications';
    if (normalized === 'language' || normalized === 'languages') return 'languages';
    return 'experience';
  }

  function profileFactsByCategory() {
    var grouped = {};
    profileCategories.forEach(function (item) { grouped[item[0]] = []; });
    (state.profileFacts || []).filter(function (fact) {
      return !(fact && fact.owner_hidden === true);
    }).forEach(function (fact) {
      var key = profileCategoryKey(fact.category);
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(fact);
    });
    Object.keys(grouped).forEach(function (key) {
      grouped[key].sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
    });
    return grouped;
  }

  function profileCounts() {
    var facts = (state.profileFacts || []).filter(function (fact) {
      return !(fact && fact.owner_hidden === true);
    });
    return {
      total: facts.length,
      verified: facts.filter(function (fact) { return profileStatus(fact.verification_status, fact.verified).css === 'verified'; }).length,
      needsReview: facts.filter(function (fact) { return ['needs-review', 'source-missing'].includes(profileStatus(fact.verification_status, fact.verified).css); }).length,
      sourceMissing: facts.filter(function (fact) { return fact.verification_status === 'source_missing'; }).length
    };
  }

  function formatProfileDate(value) {
    if (!value) return 'Not recorded';
    return typeof fmtDate === 'function' ? fmtDate(String(value).slice(0, 10)) : String(value).slice(0, 10);
  }

  function profileSyncSummary() {
    var run = state.profileSync;
    if (!run) {
      return {
        scheduled: false,
        last: 'Not scheduled yet',
        sources: 'GitHub · Portfolio',
        added: '0',
        updated: '0',
        review: '0',
        duplicates: '0'
      };
    }
    var sources = Array.isArray(run.sources_checked)
      ? run.sources_checked.map(function (source) {
        if (typeof source === 'string') return source;
        if (source && typeof source === 'object') return source.source_name || source.source_type || source.name || source.source_url || '';
        return '';
      }).filter(Boolean).join(' · ')
      : 'No approved sources loaded';
    return {
      scheduled: true,
      last: formatProfileDate(run.completed_at || run.started_at),
      sources: sources || 'No sources recorded',
      added: String(run.records_inserted || 0),
      updated: String(run.records_updated || 0),
      review: String(run.records_needing_review || 0),
      duplicates: String(run.duplicates_ignored || 0)
    };
  }

  function profileSyncHTML() {
    var summary = profileSyncSummary();
    return '<div class="phase2-sync-card">' +
      '<div class="phase2-sync-head"><div><div class="phase2-eyebrow">Profile synchronization</div><h3>Profile sync status</h3></div><span class="pill ' + (summary.scheduled ? 'green' : 'yellow') + '">' + (summary.scheduled ? esc(String(state.profileSync.status || 'Recorded')) : 'Not scheduled') + '</span></div>' +
      '<div class="phase2-sync-grid"><div><span>Last Profile Sync</span><strong>' + esc(summary.last) + '</strong></div><div><span>Sources</span><strong>' + esc(summary.sources) + '</strong></div><div><span>Changes</span><strong>+ ' + esc(summary.added) + ' added · ~ ' + esc(summary.updated) + ' updated</strong></div><div><span>Review queue</span><strong>! ' + esc(summary.review) + ' needs review · ' + esc(summary.duplicates) + ' duplicates ignored</strong></div></div>' +
      '<div class="phase2-sync-note">' + (summary.scheduled ? 'This summary reflects the latest recorded profile sync run.' : 'Profile synchronization not scheduled yet. No successful synchronization is being claimed.') + '</div>' +
      '</div>';
  }

  function runHealthDate(run) {
    if (!run) return 'Not recorded';
    return formatProfileDate(run.completedAt || run.startedAt);
  }

  function runHealthStatus(run) {
    return run ? String(run.status || 'Recorded') + (run.dryRun ? ' · dry run' : '') : 'Not recorded';
  }

  function runHealthStatusClass(run) {
    if (!run) return 'yellow';
    if (run.status === 'completed') return 'green';
    if (run.status === 'failed') return 'red';
    return 'yellow';
  }

  function runHealthCard(title, description, run, detail) {
    return '<div class="phase2-run-health-card"><div class="phase2-run-health-card-head"><div><h3>' + esc(title) + '</h3><div class="panel-kicker">' + esc(description) + '</div></div><span class="pill ' + runHealthStatusClass(run) + '">' + esc(runHealthStatus(run)) + '</span></div><div class="phase2-run-health-meta"><span>Last recorded</span><strong>' + esc(runHealthDate(run)) + '</strong></div><div class="phase2-run-health-detail">' + esc(detail) + '</div></div>';
  }

  function discoveryQuotaSummary(run) {
    if (!run || run.dailyTarget == null || run.dailyDiscovered == null || run.dailyShortfall == null) return '';
    var progress = run.dailyDiscovered + ' of ' + run.dailyTarget + ' new opportunities';
    progress += run.dailyShortfall > 0 ? ' · ' + run.dailyShortfall + ' short of quota' : ' · quota met';
    if (run.dryRun && run.dryRunNewCandidates != null) {
      progress += ' · dry run found ' + run.dryRunNewCandidates + ' unsaved candidates';
    }
    if (run.searchRequestLimit != null && run.searchRequestsMonthToDate != null && run.searchRequestsRemaining != null) {
      progress += ' · search API ' + run.searchRequestsMonthToDate + '/' + run.searchRequestLimit + ' used, ' + run.searchRequestsRemaining + ' left';
    }
    if (run.missingSearchProvider) progress += ' · broad search provider is unconfigured';
    return progress;
  }

  function runHealthHTML() {
    var health = state.runHealth || {};
    var profile = health.profileSync;
    var ingestion = health.opportunityIngestion;
    var monitor = health.applicationMonitor;
    var profileDetail = profile
      ? '+' + profile.recordsInserted + ' added · ~' + profile.recordsUpdated + ' updated · ' + profile.duplicatesIgnored + ' duplicates · ' + profile.errorCount + ' errors'
      : 'No profile sync run recorded';
    var ingestionDetail = ingestion
      ? ingestion.opportunitiesReceived + ' received · ' + ingestion.opportunitiesInserted + ' inserted · ' + ingestion.opportunitiesUpdated + ' updated · ' + ingestion.duplicatesIgnored + ' duplicates · ' + ingestion.errorCount + ' errors'
      : 'No opportunity ingestion run recorded';
    var quotaSummary = discoveryQuotaSummary(ingestion);
    if (quotaSummary) ingestionDetail = quotaSummary + ' · ' + ingestionDetail;
    var monitorDetail = monitor
      ? monitor.messagesScanned + ' messages scanned · ' + monitor.applicationsUpdated + ' applications updated · ' + monitor.followUpDraftsCreated + ' drafts · ' + monitor.errorCount + ' errors' + (monitor.dryRun ? ' · dry run' : '')
      : 'No application monitor run recorded';
    return '<div class="panel pad phase2-run-health"><div class="panel-head"><div class="panel-title"><div class="title-icon">' + icon('clock') + '</div><div><h2>Run health</h2><div class="panel-kicker">Safe owner-scoped summaries from backend run history</div></div></div><span class="pill cyan">No secrets</span></div><div class="phase2-run-health-grid">' + runHealthCard('Profile Sync', 'Verified profile facts', profile, profileDetail) + runHealthCard('Opportunity Discovery', 'Normalized opportunity intake', ingestion, ingestionDetail) + runHealthCard('Application Monitor', 'Read-only mailbox monitoring', monitor, monitorDetail) + '</div><div class="phase2-sync-note">Only status, date, bounded counts, and error counts are shown. Tokens, message bodies, source excerpts, and credentials stay out of the dashboard.</div></div>';
  }

  function approvedProfileSources() {
    return Array.isArray(state.approvedProfileSources)
      ? state.approvedProfileSources.filter(function (source) {
        return source && typeof source === 'object' && source.source_type && source.source_name && source.source_url;
      })
      : [];
  }

  function approvedSourceUrl(source) {
    try {
      var url = new URL(String(source.source_url || ''));
      return url.protocol === 'https:' ? url.href : '';
    } catch (error) {
      return '';
    }
  }

  function approvedSourceLinksHTML() {
    var sources = approvedProfileSources();
    if (!sources.length) return '<span class="muted">Sign in to view approved profile sources.</span>';
    return sources.map(function (source) {
      var href = approvedSourceUrl(source);
      var label = source.source_name || source.source_type || 'Approved source';
      return href
        ? '<a class="source-link" href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(label) + ' ' + icon('external') + '</a>'
        : '<span class="source-link muted">' + esc(label) + '</span>';
    }).join('');
  }

  function approvedSourcesOverviewHTML() {
    var sources = approvedProfileSources();
    return '<div class="section-space"><div class="panel-head"><div><h3>Source registry</h3><div class="panel-kicker">Approved sources loaded from private backend settings.</div></div><span class="pill ' + (sources.length ? 'cyan' : 'yellow') + '">' + (sources.length ? sources.length + ' source' + (sources.length === 1 ? '' : 's') : 'Not configured') + '</span></div><div class="list-stack">' + approvedSourceLinksHTML() + '</div></div>';
  }

  function safeEvidenceUrl(value) {
    if (!value) return '';
    try {
      var url = new URL(String(value));
      if (url.protocol !== 'https:') return '';
      var normalizedPath = url.pathname.replace(/\/+$/, '');
      var approved = approvedProfileSources().some(function (source) {
        var sourceUrl = approvedSourceUrl(source);
        if (!sourceUrl) return false;
        var base = new URL(sourceUrl);
        var basePath = base.pathname.replace(/\/+$/, '');
        return url.origin === base.origin && (!basePath || normalizedPath === basePath || normalizedPath.indexOf(basePath + '/') === 0);
      });
      return approved ? url.href : '';
    } catch (error) {
      return '';
    }
  }

  function evidenceHTML(fact) {
    var evidence = Array.isArray(fact.evidence) ? fact.evidence : [];
    if (!evidence.length) return '<span class="phase2-source-missing">No source evidence recorded</span>';
    return evidence.map(function (item) {
      var label = item.source_name || item.source_type || 'Approved source';
      var text = item.evidence ? ' · ' + item.evidence : '';
      var safeUrl = safeEvidenceUrl(item.source_url);
      var href = safeUrl ? ' href="' + esc(safeUrl) + '" target="_blank" rel="noopener"' : '';
      return '<a class="phase2-evidence"' + href + '>' + esc(label + text) + '</a>';
    }).join(' ');
  }

  function profileFactHTML(fact) {
    var stateLabel = profileStatus(fact.verification_status, fact.verified);
    var ownerManaged = fact.origin === 'owner';
    var actions = ownerManaged
      ? '<div class="phase2-fact-actions"><button class="btn small ghost" onclick="openProfileFactEditor(\'\',\'' + esc(fact.id) + '\')">Edit</button><button class="btn small danger" onclick="removeProfileFact(\'' + esc(fact.id) + '\')">Remove</button></div>'
      : '<div class="phase2-fact-actions"><span class="phase2-fact-origin">Source-managed</span><button class="btn small danger" onclick="removeProfileFact(\'' + esc(fact.id) + '\')">Remove</button></div>';
    return '<div class="phase2-fact"><div class="phase2-fact-main"><div class="phase2-fact-name">' + esc(fact.name || 'Unnamed fact') + '</div><div class="phase2-fact-description">' + esc(fact.description || 'No additional description recorded.') + '</div><div class="phase2-fact-evidence">' + evidenceHTML(fact) + '</div></div><div class="phase2-fact-meta"><span class="phase2-status ' + stateLabel.css + '">' + stateLabel.label + '</span><span>' + (ownerManaged ? 'Owner-added · review required' : 'Last verified · ' + esc(formatProfileDate(fact.last_verified_at))) + '</span>' + actions + '</div></div>';
  }

  function profileCategoryCard(title, facts, category) {
    return '<div class="profile-card phase2-profile-card"><div class="phase2-category-head"><h3>' + esc(title) + '</h3><div class="button-row"><span class="pill cyan">' + facts.length + '</span><button class="btn small ghost" onclick="openProfileFactEditor(\'' + esc(category) + '\')">+ Add</button></div></div>' + (facts.length ? '<div class="profile-items">' + facts.map(profileFactHTML).join('') + '</div>' : '<div class="phase2-empty-fact">No profile facts recorded yet. Add an owner entry for review.</div>') + '</div>';
  }

  function canonicalProfileCategory(category) {
    var key = String(category || '').toLowerCase();
    return { skills: 'skill', projects: 'project', technologies: 'technology', experience: 'experience', education: 'education', certifications: 'certification', languages: 'language' }[key] || key;
  }

  function profileCategoryLabel(category) {
    var key = String(category || '').toLowerCase();
    var item = profileCategories.find(function (entry) { return entry[0] === key; });
    return item ? item[1] : 'Profile fact';
  }

  function openProfileFactEditor(category, factId) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var fact = (state.profileFacts || []).find(function (item) { return item.id === factId; });
    if (fact && fact.origin !== 'owner') {
      toast('Source-managed facts are read-only. Add an owner entry instead.', true);
      return;
    }
    var canonical = canonicalProfileCategory(category || fact?.category);
    var title = fact ? 'Edit owner-added ' + profileCategoryLabel(category || fact.category).toLowerCase() : 'Add ' + profileCategoryLabel(category).toLowerCase();
    modal(esc(title), 'Owner entries are saved as Needs review and are not treated as approved-source evidence.', '<div class="form-grid">' + formField('Name', 'profile-fact-name', fact?.name || '', 'text', true) + formField('Description or details', 'profile-fact-description', fact?.description || '', 'textarea', true) + '</div><div class="helper-note">Source-verified facts remain managed by Profile Sync. Owner entries can be edited or removed, but they will not be used as verified evidence until an approved source confirms them.</div>', '<button class="btn ghost" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="saveProfileFact(\'' + (fact ? 'update' : 'add') + '\',\'' + esc(fact?.id || '') + '\',\'' + esc(canonical) + '\')">Save</button>');
  }

  async function saveProfileFact(action, factId, category) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var nameInput = document.getElementById('profile-fact-name');
    var descriptionInput = document.getElementById('profile-fact-description');
    var name = nameInput ? nameInput.value.trim() : '';
    var description = descriptionInput ? descriptionInput.value.trim() : '';
    if (!name) { toast('Add a name for this profile fact.', true); return; }
    if (typeof window.AIH_manageProfileFact !== 'function') { toast('Profile editing is not available until the owner session is loaded.', true); return; }
    try {
      await window.AIH_manageProfileFact(action, factId, category, name, description);
      closeModal();
      toast(action === 'add' ? 'Owner entry added as Needs review.' : 'Owner entry updated.');
    } catch (error) {
      toast(error && error.message ? error.message : 'Profile fact could not be saved.', true);
    }
  }

  function removeProfileFact(id) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var fact = (state.profileFacts || []).find(function (item) { return item.id === id; });
    var name = fact?.name || 'this fact';
    var sourceManaged = fact && fact.origin !== 'owner';
    var prompt = sourceManaged
      ? 'Hide “' + name + '” from the Verified Profile registry? Its source evidence stays in history and it may return if a future approved sync confirms it again.'
      : 'Hide “' + name + '” from the Verified Profile registry? The owner entry remains recoverable in the backend history.';
    confirmModal(sourceManaged ? 'Remove source-managed profile fact?' : 'Remove owner-added profile fact?', prompt, 'Remove fact', function () {
      if (typeof window.AIH_manageProfileFact !== 'function') { toast('Profile editing is not available until the owner session is loaded.', true); return; }
      window.AIH_manageProfileFact('remove', id, null, null, null).then(function () {
        toast('Owner-added profile fact removed.');
      }).catch(function (error) {
        toast(error && error.message ? error.message : 'Profile fact could not be removed.', true);
      });
    });
  }

  var importLinkLimit = 30;
  var discoveryRunPending = false;
  var discoveryRunMessage = '';
  var importMessages = {
    verified_profile_unavailable_or_stale: 'Run Verified Profile Sync before importing.',
    profile_sync_in_progress: 'Wait for Verified Profile Sync to finish, then retry.',
    search_targets_unavailable: 'Set your target countries and opportunity types in Settings.',
    unsupported_import_source: 'Some links use an unsupported site. Use a direct employer or approved posting link.',
    opportunity_posting_not_found: 'Some links do not contain supported posting data.',
    opportunity_source_read_failed: 'Some posting pages could not be opened.',
    opportunity_source_posting_mismatch: 'Some links do not point directly to a posting.',
    discovery_time_budget_reached: 'The check ran out of time. Try a smaller batch.',
    opportunity_ingestion_failed: 'Some verified postings could not be saved.',
    master_cv_content_unavailable: 'Save a Master CV to prepare application materials.',
    application_preparation_failed: 'Some application materials could not be prepared.'
  };

  function reportCount(counts, key) {
    return Number.isSafeInteger(counts[key]) && counts[key] > 0 ? counts[key] : 0;
  }

  function parseImportLinks(value) {
    var links = new Set();
    var lines = String(value || '').split(/\r?\n/);
    for (var index = 0; index < lines.length; index += 1) {
      var line = lines[index].trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '');
      if (!line) continue;
      var candidate = line.match(/^\[[^\]]*\]\((https:\/\/\S+)\)$/i)?.[1] ||
        line.match(/^<(https:\/\/\S+)>$/i)?.[1] || line;
      try {
        var url = new URL(candidate);
        if (!/^https:\/\//i.test(candidate) || /\s/.test(candidate) ||
            url.username || url.password || (url.port && url.port !== '443')) throw new Error();
        url.hash = '';
        if (url.href.length > 450) throw new Error();
        links.add(url.href);
      } catch {
        throw new Error('Line ' + (index + 1) + ' must contain one public HTTPS posting link.');
      }
    }
    if (!links.size || links.size > importLinkLimit) {
      throw new Error('Enter between 1 and ' + importLinkLimit + ' distinct posting links.');
    }
    return Array.from(links);
  }

  function openOpportunityLinkImport() {
    if (!window.AIH_requireOwner?.()) return;
    modal('Import posting links', 'Paste up to 30 direct job posting URLs, one per line.',
      formField('Posting links', 'phase2-import-urls', '', 'textarea', true,
        'rows="8" maxlength="16000" spellcheck="false" placeholder="https://example.org/careers/job"') +
      '<div class="helper-note">Preview checks eligibility. Import adds eligible postings to Opportunity History.</div>' +
      '<p id="phase2-import-status" class="phase2-sync-note" role="status" aria-live="polite"></p>',
      '<button type="button" class="btn ghost" onclick="closeModal()">Close</button>' +
      '<button type="button" id="phase2-import-preview" class="btn ghost" onclick="submitOpportunityLinkImport(true)">Preview</button>' +
      '<button type="button" id="phase2-import-submit" class="btn primary" onclick="submitOpportunityLinkImport(false)">Import links</button>');
    document.getElementById('phase2-import-urls')?.focus();
  }

  function importReportMessage(report, dryRun) {
    if (report.status === 'running') return 'This request is still running. Check Opportunity History before retrying.';
    var counts = report.counts || {};
    function count(key) { return reportCount(counts, key); }
    var warnings = Array.isArray(report.errors) ? report.errors : [];
    var errors = new Set(warnings.filter(function (code) {
      return typeof code === 'string' && Object.hasOwn(importMessages, code);
    }).map(function (code) { return importMessages[code]; }));
    var saved = count('inserted_count') + count('updated_count');
    var checked = count('valid_opportunities') + count('rejected_domain') + count('rejected_other');
    var status = checked || saved || count('duplicate_count')
      ? (dryRun
        ? count('valid_opportunities') + ' eligible postings. ' + count('duplicate_count') + ' duplicates. '
        : count('inserted_count') + ' added. ' + count('updated_count') + ' updated. ' + count('duplicate_count') + ' duplicates. ') +
        (count('rejected_domain') + count('rejected_other')) + ' rejected.'
      : 'No eligible postings were ' + (dryRun ? 'found.' : 'imported.');
    if (report.refresh_failed) errors.add('The import saved. Reload the dashboard to see those records.');
    if (warnings.length && !errors.size && report.status !== 'completed') errors.add('The check did not finish cleanly. You can retry with fewer links.');
    return [status].concat(Array.from(errors)).join(' ');
  }

  function discoveryRunSummary(report) {
    if (report.status === 'running') return 'Discovery is already running. Check Run health for its result.';
    var counts = report.counts || {};
    var label = { completed: 'Completed', partial: 'Partially completed', failed: 'Failed', blocked: 'Blocked' }[report.status];
    var parts = [
      label + '.',
      reportCount(counts, 'inserted_count') + ' added.',
      reportCount(counts, 'updated_count') + ' updated.'
    ];
    var target = reportCount(counts, 'daily_target');
    if (target) {
      parts.push(reportCount(counts, 'daily_discovered') + ' of ' + target + ' new opportunities today.');
    }
    var warnings = Array.isArray(report.errors) ? report.errors : [];
    if (warnings.includes('verified_profile_unavailable_or_stale')) {
      parts.push('Run Verified Profile Sync before trying again.');
    } else if (warnings.includes('profile_sync_in_progress')) {
      parts.push('Wait for Verified Profile Sync to finish.');
    } else if (warnings.includes('search_targets_unavailable')) {
      parts.push(importMessages.search_targets_unavailable);
    } else if (warnings.includes('approved_search_configuration_unavailable')) {
      parts.push('Discovery sources need to be configured.');
    } else if (warnings.includes('configured_public_sources_exhausted')) {
      parts.push('Discovery finished checking the configured sources.');
    }
    if (report.refresh_failed) parts.push('Reload the dashboard to update the latest results.');
    return parts.join(' ');
  }

  function updateDiscoveryRunControl() {
    var button = document.getElementById('phase2-discovery-run');
    var status = document.getElementById('phase2-discovery-run-status');
    if (button) button.disabled = discoveryRunPending;
    if (status) status.textContent = discoveryRunMessage;
  }

  async function runOpportunityDiscoveryNow() {
    if (!window.AIH_requireOwner?.() || discoveryRunPending) return;
    discoveryRunPending = true;
    discoveryRunMessage = 'Searching configured sources and verifying postings…';
    updateDiscoveryRunControl();
    try {
      if (typeof window.AIH_runOpportunityDiscovery !== 'function') {
        throw new Error('Reload the dashboard to run discovery.');
      }
      var result = await window.AIH_runOpportunityDiscovery();
      discoveryRunMessage = discoveryRunSummary(result);
    } catch (error) {
      discoveryRunMessage = error instanceof Error ? error.message : 'Discovery could not be confirmed. Check Run health.';
    } finally {
      discoveryRunPending = false;
      updateDiscoveryRunControl();
    }
  }

  async function submitOpportunityLinkImport(dryRun) {
    if (!window.AIH_requireOwner?.()) return;
    var input = document.getElementById('phase2-import-urls');
    var status = document.getElementById('phase2-import-status');
    var preview = document.getElementById('phase2-import-preview');
    var submit = document.getElementById('phase2-import-submit');
    if (!input || !status || !preview || !submit || submit.disabled) return;
    try {
      var links = parseImportLinks(input.value);
      input.disabled = preview.disabled = submit.disabled = true;
      status.textContent = dryRun ? 'Checking posting links…' : 'Verifying and importing posting links…';
      if (typeof window.AIH_importOpportunityLinks !== 'function') throw new Error('Reload the dashboard to use the importer.');
      var report = await window.AIH_importOpportunityLinks(links, dryRun);
      status.textContent = importReportMessage(report, dryRun);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'The import could not be completed.';
    } finally {
      input.disabled = preview.disabled = submit.disabled = false;
    }
  }

  function profileHTMLPhase2() {
    ensurePhase2State();
    var grouped = profileFactsByCategory();
    var demoMode = !window.__AIH_OWNER_SESSION;
    var sources = approvedProfileSources();
    var primarySourceUrl = sources.length ? approvedSourceUrl(sources[0]) : '';
    var profileAction = primarySourceUrl
      ? '<a class="btn ghost" href="' + esc(primarySourceUrl) + '" target="_blank" rel="noopener">' + icon('external') + ' Open approved source</a>'
      : '<span class="btn ghost">Approved sources load after owner sign-in</span>';
    return pageIntro('Source of truth', 'Verified Profile Registry', 'Source-verified facts supply factual claims to CVs and emails. Owner entries are editable and remain marked Needs review until an approved source confirms them.', profileAction) +
      (demoMode ? '<div class="notice phase2-demo-notice"><strong>DEMO DATA</strong> · This signed-out preview is not connected to the private profile registry. Empty categories are intentional; no demo fact is presented as verified.</div>' : '') +
      profileSyncHTML() +
      '<div class="source-banner"><div><h3>Approved sources</h3><div class="panel-kicker">Only backend-approved evidence may add profile facts or mark them Verified. Owner entries are clearly labeled and reviewable.</div></div><div class="source-links">' + approvedSourceLinksHTML() + '</div></div>' +
      '<div class="profile-grid phase2-profile-grid">' + profileCategories.map(function (item) { return profileCategoryCard(item[1], grouped[item[0]] || [], item[0]); }).join('') + '</div>';
  }

  function overviewProfileCard() {
    var counts = profileCounts();
    return '<div class="panel pad phase2-overview-profile"><div class="panel-head"><div class="panel-title"><div class="title-icon">' + icon('shield') + '</div><div><h2>Verified Profile</h2><div class="panel-kicker">Live Supabase registry summary</div></div></div><span class="pill ' + (counts.total ? 'cyan' : 'yellow') + '">' + (counts.total ? counts.verified + ' verified' : 'Not populated') + '</span></div><div class="phase2-overview-profile-stats"><div><strong>' + counts.total + '</strong><span>Profile facts</span></div><div><strong>' + counts.verified + '</strong><span>Verified</span></div><div><strong>' + counts.needsReview + '</strong><span>Needs review</span></div></div><div class="phase2-sync-note">Last Sync: ' + esc(profileSyncSummary().last) + '</div><button class="btn small ghost" onclick="navigate(\'profile\')">Open Verified Profile ' + icon('chevron') + '</button></div>';
  }

  function overviewHTMLPhase2() {
    var html = overviewHTMLOriginal();
    var marker = '<div class="dashboard-grid">';
    return html.replace('<div id="public-source-registry"></div>', approvedSourcesOverviewHTML())
      .replace(marker, '<div class="phase2-overview-profile-wrap">' + overviewProfileCard() + runHealthHTML() + '</div>' + marker);
  }

  function settingsListInput(value) {
    return Array.isArray(value) ? value.join(', ') : '';
  }

  function parseSettingsList(value) {
    return String(value || '').split(/[\n,]/).map(function (item) { return item.trim(); }).filter(Boolean);
  }

  function parseApprovedSources(value) {
    var raw = String(value || '').trim();
    if (!raw) return [];
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error('Approved profile sources must be valid JSON.');
    }
    if (!Array.isArray(parsed)) throw new Error('Approved profile sources must be a JSON array.');
    return parsed.map(function (source) {
      if (!source || typeof source !== 'object') throw new Error('Each approved profile source must be an object.');
      var normalized = {
        source_type: String(source.source_type || '').trim(),
        source_name: String(source.source_name || '').trim(),
        source_url: String(source.source_url || '').trim()
      };
      if (!normalized.source_type || !normalized.source_name || !normalized.source_url) {
        throw new Error('Each approved profile source needs a type, name, and URL.');
      }
      return normalized;
    });
  }

  async function persistSettings(fields, message) {
    try {
      if (window.AIH_saveBackendSettings) await window.AIH_saveBackendSettings(fields);
      persist();
      render();
      toast(message);
    } catch {
      toast('Settings could not be saved. Reload the page before trying again.', true);
    }
  }

  function saveDailyQuota(value) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    state.qualityTarget = Number(value);
    return persistSettings(['daily_opportunity_target'], 'Daily quota updated.');
  }

  function toggleInternshipTrack(track, enabled) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var wasPfa = state.includePfa !== false;
    var wasPfe = state.includePfe === true;
    if (track === 'pfa') state.includePfa = Boolean(enabled);
    if (track === 'pfe') state.includePfe = Boolean(enabled);
    // Suggest sensible default month ranges when switching cleanly between PFA-only and PFE-only.
    if (state.includePfa && !state.includePfe && (!wasPfa || wasPfe) && state.durationMinMonths >= 4) {
      state.durationMinMonths = 2;
      state.durationMaxMonths = 3;
    } else if (state.includePfe && !state.includePfa && (!wasPfe || wasPfa) && state.durationMaxMonths <= 3) {
      state.durationMinMonths = 4;
      state.durationMaxMonths = 6;
    }
    var activeLabel = state.includePfa && state.includePfe
      ? 'PFA + PFE (' + state.durationMinMonths + '–' + state.durationMaxMonths + ' months)'
      : state.includePfa
        ? 'PFA only (' + state.durationMinMonths + '–' + state.durationMaxMonths + ' months)'
        : state.includePfe
          ? 'PFE only (' + state.durationMinMonths + '–' + state.durationMaxMonths + ' months)'
          : 'No PFA/PFE track filter';
    return persistSettings(['include_pfa', 'include_pfe', 'duration_min_months', 'duration_max_months'], 'Search track saved: ' + activeLabel + '.');
  }

  function saveInternshipDuration() {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var minEl = document.getElementById('phase2-duration-min');
    var maxEl = document.getElementById('phase2-duration-max');
    var minM = Math.max(1, Math.min(24, Math.round(Number(minEl ? minEl.value : state.durationMinMonths) || 2)));
    var maxM = Math.max(1, Math.min(24, Math.round(Number(maxEl ? maxEl.value : state.durationMaxMonths) || 3)));
    if (maxM < minM) maxM = minM;
    state.durationMinMonths = minM;
    state.durationMaxMonths = maxM;
    return persistSettings(['duration_min_months', 'duration_max_months'], 'Internship duration saved: ' + minM + (minM === maxM ? ' month' + (minM > 1 ? 's' : '') : '–' + maxM + ' months') + '.');
  }

  function saveBackendSettings() {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var countries = document.getElementById('phase2-target-countries');
    var types = document.getElementById('phase2-opportunity-types');
    var domain = document.getElementById('phase2-domain-relevance');
    var sources = document.getElementById('phase2-approved-sources');
    var parsedSources;
    try {
      parsedSources = parseApprovedSources(sources ? sources.value : '[]');
    } catch (error) {
      toast(error.message, true);
      return;
    }
    state.countries = parseSettingsList(countries && countries.value);
    state.opportunityTypes = parseSettingsList(types && types.value);
    state.domainRelevanceEnabled = !domain || domain.value === 'enabled';
    state.approvedProfileSources = parsedSources;
    return persistSettings(['target_countries', 'opportunity_types', 'domain_relevance_enabled', 'approved_profile_sources'], 'Discovery and profile settings saved.');
  }

  // This is the single authoritative Settings renderer. index.html keeps only
  // an empty compatibility placeholder until this enhancement layer loads.
  function settingsHTMLPhase2() {
    ensurePhase2State();
    var identity = state.connectedEmail || '';
    var providerConnected = state.providerConnectionStatus === 'connected';
    var providerStatus = state.providerConnectionStatus;
    var providerLabel = providerConnected ? 'Connected' : (providerStatus === 'error' ? 'Connection error' : providerStatus === 'revoked' ? 'Access revoked' : 'Not connected');
    var targetOptions = [10, 20, 30, 40];
    if (!targetOptions.includes(state.qualityTarget)) targetOptions.unshift(state.qualityTarget);
    var sourceSummary = state.approvedProfileSources.length
      ? state.approvedProfileSources.map(function (source) { return esc(source.source_name) + ' · ' + esc(source.source_url); }).join('<br/>')
      : 'No approved profile sources configured.';
    var schedulesEnabled = Boolean(state.scheduleConfiguration && state.scheduleConfiguration.recurrence_enabled);
    var scheduleStatus = schedulesEnabled ? '<span class="pill green">Scheduled</span>' : '<span class="pill yellow">Deployed · disabled</span>';
    var scheduleText = schedulesEnabled ? 'Recurring triggers are enabled for the configured owner account.' : 'Worker contracts are deployed, but recurring triggers remain disabled until manual validation is complete.';
    var quotaSummary = discoveryQuotaSummary(state.runHealth.opportunityIngestion);
    var discoveryRunControl = window.__AIH_OWNER_SESSION
      ? '<div class="phase2-discovery-action"><button type="button" class="btn small ghost" id="phase2-discovery-run" onclick="runOpportunityDiscoveryNow()"' + (discoveryRunPending ? ' disabled' : '') + '>Run discovery now</button><p id="phase2-discovery-run-status" role="status">' + esc(discoveryRunMessage) + '</p></div>'
      : '';
    return pageIntro('Control room', 'Settings', 'Configure discovery, profile data, and automation safeguards.', '') +
      '<div class="settings-grid phase2-settings-grid">' +
      '<div class="setting-card"><div class="panel-head"><h2>Matching & discovery</h2></div>' +
      '<div class="setting-row"><div><div class="setting-name">Match threshold</div><div class="setting-help">Top Matches score 70–100. Lower Matches score 0–69.</div></div><span class="pill cyan">Fixed at ' + MATCH_THRESHOLD + '</span></div>' +
      '<div class="setting-row"><div><label for="phase2-daily-quota" class="setting-name">Daily discovery quota</label><div class="setting-help">Required number of new, verified opportunities per day.</div>' + (quotaSummary ? '<div class="setting-help">Last run · ' + esc(quotaSummary) + '</div>' : '') + '</div><select id="phase2-daily-quota" class="select" onchange="saveDailyQuota(this.value)">' + targetOptions.map(function (value) { return '<option value="' + value + '"' + (state.qualityTarget === value ? ' selected' : '') + '>' + value + ' opportunities</option>'; }).join('') + '</select></div>' +
      '<div class="setting-row"><div><div class="setting-name">Domain relevance filter</div><div class="setting-help">Unrelated opportunities are filtered before scoring.</div></div><select id="phase2-domain-relevance" class="select"><option value="enabled" ' + (state.domainRelevanceEnabled ? 'selected' : '') + '>Enabled</option><option value="disabled" ' + (!state.domainRelevanceEnabled ? 'selected' : '') + '>Disabled</option></select></div>' +
      '<div class="setting-row"><div><div class="setting-name">Opportunity types</div><div class="setting-help">Stored in backend settings and used by future discovery.</div></div><input id="phase2-opportunity-types" class="input" value="' + esc(settingsListInput(state.opportunityTypes)) + '" placeholder="internship, research"/></div>' +
      '<div class="setting-row phase2-track-row"><div><div class="setting-name">Internship track (PFA / PFE)</div><div class="setting-help">Toggle PFA (short / summer internship) and/or PFE (graduation thesis). Discovery and email search only keep opportunities matching your active selection.</div></div>' +
      '<div class="phase2-track-toggles">' +
        '<label class="phase2-switch"><input id="phase2-toggle-pfa" type="checkbox"' + (state.includePfa ? ' checked' : '') + ' onchange="toggleInternshipTrack(\'pfa\', this.checked)"/><span class="phase2-slider"></span><span class="phase2-switch-label">PFA</span></label>' +
        '<label class="phase2-switch"><input id="phase2-toggle-pfe" type="checkbox"' + (state.includePfe ? ' checked' : '') + ' onchange="toggleInternshipTrack(\'pfe\', this.checked)"/><span class="phase2-slider"></span><span class="phase2-switch-label">PFE</span></label>' +
      '</div></div>' +
      (state.includePfa || state.includePfe
        ? '<div class="setting-row phase2-duration-row" id="phase2-duration-box"><div><div class="setting-name">Duration to search (months)</div><div class="setting-help">Active rule: <strong>' + esc((state.includePfa && state.includePfe ? 'PFA + PFE' : state.includePfa ? 'PFA' : 'PFE') + ' · ' + state.durationMinMonths + (state.durationMinMonths === state.durationMaxMonths ? ' month' + (state.durationMinMonths > 1 ? 's' : '') : '–' + state.durationMaxMonths + ' months')) + '</strong>. Postings outside this duration are filtered out.</div></div>' +
          '<div class="phase2-duration-inputs">' +
            '<label>Min <input id="phase2-duration-min" class="input" type="number" min="1" max="24" value="' + esc(state.durationMinMonths) + '" onchange="saveInternshipDuration()"/></label>' +
            '<label>Max <input id="phase2-duration-max" class="input" type="number" min="1" max="24" value="' + esc(state.durationMaxMonths) + '" onchange="saveInternshipDuration()"/></label>' +
            '<button type="button" class="btn small primary" onclick="saveInternshipDuration()">Save</button>' +
          '</div></div>'
        : '') +
      '</div>' +
      '<div class="setting-card"><div class="panel-head"><div><h2>Approved sources & countries</h2><div class="panel-kicker">Backend-authoritative values; no choices are invented.</div></div><span class="pill ' + (state.approvedProfileSources.length ? 'cyan' : 'yellow') + '">' + (state.approvedProfileSources.length ? state.approvedProfileSources.length + ' source' + (state.approvedProfileSources.length === 1 ? '' : 's') : 'Sources not configured') + '</span></div>' +
      '<div class="setting-row"><div><div class="setting-name">Target countries</div><div class="setting-help">Leave blank until approved countries are provided.</div></div><textarea id="phase2-target-countries" class="input" rows="3" placeholder="One country per line or comma-separated">' + esc(settingsListInput(state.countries)) + '</textarea></div>' +
      '<div class="setting-row"><div><div class="setting-name">Approved profile sources</div><div class="setting-help">Leave as [] until approved source values are provided. JSON fields: source_type, source_name, source_url.</div></div><textarea id="phase2-approved-sources" class="input" rows="6" spellcheck="false">' + esc(JSON.stringify(state.approvedProfileSources, null, 2)) + '</textarea></div>' +
      '<div class="setting-row"><div><div class="setting-name">Current backend source summary</div><div class="setting-help">' + sourceSummary + '</div></div><button class="btn small primary" onclick="saveBackendSettings()">Save backend settings</button></div></div>' +
      '<div class="setting-card"><div class="panel-head"><div><h2>Email identity & connection</h2><div class="panel-kicker">These are intentionally separate concepts</div></div><span class="pill ' + (providerConnected ? 'green' : 'yellow') + '">' + (providerConnected ? 'Provider connected' : 'Provider not connected') + '</span></div>' +
      '<div class="setting-row phase2-identity-row"><div><label for="phase2-sender-name" class="setting-name">Sender name</label><div class="setting-help">Signs new application and follow-up email drafts.</div></div><div class="phase2-identity-editor"><input id="phase2-sender-name" type="text" autocomplete="name" maxlength="160" value="' + esc(state.senderIdentityName) + '" placeholder="Your full name"/><button id="phase2-save-sender-name" type="button" class="btn small primary" onclick="saveSenderName()">Save name</button></div></div>' +
      '<div class="setting-row phase2-identity-row"><div><div class="setting-name">Sender identity</div><div class="setting-help">Saved address used in drafts. It does not authorize Gmail or another provider.</div></div><div class="phase2-identity-editor"><input id="phase2-sender-email" type="email" value="' + esc(identity) + '" placeholder="you@example.com"/><button class="btn small primary" onclick="saveSenderIdentity()">Save identity</button></div></div>' +
      '<div class="setting-row"><div><div class="setting-name">Gmail / email API connection</div><div class="setting-help">Read-only Gmail authorization for future mailbox monitoring. Tokens stay backend-only and this never sends email.</div></div><div class="phase2-provider-actions"><span class="pill ' + (providerConnected ? 'green' : providerStatus === 'error' ? 'red' : 'yellow') + '">' + providerLabel + '</span>' + (providerConnected ? '<button class="btn small ghost" onclick="refreshProviderSession()">Refresh session</button><button class="btn small danger" onclick="disconnectProvider()">Disconnect & revoke</button>' : '<button class="btn small primary" onclick="connectProvider()">Connect Gmail</button>') + '</div></div>' +
      '<div class="setting-row"><div><div class="setting-name">Automatic sending</div><div class="setting-help">Always off. Every draft and send action remains explicit.</div></div><span class="pill red">Disabled</span></div></div>' +
      '<div class="setting-card"><div class="panel-head"><div><h2>Data Management</h2><div class="panel-kicker">Permanent actions require explicit confirmation.</div></div><span class="pill yellow">High impact</span></div>' +
      '<div class="setting-row"><div><div class="setting-name">Clear Opportunity History</div><div class="setting-help">Deletes opportunity history only. Application / Sent History stays intact.</div></div><button class="btn small danger" onclick="confirmClearHistory()">' + icon('trash') + ' Clear history</button></div>' +
      '<div class="setting-row"><div><div class="setting-name">Application history</div><div class="setting-help">A separate record store; deleting an application never deletes its opportunity.</div></div><button class="btn small ghost" onclick="navigate(\'application-history\')">Manage applications</button></div>' +
      '<div class="setting-row"><div><div class="setting-name">Restore seeded demo records</div><div class="setting-help">Creates a clearly labeled local walkthrough state. It never syncs over real Supabase records.</div></div><button class="btn small ghost" onclick="resetDemo()">Restore demo</button></div></div>' +
      '<div class="setting-card phase2-automation-card"><div class="panel-head"><div><h2>Schedules</h2><div class="panel-kicker">Three independent workers with separate run history and retries</div></div>' + scheduleStatus + '</div>' +
      '<div class="phase2-automation"><div class="phase2-automation-num">01</div><div><h3>Verified Profile Sync</h3><p>GitHub + Portfolio → extract → verify → deduplicate → update Verified Profile</p></div>' + (schedulesEnabled ? '<span class="pill green">Scheduled</span>' : '<span class="pill yellow">Deployed · disabled</span>') + '</div>' +
      '<div class="phase2-automation"><div class="phase2-automation-num">02</div><div><h3>Opportunity Discovery & Application Preparation</h3><p>Verified Profile → search → verify → match → CV → email draft</p>' + discoveryRunControl + '</div>' + (schedulesEnabled ? '<span class="pill green">Scheduled</span>' : '<span class="pill yellow">Deployed · disabled</span>') + '</div>' +
      '<div class="phase2-automation"><div class="phase2-automation-num">03</div><div><h3>Application & Email Monitoring</h3><p>Application History → monitor replies → update status → prepare follow-ups</p></div>' + (schedulesEnabled ? '<span class="pill green">Scheduled</span>' : '<span class="pill yellow">Deployed · disabled</span>') + '</div>' +
      '<div class="phase2-workflow"><strong>Dependency order</strong><span>07:00 Profile Sync</span><span>08:00 Discovery</span><span>Periodic Monitoring</span><em>' + esc(scheduleText) + '</em></div></div>' +
      '</div>';
  }

  async function runProviderOAuth(action) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return null;
    if (typeof window.AIH_providerOAuth !== 'function') {
      toast('Provider OAuth is not available yet.', true);
      return null;
    }
    try {
      return await window.AIH_providerOAuth(action);
    } catch (error) {
      toast(error && error.message ? error.message : 'Provider OAuth request failed.', true);
      return null;
    }
  }

  async function connectProvider() {
    var result = await runProviderOAuth('start');
    if (result && result.authorization_url) window.location.assign(result.authorization_url);
  }

  async function refreshProviderSession() {
    var result = await runProviderOAuth('refresh');
    if (!result) return;
    try {
      if (window.AIH_loadBackendSettings) await window.AIH_loadBackendSettings();
      render();
      toast('Gmail provider session refreshed.');
    } catch (error) {
      toast('The provider refreshed, but Settings could not reload.', true);
    }
  }

  function disconnectProvider() {
    confirmModal('Disconnect Gmail provider?', 'This clears the backend Gmail tokens and asks Google to revoke the provider grant. Sender identity and drafts remain separate.', 'Disconnect & revoke', async function () {
      var result = await runProviderOAuth('disconnect');
      if (!result) return;
      try {
        if (window.AIH_loadBackendSettings) await window.AIH_loadBackendSettings();
        render();
        toast(result.provider_revocation === 'confirmed' ? 'Gmail disconnected and revoked.' : 'Gmail disconnected locally; Google revocation could not be confirmed.', result.provider_revocation !== 'confirmed');
      } catch (error) {
        toast('Gmail was disconnected, but Settings could not reload.', true);
      }
    });
  }

  function handleProviderOAuthReturn() {
    if (!window.location || !window.location.search) return;
    var params = new URLSearchParams(window.location.search);
    if (params.get('provider') !== 'gmail' || !params.get('status')) return;
    var status = params.get('status');
    if (window.history && window.history.replaceState) window.history.replaceState({}, document.title, window.location.pathname + window.location.hash);
    if (status === 'connected') toast('Gmail provider connected. Automatic sending remains off.');
    else if (status === 'denied') toast('Gmail authorization was declined.', true);
    else toast('Gmail authorization could not be completed.', true);
  }

  async function saveSenderName() {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var input = document.getElementById('phase2-sender-name');
    var button = document.getElementById('phase2-save-sender-name');
    if (!input || typeof input.value !== 'string' || !button || button.disabled) return;

    var name = input.value.replace(/\s+/g, ' ').trim();
    if (name.length > 160 || /[\x00-\x1F\x7F]/.test(name)) {
      toast('Enter a sender name of up to 160 characters.', true);
      return;
    }

    var previousName = state.senderIdentityName;
    state.senderIdentityName = name;
    button.disabled = true;
    try {
      if (window.AIH_saveBackendSettings) await window.AIH_saveBackendSettings(['sender_identity_name']);
      else persist();
      render();
      toast(name ? 'Sender name saved.' : 'Sender name cleared.');
    } catch {
      if (state.senderIdentityName === name) state.senderIdentityName = previousName;
      toast('Sender name could not be saved. Try again.', true);
    } finally {
      button.disabled = false;
    }
  }

  function saveSenderIdentity() {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    var input = document.getElementById('phase2-sender-email');
    var email = input && input.value ? input.value.trim() : '';
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast('Enter a valid sender email address or leave it blank.', true);
      return;
    }
    state.connectedEmail = email;
    return persistSettings(['sender_identity_email'], email ? 'Sender identity saved. Provider connection unchanged.' : 'Sender identity cleared.');
  }

  function renderPhase2Enhancements() {
    ensurePhase2State();
    var emailStatus = document.querySelector('.email-status');
    if (emailStatus) {
      emailStatus.innerHTML = '<span class="status-dot ' + (state.providerConnectionStatus === 'connected' ? 'connected' : '') + '"></span><span>Email provider: ' + (state.providerConnectionStatus === 'connected' ? 'Connected' : 'Not connected') + '</span>';
    }
    var emailButton = document.querySelector('.topbar-actions > .btn:not(#owner-login-btn)');
    if (emailButton) {
      emailButton.textContent = state.providerConnectionStatus === 'connected' ? 'Manage provider' : 'Set sender identity';
      emailButton.onclick = function () { navigate('settings'); };
    }
    document.querySelectorAll('.phase2-needs-enhance').forEach(function (node) { node.remove(); });
    if (state.route === 'applications') {
      var guardrail = document.querySelector('.content .guardrail p');
      if (guardrail) guardrail.textContent = 'Provider connection: ' + (state.providerConnectionStatus === 'connected' ? 'Connected' : 'Not connected') + '. Sender identity: ' + (state.connectedEmail || 'Not saved') + '. Drafts remain available either way.';
    }
    document.querySelectorAll('.new-card .card-actions button').forEach(function (button) {
      if (button.textContent.trim().toLowerCase().startsWith('classify ')) button.textContent = 'Classify by score';
    });
    document.querySelectorAll('.table-wrap th').forEach(function (heading) {
      if (heading.textContent.trim() === 'Status') heading.textContent = 'Application status';
    });
    document.querySelectorAll('.opp-card').forEach(function (card) {
      if (card.querySelector('.phase2-card-classification')) return;
      var action = card.querySelector('.card-actions button');
      var idMatch = action && String(action.getAttribute('onclick') || '').match(/openDetails\('([^']+)'\)/);
      var opportunity = idMatch && typeof opp === 'function' ? opp(idMatch[1]) : null;
      if (!opportunity) return;
      var marker = document.createElement('div');
      marker.className = 'phase2-card-classification';
      marker.innerHTML = classificationBadge(opportunity);
      var head = card.querySelector('.opp-card-head');
      if (head) card.insertBefore(marker, head);
    });
    if (state.route === 'history') {
      var historyActions = document.querySelector('.content .source-banner .button-row');
      if (historyActions && window.__AIH_OWNER_SESSION && !document.getElementById('phase2-import-links')) {
        var importButton = document.createElement('button');
        importButton.type = 'button';
        importButton.id = 'phase2-import-links';
        importButton.className = 'btn small ghost';
        importButton.textContent = 'Import posting links';
        importButton.onclick = openOpportunityLinkImport;
        historyActions.prepend(importButton);
      }
      var rows = document.querySelectorAll('.table-wrap tbody tr');
      rows.forEach(function (row) {
        var scoreCell = row.children[5];
        if (!scoreCell || scoreCell.querySelector('.phase2-classification')) return;
        var score = Number(String(scoreCell.textContent).match(/\d+/)?.[0]);
        if (!Number.isFinite(score)) return;
        scoreCell.insertAdjacentHTML('beforeend', '<div>' + classificationBadge({ score: score, activeSections: [] }) + '</div>');
      });
    }
  }

  function injectPhase2Styles() {
    if (document.getElementById('phase2-styles')) return;
    var style = document.createElement('style');
    style.id = 'phase2-styles';
    style.textContent = '.phase2-sync-card{border:1px solid var(--line);background:linear-gradient(145deg,rgba(15,31,47,.96),rgba(11,25,39,.96));border-radius:14px;padding:18px;margin-bottom:15px}.phase2-sync-head,.phase2-category-head,.phase2-overview-profile .panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.phase2-eyebrow{color:var(--cyan);font-size:9px;font-weight:750;text-transform:uppercase;letter-spacing:.12em}.phase2-sync-head h3{margin:4px 0 0}.phase2-sync-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:15px}.phase2-sync-grid div,.phase2-overview-profile-stats div{border:1px solid var(--line);border-radius:10px;padding:11px;background:rgba(255,255,255,.025)}.phase2-sync-grid span,.phase2-overview-profile-stats span{display:block;color:var(--muted);font-size:9px;text-transform:uppercase;letter-spacing:.08em}.phase2-sync-grid strong{display:block;color:var(--text);font-size:11px;margin-top:6px;line-height:1.4}.phase2-sync-note{margin-top:12px;color:var(--muted);font-size:10px;line-height:1.5}.phase2-profile-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.phase2-category-head h3{margin:0}.phase2-category-head .pill{min-width:24px;text-align:center}.phase2-fact{display:flex;justify-content:space-between;gap:15px;border-top:1px solid var(--line);padding:11px 0}.phase2-fact:first-child{border-top:0;padding-top:0}.phase2-fact-name{font-weight:700;color:var(--text);font-size:11px}.phase2-fact-description,.phase2-fact-evidence,.phase2-fact-meta{color:var(--muted);font-size:9px;line-height:1.45}.phase2-fact-description{margin-top:3px}.phase2-fact-evidence{margin-top:5px}.phase2-fact-meta{min-width:105px;text-align:right}.phase2-status{display:inline-block;border-radius:999px;padding:3px 7px;font-size:8px;font-weight:750;text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px}.phase2-status.verified{background:rgba(98,220,155,.12);color:var(--green)}.phase2-status.new{background:rgba(243,200,107,.12);color:var(--yellow)}.phase2-status.needs-review{background:rgba(243,200,107,.12);color:var(--yellow)}.phase2-status.source-missing{background:rgba(239,122,132,.12);color:var(--red)}.phase2-source-missing{color:var(--red)}.phase2-evidence{color:var(--cyan);text-decoration:none}.phase2-empty-fact{border-top:1px solid var(--line);padding-top:13px;color:var(--muted);font-size:10px}.phase2-overview-profile-wrap{margin-bottom:15px}.phase2-overview-profile-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:14px 0}.phase2-overview-profile-stats strong{display:block;font-size:20px;color:var(--text);margin-bottom:4px}.phase2-identity-editor{display:flex;gap:7px;align-items:center}.phase2-identity-editor input{width:210px}.phase2-provider-actions{display:flex;align-items:center;justify-content:flex-end;gap:7px;flex-wrap:wrap}.phase2-automation{display:grid;grid-template-columns:34px 1fr auto;align-items:start;gap:12px;padding:14px 0;border-bottom:1px solid var(--line)}.phase2-automation-num{color:var(--cyan);font-family:ui-monospace,monospace;font-weight:700}.phase2-automation h3{margin:0 0 5px;font-size:12px}.phase2-automation p{margin:0;color:var(--muted);font-size:10px;line-height:1.5}.phase2-workflow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:15px;padding:12px;border:1px dashed var(--line2);border-radius:10px;color:var(--muted);font-size:10px}.phase2-workflow strong{color:var(--text)}.phase2-workflow span{color:var(--cyan)}.phase2-workflow em{width:100%;color:var(--muted);font-size:9px}.phase2-classification{margin-right:4px}.phase2-card-classification{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:10px}.phase2-application-status .phase2-pill-label{color:var(--muted);font-size:8px;text-transform:uppercase;letter-spacing:.05em}.phase2-demo-notice{margin-bottom:15px}.phase2-settings-grid{grid-template-columns:1fr 1fr}.phase2-automation-card{grid-column:1/-1}@media(max-width:800px){.phase2-sync-grid{grid-template-columns:1fr 1fr}.phase2-profile-grid,.phase2-settings-grid{grid-template-columns:1fr}.phase2-automation-card{grid-column:auto}.phase2-fact{display:block}.phase2-fact-meta{text-align:left;margin-top:8px}.phase2-identity-editor{flex-direction:column;align-items:stretch}.phase2-identity-editor input{width:100%}.phase2-provider-actions{justify-content:flex-start}}';
    style.textContent += '.phase2-run-health{margin-top:15px}.phase2-run-health-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.phase2-run-health-card{border:1px solid var(--line);border-radius:10px;padding:12px;background:rgba(255,255,255,.025)}.phase2-run-health-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.phase2-run-health-card h3{font-size:11px}.phase2-run-health-meta{margin-top:13px;padding-top:10px;border-top:1px solid var(--line)}.phase2-run-health-meta span{display:block;color:var(--muted);font-size:9px;text-transform:uppercase;letter-spacing:.08em}.phase2-run-health-meta strong{display:block;color:var(--text);font-size:11px;margin-top:5px}.phase2-run-health-detail{color:var(--muted);font-size:9px;line-height:1.5;margin-top:10px}@media(max-width:800px){.phase2-run-health-grid{grid-template-columns:1fr}}';
    style.textContent += '.phase2-fact-actions{display:flex;justify-content:flex-end;gap:5px;margin-top:8px}.phase2-fact-origin{display:block;color:var(--faint);font-size:8px;margin-top:8px}@media(max-width:800px){.phase2-fact-actions{justify-content:flex-start}}';
    style.textContent += '.phase2-discovery-action{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:8px}';
    style.textContent += '.phase2-track-toggles{display:flex;align-items:center;gap:14px;flex-wrap:wrap}.phase2-switch{display:inline-flex;align-items:center;gap:8px;cursor:pointer;user-select:none;font-size:11px;font-weight:700;color:var(--text)}.phase2-switch input{position:absolute;opacity:0;width:1px;height:1px}.phase2-slider{position:relative;width:38px;height:22px;border-radius:999px;background:rgba(255,255,255,.14);border:1px solid var(--line2);transition:background .18s,border-color .18s}.phase2-slider:after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#e6edf7;transition:transform .18s}.phase2-switch input:checked+.phase2-slider{background:var(--cyan,#4fd7c7);border-color:var(--cyan,#4fd7c7)}.phase2-switch input:checked+.phase2-slider:after{transform:translateX(16px);background:#07131e}.phase2-duration-inputs{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.phase2-duration-inputs label{display:inline-flex;align-items:center;gap:5px;font-size:10px;color:var(--muted)}.phase2-duration-inputs input{width:64px;text-align:center}';
    document.head.appendChild(style);
  }

  ensurePhase2State();
  injectPhase2Styles();
  handleProviderOAuthReturn();

  var overviewHTMLOriginal = overviewHTML;
  overviewHTML = overviewHTMLPhase2;
  profileHTML = profileHTMLPhase2;
  settingsHTML = settingsHTMLPhase2;
  statusPill = applicationBadge;
  classifyOpportunity = function (id) {
    if (window.AIH_requireOwner && !window.AIH_requireOwner()) return;
    classifyByScore(id);
  };
  toggleConnection = function () { navigate('settings'); toast('Sender identity and provider connection are managed separately in Settings.'); };
  window.saveSenderName = saveSenderName;
  window.saveSenderIdentity = saveSenderIdentity;
  window.saveDailyQuota = saveDailyQuota;
  window.toggleInternshipTrack = toggleInternshipTrack;
  window.saveInternshipDuration = saveInternshipDuration;
  window.saveBackendSettings = saveBackendSettings;
  window.openProfileFactEditor = openProfileFactEditor;
  window.saveProfileFact = saveProfileFact;
  window.removeProfileFact = removeProfileFact;
  window.submitOpportunityLinkImport = submitOpportunityLinkImport;
  window.runOpportunityDiscoveryNow = runOpportunityDiscoveryNow;
  window.connectProvider = connectProvider;
  window.refreshProviderSession = refreshProviderSession;
  window.disconnectProvider = disconnectProvider;
  window.AIH_phase2 = {
    classify: function (opportunity) { applyScoreClassification(opportunity); return opportunity; },
    reclassifySent: reclassifySentOpportunities,
    classificationFor: classificationForOpportunity,
    classificationLabel: classificationLabel,
    profileCounts: profileCounts
  };

  var renderOriginal = render;
  render = function () {
    ensurePhase2State();
    renderOriginal();
    renderPhase2Enhancements();
  };

  var saveManualApplicationOriginal = saveManualApplication;
  saveManualApplication = function (editId) {
    var beforeClassification = JSON.stringify((state.opportunities || []).map(function (opportunity) {
      return { id: opportunity.id, classification: opportunity.classification, activeSections: opportunity.activeSections, status: opportunity.status };
    }));
    var result = saveManualApplicationOriginal(editId);
    ensurePhase2State();
    // A manual sent record must still obey the score threshold, even when an
    // older active section is stale or the opportunity was previously hidden
    // from the active views. Classification never changes the independent
    // application status.
    reclassifySentOpportunities();
    var afterClassification = JSON.stringify((state.opportunities || []).map(function (opportunity) {
      return { id: opportunity.id, classification: opportunity.classification, activeSections: opportunity.activeSections, status: opportunity.status };
    }));
    if (beforeClassification !== afterClassification) {
      persist();
      if (document.getElementById('content')) render();
    }
    return result;
  };

  render();
})();
