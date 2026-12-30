import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('Time on Tilt toggles to cumulative tenure with overlapping and unknown visits', async () => {
  const nodes = new Map();
  const node = () => ({
    children: [], style: {}, setAttribute() {},
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    querySelector() { return this; },
    addEventListener(name, fn) { this[name] = fn; }
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  const span = (joinedClubDate, leftClubDate) => ({joinedClubDate, leftClubDate});
  const game = {title:'Test', atClub:true, locationStints:[
    span('2026-01-01','2026-02-01'), span('2026-01-12','2026-02-06'),
    span('2026-12-20'), {dateUnknown:true}
  ]};
  const window = {
    SNHPublicData:{loadGames:async()=>({data:[game],metadata:{generatedAt:'2026-12-30'}})},
    SNHGameImages:{createBackglassThumbnail:node}
  };
  const view = get('floor-view');
  view.value = 'current';
  vm.runInNewContext(await readFile(new URL('../assets/js/floor-tenure.js',import.meta.url),'utf8'),
    {window,document:{getElementById:get,createElement:node}});
  await new Promise(resolve=>setImmediate(resolve));
  const duration = () => get('floor-list').children[0].children[2].textContent;
  assert.equal(duration(),'<1 month');
  view.value = 'all';
  get('floor-controls').change();
  assert.equal(duration(),'≥1 month');
  view.value = 'current';
  get('floor-controls').change();
  assert.equal(duration(),'<1 month');
});
