import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { mountPresence } from '../assets/js/public-presence-dashboard.mjs';
import { googleProfile, pinballProfile, kineticistProfile, neplProfile, npcProfile } from '../supabase/functions/public-presence/profiles.mjs';

test('Kineticist keeps the published address separate from its narrative and counts the full lineup', () => {
  const data = {type:'locations', url:'https://www.kineticist.com/locations/southern-nh-pinball-club',
    markdown:'# Club\n\nOld address\n\n## Address\nNew address\n\n## Machines\n20 machines on location (10 listed below)'};
  assert.deepEqual(kineticistProfile({data}), {name:'Club',description:'Old address',address:'New address',count:20});
  assert.throws(()=>kineticistProfile({data:{...data,url:'https://example.org/'}}));
});

test('NPC keeps only the Nashua club schedule and excludes personal contacts', () => {
  const field = (label, value) => '<span class="pbt-location__label">'+label+':</span>'+value+'</li>';
  const club = '<article data-title="Southern NH Pinball Club" data-town="Nashua, NH">'+
    field('Address','48 Bridge St, Nashua, NH 03060')+field('League Nights','Doors at 6:30')+
    field('League Start Date','Thursday, January 28th')+field('Contact','private')+'</article>';
  const other = '<article>'+field('Fees','Other venue')+'</article>';
  const data = npcProfile(other+club+other);
  assert.equal(data.leagueHours,'Doors at 6:30');
  assert.equal(data.leagueStart,'Thursday, January 28th');
  assert.doesNotMatch(JSON.stringify(data),/private|Other venue/);
  for (const page of [other,club+club,club.replace('League Nights','Missing'),'Offline'])
    assert.throws(()=>npcProfile(page));
});

test('NEPL distinguishes venue hours from league start and excludes unrelated details', () => {
  const venue = {'@type':'LocalBusiness',url:'https://nepl.org/locations/6bnrqlmjyp2lbp3',
    name:'Club',telephone:'555',address:{streetAddress:'48 Bridge St'},admin:'excluded'};
  const html = '<script type="application/ld+json">'+JSON.stringify(venue)+'</script>'+
    '<span>Hours Open</span><span>Monday evening</span><span>League Start Time</span><span>7:30 PM</span>'+
    '<strong>Venue fee / coin drop: </strong>Free play</p>';
  assert.deepEqual(neplProfile(html),{name:'Club',phone:'555',address:'48 Bridge St',
    leagueHours:'Monday evening',leagueStart:'7:30 PM',fee:'Free play'});
  assert.throws(()=>neplProfile(html.replace('6bnrqlmjyp2lbp3','another')));
});

test('Google Place Details uses only the club ID and sends no key to the browser', async () => {
  assert.deepEqual(await googleProfile('', () => assert.fail()), {configured:false});
  const result = await googleProfile('test-key', async (url, options) => {
    assert.equal(url,'https://places.googleapis.com/v1/places/ChIJuXA6EuOw44kRWpglWKi4k2A?languageCode=en');
    assert.equal(options.headers['X-Goog-Api-Key'],'test-key');
    assert.equal(options.cache,'no-store');
    return Response.json({ displayName:{text:'Club'}, formattedAddress:'Nashua', nationalPhoneNumber:'555',
      websiteUri:'https://example.org/', regularOpeningHours:{weekdayDescriptions:['Monday: Open','Tuesday: Closed']},
      attributions:[{provider:'Source',providerUri:'https://example.org/'}], reviews:['excluded'] });
  });
  assert.equal(result.payload.hours,'Monday: Open\nTuesday: Closed');
  assert.equal(result.payload.phone,'555');
  assert.equal(result.credits[0].name,'Source');
  assert.doesNotMatch(JSON.stringify(result),/excluded|test-key/);
  await assert.rejects(googleProfile('test-key',async()=>new Response(null,{status:403})),/unavailable/);
});

