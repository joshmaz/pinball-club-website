const common = {
  name: 'Name', description: 'Description', website: 'Website', email: 'Email',
  phone: 'Phone', address: 'Address', hours: 'Hours'
};
const metadata = {
  source: 'Platform / source type', url: 'Public URL', owner_name: 'Owner (individual name)',
  control: 'Control', instructions: 'How to make or request changes', notes: 'Brief notes (optional)'
};
const valueLabel = value => value === null ? 'Intentionally blank' : value ?? 'Unknown';

export function compare(profile, listing, today) {
  const differences = [], unknown = [];
  const { observed, due } = listing;
  for (const key of Object.keys(common)) {
    if (observed[key] === 'N/A') continue;
    if (observed[key] === undefined || profile[key] === undefined) unknown.push(key);
    else if (profile[key] !== observed[key]) differences.push(key);
  }
  const cadence = !due ? 'Review now' : due < today ? 'Overdue' : due === today ? 'Due today' : '';
  const flags = [listing.unable && 'Unable to verify', differences.length && 'Needs update',
    (listing.needs_review || unknown.length) && 'Needs review', cadence].filter(Boolean);
  return { differences, unknown, status: flags.join(' · ') || 'Current' };
}

function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function button(text, onclick) {
  return Object.assign(element('button', text), { type: 'button', onclick });
}

function detailsGrid(profile, listing, result) {
  const grid = element('div');
  grid.className = 'presence-grid';
  grid.append(element('strong', 'Field'), element('strong', 'Approved'));
  if (listing) grid.append(element('strong', 'Last observed'));
  for (const [key, label] of Object.entries(common)) {
    grid.append(element('strong', label), element('span', valueLabel(profile[key])));
    if (!listing) continue;
    const value = listing.observed[key];
    const cell = element('span', valueLabel(value));
    if (key === 'phone' && value && value !== 'N/A' && value !== profile.phone)
      cell.append(element('b', 'Unverified phone'));
    else if (result.differences.includes(key)) cell.append(element('b', 'Differs'));
    else if (result.unknown.includes(key)) cell.append(element('b', 'Check'));
    grid.append(cell);
  }
  return grid;
}

function editor(action, initial, save) {
  const form = element('form');
  const review = action === 'review';
  const fields = review ? { ...common, extras: 'Other public details (handle, image, events, machines)' }
    : action === 'profile' ? common : metadata;
  form.append(element('p', 'Visible to members. Never enter passwords, tokens or private links.'));
  if (review) form.append(element('p', 'Check the live listing and enter what you see. Leave unknown fields empty. Use N/A only for fields the source does not support.'));
  if (action === 'profile') form.append(element('p', 'Use only approved details. Leave unknown fields empty. Enter only a verified club phone.'));
  const controls = [];
  for (const [key, label] of Object.entries(fields)) {
    const row = element('label', label);
    const input = element(key === 'control' ? 'select' :
      ['description','extras','notes','instructions','hours'].includes(key) ? 'textarea' : 'input');
    if (key === 'control') {
      for (const level of ['Club-managed','Shared','Third-party']) input.add(new Option(level));
    } else {
      input.maxLength = fields !== metadata ? 4000 : key === 'url' ? 2048 :
        ['notes','instructions'].includes(key) ? 1000 : 120;
      if (key === 'url') input.type = 'url';
    }
    input.required = fields === metadata && key !== 'notes';
    input.value = initial[key] ?? (key === 'control' ? 'Club-managed' : '');
    row.append(input);
    form.append(row);
    let state;
    if (key in common) {
      state = element('select');
      state.setAttribute('aria-label', label + ' availability');
      state.add(new Option('Value or unknown', 'value'));
      state.add(new Option('Intentionally blank', 'blank'));
      if (review) state.add(new Option('Not applicable', 'na'));
      state.value = initial[key] === null ? 'blank' : 'value';
      state.onchange = () => { input.disabled = state.value !== 'value'; };
      state.onchange();
      row.after(state);
    }
    controls.push({ key, input, state });
  }
  const submit = element('button', review ? 'Save live verification' : 'Save');
  submit.type = 'submit';
  form.append(submit, button('Cancel', () => form.remove()));
  form.onsubmit = async event => {
    event.preventDefault();
    const data = {};
    for (const { key, input, state } of controls) {
      const value = input.value.trim();
      if (state?.value === 'blank') data[key] = null;
      else if (state?.value === 'na') data[key] = 'N/A';
      else if (value) data[key] = value;
      else if (input.required) return input.focus();
    }
    if (action === 'profile' && data.phone && initial.phone !== data.phone &&
        !confirm('Has the club verified and approved this phone number?')) return;
    if (review && !Object.keys(common).some(k => data[k] && data[k] !== 'N/A'))
      return alert('Enter at least one observed public value.');
    submit.disabled = true;
    try { await save(data); } finally { submit.disabled = false; }
  };
  return form;
}

