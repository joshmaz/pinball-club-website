(function () {
  var selectedEmailEvent;
  var pinTipsLastSuccess, paypal;
  var systemLog = null, systemLogSource = '', systemLogExpanded = false;
  var systemLogExclusions = new Set(), systemLogVersion = 0, systemExclusionsExpanded = false;
  var systemSourceNames = {
    paypal_sync: 'PayPal membership sync',
    email_forward: 'Email forwards', email_unassigned: 'Unassigned email',
    cache_cleanup: 'Cache cleanup', ipdb_reference_sync: 'IPDB reference archive',
    membership_snapshot: 'Membership snapshots', notification_dispatch: 'Notification dispatch',
    opdb_reference_sync: 'OPDB reference archive', pinballmap_ingest: 'Pinball Map ingest',
    pintips_import: 'PinTips sync', publishing_discord: 'Discord publishing'
  };
  var allowed = false, initialized = false, busy = false, snapshot, configuration, aiUsage = null, current = 'overview';
  var pinballmap = null, pinballmapError = '', publishingDeliveries = null, templateTesterConfiguration = null;
  var featureFlags;
  var root, content, status, tabs, messages = [], cursor = null, filter = '';
  var messagingView = 'outbound', inboundRows = [], inboundCursor = null, inboundCount = 0, inboundAttention = true, canSendInboundSample = false;
  var inboxes = ['info', 'support', 'webmaster'].map(function (name) { return name + '@snhpinballclub.com'; });
  var names = { matchplay: 'Match Play', ifpa: 'IFPA', pinballmap: 'Pinball Map', pintips: 'PinTips', opdb: 'OPDB', ipdb: 'IPDB', kineticist: 'Kineticist' };
  function el(tag, text, parent) {
    var node = document.createElement(tag);
    if (text != null) node.textContent = String(text);
    if (parent) parent.appendChild(node);
    return node;
  }
  function duration(seconds) {
    for (var unit of [[86400, 'day'], [3600, 'hour'], [60, 'minute']]) {
      if (seconds >= unit[0] && seconds % unit[0] === 0) return seconds / unit[0] + ' ' + unit[1] + (seconds === unit[0] ? '' : 's');
    }
    return seconds + ' seconds';
  }
  function route() {
    if (!window.location) return;
    var params = new URLSearchParams(window.location.search);
    params.set('panel', 'operations'); params.set('section', current);
    if (current === 'messaging' && messagingView === 'outbound' && filter) params.set('messageStatus', filter); else params.delete('messageStatus');
    if (current === 'messaging' && messagingView !== 'outbound') params.set('mail', messagingView); else params.delete('mail');
    if (current !== 'audit') { params.delete('flagKey'); params.delete('auditRun'); }
    if (current === 'overview' && systemLogSource) params.set('activitySource', systemLogSource);
    else params.delete('activitySource');
    params.delete('game'); params.delete('event');
    window.history.replaceState(null, '', window.location.pathname + '?' + params.toString());
  }
  async function selectSection(section, messageStatus, flagKey) {
    if (busy) return;
    current = section;
    if (messageStatus !== undefined) { filter = messageStatus; messagingView = 'outbound'; }
    route();
    if (current === 'audit') {
      render();
      if (window.SNHMemberAuditPanel.setFlag) window.SNHMemberAuditPanel.setFlag(flagKey || '');
      await window.SNHMemberAuditPanel.load(false);
    }
    else if (current === 'feature-flags') render();
    else if (current === 'messaging') {
      if (!snapshot) await load();
      else if (messagingView === 'inbound') await loadInbound(false);
      else if (messagingView === 'templates') await loadTemplates();
      else if (messagingView === 'forwarding') render();
      else await loadMessages(false);
    }
    else if (!snapshot || (current === 'overview' && !systemLog)) await load();
    else render();
  }
  async function cleanup() {
    var count = await rpc('snh_operations_cleanup');
    return { message: count < 0 ? 'Cache cleanup failed. No entries were removed. See Jobs for the recorded error.' : 'Removed ' + count + ' expired search cache entries.' };
  }
  function date(value) { return value ? new Date(value).toLocaleString() : 'Not recorded'; }
  function button(text, parent, action) {
    var b = el('button', text, parent); b.type = 'button'; b.className = 'btn btn-secondary';
    b.disabled = busy; b.addEventListener('click', action); return b;
  }
  async function rpc(name, args) {
    var result = await window.snhSupabase.rpc(name, args || {});
    if (result.error) {
      var error = new Error(result.error.message || 'Request failed');
      error.code = result.error.code;
      error.status = result.status;
      throw error;
    }
    return result.data;
  }
  async function edge(action, extra) {
    var result = await window.snhSupabase.functions.invoke('operations', { body: Object.assign({ action: action }, extra || {}) });
    if (result.data && result.data.error) throw new Error(result.data.error);
    if (result.error || !result.data) throw new Error('Operations service unavailable. Check deployment and your session.');
    return result.data;
  }
  async function templateEdge(action, extra) {
    var result = await window.snhSupabase.functions.invoke('email-template-tester', { body: Object.assign({ action: action }, extra || {}) });
    if (result.data && result.data.error) throw new Error(result.data.error);
    if (result.error || !result.data) throw new Error('Email template tester unavailable. Check deployment and your session.');
    return result.data;
  }
  async function loadTemplateTesterConfiguration() {
    try { templateTesterConfiguration = await templateEdge('configuration'); }
    catch { templateTesterConfiguration = null; }
    var config = templateTesterConfiguration;
    if (!config || !(window.SNH_CONFIG?.supabaseUrl || window.snhSupabase?.supabaseUrl || '')
      .startsWith('https://eptbdrwmcwogxcjleudv.supabase.co')) return;
    try {
      var values = await rpc('snh_stage_dues_preview');
      config.templates.forEach(function (template) {
        var sample = values[template.alias];
        if (!sample) return;
        if (template.alias === 'snhpc-membership-review-reminder-v1' && !sample.PENDING) {
          template.description += ' No review pending. The tester uses a fictional reminder.';
          return;
        }
        template.fields.forEach(function (field) {
          if (sample[field.key] != null) field.sample = String(sample[field.key]);
        });
        template.description += template.alias.includes('paypal-sync')
          ? ' Simulated status with the last staging import details.'
          : ' Calculated from the staging ledger.';
      });
    } catch {
      config.previewUnavailable = true;
    }
  }
  async function mutate(action, confirmation) {
    if (busy || !allowed || (confirmation && !window.confirm(confirmation))) return;
    busy = true; setBusy(); status.textContent = 'Working...';
    try {
      var result = await action();
      await refresh();
      status.textContent = result && result.message || 'Saved. Information refreshed.';
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; setBusy(); }
  }
  function setBusy() {
    [content, tabs, document.getElementById('operations-refresh')].forEach(function (area) {
      area.querySelectorAll('button, input, select').forEach(function (n) { n.disabled = busy || (n.unavailable ? n.unavailable() : false); });
    });
  }
  function isMonitoredIntegration(row) {
    return row.provider !== 'pinside' || row.resource_type !== 'club_profile';
  }
  function hasUnresolvedError(row) {
    return Boolean(row.last_error_at && (!row.last_success_at ||
      Date.parse(row.last_error_at) >= Date.parse(row.last_success_at)));
  }
  function integrationsByAttention() {
    var providers = [...new Set(Object.keys(names).concat(snapshot.integrations.filter(isMonitoredIntegration).map(function (row) { return row.provider; })))];
    return providers.map(function (key) {
      var rows = providerRows(key);
      return { key: key, name: Object.hasOwn(names, key) ? names[key] : key, rows: rows, needsAttention: rows.some(hasUnresolvedError) };
    }).sort(function (a, b) { return Number(b.needsAttention) - Number(a.needsAttention); });
  }
  function health(rows) {
    if (!rows.length) return 'Not observed';
    if (rows.some(hasUnresolvedError)) return 'Needs attention';
    return rows.some(function (r) { return r.last_success_at; }) ? 'Last request succeeded' : 'Awaiting result';
  }
  function table(headers, parent) {
    var wrap = el('div', null, parent || content); wrap.className = 'operations-table-wrap';
    var t = el('table', null, wrap), head = el('tr', null, el('thead', null, t));
    headers.forEach(function (h) { var th = el('th', h, head); th.scope = 'col'; });
    return el('tbody', null, t);
  }
  function cell(row, text) { return el('td', text, row); }
  function providerRows(provider) { return snapshot.integrations.filter(function (r) { return r.provider === provider && isMonitoredIntegration(r); }); }
  function runOutcome(run) {
    if (!run) return 'Not recorded';
    if (run.status === 'running') return Date.now() - new Date(run.started_at).getTime() > 600000 ? 'Completion unknown' : 'Running';
    return run.status === 'succeeded' && run.result?.warning ? 'Succeeded with warning' : run.status === 'succeeded' ? 'Succeeded' : 'Failed';
  }
  function changeSummary(run) {
    if (!run || !run.result) return 'Changes not recorded';
    var count = run.result.change_count || 0, c = run.result.counts || {};
    if (!count) return run.status === 'succeeded' ? 'No changes' : 'No committed changes recorded';
    return (c.games || 0) + ' game records, ' + (c.locations || 0) + ' location records, ' + (c.conditions || 0) + ' condition reports, ' + (c.images || 0) + ' image records added or changed';
  }
  function changes(run, parent) {
    el('p', changeSummary(run), parent);
    var rows = run && run.result.changes || [];
    if (!rows.length) return;
    var details = el('details', null, parent); el('summary', 'Game names and changed fields', details);
    var labels = {map_at_club:'At club',joined_club_date:'Arrival date',left_club_date:'Departure date',
      opdb_id:'OPDB ID',ipdb_url:'IPDB link',location_value:'Image URL',metadata:'Image metadata'};
    var list = el('ul', null, details);
    rows.forEach(function (change) {
      var item = el('li', null, list);
      if (change.game_id) {
        var link = el('a',change.title,item); link.href = 'members.html?panel=games&game=' + encodeURIComponent(change.game_id);
      } else el('span',change.title || 'Unmatched game',item);
      el('span', ': ' + change.kind + ' ' + change.action + ' (' + (change.fields || []).map(function (f) { return labels[f] || f.replace(/_/g,' '); }).join(', ') + ')', item);
    });
    if (run.result.change_count > rows.length) el('p','Showing the first ' + rows.length + ' changed records.',details);
  }
  function pinballmapSummary(parent) {
    if (!pinballmap) { el('p',pinballmapError || 'Import information unavailable.',parent); return; }
    var schedule = pinballmap.schedule;
    el('p','Last successful completion: ' + date(pinballmap.last_success && pinballmap.last_success.finished_at),parent);
    el('p','Schedule: ' + (schedule ? (schedule.enabled ? 'Enabled' : 'Disabled') + ' | ' + schedule.cadence : 'Not available'),parent);
    if (schedule && schedule.enabled && schedule.cron === '0 */6 * * *') {
      var observed = new Date(pinballmap.observed_at), next = new Date(observed);
      next.setUTCMinutes(0,0,0); next.setUTCHours(Math.floor(observed.getUTCHours()/6)*6+6);
      el('p','Next scheduled invocation: ' + date(next.toISOString()),parent);
      if (pinballmap.last_success && observed - new Date(pinballmap.last_success.finished_at) > 7*3600000) {
        el('p','Import may be overdue. No successful completion in more than seven hours.',parent);
      } else if (!pinballmap.last_success) el('p','No successful completion recorded yet.',parent);
    }
  }
  async function viewSystemHistory(source) {
    systemLogSource = source;
    systemLogExpanded = true;
    systemLog = null;
    await selectSection('overview');
    content.querySelectorAll('.operations-system-activity')[0]?.scrollIntoView?.({ block: 'start' });
  }
  function importAuditLink(parent, runId) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(runId || '')) return;
    var link = el('a', 'View Audit changes', el('p', null, parent));
    link.href = 'members.html?panel=operations&section=audit&auditRun=' + encodeURIComponent(runId);
  }
  function paypalCounts(counts, checked) {
    if (!counts || counts.checked == null) return checked == null ? 'Breakdown unavailable' : checked + ' checked · Breakdown unavailable';
    return counts.checked + ' checked · ' + counts.added + ' new · ' + counts.changed + ' updated · ' + counts.unchanged + ' unchanged';
  }
  function paypalFailure(code) {
    return {report:'PayPal report failed',publish:'Saving the import failed',timeout:'Import timed out'}[code] || 'Import failed';
  }
  function paypalHealth() {
    if (!paypal) return 'Status unavailable';
    if (!paypal.scheduled) return 'Paused';
    if (paypal.timeout) return 'Timed out';
    if (paypal.running) return 'Running';
    if (paypal.failure) return paypalFailure(paypal.failure);
    return {current:'Healthy',missing:'Awaiting first success',failed:'Delayed',stale:'Stale'}[paypal.health] || 'Unknown';
  }
  function paypalSummary(parent) {
    el('strong', paypalHealth(), parent);
    if (!paypal) return;
    el('p', 'Last successful sync · ' + date(paypal.success), parent);
    if (paypal.success) {
      el('p', 'Payments checked through · ' + date(paypal.through), parent);
      el('p', paypalCounts(paypal.counts, paypal.checked), parent);
    }
  }
  function paypalJobs(parent) {
    paypalSummary(parent);
    if (!paypal) return;
    const schedule = paypal.schedule === '0 10,11,22,23 * * *' ? '6 AM and 6 PM Eastern' : paypal.schedule;
    el('p', 'Schedule · ' + (schedule || 'Not configured'), parent);
    el('p', 'Warning after 18 hours without a successful sync · Stale after 36 hours. A sync with zero payments is successful.', parent);
    el('p', 'Last attempt · ' + date(paypal.started), parent);
    if (paypal.duration != null) el('p', 'Last successful run took ' + paypal.duration + ' seconds', parent);
    el('p', 'Failures since last success · ' + (paypal.failures + Number(paypal.timeout)), parent);
    if ((paypal.failure || paypal.timeout) && (!paypal.scheduled || paypal.running))
      el('p', paypalFailure(paypal.timeout ? 'timeout' : paypal.failure), parent);
    if (!paypal.running && paypal.endpoint) {
      button('Run PayPal now', parent, function () {
        return mutate(async function () {
          var queued = await rpc('snh_operations_run_paypal');
          return {message:queued ? 'PayPal sync queued. Refresh Jobs to see the result.' : 'PayPal sync already in progress.'};
        }, 'Check PayPal now using the normal reporting window? This does not change website access.');
      });
    }
    button('View PayPal history', parent, function () { return viewSystemHistory('paypal_sync'); });
    el('a', 'Reconcile dues', el('p', null, parent)).href = 'members.html?panel=member-admin&tab=dues';
  }
  function paypalNotices(parent) {
    var n = paypal?.notices;
    if (!n) { el('p', 'Monitor status unavailable', parent); return; }
    var delayed = !n.started || Date.now() - Date.parse(n.started) > 90 * 60000;
    el('strong', !n.scheduled ? 'Paused' : n.status === 'failed' ? 'Failed' : delayed ? 'Check overdue or missing' : n.status || 'Unknown', parent);
    el('p', (n.schedule === '35 * * * *' ? 'Hourly at :35' : n.schedule || 'No schedule') + ' · ' + n.mode, parent);
    el('p', 'Last check · ' + date(n.started), parent);
    el('p', 'Monthly summaries, Monday reminders and import alerts · ' + (n.mode === 'Preview' ? 'Preview only. No email sent.' : 'Last queued · ' + date(n.lastQueued)), parent);
  }
  function pinballmapJobs(parent) {
    var latest = pinballmap?.runs[0] || snapshot.jobs.find(function (run) { return run.job === 'pinballmap_ingest'; });
    el('p', latest ? runOutcome(latest) + ' | Started ' + date(latest.started_at) +
      ' | Finished ' + date(latest.finished_at) : 'No recorded run', parent);
    if (latest?.error) el('p', latest.error, parent);
    importAuditLink(parent, latest?.id);
    if (latest?.result.warning) el('p', latest.result.warning, parent);
    if (latest?.status === 'failed' && latest.result.change_count) el('p', 'Some changes committed before failure.', parent);
    button('Run Now',parent,function () { mutate(async function () {
      var result = await window.snhSupabase.functions.invoke('pinballmap-ingest',{body:{}});
      if (result.error || !result.data || !result.data.ok) return {message:'Import did not report success. Refresh Jobs and check its outcome before retrying.'};
      return {message:result.data.imageSyncWarning ? 'Import completed with an image warning. See Jobs.' : 'Import completed. Information refreshed.'};
    },'Import the latest Pinball Map activity and machine details now?'); });
    button('View import runs', parent, function () { return viewSystemHistory('pinballmap_ingest'); });
  }
  function membershipSnapshotJob(section) {
    section.className += ' operations-snapshot';
    el('small', 'Daily at 4 a.m. Eastern', section);
    var run = snapshot.jobs.find(function (j) { return j.job === 'membership_snapshot'; });
    el('p', run ? runOutcome(run) + ' | Last run: ' + date(run.finished_at || run.started_at) : 'Awaiting first run', section);
    if (!run) return;
    if (run.status === 'succeeded' && typeof run.result.account_count === 'number') {
      el('p', run.result.account_count + ' registered accounts · ' + run.result.full_access_count +
        ' Full Access · ' + run.result.volunteer_count + ' volunteers' +
        (run.result.already_captured ? ' (existing daily snapshot)' : ''), section);
    } else if (run.error) el('p', run.error, section);
  }
  function money(value) { var amount = Number(value || 0); return "$" + amount.toFixed(amount > 0 && amount < 1 ? 4 : 2); }
  function renderAiUsageSummary(cards) {
    var card = el('section', null, cards); card.className = 'operations-ai-summary';
    el('h4', 'AI usage', card);
    if (!aiUsage) {
      var unavailable = el('p', 'Usage details unavailable. AI requests are blocked if the budget check cannot run.', card);
      unavailable.setAttribute('role', 'alert');
      button('View AI usage', card, function () { selectSection('ai-usage'); });
      return card;
    }
    var used = Number(aiUsage.used_usd || 0), limit = Number(aiUsage.monthly_limit_usd || 0);
    var paused = aiUsage.status === 'paused', warning = aiUsage.status === 'warning';
    var state = el('p', paused ? 'Paused at monthly limit' : warning ? 'Spending is near the limit' : 'On track', card);
    state.className = paused ? 'operations-ai-usage-state is-paused' : warning ? 'operations-ai-usage-state is-warning' : 'operations-ai-usage-state is-ok';
    if (paused || warning) state.setAttribute('role', 'alert');
    el('p', money(used) + ' of ' + money(limit) + ' tracked this month', card);
    var progress = el('progress', null, card); progress.max = Math.max(limit, 0.01); progress.value = Math.min(used, limit);
    progress.setAttribute('aria-label', 'Estimated AI spending against monthly limit');
    button('View AI usage', card, function () { selectSection('ai-usage'); });
    return card;
  }

  function renderAiUsageSection(parent) {
    var card = el('section', null, parent); card.className = 'operations-ai-usage';
    if (!aiUsage) {
      var unavailable = el('p', 'Usage details are unavailable. AI requests are blocked when the budget check cannot run.', card);
      unavailable.setAttribute('role', 'alert');
      return card;
    }
    var used = Number(aiUsage.used_usd || 0), limit = Number(aiUsage.monthly_limit_usd || 0);
    var warningAt = Number(aiUsage.warning_limit_usd || 0);
    var paused = aiUsage.status === 'paused', warning = aiUsage.status === 'warning';
    var state = el('p', paused ? 'Paused at the monthly limit' : warning ? 'Spending is near the limit' : 'On track', card);
    state.className = paused ? 'operations-ai-usage-state is-paused' : warning ? 'operations-ai-usage-state is-warning' : 'operations-ai-usage-state is-ok';
    if (paused || warning) state.setAttribute('role', 'alert');
    el('p', money(used) + ' / ' + money(limit) + ' estimated tracked this month', card);
    el('p', 'Tracking started ' + date(aiUsage.tracking_started_at) + '. Earlier API usage is not included.', card);
    var progress = el('progress', null, card); progress.max = Math.max(limit, 0.01); progress.value = Math.min(used, limit);
    progress.setAttribute('aria-label', 'Estimated AI spending against monthly limit');
    el('p', 'Warning at ' + money(warningAt) + ' · Resets ' + (aiUsage.reset_at ? new Date(aiUsage.reset_at).toLocaleDateString() : 'next month'), card);

    el('h4', 'Usage by feature', card);
    var rows = aiUsage.features || [];
    if (!rows.length) el('p', 'No AI requests recorded this month.', card);
    else {
      var featureGrid = el('div', null, card); featureGrid.className = 'operations-ai-feature-grid';
      rows.forEach(function (item) {
        var feature = el('div', null, featureGrid); feature.className = 'operations-ai-feature';
        var heading = el('div', null, feature); heading.className = 'operations-ai-feature-heading';
        el('h5', item.feature === 'game_metadata' ? 'Game metadata' : item.feature === 'game_description' ? 'Game descriptions' : item.feature === 'email_template_test_data' ? 'Email template test data' : item.feature, heading);
        var cost = el('strong', money(item.cost_usd), heading); cost.className = 'operations-ai-feature-cost';
        el('p', item.models || 'Unknown model', feature).className = 'operations-ai-feature-model';
        var stats = el('dl', null, feature); stats.className = 'operations-ai-feature-stats';
        [['Requests', Number(item.request_count || 0).toLocaleString()],
          ['Input tokens', Number(item.input_tokens || 0).toLocaleString()],
          ['Output tokens', Number(item.output_tokens || 0).toLocaleString()]]
          .forEach(function (pair) {
            var stat = el('div', null, stats); stat.className = 'operations-ai-feature-stat';
            el('dt', pair[0], stat);
            el('dd', pair[1], stat);
          });
      });
    }
    var settings = el('details', null, card); el('summary', 'Monthly spending limit', settings);
    var current = el('p', 'The site warns at 80% and pauses all AI requests at the limit. The limit resets monthly.', settings);
    current.className = 'muted';
    var label = el('label', 'Monthly cap in USD ', settings);
    var input = el('input', null, label); input.type = 'number'; input.min = '0'; input.max = '100'; input.step = '0.50'; input.value = limit.toFixed(2);
    input.setAttribute('aria-label', 'Monthly AI spending cap in US dollars');
    button('Save limit', settings, function () {
      var next = Number(input.value);
      if (!Number.isFinite(next) || next < 0 || next > 100) { status.textContent = 'Choose a limit from $0 to $100.'; return; }
      mutate(function () { return edge('set_ai_usage_budget', { monthlyLimitUsd: next }); });
    });
    return card;
  }

  function renderTemplates() {
    var config = templateTesterConfiguration;
    var templates = config ? config.templates || [] : [];
    el('h4', 'Email templates', content);
    if (config?.previewUnavailable) el('p', 'Ledger preview unavailable. Showing fictional samples.', content);
    el('p', 'Review the automated website emails registered for testing and send a sample to the configured test inbox. Delivery depends on the environment’s notification settings.', content);
    if (!config) {
      el('p', 'Email templates could not load. Check your session and deployment, then refresh.', content);
      return;
    }
    if (!templates.length) {
      el('p', 'No email templates are registered for testing yet.', content);
      return;
    }
    var inventory = el('ul', null, content);
    inventory.className = 'operations-template-inventory';
    inventory.setAttribute('role', 'list');
    templates.forEach(function (template) {
      var item = el('li', null, inventory);
      el('h5', template.name, item);
      el('p', template.description, item);
      if (template.trigger) el('p', 'When sent: ' + template.trigger, item);
      if (template.audience) el('p', 'Recipients: ' + template.audience, item);
      if (config.configured) {
        var choose = button('Use in tester', item, function () { chooseTemplate(template.alias); });
        choose.setAttribute('aria-label', 'Use ' + template.name + ' in tester');
      }
    });
    var chooseTemplate = renderEmailTemplateTester(content, config, templates);
  }

  function renderEmailTemplateTester(parent, config, templates) {
    var card = el('section', null, parent); card.className = 'operations-provider operations-email-template-tester';
    el('h4', 'Email template tester', card);
    el('p', 'Send a rendered template to the configured test inbox. This does not create or consume a notification.', card);
    if (!config.configured) {
      el('p', 'Template testing is unavailable until the test inbox, sender, and Resend key are configured.', card);
      return;
    }
    var templateLabel = el('label', 'Email template ', card);
    var templateSelect = el('select', null, templateLabel);
    templates.forEach(function (template) {
      var option = el('option', template.name, templateSelect);
      option.value = template.alias;
    });
    var selected = templates[0];
    var sampleData = el('fieldset', null, card);
    sampleData.className = 'operations-email-template-samples';
    el('legend', 'Sample data', sampleData);
    var fieldsWrap = el('div', null, sampleData);
    fieldsWrap.className = 'operations-email-template-fields';
    var fieldInputs = {};
    var generated = false;
    function showValues(template, values) {
      selected = template;
      fieldInputs = {};
      fieldsWrap.replaceChildren();
      (template.fields || []).forEach(function (field, index) {
        var fieldWrap = el('div', null, fieldsWrap);
        fieldWrap.className = 'operations-email-template-field';
        var label = el('label', field.label, fieldWrap);
        var mailboxField = template.alias === 'snhpc-club-inbox-alert-v1' && field.key === 'MAILBOX_NAMES';
        var input = el(mailboxField ? 'select' : 'input', null, fieldWrap);
        input.id = 'operations-email-template-field-' + index;
        label.htmlFor = input.id;
        if (mailboxField) {
          var mailboxes = ['Info', 'Support', 'Webmaster'];
          mailboxes.forEach(function (mailbox) { el('option', mailbox, input).value = mailbox; });
          input.value = mailboxes.includes(values[field.key]) ? values[field.key] : 'Support';
        } else {
          input.type = 'text'; input.maxLength = 100; input.value = values[field.key] || field.sample || '';
          input.setAttribute('maxlength', '100');
        }
        input.setAttribute('aria-label', field.label);
        fieldInputs[field.key] = input;
      });
      generated = false;
    }
    templateSelect.value = selected.alias;
    function updateSelection() {
      selected = templates.find(function (template) { return template.alias === templateSelect.value; }) || templates[0];
      showValues(selected, {});
      sampleData.hidden = !(selected.fields || []).length;
      generateButton.hidden = generateButton.unavailable();
      aiHelp.hidden = generateButton.hidden;
      generateButton.disabled = busy || generateButton.hidden;
    }
    templateSelect.addEventListener('change', updateSelection);
    var aiHelp = el('p', 'AI-generated samples are fictional and charged to the club’s monthly AI budget. Email examples are restricted to example.com.', sampleData);
    button('Use example data', sampleData, function () { showValues(selected, {}); });
    var generateButton = button('Generate fake data with AI', sampleData, async function () {
      if (busy) return;
      busy = true; setBusy(); status.textContent = 'Generating fictional sample data...';
      try {
        var result = await templateEdge('generate_sample', { alias: selected.alias });
        showValues(selected, result.values || {});
        generated = true;
        status.textContent = 'Fictional sample data generated. Review or edit the values before sending.';
      } catch (error) { status.textContent = error.message; }
      finally { busy = false; setBusy(); }
    });
    generateButton.unavailable = function () {
      return sampleData.hidden || !config.ai_sample_configured || selected.alias === 'snhpc-club-inbox-alert-v1';
    };
    updateSelection();
    var sendControls = el('div', null, card);
    sendControls.className = 'operations-email-template-send';
    if (config.test_email) {
      el('p', 'Check ' + config.test_email + ' for the test email.', sendControls);
    }
    button('Send template test', sendControls, function () {
      var variables = {};
      Object.keys(fieldInputs).forEach(function (key) { variables[key] = fieldInputs[key].value; });
      var alias = selected.alias, usedAi = generated;
      mutate(function () {
        return templateEdge('send_test', { alias: alias, variables: variables, aiSampleUsed: usedAi });
      }, 'Send this rendered template only to the configured test inbox? It will be labeled as a template test and no member will be contacted.');
    });
    return function (alias) {
      templateSelect.value = alias;
      updateSelection();
      templateSelect.focus();
    };
  }

  function systemSourceName(job) {
    return Object.hasOwn(systemSourceNames, job) ? systemSourceNames[job] : job.replace(/_/g, ' ');
  }

  function pinTipsChanges(counts) {
    if (typeof counts.unchanged !== 'number') {
      return counts.added + ' added, ' + counts.changed + ' changed, ' + counts.removed + ' removed.';
    }
    return counts.added + ' added, ' + counts.changed + ' changed, ' + counts.removed +
      ' removed, ' + counts.timestamp_only + ' timestamp-only updates, ' + counts.unchanged + ' unchanged.';
  }

  function pinTipsActivitySummary(run) {
    var count = run.change_count;
    if (count > 0) return count + (count === 1 ? ' tip changed' : ' tips changed');
    if (run.pintips_counts?.timestamp_only > 0) return 'Timestamp updates only';
    return 'No changes';
  }

  function pinTipsJob(parent, latest) {
    el('p', latest ? 'Latest attempt: ' + runOutcome(latest) + ' | Started ' + date(latest.started_at) : 'No recorded run', parent);
    if (latest?.error) el('p', latest.error, parent);
    importAuditLink(parent, latest?.id);
    var success = latest?.status === 'succeeded' ? latest : pinTipsLastSuccess;
    if (success) {
      var counts = success.result;
      el('p', 'Last successful import: ' + date(success.finished_at), parent);
      el('p', counts.tips + ' tips | ' + pinTipsChanges(counts), parent);
      el('p', counts.matched_games + ' games matched | ' + counts.missing_opdb_games + ' missing OPDB IDs | ' +
        counts.invalid_opdb_games + ' invalid IDs | ' + counts.games_without_tips + ' games without tips | ' +
        counts.unmatched_tip_groups + ' tip groups outside the catalog.', parent);
      if (success.id !== latest?.id) importAuditLink(parent, success.id);
    } else if (latest) {
      el('p', success === null ? 'No successful import recorded.' : 'Last successful import counts unavailable.', parent);
    }
    button('View PinTips activity', parent, function () { return viewSystemHistory('pintips_import'); });
  }

  function renderPinTipsRun(run, parent) {
    var counts = run.pintips_counts;
    var details = el('details', null, parent);
    el('summary', 'Import details', details);
    el('p', pinTipsChanges(counts), details);
    var groups = run.pintips_game_changes;
    if (!Array.isArray(groups)) {
      el('p', 'This run recorded totals only.', details);
      return;
    }
    if (!groups.some(function (group) { return group.games.length; })) {
      el('p', 'No club catalog games affected.', details);
    }
    if (!groups.length) return;
    var list = el('ul', null, details);
    groups.forEach(function (group) {
      var name = group.games.map(function (game) { return game.title; }).join(' / ') ||
        group.opdb_name || group.opdb_group;
      var changes = [
        group.edited && group.edited + ' changed', group.added && group.added + ' added',
        group.removed && group.removed + ' removed', group.vote_only && group.vote_only + ' vote-only'
      ].filter(Boolean).join(' · ');
      var item = el('li', name + ' · ' + changes, list);
      el('small', group.games.length ? ' · Matched club catalog' : ' · No club catalog match', item);
    });
  }

  async function loadSystemLog(cursor) {
    var args = { p_source: systemLogSource || null, p_excluded: Array.from(systemLogExclusions) };
    if (cursor) {
      args.p_before_started_at = cursor.started_at;
      args.p_before_id = cursor.id;
    }
    try {
      var page = await rpc('snh_operations_system_log_page', args);
      return Array.isArray(page?.rows) && Array.isArray(page.sources) ? page : null;
    } catch { return null; }
  }

  function emailOutcome(run) {
    return run.outcome.replace(/_/g, ' ') + (run.bounced_at ? ' · bounced' : '');
  }

  function pendingAge(age) {
    if (age == null) return 'None';
    if (age < 60) return 'Less than 1 minute';
    var unit = age >= 86400 ? 86400 : age >= 3600 ? 3600 : 60;
    return duration(Math.floor(age / unit) * unit);
  }

  function renderNotificationQueueDetails(parent) {
    var health = snapshot.notification_health;
    if (!health) return;
    var details = el('details', null, parent);
    el('summary', 'Notification queue details', details);
    el('p', 'Oldest pending: ' + pendingAge(health.oldest_pending_age_seconds), details);
    el('p', health.sent_last_24h + ' of ' + health.rolling_limit + ' sent in the last 24 hours', details);
    var lastSuccess = health.last_successful_run_at
      ? date(health.last_successful_run_at) + (health.last_successful_run_mode ? ' (' + health.last_successful_run_mode + ')' : '')
      : 'None recorded';
    el('p', 'Last successful dispatcher run: ' + lastSuccess, details);
    if (health.last_backlog_detected_at) {
      el('p', 'Last backlog detected: ' + date(health.last_backlog_detected_at), details);
      el('p', 'Last backlog cleared: ' + date(health.last_backlog_cleared_at), details);
      el('p', 'Peak pending in latest backlog: ' + (health.peak_backlog_depth ?? 'Not recorded'), details);
    }
  }

  var forwardingRequest, forwardingFetchedAt = 0, forwardingRange = 7;
  function renderCloudflareForwarding(parent) {
    var card = el('section', null, parent);
    card.className = 'operations-forwarding';
    el('h4', 'Cloudflare Forwarding', card);
    var content = el('div', null, card);
    var link = el('a', 'Troubleshoot in Cloudflare', card);
    link.href = 'https://dash.cloudflare.com/?to=/:account/snhpinballclub.com/email/routing';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    el('p', 'Checking Cloudflare...', content).setAttribute('role', 'status');
    if (!forwardingRequest || Date.now() - forwardingFetchedAt > 60000) {
      forwardingFetchedAt = Date.now();
      forwardingRequest = edge('cloudflare_forwarding').catch(function () { return {}; });
    }
    void forwardingRequest.then(function (data) {
      if (!card.isConnected) return;
      var outcomes = { forwarded: 'Forwarded', failed: 'Failed', rejected: 'Rejected', dropped: 'Dropped' };
      var keys = Object.keys(outcomes);
      function total(days, key) {
        return days.reduce(function (sum, day) { return sum + day[key]; }, 0);
      }
      function draw() {
        content.replaceChildren();
        var status = data.enabled === true ? 'Enabled' : data.enabled === false ? 'Disabled' : 'Status unavailable';
        var days = data.days;
        var warning = data.enabled === false ? 'Forwarding is disabled.' : '';
        if (days) {
          var recent = days.slice(-7), previous = days.slice(-14, -7);
          var exceptions = function (rows) { return total(rows, 'dropped') + total(rows, 'rejected'); };
          if (!warning && total(recent, 'failed')) warning = 'Cloudflare reported delivery failures in the last 7 days.';
          if (!warning && exceptions(recent) >= Math.max(3, 3 * exceptions(previous))) {
            warning = 'Drops and rejections rose in the last 7 days.';
          }
        }
        var controls = el('div', null, content);
        controls.className = 'operations-forwarding-controls';
        el('strong', status, controls);
        if (warning) {
          var alert = el('p', 'Needs review. ' + warning, content);
          alert.setAttribute('role', 'alert');
        }
        if (!days) { el('p', 'Routing statistics unavailable.', content); return; }
        var rangeLabel = el('label', 'Show ', controls);
        var range = el('select', null, rangeLabel);
        [7, 30].forEach(function (n) { el('option', 'Last ' + n + ' days', range).value = String(n); });
        range.value = String(forwardingRange);
        range.addEventListener('change', function () {
          forwardingRange = Number(range.value);
          draw();
          content.querySelector('select').focus();
        });
        var visible = days.slice(-forwardingRange);
        var summary = keys.map(function (key) { return total(visible, key) + ' ' + outcomes[key].toLowerCase(); });
        el('p', summary.join(' / '), content);
        var chart = el('div', null, content);
        chart.className = 'operations-forwarding-chart';
        chart.setAttribute('aria-hidden', 'true');
        var height = Math.max(1, ...visible.map(function (day) {
          return keys.reduce(function (sum, key) { return sum + day[key]; }, 0);
        }));
        visible.forEach(function (day) {
          var bar = el('div', null, chart);
          bar.title = day.date + ' / ' + keys.map(function (key) { return day[key] + ' ' + outcomes[key].toLowerCase(); }).join(' / ');
          keys.forEach(function (key) {
            if (!day[key]) return;
            var segment = el('span', null, bar);
            segment.dataset.outcome = key;
            segment.style.height = (day[key] / height * 100) + '%';
          });
        });
        el('small', visible[0].date + ' to ' + visible.at(-1).date + ' UTC', content);
        var legend = el('p', null, content);
        legend.className = 'operations-forwarding-legend';
        keys.forEach(function (key) { el('span', outcomes[key], legend).dataset.outcome = key; });
        var details = el('details', null, content);
        el('summary', 'Daily counts', details);
        var rows = table(['Date (UTC)', ...keys.map(function (key) { return outcomes[key]; })], details);
        visible.forEach(function (day) {
          var row = el('tr', null, rows);
          cell(row, day.date);
          keys.forEach(function (key) { cell(row, day[key]); });
        });
        el('small', 'Checked ' + date(data.checkedAt), content);
      }
      draw();
    });
  }

  function renderSystemActivity(parent) {
    var recent = el('details', null, parent);
    recent.open = systemLogExpanded;
    recent.addEventListener('toggle', function () { systemLogExpanded = recent.open; });
    el('summary', 'Recent system activity', recent);

    var label = el('label', 'Source ', recent);
    var source = el('select', null, label);
    el('option', 'All sources', source).value = '';
    var jobs = (systemLog?.sources || []).slice();
    ['pinballmap_ingest', 'pintips_import'].forEach(function (job) {
      if (!jobs.includes(job)) jobs.push(job);
    });
    if (systemLogSource && !jobs.includes(systemLogSource)) jobs.push(systemLogSource);
    jobs.sort(function (a, b) { return systemSourceName(a).localeCompare(systemSourceName(b)); });
    jobs.forEach(function (job) { el('option', systemSourceName(job), source).value = job; });
    source.value = systemLogSource;

    var exclusions = el('details', null, recent);
    exclusions.open = systemExclusionsExpanded;
    exclusions.hidden = Boolean(systemLogSource) || !jobs.length;
    exclusions.addEventListener('toggle', function () { systemExclusionsExpanded = exclusions.open; });
    el('summary', 'Choose sources to hide', exclusions);
    el('p', 'Failed runs remain visible from hidden sources.', exclusions);
    jobs.forEach(function (job) {
      var option = el('label', null, el('div', null, exclusions));
      var input = el('input', null, option);
      input.type = 'checkbox';
      input.checked = systemLogExclusions.has(job);
      el('span', ' ' + systemSourceName(job), option);
      input.addEventListener('change', function () {
        if (input.checked) systemLogExclusions.add(job);
        else systemLogExclusions.delete(job);
        return refreshPage(false);
      });
    });

    var results = el('div', null, recent);
    results.setAttribute('aria-live', 'polite');
    var older = el('button', 'Load older', recent);
    older.type = 'button';
    var pageStatus = el('p', null, recent);
    pageStatus.setAttribute('role', 'status');
    function show(page) {
      var runs = page?.rows;
      older.hidden = !page?.has_more;
      results.replaceChildren();
      var lastChange = source.value === 'pinballmap_ingest' && pinballmap?.last_change;
      if (!runs) {
        el('p', 'System activity unavailable.', results);
      } else if (!runs.length) {
        el('p', 'No runs match these filters in the last 30 days.', results);
      } else {
        var activity = table(['Started', 'Job / run ID', 'Severity', 'Result'], results);
        runs.forEach(function (run) {
          var row = el('tr', null, activity);
          el('td', date(run.started_at), row);
          var job = el('td', systemSourceName(run.job), row);
          el('small', run.id, el('div', null, job));
          el('td', run.severity, row);
          if (run.job === 'email_unassigned') {
            var unassigned = el('td', null, row);
            el('strong', run.subject || '(No subject)', unassigned);
            el('p', run.alias ? 'No route matched for ' + run.alias : 'No route matched.', unassigned);
            var inbound = el('a', 'Open inbound mail', unassigned);
            inbound.href = 'members.html?panel=operations&section=messaging&mail=inbound';
            return;
          }
          var result = run.status + (run.trigger ? ' (' + run.trigger + ')' : '');
          if (run.job === 'paypal_sync') {
            if (run.status === 'running' && Date.now() - Date.parse(run.started_at) >= 600000) result = 'Import timed out';
            if (run.status === 'succeeded') result += ' · ' + paypalCounts(run.paypal);
            if (run.status === 'failed') result += ' · ' + paypalFailure(run.paypal?.failure);
            if (run.finished_at) result += ' · ' + ((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000).toFixed(1) + ' s';
          }
          var detailedRun = source.value === 'pinballmap_ingest' &&
            (pinballmap?.runs.find(function (item) { return item.id === run.id; }) ||
              (lastChange?.id === run.id ? lastChange : null));
          if (detailedRun) {
            result = runOutcome(detailedRun) + (detailedRun.result.trigger === 'manual' ? ' (Manual: ' + detailedRun.actor + ')' : ' (Scheduled)');
            if (detailedRun.finished_at) {
              var seconds = Math.max(0, Math.round((new Date(detailedRun.finished_at) - new Date(detailedRun.started_at)) / 1000));
              el('p', seconds + ' seconds', row.children[0]);
            }
          } else if (run.job === 'pintips_import' && run.status === 'succeeded') result += ' | ' + pinTipsActivitySummary(run);
          else if (run.change_count === 0) result += ' · No changes';
          else if (run.change_count > 0) result += ' · ' + run.change_count + (run.job === 'pinballmap_ingest' ? ' records changed' : ' changed');
          if (run.outcome) result = emailOutcome(run);
          var details = el('td', result, row);
          if (detailedRun) {
            if (detailedRun.error) el('p', detailedRun.error, details);
            if (detailedRun.result.warning) el('p', detailedRun.result.warning, details);
            if (detailedRun.status === 'failed' && detailedRun.result.change_count) el('p', 'Some changes committed before failure.', details);
            changes(detailedRun, details);
          }
          if (run.pintips_counts) renderPinTipsRun(run, details);
          if (run.job === 'pinballmap_ingest' || run.job === 'pintips_import') importAuditLink(details, run.id);
          if (run.alias) el('p', run.alias + ' · ' + (run.subject || '(No subject)'), details);
        });
      }
      if (lastChange && !runs?.some(function (run) { return run.id === lastChange.id; })) {
        el('h5', 'Most recent changes: ' + date(lastChange.started_at), results);
        if (lastChange.status === 'failed') el('p', 'Some changes committed before failure.', results);
        changes(lastChange, results);
        importAuditLink(results, lastChange.id);
      }
    }
    show(systemLog);
    async function refreshPage(append) {
      var version = ++systemLogVersion;
      var previous = systemLog;
      var cursor = append ? previous.rows[previous.rows.length - 1] : null;
      older.disabled = true;
      pageStatus.textContent = append ? 'Loading older runs…' : 'Loading system activity…';
      if (!append) results.replaceChildren();
      var page = await loadSystemLog(cursor);
      if (version !== systemLogVersion) return;
      older.disabled = false;
      if (!page && append) {
        pageStatus.textContent = 'Older runs could not load. Try again.';
        return;
      }
      pageStatus.textContent = '';
      if (append) page.rows = previous.rows.concat(page.rows);
      systemLog = page;
      show(page);
    }
    older.addEventListener('click', function () { return refreshPage(true); });
    source.addEventListener('change', function () {
      systemLogSource = source.value;
      route();
      exclusions.hidden = Boolean(systemLogSource) || !jobs.length;
      return refreshPage(false);
    });
  }

  function renderSnapshotSource(parent) {
    if (!allowed || !window.SNHPublicData?.snapshotEnvironment?.()) return;
    var panel = el('section', null, parent);
    panel.className = 'operations-snapshot-source';
    el('h4', 'Public Games and Events read source', panel);
    var sourceStatus = el('p', 'Checking the public setting�', panel);
    sourceStatus.setAttribute('role', 'status');
    var controls = el('div', null, panel);
    controls.className = 'operations-snapshot-source-controls';
    var source = el('select', null, el('label', 'Preferred source', controls));
    el('option', 'Database first', source).value = 'database-first';
    el('option', 'Published JSON first', source).value = 'json-first';
    var currentSource = null;
    var saving = false;
    var save = button('Save read source', controls, async function () {
      if (saving || !currentSource || source.value === currentSource.mode) return;
      saving = true;
      save.disabled = source.disabled = refreshSource.disabled = true;
      sourceStatus.textContent = 'Publishing source preference�';
      try {
        var saved = await edge('snapshot_source_save', { mode: source.value, revision: currentSource.revision });
        sourceStatus.textContent = 'Saved. Waiting for confirmation through CloudFront�';
        for (var attempt = 0; attempt < 5; attempt++) {
          var observed = await window.SNHPublicData.readSourcePreference().catch(function () { return null; });
          if (observed && observed.revision === saved.preference.revision) {
            setSource(observed);
            return;
          }
          await new Promise(function (resolve) { setTimeout(resolve, 500); });
        }
        currentSource = null;
        sourceStatus.textContent = 'Saved, but the public URL has not confirmed the change. Check again.';
      } catch (error) {
        currentSource = null;
        sourceStatus.textContent = error.message + ' Check the public setting before retrying.';
      } finally {
        saving = false;
        syncControls();
      }
    });
    var refreshSource = button('Check public setting', controls, loadSource);
    save.unavailable = function () { return saving || !currentSource || source.value === currentSource.mode; };
    source.unavailable = function () { return saving || !currentSource; };
    refreshSource.unavailable = function () { return saving; };
    source.addEventListener('change', syncControls);

    function syncControls() {
      save.disabled = busy || save.unavailable();
      source.disabled = busy || source.unavailable();
      refreshSource.disabled = busy || refreshSource.unavailable();
    }
    function setSource(preference) {
      currentSource = preference;
      source.value = preference.mode;
      sourceStatus.textContent = 'Confirmed on the public URL. ' + source.selectedOptions[0].textContent + '.';
    }
    async function loadSource() {
      currentSource = null;
      syncControls();
      sourceStatus.textContent = 'Checking the public setting�';
      try { setSource(await window.SNHPublicData.readSourcePreference()); }
      catch { sourceStatus.textContent = 'The public setting is unavailable. Readers default to Database first.'; }
      syncControls();
    }
    void loadSource();
  }

  function websiteEnvironment() {
    var host = window.location?.hostname;
    if (host === 'staging.snhpinballclub.com') return 'Staging';
    if (host === 'snhpinballclub.com' || host === 'www.snhpinballclub.com') return 'Production';
    return null;
  }

  function initPublishingReceipts() {
    var panel = document.getElementById('publishing-receipts');
    if (!panel) return;
    var list = document.getElementById('publishing-receipt-list');
    panel.hidden = !allowed || !websiteEnvironment();
    list.replaceChildren();
    panel.ontoggle = function () {
      if (panel.open && !panel.hidden) void renderSnapshotReceipts(list);
      else list.replaceChildren();
    };
    if (panel.open) panel.ontoggle();
  }

  async function renderSnapshotReceipts(parent) {
    var environment = websiteEnvironment();
    if (!allowed || !environment) return;
    var section = el('section', null, parent);
    section.className = 'publication-receipts';
    el('h4', environment + ' · Confirmed publications', section);
    el('p', 'A receipt confirms the file was saved. Visitors may still see a cached copy. A check that finds no changes leaves the publication time unchanged.', section);
    var refresh = el('button', 'Refresh receipts', section);
    refresh.type = 'button';
    refresh.disabled = true;
    var message = el('p', 'Loading publication receipts…', section);
    message.setAttribute('role', 'status');
    var history = el('div', null, section);

    async function loadReceipts() {
      refresh.disabled = true;
      history.replaceChildren();
      message.textContent = 'Loading publication receipts…';
      try {
        var receipts = await rpc('snh_list_snapshot_publish_receipts');
        if (!allowed) return;
        if (!Array.isArray(receipts)) throw new Error('Invalid receipt list');
        if (!receipts.length) {
          message.textContent = 'No publication receipts recorded yet.';
          return;
        }
        message.textContent = 'Most recent receipts, up to 20 across both datasets.';
        ['games', 'events'].forEach(function (dataset) {
          var rows = receipts.filter(function (row) { return row.dataset === dataset; });
          var group = el('section', null, history);
          el('h5', dataset === 'games' ? 'Games' : 'Events', group);
          if (!rows.length) {
            el('p', 'No receipt in the recent history.', group);
            return;
          }
          rows.forEach(function (receipt, index) {
            var entry = el('details', null, group);
            var origin = receipt.origin === 'reconciliation' ? 'Reconciliation repair' : 'Queued edit';
            var count = receipt.changes.length;
            var summary = count ? count + (count === 1 ? ' change' : ' changes') : 'No record changes';
            el('summary', (index === 0 ? 'Latest · ' : '') + date(receipt.published_at) + ' · ' + origin + ' · ' + summary, entry);
            if (count) {
              var records = el('ul', null, entry);
              receipt.changes.forEach(function (record) {
                el('li', record.kind + ' · ' + record.title + ' (' + record.id + ')', records);
              });
            }
            if (receipt.revisions.length) el('p', 'Queue revisions processed · ' + receipt.revisions.length, entry);
            el('p', 'Receipt ' + receipt.id, entry);
            if (!receipt.s3_version) return;
            var version = 'S3 version ' + receipt.s3_version;
            if (environment === 'Staging') {
              var params = new URLSearchParams({ region: 'us-east-1', prefix: 'snapshots/' + dataset + '.json', versionId: receipt.s3_version });
              var link = el('a', version, entry);
              link.href = 'https://us-east-1.console.aws.amazon.com/s3/object/snhpc-staging-snapshots-049145893448-us-east-1?' + params.toString();
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
            } else el('p', version, entry);
          });
        });
      } catch (error) {
        history.replaceChildren();
        message.textContent = error.code === '42501' ? 'Only website administrators can view publication receipts.' : 'Publication receipts are unavailable. Try refreshing.';
      } finally {
        refresh.disabled = false;
      }
    }
    refresh.addEventListener('click', loadReceipts);
    await loadReceipts();
  }

  function render() {
    content.replaceChildren();
    tabs.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', b.dataset.section === current ? 'true' : 'false'); });
    document.getElementById('operations-audit').hidden = current !== 'audit';
    content.hidden = current === 'audit';
    if (current === 'audit') return;
    if (current === 'feature-flags') {
      renderSnapshotSource(content);
      if (featureFlags) featureFlags.render(content);
      return;
    }
    if (!snapshot) return;
    var sectionTitles = { 'ai-usage': 'AI Usage' };
    el('h3', sectionTitles[current] || current.charAt(0).toUpperCase() + current.slice(1), content);
    if (current === 'overview') {
      var healthArea = el('div', null, content);
      var cards = el('div', null, content); cards.className = 'operations-cards';
      if (featureFlags) featureFlags.renderHealth(cards, function () { void selectSection('feature-flags'); });
      var paypalCard = el('section', null, cards);
      el('h4', 'PayPal membership sync', paypalCard);
      paypalSummary(paypalCard);
      button('View PayPal jobs', paypalCard, function () { return selectSection('jobs'); });
      var integrationsCard = el('section', null, cards); el('h4', 'Integrations', integrationsCard);
      integrationsByAttention().forEach(function (provider) {
        var line = el('p', null, integrationsCard);
        el(provider.needsAttention ? 'strong' : 'span', provider.name + ': ' + health(provider.rows), line);
      });
      button('View integrations', integrationsCard, function () { selectSection('integrations'); });

      var jobsCard = el('section', null, cards); el('h4', 'Jobs', jobsCard);
      var jobIssues = snapshot.jobs.map(function (run) {
        return { job: run.job, outcome: runOutcome(run) };
      }).filter(function (run) {
        return ['Failed', 'Succeeded with warning', 'Completion unknown'].includes(run.outcome);
      });
      if (jobIssues.length) {
        var issues = el('ul', null, jobsCard);
        jobIssues.forEach(function (run) {
          el('li', systemSourceName(run.job) + ': ' + run.outcome, issues);
        });
      } else {
        el('p', snapshot.jobs.length ? 'No job issues in the latest runs.' : 'No job runs recorded yet.', jobsCard);
      }
      button('View jobs', jobsCard, function () { selectSection('jobs'); });

      var messagingCard = el('section', null, cards); el('h4', 'Messaging', messagingCard);
      var pending = snapshot.messages.pending || 0;
      var failed = snapshot.messages.failed || 0;
      el('p', pending + ' queued', messagingCard);
      if (configuration?.dispatcher?.mode === 'queue_test') {
        el('p', 'Delivery mode: queue_test. Queued email goes only to the configured staging test inbox.', messagingCard);
      }
      var notificationHealth = snapshot.notification_health;
      if (notificationHealth) {
        var queueIssues = [];
        if (notificationHealth.backlog_status === 'daily_limit') {
          queueIssues.push('Backlog: Daily sending allowance exhausted');
        } else if (notificationHealth.backlog_status === 'delayed') {
          queueIssues.push('Backlog: Delivery delayed. Oldest pending: ' + pendingAge(notificationHealth.oldest_pending_age_seconds));
        }
        if (notificationHealth.dispatcher_stale) queueIssues.push('Dispatcher stale: no successful run in the last 30 minutes');
        if (notificationHealth.expired_pending > 0) queueIssues.push(notificationHealth.expired_pending + ' queued past their delivery deadline');
        if (queueIssues.length) {
          var alerts = el('ul', null, messagingCard);
          queueIssues.forEach(function (issue) { el('li', issue, alerts); });
        } else if (!failed && notificationHealth.backlog_status === 'clear') {
          el('p', 'No active queue issues.', messagingCard);
        }
      } else {
        el('p', 'Notification queue health unavailable', messagingCard);
      }
      if (allowed && window.SNHWebsiteHealth && websiteEnvironment()) {
        var mailWarnings = (queueIssues || []).slice();
        if (failed) mailWarnings.push(failed + (failed === 1 ? ' failed message' : ' failed messages'));
        void window.SNHWebsiteHealth.render(healthArea, {
          environment: websiteEnvironment().toLowerCase(),
          jobs: { total: snapshot.jobs.length, issues: jobIssues.length },
          email: {
            issues: mailWarnings.join(' · '),
            clear: notificationHealth?.backlog_status === 'clear' && !!notificationHealth.last_successful_run_at,
            detail: pending + ' queued · Last dispatcher success ' + date(notificationHealth?.last_successful_run_at)
          },
          navigate: function (target) { void selectSection(target, target === 'messaging' ? '' : undefined); }
        });
      }
      if (failed) button(failed + (failed === 1 ? ' failed message' : ' failed messages'), messagingCard, function () {
        selectSection('messaging', 'failed');
      });
      else button('View messages', messagingCard, function () { selectSection('messaging', ''); });

      renderAiUsageSummary(cards);

      var publishingCard = el('section', null, cards); el('h4', 'Discord publishing', publishingCard);
      if(publishingDeliveries){var counts={pending:0,sending:0,failed:0,uncertain:0};publishingDeliveries.forEach(function(item){if(Object.prototype.hasOwnProperty.call(counts,item.status))counts[item.status]++;});el('p',counts.pending+' queued (includes scheduled) | '+counts.sending+' sending | '+counts.failed+' failed | '+counts.uncertain+' need a channel check',publishingCard);}
      else el('p','Discord queue unavailable. Check publishing access and deployment, then refresh.',publishingCard);
      el('p','Queue state only. Timer, delivery mode and webhook configuration are managed separately. Delivery attempts and results appear in Audit with automated activity enabled.',publishingCard);
      var publishingLink=el('a','Open Publishing',publishingCard);publishingLink.href='members.html?panel=publishing';

      var storeCard = el('section', null, cards); el('h4', 'Store management', storeCard);
      el('p', 'The Fourthwall store is managed separately. Products, orders, settings, and sales reports are in Fourthwall.', storeCard);
      var storefrontLink = el('a', 'Open storefront ↗', storeCard);
      storefrontLink.href = 'https://shop.snhpinballclub.com/';
      storefrontLink.target = '_blank'; storefrontLink.rel = 'noopener noreferrer';
      var fourthwallLinkParagraph = el('p', null, storeCard);
      var fourthwallLink = el('a', 'Manage store in Fourthwall ↗', fourthwallLinkParagraph);
      fourthwallLink.href = 'https://admin.fourthwall.com/';
      fourthwallLink.target = '_blank'; fourthwallLink.rel = 'noopener noreferrer';
      el('p', 'Store status is not monitored here.', storeCard);

      var analyticsCard = el('section', null, cards); el('h4', 'Website analytics', analyticsCard);
      el('p', 'Umami records page views on the public site and member portal in production. No Supabase member ID is sent; staging and preview traffic is excluded.', analyticsCard);
      if (!window.location || ['snhpinballclub.com', 'www.snhpinballclub.com'].indexOf(window.location.hostname.toLowerCase()) === -1) {
        el('p', 'Browser tracking controls are available on the production site only.', analyticsCard);
      } else {
        var analyticsEnabled = null;
        try { analyticsEnabled = !window.localStorage.getItem('umami.disabled'); }
        catch (error) { /* browser storage may be unavailable */ }
        if (analyticsEnabled === null) {
          el('p', 'Tracking stays off because this browser cannot store the preference.', analyticsCard);
        } else {
          el('p', 'This browser: tracking is ' + (analyticsEnabled ? 'on.' : 'off.'), analyticsCard);
          var analyticsToggleParagraph = el('p', null, analyticsCard);
          var analyticsToggle = el('a', analyticsEnabled ? 'Turn off tracking on this browser' : 'Turn on tracking on this browser', analyticsToggleParagraph);
          analyticsToggle.href = window.location.pathname + window.location.search + (analyticsEnabled ? '#umami-opt-out' : '#umami-opt-in');
        }
      }
      var analyticsDashboardParagraph = el('p', null, analyticsCard);
      var analyticsDashboard = el('a', 'Open Umami dashboard ↗', analyticsDashboardParagraph);
      analyticsDashboard.href = 'https://cloud.umami.is/';
      analyticsDashboard.target = '_blank';
      analyticsDashboard.rel = 'noopener noreferrer';
      el('p', 'Detailed reports are in Umami. We can add a small summary here later.', analyticsCard);

      var card = el('section', null, cards); el('h4', 'Supabase usage & errors', card);
      el('p', 'Review organization-wide utilization and inspect each project’s logs in Supabase.', card);
      var usageLink = el('a', 'Organization usage ↗', card);
      usageLink.href = 'https://supabase.com/dashboard/org/qmlpijvpdqpaceionmds/usage';
      usageLink.target = '_blank'; usageLink.rel = 'noopener noreferrer';
      var productionLinks = el('p', null, card);
      el('strong', 'Production: ', productionLinks);
      var productionProject = el('a', 'Project dashboard ↗', productionLinks);
      productionProject.href = 'https://supabase.com/dashboard/project/dawypferbucqanrkcdkj';
      productionProject.target = '_blank'; productionProject.rel = 'noopener noreferrer';
      el('span', ' · ', productionLinks);
      var productionLogs = el('a', 'Logs & errors ↗', productionLinks);
      productionLogs.href = 'https://supabase.com/dashboard/project/dawypferbucqanrkcdkj/logs/explorer';
      productionLogs.target = '_blank'; productionLogs.rel = 'noopener noreferrer';
      var stagingLinks = el('p', null, card);
      el('strong', 'Staging: ', stagingLinks);
      var stagingProject = el('a', 'Project dashboard ↗', stagingLinks);
      stagingProject.href = 'https://supabase.com/dashboard/project/eptbdrwmcwogxcjleudv';
      stagingProject.target = '_blank'; stagingProject.rel = 'noopener noreferrer';
      el('span', ' · ', stagingLinks);
      var stagingLogs = el('a', 'Logs & errors ↗', stagingLinks);
      stagingLogs.href = 'https://supabase.com/dashboard/project/eptbdrwmcwogxcjleudv/logs/explorer';
      stagingLogs.target = '_blank'; stagingLogs.rel = 'noopener noreferrer';

      var awsCard = el('section', null, cards); el('h4', 'AWS usage & costs', awsCard);
      [
        ['CloudFront distributions', 'https://console.aws.amazon.com/cloudfront/v4/home#/distributions'],
        ['CloudWatch alarms', 'https://console.aws.amazon.com/cloudwatch/home?region=us-east-1#alarmsV2:'],
        ['S3 buckets', 'https://s3.console.aws.amazon.com/s3/buckets?region=us-east-1'],
        ['Cost Explorer', 'https://console.aws.amazon.com/cost-management/home#/custom'],
        ['AWS Budgets', 'https://console.aws.amazon.com/billing/home#/budgets']
      ].forEach(function (entry) {
        var link = el('a', entry[0] + ' ↗', el('p', null, awsCard));
        link.href = entry[1];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      });

      var cacheCard = el('section', null, cards); el('h4', 'Cache', cacheCard);
      el('p', snapshot.cache.total + ' resources | ' + snapshot.cache.expired + ' expired | ' + snapshot.cache.cleanup_eligible + ' eligible for cleanup', cacheCard);
      button('View cache', cacheCard, function () { selectSection('cache'); });
      var activityCard = el('section', null, cards);
      activityCard.className = 'operations-system-activity';
      if (selectedEmailEvent) {
        var entry = el('section', null, activityCard);
        el('h4', 'Forward event', entry);
        el('p', date(selectedEmailEvent.started_at) + ' · ' + selectedEmailEvent.alias, entry);
        el('p', emailOutcome(selectedEmailEvent), entry);
        el('p', selectedEmailEvent.subject || '(No subject)', entry);
      }
      renderSystemActivity(activityCard);

      el('p', 'Health reflects the latest recorded requests, not continuous monitoring.', content);
    }
    if (current === 'ai-usage') {
      renderAiUsageSection(content);
    }
    if (current === 'integrations') {
      if (!configuration) el('p', 'Configuration status unavailable. Deploy the Operations service and refresh.', content);
      el('p', 'Pinside club profile is link-only in Public Presence.', content);
      var unresolved = snapshot.integrations.filter(isMonitoredIntegration).filter(hasUnresolvedError);
      var failedTests = unresolved.filter(function (row) { return row.resource_type === 'connection_test'; }).length;
      var failedRequests = unresolved.length - failedTests + Number(paypal?.failure === 'report');
      var summary = el('p', null, content);
      el(failedRequests ? 'strong' : 'span', failedRequests
        ? failedRequests + (failedRequests === 1 ? ' resource with an unresolved request error' : ' resources with unresolved request errors')
        : 'No unresolved request errors.', summary);
      if (failedTests) el('p', failedTests + (failedTests === 1 ? ' failed connection test' : ' failed connection tests'), content);

      var providers = integrationsByAttention();
      providers.push({key:'paypal', name:'PayPal Transaction Search', needsAttention:!['Healthy','Running'].includes(paypalHealth())});
      providers.sort(function (a,b) { return Number(b.needsAttention) - Number(a.needsAttention); }).forEach(function (provider) {
        var p = provider.key;
        var section = el('section', null, content); section.className = 'operations-provider';
        el('h4', provider.name + (provider.needsAttention ? ' - Needs attention' : ''), section);
        if (p === 'paypal') {
          paypalSummary(section);
          if (paypal) {
            el('p', paypal.endpoint ? 'Sync endpoint configured' : 'Sync endpoint missing', section);
            el('p', 'The last successful sync confirms API connectivity at that time. Reporting allows a three-hour delay.', section);
            button('View PayPal jobs', section, function () { return selectSection('jobs'); });
          }
          return;
        }
        var config = configuration && configuration.providers.find(function (x) { return x.provider === p; });
        if (p === 'pintips') {
          var credential = config?.configured;
          el('p', 'Worker scheduler credential: ' + (credential === true ? 'Present' : credential === false ? 'Missing' : 'Unknown'), section);
          el('p', 'This checks the worker secret. The scheduler runs separately. Manual refresh is in Games.', section);
          var exportStatus = provider.rows.find(function (row) { return row.resource_type === 'export'; });
          el('p', 'Last successful refresh: ' + date(exportStatus?.last_success_at), section);
          provider.rows.filter(hasUnresolvedError).forEach(function (row) {
            el('p', row.resource_type + ': ' + (row.last_error || 'Request failed') + ' | ' + date(row.last_error_at), section);
          });
          return;
        }
        el('p', 'Configuration: ' + (!config || config.configured === null ? 'Unknown / not connected' : config.configured ? 'Configured' : 'Not configured') + (provider.needsAttention ? '' : ' | ' + health(provider.rows)), section);
        if (config && config.note) el('p', config.note, section);
        if (p === 'pinballmap') {
          if (config) el('p','Worker scheduler credential: ' + (config.scheduler_configured ? 'Present' : 'Missing'),section);
          pinballmapSummary(section);
          button('View import runs', section, function () { return viewSystemHistory('pinballmap_ingest'); });
        }
        if (config && config.test_supported) button('Test Connection', section, function () { mutate(function () { return edge('test_matchplay'); }); });
        provider.rows.slice().sort(function (a, b) {
          return Number(hasUnresolvedError(b)) - Number(hasUnresolvedError(a));
        }).forEach(function (r) {
          var details = el('dl', null, section);
          var resource = r.resource_type === 'connection_test' ? 'Connection test' : r.resource_type;
          [['Resource',resource + (hasUnresolvedError(r) ? ' - Needs attention' : '')],['Last attempt',date(r.last_attempt_at)],['Last success',date(r.last_success_at)],
            ['Last error',date(r.last_error_at)],['Error summary',r.last_error || 'None'],['Latency',r.latency_ms == null ? 'Not recorded' : r.latency_ms + ' ms']]
            .forEach(function (pair) { el('dt',pair[0],details); el('dd',pair[1],details); });
        });
      });
    }
    if (current === 'cache') {
      el('p', 'Durations are in seconds (60 = 1 minute, 3600 = 1 hour). Changes apply to subsequent fetches; existing expiry times stay as recorded. Policies for future adapters are reserved until those adapters are connected.', content);
      el('p', 'The forced-refresh minimum prevents repeated refreshes after a recent successful fetch. Its default is 30 seconds.', content);
      var tbody = table(['Provider / resource', 'Default', 'Effective policy', 'Actions']);
      snapshot.policies.forEach(function (policy) {
        var row = el('tr', null, tbody);
        cell(row, (names[policy.provider] || policy.provider) + ' / ' + policy.policy.replace(/_/g,' '));
        if (policy.provider !== 'matchplay' || policy.policy === 'standings') el('small', 'Not used yet', row.children[0]);
        if (policy.policy === 'force_refresh_minimum' && policy.provider === 'matchplay') el('small', 'Used by forced refreshes; no refresh button is connected yet', row.children[0]);
        cell(row, duration(policy.default_seconds) + ' (' + policy.default_seconds + ' seconds)');
        var c = cell(row), input = el('input', null, c);
        input.type = 'number'; input.required = true; input.min = '1'; input.max = '604800'; input.step = '1'; input.value = policy.seconds;
        input.setAttribute('aria-label', policy.provider + ' ' + policy.policy + ' seconds');
        var readable = el('small', duration(policy.seconds), c);
        el('small', policy.overridden ? 'Database override' : 'Code default', c);
        var actions = cell(row);
        var save = button('Save', actions, function () {
          if (!input.reportValidity()) return;
          mutate(function () { return rpc('snh_operations_policy', { p_provider: policy.provider, p_policy: policy.policy, p_seconds: Number(input.value) }); });
        });
        var reset = button('Reset to Default', actions, function () {
          mutate(function () { return rpc('snh_operations_policy', { p_provider: policy.provider, p_policy: policy.policy, p_seconds: null }); }, 'Reset this policy to its code default?');
        });
        save.unavailable = function () { return Number(input.value) === policy.seconds || !input.checkValidity(); };
        reset.unavailable = function () { return !policy.overridden; };
        input.addEventListener('input', function () { readable.textContent = input.checkValidity() ? duration(Number(input.value)) : 'Enter a whole number from 1 to 604800'; setBusy(); });
      });
      el('p', snapshot.cache.cleanup_eligible + ' search resources expired more than seven days ago can be cleared. Event and result data is retained.', content);
      button('Clear expired search cache', content, function () {
        mutate(cleanup, 'Clear search cache that expired more than seven days ago?');
      }).id = 'operations-cache-cleanup';
    }
    if (current === 'messaging') {
      renderMessagingTabs();
      if (messagingView === 'inbound') { renderInbound(); setBusy(); return; }
      if (messagingView === 'templates') { renderTemplates(); setBusy(); return; }
      if (messagingView === 'forwarding') { renderCloudflareForwarding(content); setBusy(); return; }
      renderNotificationQueueDetails(content);
      var label = el('label', 'Status ', content), select = el('select', null, label);
      ['', 'pending','sending','sent','failed','canceled'].forEach(function (s) { var option = el('option', s || 'All statuses', select); option.value = s; });
      select.value = filter; select.addEventListener('change', async function () {
        filter = select.value; cursor = null; route(); await loadMessages(false);
      });
      el('p', 'Retries keep the original recipient, content, message ID, and delivery deadline. Messages past their delivery deadline or with a recorded delivery cannot be retried.', content);
      var dispatcherConfig = configuration && configuration.dispatcher;
      var pendingCount = Number(snapshot.messages.pending || 0);
      if (dispatcherConfig && dispatcherConfig.is_staging && pendingCount > 0) {
        button('Clear staging pending queue (' + pendingCount + ')', content, function () {
          mutate(async function () {
            var result = await edge('clear_staging_notification_queue');
            return { message: result.message || 'Staging pending messages canceled.' };
          }, 'Cancel all ' + pendingCount + ' pending staging notifications? They will remain in history as canceled and will not be sent.');
        });
      }
      var body = table(['Recipient / message', 'Status / attempts', 'Timestamps', 'Error / action']);
      messages.forEach(function (m) {
        var row = el('tr', null, body); var c = cell(row,m.recipient_email); el('p',m.kind + ': ' + m.subject,c);
        var preview = el('details',null,c); el('summary','Preview message',preview);
        var messageText = el('pre',m.body || '(No message body is available. Apply the queue preview migration.)',preview); messageText.setAttribute('style','white-space:pre-wrap;overflow-wrap:anywhere');
        cell(row,m.status + ' / ' + m.attempts);
        c = cell(row,'Created: ' + date(m.created_at)); el('p','Available: ' + date(m.available_at),c); el('p','Sent: ' + date(m.sent_at),c);
        c = cell(row,m.last_error || 'None');
        if (m.status === 'pending') {
          if (dispatcherConfig && dispatcherConfig.is_staging && dispatcherConfig.preview_email_configured) {
            button('Send preview to test inbox',c,function () {
              mutate(async function () {
                var result = await edge('send_notification_preview',{notificationId:m.id});
                return {message:result.message || 'Preview sent to the configured staging test inbox. The queued message remains pending.'};
              },'Send the actual queued message content to the configured shared staging test inbox? It may include member names or email addresses. The email will be marked [STAGING PREVIEW]; the queued message remains pending and its intended recipient will not receive it.');
            });
          }
          button('Cancel',c,function () { mutate(async function () { await rpc('snh_operations_cancel_notification',{p_id:m.id}); return {message:'Pending notification canceled.'}; },'Cancel this queued notification to ' + m.recipient_email + '? It will not be sent.'); });
        }
        if (m.status === 'failed' && Object.hasOwn(m, 'acknowledged_at')) {
          if (m.acknowledged_at) el('p', 'Acknowledged ' + date(m.acknowledged_at), c);
          else button('Acknowledge', c, function () {
            mutate(async function () {
              await rpc('snh_operations_acknowledge_notification', {p_id: m.id});
              return {message: 'Failure acknowledged and retained in Outbound history.'};
            });
          });
        }
        if (m.can_retry) button('Retry',c,function () { mutate(async function () { await rpc('snh_operations_retry',{p_id:m.id}); return {message:'Message queued for retry.'}; },'Queue this failed message for another delivery attempt?'); });
      });
      if (!messages.length) el('p','No messages match this status.',content);
      if (cursor) button('Load older messages',content,function () { loadMessages(true); });
    }
    if (current === 'jobs') {
      if (window.location?.hostname === 'staging.snhpinballclub.com') void renderSnapshotReceipts(content);
      el('p','Schedules are managed by the existing scheduler. Import history starts when tracking was enabled.',content);
      var jobs = [{key:'notification_dispatch',name:'Notification dispatcher'},{key:'cache_cleanup',name:'Cache cleanup'},{key:'pintips_import',name:'PinTips import'},{key:'opdb_reference_sync',name:'OPDB reference archive'},{key:'ipdb_reference_sync',name:'IPDB reference archive'},{key:'pinballmap_ingest',name:'Pinball Map ingest'},{key:'membership_snapshot',name:'Membership snapshots'}];
      jobs.unshift({key:'paypal_sync',name:'PayPal membership sync'}, {key:'dues_notices',name:'Dues digest and failure alerts'});
      snapshot.jobs.forEach(function (r) { if (!jobs.some(function (j) { return j.key === r.job; })) jobs.push({key:r.job,name:r.job}); });
      jobs.forEach(function (job) {
        var section = el('section',null,content); section.className='operations-provider'; el('h4',job.name,section);
        if (job.key==='paypal_sync') { paypalJobs(section); return; }
        if (job.key==='dues_notices') { paypalNotices(section); return; }
        if (job.key==='pinballmap_ingest') { pinballmapJobs(section); return; }
        if (job.key==='membership_snapshot') { membershipSnapshotJob(section); return; }
        var run = snapshot.jobs.find(function (j) { return j.job === job.key; });
        if (job.key === 'pintips_import') { pinTipsJob(section, run); return; }
        el('p',run ? run.status + ' | Started ' + date(run.started_at) + ' | Finished ' + date(run.finished_at) : 'No recorded run',section);
        if (run) {
          if (job.key === 'cache_cleanup') el('p', run.status === 'succeeded' ? 'Removed ' + (run.result.removed || 0) + ' cache entries.' : 'No completed cleanup.', section);
          else if (job.key === 'notification_dispatch') {
            var result = run.result || {};
            el('p', result.mode === 'preview' ? 'Preview only. No messages sent.' : result.mode === 'test' ? (result.sent ? 'Synthetic test sent to the configured test inbox. Queue unchanged.' : 'Synthetic test was not sent.') : result.mode === 'live' ? (result.sent || 0) + ' sent, ' + (result.failed || 0) + ' failed, ' + (result.canceled || 0) + ' canceled.' + (result.limited ? ' Rolling 24-hour limit reached.' : '') : 'No delivery result recorded.', section);
            if (result.budget) {
              var budget = result.budget;
              el('p', 'Live-send allowance: ' + budget.remaining + ' of ' + budget.rolling_limit + ' messages remain in the rolling 24-hour window (' + budget.sent_last_24h + ' sent, ' + budget.in_flight + ' in flight).', section);
              if (result.mode === 'preview') el('p', 'Queue: ' + budget.eligible_pending + ' eligible now, ' + budget.waiting_pending + ' waiting, ' + budget.expired_pending + ' expired.', section);
            }
            if (result.mode === 'preview') {
              var preview = result.preview;
              if (preview) {
                el('p', 'Next pending message: ' + (preview.kind || 'notification') + (preview.subject ? ' — ' + preview.subject : ''), section);
                var eligibility = preview.live_eligible === true ? 'Within the 24-hour live-delivery window.'
                  : preview.live_eligible === false ? 'Older than 24 hours; live dispatch will expire it.'
                  : 'Live-delivery eligibility could not be determined.';
                el('p', 'Queued: ' + date(preview.created_at) + ' | ' + eligibility, section);
              } else if (run.status === 'succeeded') el('p', 'No pending message to preview.', section);
            }
          } else if (job.key === 'opdb_reference_sync' && run.status === 'succeeded') {
            el('p', (run.result.entry_count || 0) + ' OPDB entries; ' + (run.result.ipdb_mapping_count || 0) + ' IPDB mappings; ' + (run.result.byte_size || 0).toLocaleString() + ' archive bytes.', section);
            if (run.result.content_sha256) el('p', 'SHA-256: ' + run.result.content_sha256, section);
          } else if (job.key === 'ipdb_reference_sync' && run.status === 'succeeded') {
            var refreshDate = run.result.source_refreshed_at ? date(run.result.source_refreshed_at) : 'Not recorded';
            el('p', run.result.unchanged
              ? (run.result.entry_count || 0) + ' IPDB entries; export unchanged; ' + (run.result.byte_size || 0).toLocaleString() + ' bytes checked.'
              : (run.result.entry_count || 0) + ' IPDB entries imported; ' + (run.result.byte_size || 0).toLocaleString() + ' archive bytes.', section);
            el('p', 'IPDB data refreshed: ' + refreshDate + ' | Last check: ' + date(run.result.checked_at || run.result.fetched_at || run.finished_at), section);
            if (run.result.content_sha256) el('p', 'SHA-256: ' + run.result.content_sha256, section);
          } else if (job.key === 'ipdb_reference_sync' && run.status === 'failed' && run.result.source_refreshed_at) {
            el('p', (run.result.entry_count || 0) + ' IPDB entries remain available from the last successful archive.', section);
            el('p', 'Last indexed IPDB data refresh: ' + date(run.result.source_refreshed_at) + '. The latest update check failed; the active archive was kept.', section);
          } if (run.error) el('p',run.error,section);
          if (run.status==='running') el('p','Completion has not been recorded. The worker may still be running or may have stopped.',section); }
        if (job.key==='opdb_reference_sync') {
          var opdb = configuration && configuration.providers && configuration.providers.find(function (p) { return p.provider === 'opdb'; });
          if (opdb && opdb.configured) button('Run Now',section,function () {
            mutate(function () { return edge('run_opdb_reference_sync'); },'Download, validate, and archive the current OPDB V2 export? The current good archive stays active if this run fails.');
          });
          else el('p','Manual refresh is unavailable until the OPDB scheduler secret is configured.',section);
        }
        if (job.key==='ipdb_reference_sync') {
          var ipdb = configuration && configuration.providers && configuration.providers.find(function (p) { return p.provider === 'ipdb'; });
          if (ipdb && ipdb.configured) button('Check for updates',section,function () {
            mutate(function () { return edge('run_ipdb_reference_sync'); },'Check the IPDB export for changes. The file is downloaded only when its ETag changes, and the current good archive stays active if the update fails.');
          });
          else el('p','Manual check is unavailable until the IPDB scheduler secret is configured.',section);
        }
        if (job.key === 'cache_cleanup') button('Open cache cleanup', section, async function () {
          await selectSection('cache');
          document.getElementById('operations-cache-cleanup')?.focus();
        });
        if (job.key==='notification_dispatch') {
          var dispatcher = configuration && configuration.dispatcher;
          el('p','Delivery mode: ' + (dispatcher ? dispatcher.mode : 'Unknown'),section);
          var batchLimit = snapshot.notification_health?.per_run_limit ?? dispatcher?.live_per_run_limit;
          var rollingLimit = snapshot.notification_health?.rolling_limit ?? dispatcher?.live_rolling_24h_limit;
          var limitsKnown = batchLimit != null && rollingLimit != null;
          if (limitsKnown) el('p','Queued delivery limits: ' + batchLimit + ' per run and ' + rollingLimit + ' per rolling 24 hours.',section);
          if (dispatcher && dispatcher.configured) {
            var dispatchLabel = dispatcher.mode === 'test' ? 'Send test email' : dispatcher.mode === 'preview' ? 'Preview queue'
              : dispatcher.mode === 'queue_test' ? 'Run queue test' : 'Run live dispatch';
            var dispatchPrompt = dispatcher.mode === 'test'
              ? 'Send a synthetic test email to the configured test inbox? It will not read or change the queue; each run sends another test copy.'
              : dispatcher.mode === 'live'
                ? 'Run live dispatch? Queued messages can be sent to actual recipients.' + (limitsKnown ? ' Limits are ' + batchLimit + ' per run and ' + rollingLimit + ' per rolling 24 hours.' : '')
                : dispatcher.mode === 'queue_test'
                  ? 'Process eligible staging notifications? This updates the queue and sends email only to the configured test inbox.'
                  : 'Preview the oldest pending notification? No email will be sent.';
            button(dispatchLabel,section,function () {
              mutate(function () { return edge('dispatch'); },dispatchPrompt);
            });
          } else el('p','Manual dispatch is unavailable until the Operations service and dispatcher are configured.',section);
        }
      });
    }
    setBusy();
  }
  function renderMessagingTabs() {
    var views = el('div', null, content);
    views.className = 'operations-messaging-views';
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', 'Messaging views');
    Object.entries({ outbound: 'Outbound', inbound: 'Inbound', templates: 'Templates', forwarding: 'Cloudflare Forwarding' }).forEach(function ([view, label]) {
      var tab = button(label, views, function () {
        if (busy) return;
        messagingView = view;
        return selectSection('messaging');
      });
      tab.setAttribute('aria-pressed', String(view === messagingView));
    });
  }
  var inboundStale = false;
  function renderInbound() {
    el('h4', 'Inbound email', content);
    var inboxLink = el('a', 'Open Club Inbox', el('p', null, content));
    inboxLink.href = '?panel=inbox';
    if (canSendInboundSample) {
      var controls = el('div', null, content);
      controls.className = 'operations-inbound-sample';
      var label = el('label', 'Sample email', controls);
      var sample = el('select', null, label);
      Object.entries({ message: 'Regular message', reply: 'Reply', auto_reply: 'Automatic reply', bounce: 'Bounce notice', suspected_spam: 'Suspected spam', unassigned: 'Unassigned' })
        .forEach(function (entry) { el('option', entry[1], sample).value = entry[0]; });
      button('Send synthetic email', controls, function () {
        mutate(async function () {
          await edge('inbound_send_sample', { kind: sample.value });
          inboundAttention = false;
          return { message: 'Sample received. The scheduled worker classifies it within five minutes.' };
        });
      });
    }
    el('p', inboundCount == null ? 'Attention unavailable' : inboundCount +
      (inboundCount === 1 ? ' needs attention' : ' need attention'), content);
    if (inboundStale) el('p', 'Mailbox sync incomplete. Attention and unread counts may be out of date.', content);
    button(inboundAttention ? 'Show all mail' : 'Show needs attention', content, function () {
      inboundAttention = !inboundAttention;
      loadInbound(false);
    });
    var body = table(['Received / inbox', 'Sender / subject', 'Status', 'Review']);
    var labels = { pending: 'Awaiting classification', message: 'Message', reply: 'Reply', auto_reply: 'Automatic reply', bounce: 'Bounce notice', suspected_spam: 'Suspected spam', unknown: 'Unclassified' };
    inboundRows.forEach(function (mail) {
      var row = el('tr', null, body);
      var history = mail.history;
      var info = history && window.SNHClubInbox.threadSummary(mail);
      var inbox = cell(row, date(history ? history[history.length - 1].received_at : mail.received_at));
      var recipients = history ? [mail.address] : mail.recipients;
      recipients.forEach(function (recipient) {
        var address = recipient.toLowerCase().trim();
        if (inboxes.indexOf(address) === -1) { el('div', recipient, inbox); return; }
        if (history) {
          el('div', address.split('@')[0], inbox);
          window.SNHClubInbox.openMailbox(inbox, address);
          return;
        }
        var link = el('a', 'Open ' + address.split('@')[0] + ' inbox', el('div', null, inbox));
        link.href = 'https://resend.com/inboxes/' + address;
        link.target = '_blank'; link.rel = 'noopener noreferrer';
      });
      var summary = cell(row, info ? info.correspondent : mail.sender);
      el('div', info ? info.subject : mail.subject || '(No subject)', summary);
      if (history) {
        cell(row, info.status);
        window.SNHClubInbox.renderHistory(el('details', null, cell(row, '')), mail, previewInbound);
        return;
      }
      cell(row, labels[mail.classification]);
      var review = cell(row, mail.forwarded_at ? 'Forwarded' : mail.reviewed_at ? 'Reviewed ' + date(mail.reviewed_at) : '');
      button('Preview', review, function () { previewInbound(mail); }).className = 'mail-preview-link';
      if (!mail.reviewed_at && !mail.forwarded_at) button('Mark reviewed', review, function () {
        mutate(async function () {
          await edge('inbound_review', { id: mail.id });
          return { message: 'Message marked reviewed.' };
        });
      });
    });
    if (!inboundRows.length && inboundCount != null) el('p', inboundStale ? 'No confirmed mail in this view.' : inboundAttention ? 'No inbound mail needs attention.' : 'No inbound mail recorded.', content);
    if (inboundCursor) button('Load older mail', content, function () { loadInbound(true); });
  }
  async function previewInbound(mail) {
    var dialog = el('dialog', null, document.body);
    var heading = el('h4', mail.subject || '(No subject)', dialog);
    heading.id = 'inbound-preview-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    el('p', 'From ' + mail.sender, dialog);
    el('p', 'To ' + mail.recipients.join(', '), dialog);
    el('p', date(mail.received_at), dialog);
    var preview = el('pre', 'Loading preview...', dialog);
    preview.style.whiteSpace = 'pre-wrap';
    preview.style.overflowWrap = 'anywhere';
    preview.setAttribute('aria-live', 'polite');
    button('Close', dialog, function () { dialog.close(); });
    dialog.addEventListener('close', function () { dialog.remove(); });
    dialog.showModal();
    try {
      var result = await edge('inbound_preview', { id: mail.id, previewRef: mail.previewRef, threads: true });
      preview.textContent = result.text || 'No plain-text preview is available.';
    } catch (error) { preview.textContent = error.message; }
  }
  async function fetchInbound(append) {
    var cursor = append && inboundCursor;
    var page = await edge('inbound_list', {
      threads: true, sentMail: true, attention: inboundAttention, before: cursor ? cursor.cursorTime || cursor.id : null,
      beforeAddress: cursor ? cursor.cursorKey || cursor.address || '' : ''
    });
    inboundStale = !!page.mailboxes && page.mailboxes.some(function (box) { return box.stale; });
    inboundRows = append ? inboundRows.concat(page.rows) : page.rows;
    inboundCursor = page.more ? page.rows[page.rows.length - 1] : null;
    inboundCount = page.attention;
    canSendInboundSample = page.canSendSample === true || page.canRunFixtures === true;
  }
  async function loadInbound(append) {
    if (busy) return;
    busy = true; setBusy();
    try { await fetchInbound(append); status.textContent = 'Inbound mail refreshed.'; }
    catch (error) {
      if (!append) { inboundRows = []; inboundCursor = null; inboundCount = null; inboundStale = false; }
      status.textContent = error.message;
    }
    finally { render(); busy = false; setBusy(); }
  }
  async function fetchMessages(append) {
    var rows = await rpc('snh_operations_messages',{p_status:filter || null,p_before:append && cursor ? cursor.created_at : null,p_before_id:append && cursor ? cursor.id : null});
    messages = append ? messages.concat(rows) : rows;
    cursor = rows.length === 50 ? rows[rows.length-1] : null;
  }
  async function loadMessages(append) {
    if (busy) return; busy=true; setBusy();
    try { await fetchMessages(append); render(); status.textContent='Messages refreshed.'; }
    catch (error) {
      if (!append) { messages = []; cursor = null; render(); }
      status.textContent=error.message;
    }
    finally { busy=false; setBusy(); }
  }
  async function loadTemplates() {
    busy = true; setBusy();
    try {
      await loadTemplateTesterConfiguration();
      render();
      status.textContent = templateTesterConfiguration ? 'Email templates refreshed.' : 'Email templates could not load.';
    } finally { busy = false; setBusy(); }
  }
  async function refresh() {
    if (current === 'audit') { render(); await window.SNHMemberAuditPanel.load(false); return; }
    if (current === 'feature-flags') {
      render();
      if (featureFlags) await featureFlags.load(true);
      return;
    }
    if (current === 'overview' && featureFlags) void featureFlags.load(true);
    snapshot = await rpc('snh_operations_snapshot');
    if (['overview','jobs','integrations'].includes(current)) {
      try { paypal = await rpc('snh_operations_paypal'); } catch { paypal = null; }
    }
    var pinTipsRun = snapshot.jobs.find(function (run) { return run.job === 'pintips_import'; });
    pinTipsLastSuccess = undefined;
    if (pinTipsRun && pinTipsRun.status !== 'succeeded') {
      try { pinTipsLastSuccess = await rpc('snh_operations_pintips_last_success'); }
      catch { /* The latest attempt is still available. */ }
    }
    if (current === 'overview') {
      var eventId = new URLSearchParams(window.location?.search).get('forward');
      selectedEmailEvent = null;
      if (eventId && /^[0-9a-f-]{36}$/i.test(eventId)) {
        try { selectedEmailEvent = await rpc('snh_operations_email_event', { p_id: eventId }); } catch { /* expired or unavailable */ }
      }
      var version = ++systemLogVersion;
      var page = await loadSystemLog();
      if (version === systemLogVersion) systemLog = page;
    }
    try { aiUsage = await rpc('snh_ai_usage_snapshot'); } catch { aiUsage = null; }
    try {var deliveries=await rpc('snh_publishing_discord_status');publishingDeliveries=Array.isArray(deliveries)?deliveries:null;} catch {publishingDeliveries=null;}
    try { pinballmap = await rpc('snh_operations_pinballmap'); pinballmapError=''; }
    catch { pinballmap=null; pinballmapError='Pinball Map import information could not load. Check access and deployment, then refresh.'; }
    try { configuration = await edge('configuration'); } catch { configuration=null; }
    if (current === 'messaging' && messagingView === 'inbound') await fetchInbound(false);
    else if (current === 'messaging' && messagingView === 'templates') await loadTemplateTesterConfiguration();
    else if (current === 'messaging' && messagingView === 'outbound') await fetchMessages(false);
    render();
  }
  async function load() {
    if (!allowed || busy) return; route(); busy=true; setBusy(); status.textContent='Loading Operations...';
    try {
      await refresh();
      status.textContent = current === 'feature-flags' ? '' :
        'Updated ' + new Date().toLocaleTimeString() + (configuration ? '' : '. Configuration service unavailable.');
    }
    catch (error) { snapshot=null; content.replaceChildren(); status.textContent='Operations could not load: ' + (error.message || 'Check your administrator access and deployment.'); }
    finally { busy=false; setBusy(); }
  }
  var routingTimer, routingGeneration = 0;
  function monitorRouting() {
    var warning = document.getElementById('routing-warning');
    if (!warning) return;
    var generation = ++routingGeneration;
    if (routingTimer) window.clearTimeout(routingTimer);
    warning.hidden = true;
    // Staging simulates forwarding and has no Cloudflare sync.
    if (!allowed || websiteEnvironment() !== 'Production') return;
    var message = document.getElementById('routing-warning-message');
    async function check() {
      var text = '';
      try {
        var health = await rpc('snh_route_health');
        if (!health?.total || health.stale) {
          text = 'Some routes have no recent verification. Check the scheduled sync before relying on forwarding.';
        }
        if (health?.problems) {
          text += (text ? ' ' : '') + health.problems +
            (health.problems === 1 ? ' route has' : ' routes have') +
            ' failed repeated checks for at least 20 minutes.';
        }
      } catch (error) {
        text = 'Routing status is unavailable. Check the scheduled sync.';
      }
      if (!allowed || generation !== routingGeneration) return;
      if (message.textContent !== text) message.textContent = text;
      warning.hidden = !text;
      routingTimer = window.setTimeout(check, 10 * 60 * 1000);
    }
    void check();
  }

  function init(roles) {
    allowed=roles.indexOf('club_admin')!==-1;
    monitorRouting();
    initPublishingReceipts();
    if (initialized || !allowed) return;
    root=document.getElementById('member-panel-operations'); if (!root) return;
    if (window.SNHMemberRoutes) current = window.SNHMemberRoutes.read().operationsSection || 'overview';
    if (window.location) { var candidate = new URLSearchParams(window.location.search).get('messageStatus'); if (['pending','sending','sent','failed','canceled'].indexOf(candidate) !== -1) filter=candidate; }
    if (window.location) {
      var params = new URLSearchParams(window.location.search);
      var activitySource = params.get('activitySource');
      if (current === 'overview' && /^[a-z][a-z0-9_]{0,63}$/.test(activitySource || '')) {
        systemLogSource = activitySource;
        systemLogExpanded = true;
      }
      var view = params.get('mail');
      if (['inbound', 'templates', 'forwarding'].includes(view)) messagingView = view;
    }
    initialized=true; content=document.getElementById('operations-content'); status=document.getElementById('operations-status');
    tabs=document.getElementById('operations-sections');
    if (window.SNHMemberFeatureFlagsPanel) {
      featureFlags = window.SNHMemberFeatureFlagsPanel.create(rpc, function (key) { void selectSection('audit', undefined, key); });
    }
    ['overview','integrations','ai-usage','cache','messaging','jobs','feature-flags','audit'].forEach(function (section) {
      var label = section === 'audit' ? 'Audit log' : section === 'ai-usage' ? 'AI Usage' : section === 'feature-flags' ? 'Feature Flags' : section.charAt(0).toUpperCase()+section.slice(1);
      var b=button(label,tabs,async function () {
        await selectSection(section);
      }); b.dataset.section=section; b.setAttribute('aria-controls','operations-content');
    });
    button('Refresh',document.getElementById('operations-refresh'),load);
  }
  window.SNHMemberOperationsPanel={init:init,load:load};
})();
