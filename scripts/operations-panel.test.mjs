import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const source=await readFile(new URL('../assets/js/member-operations-panel.js',import.meta.url),'utf8');
function fixture(pinballmap=null, jobs=[], notificationHealth=null, mode='preview', systemLog=[]) {
 function el(tag='div') {return {tag,children:[],dataset:{},attrs:{},listeners:{},textContent:'',
 appendChild(n){this.children.push(n);},replaceChildren(){this.children=[];},setAttribute(k,v){this.attrs[k]=v;},
 addEventListener(k,v){this.listeners[k]=v;},reportValidity(){return true;},checkValidity(){return true;},
 querySelectorAll(selector){return this.children.flatMap(c=>[...(selector.split(',').map(s=>s.trim()).includes(c.tag)?[c]:[]),...c.querySelectorAll(selector)]);}};}
 const nodes=new Map(['member-panel-operations','operations-content','operations-status','operations-sections','operations-refresh','operations-audit'].map(id=>[id,el()]));
 const root=nodes.get('member-panel-operations'); for(const [id,n] of nodes) if(id!=='member-panel-operations') root.appendChild(n);
 const calls=[]; let confirmation=true;
 const data={integrations:[],messages:{pending:4,failed:2},notification_health:notificationHealth,cache:{total:3,expired:1,cleanup_eligible:0},jobs:jobs,policies:[
 {provider:'matchplay',policy:'event',default_seconds:7200,seconds:7200,overridden:true}]};
 const window={SNHMemberAuditPanel:{load:async()=>{calls.push({name:'audit'});}},confirm:()=>confirmation,snhSupabase:{rpc:async(name,args)=>{
 calls.push({name,args}); return {data:name==='snh_publishing_discord_status'?[{status:'pending'},{status:'uncertain'},{status:'failed'}]:name==='snh_operations_snapshot'?data:name==='snh_operations_system_log'?systemLog.filter(run=>!args?.p_source||run.job===args.p_source):name==='snh_operations_pinballmap'?pinballmap:name==='snh_operations_messages'?[
 {id:'id',kind:'signup',recipient_email:'<img src=x onerror=evil()>',subject:'Subject',status:'failed',attempts:3,can_retry:true}]:null};
 },functions:{invoke:async(name)=>{calls.push({name});return {data:name==='pinballmap-ingest'?{ok:true}:{providers:[],dispatcher:{configured:true,mode}}};}}}};
 vm.runInNewContext(source,{window,document:{createElement:el,getElementById:id=>nodes.get(id)}});
 return {panel:window.SNHMemberOperationsPanel,nodes,calls,confirm:v=>{confirmation=v;},buttons:()=>root.querySelectorAll('button'),
 click:async text=>{const b=root.querySelectorAll('button').find(n=>n.textContent===text);assert.ok(b,text);await b.listeners.click();await new Promise(r=>setImmediate(r));}};
}
test('non-admin never loads Operations data',async()=>{const f=fixture();f.panel.init(['membership_admin']);await f.panel.load();assert.equal(f.calls.length,0);});
test('sections render, policy save/reset and retry require correct actions and confirmations',async()=>{
 const f=fixture();f.panel.init(['club_admin']);await f.panel.load();
 assert.equal(f.buttons().length,13);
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

test('Pinball Map shows overdue, latest meaningful changes, manual attribution and existing Run Now',async()=>{
 const run={id:'run',status:'failed',started_at:'2026-10-10T12:00:00Z',finished_at:'2026-10-10T12:00:05Z',actor:'Josh',error:'Condition import failed',
  result:{trigger:'manual',change_count:1,counts:{games:1},changes:[{title:'Rush <unsafe>',game_id:'game-id',kind:'games',action:'changed',fields:['map_at_club']}]}};
 const info={schedule:{enabled:true,cron:'0 */6 * * *',cadence:'Every six hours (UTC)'},observed_at:'2026-10-10T13:00:00Z',runs:[run],
  last_manual:run,last_change:run,last_success:{...run,status:'succeeded',finished_at:'2026-10-09T23:00:00Z'}};
 const f=fixture(info);f.panel.init(['club_admin']);await f.panel.load();await f.click('Integrations');
 const texts=node=>[node.textContent,...node.children.flatMap(texts)].join(' ');
 assert.match(texts(f.nodes.get('operations-content')),/Import may be overdue/);
 assert.match(texts(f.nodes.get('operations-content')),/Last manual invocation:.*Josh/);
 assert.match(texts(f.nodes.get('operations-content')),/Most recent changes/);
 assert.match(texts(f.nodes.get('operations-content')),/Rush <unsafe>/);
 const link=f.nodes.get('operations-content').querySelectorAll('a')[0];assert.equal(link.href,'members.html?panel=games&game=game-id');
 await f.click('View import runs');assert.match(texts(f.nodes.get('operations-content')),/Some changes committed before failure/);
 const runNow=f.buttons().filter(b=>b.textContent==='Run Now').at(-1);
 f.confirm(false);await runNow.listeners.click();assert.ok(!f.calls.some(c=>c.name==='pinballmap-ingest'));
 f.confirm(true);await runNow.listeners.click();await new Promise(r=>setImmediate(r));assert.ok(f.calls.some(c=>c.name==='pinballmap-ingest'));
 assert.ok(f.buttons().every(b=>!b.disabled));
 info.schedule.enabled=false;await f.click('Refresh');assert.doesNotMatch(texts(f.nodes.get('operations-content')),/may be overdue/);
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

test('Messaging overview shows current queue health and the last recovered incident', async () => {
 const health = {oldest_pending_age_seconds:3700,sent_last_24h:98,rolling_limit:100,dispatcher_stale:true,
  last_successful_run_at:'2026-11-27T13:00:00Z',last_successful_run_mode:'preview',backlog_status:'clear',
  last_backlog_detected_at:'2026-11-26T13:00:00Z',last_backlog_cleared_at:'2026-11-26T14:00:00Z',peak_backlog_depth:23};
 const f = fixture(null, [], health);
 f.panel.init(['club_admin']);
 await f.panel.load();
 const text = node => [node.textContent, ...node.children.flatMap(text)].join(' ');
 const overview = () => text(f.nodes.get('operations-content'));
 assert.match(overview(), /4 queued/);
 assert.match(overview(), /Oldest pending: 1 hour/);
 assert.match(overview(), /98 of 100 sent in the last 24 hours/);
 assert.match(overview(), /Last successful dispatcher run: .*\(preview\)/);
 assert.match(overview(), /Dispatcher stale/);
 assert.match(overview(), /Backlog: Clear.*Last backlog detected: .*Last backlog cleared: .*Peak pending in latest backlog: 23/);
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
 const run={id:'run-id',job:'pinballmap_ingest',status:'succeeded',started_at:'2026-12-01T08:00:00Z',
   severity:'info',trigger:'scheduled',change_count:0};
 const f=fixture(null,[],null,'preview',[run,{...run,id:'failed-id',status:'failed',severity:'error',change_count:null}]);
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
 assert.match(overview,/run-id info succeeded \(scheduled\) · No changes/);
 assert.match(overview,/failed-id error failed/);
});

test('Source includes every recorded job and requests filtered history from the server',async()=>{
 const sources=['notification_dispatch','pinballmap_ingest','future_job'];
 const recent=sources.map(job=>({id:job,job,status:'succeeded',severity:'info'}));
 const f=fixture(null,recent,null,'preview',recent);
 f.panel.init(['club_admin']); await f.panel.load();
 const content=f.nodes.get('operations-content');
 const activity=content.children.find(node=>node.className==='operations-cards')
   .children.find(node=>node.className==='operations-system-activity');
 const select=activity.querySelectorAll('select')[0];
 assert.deepEqual(select.children.map(option=>option.value),['','future_job','notification_dispatch','pinballmap_ingest']);
 select.value='pinballmap_ingest';
 await select.listeners.change();
 assert.equal(f.calls.at(-1).args.p_source,'pinballmap_ingest');
 const rows=activity.querySelectorAll('tbody')[0].children;
 assert.equal(rows.length,1);
 assert.equal(rows[0].children[1].textContent,'Pinball Map ingest');
 select.value='';
 await select.listeners.change();
 assert.equal(f.calls.at(-1).args.p_source,undefined);
 assert.equal(activity.querySelectorAll('tbody')[0].children.length,3);
});
