import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const source=await readFile(new URL('../assets/js/member-operations-panel.js',import.meta.url),'utf8');
const inboxSource=await readFile(new URL('../assets/js/member-inbox-panel.js',import.meta.url),'utf8');
function fixture(pinballmap=null, jobs=[], notificationHealth=null, mode='preview', systemLog=[], messaging={}) {
 function el(tag='div') {return {tag,children:[],dataset:{},attrs:{},listeners:{},textContent:'',style:{},isConnected:true,
 querySelector(selector){return this.querySelectorAll(selector)[0];},
 appendChild(n){this.children.push(n);},replaceChildren(){this.children=[];},setAttribute(k,v){this.attrs[k]=v;},
 addEventListener(k,v){this.listeners[k]=v;},reportValidity(){return true;},checkValidity(){return true;},focus(){this.focused=true;},
 querySelectorAll(selector){return this.children.flatMap(c=>[...(selector.split(',').map(s=>s.trim()).includes(c.tag)?[c]:[]),...c.querySelectorAll(selector)]);}};}
 const nodes=new Map(['member-panel-operations','operations-content','operations-status','operations-sections','operations-refresh','operations-audit'].map(id=>[id,el()]));
 const root=nodes.get('member-panel-operations'); for(const [id,n] of nodes) if(id!=='member-panel-operations') root.appendChild(n);
 const calls=[]; let confirmation=true;
 const data={integrations:messaging.integrations||[],messages:{pending:4,failed:2},notification_health:notificationHealth,cache:{total:3,expired:1,cleanup_eligible:0},jobs:jobs,policies:[
 {provider:'matchplay',policy:'event',default_seconds:7200,seconds:7200,overridden:true}]};
 const window={SNHMemberAuditPanel:{load:async()=>{calls.push({name:'audit'});}},confirm:()=>confirmation,snhSupabase:{rpc:async(name,args)=>{
 if(name==='snh_operations_paypal') return {data:messaging.paypal};
 if(name==='snh_operations_run_paypal') {calls.push({name,args});return {data:true};}
 calls.push({name,args});
 if(name==='snh_list_snapshot_publish_receipts') return messaging.receipts;
 if(name==='snh_operations_system_log_page') {
  const start=args.p_before_id ? systemLog.findIndex(run=>run.id===args.p_before_id)+1 : 0;
  const matching=systemLog.slice(start).filter(run=>args.p_source ? run.job===args.p_source :
   run.status==='failed'||!args.p_excluded.includes(run.job));
  return {data:{rows:matching.slice(0,20),sources:[...new Set(systemLog.map(run=>run.job))],has_more:matching.length>20}};
 }
 return {data:name==='snh_publishing_discord_status'?[{status:'pending'},{status:'uncertain'},{status:'failed'}]:name==='snh_operations_snapshot'?data:name==='snh_operations_pinballmap'?pinballmap:name==='snh_operations_pintips_last_success'?messaging.pinTipsLastSuccess:name==='snh_operations_messages'?[
 {id:'id',kind:'signup',recipient_email:'<img src=x onerror=evil()>',subject:'Subject',status:'failed',attempts:3,can_retry:true}]:null};
 },functions:{invoke:async(name,{body})=>{
 calls.push({name,body});
 if(name==='email-template-tester') return {data:body.action==='configuration'?messaging.config:{ok:true}};
 if(body.action==='cloudflare_forwarding') return {data:messaging.forwarding || {enabled:null,days:null}};
 if(body.action==='inbound_list') return {data:messaging.inbound || {rows:[],attention:0}};
 return {data:name==='pinballmap-ingest'?{ok:true}:{providers:messaging.providers||[],dispatcher:{configured:true,mode}}};
 }}}};
 if(messaging.search!==undefined) {
  window.location={pathname:'/members.html',hostname:'test.example',search:messaging.search};
  window.history={replaceState:(_state,_title,path)=>{window.location.search=new URL(path,'https://test.example').search;}};
  window.SNHMemberRoutes={read:()=>({operationsSection:new URLSearchParams(window.location.search).get('section')})};
 }
 vm.runInNewContext(inboxSource,{window,document:{createElement:el}});
 vm.runInNewContext(source,{window,URLSearchParams,document:{createElement:el,getElementById:id=>nodes.get(id)}});
 return {window,panel:window.SNHMemberOperationsPanel,nodes,calls,location:window.location,confirm:v=>{confirmation=v;},buttons:()=>root.querySelectorAll('button'),
 click:async text=>{const b=root.querySelectorAll('button').find(n=>n.textContent===text);assert.ok(b,text);await b.listeners.click();await new Promise(r=>setImmediate(r));}};
}
test('non-admin never loads Operations data',async()=>{const f=fixture();f.panel.init(['membership_admin']);await f.panel.load();assert.equal(f.calls.length,0);});
test('PayPal separates activity, last successful counts and notice mode, and confirms manual runs',async()=>{
 const counts={checked:2,added:0,changed:0,unchanged:2};
 const paypal={health:'current',endpoint:true,scheduled:true,schedule:'0 10,11,22,23 * * *',success:'2026-12-27T20:17:01Z',
   counts,failures:0,timeout:false,notices:{scheduled:true,mode:'Preview',status:'succeeded',started:new Date().toISOString()}};
 const f=fixture(null,[],null,'preview',[{job:'paypal_sync',status:'succeeded',paypal:counts,trigger:'scheduled',
   started_at:'2026-12-27T20:17:00Z',finished_at:paypal.success}],{paypal});
 const text=n=>[n.textContent,...n.children.flatMap(text)].join(' ');
 const content=f.nodes.get('operations-content');
 f.panel.init(['club_admin']);await f.panel.load();
 assert.match(text(content),/Healthy.*2 checked · 0 new · 0 updated · 2 unchanged/);
 await f.click('Integrations');assert.match(text(content),/PayPal Transaction Search.*Sync endpoint configured/);
 await f.click('View PayPal jobs');assert.match(text(content),/6 AM and 6 PM Eastern.*18 hours.*36 hours.*Preview only/);
 f.confirm(false);await f.click('Run PayPal now');assert.ok(!f.calls.some(c=>c.name==='snh_operations_run_paypal'));
 f.confirm(true);await f.click('Run PayPal now');assert.equal(f.calls.filter(c=>c.name==='snh_operations_run_paypal').length,1);
 await f.click('View PayPal history');assert.match(text(content),/succeeded \(scheduled\).*2 unchanged · 1.0 s/);
 paypal.running=true;await f.click('Jobs');assert.doesNotMatch(text(content),/Run PayPal now/);
});
test('Messaging defaults to Outbound and loads each peer view independently',async()=>{
 const templates=[
  {alias:'inbox-alert',name:'Inbox alert',description:'An alert for a new message.',fields:[]},
  {alias:'welcome',name:'Welcome',description:'A welcome email.',trigger:'First sign-in.',audience:'New accounts.',
   fields:[{key:'NAME',label:'Name',sample:'Mina'}]},
 ];
 const f=fixture(null,[],null,'preview',[],{search:'?section=messaging',config:{configured:true,test_email:'test@example.com',ai_sample_configured:true,templates}});
 f.panel.init(['club_admin']);await f.panel.load();
 const content=f.nodes.get('operations-content');
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 const pressed=()=>content.querySelectorAll('button').find(b=>b.attrs['aria-pressed']==='true')?.textContent;
 const headings=()=>content.querySelectorAll('h4').map(h=>h.textContent);
 const queueCalls=()=>f.calls.filter(c=>c.name==='snh_operations_messages').length;
 const templateCalls=()=>f.calls.filter(c=>c.name==='email-template-tester');
 assert.equal(pressed(),'Outbound');
 assert.match(text(content),/Preview message/);
 assert.equal(templateCalls().length,0);
 assert.equal(queueCalls(),1);
 await f.click('Inbound');
 assert.equal(pressed(),'Inbound');
 assert.match(f.location.search,/mail=inbound/);
 assert.ok(f.calls.some(c=>c.body?.action==='inbound_list'));
 assert.equal(queueCalls(),1);
 assert.deepEqual(headings(),['Inbound email']);
 await f.click('Templates');
 assert.equal(pressed(),'Templates');
 assert.match(f.location.search,/mail=templates/);
 assert.equal(queueCalls(),1);
 assert.deepEqual(headings(),['Email templates','Email template tester']);
 assert.match(text(content),/Welcome.*First sign-in.*New accounts/);
 assert.match(text(content),/Check test@example\.com for the test email/);
 const select=content.querySelectorAll('select')[0];
 assert.deepEqual(select.children.map(option=>option.value),templates.map(template=>template.alias));
 const samples=content.querySelectorAll('fieldset')[0];
 assert.equal(samples.hidden,true);
 assert.deepEqual(samples.querySelectorAll('button').map(button=>button.textContent),['Use example data','Generate fake data with AI']);
 const sendControls=content.querySelectorAll('section').find(node=>node.className.includes('operations-email-template-tester')).children.find(node=>node.className==='operations-email-template-send');
 assert.ok(sendControls.children.some(node=>node.textContent==='Send template test'));
 assert.match(text(sendControls),/Check test@example\.com/);
 f.buttons().find(b=>b.attrs['aria-label']==='Use Welcome in tester').listeners.click();
 assert.equal(select.value,'welcome');
 assert.equal(select.focused,true);
 assert.equal(samples.hidden,false);
 assert.equal(samples.querySelectorAll('button')[1].hidden,false);
 assert.equal(content.querySelectorAll('input')[0].value,'Mina');
 select.value='inbox-alert';select.listeners.change();
 assert.equal(samples.hidden,true);
 select.value='welcome';select.listeners.change();
 assert.equal(samples.hidden,false);
 f.confirm(false);
 await f.click('Send template test');
 assert.equal(templateCalls().length,1);
 f.confirm(true);
 await f.click('Send template test');
 assert.equal(templateCalls().find(c=>c.body.action==='send_test').body.alias,'welcome');
 assert.equal(queueCalls(),1);
 await f.click('Outbound');
 assert.equal(pressed(),'Outbound');
 assert.doesNotMatch(f.location.search,/mail=/);
 assert.ok(!headings().includes('Email template tester'));
 assert.equal(queueCalls(),2);
});

