/* On-demand administrator checks. No credentials or private data leave the site. */
(function (root) {
  'use strict';
  const workflows = {
    staging: 'publish-staging-snapshots.yml',
    production: 'reconcile-production-snapshots.yml'
  };
  const repo = 'joshmaz/pinball-club-website';
  const time = value => new Date(value).toLocaleString();
  const missing = detail => ({ state: 'unknown', label: 'No data', detail });
  const warning = (label, detail) => ({ state: 'warning', label, detail });
  const good = (label, detail) => ({ state: 'good', label, detail });

  function reconciliation(payload, now) {
    const runs = payload?.workflow_runs;
    if (!Array.isArray(runs)) return missing('GitHub results unavailable.');
    const done = runs.filter(run => run.status === 'completed');
    const last = done.find(run => run.conclusion === 'success');
    const stamp = Date.parse(last?.updated_at);
    const detail = Number.isFinite(stamp) ? 'Last success ' + time(stamp) : 'No success in recent runs.';
    if (!done.length) return missing('No completed runs available.');
    if (done[0].conclusion !== 'success') {
      return warning('Check run', detail + ' Latest run ' + (done[0].conclusion || 'incomplete') + '. Review the run and retry after fixing the cause.');
    }
    if (!Number.isFinite(stamp) || stamp > now + 300000) return missing('Run time unavailable.');
    if (now - stamp > 48 * 3600000) return warning('Overdue', detail + '. Check the daily schedule and run the comparison.');
    return good('Run passed', detail);
  }

  async function request(url, format) {
    const response = await root.fetch(url, { cache: 'no-store', credentials: 'omit',
      referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response[format]();
  }

  async function published(key) {
    const home = key === 'home';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (home) {
          const html = await request('/', 'text');
          if (!/id=["']home-main["']/.test(html)) throw new Error('Unexpected page');
          return good('Available', 'Homepage loaded from this site.');
        }
        const payload = await request('/snapshots/' + key + '.json', 'json');
        if (!root.SNHPublicData?.validateSnapshot) return missing('Validator unavailable.');
        const result = root.SNHPublicData.validateSnapshot(key, payload, { requireMetadata: true });
        return good('Readable', result.data.length + ' records · Published ' + time(result.metadata.generatedAt));
      } catch (error) {
        if (!attempt) {
          await new Promise(resolve => root.setTimeout(resolve, 1500));
          continue;
        }
        const reason = /^HTTP \d+$/.test(error.message) ? error.message : '';
        if (!reason && (error.name === 'TypeError' || error.name === 'TimeoutError' || error.name === 'AbortError')) {
          return missing('Could not connect twice. Check your connection and refresh.');
        }
        return warning(reason || 'Invalid content', home
          ? 'Check the public site and the latest deployment.'
          : 'Check the public file and publishing receipts. If missing, use Database first, restore a valid version and reconcile.');
      }
    }
  }

  function render(parent, { environment, jobs, email, navigate }) {
    const workflow = workflows[environment];
    if (!workflow) return;
    const add = (parent, tag, text, style) => {
      const node = document.createElement(tag);
      if (text) node.textContent = text;
      if (style) node.className = style;
      parent.appendChild(node);
      return node;
    };
    const section = add(parent, 'section', '', 'website-health');
    const heading = add(section, 'div', '', 'website-health-heading');
    add(heading, 'h4', 'Website Health');
    add(heading, 'span', environment === 'staging' ? 'Staging' : 'Production');
    const progress = add(heading, 'small', 'Checking…');
    progress.setAttribute('role', 'status');
    const list = add(section, 'ul');
    function row(key, title, destination) {
      const item = add(list, 'li');
      const name = add(item, destination ? 'a' : 'strong', title);
      if (destination === 'jobs' || destination === 'messaging') {
        name.href = '?panel=operations&section=' + destination;
        name.addEventListener('click', event => { event.preventDefault(); navigate(destination); });
      } else if (destination) {
        name.href = destination;
        name.target = '_blank';
        name.rel = 'noopener noreferrer';
      }
      const badge = add(item, 'span', 'Checking…');
      const description = add(item, 'div');
      return result => {
        if (!section.isConnected) return;
        const id = 'website-health:' + environment + ':' + key;
        let history = {};
        try { history = JSON.parse(root.sessionStorage.getItem(id)) || {}; } catch {}
        let detail = result.detail;
        if (result.state === 'good') {
          if (history.warning) detail += ' Recovered on this check.';
          history = { success: Date.now() };
        } else if (result.state === 'warning') {
          history.warning = true;
          if (history.success && key !== 'reconcile') detail += ' Last OK this session ' + time(history.success) + '.';
        }
        try { root.sessionStorage.setItem(id, JSON.stringify(history)); } catch {}
        badge.textContent = result.label;
        badge.className = 'health-' + result.state;
        description.textContent = detail;
      };
    }
    const tasks = [
      ['home', 'Public website', '/'],
      ['games', 'Games JSON', '/snapshots/games.json'],
      ['events', 'Events JSON', '/snapshots/events.json']
    ].map(([key, title, path]) => published(key).then(row(key, title, path)));
    const showRun = row('reconcile', 'Daily reconciliation', 'https://github.com/' + repo + '/actions/workflows/' + workflow);
    tasks.push(request('https://api.github.com/repos/' + repo + '/actions/workflows/' + workflow + '/runs?branch=main&per_page=10', 'json')
      .then(data => reconciliation(data, Date.now()))
      .catch(() => missing('GitHub results unavailable. Open the workflow to check.')).then(showRun));
    row('jobs', 'Scheduled jobs', 'jobs')(!jobs.total ? missing('No job runs recorded.')
      : jobs.issues ? warning('Review', jobs.issues === 1 ? 'One job needs attention.' : jobs.issues + ' jobs need attention.')
      : good('No issues', 'Latest recorded job results.'));
    row('email', 'Email delivery', 'messaging')(email.issues ? warning('Review', email.issues)
      : email.clear ? good('On track', email.detail) : missing('Queue health unavailable.'));
    add(section, 'p', 'Checks run on open or refresh. Unchanged files keep their publication date.' +
      (environment === 'staging' ? ' Staging may defer comparison while edits are queued.' : ''));
    return Promise.all(tasks).then(() => { progress.textContent = 'Checked ' + time(Date.now()); });
  }
  root.SNHWebsiteHealth = { render };
})(window);
