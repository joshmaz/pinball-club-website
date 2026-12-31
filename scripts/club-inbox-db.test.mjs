import { loadInboxFixtures } from "../supabase/functions/inbound-email/inbox-fixture.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const readMigration = name => readFile(new URL(name, migrations), 'utf8');
const support = 'support@snhpinballclub.com';
const info = 'info@snhpinballclub.com';
const uid = number => '00000000-0000-4000-8000-' + String(number).padStart(12, '0');

async function installInbox(db) {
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
  await db.exec(await readMigration('20261210014057_club_inbox_alert_subject.sql'));
}

test('Club Inbox routes only new human mail to eligible assigned accounts', async () => {
  const db = new PGlite();
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  try {
    await installInbox(db);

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

    const addMail = async (classification, { old = false, reviewed = false, subject = "  Question about\r\n visiting the club  " } = {}) => {
      const [mail] = await query(`
        insert into public.snh_inbound_email (resend_id,sender,recipients,subject,received_at,reviewed_at)
        values (gen_random_uuid(),'sender@example.com',$1,$4,
          case when $2 then now() - interval '1 day' else clock_timestamp() end,
          case when $3 then now() end)
        returning id
      `, [[`Support <${support.toUpperCase()}>`, info], old, reviewed, subject]);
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
    assert.equal(jobs[0].subject, 'Club Info, Support: Question about visiting the club');
    assert.doesNotMatch(jobs[0].body, /Question about visiting|sender@example.com/);

    for (const [incoming, expected] of [
      [null, 'New message (no subject)'],
      [' \r\n\t ', 'New message (no subject)'],
      ['🎱'.repeat(121), '🎱'.repeat(120)],
    ]) {
      const id = await addMail('message', { subject: incoming });
      const [job] = await query('select subject from public.notification_outbox where event_key = $1',
        ['inbound_email:' + id + ':' + uid(2)]);
      assert.equal(job.subject, 'Club Info, Support: ' + expected);
    }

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

test('retiring automatic forwarding preserves historical usage, private aliases and shared mail', async () => {
  const db = new PGlite();
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  const value = async (sql, params) => Object.values((await query(sql, params))[0])[0];
  const member = uid(5), actor = uid(105), webmaster = uid(107), alias = 'fixture@snhpinballclub.com', board = 'board@snhpinballclub.com';
  try {
    await installInbox(db);
    await db.exec(`
      create table public.operations_job_runs (
        id uuid primary key default gen_random_uuid(), job text not null,
        started_at timestamptz not null default now(), finished_at timestamptz, status text not null default 'running',
        result jsonb not null default '{}', error text
      );
      create table public.audit_log (
        module text, action text, actor_user_id uuid, entity_type text, entity_id text,
        old_data jsonb, new_data jsonb, metadata jsonb, id uuid primary key default gen_random_uuid(), created_at timestamptz default now()
      );
      create function private.snh_require_operations_admin() returns void language plpgsql as $$
      begin
        if not exists(select 1 from public.members m join public.member_roles r on r.member_id=m.id
          where m.user_id=auth.uid() and r.role_slug='club_admin') then
          raise exception 'access denied' using errcode='42501';
        end if;
      end $$;
    `);
    await db.exec(`
      alter table public.notification_outbox
        add column manual_retry_allowance boolean not null default false,
        add column delivery_deadline_at timestamptz not null default 'infinity';
      create function private.snh_notification_rolling_limit() returns integer language sql as $$ select 100 $$;
    `);
    const budget = await readMigration('20261127163333_notification_dispatch_readiness.sql');
    await db.exec(budget.slice(budget.indexOf('create or replace function public.snh_notification_live_status'),
      budget.indexOf('-- Retain just the latest incident')));
    await db.exec(await readMigration('20261205155951_email_forwarding_aliases.sql'));
    await db.exec(await readMigration('20261205223934_rescue_unassigned_mail.sql'));
    await db.exec(await readMigration('20261212182107_email_alias_audit_labels.sql'));
    await db.exec((await readMigration('20261205230000_feature_flag_foundation.sql'))
      .split('create function private.snh_list_feature_flags')[0]);
    await db.exec(await readMigration('20261222201355_inbox_threads.sql'));
    await db.exec(await readMigration('20261222214124_inbox_sent_mail.sql'));
    await db.exec(await readMigration('20261223020010_historical_inbox_replies.sql'));
    await db.exec(await readMigration('20261223035400_inbox_reply_evidence.sql'));
    await query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())', [actor, 'verified@example.org']);
    await query("insert into public.members(id,user_id,display_name) values ($1,$2,'Fixture Member')", [member, actor]);
    await query("insert into public.member_roles values ($1,'club_admin')", [member]);
    await query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())', [webmaster, 'operator@example.org']);
    await query("insert into public.members(id,user_id,display_name) values ($1,$2,'Fixture Webmaster')", [uid(7), webmaster]);
    await query("insert into public.member_roles values ($1,'club_admin')", [uid(7)]);

    await db.exec(await readMigration('20261224010000_alias_member_labels.sql'));
    await db.exec(await readMigration('20261229181759_inbox_receiving_address.sql'));
    await db.exec(await readMigration('20261229192130_directory_routing.sql'));
    await db.exec(await readMigration('20261229195604_alias_notices.sql'));
    await db.exec(await readMigration('20261229223000_cloudflare_alias_verification.sql'));
    await db.exec(await readMigration('20261230010000_delete_directory_alias.sql'));
    await db.exec(await readMigration('20261231010811_route_health.sql'));
    await db.exec('begin');
    const health = () => value('select public.snh_route_health()');
    await assert.rejects(health(), {code:'42501'});
    await db.exec('rollback; begin');
    await query("select set_config('request.jwt.claim.sub',$1,true)", [actor]);
    await db.exec(`insert into private.snh_routing_state(address,status)
      select address,'pending' from jsonb_to_recordset(public.snh_routing_snapshot(null)) as d(address text)`);
    const healthy = await health();
    assert.ok(healthy.total > 0);
    assert.deepEqual(healthy, {total:healthy.total, stale:0, problems:0});
    await db.exec("update private.snh_routing_state set status='conflict'");
    assert.deepEqual(await health(), healthy);
    await db.exec("update private.snh_routing_state set problem_since=now()-interval '21 minutes'");
    await db.exec("update private.snh_routing_state set status='error',checked_at=now()");
    assert.equal((await health()).problems, healthy.total);
    await db.exec("update private.snh_routing_state set status='active',checked_at=now()-interval '31 minutes'");
    assert.deepEqual(await health(), {...healthy, stale:healthy.total});
    await db.exec("update private.snh_routing_state set checked_at=now()");
    assert.deepEqual(await health(), healthy);
    await db.exec('rollback');
    const directory = (edit, webmaster) => value('select public.snh_alias_directory($1,$2)', [edit, webmaster]);
    const save = (address, options = {}) => value(
      'select public.snh_save_alias($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [address, options.member ?? null, options.destination ?? null, options.label ?? null,
        options.enabled ?? true, options.confirm ?? false, options.revision ?? null, actor, options.webmaster ?? false]);
    const revision = async address => (await directory(true, true)).aliases.find(route => route.address === address).revision;
    const receive = (id, recipients) => query(
      "select public.snh_route_inbound_email($1,null,'sender@example.org',$2,'fixture subject',now())",
      [uid(id), recipients]);
    const claim = () => value('select public.snh_claim_email_forward()');
    const finish = (job, outcome, provider = null) => query('select public.snh_finish_email_forward($1,$2,$3,$4,$5)',
      [job.id, job.attempt, outcome, provider, webmaster]);
    const ageLease = job => query("update public.operations_job_runs set result=result-'available_at' where id=$1", [job.id]);

    await db.exec('set role authenticated');
    await assert.rejects(directory(true, true), { code: '42501' });
    await assert.rejects(value('select public.snh_routing_snapshot()'), { code: '42501' });
    await assert.rejects(value('select public.snh_operations_forward_usage()'), { code: '42501' });
    await assert.rejects(save(alias, { member }), { code: '42501' });
    await db.exec('reset role');

    await db.exec('begin');
    for (const id of [901, 902]) {
      await query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())', [uid(id), `alias${id}@example.org`]);
      await query('insert into public.members(id,user_id,display_name) values ($1,$1,$2)', [uid(id), `alias${id}@example.org`]);
    }
    const choices = (await directory(true, true)).members;
    const lease = uid(998);
    assert.ok(await value('select public.snh_routing_snapshot($1)', [lease]));
    assert.equal(await value('select public.snh_routing_snapshot($1)', [uid(999)]), null);
    assert.equal(await value("select public.snh_routing_finish($1,'[]')", [uid(999)]), false);
    assert.equal(await value("select public.snh_routing_finish($1,'[]')", [lease]), true);
    assert.equal(choices.find(c => c.id === member).name, 'Fixture Member — verified@example.org');
    assert.equal(choices.find(c => c.name === 'Club member — alias901@example.org').id, uid(901));
    const selected = choices.find(c => c.name === 'Club member — alias902@example.org');
    assert.equal(await save(alias, { member: selected.id }), true);
    assert.equal((await directory(true, true)).aliases.find(a => a.address === alias).member_id, uid(902));
    assert.deepEqual((await directory(false, false)).members, []);
    await db.exec('rollback');

    assert.equal(await save(alias, { member }), true);
    const version = await revision(alias);
    const notice = (kind, provider=null, email='verified@example.org') => value(
      'select public.snh_routing_notice($1,$2,$3,$4,$5,$6)', [lease,alias,version,email,kind,provider]);
    await assert.rejects(notice('intro'), /configuration changed/);
    await value('select public.snh_routing_snapshot($1)', [lease]);
    await assert.rejects(notice('intro',null,'someone@example.org'), /configuration changed/);
    const intro = await notice('intro');
    assert.equal(intro.accepted,false);
    assert.deepEqual(await notice('intro'),intro);
    assert.equal((await notice('intro',uid(994))).accepted,true);
    assert.equal((await notice('intro')).accepted,true);
    assert.notEqual((await notice('active')).id,intro.id);
    await value("select public.snh_routing_finish($1,'[]')", [lease]);
    assert.deepEqual((await directory(false, false)).aliases, [{ address: alias, name: 'Fixture Member' }]);
    assert.deepEqual((await directory(false, false)).members, []);
    assert.equal((await directory(false, false)).shared.length, 3);
    await query("select set_config('request.jwt.claim.sub',$1,false)", [actor]);
    assert.equal(await value('select public.snh_has_my_email_alias()'), true);
    await query("select set_config('request.jwt.claim.sub',$1,false)", [uid(106)]);
    assert.equal(await value('select public.snh_has_my_email_alias()'), false);
    const aliasAudit = () => query("select old_data,new_data,metadata from audit_log where action='alias_saved' and entity_id=$1", [alias]);
    assert.equal((await aliasAudit())[0].metadata.alias_destination_labels.after, 'Fixture Member');
    assert.equal(await save(alias, { member: uid(7), revision: await revision(alias) }), true);
    const reassigned = (await aliasAudit()).find(entry => entry.metadata.alias_event === 'reassigned');
    assert.deepEqual(reassigned.metadata.alias_destination_labels, {before:'Fixture Member',after:'Fixture Webmaster'});
    assert.equal(reassigned.old_data.member_id, member);
    assert.equal(reassigned.new_data.member_id, uid(7));
    assert.equal(await save(alias, { member: uid(7), enabled:false, revision:await revision(alias) }), true);
    assert.ok((await aliasAudit()).some(entry => entry.metadata.alias_event === 'disabled'));
    assert.equal(await save(alias, { member, revision: await revision(alias) }), true);
    assert.equal(await save(board, { destination: 'board@example.org', label: 'Board mailbox' }), false);
    assert.equal(await save(board, { destination: alias, label: 'Board mailbox', webmaster: true }), false);
    assert.equal(await save(board, { destination: 'team@where.resend.app', label: 'Board mailbox', webmaster: true }), false);
    assert.equal(await save(board, { destination: 'board@example.org', label: 'Board mailbox', webmaster: true }), true);
    assert.equal((await directory(false, false)).aliases.length, 1);
    const boardRevision = await revision(board);
    const confirm = { destination: '', label: 'Board mailbox', webmaster: true, confirm: true, revision: boardRevision };
    assert.equal(await save(board, confirm), false);
    const snapshot = await value('select public.snh_routing_snapshot($1)', [lease]);
    assert.equal(snapshot.find(r => r.address === board).destination, 'board@example.org');
    const finishBoard = () => value('select public.snh_routing_finish($1,$2)', [lease,
      JSON.stringify([{address:board,revision:boardRevision,status:'active',rule:'board-rule'}])]);
    await value("select public.snh_routing_notice($1,$2,$3,$4,'intro')", [lease,board,boardRevision,'board@example.org']);
    assert.equal(await finishBoard(), true);
    assert.equal((await directory(false, false)).aliases.length, 2);
    assert.equal(await revision(board), boardRevision);
    assert.equal(await value('select status from private.snh_routing_state where address=$1',[board]), 'active');
    assert.equal(await save(board, { destination: 'new-board@example.org', label: 'Board mailbox', webmaster: true,
      revision: await revision(board) }), true);
    const updated = (await directory(true, true)).aliases.find(route => route.address === board);
    await value('select public.snh_routing_snapshot($1)', [lease]);
    assert.equal(updated.enabled, true);
    assert.equal(updated.tested || updated.confirmed, false);
    assert.equal(await finishBoard(), true);
    assert.equal((await directory(false, false)).aliases.length, 1);
    assert.equal(await value('select enabled from private.snh_email_aliases where address=$1',[board]), false);
    assert.equal(await save(board, confirm), false);

    await query('select public.snh_set_inbox_alert_recipient($1,$2)', [support, member]);
    await receive(30, [alias, support, 'Name <FIXTURE+extra@snhpinballclub.com>']);
    await receive(30, [alias, support]);
    await receive(31, [board]);
    await receive(32, ['stranded@snhpinballclub.com']);
    await receive(33, [board, 'other@snhpinballclub.com']);
    assert.deepEqual(await query('select recipients from public.snh_inbound_email order by id'), [
      { recipients: [support] },
      { recipients: ['stranded@snhpinballclub.com'] },
    ]);
    await query("update public.snh_inbound_email set classification='message' where resend_id=$1", [uid(30)]);
    assert.equal(await value("select count(*)::integer from public.notification_outbox where kind='inbound_email'"), 1);

    const inboundId = async (providerId) => value('select id from public.snh_inbound_email where resend_id=$1', [providerId]);
    const stranded = await inboundId(uid(32));
    const sharedId = await inboundId(uid(30));
    const rescue = (id, destination = 'rescued@example.org') =>
      value('select public.snh_claim_inbox_rescue($1,$2,$3)', [id, webmaster, destination]);
    const finishRescue = (lease, outcome, provider = null) =>
      value('select public.snh_finish_inbox_rescue($1,$2,$3,$4)', [stranded, lease, outcome, provider]);
    assert.deepEqual(await query('select id from public.snh_unassigned_inbox()'), [{ id: stranded }]);
    await db.exec('set role authenticated');
    await assert.rejects(rescue(stranded), { code: '42501' });
    await assert.rejects(query('select * from public.snh_unassigned_inbox()'), { code: '42501' });
    await db.exec('reset role');
    assert.equal((await rescue(sharedId)).outcome, 'unavailable');
    assert.equal((await rescue(stranded, support)).outcome, 'invalid_destination');
    const rescueClaim = await rescue(stranded);
    assert.equal(rescueClaim.outcome, 'claimed');
    assert.equal(rescueClaim.resend_id, uid(32));
    assert.equal((await rescue(stranded)).outcome, 'in_progress');
    assert.equal(await finishRescue(uid(123), 'accepted', 'stale-provider'), false);
    assert.equal(await finishRescue(rescueClaim.lease, 'retrying'), true);
    assert.equal((await rescue(stranded, 'changed@example.org')).outcome, 'destination_changed');
    const rescueRetry = await rescue(stranded);
    assert.equal(await finishRescue(rescueRetry.lease, 'accepted', 'rescue-provider'), true);
    assert.equal((await rescue(stranded)).outcome, 'already_forwarded');
    assert.equal(await value('select forwarded_at is not null from public.snh_unassigned_inbox() where id=$1', [stranded]), true);
    assert.deepEqual(await query("select actor_user_id,new_data from public.audit_log where action='inbox_rescue_finished' order by created_at"),
      [{ actor_user_id: webmaster, new_data: { outcome: 'retrying' } },
       { actor_user_id: webmaster, new_data: { outcome: 'accepted' } }]);

    const first = await claim();
    assert.equal(first.destination, 'verified@example.org');
    assert.equal(await claim(), null);
    assert.equal(await value('select public.snh_prepare_email_forward($1,$2,$3)', [first.id, first.attempt, first.destination]), 'ready');
    await finish(first, 'retrying');
    await ageLease(first);
    const retry = await claim();
    assert.equal(retry.id, first.id);
    assert.equal(retry.attempt, 2);
    await finish(first, 'accepted', 'stale-id');
    await finish(retry, 'accepted', 'provider-1');
    assert.equal(await value("select public.snh_record_forward_bounce('provider-1',$1)", [webmaster]), true);
    assert.equal(await value("select public.snh_record_forward_bounce('provider-1',$1)", [webmaster]), true);
    const alerts = await query("select recipient_email,subject,body from public.notification_outbox where kind='email_forward_failure'");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].recipient_email, 'operator@example.org');
    assert.match(alerts[0].body, new RegExp(first.id));
    assert.doesNotMatch(JSON.stringify(alerts), /fixture subject/);

    await receive(34, [alias]);
    const next = await claim();
    await query('update auth.users set email_confirmed_at=null where id=$1', [actor]);
    assert.equal(await value('select public.snh_prepare_email_forward($1,$2,$3)', [next.id, next.attempt, next.destination]), 'ineligible');
    await ageLease(next);
    const ineligible = await claim();
    assert.equal(ineligible.outcome, 'ineligible');
    await finish(ineligible, 'ineligible');
    assert.equal(await value("select count(*)::integer from public.notification_outbox where kind='email_forward_failure'"), 2);
    assert.deepEqual((await directory(false, false)).aliases, []);
    assert.equal(await save(alias, { member, enabled: false, revision: await revision(alias) }), true);

    await query("select set_config('request.jwt.claim.sub',$1,false)", [actor]);
    const usage = await value('select public.snh_operations_forward_usage()');
    assert.equal(usage.forwards_24h, 1);
    assert.deepEqual(usage.aliases.find(item => item.address === alias),
      { address: alias, enabled: false, accepted: 1, bounces: 1, failures: 1 });
    const log = await value("select public.snh_operations_system_log('email_unassigned')");
    assert.equal(log.length, 2);
    assert.ok(log.every(run => run.outcome === 'unassigned' && run.subject === 'fixture subject'));
    assert.equal((await value('select public.snh_operations_email_event($1)', [first.id])).alias, alias);
    const remove = (rev, rule='board-rule') => value(
      'select public.snh_routing_delete_alias($1,$2,$3,$4,$5)', [lease,board,rev,rule,actor]);
    const current = await revision(board);
    assert.equal(await remove(current), false);
    await value('select public.snh_routing_snapshot($1)', [lease]);
    assert.equal(await remove(boardRevision), false);
    assert.equal(await remove(current,'other'), false);
    assert.equal(await remove(current), true);
    assert.equal((await directory(true,true)).aliases.some(row => row.address === board), false);
    assert.ok(await revision(alias));
    assert.equal(await value('select count(*)::int from private.snh_routing_state where address=$1',[board]), 0);
    assert.equal(await value("select count(*)::int from public.audit_log where entity_id=$1 and metadata->>'alias_event'='deleted'",[board]),1);
    assert.equal(await save(board, {destination:'other@example.org',label:'New',webmaster:true}),true);
    assert.notEqual(await revision(board),current);
    assert.doesNotMatch(JSON.stringify(await query('select * from public.audit_log')), /fixture subject|board@example/);
    await db.exec('reset role');
    // The preceding pre-upgrade fixtures supply real forwarding history for this migration.
    const oldJobs = await value("select count(*) from public.operations_job_runs where job='email_forward'");
    await db.exec(await readMigration('20261231015000_retire_alias_worker.sql'));
    assert.equal(await value("select to_regprocedure('public.snh_claim_email_forward()')"), null);
    await receive(711, [board]);
    await receive(712, ['Name <FIXTURE+extra@snhpinballclub.com>']);
    await receive(713, [board, support, alias, support]);
    await receive(713, [board, support]);
    await receive(714, ['new-unknown@snhpinballclub.com']);
    assert.deepEqual(await query('select recipients from public.snh_inbound_email where resend_id in ($1,$2,$3,$4) order by resend_id',
      [uid(711),uid(712),uid(713),uid(714)]), [{recipients:[support]}, {recipients:['new-unknown@snhpinballclub.com']}]);
    assert.equal(await value("select count(*) from public.operations_job_runs where job='email_forward'"), oldJobs);
    assert.equal((await value("select public.snh_operations_email_event($1)", [first.id])).alias, alias);
    await verifyMirror(db, value, stranded);
  } finally {
    await db.close();
  }
});