test('Templates deep link shows the inventory while test delivery is unconfigured',async()=>{
 const config={configured:false,templates:[{alias:'welcome',name:'Welcome',description:'A welcome email.',fields:[]}]};
 const f=fixture(null,[],null,'preview',[],{search:'?section=messaging&mail=templates',config});
 f.panel.init(['club_admin']);await f.panel.load();
 const content=f.nodes.get('operations-content');
 assert.deepEqual(content.querySelectorAll('h5').map(h=>h.textContent),['Welcome']);
 assert.ok(content.querySelectorAll('p').some(p=>p.textContent.includes('Template testing is unavailable')));
 assert.ok(!f.buttons().some(b=>b.textContent==='Use in tester' || b.textContent==='Send template test'));
 assert.ok(!f.calls.some(c=>c.name==='snh_operations_messages'));
});
test('sections render, policy save/reset and retry require correct actions and confirmations',async()=>{
 const f=fixture();f.panel.init(['club_admin']);await f.panel.load();
 assert.ok(f.buttons().some(button => button.textContent === 'Feature Flags'));
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 assert.match(text(f.nodes.get('operations-content')),/1 queued \(includes scheduled\) \| 0 sending \| 1 failed \| 1 need a channel check/);
 await f.click('Cache');
 assert.equal(f.buttons().find(b=>b.textContent==='Save').disabled,true);
 const input=f.nodes.get('operations-content').querySelectorAll('input')[0]; input.value='3600'; input.listeners.input();
 assert.equal(f.buttons().find(b=>b.textContent==='Save').disabled,false);
 await f.click('Save'); assert.equal(f.calls.find(c=>c.name==='snh_operations_policy').args.p_seconds,3600);
 f.confirm(false); const before=f.calls.length; await f.click('Reset to Default');assert.equal(f.calls.length,before);
 f.confirm(true);await f.click('Reset to Default');assert.equal(f.calls.filter(c=>c.name==='snh_operations_policy').at(-1).args.p_seconds,null);
 await f.click('Messaging');await f.click('Retry');assert.equal(f.calls.find(c=>c.name==='snh_operations_retry').args.p_id,'id');
 assert.ok(f.buttons().every(b=>!b.disabled));
});

