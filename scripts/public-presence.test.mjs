import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { compare } from '../assets/js/public-presence.mjs';

test('Executive access, release gate and manual review lifecycle', async t => {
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
  const write = async (action, payload={}, id=null, revision) =>
    db.query('select snh_change_presence($1,$2,$3,$4)', [action,revision ?? (await read())?.revision ?? 0, JSON.stringify(payload),id]);
  await db.exec('set role anon');
  await assert.rejects(read(), /permission denied/);
  await db.exec('set role authenticated');
  assert.equal(await read(), null);
  await assert.rejects(write('profile'));
  await db.exec("reset role; update private.feature_flags set enabled=true; set test.account='no'; set role authenticated");
  assert.equal(await read(), null);
  await assert.rejects(write('profile'));
  await db.exec("set test.account='yes'; set test.role='games_admin'");
  assert.equal((await read()).editable,false);
  await assert.rejects(write('profile'));
  await assert.rejects(db.query('select * from private.public_listings'));
  await db.exec("reset role; update members set club_designation=null; set role authenticated");
  assert.equal((await read()).editable,false);
  await db.exec("set test.role='club_admin'");
  const profile = {name:'Club',phone:null,hours:'Sunday'};
  await write('profile',profile);
  const listing = {source:'Local guide',owner_name:'Sam Smith',control:'Third-party',
    url:'https://example.org/club',instructions:'Email editor'};
  await assert.rejects(write('add',{...listing,url:'https://user:password@example.org'}));
  await assert.rejects(write('add',{...listing,owner_name:' '}));
  await write('add',listing);
  const first = async () => (await read()).listings[0];
  const { id } = await first();
  await db.exec("reset role; update members set club_designation='board'; set test.role='none'; set role authenticated");
  await write('edit',{...listing,notes:'Check hours'},id);
  await assert.rejects(write('review',{},id));
  await assert.rejects(write('review',{name:'N/A'},id));
  const observed = {...profile, phone:'555',email:'N/A',description:'N/A',address:'N/A',website:'N/A',extras:'@club'};
  await write('review',observed,id);
  const item = await first();
  assert.equal(item.reviewer,'Pat');
  assert.equal(item.verified_on,(await read()).today);
  assert.match(compare(profile,item,item.due).status,/Needs update · Due today/);
  await write('unable',{},id);
  await assert.rejects(write('review',{name:'Club'},id),/Recheck differing/);
  assert.deepEqual((await first()).observed,observed);
  assert.match(compare(profile,await first(),'2099-01-01').status,/Unable to verify · Needs update .*Overdue/);
  await write('review',{...observed,phone:null},id);
  assert.equal(compare(profile,await first(),item.verified_on).status,'Current');
  await write('profile',{...profile,email:'club@example.org'});
  assert.equal((await first()).needs_review,false);
  await write('profile',{...profile,hours:'Saturday'});
  assert.equal((await first()).needs_review,true);
  assert.equal((await first()).observed.hours,'Sunday');
  await assert.rejects(write('review',observed,id,0),/Inventory changed/);
  await db.exec("reset role; update private.public_listings set verified_on='2027-08-31'; set role authenticated");
  assert.equal((await first()).due,'2028-02-29');
  await write('remove',{},id);
  assert.equal((await read()).listings.length,0);
});