test('Dashboard migration retains the release gate and retires member writes', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create schema private;
    create schema auth;
    create role anon;
    create role authenticated;
    create table private.feature_flags(key text primary key,name text,description text,category text,
      default_enabled bool,enabled bool,owner text,review_on date);
    create function private.snh_feature_flag_value(text) returns boolean language sql as
      'select enabled from private.feature_flags where key=$1';
    create table members(id uuid default gen_random_uuid(), user_id uuid default gen_random_uuid(),
      display_name text,club_designation text);
    insert into members(display_name,club_designation) values ('Pat','staff');
    create function auth.uid() returns uuid language sql as 'select user_id from public.members';
    create function snh_account_exists() returns boolean language sql as
      $$select current_setting('test.account')='yes'$$;
    create function private.snh_club_documents_editor() returns uuid language sql as
      $$select id from public.members where club_designation in ('board','staff')$$;
    create function snh_member_has_effective_role(text) returns boolean language sql as
      $$select current_setting('test.role')=$1$$;
    set test.account='yes';
    set test.role='club_admin';
  `);
  await db.exec(readFileSync(new URL('../supabase/migrations/20261222120000_public_presence.sql', import.meta.url),'utf8'));
  const read = async () => (await db.query('select snh_public_presence() as inventory')).rows[0].inventory;
  await db.exec(readFileSync(new URL('../supabase/migrations/20261222130000_presence_dashboard.sql', import.meta.url),'utf8'));
  await db.exec('set role anon');
  await assert.rejects(read(), /permission denied/);
  await db.exec('set role authenticated');
  assert.equal(await read(), null);
  await db.exec("reset role; update private.feature_flags set enabled=true; set test.account='no'; set role authenticated");
  assert.equal(await read(), null);
  await db.exec("set test.account='yes'; set test.role='none'");
  assert.deepEqual(await read(), {available:true});
  await assert.rejects(db.query('select * from private.public_listings'));
  await assert.rejects(db.query("select snh_change_presence('add',0,'{}',null)"), /does not exist/);
});

test('Pinball Map exposes only the configured location and public lineup', () => {
  const location = { id:8908, name:'Southern New Hampshire Pinball Club', street:'Bridge',
    location_machine_xrefs:[{machine:{name:'Genie'},comments:['private']}], user:'private' };
  const result = pinballProfile({location}, '8908');
  assert.equal(result.machines,'Genie');
  assert.equal(result.address,'Bridge');
  const abbreviated = {...location, name:'Southern NH Pinball Club'};
  assert.equal(pinballProfile({location:abbreviated}, '8908').name, abbreviated.name);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  assert.throws(() => pinballProfile({location},'9000'));
});

test('the server never fetches or supplies link-only profiles', () => {
  for (const file of ['index.ts', 'profiles.mjs']) {
    const source = readFileSync(new URL('../supabase/functions/public-presence/' + file, import.meta.url),'utf8');
    assert.doesNotMatch(source, /pinside|apple_maps_embed|134 Haines/i);
  }
});

test('no third-party requests before tab selection and no manual editor', async t => {
  class Node {
    children = [];
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute() {}
  }
  const nodes = {'presence-tab':{hidden:true},presence:new Node(),'executive-sections':{hidden:true}};
  globalThis.document = {getElementById:id=>nodes[id],createElement:tag=>Object.assign(new Node(),{tag})};
  t.after(()=>delete globalThis.document);
  let calls = 0;
  const client = {rpc:async()=>({data:null}),functions:{invoke:async()=>{calls++;return {data:{pinside:{snapshot:true,payload:{name:'Outdated club'}},apple:'https://embed.apple.com/old'}};}}};
  await mountPresence(client,()=>{});
  assert.equal(nodes['presence-tab'].hidden,true);
  client.rpc = async()=>({data:{available:true}});
  await mountPresence(client,()=>{});
  assert.equal(calls,0);
  await nodes['presence-tab'].onclick();
  assert.equal(calls,1);
  const section = nodes.presence.children.at(-1);
  const ui = JSON.stringify(nodes.presence.children.slice(0, -1));
  const cards = nodes.presence.children.flatMap(child => child.children).filter(child=>child.tag==='article');
  assert.equal(cards.length,9);
  assert.match(ui,/Kineticist API/);
  assert.match(ui,/New England Pinball League/);
  for (const [index, requirement] of ['Pinside+','Apple Developer','Facebook Page admin','Business or Creator'].entries()) {
    assert.ok(cards[index+5].children[1].textContent.includes(requirement));
  }
  for (const host of ['pinballmap.com','pinside.com','maps.google.com','maps.apple.com','instagram.com/snhpinball','facebook.com/snhpinball'])
    assert.ok(ui.includes(host),host);
  assert.doesNotMatch(ui,/form|textarea|input|Outdated club|embed.apple.com|Loading club profile/);
  assert.equal((ui.match(/pinside\.com/g) || []).length,1);
  assert.equal((ui.match(/maps\.apple\.com/g) || []).length,1);
  const [button, status, preview] = section.children.slice(-3);
  const field = preview.children.at(-1);
  assert.equal(button.type, 'button');
  assert.equal(field.readOnly, true);
  assert.equal(field.value.match(/https:\/\//g).length, 11);
  for (const url of ['snhpinballclub.com/', 'maps.apple.com/place?', 'www.google.com/maps/search/',
    'facebook.com/snhpinball', 'instagram.com/snhpinball', 'pinballmap.com/map/', 'pinside.com/pinball/biz/',
    'pinside.com/pinball/map/', 'kineticist.com/locations/', 'nepl.org/locations/', 'npcpinball.org/locations/']) {
    assert.ok(field.value.includes(url), url);
  }
  assert.match(field.value, /Unable to verify/);
  assert.match(field.value, /PDF/);
  assert.doesNotMatch(field.value, /Outdated club|supabase|staging|api_token/);
  let copied;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {configurable:true,
    value:{clipboard:{writeText:async value=>{copied=value;}}}});
  t.after(()=>{
    if (previous) Object.defineProperty(globalThis,'navigator',previous);
    else delete globalThis.navigator;
  });
  await button.onclick();
  assert.equal(copied, field.value);
  assert.match(status.textContent, /Copied/);
  navigator.clipboard.writeText = async () => {throw new Error('Denied');};
  let selected = false;
  field.focus = () => {};
  field.select = () => {selected=true;};
  await button.onclick();
  assert.equal(preview.open,true);
  assert.equal(selected,true);
  assert.match(status.textContent,/Copy command/);
  assert.equal(calls,1);
});