test('Pinball Map shows schedule health, filtered activity details and existing Run Now',async()=>{
 const run={id:'run',status:'failed',started_at:'2026-10-10T12:00:00Z',finished_at:'2026-10-10T12:00:05Z',actor:'Josh',error:'Condition import failed',
  result:{trigger:'manual',change_count:1,counts:{games:1},changes:[{title:'Rush <unsafe>',game_id:'game-id',kind:'games',action:'changed',fields:['map_at_club']}]}};
 const info={schedule:{enabled:true,cron:'0 */6 * * *',cadence:'Every six hours (UTC)'},observed_at:'2026-10-10T13:00:00Z',runs:[run],
  last_manual:run,last_change:run,last_success:{...run,status:'succeeded',finished_at:'2026-10-09T23:00:00Z'}};
 const f=fixture(info,[],null,'preview',[{id:run.id,job:'pinballmap_ingest',status:run.status,started_at:run.started_at,severity:'error',change_count:1}]);f.panel.init(['club_admin']);await f.panel.load();await f.click('Integrations');
 const texts=node=>[node.textContent,...node.children.flatMap(texts)].join(' ');
 assert.match(texts(f.nodes.get('operations-content')),/Import may be overdue/);
 const content=f.nodes.get('operations-content');
 assert.doesNotMatch(texts(content),/Condition import failed|Rush <unsafe>/);
 await f.click('View import runs');
 assert.ok(f.calls.some(c=>c.name==='snh_operations_system_log_page'&&c.args?.p_source==='pinballmap_ingest'));
 assert.equal(content.querySelectorAll('details')[0].open,true);
 assert.match(texts(content),/Manual: Josh/);
 assert.match(texts(content),/Some changes committed before failure/);
 assert.match(texts(content),/Rush <unsafe>/);
 assert.ok(content.querySelectorAll('a').some(link=>link.href==='members.html?panel=games&game=game-id'));
 await f.click('Jobs');
 assert.doesNotMatch(texts(content),/Rush <unsafe>|Latest ten runs/);
 const runNow=f.buttons().filter(b=>b.textContent==='Run Now').at(-1);
 f.confirm(false);await runNow.listeners.click();assert.ok(!f.calls.some(c=>c.name==='pinballmap-ingest'));
 f.confirm(true);await runNow.listeners.click();await new Promise(r=>setImmediate(r));assert.ok(f.calls.some(c=>c.name==='pinballmap-ingest'));
 assert.ok(f.buttons().every(b=>!b.disabled));
 info.schedule.enabled=false;await f.click('Integrations');await f.click('Refresh');assert.doesNotMatch(texts(f.nodes.get('operations-content')),/may be overdue/);
});

