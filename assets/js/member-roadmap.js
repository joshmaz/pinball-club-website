(function () {
  const labels = {
    draft: 'Draft', submitted: 'Submitted', approved: 'Approved', in_development: 'In Development',
    ready_to_release: 'Ready to Release', released: 'Released', archived: 'Archived',
    declined: 'Declined', duplicate: 'Duplicate', merged: 'Merged'
  };
  const linked = status => status === 'duplicate' || status === 'merged';
  const recent = idea => idea.released_at && Date.parse(idea.released_at) >= Date.now() - 90 * 86400000;
  const root = () => document.getElementById('member-roadmap-content');
  const status = () => document.getElementById('member-roadmap-status');

  async function rpc(operation, payload) {
    const result = await window.snhSupabase.rpc('snh_roadmap_' + operation, payload);
    if (result.error) throw result.error;
    return result.data;
  }

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(text, handler) {
    const control = element('button', text);
    control.type = 'button';
    control.className = 'club-button';
    control.addEventListener('click', handler);
    return control;
  }

  function field(form, label, input) {
    const wrapper = element('label', label + ' ');
    wrapper.append(input);
    form.append(wrapper);
    return input;
  }

  function select(options) {
    const control = element('select');
    for (const [value, label] of options) {
      const option = element('option', label);
      option.value = value;
      control.append(option);
    }
    return control;
  }

  async function save(control, operation, payload, focusId) {
    control.disabled = true;
    status().textContent = 'Saving…';
    try {
      await rpc(operation, payload);
      await load('Saved.', focusId);
    } catch (error) {
      if (error.code === '42501' || error.code === 'P0001') {
        await load(error.message);
      } else {
        status().textContent = error.code === '23514' || error.code === '23502'
          ? 'Enter a title and description within the length limits.'
          : error.message || 'Could not save the change.';
      }
    } finally {
      control.disabled = false;
    }
  }

  function editor({ row, candidates, curator = false } = {}) {
    const disclosure = element('details');
    disclosure.append(element('summary', row ? 'Edit idea' : curator ? 'Add backlog draft' : 'Suggest an idea'));
    const form = element('form');
    form.className = 'roadmap-form';
    const title = field(form, 'Title', element('input'));
    title.required = true;
    title.maxLength = 120;
    title.value = row?.title || '';
    const description = field(form, 'Description', element('textarea'));
    description.required = true;
    description.maxLength = 1200;
    description.rows = 4;
    description.value = row?.description || '';

    let lifecycle, destination, confirmation;
    if (row) {
      lifecycle = field(form, 'Status', select(Object.entries(labels).filter(([value]) =>
        value === row.status || (value !== 'draft' && value !== 'submitted')
      )));
      lifecycle.value = row.status;
      destination = field(form, 'Surviving idea', select([
        ['', 'Choose an idea'],
        ...candidates.filter(idea => idea.id !== row.id && !linked(idea.status))
          .map(idea => [idea.id, idea.title + ' (' + labels[idea.status] + ')'])
      ]));
      confirmation = field(form, 'I verified this feature is available to members', element('input'));
      confirmation.type = 'checkbox';
      function syncStatus() {
        destination.parentElement.hidden = destination.disabled = !linked(lifecycle.value);
        destination.required = !destination.disabled;
        confirmation.parentElement.hidden = confirmation.disabled = lifecycle.value !== 'released' || row.status === 'released';
        confirmation.required = !confirmation.disabled;
      }
      lifecycle.addEventListener('change', syncStatus);
      syncStatus();
    }

    const submit = element('button', row ? 'Save idea' : curator ? 'Save draft' : 'Submit suggestion');
    submit.type = 'submit';
    submit.className = 'club-button';
    form.append(submit);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const text = { p_title: title.value, p_description: description.value };
      const payload = curator ? {
        ...text,
        p_id: row?.id || null,
        p_expected_updated_at: row?.updated_at || null,
        p_status: lifecycle?.value || 'draft',
        p_survivor_id: destination && !destination.disabled ? destination.value : null,
        p_confirm_release: confirmation?.checked || false
      } : text;
      void save(submit, curator ? 'curate' : 'submit', payload,
        row ? 'roadmap-review-' + row.id : curator ? 'roadmap-review' : 'roadmap-suggestions');
    });
    disclosure.append(form);
    return disclosure;
  }

  function section(title, id) {
    const section = element('section');
    const heading = element('h3', title);
    heading.id = id;
    heading.tabIndex = -1;
    section.setAttribute('aria-labelledby', heading.id);
    section.append(heading);
    return section;
  }

  function card(idea, prefix) {
    const article = element('article');
    article.className = 'roadmap-card';
    article.id = prefix + idea.id;
    article.tabIndex = -1;
    article.append(element('h4', idea.title), element('p', labels[idea.status]), element('p', idea.description));
    return article;
  }

  function survivorLink(destination, title) {
    const link = element('a', title);
    link.href = '#' + destination;
    link.addEventListener('click', event => {
      event.preventDefault();
      const target = document.getElementById(destination);
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
    });
    return link;
  }

  function render(data) {
    const content = root();
    const ideas = section('Ideas', 'roadmap-ideas');
    const releases = section('Recently Released', 'roadmap-releases');
    const suggestions = section('Your suggestions', 'roadmap-suggestions');
    const review = section('Review Queue', 'roadmap-review');
    const ideaIds = new Set(data.ideas.map(idea => idea.id));
    const suggestionIds = new Set(data.suggestions.map(idea => idea.id));

    for (const idea of data.ideas) {
      const article = card(idea, 'roadmap-idea-');
      article.append(element('p', idea.votes + (idea.votes === 1 ? ' vote' : ' votes')));
      if (idea.votable) {
        const voteLabel = idea.voted ? 'Remove my vote' : 'I’d use this';
        const vote = button(voteLabel, () => void save(vote, 'vote',
          { p_id: idea.id, p_voted: !idea.voted }, vote.id));
        vote.id = 'roadmap-vote-' + idea.id;
        vote.setAttribute('aria-label', voteLabel + ' for ' + idea.title);
        if (idea.voted) article.append(element('p', 'You voted for this idea.'));
        article.append(vote);
      }
      if (idea.released_at) {
        const date = new Date(idea.released_at).toLocaleDateString(undefined, { timeZone: 'America/New_York' });
        article.append(element('p', 'Available since ' + date));
      }
      (recent(idea) ? releases : ideas).append(article);
    }
    if (ideas.childElementCount === 1) ideas.append(element('p', 'No ideas to show yet.'));
    if (releases.childElementCount === 1) releases.append(element('p', 'No releases in the last 90 days.'));

    for (const idea of data.suggestions) {
      const article = card(idea, 'roadmap-suggestion-');
      if (idea.survivor_id) {
        const prefix = ideaIds.has(idea.survivor_id) ? 'roadmap-idea-' :
          suggestionIds.has(idea.survivor_id) ? 'roadmap-suggestion-' : 'roadmap-review-';
        const line = element('p', 'Surviving idea: ');
        line.append(survivorLink(prefix + idea.survivor_id, idea.survivor_title));
        article.append(line);
      }
      suggestions.append(article);
    }

    content.replaceChildren(editor(), ideas, releases);
    if (data.suggestions.length) content.append(suggestions);
    if (data.review) {
      review.append(editor({ curator: true }));
      const reviewTitles = new Map(data.review.map(idea => [idea.id, idea.title]));
      for (const idea of data.review) {
        const article = card(idea, 'roadmap-review-');
        if (idea.survivor_id) {
          article.append(survivorLink('roadmap-review-' + idea.survivor_id, reviewTitles.get(idea.survivor_id)));
        } else {
          article.append(editor({ row: idea, candidates: data.review, curator: true }));
        }
        review.append(article);
      }
      content.append(review);
    }
  }

  let loadId = 0;
  async function load(message = '', focusId) {
    const request = ++loadId;
    root().replaceChildren();
    status().textContent = 'Loading Club App Roadmap…';
    try {
      const data = await rpc('list');
      if (request !== loadId) return;
      render(data);
      status().textContent = message;
      if (focusId) document.getElementById(focusId)?.focus();
    } catch (error) {
      if (request !== loadId) return;
      status().textContent = error.code === '42501' ? 'Club App Roadmap is unavailable.' : 'Could not load Club App Roadmap.';
    }
  }

  async function init() {
    const { isFeatureEnabled } = await import('./feature-flags.mjs');
    document.getElementById('member-nav-website-roadmap').closest('li').hidden =
      !(await isFeatureEnabled(window.snhSupabase, 'website_roadmap'));
  }

  window.SNHMemberRoadmap = { init, load };
})();
