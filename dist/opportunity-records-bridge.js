// Connect the dashboard's opportunity, application, and artifact models to
// normalized Supabase tables. dashboard_state remains UI/cache state only.
(function () {
  var config = window.SUPABASE_CONFIG || {};
  var hasConfig = Boolean(config.url && config.publishableKey);
  var bridgeClient = hasConfig && window.supabase && typeof window.supabase.createClient === 'function'
    ? window.supabase.createClient(config.url, config.publishableKey)
    : null;
  var bridgeUser = null;
  var bridgeReady = false;
  var backendSettingsLoaded = false;
  var knownOpportunityIds = new Set();
  var syncQueue = Promise.resolve();
  var settingsQueue = Promise.resolve();
  var priorPersist = window.persist;

  function isUuid(value) {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  }

  function newOpportunityId() {
    return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'opp-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  window.createCloudOpportunityId = newOpportunityId;

  function cleanText(value, fallback) {
    var result = String(value == null ? '' : value).trim();
    return result || (fallback || null);
  }

  function arrayValue(value) {
    return Array.isArray(value) ? value.filter(function (item) { return typeof item === 'string'; }) : [];
  }

  function settingsStringList(value, fallback) {
    if (!Array.isArray(value)) return Array.isArray(fallback) ? fallback.slice() : [];
    return value.map(function (item) { return String(item == null ? '' : item).trim(); }).filter(Boolean);
  }

  function approvedProfileSources(value) {
    if (!Array.isArray(value)) return [];
    return value.map(function (source) {
      if (!source || typeof source !== 'object') return null;
      return {
        source_type: cleanText(source.source_type, ''),
        source_name: cleanText(source.source_name, ''),
        source_url: cleanText(source.source_url, '')
      };
    }).filter(function (source) {
      return source && source.source_type && source.source_name && source.source_url;
    });
  }

  function providerStatus(value) {
    return ['not_connected', 'connected', 'revoked', 'error'].includes(value) ? value : 'not_connected';
  }

  var applicationStatusLabels = {
    not_sent: 'Needs review',
    ready: 'Ready',
    already_sent: 'Already Sent',
    sent: 'Sent',
    waiting: 'Waiting',
    replied: 'Replied',
    interview: 'Interview',
    offer: 'Offer',
    rejected: 'Rejected',
    no_response: 'No Response',
    follow_up_needed: 'Follow-up needed',
    closed: 'Closed'
  };

  function normalizeApplicationStatus(opportunity) {
    var status = String(opportunity.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    var aliases = {
      'needs_review': 'not_sent',
      'already_sent': 'already_sent',
      'already': 'already_sent',
      'follow_up': 'follow_up_needed',
      'noresponse': 'no_response'
    };
    status = aliases[status] || status;
    if (status === 'not_sent' && opportunity.sent) return 'already_sent';
    return applicationStatusLabels[status] ? status : (opportunity.sent ? 'already_sent' : 'not_sent');
  }

  function labelForApplicationStatus(status) {
    return applicationStatusLabels[status] || 'Needs review';
  }

  function statusCode(value, sent) {
    var status = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    var aliases = {
      needs_review: 'not_sent',
      already: 'already_sent',
      follow_up: 'follow_up_needed',
      noresponse: 'no_response'
    };
    status = aliases[status] || status;
    if (status === 'not_sent' && sent) return 'already_sent';
    return applicationStatusLabels[status] ? status : (sent ? 'already_sent' : 'not_sent');
  }

  function versionNumber(value, fallback) {
    var match = String(value || '').match(/(\d+)/);
    var version = match ? Number(match[1]) : Number(fallback || 1);
    return Number.isInteger(version) && version > 0 ? version : Number(fallback || 1);
  }

  function queueValues(key, values) {
    var current = Array.isArray(state[key]) ? state[key] : [];
    var next = current.concat(Array.isArray(values) ? values : [values])
      .filter(function (value) { return isUuid(value); });
    state[key] = Array.from(new Set(next));
  }

  window.queueCloudOpportunityDeletion = function (ids) {
    queueValues('cloudOpportunityDeleteQueue', ids);
  };

  window.queueCloudApplicationDeletion = function (ids) {
    queueValues('cloudApplicationDeleteQueue', ids);
  };

  function dateOnly(value) {
    var result = String(value == null ? '' : value).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(result) ? result : null;
  }

  function timestampOrNow(value) {
    return dateOnly(value) || new Date().toISOString();
  }

  function normalizedUrl(value) {
    var source = cleanText(value, '');
    if (!source) return '';
    try {
      var url = new URL(source.indexOf('://') === -1 ? 'https://' + source : source);
      url.hash = '';
      return url.toString().replace(/\/$/, '');
    } catch (error) {
      return source;
    }
  }

  var localSourcePrefix = 'https://local.invalid/opportunity/';

  function isLocalSourcePlaceholder(value) {
    return cleanText(value, '').toLowerCase().indexOf(localSourcePrefix) === 0;
  }

  function displayUrl(value) {
    var source = cleanText(value, '');
    if (!source || isLocalSourcePlaceholder(source)) return '';
    return /^https?:\/\//i.test(source) ? source : 'https://' + source;
  }

  async function sha256(value) {
    var bytes = new TextEncoder().encode(value);
    var digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest)).map(function (byte) {
      return byte.toString(16).padStart(2, '0');
    }).join('');
  }

  async function dedupeKey(opportunity) {
    var source = normalizedUrl(opportunity.source || opportunity.source_url || opportunity.sourceUrl);
    var organization = cleanText(opportunity.org || opportunity.organization, '');
    var position = cleanText(opportunity.position, '');
    return sha256(source.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '')
      + '|' + organization.toLowerCase().replace(/\s+/g, ' ')
      + '|' + position.toLowerCase().replace(/\s+/g, ' '));
  }

  function rowToOpportunity(row) {
    var applicationStatus = row.application_status || (row.sent ? 'already_sent' : 'not_sent');
    if (applicationStatus === 'not_sent' && row.sent) applicationStatus = 'already_sent';
    var displayStatus = labelForApplicationStatus(applicationStatus);
    return {
      id: row.id,
      cloudId: row.id,
      origin: row.origin || 'automation',
      label: row.label || '',
      demo: false,
      kind: row.kind || 'internship',
      org: row.organization || 'Organization not listed',
      contact: row.contact || 'Contact not listed',
      position: row.position || 'Opportunity not listed',
      lab: row.lab || '',
      country: row.country || 'Not listed',
      city: row.city || '',
      type: row.opportunity_type || 'Internship',
      score: Number(row.match_score || 0),
      deadline: row.deadline || 'Not listed',
      funding: row.funding || 'Unknown',
      workMode: row.work_mode || 'Unknown',
      status: displayStatus,
      discovered: String(row.first_discovered_at || '').slice(0, 10),
      lastChecked: String(row.last_checked_at || '').slice(0, 10),
      firstDiscoveredAt: row.first_discovered_at || null,
      lastCheckedAt: row.last_checked_at || null,
      source: displayUrl(row.source_url),
      description: row.description || '',
      requirements: arrayValue(row.requirements),
      verifiedSkills: arrayValue(row.verified_skills),
      missingSkills: arrayValue(row.missing_skills),
      projects: arrayValue(row.projects),
      breakdown: row.score_breakdown && typeof row.score_breakdown === 'object' ? row.score_breakdown : {},
      activeSections: Array.isArray(row.active_sections) ? row.active_sections : ['new'],
      classification: row.classification || 'new',
      active: row.active !== false,
      sent: Boolean(row.sent) || !['not_sent', 'ready'].includes(applicationStatus),
      sentDate: row.sent_date || '',
      cvVersion: row.cv_version || 'CV v1',
      emailVersion: row.email_version || 'Email v1',
      summary: row.summary || row.description || 'No summary recorded.'
    };
  }

  async function opportunityToRow(opportunity, userId) {
    var sourceUrl = normalizedUrl(opportunity.source || opportunity.source_url || opportunity.sourceUrl);
    if (!sourceUrl) sourceUrl = 'https://local.invalid/opportunity/' + encodeURIComponent(opportunity.id);
    var score = Number(opportunity.score);
    if (!Number.isFinite(score)) score = 0;
    score = Math.max(0, Math.min(100, Math.round(score)));
    var activeSections = Array.isArray(opportunity.activeSections) ? opportunity.activeSections : ['new'];
    var cloudId = isUuid(opportunity.id) ? opportunity.id : newOpportunityId();
    if (opportunity.id !== cloudId) {
      var legacyId = opportunity.id;
      opportunity.id = cloudId;
      state.applications = (state.applications || []).map(function (application) {
        return application.opportunityId === legacyId
          ? Object.assign({}, application, { opportunityId: cloudId })
          : application;
      });
    }
    return {
      id: cloudId,
      user_id: userId,
      dedupe_key: opportunity.dedupeKey || await dedupeKey({
        source: sourceUrl,
        org: opportunity.org,
        position: opportunity.position
      }),
      origin: cleanText(opportunity.origin, 'dashboard'),
      label: cleanText(opportunity.label),
      kind: cleanText(opportunity.kind, 'internship'),
      organization: cleanText(opportunity.org, 'Organization not listed'),
      contact: cleanText(opportunity.contact),
      position: cleanText(opportunity.position, 'Opportunity not listed'),
      lab: cleanText(opportunity.lab),
      country: cleanText(opportunity.country),
      city: cleanText(opportunity.city),
      opportunity_type: cleanText(opportunity.type),
      match_score: score,
      application_status: normalizeApplicationStatus(opportunity),
      score_breakdown: opportunity.breakdown && typeof opportunity.breakdown === 'object' ? opportunity.breakdown : {},
      deadline: dateOnly(opportunity.deadline),
      funding: cleanText(opportunity.funding),
      work_mode: cleanText(opportunity.workMode),
      status: cleanText(opportunity.status, 'Needs review'),
      first_discovered_at: opportunity.firstDiscoveredAt || timestampOrNow(opportunity.discovered),
      last_checked_at: opportunity.lastCheckedAt || timestampOrNow(opportunity.lastChecked || opportunity.discovered),
      source_url: sourceUrl,
      description: cleanText(opportunity.description),
      requirements: arrayValue(opportunity.requirements),
      verified_skills: arrayValue(opportunity.verifiedSkills),
      missing_skills: arrayValue(opportunity.missingSkills),
      projects: arrayValue(opportunity.projects),
      active_sections: activeSections,
      active: activeSections.length > 0,
      sent: Boolean(opportunity.sent),
      sent_date: dateOnly(opportunity.sentDate),
      cv_version: cleanText(opportunity.cvVersion),
      email_version: cleanText(opportunity.emailVersion),
      summary: cleanText(opportunity.summary),
      updated_at: new Date().toISOString()
    };
  }

  async function migrateLegacyOpportunities(legacy) {
    if (!legacy.length) return [];
    var prepared = [];
    for (var i = 0; i < legacy.length; i += 1) {
      prepared.push({ sourceId: legacy[i].id, row: await opportunityToRow(legacy[i], bridgeUser.id) });
    }
    var result = await bridgeClient.from('opportunity_records')
      .upsert(prepared.map(function (item) { return item.row; }), { onConflict: 'user_id,dedupe_key' })
      .select('*');
    if (result.error) throw result.error;
    var byKey = new Map((result.data || []).map(function (row) { return [row.dedupe_key, row]; }));
    var idMap = new Map();
    prepared.forEach(function (item) {
      var saved = byKey.get(item.row.dedupe_key);
      if (saved) idMap.set(item.sourceId, saved.id);
    });
    state.applications = state.applications.map(function (application) {
      var mapped = idMap.get(application.opportunityId);
      return mapped ? Object.assign({}, application, { opportunityId: mapped }) : application;
    });
    return result.data || [];
  }

  async function saveDashboardPayload() {
    if (!bridgeUser) return;
    var result = await bridgeClient.from('dashboard_state').upsert({
      user_id: bridgeUser.id,
      payload: state,
      updated_at: new Date().toISOString()
    });
    if (result.error) throw result.error;
  }

  function applicationToRow(application, validOpportunityIds) {
    var legacyId = application.id;
    var applicationId = isUuid(legacyId) ? legacyId : newOpportunityId();
    if (legacyId !== applicationId) {
      application.id = applicationId;
      state.opportunities = (state.opportunities || []).map(function (opportunity) {
        return opportunity.applicationId === legacyId
          ? Object.assign({}, opportunity, { applicationId: applicationId })
          : opportunity;
      });
    }
    var opportunityId = isUuid(application.opportunityId) && validOpportunityIds.has(application.opportunityId)
      ? application.opportunityId
      : null;
    return {
      id: applicationId,
      user_id: bridgeUser.id,
      opportunity_id: opportunityId,
      organization: cleanText(application.org, 'Organization not listed'),
      position: cleanText(application.position, 'Application record'),
      country: cleanText(application.country),
      contact: cleanText(application.contact),
      recipient_email: cleanText(application.recipient),
      source_url: normalizedUrl(application.source) || null,
      sent_at: dateOnly(application.sentDate) ? dateOnly(application.sentDate) + 'T00:00:00.000Z' : null,
      email_subject: cleanText(application.subject),
      email_body: cleanText(application.body, ''),
      cv_version: cleanText(application.cvVersion, 'CV v1'),
      email_version: cleanText(application.emailVersion, 'Email v1'),
      application_status: statusCode(application.status, true),
      notes: cleanText(application.notes)
    };
  }

  function rowToApplication(row, opportunitiesById) {
    var linked = row.opportunity_id ? opportunitiesById.get(row.opportunity_id) : null;
    return {
      id: row.id,
      opportunityId: row.opportunity_id || null,
      org: row.organization || linked?.org || 'Organization not listed',
      position: row.position || linked?.position || 'Application record',
      country: row.country || linked?.country || '',
      contact: row.contact || linked?.contact || '',
      recipient: row.recipient_email || '',
      sentDate: row.sent_at ? String(row.sent_at).slice(0, 10) : '',
      subject: row.email_subject || '',
      source: row.source_url || linked?.source || '',
      notes: row.notes || '',
      status: labelForApplicationStatus(row.application_status || 'already_sent'),
      cvVersion: row.cv_version || 'CV v1',
      emailVersion: row.email_version || 'Email v1',
      body: row.email_body || '',
      demo: false,
      createdManually: false
    };
  }

  async function upsertApplicationRows(applications, validOpportunityIds) {
    if (!applications.length) return;
    var rows = applications.map(function (application) {
      return applicationToRow(application, validOpportunityIds);
    });
    var result = await bridgeClient.from('application_records')
      .upsert(rows, { onConflict: 'id' }).select('*');
    if (result.error) throw result.error;
  }

  async function syncApplicationRecords() {
    if (window.__AIH_SKIP_CLOUD_SYNC || window.__AIH_DEMO_PREVIEW || !bridgeClient || !bridgeUser || !bridgeReady) return false;
    var opportunities = (state.opportunities || []).filter(function (opportunity) {
      return !opportunity.demo && isUuid(opportunity.id);
    });
    var validOpportunityIds = new Set(opportunities.map(function (opportunity) { return opportunity.id; }));
    var applications = (state.applications || []).filter(function (application) {
      return !application.demo && application.org && application.position;
    });
    await upsertApplicationRows(applications, validOpportunityIds);
    var pendingDeletes = Array.isArray(state.cloudApplicationDeleteQueue)
      ? state.cloudApplicationDeleteQueue.filter(isUuid)
      : [];
    if (pendingDeletes.length) {
      if (window.AIH_appFiles) await window.AIH_appFiles.removeFor(pendingDeletes).catch(function () {});
      var deleteResult = await bridgeClient.from('application_records')
        .delete().eq('user_id', bridgeUser.id).in('id', pendingDeletes);
      if (deleteResult.error) throw deleteResult.error;
      state.cloudApplicationDeleteQueue = [];
      return true;
    }
    return false;
  }

  function cvSnapshot(opportunity) {
    return JSON.stringify({
      organization: opportunity.org,
      position: opportunity.position,
      verifiedSkills: opportunity.verifiedSkills || [],
      projects: opportunity.projects || [],
      summary: opportunity.summary || '',
      missingSkills: opportunity.missingSkills || []
    });
  }

  // Automation-created artifacts are immutable. Reuse an exact existing artifact,
  // or append a new browser revision instead of trying to overwrite its content.
  async function syncVersionedArtifact(table, opportunityId, desired, matches) {
    var columns = table === 'cv_versions'
      ? 'id,version,is_current,automation_content_key,content'
      : 'id,version,is_current,automation_content_key,recipient,subject,body';
    var existingResult = await bridgeClient.from(table).select(columns)
      .eq('user_id', bridgeUser.id).eq('opportunity_id', opportunityId)
      .order('version', { ascending: true });
    if (existingResult.error) throw existingResult.error;
    var rows = existingResult.data || [];
    var exact = rows.find(matches);

    if (rows.length) {
      var clearResult = await bridgeClient.from(table).update({ is_current: false })
        .eq('user_id', bridgeUser.id).eq('opportunity_id', opportunityId);
      if (clearResult.error) throw clearResult.error;
    }

    if (exact) {
      var currentResult = await bridgeClient.from(table).update({ is_current: true }).eq('id', exact.id);
      if (currentResult.error) throw currentResult.error;
      return exact.version;
    }

    var maxVersion = rows.reduce(function (max, row) {
      var version = Number(row.version);
      return Number.isFinite(version) ? Math.max(max, version) : max;
    }, 0);
    var requestedVersion = Number(desired.version);
    var nextVersion = maxVersion > 0 ? maxVersion + 1 : (Number.isFinite(requestedVersion) && requestedVersion > 0 ? requestedVersion : 1);
    var insertRow = Object.assign({}, desired, { version: nextVersion, is_current: true });
    var insertResult = await bridgeClient.from(table).insert(insertRow);
    if (insertResult.error) throw insertResult.error;
    return nextVersion;
  }

  async function syncNormalizedArtifacts() {
    if (window.__AIH_SKIP_CLOUD_SYNC || window.__AIH_DEMO_PREVIEW || !bridgeClient || !bridgeUser || !bridgeReady) return;
    var opportunities = (state.opportunities || []).filter(function (opportunity) {
      return !opportunity.demo && isUuid(opportunity.id);
    });
    var applicationsByOpportunity = new Map();
    (state.applications || []).forEach(function (application) {
      if (application.opportunityId && isUuid(application.id)) applicationsByOpportunity.set(application.opportunityId, application);
    });
    for (var i = 0; i < opportunities.length; i += 1) {
      var opportunity = opportunities[i];
      var cvVersion = versionNumber(opportunity.cvVersion, 1);
      var cvContent = cvSnapshot(opportunity);
      await syncVersionedArtifact('cv_versions', opportunity.id, {
        user_id: bridgeUser.id,
        opportunity_id: opportunity.id,
        version: cvVersion,
        change_summary: cvVersion > 1 ? 'Dashboard revision using verified evidence only.' : 'Initial dashboard CV version.',
        content: cvContent
      }, function (row) { return row.content === cvContent; });

      var application = applicationsByOpportunity.get(opportunity.id);
      var emailBody = (state.emailDrafts && state.emailDrafts[opportunity.id]) || application?.body || '';
      var emailVersion = versionNumber(opportunity.emailVersion || application?.emailVersion, 1);
      var hasEmailArtifact = Boolean(emailBody || application?.subject || application?.body || emailVersion > 1);
      if (hasEmailArtifact) {
        // Only a real address becomes a recipient; the contact field may hold a
        // label such as "Apply via online form".
        var emailRecipient = [application?.recipient, opportunity.contact].find(function (value) {
          return typeof value === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim());
        }) || null;
        var emailSubject = application?.subject || ('Application — ' + opportunity.position);
        await syncVersionedArtifact('email_drafts', opportunity.id, {
          user_id: bridgeUser.id,
          opportunity_id: opportunity.id,
          version: emailVersion,
          application_id: application?.id || null,
          recipient: emailRecipient,
          subject: emailSubject,
          body: emailBody
        }, function (row) {
          return row.recipient === emailRecipient && row.subject === emailSubject && row.body === emailBody;
        });
      }
    }
  }

  function settingsRow() {
    var target = Number(state.qualityTarget);
    if (!Number.isFinite(target)) target = 30;
    target = Math.max(0, Math.min(1000, Math.round(target)));
    var countries = backendSettingsLoaded ? settingsStringList(state.countries) : [];
    var sources = backendSettingsLoaded ? approvedProfileSources(state.approvedProfileSources) : [];
    var minM = Number(state.durationMinMonths);
    var maxM = Number(state.durationMaxMonths);
    minM = Number.isFinite(minM) ? Math.max(1, Math.min(24, Math.round(minM))) : 2;
    maxM = Number.isFinite(maxM) ? Math.max(minM, Math.min(24, Math.round(maxM))) : Math.max(minM, 3);
    return {
      user_id: bridgeUser.id,
      daily_opportunity_target: target,
      domain_relevance_enabled: state.domainRelevanceEnabled !== false,
      target_countries: countries,
      opportunity_types: settingsStringList(state.opportunityTypes, ['internship', 'research']),
      include_pfa: state.includePfa !== false,
      include_pfe: state.includePfe === true,
      duration_min_months: minM,
      duration_max_months: maxM,
      approved_profile_sources: sources,
      sender_identity_email: state.connectedEmail || null,
      sender_identity_name: state.senderIdentityName || null
    };
  }

  async function loadProfileRegistry() {
    if (!bridgeClient || !bridgeUser) return;
    var factsResult = await bridgeClient.from('profile_facts').select('*').order('category', { ascending: true }).order('name', { ascending: true });
    if (factsResult.error) throw factsResult.error;
    var facts = factsResult.data || [];
    var evidenceResult = await bridgeClient.from('profile_fact_evidence').select('*');
    if (evidenceResult.error) throw evidenceResult.error;
    var evidenceByFact = new Map();
    (evidenceResult.data || []).forEach(function (evidence) {
      if (!evidenceByFact.has(evidence.fact_id)) evidenceByFact.set(evidence.fact_id, []);
      evidenceByFact.get(evidence.fact_id).push(evidence);
    });
    state.profileFacts = facts.map(function (fact) {
      return Object.assign({}, fact, { evidence: evidenceByFact.get(fact.id) || [] });
    });
    var runsResult = await bridgeClient.from('profile_sync_runs').select('*').order('started_at', { ascending: false }).limit(1);
    if (runsResult.error) throw runsResult.error;
    state.profileSync = (runsResult.data || [])[0] || null;
  }

  async function loadScheduleConfiguration() {
    if (!bridgeClient || !bridgeUser) return;
    var result = await bridgeClient.from('schedule_configuration')
      .select('recurrence_enabled,automatic_sending_enabled,timezone,profile_time,discovery_time,monitor_times,manual_validations,last_successful_runs')
      .eq('user_id', bridgeUser.id).maybeSingle();
    if (result.error) {
      if (['42P01', 'PGRST205'].indexOf(result.error.code) >= 0) {
        state.scheduleConfiguration = null;
        return;
      }
      throw result.error;
    }
    state.scheduleConfiguration = result.data || null;
  }

  function runErrorCount(errors) {
    return Array.isArray(errors) ? errors.length : 0;
  }

  function profileRunHealth(run) {
    if (!run) return null;
    return {
      status: run.status || 'unknown',
      startedAt: run.started_at || null,
      completedAt: run.completed_at || null,
      recordsDiscovered: Number(run.records_discovered || 0),
      recordsInserted: Number(run.records_inserted || 0),
      recordsUpdated: Number(run.records_updated || 0),
      duplicatesIgnored: Number(run.duplicates_ignored || 0),
      recordsNeedingReview: Number(run.records_needing_review || 0),
      errorCount: runErrorCount(run.errors)
    };
  }

  function ingestionRunHealth(run) {
    if (!run) return null;
    return {
      status: run.status || 'unknown',
      startedAt: run.received_at || run.created_at || null,
      completedAt: run.created_at || null,
      opportunitiesReceived: Number(run.opportunities_received || 0),
      opportunitiesInserted: Number(run.opportunities_inserted || 0),
      opportunitiesUpdated: Number(run.opportunities_updated || 0),
      duplicatesIgnored: Number(run.duplicates_ignored || 0),
      errorCount: runErrorCount(run.errors)
    };
  }

  function monitorRunHealth(run) {
    if (!run) return null;
    return {
      status: run.status || 'unknown',
      dryRun: run.dry_run === true,
      startedAt: run.started_at || null,
      completedAt: run.completed_at || null,
      messagesScanned: Number(run.messages_scanned || 0),
      applicationsConsidered: Number(run.applications_considered || 0),
      applicationsUpdated: Number(run.applications_updated || 0),
      followUpDraftsCreated: Number(run.follow_up_drafts_created || 0),
      duplicatesIgnored: Number(run.duplicates_ignored || 0),
      errorCount: runErrorCount(run.errors)
    };
  }

  async function loadRunHealth() {
    if (!bridgeClient || !bridgeUser) return;
    var results = await Promise.all([
      bridgeClient.from('opportunity_ingestion_events')
        .select('status,received_at,created_at,opportunities_received,opportunities_inserted,opportunities_updated,duplicates_ignored,errors')
        .or('source_name.is.null,source_name.neq.opportunity_link_import')
        .order('created_at', { ascending: false }).limit(1),
      bridgeClient.from('application_monitor_runs')
        .select('status,dry_run,started_at,completed_at,messages_scanned,applications_considered,applications_updated,follow_up_drafts_created,duplicates_ignored,errors')
        .order('started_at', { ascending: false }).limit(1)
    ]);
    if (results[0].error) throw results[0].error;
    if (results[1].error) throw results[1].error;
    state.runHealth = {
      profileSync: profileRunHealth(state.profileSync),
      opportunityIngestion: ingestionRunHealth((results[0].data || [])[0] || null),
      applicationMonitor: monitorRunHealth((results[1].data || [])[0] || null)
    };
    // New independent worker history includes blocked/failed discovery runs
    // even when no opportunity was ingested. Older deployments use the above.
    var scheduleTypes = ['profile_sync', 'opportunity_discovery', 'application_monitor'];
    var scheduleKeys = ['profileSync', 'opportunityIngestion', 'applicationMonitor'];
    var schedules = await Promise.all(scheduleTypes.map(function (type) {
      var query = bridgeClient.from('schedule_runs')
        .select('status,dry_run,started_at,finished_at,processed_records,inserted_count,updated_count,duplicate_count,warning_count,counts,errors,last_successful_run_at')
        .eq('user_id', bridgeUser.id).eq('schedule_type', type);
      if (type === 'opportunity_discovery') query = query.not('sources', 'cs', '[{"kind":"link_import"}]');
      return query.order('started_at', { ascending: false }).limit(1);
    }));
    schedules.forEach(function (result, index) {
      if (result.error) {
        if (['42P01', 'PGRST205'].indexOf(result.error.code) >= 0) return;
        throw result.error;
      }
      var run = (result.data || [])[0];
      if (!run) return;
      function bounded(value) { return Math.max(0, Math.min(99999999, Number(value) || 0)); }
      var counts = run.counts || {};
      state.runHealth[scheduleKeys[index]] = {
        status: run.status, dryRun: run.dry_run === true, startedAt: run.started_at,
        completedAt: run.finished_at, lastSuccessfulAt: run.last_successful_run_at,
        recordsDiscovered: bounded(run.processed_records), recordsInserted: bounded(run.inserted_count),
        recordsUpdated: bounded(run.updated_count), duplicatesIgnored: bounded(run.duplicate_count),
        opportunitiesReceived: bounded(counts.discovered), opportunitiesInserted: bounded(run.inserted_count),
        opportunitiesUpdated: bounded(run.updated_count), messagesScanned: bounded(counts.messages_scanned),
        dailyTarget: counts.daily_target == null ? null : bounded(counts.daily_target),
        dailyDiscovered: counts.daily_discovered == null ? null : bounded(counts.daily_discovered),
        dailyShortfall: counts.daily_shortfall == null ? null : bounded(counts.daily_shortfall),
        dryRunNewCandidates: counts.dry_run_new_candidates == null ? null : bounded(counts.dry_run_new_candidates),
        searchRequestsReserved: counts.search_requests_reserved == null ? null : bounded(counts.search_requests_reserved),
        searchRequestsMonthToDate: counts.search_requests_month_to_date == null ? null : bounded(counts.search_requests_month_to_date),
        searchRequestsRemaining: counts.search_requests_remaining == null ? null : bounded(counts.search_requests_remaining),
        searchRequestLimit: counts.search_request_limit == null ? null : bounded(counts.search_request_limit),
        missingSearchProvider: Array.isArray(run.errors) && run.errors.includes('search_provider_not_configured'),
        applicationsConsidered: bounded(run.processed_records), applicationsUpdated: bounded(counts.statuses_updated),
        followUpDraftsCreated: bounded(counts.drafts_created), errorCount: runErrorCount(run.errors)
      };
    });
  }

  async function loadUserSettings() {
    var result = await bridgeClient.from('user_settings').select('*').eq('user_id', bridgeUser.id).maybeSingle();
    if (result.error) throw result.error;
    if (result.data) {
      backendSettingsLoaded = true;
      state.qualityTarget = result.data.daily_opportunity_target;
      state.countries = settingsStringList(result.data.target_countries);
      state.domainRelevanceEnabled = result.data.domain_relevance_enabled !== false;
      state.opportunityTypes = settingsStringList(result.data.opportunity_types);
      state.includePfa = result.data.include_pfa !== false;
      state.includePfe = result.data.include_pfe === true;
      var loadedMin = Number(result.data.duration_min_months);
      var loadedMax = Number(result.data.duration_max_months);
      state.durationMinMonths = Number.isFinite(loadedMin) ? Math.max(1, Math.min(24, Math.round(loadedMin))) : 2;
      state.durationMaxMonths = Number.isFinite(loadedMax) ? Math.max(state.durationMinMonths, Math.min(24, Math.round(loadedMax))) : Math.max(state.durationMinMonths, 3);
      state.approvedProfileSources = approvedProfileSources(result.data.approved_profile_sources);
      state.providerConnectionStatus = providerStatus(result.data.provider_connection_status);
      state.emailProviderConnected = state.providerConnectionStatus === 'connected';
      state.connected = state.providerConnectionStatus === 'connected';
      state.connectedEmail = result.data.sender_identity_email || '';
      state.senderIdentityName = result.data.sender_identity_name || '';
    } else {
      backendSettingsLoaded = true;
      state.countries = [];
      state.approvedProfileSources = [];
      var initialSettings = await bridgeClient.from('user_settings').upsert(settingsRow(), { onConflict: 'user_id', ignoreDuplicates: true });
      if (initialSettings.error) throw initialSettings.error;
    }
  }

  async function manageProfileFact(action, factId, category, name, description) {
    if (window.__AIH_SKIP_CLOUD_SYNC || window.__AIH_DEMO_PREVIEW || !bridgeClient || !bridgeUser || !bridgeReady) {
      throw new Error('Sign in to manage the Verified Profile.');
    }
    var result = action === 'remove'
      ? await bridgeClient.rpc('owner_remove_profile_fact', { p_fact_id: factId || null })
      : await bridgeClient.rpc('owner_manage_profile_fact', {
        p_action: action,
        p_fact_id: factId || null,
        p_category: category || null,
        p_name: name || null,
        p_description: description || null
      });
    if (result.error) throw result.error;
    await loadProfileRegistry();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    render();
    return result.data || null;
  }

  async function syncUserSettings(fields) {
    if (!bridgeClient || window.location.protocol === 'file:') return;
    if (!bridgeUser || !backendSettingsLoaded || window.__AIH_SKIP_CLOUD_SYNC || window.__AIH_DEMO_PREVIEW) {
      throw new Error('Load the owner settings before saving.');
    }
    // Only explicit edits write settings. Opportunity saves may hold an
    // older settings snapshot and must never write it back to the database.
    var ownerId = bridgeUser.id;
    var values = settingsRow();
    var patch = {};
    fields.forEach(function (field) {
      if (field !== 'user_id' && Object.hasOwn(values, field)) patch[field] = values[field];
    });
    var save = settingsQueue.then(async function () {
      if (!bridgeUser || bridgeUser.id !== ownerId) throw new Error('The signed-in account changed.');
      var result = await bridgeClient.from('user_settings').update(patch).eq('user_id', ownerId).select('user_id').single();
      if (result.error) throw result.error;
    });
    settingsQueue = save.catch(function () {});
    return save;
  }

  window.AIH_loadBackendSettings = loadUserSettings;
  window.AIH_saveBackendSettings = syncUserSettings;
  window.AIH_manageProfileFact = manageProfileFact;

  async function providerOAuth(action) {
    if (!bridgeClient) throw new Error('Supabase is not configured.');
    var sessionResult = await bridgeClient.auth.getSession();
    var session = sessionResult.data && sessionResult.data.session;
    if (!session || !session.user) throw new Error('Sign in to manage the Gmail provider.');
    bridgeUser = session.user;
    var result = await bridgeClient.functions.invoke('provider-oauth', { body: { action: action } });
    if (result.error) throw new Error(result.error.message || 'Provider OAuth request failed.');
    return result.data || {};
  }

  window.AIH_providerOAuth = providerOAuth;

  async function requestOpportunityDiscovery(body) {
    if (window.__AIH_SKIP_CLOUD_SYNC || window.__AIH_DEMO_PREVIEW || !bridgeClient || !bridgeReady ||
        !bridgeUser || !window.AIH_isOwnerSession || !window.AIH_isOwnerSession(bridgeUser)) {
      throw new Error('Sign in and wait for the dashboard to finish loading.');
    }
    if (!window.crypto || typeof window.crypto.randomUUID !== 'function') {
      throw new Error('Open the dashboard over HTTPS to run discovery.');
    }
    var ownerId = bridgeUser.id;
    await Promise.all([syncQueue, settingsQueue]);
    var sessionResult = await bridgeClient.auth.getSession();
    var session = sessionResult.data && sessionResult.data.session;
    if (session?.user?.id !== ownerId || !window.AIH_isOwnerSession(session.user)) {
      throw new Error('Sign in again to run discovery.');
    }
    var result = await bridgeClient.functions.invoke('discover-opportunities', {
      body: { ...body, request_id: window.crypto.randomUUID() }
    });
    var importMode = Array.isArray(body.import_urls);
    var report = result.data;
    if (result.error && typeof result.error.context?.json === 'function') {
      try { report = await result.error.context.json(); } catch { /* No structured response. */ }
    }
    if (!report || !['completed', 'partial', 'failed', 'blocked', 'running'].includes(report.status)) {
      if (result.error?.context?.status === 401 || result.error?.context?.status === 403) {
        throw new Error('Sign in again to run discovery.');
      }
      if (report?.error === 'invalid_import_urls') {
        throw new Error('Enter up to 30 public HTTPS posting links.');
      }
      if (report?.error === 'request_too_large') {
        throw new Error('This batch is too large. Split it into two imports.');
      }
      throw new Error(importMode
        ? 'The dashboard could not reach the link importer. Check Opportunity History before retrying.'
        : 'The dashboard could not confirm this run. Reload the dashboard and check Run health before retrying.');
    }
    if (body.dry_run || (importMode && !((report.counts?.inserted_count ?? 0) + (report.counts?.updated_count ?? 0)))) return report;

    try {
      // Keep this refresh read-only and let any already-queued edits finish first.
      await syncQueue;
      if (bridgeUser?.id !== ownerId || !window.AIH_isOwnerSession(bridgeUser)) {
        return { ...report, refresh_failed: true };
      }
      var refreshes = [refreshDiscoveryOpportunities(ownerId)];
      if (!importMode) refreshes.push(loadRunHealth());
      var refreshed = await Promise.allSettled(refreshes);
      if (bridgeUser?.id !== ownerId || !window.AIH_isOwnerSession(bridgeUser)) {
        return { ...report, refresh_failed: true };
      }
      render();
      if (refreshed.some(function (entry) { return entry.status === 'rejected'; })) {
        return { ...report, refresh_failed: true };
      }
    } catch {
      return { ...report, refresh_failed: true };
    }
    return report;
  }

  async function refreshDiscoveryOpportunities(ownerId) {
    var records = await bridgeClient.from('opportunity_records')
      .select('*').eq('user_id', ownerId).order('updated_at', { ascending: false });
    if (records.error || bridgeUser?.id !== ownerId || !window.AIH_isOwnerSession(bridgeUser)) {
      throw new Error('Opportunity History could not be refreshed.');
    }
    applyOpportunityRows(records.data || []);
    await loadNormalizedArtifacts();
  }

  window.AIH_importOpportunityLinks = function (urls, dryRun) {
    return requestOpportunityDiscovery({ import_urls: urls, dry_run: dryRun === true });
  };
  window.AIH_runOpportunityDiscovery = function () {
    return requestOpportunityDiscovery({ dry_run: false });
  };

  async function loadNormalizedApplications() {
    var pendingDeletes = Array.isArray(state.cloudApplicationDeleteQueue)
      ? state.cloudApplicationDeleteQueue.filter(isUuid)
      : [];
    if (pendingDeletes.length) {
      if (window.AIH_appFiles) await window.AIH_appFiles.removeFor(pendingDeletes).catch(function () {});
      var deleteResult = await bridgeClient.from('application_records')
        .delete().eq('user_id', bridgeUser.id).in('id', pendingDeletes);
      if (deleteResult.error) throw deleteResult.error;
      state.cloudApplicationDeleteQueue = [];
    }

    var opportunitiesById = new Map((state.opportunities || []).map(function (opportunity) {
      return [opportunity.id, opportunity];
    }));
    var validOpportunityIds = new Set(Array.from(opportunitiesById.keys()).filter(isUuid));
    var legacyApplications = (state.applications || []).filter(function (application) {
      return !application.demo && application.org && application.position;
    });
    if (legacyApplications.length) {
      await upsertApplicationRows(legacyApplications, validOpportunityIds);
    }
    var result = await bridgeClient.from('application_records').select('*').order('sent_at', { ascending: false });
    if (result.error) throw result.error;
    var demoApplications = (state.applications || []).filter(function (application) { return application.demo; });
    state.applications = (result.data || []).map(function (row) {
      return rowToApplication(row, opportunitiesById);
    }).concat(demoApplications);
    if (window.AIH_appFiles) window.AIH_appFiles.refresh();
  }

  async function loadNormalizedArtifacts() {
    var cvResult = await bridgeClient.from('cv_versions').select('*').eq('is_current', true);
    if (cvResult.error) throw cvResult.error;
    (cvResult.data || []).forEach(function (row) {
      var opportunity = (state.opportunities || []).find(function (item) { return item.id === row.opportunity_id; });
      if (opportunity) opportunity.cvVersion = 'CV v' + row.version;
    });
    var emailResult = await bridgeClient.from('email_drafts').select('*').eq('is_current', true);
    if (emailResult.error) throw emailResult.error;
    state.emailDrafts = state.emailDrafts || {};
    (emailResult.data || []).forEach(function (row) {
      if (!row.opportunity_id) return;
      state.emailDrafts[row.opportunity_id] = row.body || '';
      var opportunity = (state.opportunities || []).find(function (item) { return item.id === row.opportunity_id; });
      if (opportunity) opportunity.emailVersion = 'Email v' + row.version;
      var application = (state.applications || []).find(function (item) { return item.id === row.application_id; });
      if (application) {
        application.body = row.body || application.body || '';
        application.emailVersion = 'Email v' + row.version;
      }
    });
  }

  async function flushOpportunityDeleteQueue() {
    var pendingDeletes = Array.isArray(state.cloudOpportunityDeleteQueue)
      ? state.cloudOpportunityDeleteQueue.filter(isUuid)
      : [];
    if (!pendingDeletes.length) return false;
    var deleteResult = await bridgeClient.from('opportunity_records')
      .delete().eq('user_id', bridgeUser.id).in('id', pendingDeletes);
    if (deleteResult.error) throw deleteResult.error;
    state.cloudOpportunityDeleteQueue = [];
    return true;
  }

  function applyOpportunityRows(rows) {
    knownOpportunityIds = new Set(rows.map(function (row) { return row.id; }));
    var demoRows = (state.opportunities || []).filter(function (opportunity) { return opportunity.demo; });
    state.opportunities = rows.map(rowToOpportunity).concat(demoRows);
  }

  async function loadOpportunityRecords() {
    if (!bridgeClient) return;
    var sessionResult = await bridgeClient.auth.getSession();
    bridgeUser = sessionResult.data && sessionResult.data.session ? sessionResult.data.session.user : null;
    if (!bridgeUser || !window.AIH_isOwnerSession || !window.AIH_isOwnerSession(bridgeUser)) {
      bridgeUser = null;
      bridgeReady = false;
      return;
    }
    await loadUserSettings();
    try {
      await loadScheduleConfiguration();
    } catch (error) {
      console.error('Schedule configuration could not be loaded', error);
      state.scheduleConfiguration = null;
    }
    try {
      await loadProfileRegistry();
    } catch (error) {
      console.error('Profile registry could not be loaded', error);
      state.profileFacts = [];
      state.profileSync = null;
    }
    try {
      await loadRunHealth();
    } catch (error) {
      console.error('Run health could not be loaded', error);
      state.runHealth = { profileSync: null, opportunityIngestion: null, applicationMonitor: null };
    }
    var opportunityQueueChanged = await flushOpportunityDeleteQueue();
    var result = await bridgeClient.from('opportunity_records').select('*').order('updated_at', { ascending: false });
    if (result.error) throw result.error;
    var rows = result.data || [];
    if (!rows.length) {
      var legacy = (state.opportunities || []).filter(function (opportunity) {
        return !opportunity.demo && opportunity.org && opportunity.position;
      });
      if (legacy.length) {
        rows = await migrateLegacyOpportunities(legacy);
        await saveDashboardPayload();
      }
    }
    applyOpportunityRows(rows);
    await loadNormalizedApplications();
    await loadNormalizedArtifacts();
    bridgeReady = true;
    if (opportunityQueueChanged) await saveDashboardPayload();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    render();
  }

  async function syncOpportunityRecords() {
    if (window.__AIH_SKIP_CLOUD_SYNC || window.__AIH_DEMO_PREVIEW || !bridgeClient || !bridgeUser || !bridgeReady) return;
    var opportunities = (state.opportunities || []).filter(function (opportunity) {
      return !opportunity.demo && opportunity.org && opportunity.position;
    });
    var rows = [];
    for (var i = 0; i < opportunities.length; i += 1) {
      rows.push(await opportunityToRow(opportunities[i], bridgeUser.id));
    }
    var currentIds = new Set(rows.map(function (row) { return row.id; }));
    if (rows.length) {
      var upsertResult = await bridgeClient.from('opportunity_records')
        .upsert(rows, { onConflict: 'id' }).select('*');
      if (upsertResult.error) throw upsertResult.error;
      (upsertResult.data || []).forEach(function (row) { currentIds.add(row.id); });
    }
    var pendingDeletes = Array.isArray(state.cloudOpportunityDeleteQueue)
      ? state.cloudOpportunityDeleteQueue.filter(isUuid)
      : [];
    if (pendingDeletes.length) {
      var deleteResult = await bridgeClient.from('opportunity_records')
        .delete().eq('user_id', bridgeUser.id).in('id', pendingDeletes);
      if (deleteResult.error) throw deleteResult.error;
      state.cloudOpportunityDeleteQueue = [];
    }
    knownOpportunityIds = currentIds;
    return pendingDeletes.length > 0;
  }

  window.persist = function () {
    var priorResult;
    try { priorResult = priorPersist && priorPersist(); } catch (error) { console.error('Dashboard persistence failed', error); }
    syncQueue = syncQueue.then(async function () {
      var opportunityQueueChanged = await syncOpportunityRecords();
      var applicationQueueChanged = await syncApplicationRecords();
      await syncNormalizedArtifacts();
      if (opportunityQueueChanged || applicationQueueChanged) await saveDashboardPayload();
    }).catch(function (error) {
      console.error('Opportunity record sync failed', error);
      toast('Opportunity changes were kept locally, but Supabase sync failed.', true);
    });
    return priorResult || syncQueue;
  };

  var loadTimer;
  function scheduleLoad(delay) {
    clearTimeout(loadTimer);
    loadTimer = setTimeout(function () {
      loadOpportunityRecords().catch(function (error) {
        console.error('Opportunity records could not be loaded', error);
      });
    }, delay);
  }

  if (bridgeClient) {
    bridgeClient.auth.onAuthStateChange(function () {
      scheduleLoad(250);
    });
    // Let the existing dashboard_state loader finish before replacing its
    // opportunity array with the normalized opportunity_records rows.
    scheduleLoad(1200);
  }
})();