test('overview failure link filters messages and Audit log loads existing history',async()=>{
 const f=fixture();f.panel.init(['club_admin']);await f.panel.load();
 await f.click('2 failed messages');assert.equal(f.calls.find(c=>c.name==='snh_operations_messages').args.p_status,'failed');
 await f.click('Audit log');assert.equal(f.nodes.get('operations-audit').hidden,false);
 assert.ok(f.calls.some(c=>c.name==='audit'));
 await f.click('Overview');assert.equal(f.nodes.get('operations-audit').hidden,true);
});


test('membership snapshot job stays compact and shows first run, success counts, retry and failure honestly',async()=>{
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 for (const run of [null,
   {job:'membership_snapshot',status:'succeeded',started_at:'2026-10-16T08:00:00Z',finished_at:'2026-10-16T08:00:01Z',result:{account_count:47,full_access_count:15,volunteer_count:9}},
   {job:'membership_snapshot',status:'succeeded',started_at:'2026-10-16T08:00:00Z',result:{account_count:0,full_access_count:0,volunteer_count:0,already_captured:true}},
   {job:'membership_snapshot',status:'failed',started_at:'2026-10-16T08:00:00Z',result:{},error:'Membership snapshot failed. No new snapshot was retained.'}]) {
   const f=fixture(null,run?[run]:[]);f.panel.init(['club_admin']);await f.panel.load();await f.click('Jobs');
   const card=f.nodes.get('operations-content').children.find(n=>n.className==='operations-provider operations-snapshot');
   assert.ok(card);assert.equal(card.querySelectorAll('button').length,0);assert.match(text(card),/Daily at 4 a.m. Eastern/);
   assert.ok(card.children.length<=4,'one heading, schedule and at most two summary lines');
   if(!run)assert.match(text(card),/Awaiting first run/);
   else if(run.status==='failed'){assert.match(text(card),/Failed.*Last run:/);assert.match(text(card),/No new snapshot was retained/);assert.doesNotMatch(text(card),/registered accounts/);}
   else {assert.match(text(card),new RegExp(run.result.account_count+' registered accounts'));assert.match(text(card),/Succeeded.*Last run:/);if(run.result.already_captured)assert.match(text(card),/existing daily snapshot/);}
 }
});

test('Jobs overview surfaces failures, warnings and unfinished runs', async () => {
 const jobs = [
  {job:'pinballmap_ingest',status:'succeeded',result:{warning:'Image sync failed'}},
  {job:'cache_cleanup',status:'failed',result:{}},
  {job:'pintips_import',status:'running',started_at:'2020-01-01T00:00:00Z',result:{}},
  {job:'membership_snapshot',status:'succeeded',result:{}},
 ];
 const f=fixture(null,jobs);
 f.panel.init(['club_admin']);
 await f.panel.load();
 const cards=f.nodes.get('operations-content').children.find(node=>node.className==='operations-cards');
 const card=cards.children.find(node=>node.children[0]?.textContent==='Jobs');
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 assert.match(text(card), /Pinball Map ingest: Succeeded with warning/);
 assert.match(text(card), /Cache cleanup: Failed/);
 assert.match(text(card), /PinTips sync: Completion unknown/);
 assert.doesNotMatch(text(card), /Membership snapshots/);
});

test('Messaging overview surfaces active issues and Outbound retains queue details', async () => {
 const health = {oldest_pending_age_seconds:3700,sent_last_24h:98,rolling_limit:100,dispatcher_stale:true,
  last_successful_run_at:'2026-11-27T13:00:00Z',last_successful_run_mode:'preview',backlog_status:'clear',
  last_backlog_detected_at:'2026-11-26T13:00:00Z',last_backlog_cleared_at:'2026-11-26T14:00:00Z',peak_backlog_depth:23};
 const f = fixture(null, [], health);
 f.panel.init(['club_admin']);
 await f.panel.load();
 const text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
 const overview = () => text(f.nodes.get('operations-content'));
 assert.match(overview(), /4 queued/);
 assert.match(overview(), /Dispatcher stale/);
 assert.doesNotMatch(overview(), /Oldest pending|98 of 100 sent|Last successful dispatcher run|Peak pending/);
 assert.equal((overview().match(/2 failed messages/g) || []).length, 1);
 await f.click('2 failed messages');
 assert.match(overview(), /Oldest pending: 1 hour/);
 assert.match(overview(), /98 of 100 sent in the last 24 hours/);
 assert.match(overview(), /Last successful dispatcher run: .*\(preview\)/);
 assert.match(overview(), /Last backlog detected: .*Last backlog cleared: .*Peak pending in latest backlog: 23/);
 await f.click('Overview');
 health.backlog_status = 'daily_limit';
 await f.click('Refresh');
 assert.match(overview(), /Backlog: Daily sending allowance exhausted/);
});