export async function mountPresence(client, showSection) {
  const tab = document.getElementById('presence-tab');
  const root = document.getElementById('presence');
  tab.onclick = () => showSection('presence');

  async function load() {
    const { data, error } = await client.rpc('snh_public_presence');
    if (error) throw error;
    root.replaceChildren();
    tab.hidden = !data;
    if (!data) {
      if (!root.hidden) showSection('overview');
      return;
    }
    document.getElementById('executive-sections').hidden = false;
    const { editable, profile, listings, today, revision } = data;
    async function change(action, listing, payload = {}) {
      try {
        const response = await client.rpc('snh_change_presence', {
          action, listing: listing?.id ?? null, payload, revision_seen: revision
        });
        if (response.error) {
          alert(/^(Inventory changed|Recheck differing)/.test(response.error.message) ? response.error.message :
            'Could not save. Check the public URL, required values and your access.');
          return;
        }
        await load();
      } catch {
        alert('Could not confirm inventory state. Reload before continuing.');
      }
    }
    function edit(label, action, listing) {
      const trigger = button(label, () => {
        if (root.querySelector('form')) return root.querySelector('form input').focus();
        const form = editor(action, action === 'profile' ? profile : action === 'edit' ? listing : {},
          payload => change(action, listing, payload));
        trigger.after(form);
        form.querySelector('input').focus();
      });
      return trigger;
    }
    root.append(element('h3', 'Public Presence'), element('h4', 'Approved club details'),
      detailsGrid(profile));
    if (editable) root.append(edit('Edit approved details', 'profile'));
    root.append(element('h4', 'Public listings · ' + listings.length),
      element('p', 'Review every six months and after club details change. For a new source, use Notes to ask the Webmaster about automation. Check for an existing note first.'),
      Object.assign(element('a', 'Open Notes'), { href: 'members.html?panel=club-issues' }));
    if (editable) root.append(edit('Add listing', 'add'));
    if (!listings.length) root.append(element('p', 'No listings recorded. Check Facebook, Instagram, Google Maps, Apple Maps, Pinball Map and Pinside for confirmed club pages.'));
    for (const item of listings) {
      const result = compare(profile, item, today);
      const card = element('article');
      card.className = 'executive-tool';
      card.append(element('h4', item.source + ' · ' + item.owner_name),
        element('strong', result.status),
        element('p', 'Manual · Last verified ' + (item.verified_on ? item.verified_on + ' by ' + item.reviewer : 'never') +
          ' · Next review ' + (item.due || 'now')),
        Object.assign(element('a', item.url), { href: item.url, target: '_blank', rel: 'noopener noreferrer' }),
        element('p', item.control + ' · ' + item.instructions), detailsGrid(profile, item, result));
      if (item.observed.extras) card.append(element('p', 'Other details — ' + item.observed.extras));
      if (item.notes) card.append(element('p', item.notes));
      if (editable) card.append(edit('Record live review', 'review', item),
        button('Unable to verify', () => change('unable', item)), edit('Edit listing', 'edit', item),
        button('Remove', () => {
          if (confirm('Remove ' + item.source + ' and its capture from the inventory?')) change('remove', item);
        }));
      root.append(card);
    }
  }
  await load();
}
