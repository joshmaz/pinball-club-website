import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../assets/js/member-feature-flags-panel.js', import.meta.url), 'utf8');
const release = {
  key: 'digest_release', name: 'Digest pilot', description: 'Controls the pilot.', category: 'operational',
  enabled: false, default_enabled: true, owner: 'Website', review_on: '2000-01-01',
  updated_at: '2026-12-07T12:00:00.123456Z', updated_by_label: 'Fixture Administrator', tracking_reference: '#299'
};
const operational = {
  ...release, key: 'sync_ingest', name: 'Catalog sync', category: 'operational', enabled: true, review_on: '2099-12-01'
};
const retired = { ...release, key: 'retired_flag', name: 'Retired flag', retired_at: '2026-01-01T00:00:00Z' };

function fixture(rpc) {
  function element(tag) {
    return {
      tag, children: [], listeners: {}, textContent: '', value: '', isConnected: true,
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      addEventListener(name, listener) { this.listeners[name] = listener; },
      setAttribute() {},
      setCustomValidity(value) { this.validation = value; },
      reportValidity() {},
      showModal() { this.open = true; },
      close() { this.open = false; this.listeners.close(); },
      remove() { this.removed = true; },
      focus() {}
    };
  }
  const window = { SNH_CONFIG: { supabaseUrl: 'https://eptbdrwmcwogxcjleudv.supabase.co' } };
  vm.runInNewContext(source, { window, URL, document: { createElement: element } });
  const api = window.SNHMemberFeatureFlagsPanel;
  const calls = [];
  const audit = [];
  const panel = api.create(async (name, args) => {
    calls.push({ name, args });
    return rpc(name, args);
  }, key => audit.push(key));
  return { api, panel, root: element('div'), health: element('div'), calls, audit };
}

const nodes = node => [node, ...node.children.filter(child => !child.removed).flatMap(nodes)];
const text = node => nodes(node).map(part => part.textContent).join(' ');
function find(node, tag, label) {
  const result = nodes(node).find(part => part.tag === tag && (label === undefined || part.textContent === label));
  assert.ok(result, label || tag);
  return result;
}

test('loading, empty, unavailable and unauthorized are distinct', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => { resolve = done; }));
  f.panel.render(f.root);
  assert.match(text(f.root), /Staging environment.*Loading feature flags/);
  resolve([]);
  await f.panel.load(false);
  assert.match(text(f.root), /No flags are registered in Staging.*version-controlled/);
  for (const [error, message] of [[new Error('offline'), /registry unavailable/], [{ code: '42501' }, /Administrator access is required/]]) {
    const rejected = fixture(() => { throw error; });
    rejected.panel.render(rejected.root);
    await rejected.panel.load(false);
    assert.match(text(rejected.root), message);
  }
});

test('active, disabled and overdue counts exclude retired records, and filters match name and key', async () => {
  const f = fixture(() => [release, operational, retired]);
  f.panel.renderHealth(f.health, () => {});
  f.panel.render(f.root);
  await f.panel.load(false);
  assert.equal(f.calls.length, 1, 'Overview and management share the registry read');
  assert.match(text(f.health), /2 active · 1 enabled · 1 disabled.*1 overdue review/);
  assert.match(text(f.root), /Current state Disabled Registered default Enabled.*Fixture Administrator.*#299/);
  assert.doesNotMatch(text(f.root), /Retired flag/);
  const search = find(f.root, 'input');
  search.value = 'SYNC_INGEST';
  search.listeners.input();
  assert.match(text(f.root), /Catalog sync/);
  assert.doesNotMatch(text(f.root), /Digest pilot/);
  search.value = 'pilot';
  search.listeners.input();
  assert.match(text(f.root), /Digest pilot/);
  const selects = nodes(f.root).filter(node => node.tag === 'select');
  selects[0].value = 'release';
  selects[0].listeners.change();
  assert.match(text(f.root), /No flags match/);
  const visible = f.api.filtered([release, operational, retired], {
    query: '', category: '', runtime: 'enabled', lifecycle: 'active'
  }, '2026-12-07');
  assert.deepEqual(Array.from(visible, item => item.key), ['sync_ingest']);
  assert.equal(f.api.environment('https://dawypferbucqanrkcdkj.supabase.co'), 'Production');
});

test('confirmation requires a reason and confirmed server responses for enable and disable', async () => {
  let flag = release;
  const f = fixture((name, args) => {
    if (name === 'snh_set_feature_flag') flag = { ...flag, enabled: args.p_enabled };
    return name === 'snh_list_feature_flags' ? [flag] : flag;
  });
  f.panel.render(f.root);
  await f.panel.load(false);
  for (const enabled of [true, false]) {
    find(f.root, 'button', enabled ? 'Enable' : 'Disable').listeners.click();
    const dialog = find(f.root, 'dialog');
    assert.match(text(dialog), /Staging · Digest pilot/);
    assert.match(text(dialog), enabled ? /Disabled → Enabled/ : /Enabled → Disabled/);
    const form = find(dialog, 'form');
    const reason = find(dialog, 'textarea');
    reason.value = '  ';
    await form.listeners.submit({ preventDefault() {} });
    assert.equal(reason.validation, 'Enter a reason.');
    assert.equal(f.calls.filter(call => call.name === 'snh_set_feature_flag').length, enabled ? 0 : 1);
    reason.value = '  Confirmed by committee  ';
    await form.listeners.submit({ preventDefault() {} });
    const change = f.calls.filter(call => call.name === 'snh_set_feature_flag').at(-1);
    assert.equal(change.args.p_enabled, enabled);
    assert.equal(change.args.p_expected_updated_at, release.updated_at);
    assert.equal(change.args.p_reason, 'Confirmed by committee');
    assert.match(text(f.root), enabled ? /Flag enabled/ : /Flag disabled/);
  }
  find(f.root, 'button', 'View audit history').listeners.click();
  assert.deepEqual(f.audit, ['digest_release']);
});

test('stale edits refresh for reconsideration and review sends only date, reason and version', async () => {
  let flag = release;
  const f = fixture((name, args) => {
    if (name === 'snh_list_feature_flags') return [flag];
    if (name === 'snh_set_feature_flag') {
      flag = { ...flag, enabled: true, updated_at: '2026-12-07T14:00:00Z' };
      throw { code: 'P0001' };
    }
    flag = { ...flag, review_on: args.p_review_on };
    return flag;
  });
  f.panel.render(f.root);
  await f.panel.load(false);
  find(f.root, 'button', 'Enable').listeners.click();
  let dialog = find(f.root, 'dialog');
  find(dialog, 'textarea').value = 'Begin pilot';
  await find(dialog, 'form').listeners.submit({ preventDefault() {} });
  assert.equal(dialog.open, false);
  assert.match(text(f.root), /Check the refreshed record/);
  assert.ok(find(f.root, 'button', 'Disable'));

  find(f.root, 'button', 'Record review').listeners.click();
  dialog = find(f.root, 'dialog');
  find(dialog, 'input').value = '2099-02-01';
  find(dialog, 'textarea').value = 'Keep until the pilot ends';
  await find(dialog, 'form').listeners.submit({ preventDefault() {} });
  const review = f.calls.find(call => call.name === 'snh_review_feature_flag').args;
  assert.equal(review.p_review_on, '2099-02-01');
  assert.equal(review.p_expected_updated_at, '2026-12-07T14:00:00Z');
  assert.equal(review.p_reason, 'Keep until the pilot ends');
  assert.ok(!('p_enabled' in review));
  assert.match(text(f.root), /Review recorded.*2099-02-01/);
});