test('queue test shows its staging destination and offers the queue test action', async () => {
 const f = fixture(null, [], null, 'queue_test');
 f.panel.init(['club_admin']);
 await f.panel.load();
 const text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
 assert.match(text(f.nodes.get('operations-content')), /queue_test.*configured staging test inbox/);
 await f.click('Jobs');
 assert.ok(f.buttons().some(b => b.textContent === 'Run queue test'));
 assert.ok(!f.buttons().some(b => b.textContent === 'Run live dispatch'));
});

test('Overview shows severity, no-change results and run IDs', async () => {
 const mapId='00000000-0000-4000-8000-000000000001';
 const tipsId='00000000-0000-4000-8000-000000000002';
 const run={id:mapId,job:'pinballmap_ingest',status:'succeeded',started_at:'2026-12-01T08:00:00Z',
   severity:'info',trigger:'scheduled',change_count:0};
 const pinTips={...run,id:tipsId,job:'pintips_import',
   pintips_counts:{added:0,changed:0,removed:0,timestamp_only:2,unchanged:8}};
 const unmatched={...pinTips,id:'unmatched',change_count:1,
   pintips_counts:{added:1,changed:0,removed:0,timestamp_only:0,unchanged:8},
   pintips_game_changes:[{opdb_group:'Gr8zQ',opdb_name:'Fantasy / Fairy',added:1,edited:0,removed:0,vote_only:0,games:[]}]};
 const matched={...unmatched,id:'matched',
   pintips_game_changes:[{...unmatched.pintips_game_changes[0],games:[{id:'rush',title:'Rush'}]}]};
 const f=fixture(null,[],null,'preview',[run,{...run,id:'failed-id',status:'failed',severity:'error',change_count:null},pinTips,unmatched,matched]);
 f.panel.init(['club_admin']);
 await f.panel.load();
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 const content=f.nodes.get('operations-content');
 const cards=content.children.find(node=>node.className==='operations-cards');
 const activity=cards.children.find(node=>node.className==='operations-system-activity');
 assert.ok(activity,'activity has its own Overview card');
 assert.equal(activity.children[0].tag,'details');
 const overview=text(activity);
 assert.match(overview,/Recent system activity/);
 assert.match(overview,/info succeeded \(scheduled\) · No changes/);
 assert.match(overview,/failed-id error failed/);
 assert.match(overview,/Timestamp updates only/);
 for (const runId of [mapId,tipsId]) {
   assert.ok(activity.querySelectorAll('a').some(link=>link.href==='members.html?panel=operations&section=audit&auditRun='+runId));
 }
 assert.match(overview,/0 changed, 0 removed, 2 timestamp-only updates, 8 unchanged/);
 assert.match(overview,/Fantasy \/ Fairy · 1 added.*No club catalog match/);
 assert.match(overview,/No club catalog games affected/);
 assert.match(overview,/Rush · 1 added.*Matched club catalog/);
});

test('System activity finds sources off the first page and excludes routine runs before paging',async()=>{
 const dispatch=Array.from({length:21},(_,i)=>({id:'dispatch-'+i,job:'notification_dispatch',
  started_at:'2026-12-01T08:00:00Z',status:'succeeded',severity:'info'}));
 const recent=[...dispatch,{id:'failed',job:'notification_dispatch',status:'failed',severity:'error'},
  {id:'tips',job:'pintips_import',status:'succeeded',severity:'info'}];
 const f=fixture(null,[],null,'preview',recent);
 f.panel.init(['club_admin']); await f.panel.load();
 const content=f.nodes.get('operations-content');
 const activity=content.children.find(node=>node.className==='operations-cards')
   .children.find(node=>node.className==='operations-system-activity');
 const select=activity.querySelectorAll('select')[0];
 const rows=()=>activity.querySelectorAll('tbody')[0].children;
 assert.deepEqual(select.children.map(option=>option.value),['','notification_dispatch','pinballmap_ingest','pintips_import']);
 assert.equal(rows().length,20);
 await f.click('Load older');
 assert.equal(f.calls.at(-1).args.p_before_id,'dispatch-19');
 assert.equal(f.calls.at(-1).args.p_before_started_at,'2026-12-01T08:00:00Z');
 assert.equal(rows().length,23);
 const hideDispatch=activity.querySelectorAll('input')[0];
 hideDispatch.checked=true;
 await hideDispatch.listeners.change();
 assert.equal(Array.from(f.calls.at(-1).args.p_excluded).join(','),'notification_dispatch');
 assert.equal(f.calls.at(-1).args.p_before_id,undefined);
 assert.equal(rows().length,2);
 assert.equal(rows()[0].children[2].textContent,'error');
 assert.equal(rows()[1].children[1].textContent,'PinTips sync');
 select.value='pintips_import';
 await select.listeners.change();
 assert.equal(f.calls.at(-1).args.p_source,'pintips_import');
 assert.equal(rows().length,1);
});

