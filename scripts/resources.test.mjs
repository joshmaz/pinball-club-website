import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

const fromRoot = (path) => new URL('../' + path, import.meta.url);
const read = (path) => readFileSync(fromRoot(path), 'utf8');
const page = read('resources.html');
const data = JSON.parse(read('data/resources.json'));
const source = read('assets/js/resources.js').replace(/loadResources\(\);\s*$/, '');

class Element {
  children = [];
  dataset = {};
  attributes = {};
  listeners = {};
  hidden = false;
  open = false;
  value = '';
  classList = { add() {}, remove() {}, toggle() {} };

  constructor(tag) { this.tag = tag; }
  set textContent(text) { this.text = text; }
  get textContent() { return (this.text ?? '') + this.children.map((child) => child.textContent).join(''); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  appendChild(child) { this.children.push(child); child.parentElement = this; }
  replaceChildren() { this.children = []; }
  matches(selector) {
    return selector.split(', ').some((part) => part.startsWith('.')
      ? this.className?.split(' ').includes(part.slice(1)) : this.tag === part);
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  contains(child) { return child === this || this.children.some((element) => element.contains(child)); }
  focus() { this.focused = true; }
  scrollIntoView(options) { this.scrollOptions = options; }
}

function loadLibrary(hash = '') {
  const container = new Element('main');
  const guide = new Element('section');
  const document = {
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    getElementById: (id) => container.querySelectorAll('.resource-card, details').find((element) => element.id === id),
    querySelector: () => guide,
  };
  const window = {
    location: { hash },
    addEventListener: (name, callback) => { window[name] = callback; },
    matchMedia: () => ({ matches: true }),
  };
  const context = vm.createContext({ console, document, window, requestAnimationFrame: (fn) => fn() });
  vm.runInContext(source, context);
  context.render(container, data);
  return { document, container, guide, window };
}

test('the guide starts with five closed topics and links to real library entries and pages', () => {
  const topics = [...page.matchAll(/<details class="resources-guide-topic">([\s\S]*?)<\/details>/g)];
  assert.equal(topics.length, 5);
  assert.equal((page.match(/<details\b/g) ?? []).length, 5);
  assert.match(page, /aria-current="page">Resources<\/a>/);
  const validFragments = new Set([
    ...data.resources.map(({ id }) => id),
    ...data.categories.map(({ id }) => 'resource-category-' + id),
  ]);
  for (const [, topic] of topics) {
    assert.match(topic, /<summary>[\s\S]*?\?<\/span>[\s\S]*?<\/summary>/);
    for (const [, href] of topic.matchAll(/<a href="([^"]+)"/g)) {
      assert.ok(href.startsWith('#') ? validFragments.has(href.slice(1)) : existsSync(fromRoot(href)), href);
    }
  }
});

test('search combines with category selection and announces results', () => {
  const { container, document } = loadLibrary();
  const search = container.querySelector('input');
  const status = container.querySelector('.resources-status');
  const filter = container.querySelectorAll('button').find((button) => button.dataset.filter === 'parts');
  const pinwiki = document.getElementById('pinwiki');
  assert.equal(container.querySelectorAll('.resource-card').length, data.resources.length);
  search.value = '  WIKI  electromechanical ';
  search.listeners.input();
  assert.equal(pinwiki.hidden, false);
  assert.equal(document.getElementById('pinball-map').hidden, true);
  assert.equal(status.textContent, '1 resource found.');
  filter.listeners.click();
  assert.equal(filter.attributes['aria-pressed'], 'true');
  assert.equal(pinwiki.closest('details').hidden, false);
  search.value = 'Western Mass Pinball Club';
  search.listeners.input();
  assert.match(status.textContent, /^No resources found/);
  search.value = '';
  search.listeners.input();
  assert.equal(pinwiki.hidden, false);
  assert.equal(pinwiki.closest('details').hidden, false);
});

test('initial and subsequent fragments reveal bookmarks through search and category filters', () => {
  const { container, document, window, guide } = loadLibrary('#%6E%65%70%6C');
  const bookmark = document.getElementById('nepl');
  assert.equal(bookmark.focused, true);
  assert.equal(bookmark.scrollOptions.behavior, 'instant');

  const search = container.querySelector('input');
  search.value = 'missing text';
  search.listeners.input();
  container.querySelectorAll('button').find((button) => button.dataset.filter === 'parts').listeners.click();
  bookmark.closest('details').open = false;
  window.location.hash = '#nepl';
  window.hashchange();
  assert.equal(search.value, '');
  assert.equal(bookmark.hidden, false);
  assert.equal(bookmark.closest('details').hidden, false);
  assert.equal(bookmark.closest('details').open, true);

  search.value = 'missing text';
  search.listeners.input();
  guide.listeners.click({ target: { closest: () => ({ hash: '#nepl' }) }, preventDefault() {} });
  assert.equal(search.value, '');

  window.location.hash = '#resource-category-major-events';
  window.hashchange();
  assert.equal(document.getElementById('resource-category-major-events').querySelector('summary').focused, true);
});