async function verifyMirror(db, value, stranded) {
  const url = 'https://eptbdrwmcwogxcjleudv.supabase.co';
  const client = { async rpc(name, args) {
    const keys = Object.keys(args);
    await db.query('select public.' + name + '(' + keys.map((key,i) => key+' => $'+(i+1)).join(',') + ')',
      Object.values(args).map(v => Array.isArray(v) ? JSON.stringify(v) : v));
    return {};
  }};
  const page = (attention=false) => value('select public.snh_inbox_conversations($1,false,null)', [attention]);
  await db.exec('set role authenticated');
  await assert.rejects(page(), {code:'42501'});
  await assert.rejects(value("select public.snh_sent_preview('bad')"), {code:'42501'});
  await db.exec('set role service_role');
  const before = await page();
  assert.ok(before.mailboxes.every(b => b.stale && b.unread === null));
  assert.equal(before.rows.find(m => m.id === stranded).attention, false);
  await assert.rejects(loadInboxFixtures(client,'https://production.example.com',false));
  await loadInboxFixtures(client,url,false);
  const first = await page();
  assert.equal(first.attention,before.attention+5);
  assert.equal(first.rows.filter(m => m.history).length,10);
  assert.deepEqual(first.mailboxes.map(b => b.unread),[0,1,0]);
  const sent = first.rows.find(m => m.folder === 'sent');
  assert.equal(sent.attention,false);
  assert.equal(sent.id,null);
  assert.deepEqual(sent.history[0].recipients,['guest@example.test']);
  assert.equal(sent.history[0].sender,support);
  const lookup = ref => value('select public.snh_sent_preview($1)',[ref]);
  assert.equal((await lookup(sent.history[0].previewRef)).address,support);
  assert.equal(await lookup('wrong'),null);
  const older = await value('select public.snh_inbox_conversations(false,false,$1,$2)',[sent.cursorTime,sent.cursorKey]);
  assert.deepEqual(older.rows,first.rows.slice(first.rows.indexOf(sent)+1));
  const pending = (await page(true)).rows.filter(m => m.history);
  assert.deepEqual(pending.map(m => m.history[0].subject.split('] ')[1]).sort(),['Forward','Invitation answered','Read','Reopened','Unread']);
  assert.equal(pending.find(m => m.history.length === 3).history[1].replied,true);
  // Remove dashboard evidence without changing the historical messages.
  await db.exec('reset role; delete from private.snh_inbox_sends');
  assert.equal((await page()).attention,first.attention);
  assert.equal((await page(true)).rows.find(m => m.history?.length === 3).history[1].replied,true);
  await db.exec("update private.snh_inbox_threads set messages=jsonb_set(messages,'{1,at}',to_jsonb('2026-12-24T00:00:00Z'::text)) where messages->0->>'subject' like '%] Responded'");
  assert.equal((await page()).attention,first.attention);
  const evidence = await db.query("select thread_id,messages->1->>'id' as email from private.snh_inbox_threads where messages->0->>'subject' like '%] Responded'");
  const {thread_id,email}=evidence.rows[0];
  const record = (source,draft,kind=null,parent=null) => db.query(
    'select public.snh_inbox_send_evidence($1,$2,$3,$4,$5,$6,$7)',[support,thread_id,email,source,draft,kind,parent]);
  await db.exec('set role authenticated');
  await assert.rejects(record('system',null),{code:'42501'});
  await db.exec('set role service_role');
  await record('system',null);
  await record('system',null);
  assert.equal((await page()).attention,first.attention);
  await record('agent',uid(99),'reply');
  assert.equal((await page()).attention,first.attention+1);
  assert.equal((await value('select public.snh_inbox_page(true,false,null)')).attention,first.attention+1);
  await db.exec('reset role; delete from private.snh_inbox_send_evidence');
  await record('dashboard',uid(99),'standalone');
  await record('system',null);
  assert.equal((await page()).attention,first.attention+1);
  await db.exec('delete from private.snh_inbox_send_evidence');
  await record('dashboard',uid(99),'reply',uid(77));
  assert.equal((await page()).attention,first.attention+1);
  await db.exec('delete from private.snh_inbox_send_evidence');
  await db.exec('set role service_role');
  await loadInboxFixtures(client,url,false);
  await loadInboxFixtures(client,url,true);
  const stale = await page();
  assert.equal(stale.attention,first.attention);
  assert.ok(stale.mailboxes.every(b => b.stale));
  assert.deepEqual(stale.mailboxes.map(b => b.unread),[0,1,0]);
  await loadInboxFixtures(client,url,false);
  assert.equal((await page()).rows.length,first.rows.length);
  assert.ok((await page()).mailboxes.every(b => !b.stale));
}