test('PinTips shows the worker credential and preserves successful counts after a failed attempt', async () => {
 const latest={id:'failed',job:'pintips_import',status:'failed',started_at:'2026-12-12T08:00:00Z',result:{},error:'Export download failed'};
 const success={finished_at:'2026-12-11T08:01:00Z',result:{tips:20,added:2,changed:1,removed:0,
   matched_games:8,missing_opdb_games:1,invalid_opdb_games:0,games_without_tips:2,unmatched_tip_groups:3}};
 const f=fixture(null,[latest],null,'preview',[{...latest,severity:'error'}],{
   search:'?section=integrations',providers:[{provider:'pintips',configured:true}],pinTipsLastSuccess:success
 });
 f.panel.init(['club_admin']); await f.panel.load();
 const content=f.nodes.get('operations-content');
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 assert.match(text(content), /PinTips Worker scheduler credential: Present/);
 await f.click('Jobs');
 assert.match(text(content), /Latest attempt: Failed.*Export download failed.*Last successful import:.*20 tips.*8 games matched/);
 await f.click('View PinTips activity');
 const linkParams=new URLSearchParams(f.location.search);
 assert.equal(linkParams.get('section'),'overview');
 assert.equal(linkParams.get('activitySource'),'pintips_import');
 assert.ok(f.calls.some(c=>c.name==='snh_operations_system_log_page'&&c.args?.p_source==='pintips_import'));
 assert.equal(content.querySelectorAll('details')[0].open,true);

 const direct=fixture(null,[latest],null,'preview',[],{search:f.location.search});
 direct.panel.init(['club_admin']); await direct.panel.load();
 assert.ok(direct.calls.some(c=>c.name==='snh_operations_system_log_page'&&c.args?.p_source==='pintips_import'));
});

test('Integrations counts unresolved requests and prioritizes affected providers', async () => {
 const earlier='2026-12-12T08:00:00Z';
 const later='2026-12-12T09:00:00Z';
 const integrations=[
   {provider:'matchplay',resource_type:'events',last_error_at:earlier,last_success_at:later,last_error:'Earlier failure'},
   {provider:'matchplay',resource_type:'connection_test',last_error_at:later,last_success_at:earlier},
   {provider:'pintips',resource_type:'export',last_error_at:later,last_success_at:earlier,last_error:'Export download failed'},
   {provider:'kineticist',resource_type:'game',last_error_at:later,last_success_at:null,last_error:'Provider unavailable'},
 ];
 const f=fixture(null,[],null,'preview',[],{integrations});
 f.panel.init(['club_admin']); await f.panel.load();
 const content=f.nodes.get('operations-content');
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 const cards=content.children.find(node=>node.className==='operations-cards');
 const cache=cards.children.find(node=>node.children[0]?.textContent==='Cache');
 assert.doesNotMatch(text(cache),/unresolved request error/);
 await f.click('View integrations');
 assert.match(text(content),/2 resources with unresolved request errors.*1 failed connection test/);
 assert.match(text(content),/PinTips - Needs attention.*export: Export download failed/);
 assert.match(text(content),/Connection test - Needs attention/);
 assert.match(text(content),/events.*Earlier failure/);
 assert.doesNotMatch(text(content),/events - Needs attention/);
 const headings=content.querySelectorAll('h4').map(node=>node.textContent);
 assert.deepEqual(headings.slice(0,3),['Match Play - Needs attention','PinTips - Needs attention','Kineticist - Needs attention']);
});

test('unassigned email activity leads with the subject and links to inbound mail at info severity', async () => {
 const unassigned={id:'unassigned-email',job:'email_unassigned',status:'succeeded',outcome:'unassigned',
   started_at:'2026-12-12T08:00:00Z',severity:'info',subject:'Question about visiting',
   alias:'unknown@example.com, typo@example.com'};
 const f=fixture(null,[],null,'preview',[unassigned,{...unassigned,id:'missing-subject',subject:null,alias:null}]);
 f.panel.init(['club_admin']); await f.panel.load();
 const content=f.nodes.get('operations-content');
 const rows=content.querySelectorAll('tbody')[0].children;
 assert.equal(rows[0].children[2].textContent,'info');
 const [subject,route,link]=rows[0].children[3].children;
 assert.equal(subject.textContent,'Question about visiting');
 assert.equal(route.textContent,'No route matched for unknown@example.com, typo@example.com');
 assert.equal(link.textContent,'Open inbound mail');
 assert.equal(link.href,'members.html?panel=operations&section=messaging&mail=inbound');
 assert.equal(rows[1].children[3].children[0].textContent,'(No subject)');
 assert.equal(rows[1].children[3].children[1].textContent,'No route matched.');
});

