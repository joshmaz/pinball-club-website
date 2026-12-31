import { isFeatureEnabled } from "../supabase/functions/_shared/feature-flags.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { createClient } from '@supabase/supabase-js';
import { mailbox, sendForwardPayload } from '../supabase/functions/inbound-email/forward.mjs';
import { getInboundSample, sampleId } from '../supabase/functions/inbound-email/samples.mjs';
const sources = {};
for (const name of ['operations','notification-dispatch','email-template-tester']) sources[name] = "const saveSnapshotSource = saveStagingSnapshotSource;\n" + ts.transpileModule(
 await readFile(new URL(`../supabase/functions/${name}/index.ts`,import.meta.url),'utf8').then(s=>s.replace(/^import .*;\r?\n/gm,'')),
 {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
function setup(t,name,options={}) {
 const calls=[]; let handler;
 const env={SUPABASE_URL:'https://test.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'private-key',
 MATCHPLAY_API_TOKEN:'private-token',NOTIFICATION_DISPATCH_SECRET:'private-dispatch',...options.env};
 const fakeFetch=async(input,init={})=>{
  const url=new URL(input); calls.push({url,init});
  if (url.hostname === 'api.cloudflare.com') return options.cloudflare(url, init);
  if(url.hostname==='api.resend.com') {
   if (options.resendTimeout) throw new Error('timeout');
   if(options.sentResponse) return Response.json(options.sentResponse);
   return Response.json({id:'mock-provider-id'},{status:options.resendStatus || 200});
  }
  if(url.pathname==='/rest/v1/rpc/snh_server_feature_flag') return Response.json(options.mirror === true);
  if(url.pathname==='/rest/v1/rpc/snh_sent_preview') return Response.json(options.sent || null);
  if(url.pathname==='/rest/v1/rpc/snh_inbox_conversations') return Response.json({attention:0,rows:[],mailboxes:[]});
  if(url.pathname==='/rest/v1/rpc/snh_inbox_page') return Response.json({attention:0,rows:[],mailboxes:[]});
  if(url.pathname==='/auth/v1/user') return Response.json({id:'user'});
  if(url.pathname==='/rest/v1/snh_inbound_email') return Response.json({resend_id:'resend-message'});
  if(url.pathname==='/rest/v1/members') {
   if (!url.searchParams.has('member_roles.role_slug')) return Response.json([]);
   return Response.json(options.denied ? [] : [{member_roles:[{role_slug: options.role || 'club_admin'}]}]);
  }
  if(url.pathname==='/rest/v1/rpc/snh_unassigned_inbox') return Response.json(url.searchParams.get('select') === 'id' ? {id:12} : [{id:12}]);
  if(url.pathname==='/rest/v1/rpc/snh_claim_inbox_rescue') return Response.json(options.rescueClaim);
  if(url.pathname==='/rest/v1/rpc/snh_finish_inbox_rescue') return Response.json(true);
  if(url.pathname==='/rest/v1/rpc/snh_alias_directory') {
   const perms = JSON.parse(init.body);
   return Response.json({ editable:perms.p_edit, webmaster:perms.p_webmaster, aliases:[], shared:[], members:[] });
  }
  if(url.pathname==='/rest/v1/rpc/snh_save_alias') return Response.json(true);
  if(url.pathname==='/rest/v1/rpc/snh_inbox_alert_settings') {
   return Response.json({ editable:JSON.parse(init.body).p_editable, routes:[] });
  }
  if(url.pathname==='/rest/v1/rpc/snh_set_inbox_alert_recipient') return Response.json(true);
  if(url.pathname==='/rest/v1/rpc/snh_notification_live_status') return Response.json({rolling_limit:100,per_run_limit:10,sent_last_24h:0,in_flight:0,used:0,remaining:100,eligible_pending:1,waiting_pending:0,expired_pending:0});
  if(url.pathname==='/rest/v1/rpc/snh_expire_notification_jobs') return Response.json(0);
  if(url.pathname==='/rest/v1/rpc/snh_claim_notification') return Response.json((options.claims || []).splice(0, 1));
  if(url.pathname==='/rest/v1/rpc/snh_dues_notice_eligible') return Response.json(options.duesEligible ?? false);
  if(url.pathname==='/rest/v1/rpc/snh_inbox_alert_still_needed' || url.pathname==='/rest/v1/rpc/snh_finish_notification') return Response.json(true);
  if(url.pathname==='/rest/v1/rpc/snh_observe_notification_backlog') return Response.json(null);
  if(url.pathname==='/rest/v1/integration_status') return new Response(null,{status:201});
  if(url.pathname==='/rest/v1/rpc/snh_operations_dispatch_request') {
   assert.equal(init.headers.get('Authorization'),'Bearer user-session');
   return options.auditError ? Response.json({message:'failed'},{status:500}) : Response.json(null);
  }
  if(url.pathname==='/rest/v1/rpc/snh_begin_email_template_test') {
   assert.equal(init.headers.get('Authorization'),'Bearer user-session');
   return options.auditError ? Response.json({message:'failed'},{status:500}) : Response.json('audit-id');
  }
  if(url.pathname==='/rest/v1/rpc/snh_finish_email_template_test') {
   assert.equal(init.headers.get('Authorization'),'Bearer private-key');
   return Response.json(true);
  }
  if(url.pathname==='/functions/v1/notification-dispatch') return Response.json(options.dispatchResult || {next:{body:'private-message'}});
  if(url.pathname==='/rest/v1/operations_job_runs') return init.method==='POST' ? Response.json({id:'run'}) : new Response(null,{status:204});
  if(url.pathname==='/rest/v1/notification_outbox') return Response.json(options.queue || [{id:'message',body:'private-message',subject:'Subject'}]);
  throw new Error('Unexpected fetch '+url);
 };
 t.mock.method(globalThis,'fetch',fakeFetch);
 new Function('Deno','createClient','getMatchplay','getReceivedEmail','mailbox','sendForwardPayload','getInboundSample','forwardReceived','saveStagingSnapshotSource','isFeatureEnabled','loadInboxFixtures','deleteAlias',sources[name])(
 {env:{get:k=>env[k]},serve:fn=>{handler=fn;}},
 (url,key,opts)=>createClient(url,key,{...opts,global:{...opts?.global,fetch:fakeFetch}}),
 async()=>{if(options.providerFails) throw new Error('private-token');return {data:{userId:123}};},
 async id=>{assert.equal(id,'resend-message');return Response.json({text:'Plain text',html:'<b>HTML</b>'});}, mailbox, sendForwardPayload, getInboundSample, options.forwardReceived, options.saveSnapshotSource, isFeatureEnabled, options.loadFixtures, options.deleteAlias);
 return {calls,request: (body,headers={Authorization:'Bearer user-session'})=>handler(new Request('https://function.test',{
 method:'POST',headers,body:JSON.stringify(body)}))};
}
test('Operations rejects non-admins before configuration or tests',async t=>{
 const f=setup(t,'operations',{denied:true});
 assert.equal((await f.request({action:'test_matchplay'})).status,403);
 assert.equal(f.calls.length,2);
});
test('snapshot source changes require a website administrator on a supported project and a valid revision', async t => {
 const env = { SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co' };
 const revision = '6c76d069-3d02-443f-8c33-3f0da3946609';
 const request = { action:'snapshot_source_save', mode:'json-first', revision };
 const denied = setup(t,'operations',{ role:'inbox_member', env, saveSnapshotSource:async () => assert.fail('denied write') });
 assert.equal((await denied.request(request)).status,403);
 const other = setup(t,'operations',{ saveSnapshotSource:async () => assert.fail('unknown project write') });
 assert.equal((await other.request(request)).status,403);
 const admin = setup(t,'operations',{ env, saveSnapshotSource:async (environment, mode, expectedRevision) => {
  assert.equal(environment,'staging');
  assert.equal(expectedRevision,revision);
  return { status:200, preference:{ schemaVersion:1, mode, revision } };
 }});
 assert.equal((await admin.request({ ...request, revision:null })).status,400);
 assert.equal((await (await admin.request(request)).json()).preference.mode,'json-first');
 const production = setup(t,'operations',{
  env:{ SUPABASE_URL:'https://dawypferbucqanrkcdkj.supabase.co' },
  saveSnapshotSource:async (environment, mode, expectedRevision) => {
   assert.equal(environment,'production');
   assert.equal(expectedRevision,revision);
   return { status:200, preference:{ schemaVersion:1, mode, revision } };
  }
 });
 assert.equal((await (await production.request({...request,mode:'database-first'})).json()).preference.mode,'database-first');
});
test('Template inventory documents the dispatcher templates and requires administrator access',async t=>{
 const denied=setup(t,'email-template-tester',{denied:true});
 assert.equal((await denied.request({action:'configuration'})).status,403);
 const f=setup(t,'email-template-tester');
 const response=await f.request({action:'configuration'});
 assert.equal(response.status,200);
 const body=await response.json();
 assert.equal(body.configured,false);
 assert.equal(body.test_email,null);
 const dispatcherAliases=new Set(sources['notification-dispatch'].match(/snhpc-[a-z-]+-v\d+/g));
 assert.deepEqual(new Set(body.templates.map(template=>template.alias)),dispatcherAliases);
 for(const template of body.templates) {
  assert.ok(template.name && template.description && template.trigger && template.audience,template.alias);
 }
});
test('Template tests validate sample data and send only to the staging test inbox',async t=>{
 const f=setup(t,'email-template-tester',{env:{
  SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co',NOTIFICATION_TEST_EMAIL:' test@example.com ',
  RESEND_API_KEY:'private-key',NOTIFICATION_FROM:'Club <sender@example.com>',
 }});
 const config=await (await f.request({action:'configuration'})).json();
 assert.equal(config.configured,true);
 assert.equal(config.test_email,'test@example.com');
 const alias='snhpc-member-signup-alert-v1';
 const variables={NEW_USER_NAME:'Mina',NEW_USER_EMAIL:'mina@invalid.test'};
 assert.equal((await f.request({action:'send_test',alias,variables})).status,400);
 assert.ok(!f.calls.some(c=>c.url.hostname==='api.resend.com'));
 variables.NEW_USER_EMAIL='mina@example.com';
 assert.equal((await f.request({action:'send_test',alias,variables})).status,200);
 const send=f.calls.find(c=>c.url.hostname==='api.resend.com');
 const email=JSON.parse(send.init.body);
 assert.deepEqual(email.to,[config.test_email]);
 assert.equal(email.template.id,alias);
 assert.match(email.template.variables.SUBJECT_PREFIX,/STAGING TEMPLATE TEST/);
 const audit=f.calls.find(c=>c.url.pathname.endsWith('/snh_begin_email_template_test'));
 assert.ok(audit && f.calls.indexOf(audit)<f.calls.indexOf(send));
 const completion=f.calls.find(c=>c.url.pathname.endsWith('/snh_finish_email_template_test'));
 assert.ok(f.calls.indexOf(completion)>f.calls.indexOf(send));
 assert.deepEqual(JSON.parse(completion.init.body),{p_id:'audit-id',p_outcome:'submitted',p_provider_id:'mock-provider-id'});
 assert.ok(!f.calls.some(c=>c.url.pathname.endsWith('/notification_outbox')));
});
test('Template tests distinguish rejection from an unconfirmed submission',async t=>{
 const env={NOTIFICATION_TEST_EMAIL:'test@example.com',RESEND_API_KEY:'key',NOTIFICATION_FROM:'Club <sender@example.com>'};
 const request={action:'send_test',alias:'snhpc-member-signup-alert-v1',
  variables:{NEW_USER_NAME:'Mina',NEW_USER_EMAIL:'mina@example.com'}};
 for(const [outcome,status,options] of [
  ['rejected',502,{resendStatus:422}],['unknown',503,{resendTimeout:true}],['unknown',503,{resendStatus:500}]
 ]) {
  const f=setup(t,'email-template-tester',{env,...options});
  assert.equal((await f.request(request)).status,status);
  const completion=f.calls.find(c=>c.url.pathname.endsWith('/snh_finish_email_template_test'));
  assert.deepEqual(JSON.parse(completion.init.body),{p_id:'audit-id',p_outcome:outcome,p_provider_id:null});
 }
 const blocked=setup(t,'email-template-tester',{env,auditError:true});
 assert.equal((await blocked.request(request)).status,503);
 assert.ok(!blocked.calls.some(c=>c.url.hostname==='api.resend.com'));
});
test('configuration contains booleans, no credentials',async t=>{
 const f=setup(t,'operations'); const response=await f.request({action:'configuration'});
 assert.equal(response.status,200); const body=await response.json(); assert.ok(!JSON.stringify(body).includes('private-'));
 assert.equal(body.dispatcher.live_rolling_24h_limit,100);
});
test('connection test records safe success and error without returning provider data',async t=>{
 const f=setup(t,'operations',{providerFails:true}); const response=await f.request({action:'test_matchplay'});
 assert.equal((await response.json()).ok,false);
 const updates=f.calls.filter(c=>c.url.pathname.endsWith('integration_status')).map(c=>JSON.parse(c.init.body));
 assert.ok(updates[0].last_attempt_at); assert.equal(updates[1].last_error,'Connection test failed');
});
test('dispatch fails closed if actor audit fails',async t=>{
 const f=setup(t,'operations',{auditError:true}); assert.equal((await f.request({action:'dispatch'})).status,503);
 assert.ok(!f.calls.some(c=>c.url.pathname.includes('/functions/')));
});
test('dispatch audits actor before invoking worker and discards preview body',async t=>{
 const f=setup(t,'operations'); const response=await f.request({action:'dispatch'});
 assert.equal(response.status,200); assert.ok(!(await response.text()).includes('private-message'));
 assert.ok(f.calls.findIndex(c=>c.url.pathname.includes('/rpc/'))<f.calls.findIndex(c=>c.url.pathname.includes('/functions/')));
});
test('dispatcher records preview completion without consuming queue or retaining message body',async t=>{
 const f=setup(t,'notification-dispatch');
 assert.equal((await f.request({},{})).status,401);
 const response=await f.request({}, {'x-notification-secret':'private-dispatch'}); assert.equal(response.status,200);
 const finish=f.calls.find(c=>c.init.method==='PATCH');
 const row=JSON.parse(finish.init.body); assert.equal(row.status,'succeeded'); assert.equal(row.result.mode,'preview');
 assert.ok(!finish.init.body.includes('private-message'));
 assert.ok(!f.calls.some(c=>c.url.pathname.includes('snh_claim_notification')));
});

for (const [result, expected] of [
 [{mode:'preview',next:{body:'private-message'}},'Preview completed. No messages were sent.'],
 [{mode:'test',sent:true},'Test message sent to the configured test inbox. The queue was not consumed.'],
 [{mode:'queue_test',sent:2,failed:0,canceled:1},'Queue test completed: 2 sent to the test inbox, 0 failed, 1 canceled.'],
 [{mode:'live',sent:2,failed:1,canceled:0},'Dispatch completed: 2 sent, 1 failed, 0 canceled.'],
]) test('dispatch reports '+result.mode+' outcome safely',async t=>{
 const f=setup(t,'operations',{dispatchResult:result});const response=await f.request({action:'dispatch'});
 const body=await response.json();assert.equal(body.message,expected);assert.ok(!JSON.stringify(body).includes('private-message'));
 assert.equal(body.ok,!result.failed);
});

test('scheduled test mode observes the queue and records a heartbeat without sending email', async t => {
 const f = setup(t, 'notification-dispatch', {env:{NOTIFICATION_DELIVERY_MODE:'test'}});
 const result = await f.request({}, {'x-notification-secret':'private-dispatch','x-notification-scheduled':'true'});
 assert.equal((await result.json()).skipped,true);
 assert.equal(f.calls.filter(c=>c.url.pathname.endsWith('snh_observe_notification_backlog')).length,2);
 assert.equal(JSON.parse(f.calls.find(c=>c.init.method==='PATCH').init.body).status,'succeeded');
 assert.ok(!f.calls.some(c=>c.url.hostname==='api.resend.com' || c.url.pathname.endsWith('snh_claim_notification')));
});

test('staging rejects live dispatch before claiming or sending', async t => {
 const f = setup(t, 'notification-dispatch', {env:{
  SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co',NOTIFICATION_DELIVERY_MODE:'live',
 }});
 const result = await f.request({}, {'x-notification-secret':'private-dispatch'});
 assert.equal(result.status,409);
 assert.ok(!f.calls.some(c=>c.url.hostname==='api.resend.com' || c.url.pathname.endsWith('snh_claim_notification')));
});

test('preview reports an old never-attempted notification as eligible', async t => {
 const threeDaysAgo = new Date(Date.now()-3*24*60*60*1000).toISOString();
 const f = setup(t, 'notification-dispatch', {queue:[{
  kind:'member_signup', subject:'Subject', created_at:threeDaysAgo, available_at:threeDaysAgo,
  delivery_deadline_at:'infinity',
 }]});
 const result = await f.request({}, {'x-notification-secret':'private-dispatch'});
 assert.equal(result.status,200);
 assert.equal(JSON.parse(f.calls.find(c=>c.init.method==='PATCH').init.body).result.preview.live_eligible,true);
});

for (const [label, url, inbox] of [
 ['outside staging', 'https://test.supabase.co', 'valid@example.com'],
 ['with no test inbox', 'https://eptbdrwmcwogxcjleudv.supabase.co', undefined],
 ['with a malformed test inbox', 'https://eptbdrwmcwogxcjleudv.supabase.co', 'Name <valid@example.com>'],
 ['with multiple test inboxes', 'https://eptbdrwmcwogxcjleudv.supabase.co', 'one@example.com,two@example.com'],
]) test('queue_test is blocked ' + label, async t => {
 const f = setup(t, 'notification-dispatch', {env:{
  SUPABASE_URL:url, NOTIFICATION_DELIVERY_MODE:'queue_test', NOTIFICATION_TEST_EMAIL:inbox,
  RESEND_API_KEY:'private-provider', NOTIFICATION_FROM:'club@example.com',
 }});
 const result = await f.request({}, {'x-notification-secret':'private-dispatch','x-notification-scheduled':'true'});
 assert.equal(result.status,409);
 assert.equal((await result.json()).mode,'queue_test');
 assert.ok(!f.calls.some(c=>c.url.hostname==='api.resend.com' || /snh_claim_notification|snh_expire_notification_jobs/.test(c.url.pathname)));
});

for (const action of ['synthetic', 'send_preview']) test(action + ' still sends only one test copy without consuming the queue', async t => {
 const id = '00000000-0000-0000-0000-000000000001';
 const isPreview = action === 'send_preview';
 const f = setup(t, 'notification-dispatch', {
  env:{SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co', NOTIFICATION_DELIVERY_MODE:isPreview ? 'queue_test' : 'test',
   NOTIFICATION_TEST_EMAIL:'test@example.com', RESEND_API_KEY:'private-provider', NOTIFICATION_FROM:'club@example.com'},
  queue:[{id,kind:'example',subject:'Subject',body:'Body',status:'pending'}],
 });
 const result = await f.request(isPreview ? {action,notification_id:id} : {}, {'x-notification-secret':'private-dispatch'});
 assert.equal(result.status,200);
 assert.equal((await result.json()).sent,true);
 const sends = f.calls.filter(c=>c.url.hostname==='api.resend.com');
 assert.equal(sends.length,1);
 assert.deepEqual(JSON.parse(sends[0].init.body).to,['test@example.com']);
 assert.match(JSON.parse(sends[0].init.body).subject,isPreview ? /^\[STAGING PREVIEW\]/ : /^\[STAGING TEST\]/);
 assert.ok(!f.calls.some(c=>/snh_(claim_notification|finish_notification|expire_notification_jobs)/.test(c.url.pathname)));
});

test('Inbound preview denies unassigned accounts and returns only plain text',async t=>{
 const denied=setup(t,'operations',{denied:true});
 assert.equal((await denied.request({action:'inbound_preview',id:7})).status,403);
 assert.equal(denied.calls.length,2);
 const allowed=setup(t,'operations');
 const response=await allowed.request({action:'inbound_preview',id:7});
 assert.deepEqual(await response.json(),{text:'Plain text'});
 assert.equal(allowed.calls[2].url.searchParams.get('id'),'eq.7');
});
test('Inbox role can review mail and see read-only routing, while Operations and edits stay admin-only',async t=>{
 const f=setup(t,'operations',{role:'inbox_member'});
 const preview=await f.request({action:'inbound_preview',id:1});
 assert.equal(preview.status,200);
 assert.deepEqual(await preview.json(),{text:'Plain text'});
 assert.equal((await f.request({action:'inbound_review',id:1})).status,200);
 const settings=await f.request({action:'inbound_alert_settings'});
 assert.equal((await settings.json()).editable,false);
 for (const action of ['configuration','dispatch','inbound_send_sample','inbound_set_alert_recipient']) {
  assert.equal((await f.request({action, address:'support@snhpinballclub.com', member_id:null})).status,403);
 }
 assert.ok(!f.calls.some(c=>c.url.pathname.endsWith('snh_set_inbox_alert_recipient')));
});
test('Club administrators can assign or turn off a mailbox alert',async t=>{
 const f=setup(t,'operations');
 assert.equal((await (await f.request({action:'inbound_alert_settings'})).json()).editable,true);
 const response=await f.request({action:'inbound_set_alert_recipient',address:'support@snhpinballclub.com',member_id:null});
 assert.equal(response.status,200);
 const write=f.calls.find(c=>c.url.pathname.endsWith('snh_set_inbox_alert_recipient'));
 assert.deepEqual(JSON.parse(write.init.body),{p_address:'support@snhpinballclub.com',p_member_id:null});
});


test('club inbox staging preview names the mailbox and links to the staging site', async t => {
 const id = '00000000-0000-0000-0000-000000000001';
 const f = setup(t, 'notification-dispatch', {
  env: {SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co', NOTIFICATION_DELIVERY_MODE:'queue_test',
   NOTIFICATION_TEST_EMAIL:'test@example.com', RESEND_API_KEY:'private-provider', NOTIFICATION_FROM:'club@example.com'},
  queue: [{id,kind:'inbound_email',subject:'Club Info, Support: Question about visiting the club',body:'Body',status:'pending',
   template_variables:{MAILBOX_NAMES:'Info, Support'}}],
 });
 const result = await f.request({action:'send_preview',notification_id:id}, {'x-notification-secret':'private-dispatch'});
 assert.equal(result.status,200);
 const email = JSON.parse(f.calls.find(call => call.url.hostname === 'api.resend.com').init.body);
 assert.deepEqual(email.to,['test@example.com']);
 assert.equal(email.template.id,'snhpc-club-inbox-alert-v1');
 assert.equal(email.subject,'[STAGING PREVIEW] Club Info, Support: Question about visiting the club');
 assert.equal(email.template.variables.MAILBOX_NAMES,'Info, Support');
 assert.equal(email.template.variables.CLUB_INBOX_URL,'https://staging.snhpinballclub.com/members.html?panel=inbox');
});

for (const mode of ['queue_test', 'live']) test('club inbox ' + mode + ' sends the queued subject with the template', async t => {
 const staging = mode === 'queue_test';
 const subject = 'Club Support: New message (no subject)';
 const f = setup(t, 'notification-dispatch', {
  env: {SUPABASE_URL: staging ? 'https://eptbdrwmcwogxcjleudv.supabase.co' : 'https://test.supabase.co',
   NOTIFICATION_DELIVERY_MODE:mode, NOTIFICATION_TEST_EMAIL:'test@example.com',
   RESEND_API_KEY:'private-provider', NOTIFICATION_FROM:'club@example.com'},
  claims: [{id:'job',kind:'inbound_email',recipient_email:'manager@example.com',subject,body:'Body',
   template_variables:{MAILBOX_NAMES:'Support'}}],
 });
 const result = await f.request({}, {'x-notification-secret':'private-dispatch'});
 assert.equal(result.status,200);
 assert.equal((await result.json()).sent,1);
 const email = JSON.parse(f.calls.find(call => call.url.hostname === 'api.resend.com').init.body);
 assert.deepEqual(email.to,[staging ? 'test@example.com' : 'manager@example.com']);
 assert.equal(email.subject,staging ? '[STAGING TEST] ' + subject : subject);
 assert.equal(email.template.id,'snhpc-club-inbox-alert-v1');
 assert.equal(email.text,undefined);
});

for (const [kind,alias,template_variables] of [
 ['dues_digest','snhpc-membership-monthly-summary-v1',{"MONTH":"December 2026","MEMBERS":31,"PREVIOUS":31,"CHANGE":0,"LINKED":11,"UNLINKED":20,"PENDING":0,"CHECKED_THROUGH":"Jan 1, 2027 at 3:00 AM ET"}],
 ['dues_digest','snhpc-membership-review-reminder-v1',{"PENDING":2,"OLDEST":"Jan 3, 2027"}],
 ['dues_import_alert','snhpc-paypal-sync-alert-v1',{"STATUS":"Delayed","REASON":"PayPal timed out during the scheduled import.","LAST_SUCCESS":"Jan 1, 2027 at 6:00 AM ET","CHECKED_THROUGH":"Jan 1, 2027 at 3:00 AM ET"}],
 ['dues_import_alert','snhpc-paypal-sync-recovered-v1',{"RECOVERED":"Jan 2, 2027 at 6:00 AM ET","CHECKED_THROUGH":"Jan 2, 2027 at 3:00 AM ET","ADDED":1,"UPDATED":0}],
]) test(alias+' sends the approved aggregate fields and production link',async t=>{
 const f=setup(t,'notification-dispatch',{
  env:{NOTIFICATION_DELIVERY_MODE:'live',RESEND_API_KEY:'private-provider',NOTIFICATION_FROM:'club@example.com'},
  claims:[{id:'job',kind,recipient_email:'manager@example.com',subject:'Dues',body:'Summary',
   template_variables:{...template_variables,SECRET:'ignored'}}],duesEligible:true,
 });
 assert.equal((await f.request({}, {'x-notification-secret':'private-dispatch'})).status,200);
 const {template}=JSON.parse(f.calls.find(c=>c.url.hostname==='api.resend.com').init.body);
 assert.equal(template.id,alias);
 assert.match(template.variables.ACTION_URL,/^https:\/\/snhpinballclub\.com\/members.html\?panel=/);
 assert.equal(template.variables.PREVIEW_BANNER,'');
 assert.equal(template.variables.SUBJECT_PREFIX,'');
 assert.equal(template.variables.SECRET,undefined);
 for(const [k,v] of Object.entries(template_variables)) assert.equal(template.variables[k],String(v));
});

for (const kind of ['dues_digest','dues_import_alert']) {
 for (const duesEligible of [false,true]) test(kind + ' rechecks eligibility before delivery ' + duesEligible, async t => {
  const f = setup(t, 'notification-dispatch', {
   env: {NOTIFICATION_DELIVERY_MODE:'live', RESEND_API_KEY:'private-provider', NOTIFICATION_FROM:'club@example.com'},
   claims: [{id:'job',kind,recipient_email:'manager@example.com',subject:'Dues',body:'Aggregate counts only'}],
   duesEligible,
  });
  const result = await f.request({}, {'x-notification-secret':'private-dispatch'});
  assert.equal(result.status,200);
  const body = await result.json();
  assert.equal(body.canceled,duesEligible ? 0 : 1);
  assert.equal(body.sent,duesEligible ? 1 : 0);
  assert.equal(f.calls.filter(c=>c.url.hostname==='api.resend.com').length,duesEligible ? 1 : 0);
 });
}

test('Address Directory roles are enforced at the Edge Function', async t => {
  const address = 'fixture@snhpinballclub.com';
  const memberRoute = { action:'alias_save', address, enabled:true, member_id:'01234567-0000-0000-0000-000000000001' };
  const externalRoute = { action:'alias_save', address, enabled:false, destination:'test@example.org', label:'Board mailbox' };
  const inbox = setup(t,'operations',{role:'inbox_member',env:{EMAIL_FORWARD_WEBMASTER_USER_ID:'user'}});
  const directory = await (await inbox.request({ action:'alias_directory' })).json();
  assert.equal(directory.editable,false);
  assert.equal(directory.webmaster,false);
  assert.equal((await inbox.request(memberRoute)).status,403);
  const deletion = {action:'alias_delete',address,revision:memberRoute.member_id};
  assert.equal((await inbox.request(deletion)).status,403);
  const deleted=[];
  const editor=setup(t,'operations',{env:{SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co'},
    deleteAlias:async(db,a,r)=>deleted.push([a,r])});
  assert.equal((await editor.request({...deletion,address:'info@snhpinballclub.com'})).status,400);
  assert.equal((await editor.request({...deletion,revision:null})).status,409);
  assert.equal((await editor.request(deletion)).status,200);
  assert.deepEqual(deleted,[[address,deletion.revision]]);
  assert.equal((await inbox.request({action:'alias_sync'})).status,403);
  assert.equal((await inbox.request({action:'alias_preview'})).status,403);
  assert.equal((await inbox.request(externalRoute)).status,403);
  assert.equal((await inbox.request({ action:'alias_test', address })).status,403);

  const admin = setup(t,'operations',{env:{
    SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co', EMAIL_FORWARD_FROM:'forward@snhpinballclub.com',
    RESEND_API_KEY:'fixture-key', NOTIFICATION_TEST_EMAIL:'test@example.org'}});
  const editable = await (await admin.request({ action:'alias_directory' })).json();
  assert.equal((await admin.request({action:'alias_sync'})).status,403);
  assert.equal(editable.editable,true);
  assert.equal(editable.webmaster,true);
  assert.equal((await admin.request(memberRoute)).status,200);
  assert.equal((await admin.request(externalRoute)).status,200);
  assert.equal((await admin.request({...externalRoute, destination:'', confirm:true, enabled:true,
    revision:memberRoute.member_id})).status,200);
  assert.ok(admin.calls.filter(call => /snh_save_alias$/.test(call.url.pathname))
    .every(call => JSON.parse(call.init.body).p_webmaster === true));
  assert.equal((await admin.request({ action:'alias_test', address, revision:memberRoute.member_id })).status,400);
  assert.ok(!admin.calls.some(call => call.url.hostname === 'api.resend.com' || call.url.pathname.endsWith('snh_alias_test')));
});

test('one-message rescue requires Club Administrator and staging only simulates synthetic mail', async t => {
 const request = { action:'inbound_forward_unassigned', id:12, destination:'fixture@example.org', confirmed:true };
 for (const role of ['inbox_member','membership_admin']) {
  const unauthorized = setup(t,'operations',{role,env:{EMAIL_FORWARD_WEBMASTER_USER_ID:'user'}});
  assert.equal((await unauthorized.request(request)).status,403);
  assert.equal(unauthorized.calls.length,2);
 }
 const env = { SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co' };
 const claim = { outcome:'claimed', lease:'fixture-lease', resend_id:sampleId('message') };
 const admin = setup(t,'operations',{env,rescueClaim:claim});
 assert.equal((await (await admin.request({action:'inbound_list',unassigned:true})).json()).canForward,true);
 const inbox = setup(t,'operations',{role:'inbox_member',env});
 assert.equal((await (await inbox.request({action:'inbound_list',unassigned:true})).json()).canForward,false);
 assert.equal((await admin.request({...request,confirmed:false})).status,400);
 assert.equal((await admin.request({...request,destination:'support@snhpinballclub.com'})).status,400);
 const response = await admin.request(request);
 assert.deepEqual(await response.json(),{ok:true,fixture:true});
 const finish = admin.calls.find(call => call.url.pathname.endsWith('snh_finish_inbox_rescue'));
 assert.equal(JSON.parse(finish.init.body).p_outcome,'fixture');
 assert.ok(!admin.calls.some(call => call.url.hostname==='api.resend.com'));

 const original = setup(t,'operations',{env,rescueClaim:{...claim,resend_id:'ordinary-message'}});
 assert.equal((await original.request(request)).status,409);
 assert.ok(!original.calls.some(call => call.url.hostname==='api.resend.com'));
 const shared = setup(t,'operations',{env,rescueClaim:{outcome:'unavailable'}});
 assert.equal((await shared.request(request)).status,409);
 assert.ok(!shared.calls.some(call => call.url.pathname.endsWith('snh_finish_inbox_rescue')));
});

test('missing forwarding sender stops before claiming the message', async t => {
 const f=setup(t,'operations',{env:{RESEND_API_KEY:'send',RESEND_INBOUND_API_KEY:'receive'}});
 const response=await f.request({action:'inbound_forward_unassigned',id:12,destination:'test+fwd@example.org',confirmed:true});
 assert.equal(response.status,503);
 assert.match((await response.json()).error,/Nothing was sent/);
 assert.ok(!f.calls.some(c=>c.url.pathname.includes('snh_claim_inbox_rescue')));
});

test('rescue explains sender domain rejection and records configuration failure', async t => {
 const f=setup(t,'operations',{env:{EMAIL_FORWARD_FROM:'forward@mail.snhpinballclub.com',
  RESEND_API_KEY:'send',RESEND_INBOUND_API_KEY:'receive'},rescueClaim:{outcome:'claimed',lease:'fixture',resend_id:'original'},
  forwardReceived:async()=>({outcome:'configuration',reason:'sender_domain'})});
 const response=await f.request({action:'inbound_forward_unassigned',id:12,destination:'fixture@example.org',confirmed:true});
 assert.equal(response.status,503);
 assert.match((await response.json()).error,/sender domain/);
 const finish=f.calls.find(c=>c.url.pathname.endsWith('snh_finish_inbox_rescue'));
 assert.equal(JSON.parse(finish.init.body).p_outcome,'configuration');
});

test('Club Administrator rescue reuses the forward helper with one destination and a stable original ID', async t => {
 const env = { EMAIL_FORWARD_FROM:'forward@snhpinballclub.com',
  RESEND_API_KEY:'fixture-send', RESEND_INBOUND_API_KEY:'fixture-receive' };
 const admin = setup(t,'operations', {
  env, rescueClaim:{outcome:'claimed',lease:'fixture-lease',resend_id:'fixture-original'},
  forwardReceived: async input => {
   assert.equal(input.inboundId,'fixture-original');
   assert.equal(input.idempotencyKey,'club-inbox-rescue/fixture-original');
   assert.equal(input.to,'fixture@example.org');
   assert.equal(await input.stillEligible(),'ready');
   return {outcome:'accepted',providerId:'fixture-accepted'};
  },
 });
 const response = await admin.request({
  action:'inbound_forward_unassigned',id:12,destination:'fixture@example.org',confirmed:true,
 });
 assert.deepEqual(await response.json(),{ok:true,fixture:false});
 const finish = admin.calls.find(call => call.url.pathname.endsWith('snh_finish_inbox_rescue'));
 assert.deepEqual(JSON.parse(finish.init.body),{
  p_id:12,p_lease:'fixture-lease',p_outcome:'accepted',p_provider:'fixture-accepted',
 });
});


test('thread previews respect role, staging, feature flag and client capability', async t => {
 const env={SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co'};
 const list={action:'inbound_list',threads:true};
 const seed={action:'inbound_sync_fixture',threads:true};
 const denied=setup(t,'operations',{denied:true,env,mirror:true});
 assert.equal((await denied.request(list)).status,403);
 assert.ok(!denied.calls.some(c=>c.url.pathname.includes('snh_inbox_page')));
 const member=setup(t,'operations',{role:'inbox_member',env,mirror:true});
 const view=await (await member.request(list)).json();
 assert.equal(view.canRunFixtures,false);
 assert.equal(view.fixtures,true);
 assert.equal((await member.request(seed)).status,403);
 const disabled=setup(t,'operations',{env});
 assert.equal((await disabled.request(seed)).status,403);
 const production=setup(t,'operations',{mirror:true,env:{INBOX_SYNC_MODE:'live'}});
 assert.equal((await production.request(seed)).status,403);
 let loaded=0;
 const admin=setup(t,'operations',{env,mirror:true,loadFixtures:async()=>loaded++});
 assert.equal((await admin.request(seed)).status,200);
 assert.equal(loaded,1);
 assert.equal((await (await admin.request(list)).json()).canRunFixtures,true);
});

test('sent previews require authorized mailbox evidence and fetch only the selected plain text',async t=>{
 const sent={email:'5a6a9a10-4f27-4b10-2358-000000000008',thread:'5a6a9a10-4f27-4b10-9358-000000000008',address:'support@snhpinballclub.com'};
 const request={action:'inbound_preview',threads:true,previewRef:'a'.repeat(64)};
 const env={SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co'};
 for(const opts of [{denied:true},{mirror:false},{sent:null}]){
  const f=setup(t,'operations',{env,mirror:true,sent,...opts});
  assert.ok([403,404].includes((await f.request(request)).status));
  assert.ok(!f.calls.some(c=>c.url.hostname==='api.resend.com'));
 }
 const staged=setup(t,'operations',{env,mirror:true,sent,role:'inbox_member'});
 assert.match((await (await staged.request(request)).json()).text,/visit the club/);
 assert.ok(!staged.calls.some(c=>c.url.hostname==='api.resend.com'));
 const live=setup(t,'operations',{env:{INBOX_SYNC_MODE:'live',RESEND_INBOX_API_KEY:'fixture'},mirror:true,sent,
   sentResponse:{id:sent.email,direction:'outbound',text:'Reply',html:'hidden'}});
 assert.deepEqual(await (await live.request(request)).json(),{text:'Reply'});
 assert.ok(live.calls.some(c=>c.url.pathname==='/inboxes/support%40snhpinballclub.com/threads/'+sent.thread+'/emails/'+sent.email));
});

test('Membership and PayPal preview templates lock the destination and action URL',async t=>{
 const f=setup(t,'email-template-tester',{env:{
  SUPABASE_URL:'https://eptbdrwmcwogxcjleudv.supabase.co',NOTIFICATION_TEST_EMAIL:'test@example.com',
  RESEND_API_KEY:'private-key',NOTIFICATION_FROM:'Club <sender@example.com>',
 }});
 const config=await (await f.request({action:'configuration'})).json();
 const previews=config.templates.filter(item=>/^snhpc-(membership-|paypal-)/.test(item.alias));
 assert.equal(previews.length,4);
 for(const {alias,fields} of previews){
  const variables=Object.fromEntries(fields.map(field=>[field.key,field.sample]));
  variables.ACTION_URL='https://invalid.example';
  assert.equal((await f.request({action:'send_test',alias,variables,to:'other@example.com'})).status,200);
  const email=JSON.parse(f.calls.filter(c=>c.url.hostname==='api.resend.com').at(-1).init.body);
  assert.deepEqual(email.to,['test@example.com']);
  assert.equal(email.template.id,alias);
  assert.match(email.template.variables.PREVIEW_BANNER,/STAGING TEMPLATE TEST/);
  const panel=alias.includes('paypal')?'operations&section=jobs':alias.includes('reminder')?'member-admin&tab=dues':'member-admin';
  assert.equal(email.template.variables.ACTION_URL,'https://staging.snhpinballclub.com/members.html?panel='+panel);
  for(const field of fields) assert.equal(email.template.variables[field.key],field.sample);
 }
});


test('Cloudflare forwarding is admin only and returns aggregate routing outcomes', async t => {
 const action = { action: 'cloudflare_forwarding' };
 const env = { CLOUDFLARE_FORWARDING_ANALYTICS_TOKEN: 'test-token' };
 const denied = setup(t, 'operations', { role: 'inbox_member', env });
 assert.equal((await denied.request(action)).status, 403);
 assert.equal(denied.calls.some(call => call.url.hostname === 'api.cloudflare.com'), false);
 const f = setup(t, 'operations', { env, cloudflare(url, init) {
   assert.equal(init.headers.Authorization, 'Bearer test-token');
   if (url.pathname.endsWith('/email/routing')) return Response.json({ result: { enabled: true } });
   const { variables } = JSON.parse(init.body);
   const rows = [['delivered','forward',8], ['deliveryFailed','forward',1],
     ['rejected','',2], ['dropped','drop',3], ['delivered','worker',9]];
   return Response.json({ data: { viewer: { zones: [{ emailRoutingAdaptiveGroups:
     rows.map(([status, action, count]) => ({count, dimensions:{date:variables.end,status,action}}))
   }] } } });
 } });
 const result = await (await f.request(action)).json();
 assert.equal(result.enabled, true);
 assert.equal(result.days.length, 30);
 assert.deepEqual(result.days.at(-1), {
   date: result.checkedAt.slice(0,10), forwarded: 8, failed: 1, rejected: 2, dropped: 3
 });
 assert.equal(result.days[0].forwarded, 0);
 const unavailable = setup(t, 'operations', { env, cloudflare(url) {
   return url.pathname.endsWith('/email/routing')
     ? Response.json({result:{enabled:false}})
     : Response.json({errors:[{message:'provider detail'}]});
 } });
 assert.deepEqual(await (await unavailable.request(action)).json(), {enabled:false,days:null});
});
