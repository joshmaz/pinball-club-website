import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const db = new PGlite();
const uid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const sql = text => db.exec(text);
const query = async text => (await db.query(text)).rows;
const migration = async name => sql(await readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
try {
 await sql(`create role anon; create role authenticated; create role service_role bypassrls;
 create schema auth; create schema private;
 create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 create table members(id uuid primary key,user_id uuid,email text,display_name text,first_name text,last_name text);
 create table member_roles(member_id uuid,role_slug text);
 create table audit_log(id uuid primary key default gen_random_uuid(),created_at timestamptz default now(),metadata jsonb,module text,action text,actor_user_id uuid,entity_type text,entity_id text,old_data jsonb,new_data jsonb);
 insert into members values('${uid(1)}','${uid(1)}','admin@example.com',null,null,null),('${uid(2)}','${uid(2)}','member@example.com',null,null,null);
 insert into member_roles values('${uid(1)}','club_admin'),('${uid(2)}','membership_admin');`);
 await migration('20260924130000_notification_foundation.sql');
 await migration('20260928150000_external_api_cache.sql');
 await sql("update external_api_cache_policies set ttl_seconds=99 where provider='matchplay' and policy='event'");
 await migration('20260928160000_operations.sql');
 await migration('20261117220000_staging_notification_queue_controls.sql');
 await migration('20261117232037_operations_messages_acl.sql');
 await migration('20261213152619_operations_pintips_last_success.sql');
 await migration('20261213231849_import_run_audit_history.sql');
 await sql(`insert into audit_log (id,module,action,metadata) values
 ('${uid(20)}','games','import','{"job":"pinballmap_ingest","run_id":"${uid(30)}"}'),
 ('${uid(21)}','games','import','{"job":"pinballmap_ingest","run_id":"${uid(30)}","automated":true}'),
 ('${uid(22)}','games','import','{"job":"pintips_import","run_id":"${uid(31)}"}'),
 ('${uid(23)}','operations','update','{"job":"cache_cleanup","run_id":"${uid(30)}"}');`);
 await sql(`insert into operations_job_runs(job,status,started_at,finished_at,result) values
 ('pintips_import','succeeded',now()-interval '4 days',now()-interval '4 days','{"tips":5}'),
 ('pintips_import','succeeded',now()-interval '3 days',now()-interval '3 days','{"tips":8}'),
 ('pintips_import','failed',now()-interval '2 days',now()-interval '2 days','{}'),
 ('pintips_import','running',now()-interval '1 day',null,'{}'),
 ('pinballmap_ingest','succeeded',now(),now(),'{"tips":99}');`);
 assert.equal((await query('select count(*)::int n from external_api_cache_policies'))[0].n,1,'custom values survive migration');
 for (const role of ['anon','authenticated']) {
   await sql(`set role ${role}; set request.jwt.claim.sub='${uid(2)}'`);
   for (const statement of ['select snh_operations_snapshot()','select snh_operations_pintips_last_success()',
    `select snh_import_run_audit_history('${uid(30)}')`,"select snh_operations_policy('matchplay','event',2)",
    'select snh_operations_messages()',`select snh_operations_retry('${uid(10)}')`,'select snh_operations_cleanup()',
    'select snh_operations_dispatch_request()','select * from operations_job_runs','select * from notification_outbox',
    'select * from external_api_cache','select * from integration_status','select * from external_api_cache_policies',
    'select cleanup_external_api_search_cache()']) await assert.rejects(query(statement),/permission denied|not authorized/);
   await sql('reset role');
 }
 await sql(`set role authenticated; set request.jwt.claim.sub='${uid(1)}'`);
 assert.equal((await query('select snh_operations_pintips_last_success() as run'))[0].run.result.tips,8);
 const mapChanges=(await query(`select snh_import_run_audit_history('${uid(30)}') as rows`))[0].rows;
 assert.deepEqual(mapChanges.map(row=>row.id),[uid(21),uid(20)]);
 const older=(await query(`select snh_import_run_audit_history('${uid(30)}','${mapChanges[0].created_at}','${uid(21)}') as rows`))[0].rows;
 assert.deepEqual(older.map(row=>row.id),[uid(20)]);
 assert.deepEqual((await query(`select snh_import_run_audit_history('${uid(31)}') as rows`))[0].rows.map(row=>row.id),[uid(22)]);
 assert.deepEqual((await query(`select snh_import_run_audit_history('${uid(32)}') as rows`))[0].rows,[]);
 let snapshot=(await query('select snh_operations_snapshot() s'))[0].s;
 assert.equal(snapshot.policies.find(p=>p.provider==='matchplay' && p.policy==='event').seconds,99);
 await query("select snh_operations_policy('matchplay','event',42)");
 await query("select snh_operations_policy('matchplay','force_refresh_minimum',60)");
 for(const statement of ["select snh_operations_policy('evil','event',1)","select snh_operations_policy('matchplay','event',0)","select snh_operations_policy('matchplay','event',604801)"])
 await assert.rejects(query(statement),/Invalid cache policy/);
 await query("select snh_operations_policy('matchplay','event',null)");
 snapshot=(await query('select snh_operations_snapshot() s'))[0].s;
 assert.equal(snapshot.policies.find(p=>p.provider==='matchplay' && p.policy==='event').seconds,7200);
 assert.equal(snapshot.policies.find(p=>p.provider==='matchplay' && p.policy==='event').overridden,false);
 await sql('reset role');
 await sql(`insert into notification_outbox(id,event_key,kind,recipient_member_id,recipient_email,subject,body,status,attempts) values
 ('${uid(10)}','test','member_signup','${uid(1)}','admin@example.com','subject','body','failed',3),
 ('${uid(11)}','old','member_signup','${uid(1)}','admin@example.com','subject','body','failed',3);
 update notification_outbox set created_at=now()-interval '24 hours' where id='${uid(11)}';
 set role authenticated;`);
 await query(`select snh_operations_retry('${uid(10)}')`);
 await assert.rejects(query(`select snh_operations_retry('${uid(10)}')`),/no longer eligible/);
 await assert.rejects(query(`select snh_operations_retry('${uid(11)}')`),/no longer eligible/);
 await sql('reset role; set role service_role');
 const claimed=(await query('select * from snh_claim_notification()'))[0];
 assert.equal(claimed.id,uid(10)); assert.equal(claimed.attempts,4); assert.equal(claimed.manual_retry_allowance,false);
 assert.equal((await query('select * from snh_claim_notification()')).length,0,'cannot double claim');
 await query(`select snh_finish_notification('${uid(10)}','${claimed.lease_id}','failed',null,'Resend HTTP 500')`);
 await sql('reset role');
 assert.equal((await query(`select status from notification_outbox where id='${uid(10)}'`))[0].status,'failed');
 await sql(`insert into external_api_cache values
 ('matchplay','search','old','{}',now()-interval '10 days',now()-interval '8 days'),
 ('matchplay','search','recent','{}',now()-interval '2 days',now()-interval '1 day'),
 ('matchplay','event','event','{}',now()-interval '10 days',now()-interval '8 days');
 set role authenticated;`);
 assert.equal((await query('select snh_operations_cleanup() n'))[0].n,1);
 await query('select snh_operations_dispatch_request()');
 snapshot=(await query('select snh_operations_snapshot() s'))[0].s;
 assert.equal(snapshot.jobs.find(run=>run.job==='cache_cleanup').status,'succeeded'); assert.equal(snapshot.cache.total,2);
 const messages=(await query('select snh_operations_messages() m'))[0].m;
 assert.equal(messages.length,2); assert.equal(messages[0].body,'body');
 await assert.rejects(query("select snh_operations_messages('invalid')"),/Invalid message filter/);
 await sql('reset role');
 const audits=await query("select * from audit_log where module='operations' and metadata is null");
 assert.equal(audits.length,6); assert.ok(audits.every(a=>a.actor_user_id===uid(1)));
 // Mutation and audit must commit together.
 await sql("alter table audit_log add constraint reject_audit check(action<>'update') not valid");
 await sql('set role authenticated');
 await assert.rejects(query("select snh_operations_policy('matchplay','event',7)"),/reject_audit/);
 snapshot=(await query('select snh_operations_snapshot() s'))[0].s;
 assert.equal(snapshot.policies.find(p=>p.provider==='matchplay' && p.policy==='event').seconds,7200);
 // Exercise a real deletion failure: payload deletion rolls back, failure remains visible.
 await sql('reset role');
 await migration('20260928170000_operations_cleanup_failures.sql');
 await sql(`insert into external_api_cache values ('matchplay','search','failure-test','{}',now()-interval '10 days',now()-interval '8 days');
 create function fail_cleanup_test() returns trigger language plpgsql as $$ begin raise exception 'private provider detail'; end; $$;
 create trigger fail_cleanup before delete on external_api_cache for each row execute function fail_cleanup_test();
 set role authenticated;`);
 assert.equal((await query('select snh_operations_cleanup() n'))[0].n,-1);
 await sql('reset role');
 const failed=(await query("select * from operations_job_runs where job='cache_cleanup' and status='failed'"))[0];
 assert.equal(failed.result.removed,0); assert.ok(!failed.error.includes('private'));
 assert.equal((await query("select count(*)::int n from external_api_cache where cache_key='failure-test'"))[0].n,1);
 assert.equal((await query("select count(*)::int n from audit_log where action='cleanup_failed'"))[0].n,1);
 await sql('drop trigger fail_cleanup on external_api_cache; set role authenticated');
 assert.equal((await query('select snh_operations_cleanup() n'))[0].n,1);
 console.log('PASS Operations: role boundaries, override/reset, validation, transactional audit, safe retry/claim, cleanup and snapshot.');
} finally { await db.close(); }