test('Operations uses the server thread count, status, previews and mailbox cursor', async()=>{
 const address='support@snhpinballclub.com';
 const received_at='2026-12-21T12:00:00Z';
 const history=[{id:1,direction:'inbound',sender:'sample@example.test',subject:'Question',received_at},
   {direction:'outbound',previewRef:'abc',replied:true,received_at}];
 const inbound={attention:1,more:true,canRunFixtures:true,mailboxes:[{stale:true}],rows:[
   {id:4,recipients:[address],received_at,forwarded_at:received_at,classification:'message'},
   {id:3,address,history,folder:'trash',stale:true},
   {id:2,address,history,folder:'inbox',replied:true},
   {id:1,address,history:[history[0]],folder:'inbox',attention:true},
   {id:null,address,history:[{direction:'outbound',subject:'Sent only',recipients:['guest@example.test'],previewRef:'xyz',received_at}],
     folder:'sent',attention:false,cursorTime:1234,cursorKey:'sent-key'}
 ]};
 const f=fixture(null,[],null,'preview',[],{search:'?section=messaging',inbound});
 f.panel.init(['club_admin']);await f.panel.load();await f.click('Inbound');
 const requests=()=>f.calls.filter(c=>c.body?.action==='inbound_list').map(c=>c.body);
 assert.equal(requests()[0].threads,true);
 assert.equal(requests()[0].sentMail,true);
 assert.equal(requests()[0].attention,true);
 const text=n=>[n.textContent,...n.children.flatMap(text)].join(' ');
 const view=text(f.nodes.get('operations-content'));
 for(const label of ['1 needs attention','Needs attention','Responded','Deleted · Last known status','Forwarded',
   'To guest@example.test','Sent only','Open in Resend','Mailbox sync incomplete','Send synthetic email','Reply sent','2 messages']) assert.ok(view.includes(label),label);
 assert.doesNotMatch(view,/Mark reviewed/);
 assert.equal(f.buttons().filter(b=>b.textContent==='Preview' && b.className==='mail-preview-link').length,7);
 await f.click('Load older mail');
 assert.equal(requests().at(-1).before,1234);
 assert.equal(requests().at(-1).beforeAddress,'sent-key');
 await f.click('Show all mail');
 assert.equal(requests().at(-1).attention,false);
 assert.equal(requests().at(-1).before,null);
});

function receiptFixture(hostname, receipts, roles = ['club_admin']) {
 const messaging = {search:'', receipts};
 const f = fixture(null, [], null, 'preview', [], messaging);
 f.location.hostname = hostname;
 const panel = {open:false};
 const list = f.nodes.get('operations-content');
 f.nodes.set('publishing-receipts', panel);
 f.nodes.set('publishing-receipt-list', list);
 f.panel.init(roles);
 return {f, panel, list, messaging,
  open: async () => {panel.open=true; panel.ontoggle(); await new Promise(r=>setImmediate(r));},
  text: () => list.querySelectorAll('h4,h5,p,summary,li,a').map(n=>n.textContent).join(' ')};
}
const receipt = {id:'ref1',dataset:'games',published_at:'2026-12-30T15:00:00Z',origin:'queued edit',
 changes:[{kind:'added',title:'Flash',id:'game1'}],revisions:['rev'],s3_version:'version+1'};

test('production receipts load on demand, preserve a no-op refresh and never link to staging',async()=>{
 const view = receiptFixture('snhpinballclub.com',{data:[receipt]});
 assert.equal(view.panel.hidden,false);
 assert.equal(view.f.calls.length,0);
 await view.open();
 const initial = view.text();
 assert.match(initial,/Production.*Games.*Latest.*Queued edit.*added · Flash.*ref1.*version\+1.*Events.*No receipt/);
 assert.equal(view.list.querySelectorAll('a').length,0);
 await view.f.click('Refresh receipts');
 assert.equal(view.text(),initial);
 assert.equal(view.f.calls.filter(c=>c.name==='snh_list_snapshot_publish_receipts').length,2);
});
test('staging distinguishes empty, confirmed, unavailable and denied receipts',async()=>{
 const view = receiptFixture('staging.snhpinballclub.com',{data:[]});
 await view.open();
 assert.match(view.text(),/No publication receipts/);
 view.messaging.receipts={data:[{...receipt,dataset:'events',origin:'reconciliation'}]};
 await view.f.click('Refresh receipts');
 assert.match(view.text(),/Staging.*Events.*Reconciliation repair/);
 assert.match(view.list.querySelectorAll('a')[0].href,/staging-snapshots.*events.*version%2B1/);
 view.messaging.receipts={data:null};
 await view.f.click('Refresh receipts');
 assert.match(view.text(),/unavailable/);
 assert.doesNotMatch(view.text(),/Flash/);
 view.messaging.receipts={error:{code:'42501'}};
 await view.f.click('Refresh receipts');
 assert.match(view.text(),/Only website administrators/);
});
test('non-admins and unknown hosts cannot request receipts',async()=>{
 for(const view of [receiptFixture('staging.snhpinballclub.com',{},['events_editor']),receiptFixture('preview.example',{})]){
  await view.open();
  assert.equal(view.panel.hidden,true);
  assert.equal(view.f.calls.length,0);
 }
});

