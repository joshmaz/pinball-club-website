import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { mountPresence } from '../assets/js/public-presence-dashboard.mjs';
import { pinballProfile, pinsideProfile } from '../supabase/functions/public-presence/profiles.mjs';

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

test('Pinside reads only the club profile, stopping before games and community content', () => {
  const field = (textContent,value) => ({tagName:'H3',textContent,nextElementSibling:{textContent:value}});
  const doc = {querySelector:()=>({textContent:'Southern New Hampshire Pinball Club'}),
    querySelectorAll:()=>[{tagName:'P',textContent:'A pinball club in Nashua'},
      field('Address','Nashua, NH'), field('Opening hours','Monday'), field('Contact','snhpinballclub.com'),
      field('Games list','ignore'),field('Address','ignore')]};
  assert.deepEqual(pinsideProfile(doc), {name:'Southern New Hampshire Pinball Club',
    address:'Nashua, NH',hours:'Monday',website:'snhpinballclub.com',description:'A pinball club in Nashua'});
  assert.throws(() => pinsideProfile({...doc,querySelector:()=>null}));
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
  const client = {rpc:async()=>({data:null}),functions:{invoke:async()=>{calls++;return {data:{}};}}};
  await mountPresence(client,()=>{});
  assert.equal(nodes['presence-tab'].hidden,true);
  client.rpc = async()=>({data:{available:true}});
  await mountPresence(client,()=>{});
  assert.equal(calls,0);
  await nodes['presence-tab'].onclick();
  assert.equal(calls,1);
  const ui = JSON.stringify(nodes.presence);
  for (const host of ['pinballmap.com','pinside.com','maps.google.com','maps.apple.com','instagram.com/snhpinball','facebook.com/snhpinball'])
    assert.ok(ui.includes(host),host);
  assert.doesNotMatch(ui,/form|textarea|input/);
});
