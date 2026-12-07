(function () {
  var zone = 'America/New_York';
  var calendar = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  var projectNames = {
    'eptbdrwmcwogxcjleudv.supabase.co': 'Staging',
    'dawypferbucqanrkcdkj.supabase.co': 'Production'
  };

  function today() {
    var parts = Object.fromEntries(calendar.formatToParts(new Date()).map(function (part) { return [part.type, part.value]; }));
    return parts.year + '-' + parts.month + '-' + parts.day;
  }

  function environment(url) {
    try {
      var host = new URL(url).hostname;
      return Object.hasOwn(projectNames, host) ? projectNames[host] : host || 'Unknown environment';
    } catch (_) { return 'Unknown environment'; }
  }

  function counts(flags, date) {
    var active = flags.filter(function (flag) { return !flag.retired_at; });
    var enabled = active.filter(function (flag) { return flag.enabled; }).length;
    return {
      active: active.length, enabled: enabled, disabled: active.length - enabled,
      due: active.filter(function (flag) { return flag.review_on <= date; }).length,
      overdue: active.filter(function (flag) { return flag.review_on < date; }).length
    };
  }

  function filtered(flags, filters, date) {
    var query = filters.query.trim().toLowerCase();
    return flags.filter(function (flag) {
      if (query && !flag.key.toLowerCase().includes(query) && !flag.name.toLowerCase().includes(query)) return false;
      if (filters.category && flag.category !== filters.category) return false;
      if (filters.runtime && (flag.retired_at || flag.enabled !== (filters.runtime === 'enabled'))) return false;
      if (filters.lifecycle === 'retired') return Boolean(flag.retired_at);
      if (filters.lifecycle === 'active') return !flag.retired_at;
      if (filters.lifecycle === 'due') return !flag.retired_at && flag.review_on <= date;
      return true;
    });
  }

  function make(tag, text, parent) {
    var node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }

  function button(text, parent, action) {
    var node = make('button', text, parent);
    node.type = 'button';
    node.className = 'btn btn-secondary';
    node.addEventListener('click', action);
    return node;
  }

  function stateLabel(enabled) { return enabled ? 'Enabled' : 'Disabled'; }

  function create(rpc, openAudit) {
    var env = environment(window.SNH_CONFIG && window.SNH_CONFIG.supabaseUrl);
    var flags = [], status = 'idle', request, view, health, announcement = '';
    var filters = { query: '', category: '', runtime: '', lifecycle: 'active' };

    function statusText() {
      if (status === 'unauthorized') return 'Website Administrator access is required.';
      if (status === 'unavailable') return 'Feature flag registry unavailable.';
      return 'Loading feature flags…';
    }

    function summary(parent, overview) {
      if (status !== 'ready') {
        make('p', statusText(), parent);
        return;
      }
      var totals = counts(flags, today());
      make('p', totals.active + ' active · ' + totals.enabled + ' enabled · ' + totals.disabled + ' disabled', parent);
      var reviews = overview ? totals.overdue : totals.due;
      make('p', reviews + (overview ? ' overdue' : ' due') + (reviews === 1 ? ' review' : ' reviews'), parent);
    }

    function drawHealth() {
      if (!health || !health.isConnected) return;
      health.replaceChildren();
      summary(health, true);
    }

    function update() {
      drawHealth();
      if (view && view.results.isConnected) drawResults();
    }

    function load(force) {
      if (request) return request;
      if (!force && status !== 'idle') return Promise.resolve();
      status = 'loading';
      update();
      request = (async function () {
        try {
          var data = await rpc('snh_list_feature_flags');
          if (!Array.isArray(data)) throw new Error('Invalid feature flag response');
          flags = data;
          status = 'ready';
        } catch (error) {
          flags = [];
          status = error && (error.code === '42501' || error.status === 401 || error.status === 403)
            ? 'unauthorized' : 'unavailable';
        } finally {
          request = null;
          update();
        }
      })();
      return request;
    }

    function drawResults() {
      var current = view;
      current.summary.replaceChildren();
      current.results.replaceChildren();
      current.feedback.textContent = announcement;
      current.controls.hidden = status !== 'ready' || flags.length === 0;
      summary(current.summary, false);
      if (status !== 'ready') {
        if (status !== 'loading') button('Retry', current.results, function () { void load(true); });
        return;
      }
      if (!flags.length) {
        make('p', 'No flags are registered in ' + env + '. Flags are added through version-controlled development changes.', current.results);
        return;
      }
      var date = today();
      var matches = filtered(flags, filters, date);
      if (!matches.length) make('p', 'No flags match these filters.', current.results);
      matches.forEach(function (flag) {
        var card = make('section', null, current.results);
        card.className = 'operations-provider';
        make('h4', flag.name, card);
        make('code', flag.key, card);
        make('p', flag.description, card);
        var details = make('dl', null, card);
        var review = flag.review_on + (!flag.retired_at && flag.review_on <= date ? ' (Review due)' : '');
        var lastChange = flag.updated_at && new Date(flag.updated_at).toLocaleString('en-US', { timeZone: zone, timeZoneName: 'short' });
        [
          ['Current state', flag.retired_at ? 'Retired (last value ' + stateLabel(flag.enabled).toLowerCase() + ')' : stateLabel(flag.enabled)],
          ['Registered default', stateLabel(flag.default_enabled)],
          ['Category', flag.category === 'release' ? 'Release' : 'Operational'],
          ['Owner', flag.owner],
          ['Review date', review],
          ['Last modified', lastChange || 'Unrecorded'],
          ['Modified by', flag.updated_by_label || flag.updated_by || 'Unrecorded']
        ].concat(flag.tracking_reference ? [['Tracking reference', flag.tracking_reference]] : [])
          .forEach(function (item) { make('dt', item[0], details); make('dd', item[1], details); });
        var actions = make('div', null, card);
        actions.className = 'feature-flag-actions';
        if (!flag.retired_at) {
          button(flag.enabled ? 'Disable' : 'Enable', actions, function () { edit(flag, false); });
          button('Record review', actions, function () { edit(flag, true); });
        }
        button('View audit history', actions, function () { openAudit(flag.key); });
      });
    }

    function edit(flag, review) {
      var dialog = make('dialog', null, view.results);
      dialog.className = 'operations-provider feature-flag-dialog';
      var form = make('form', null, dialog);
      var title = make('h4', review ? 'Record feature flag review' : (flag.enabled ? 'Disable feature flag' : 'Enable feature flag'), form);
      title.id = 'feature-flag-confirm-title';
      dialog.setAttribute('aria-labelledby', title.id);
      make('p', env + ' · ' + flag.name + ' (' + flag.key + ')', form);
      make('p', review ? 'Current review date ' + flag.review_on : stateLabel(flag.enabled) + ' → ' + stateLabel(!flag.enabled), form);
      var nextDate;
      if (review) {
        nextDate = make('input', null, make('label', 'Next review date', form));
        nextDate.type = 'date';
        nextDate.required = true;
        var tomorrow = new Date(today() + 'T00:00:00Z');
        tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
        nextDate.min = tomorrow.toISOString().slice(0, 10);
      }
      var reason = make('textarea', null, make('label', review ? 'Why is this flag being retained?' : 'Reason for change', form));
      reason.required = true;
      reason.maxLength = 500;
      reason.rows = 3;
      reason.addEventListener('input', function () { reason.setCustomValidity(''); });
      var feedback = make('p', null, form);
      feedback.setAttribute('role', 'status');
      var actions = make('div', null, form);
      actions.className = 'feature-flag-actions';
      var cancel = button('Cancel', actions, function () { dialog.close(); });
      var save = make('button', review ? 'Save review' : 'Confirm change', actions);
      save.type = 'submit';
      save.className = 'btn btn-primary';
      dialog.addEventListener('close', function () { dialog.remove(); });
      dialog.addEventListener('cancel', function (event) { if (save.disabled) event.preventDefault(); });

      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (save.disabled) return;
        var trimmed = reason.value.trim();
        if (!trimmed) {
          reason.setCustomValidity('Enter a reason.');
          reason.reportValidity();
          return;
        }
        save.disabled = cancel.disabled = true;
        feedback.textContent = 'Saving…';
        try {
          var args = { p_key: flag.key, p_expected_updated_at: flag.updated_at, p_reason: trimmed };
          if (review) args.p_review_on = nextDate.value;
          else args.p_enabled = !flag.enabled;
          var result = await rpc(review ? 'snh_review_feature_flag' : 'snh_set_feature_flag', args);
          if (!result || result.key !== flag.key) throw new Error('Invalid save response');
          dialog.close();
          announcement = review ? 'Review recorded.' : 'Flag ' + stateLabel(result.enabled).toLowerCase() + '.';
          await load(true);
          if (view && view.feedback.isConnected) view.feedback.focus();
        } catch (error) {
          var unauthorized = error && (error.code === '42501' || error.status === 401 || error.status === 403);
          if (unauthorized || (error && (error.code === 'P0001' || error.code === 'P0002'))) {
            dialog.close();
            announcement = unauthorized ? 'Your administrator access could not be verified.'
              : 'This flag changed. Check the refreshed record before deciding again.';
            await load(true);
            if (view && view.feedback.isConnected) view.feedback.focus();
          } else {
            feedback.textContent = error && error.code === '22023'
              ? 'Check the reason and review date and try again.'
              : 'The change could not be confirmed. Close this dialog and refresh to check the current state.';
          }
        } finally { save.disabled = cancel.disabled = false; }
      });
      dialog.showModal();
    }

    function render(parent) {
      make('h3', 'Feature Flags', parent);
      make('p', env + ' environment', parent);
      var feedback = make('p', null, parent);
      feedback.setAttribute('role', 'status');
      feedback.tabIndex = -1;
      var totals = make('div', null, parent);
      totals.setAttribute('aria-live', 'polite');
      var controls = make('div', null, parent);
      controls.className = 'feature-flag-filters';
      var search = make('input', null, make('label', 'Search name or key', controls));
      search.type = 'search';
      search.value = filters.query;
      search.addEventListener('input', function () { filters.query = search.value; drawResults(); });
      [
        ['Category', 'category', [['', 'All categories'], ['release', 'Release'], ['operational', 'Operational']]],
        ['Runtime', 'runtime', [['', 'Any value'], ['enabled', 'Enabled'], ['disabled', 'Disabled']]],
        ['Lifecycle', 'lifecycle', [['active', 'Active'], ['due', 'Review due'], ['retired', 'Retired'], ['', 'All flags']]]
      ].forEach(function (field) {
        var select = make('select', null, make('label', field[0], controls));
        field[2].forEach(function (option) { make('option', option[1], select).value = option[0]; });
        select.value = filters[field[1]];
        select.addEventListener('change', function () { filters[field[1]] = select.value; drawResults(); });
      });
      view = { results: make('div', null, parent), summary: totals, controls: controls, feedback: feedback };
      drawResults();
      void load(false);
    }

    function renderHealth(parent, open) {
      var card = make('section', null, parent);
      make('h4', 'Feature Flag Health', card);
      health = make('div', null, card);
      health.setAttribute('aria-live', 'polite');
      button('View feature flags', card, open);
      drawHealth();
      void load(false);
    }

    return { render: render, renderHealth: renderHealth, load: load };
  }

  window.SNHMemberFeatureFlagsPanel = { create: create, counts: counts, filtered: filtered, environment: environment };
})();