test('one administrator warning persists through failed checks and clears on recovery',async()=>{
 const f=fixture(null,[],null,'preview',[],{search:''});
 const warning={}, message={textContent:''};
 f.nodes.set('routing-warning',warning);
 f.nodes.set('routing-warning-message',message);
 let next, calls=0, writes=0, text='';
 Object.defineProperty(message,'textContent',{get(){return text;},set(value){writes++;text=value;}});
 let health={total:8,stale:0,problems:1};
 f.window.snhSupabase.rpc=async name=>{
  assert.equal(name,'snh_route_health');
  calls++;
  return health ? {data:health} : {error:{message:'failed'}};
 };
 f.window.setTimeout=(fn,ms)=>{assert.equal(ms,600000);next=fn;return 1;};
 f.window.clearTimeout=()=>{next=null;};
 f.location.hostname='staging.snhpinballclub.com';
 f.panel.init(['club_admin']);
 assert.equal(calls,0);
 f.location.hostname='snhpinballclub.com';
 f.panel.init(['membership_admin']);
 assert.equal(calls,0);
 f.panel.init(['club_admin']);
 await new Promise(r=>setImmediate(r));
 assert.equal(warning.hidden,false);
 assert.match(text,/1 route has/);
 await next();
 assert.equal(writes,1);
 health={total:8,stale:2,problems:0};
 await next();
 assert.match(text,/no recent verification/);
 health=null;
 await next();
 assert.match(text,/unavailable/);
 health={total:8,stale:0,problems:0};
 await next();
 assert.equal(warning.hidden,true);
 health.problems=2;
 await next();
 assert.match(text,/2 routes have/);
 f.panel.init([]);
 assert.equal(warning.hidden,true);
 assert.equal(next,null);
});

test('Website Health appears only for admins on Overview and reflects Operations failures',async()=>{
 const f=fixture(null,[{job:'pinballmap_ingest',status:'failed',result:{}}],{backlog_status:'delayed',oldest_pending_age_seconds:3600},'preview',[],{search:''});
 f.location.hostname='staging.snhpinballclub.com';
 const checks=[];
 f.window.SNHWebsiteHealth={render:(_parent,options)=>checks.push(options)};
 f.panel.init(['membership_admin']);
 await f.panel.load();
 assert.equal(checks.length,0);
 f.panel.init(['club_admin']);
 await f.panel.load();
 assert.equal(checks.length,1);
 assert.equal(checks[0].environment,'staging');
 assert.equal(checks[0].jobs.issues,1);
 assert.match(checks[0].email.issues,/Delivery delayed.*2 failed messages/);
 await f.click('Jobs');
 assert.equal(checks.length,1);
});


test('Forwarding has its own deep link, alert and chart ranges', async () => {
 const days = Array.from({length:30}, (_,i) => ({
   date:new Date(Date.UTC(2026,11,i+2)).toISOString().slice(0,10),
   forwarded:i===29?8:0, failed:i===29?1:0, rejected:0, dropped:i===29?1:0
 }));
 const f = fixture(null,[],null,'preview',[],{
   search:'?section=messaging&mail=forwarding', forwarding:{enabled:true, days, checkedAt:'2026-12-31T18:00:00Z'}
 });
 f.panel.init(['club_admin']);
 await f.panel.load();
 await new Promise(resolve=>setImmediate(resolve));
 const card = f.nodes.get('operations-content').querySelectorAll('section')
   .find(section=>section.className==='operations-forwarding');
 const text=node=>[node.textContent,...node.children.flatMap(text)].join(' ');
 assert.match(text(card),/Enabled.*Needs review.*8 forwarded \/ 1 failed \/ 0 rejected \/ 1 dropped/);
 const chart=()=>card.querySelectorAll('div').find(node=>node.className==='operations-forwarding-chart');
 assert.equal(chart().children.length,7);
 assert.equal(chart().children.at(-1).children.length,3);
 assert.match(card.querySelector('a').href,/dash\.cloudflare\.com/);
 const range=card.querySelector('select');
 range.value='30';
 range.listeners.change();
 assert.equal(chart().children.length,30);
 assert.match(text(card),/Daily counts/);
});

test('Outbound and Forwarding load only their own data', async () => {
 const f = fixture(null, [], null, 'preview', [], {search:'?section=messaging'});
 const content = f.nodes.get('operations-content');
 const queueCalls = () => f.calls.filter(call => call.name === 'snh_operations_messages').length;
 const forwardingCalls = () => f.calls.filter(call => call.body?.action === 'cloudflare_forwarding').length;
 const forwardingCards = () => content.querySelectorAll('section').filter(el => el.className === 'operations-forwarding');
 f.panel.init(['club_admin']);
 await f.panel.load();
 assert.equal(queueCalls(), 1);
 assert.equal(forwardingCalls(), 0);
 assert.equal(forwardingCards().length, 0);
 await f.click('Cloudflare Forwarding');
 assert.match(f.location.search, /mail=forwarding/);
 assert.equal(forwardingCards().length, 1);
 assert.equal(queueCalls(), 1);
 assert.equal(forwardingCalls(), 1);
 await f.click('Outbound');
 assert.doesNotMatch(f.location.search, /mail=/);
 assert.equal(forwardingCards().length, 0);
 assert.equal(queueCalls(), 2);
});
