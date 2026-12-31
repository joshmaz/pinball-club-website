import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
const uid=n=>`00000000-0000-0000-0000-${String(n).padStart(12,'0')}`;
const source=name=>readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8');
test('Pinball Map Operations: actual changes, rollback, partial failures, authorization and alerts',async()=>{
 const db=new PGlite();
 const q=async(sql,args=[]) => (await db.query(sql,args)).rows;
 try {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
   create schema auth; create schema private;
   create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
   create function auth.jwt() returns jsonb language sql as $$select jsonb_build_object('role',current_setting('request.jwt.claim.role',true))$$;
   create table members(id uuid primary key,user_id uuid,email text,display_name text,first_name text,last_name text);
   create table member_roles(member_id uuid,role_slug text);
   create table audit_log(id uuid primary key default gen_random_uuid(),created_at timestamptz default now(),module text,action text,actor_user_id uuid,entity_type text,entity_id text,old_data jsonb,new_data jsonb,metadata jsonb);
   insert into members values('${uid(1)}','${uid(1)}','admin@example.com','Josh',null,null),('${uid(2)}','${uid(2)}','other@example.com',null,null,null);
   insert into member_roles values('${uid(1)}','club_admin'),('${uid(2)}','games_admin');
   create schema cron; create table cron.job(jobid integer,jobname text,active boolean,schedule text);
   insert into cron.job values(1,'pinballmap-ingest-every-6h',true,'0 */6 * * *');
   create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
   create function public.snh_member_has_games_access() returns boolean language sql as $$select auth.uid() is not null$$;
   create table public.publishing_discord(entry_id uuid primary key,snapshot jsonb,
     status text,updated_at timestamptz default now(),leased_at timestamptz,lease_id uuid,
     message_id text,channel_id text,last_error text,revision integer default 1,attempts integer default 0);
   create table private.membership_daily_snapshots(snapshot_date date primary key,account_count integer);
   create function private.snh_capture_membership_snapshot_core() returns void language sql as $$
     insert into private.membership_daily_snapshots values ((now() at time zone 'America/New_York')::date,1)
     on conflict do nothing $$;
   create schema vault; create table vault.decrypted_secrets(name text,decrypted_secret text);
   create schema net; create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds integer) returns bigint language sql as $$select 1::bigint$$;`);
  await db.exec(await source('20260924130000_notification_foundation.sql'));
  await db.exec(await source('20260928150000_external_api_cache.sql'));
  await db.exec(await source('20260928160000_operations.sql'));
  const catalog=await source('20260501103000_games_catalog.sql');
  const schema=catalog.slice(catalog.indexOf('create table if not exists public.games ('),catalog.indexOf('create table if not exists public.game_sale_listings'));
  await db.exec(schema+`alter table games add column deleted_at timestamptz;
   create unique index stint_key on game_location_stints(game_id,pinball_map_location_id,joined_club_date) where pinball_map_location_id is not null and joined_club_date is not null;
   create table club_issues(id uuid primary key default gen_random_uuid(),game_id uuid,title text,body text,status text,created_at timestamptz,updated_at timestamptz,submitted_at timestamptz,created_by uuid,submission_origin text);
   alter table club_issues add column public_summary text;
   create table club_issue_import_keys(source text,source_key text,club_issue_id uuid,primary key(source,source_key));
   create function private.snh_pinballmap_resolve_game_for_condition(integer,text,timestamptz) returns uuid language sql as $$select id from games limit 1$$;
   create function private.snh_audit_game(text,text,text,jsonb,jsonb,jsonb) returns void language sql as $$select$$;`);
  await db.exec(await source('20260921160000_pinballmap_manual_audit_actor.sql'));
  const conditions=await source('20260524120000_club_issues_submission_provenance.sql');
  await db.exec(conditions.slice(conditions.indexOf('create or replace function public.snh_pinballmap_import_conditions'),conditions.indexOf('-- ---------------------------------------------------------------------------',conditions.indexOf('create or replace function public.snh_pinballmap_import_conditions'))));
  const images=await source('20260916100000_game_images.sql');
  await db.exec(images.slice(images.indexOf('create table public.game_images ('),images.indexOf('create index')));
  await db.exec('create unique index game_images_source on game_images(game_id,source_type,source_key)');
  await db.exec(images.slice(images.indexOf('create or replace function public.snh_game_images_import_opdb')));
  await db.exec(await source('20261009010000_pinballmap_operations.sql'));
  await db.exec(await source('20261023050000_pinballmap_new_game_opdb_images.sql'));
  await db.exec(await source('20261026153013_opdb_primary_image_preference.sql'));
  await db.exec('create unique index one_primary on game_images(game_id) where is_primary');
  await db.exec(await source('20261007130000_pintips.sql'));
  await db.exec(await source('20261204013940_separate_audit_and_system_logging.sql'));
  await db.exec(await source('20261204025508_filter_operations_system_log_by_source.sql'));
  await db.exec('grant execute on function public.snh_pintips_finish(uuid,jsonb) to anon,authenticated');
  await db.exec(await source('20261209032234_refine_daily_job_logging.sql'));
  await db.exec(await source('20261211024500_game_ticket_audit_history.sql'));
  await db.exec(await source('20261211030230_pintips_game_audit_breakdown.sql'));
  await db.exec(await source('20261211161614_pinballmap_game_audit_summary.sql'));
  const reference=await source('20261112224344_game_reference_data.sql');
  await db.exec(reference.slice(reference.indexOf('create table public.opdb_reference_snapshots'),
    reference.indexOf('alter table public.opdb_reference_snapshots')));
  await db.exec("insert into opdb_reference_snapshots(id,source_url,storage_path,content_sha256,byte_size,entry_count,ipdb_mapping_count,status) values (gen_random_uuid(),'source','path',repeat('a',64),1,1,0,'succeeded')");
  await db.exec("insert into opdb_reference_entries(snapshot_id,opdb_id,opdb_group,name) select id,'Gmissing','Gmissing','Fantasy / Fairy' from opdb_reference_snapshots");
  await db.exec(await source('20261212165021_pintips_catalog_audit_and_system_details.sql'));
  await db.exec(await source('20261212172158_operations_system_log_filters.sql'));
  assert.deepEqual(await q(`select
    has_function_privilege('anon','public.snh_pintips_finish(uuid,jsonb)','execute') as anon,
    has_function_privilege('authenticated','public.snh_pintips_finish(uuid,jsonb)','execute') as authenticated,
    has_function_privilege('service_role','public.snh_pintips_finish(uuid,jsonb)','execute') as service_role`),
    [{anon:false,authenticated:false,service_role:true}]);
  for(const role of ['anon','authenticated']) {
   await db.exec(`set role ${role}; set request.jwt.claim.sub='${uid(2)}'`);
   for(const sql of ['select snh_operations_pinballmap()','select snh_operations_system_log()','select snh_operations_system_log_page()', "select snh_operations_system_log('pinballmap_ingest')",'select private.snh_enforce_log_retention()','select snh_pinballmap_begin()',`select snh_pinballmap_finish('${uid(9)}')`,
    `select snh_pinballmap_upsert_from_activity('{}')`,`select snh_pinballmap_import_conditions('{}')`,
    `select snh_pinballmap_import_images('${uid(9)}','Gtest','[]')`,'select * from operations_job_runs'])
    await assert.rejects(q(sql),/permission denied|not authorized/);
   await db.exec('reset role');
  }
  const begin=async()=>{
   await db.exec(`reset role; update operations_job_runs set started_at=started_at-interval '1 minute' where status<>'running'; set role service_role; set request.jwt.claim.role='service_role'`);
   return (await q('select snh_pinballmap_begin($1) id',[uid(1)]))[0].id;
  };
  const finish=(id,error=null,warning=null)=>q('select snh_pinballmap_finish($1,$2,$3)',[id,error,warning]);
  const result=async id=>{await db.exec('reset role');return (await q('select result from operations_job_runs where id=$1',[id]))[0].result;};
  const snapshot=async()=>{await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub='${uid(1)}'`);return (await q('select snh_operations_pinballmap() s'))[0].s;};
  let id=await begin(); assert.ok(id);
  assert.equal((await q('select snh_pinballmap_begin() id'))[0].id,null,'overlapping import rejected');
  const payload={run_id:id,manual_actor_user_id:uid(1),location_id:8908,location_address:'Club',updates:[],creates:[{slug:'rush',title:'Rush',opdbId:'Gtest',mapAtClub:true,locationStints:[{pinballMapLocationId:8908,address:'Club',joinedClubDate:'2026-01-01'}]}]};
  await q('select snh_pinballmap_upsert_from_activity($1)',[payload]);
  let r=await result(id);assert.equal(r.counts.games,1);assert.equal(r.counts.locations,1);
  await db.exec('set role service_role');
  const condition={run_id:id,rows:[{submissionId:'one',comment:'Needs repair',machineName:'Rush',machineId:1,createdAt:'2026-01-02'}]};
  await q('select snh_pinballmap_import_conditions($1)',[condition]);
  const image=[{sourceKey:'one',imageUrl:'https://example.com/image',sourceUrl:'https://example.com/source'}];
  await q('select snh_pinballmap_import_images($1,$2,$3)',[id,'Gtest',image]);
  await finish(id,null,'Image provider warning');
  r=await result(id);assert.equal(r.counts.conditions,1);assert.equal(r.counts.images,1);assert.equal(r.change_count,4);
  assert.ok(r.changes.every(c=>c.title==='Rush'));assert.ok(r.changes.some(c=>c.fields.includes('map_at_club')));
  let s=await snapshot();assert.equal(s.last_success.id,id);assert.equal(s.last_manual.actor,'Josh');assert.equal(s.schedule.enabled,true);
  const changed=id;
  const log=async()=> (await q('select snh_operations_system_log() as entries'))[0].entries;
  await db.exec("reset role; insert into operations_job_runs(job,started_at,status) select 'notification_dispatch',now()+interval '1 second','succeeded' from generate_series(1,21)");
  await snapshot();
  assert.ok((await log()).every(row=>row.job==='notification_dispatch'));
  const filtered=(await q("select snh_operations_system_log('pinballmap_ingest') as entries"))[0].entries;
  assert.equal(filtered.length,1);
  assert.equal(filtered[0].id,changed);
  assert.deepEqual((await q("select snh_operations_system_log('unused_source') as entries"))[0].entries,[]);
  await db.exec("reset role; delete from operations_job_runs where job='notification_dispatch'");
  await snapshot();
  assert.equal((await log()).find(row=>row.id===changed).severity,'warning');
  assert.equal((await log()).find(row=>row.id===changed).change_count,4);
  assert.equal((await q('select snh_pinballmap_ingest_status() s'))[0].s.ingest_summary.change_count,4);
  await db.exec('reset role');
  const audit=async run=>q("select * from audit_log where metadata->>'run_id'=$1",[run]);
  let entries=await audit(changed);
  assert.deepEqual(entries.map(row=>row.entity_type).sort(),['club_issue','game','game_image']);
  const arrival=entries.find(row=>row.entity_type==='game');
  assert.equal(arrival.metadata.catalog_event,'added');
  assert.equal(arrival.metadata.stints[0].after.joined_club_date,'2026-01-01');
  assert.ok(entries.every(row=>row.actor_user_id===uid(1)&&row.metadata.trigger==='manual'));
  assert.ok(entries.every(row=>!JSON.stringify(row).includes('Needs repair')));
  const ticketAudit = entries.find(row => row.entity_type === 'club_issue');
  assert.equal(ticketAudit.metadata.audit_format, 'field_changes_v1');
  assert.equal(ticketAudit.metadata.record_snapshot.game_title, 'Rush');
  assert.equal(ticketAudit.entity_id, (await q('select id from club_issues'))[0].id);
  id=await begin();
  const repeat={...payload,run_id:id,creates:[],updates:[{slug:'rush',title:'Rush',opdbId:'Gtest',mapAtClub:true,stint:{pinballMapLocationId:8908,address:'Club',joinedClubDate:'2026-01-01',leftClubDate:null}}]};
  await q('select snh_pinballmap_upsert_from_activity($1)',[repeat]);
  await q('select snh_pinballmap_import_conditions($1)',[{...condition,run_id:id}]);
  await q('select snh_pinballmap_import_images($1,$2,$3)',[id,'Gtest',image]);
  await finish(id);assert.equal((await result(id)).change_count,0,'repeated import counts zero actual changes');
  assert.deepEqual(await audit(id),[]);
  s=await snapshot();assert.equal((await log()).find(row=>row.id===id).change_count,0);
  assert.equal(s.last_change.id,changed,'no-change run retains latest meaningful changes');
  id=await begin();repeat.run_id=id;repeat.updates[0].mapAtClub=false;
  await q('select snh_pinballmap_upsert_from_activity($1)',[repeat]);
  await assert.rejects(q('select snh_pinballmap_upsert_from_activity($1)',[{...repeat,updates:[{slug:'rush',mapAtClub:'invalid'}]}]));
  await finish(id,'Condition import failed');
  r=await result(id);assert.equal(r.change_count,1,'failed transaction does not add changes; earlier commit is retained');
  entries=await audit(id);
  assert.equal(entries.length,1);
  assert.equal(entries[0].new_data.map_at_club,false);
  assert.equal(entries[0].metadata.catalog_event,'departed');
  assert.equal(entries[0].metadata.departure_date,null);
  await snapshot();
  const failure=(await log()).find(row=>row.id===id);
  assert.equal(failure.severity,'error');
  assert.ok(!JSON.stringify(failure).includes('Condition import failed'));
  await db.exec('reset role');
  let alerts=(await q("select count(*)::int n from notification_outbox where kind='pinballmap_failure'"))[0].n;assert.equal(alerts,1);
  id=await begin();await finish(id,'Repeated failure');await db.exec('reset role');
  assert.equal((await q("select count(*)::int n from notification_outbox where kind='pinballmap_failure'"))[0].n,alerts);
  id=await begin();await finish(id);id=await begin();await finish(id,'New failure after recovery');await db.exec('reset role');
  assert.equal((await q("select count(*)::int n from notification_outbox where kind='pinballmap_failure'"))[0].n,2);
  id=await begin();
  const correction={...repeat,run_id:id,updates:[{...repeat.updates[0],
    stint:{...repeat.updates[0].stint,leftClubDate:'2026-01-06'}}]};
  await q('select snh_pinballmap_upsert_from_activity($1)',[correction]);
  await finish(id);await db.exec('reset role');
  const [corrected]=await audit(id);
  assert.equal(corrected.metadata.catalog_event,'location_corrected');
  assert.equal(corrected.metadata.stints[0].after.left_club_date,'2026-01-06');
  id=await begin();
  await q('select snh_pinballmap_upsert_from_activity($1)',[{...repeat,run_id:id,
    updates:[{...repeat.updates[0],mapAtClub:true}]}]);
  await finish(id);await db.exec('reset role');
  assert.equal((await audit(id))[0].metadata.catalog_event,'arrived');
  id=await begin();
  await q('select snh_pinballmap_upsert_from_activity($1)',[{...correction,run_id:id}]);
  await finish(id);await db.exec('reset role');
  const [departure]=await audit(id);
  assert.equal(departure.metadata.catalog_event,'departed');
  assert.equal(departure.metadata.departure_date,'2026-01-06');
  await db.exec("update operations_job_runs set started_at=started_at-interval '1 minute'; select private.snh_pinballmap_ingest_cron_invoke()");
  s=await snapshot();assert.match(s.runs[0].error,/Vault/);assert.equal(s.runs[0].status,'failed');
  await db.exec('reset role; update cron.job set active=false');s=await snapshot();assert.equal(s.schedule.enabled,false);
  await db.exec(`reset role; insert into operations_job_runs(id,job,started_at,result) values('${uid(77)}','pinballmap_ingest',now()-interval '11 minutes','{}')`);
  id=await begin();assert.ok(id);await finish(id);await db.exec('reset role');
  assert.equal((await q('select status from operations_job_runs where id=$1',[uid(77)]))[0].status,'failed','stale running job closed before replacement');
  await db.exec(`insert into operations_job_runs(job,status,finished_at,result) select 'pinballmap_ingest','succeeded',now(),'{}' from generate_series(1,12)`);
  s=await snapshot();assert.equal(s.runs.length,10,'history response bounded to ten');assert.ok(s.last_manual,'last manual remains available outside recent history');
  await db.exec("reset role; update operations_job_runs set started_at=now()-interval '31 days'");
  await db.exec("set role service_role");
  const scheduled=(await q('select snh_pinballmap_begin() id'))[0].id;
  await q('select snh_pinballmap_import_conditions($1)',[{run_id:scheduled,rows:[{...condition.rows[0],submissionId:'scheduled-note'}]}]);
  await finish(scheduled);
  await db.exec('reset role');
  entries=await audit(scheduled);
  assert.equal(entries.length,1);
  assert.equal(entries[0].actor_user_id,null);
  assert.equal(entries[0].metadata.trigger,'scheduled');
  await db.exec("insert into audit_log(module,action,created_at) values ('legacy','keep',now()-interval '364 days'),('legacy','expire',now()-interval '13 months')");
  await db.exec('select private.snh_enforce_log_retention()');
  assert.deepEqual(await q("select action from audit_log where module='legacy'"),[{action:'keep'}]);
  assert.deepEqual(await q('select id from operations_job_runs'),[{id:scheduled}]);
  assert.equal((await audit(changed)).length,3,'audit survives expiration of correlated run');
  await db.exec('select private.snh_capture_membership_snapshot(); select private.snh_capture_membership_snapshot()');
  await db.exec("create or replace function private.snh_capture_membership_snapshot_core() returns void language plpgsql as $$begin raise exception 'synthetic failure'; end$$; select private.snh_capture_membership_snapshot()");
  assert.deepEqual(await q("select status,count(*)::int n from operations_job_runs where job='membership_snapshot' group by status order by status"),
    [{status:'failed',n:1},{status:'succeeded',n:2}]);
  assert.deepEqual(await q("select action from audit_log where entity_type='membership_snapshot'"),[]);
  await db.exec("reset role; insert into operations_job_runs(job,started_at,status) select 'notification_dispatch',now()+interval '1 minute','succeeded' from generate_series(1,22)");
  await db.exec("insert into operations_job_runs(job,started_at,status) values ('notification_dispatch',now(),'failed'),('fixtures_daily',now()-interval '29 days','succeeded'),('fixtures_expired',now()-interval '31 days','succeeded')");
  await snapshot();
  const page=async(args=[]) => (await q('select snh_operations_system_log_page($1,$2,$3,$4) p',
    [null,[],null,null].map((fallback,i)=>args[i]??fallback)))[0].p;
  const first=await page();
  assert.equal(first.rows.length,20);
  assert.equal(first.has_more,true);
  assert.ok(first.rows.every(run=>run.job==='notification_dispatch'));
  assert.ok(first.sources.includes('fixtures_daily'));
  assert.ok(!first.sources.includes('fixtures_expired'));
  const cursor=first.rows.at(-1);
  const older=await page([null,[],cursor.started_at,cursor.id]);
  assert.ok(older.rows.every(run=>!first.rows.some(newer=>newer.id===run.id)));
  const quiet=await page([null,['notification_dispatch']]);
  assert.ok(quiet.rows.every(run=>run.job!=='notification_dispatch'||run.status==='failed'));
  assert.ok(quiet.rows.some(run=>run.job==='notification_dispatch'&&run.status==='failed'));
  assert.equal((await page(['fixtures_daily'])).rows.length,1);
  await db.exec("reset role; delete from operations_job_runs where job in ('notification_dispatch','fixtures_daily','fixtures_expired')");
  const snapshotRuns=(await q("select snh_operations_system_log('membership_snapshot') entries"))[0].entries;
  assert.deepEqual(snapshotRuns.map(run=>run.status).sort(),['failed','succeeded','succeeded']);
  assert.deepEqual(snapshotRuns.filter(run=>run.status==='succeeded').map(run=>run.change_count).sort(),[0,1]);
  assert.equal((await q('select cleanup_external_api_search_cache() removed'))[0].removed,0);
  await db.exec("create function reject_cleanup() returns trigger language plpgsql as $$begin raise exception 'synthetic failure'; end$$; create trigger reject_cleanup before delete on external_api_cache for each statement execute function reject_cleanup()");
  assert.equal((await q('select cleanup_external_api_search_cache() removed'))[0].removed,-1);
  assert.deepEqual(await q("select action from audit_log where module='operations'"),[]);
  const tips=[{tip_id:1,opdb_group:'Gtest',category:'play',text:'Example',vote_total:0,
    source_created_at:'2026-01-01',source_updated_at:'2026-01-01'}];
  const tipRun=(await q('select snh_pintips_begin($1) id',[uid(1)]))[0].id;
  await q('select snh_pintips_finish($1,$2)',[tipRun,JSON.stringify(tips)]);
  const [initialTipAudit]=await audit(tipRun);
  assert.equal(initialTipAudit.actor_user_id,uid(1));
  const [rush]=await q("select id,title from games where slug='rush'");
  assert.deepEqual(initialTipAudit.metadata.game_changes,
    [{opdb_group:'Gtest',added:1,edited:0,vote_only:0,removed:0,games:[rush],opdb_name:null}]);
  await db.exec("update operations_job_runs set started_at=now()-interval '1 minute' where job='pintips_import'");
  const sameTips=(await q('select snh_pintips_begin() id'))[0].id;
  const [{ctid}]=await q('select ctid::text from pintips where tip_id=1');
  const [{result: unchanged}]=await q('select snh_pintips_finish($1,$2) result',[sameTips,JSON.stringify(tips)]);
  assert.equal(unchanged.unchanged,1);
  assert.equal(unchanged.changed,0);
  assert.deepEqual(await q('select ctid::text from pintips where tip_id=1'),[{ctid}]);
  assert.deepEqual(await audit(sameTips),[]);
  await db.exec("update operations_job_runs set started_at=now()-interval '1 minute' where job='pintips_import'");
  tips[0].source_updated_at='2026-01-02';
  const timestampRun=(await q('select snh_pintips_begin() id'))[0].id;
  await q('select snh_pintips_finish($1,$2)',[timestampRun,JSON.stringify(tips)]);
  assert.deepEqual(await audit(timestampRun),[]);
  const pinTipsRuns=(await q("select snh_operations_system_log('pintips_import') entries"))[0].entries;
  assert.deepEqual(pinTipsRuns.find(run=>run.id===timestampRun).pintips_counts,
    {added:0,changed:0,removed:0,timestamp_only:1,unchanged:0});
  assert.deepEqual(await q('select source_updated_at::date::text as day from pintips where tip_id=1'),[{day:'2026-01-02'}]);
  await db.exec("update operations_job_runs set started_at=now()-interval '1 minute' where job='pintips_import'");
  tips[0].text='Revised tip';
  tips[0].source_updated_at='2026-01-03';
  const changedTips=(await q('select snh_pintips_begin() id'))[0].id;
  const [{result: content}]=await q('select snh_pintips_finish($1,$2) result',[changedTips,JSON.stringify(tips)]);
  assert.equal(content.changed,1);
  assert.equal(content.timestamp_only,0);
  assert.equal((await audit(changedTips))[0].new_data.changed,1);
  await db.exec("insert into games(id,slug,title,opdb_id) values ('"+uid(81)+"','rush-premium','Rush Premium','Gtest-Mabc')");
  await db.exec("update operations_job_runs set started_at=now()-interval '1 minute' where job='pintips_import'");
  tips[0].vote_total=3;
  tips.push({...tips[0],tip_id:2,opdb_group:'Gmissing'});
  const mixedTips=(await q('select snh_pintips_begin() id'))[0].id;
  await q('select snh_pintips_finish($1,$2)',[mixedTips,JSON.stringify(tips)]);
  const mixedAudit=await audit(mixedTips);
  assert.equal(mixedAudit.length,1);
  assert.deepEqual(mixedAudit[0].new_data,{added:0,changed:1,removed:0,vote_only:1});
  assert.deepEqual(mixedAudit[0].metadata.game_changes,[
    {opdb_group:'Gtest',added:0,edited:0,vote_only:1,removed:0,games:[rush,{id:uid(81),title:'Rush Premium'}],opdb_name:null}
  ]);
  await db.exec("update operations_job_runs set started_at=now()-interval '1 minute' where job='pintips_import'");
  tips[0].opdb_group='Gmissing';
  tips.pop();
  const movedTips=(await q('select snh_pintips_begin() id'))[0].id;
  await q('select snh_pintips_finish($1,$2)',[movedTips,JSON.stringify(tips)]);
  const [movedAudit]=await audit(movedTips);
  assert.deepEqual(movedAudit.new_data,{added:0,changed:0,removed:1,vote_only:0});
  assert.deepEqual(movedAudit.metadata.game_changes.map(({opdb_group,added,removed})=>[opdb_group,added,removed]),
    [['Gtest',0,1]]);
  const [{entries:tipLog}]=await q("select snh_operations_system_log('pintips_import') entries");
  const mixedRun=tipLog.find(run=>run.id===mixedTips);
  assert.equal(mixedRun.pintips_counts.added,1);
  assert.deepEqual(mixedRun.pintips_game_changes[0],
    {opdb_group:'Gmissing',added:1,edited:0,vote_only:0,removed:0,games:[],opdb_name:'Fantasy / Fairy'});
  await db.exec("update operations_job_runs set started_at=now()-interval '1 minute' where job='pintips_import'");
  tips.push({...tips[0],tip_id:2});
  const unmatchedTips=(await q('select snh_pintips_begin() id'))[0].id;
  await q('select snh_pintips_finish($1,$2)',[unmatchedTips,JSON.stringify(tips)]);
  assert.deepEqual(await audit(unmatchedTips),[]);
  const [{entries:unmatchedLog}]=await q("select snh_operations_system_log('pintips_import') entries");
  const unmatchedRun=unmatchedLog.find(run=>run.id===unmatchedTips);
  assert.equal(unmatchedRun.pintips_counts.added,1);
  assert.equal(unmatchedRun.pintips_game_changes[0].opdb_name,'Fantasy / Fairy');
  const announcement=uid(80);
  await q("insert into publishing_discord(entry_id,status,snapshot) values ($1,'pending',jsonb_build_object('starts_at',now()-interval '1 day','ends_at',now()+interval '1 day'))",[announcement]);
  const firstLease=(await q('select snh_claim_publishing_discord() claim'))[0].claim.lease_id;
  await q("select snh_finish_publishing_discord($1,$2,1,'failed')",[announcement,firstLease]);
  assert.deepEqual(await audit(firstLease),[]);
  assert.equal((await q('select status from operations_job_runs where id=$1',[firstLease]))[0].status,'failed');
  await q("update publishing_discord set status='pending' where entry_id=$1",[announcement]);
  const nextLease=(await q('select snh_claim_publishing_discord() claim'))[0].claim.lease_id;
  await q("select snh_finish_publishing_discord($1,$2,1,'shared','1561436651136483001','1561436946780135464')",[announcement,nextLease]);
  assert.equal((await audit(nextLease))[0].action,'discord_shared');
  assert.equal((await q('select status from operations_job_runs where id=$1',[nextLease]))[0].status,'succeeded');


  // New catalog rows receive approved images atomically; existing games stay curated.
  await db.exec("reset role; insert into games(slug,title,opdb_id,image_filename) values('curated','Curated','G-auto','club.jpg')");
  await db.exec("insert into game_images(game_id,source_type,source_key,location_type,location_value,source_url,attribution_text,usage_status,is_primary) select id,'opdb','old','remote_url','https://example.org/old','https://example.org/source','OPDB','approved',true from games where slug='curated'");
  id=await begin();
  const photos=[
   {sourceKey:'backglass',imageUrl:'https://img.opdb.org/back.jpg',sourceUrl:'https://opdb.org/machines/1',imageType:'backglass',metadata:{opdbPrimary:true,rightsReviewed:false}},
   {sourceKey:'playfield',imageUrl:'https://img.opdb.org/play.jpg',sourceUrl:'https://opdb.org/machines/1',imageType:'playfield',metadata:{opdbPrimary:false,rightsReviewed:false}}
  ];
  const autoPayload={run_id:id,location_id:8908,location_address:'Club',creates:[
   {slug:'automatic',title:'Automatic',opdbId:'G-auto',opdbImages:photos},
   {slug:'curated',title:'Curated',opdbId:'G-auto',opdbImages:photos},
   {slug:'unmatched',title:'Unmatched',opdbImages:[]}
  ]};
  const autoResult=(await q('select snh_pinballmap_upsert_from_activity($1) r',[autoPayload]))[0].r;
  assert.equal(autoResult.newGameImages,2,'only actual INSERTs receive automatic photos');
  await finish(id);
  await db.exec('reset role');
  const autoAudit=(await audit(id)).find(row=>row.metadata.record_label==='Automatic');
  assert.equal(autoAudit.metadata.catalog_event,'added');
  assert.deepEqual(autoAudit.metadata.images.map(image=>image.after.image_type).sort(),['backglass','playfield']);
  let autoRows=await q("select i.* from game_images i join games g on g.id=i.game_id where g.slug='automatic' order by source_key");
  assert.equal(autoRows.length,2);assert.ok(autoRows.every(i=>i.usage_status==='approved'));
  assert.equal(autoRows.find(i=>i.is_primary).image_type,'playfield','playfield beats OPDB primary backglass');
  assert.ok(autoRows.every(i=>i.metadata.autoApprovedVia==='pinballmap_new_game' && i.metadata.rightsReviewed===false));
  assert.equal((await q("select count(*)::int n from game_images i join games g on g.id=i.game_id where g.slug='curated'"))[0].n,1,'same OPDB ID and slug conflicts cannot import into existing games');
  assert.equal((await q("select count(*)::int n from game_images i join games g on g.id=i.game_id where g.slug='unmatched'"))[0].n,0);
  assert.equal((await result(id)).counts.images,2,'Operations records approved photos in catalog transaction');
  id=await begin();await q('select snh_pinballmap_upsert_from_activity($1)',[{...autoPayload,run_id:id}]);await finish(id);
  assert.equal((await result(id)).change_count,0,'repeat import does not replace defaults or duplicate approved images');
  id=await begin();
  await q('select snh_pinballmap_upsert_from_activity($1)',[{...autoPayload,run_id:id,creates:[
   {slug:'fallback-photo',title:'Fallback',opdbId:'G-fallback',opdbImages:[photos[0]]},
   {slug:'legacy-photo',title:'Legacy',opdbId:'G-legacy',imageFilename:'supplied.jpg',opdbImages:photos},
   {slug:'no-photos',title:'No photos',opdbId:'G-empty',opdbImages:[]}
  ]}]);await finish(id);await db.exec('reset role');
  assert.equal((await q("select image_type from game_images i join games g on g.id=i.game_id where g.slug='fallback-photo' and i.is_primary"))[0].image_type,'backglass');
  assert.equal((await q("select i.location_value from game_images i join games g on g.id=i.game_id where g.slug='legacy-photo' and i.is_primary and i.source_type='club'"))[0].location_value,'supplied.jpg','explicit legacy default is normalized so approved OPDB photos cannot outrank it');
  const closeup={...photos[1],sourceKey:'closeup',imageType:'closeup',imageUrl:'https://img.opdb.org/close.jpg'};
  for(const [slug,images,expected] of [
    ['prefer-close',[...photos,closeup],'closeup'],
    ['prefer-back',[{...photos[0],metadata:{opdbPrimary:false}},{...closeup,sourceKey:'other',imageType:'cabinet',metadata:{opdbPrimary:true}}],'backglass'],
    ['prefer-other',[{...closeup,sourceKey:'other',imageType:'cabinet'}],'cabinet']
  ]) {
    await db.exec(`insert into games(slug,title) values('${slug}','Preference fixture')`);
    const gid=(await q('select id from games where slug=$1',[slug]))[0].id;
    await q('select private.snh_pinballmap_new_game_images($1,$2,$3)',[gid,'G-pref',JSON.stringify(images)]);
    assert.equal((await q('select image_type from game_images where game_id=$1 and is_primary',[gid]))[0].image_type,expected);
  }
  await db.exec("insert into games(slug,title) values('uploaded','Uploaded')");
  const uploaded=(await q("select id from games where slug='uploaded'"))[0].id;
  await q("insert into game_images(game_id,source_type,source_key,location_type,location_value,usage_status,is_primary) values($1,'club','upload','remote_url','https://example.org/upload.jpg','approved',false)",[uploaded]);
  await q('select private.snh_pinballmap_new_game_images($1,$2,$3)',[uploaded,'G-upload',JSON.stringify([closeup])]);
  assert.equal((await q("select count(*)::int n from game_images where game_id=$1 and source_type='opdb' and is_primary",[uploaded]))[0].n,0,'uploaded club photos retain fallback priority even without an explicit primary');
  const curated=(await q("select id from games where slug='curated'"))[0].id;
  await q('select private.snh_pinballmap_new_game_images($1,$2,$3)',[curated,'G-auto',JSON.stringify([closeup])]);
  assert.equal((await q('select source_key from game_images where game_id=$1 and is_primary',[curated]))[0].source_key,'old','a new closeup never replaces a curated primary');

  id=await begin();
  await assert.rejects(q('select snh_pinballmap_upsert_from_activity($1)',[{...autoPayload,run_id:id,creates:[
   {slug:'rollback-photo',title:'Rollback',opdbId:'G-broken',opdbImages:[{...photos[0],licenseUrl:'http://invalid.example'}]}
  ]}]),/constraint/);
  await finish(id,'Image insertion failed');await db.exec('reset role');
  assert.equal((await q("select count(*)::int n from games where slug='rollback-photo'"))[0].n,0,'photo failure rolls back new game so next run retries');
  assert.equal((await result(id)).change_count,0);
  // First visit closes, then the same model returns to the new premises.
  const applyVisits=async (creates,updates)=>{
    const run=await begin();
    await q('select snh_pinballmap_upsert_from_activity($1)',[{...payload,run_id:run,creates,updates}]);
    await finish(run);
    return result(run);
  };
  const listing={slug:'return-test',title:'Return Test',mapAtClub:true};
  const haines={pinballMapLocationId:8908,pinballMapMachineId:456,address:'Haines St',joinedClubDate:'2026-04-01'};
  const bridge={...haines,address:'Bridge St',joinedClubDate:'2026-04-25'};
  await applyVisits([{...listing,locationStints:[haines]}],[]);
  const changes=[{...listing,stint:{...haines,leftClubDate:'2026-04-23'}},{...listing,stint:bridge}];
  await applyVisits([],changes);
  const visits=()=>q("select id, address, left_club_date::text departure from game_location_stints where pinball_map_machine_id=456 order by joined_club_date");
  const before=await visits();
  assert.deepEqual(before.map(v=>[v.address,v.departure]),[['Haines St','2026-04-23'],['Bridge St',null]]);
  const outbox=await q('select count(*) from notification_outbox');
  assert.equal((await applyVisits([],changes)).change_count,0);
  assert.deepEqual(await visits(),before);
  assert.deepEqual(await q('select count(*) from notification_outbox'),outbox);
  await db.exec('reset role; drop schema cron cascade');s=await snapshot();assert.equal(s.schedule,null);
 } finally {await db.close();}
});
