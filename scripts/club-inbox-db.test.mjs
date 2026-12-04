import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const readMigration = name => readFile(new URL(name, migrations), 'utf8');
const support = 'support@snhpinballclub.com';
const info = 'info@snhpinballclub.com';
const uid = number => '00000000-0000-4000-8000-' + String(number).padStart(12, '0');

test('Club Inbox routes only new human mail to eligible assigned accounts', async () => {
  const db = new PGlite();
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth; create schema private;
      create table auth.users (
        id uuid primary key, email text, email_confirmed_at timestamptz,
        deleted_at timestamptz, is_anonymous boolean default false, banned_until timestamptz
      );
      create function auth.uid() returns uuid language sql as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      create table public.members (
        id uuid primary key, user_id uuid, first_name text, last_name text, display_name text
      );
      create table public.member_roles (
        member_id uuid references public.members(id),
        role_slug text,
        constraint member_roles_canonical_role check (role_slug in ('club_admin', 'membership_admin'))
      );
    `);
    await db.exec((await readMigration('20260924130000_notification_foundation.sql'))
      .split('create or replace function')[0]);
    await db.exec((await readMigration('20261129160157_inbound_email.sql'))
      .split('create function private.snh_inbound_email_cron_invoke')[0]);
    await db.exec('alter table public.notification_outbox add column template_variables jsonb');
    await db.exec(await readMigration('20261204013623_club_inbox_alerts.sql'));
    await db.exec(await readMigration('20261204030839_club_inbox_mailbox_template.sql'));

    for (const [id, role, email] of [
      [1, 'club_admin', 'admin@example.com'], [2, 'inbox_member', 'inbox@example.com'],
      [3, 'membership_admin', 'member@example.com'], [4, 'inbox_member', support]
    ]) {
      await query('insert into auth.users (id,email,email_confirmed_at) values ($1,$2,now())', [uid(id + 100), email]);
      await query("insert into public.members (id,user_id,display_name) values ($1,$2,'Test member')", [uid(id), uid(id + 100)]);
      await query('insert into public.member_roles values ($1,$2)', [uid(id), role]);
    }
    await db.exec('set role authenticated');
    await query("select set_config('request.jwt.claim.sub',$1,false)", [uid(103)]);
    assert.equal((await query("select public.snh_member_can_assign_role('inbox_member') allowed"))[0].allowed, false);
    await assert.rejects(query('select public.snh_set_inbox_alert_recipient($1,$2)', [support, uid(2)]),
      { code: '42501' });
    await query("select set_config('request.jwt.claim.sub',$1,false)", [uid(101)]);
    assert.equal((await query("select public.snh_member_can_assign_role('inbox_member') allowed"))[0].allowed, true);
    await db.exec('set role service_role');
    const save = async (address, member) => (await query(
      'select public.snh_set_inbox_alert_recipient($1,$2) saved', [address, member]
    ))[0].saved;
    const settings = async editable => (await query(
      'select public.snh_inbox_alert_settings($1) settings', [editable]
    ))[0].settings;
    assert.deepEqual((await settings(true)).candidates.map(member => member.member_id).sort(), [uid(1), uid(2)]);
    assert.deepEqual((await settings(false)).candidates, []);
    assert.ok((await settings(true)).routes.every(route => route.member_id === null));
    assert.equal(await save(support, uid(3)), false);
    assert.equal(await save(support, uid(4)), false);
    assert.equal(await save(support, uid(2)), true);
    assert.equal(await save(info, uid(2)), true);
    await db.exec('reset role');

    const addMail = async (classification, { old = false, reviewed = false } = {}) => {
      const [mail] = await query(`
        insert into public.snh_inbound_email (resend_id,sender,recipients,subject,received_at,reviewed_at)
        values (gen_random_uuid(),'sender@example.com',$1,'Sensitive subject',
          case when $2 then now() - interval '1 day' else clock_timestamp() end,
          case when $3 then now() end)
        returning id
      `, [[`Support <${support.toUpperCase()}>`, info], old, reviewed]);
      await query('update public.snh_inbound_email set classification=$1 where id=$2', [classification, mail.id]);
      return mail.id;
    };
    await addMail('auto_reply');
    await addMail('suspected_spam');
    await addMail('reply', { old: true });
    await addMail('message', { reviewed: true });
    const mailId = await addMail('message');
    await query("update public.snh_inbound_email set classification='reply' where id=$1", [mailId]);
    const jobs = await query('select * from public.notification_outbox');
    assert.equal(jobs.length, 1, 'one alert even when two matching addresses share an owner');
    assert.equal(jobs[0].recipient_email, 'inbox@example.com');
    assert.equal(jobs[0].kind, 'inbound_email');
    assert.deepEqual(jobs[0].template_variables, { MAILBOX_NAMES: 'Info, Support' });
    assert.match(jobs[0].body, /Mailbox: Info, Support/);
    assert.doesNotMatch(jobs[0].subject + jobs[0].body, /Sensitive subject|sender@example.com/);

    const needed = async () => (await query(
      'select public.snh_inbox_alert_still_needed($1) needed', [jobs[0].id]
    ))[0].needed;
    assert.equal(await needed(), true);
    assert.equal(await save(support, null), true);
    assert.equal(await needed(), true, 'Info still has the same owner');
    await query('update public.snh_inbound_email set reviewed_at=now() where id=$1', [mailId]);
    assert.equal(await needed(), false);
    await query("delete from public.member_roles where member_id=$1 and role_slug='inbox_member'", [uid(2)]);
    assert.equal((await settings(true)).routes.find(route => route.address === info).name, null);
    assert.equal(await save(info, null), true);
  } finally {
    await db.close();
  }
});
