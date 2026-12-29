import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const deletion=await readFile(new URL('../assets/js/member-account-deletion.js',import.meta.url),'utf8');
const trends=await readFile(new URL('../assets/js/member-membership-trends.js',import.meta.url),'utf8');
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.attributes={};this.value='';this.textContent='';}
  appendChild(el){this.children.push(el);return el;}
  append(...els){this.children.push(...els);}
  setAttribute(key,value){this.attributes[key]=value;}
  addEventListener(key,fn){this.listeners[key]=fn;}
  replaceChildren(){this.children=[];}
  reportValidity(){return true;}
  all(tag){return [this,...this.children.flatMap(c=>c.all(tag))].filter(c=>!tag||c.tag===tag);}
  text(){return this.textContent+this.children.map(c=>c.text()).join(' ');}
}
function setup(source,options={}) {
  const calls=[],store=new Map(options.saved||[]),root=new Element('root');
  const storage={getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k),key:i=>[...store.keys()][i],get length(){return store.size;}};
  const window={SNH_CONFIG:{supabaseUrl:'https://test.supabase.co',supabaseAnonKey:'public'},SNHSiteAuth:{getSession:async()=>{if(options.noSession)throw Error('Expired');return {access_token:'jwt'};},signOut:async()=>{calls.push('signOut');}},location:{assign:path=>calls.push(path)},snhSupabase:{rpc:async()=>({data:options.rows||[]})}};
  const context={window,sessionStorage:storage,AbortSignal,Intl,Date: options.now ? class extends Date { constructor(...args) { super(...(args.length ? args : [options.now])); } } : Date,document:{createElement:t=>new Element(t),createElementNS:(_ns,t)=>new Element(t)},fetch:async(_url,init)=>{
    const body=JSON.parse(init.body);calls.push(body);
    if(body.action==='prepare')return {ok:true,json:async()=>({receipt:'receipt'})};
    if(body.action==='delete'&&options.timeout)throw Error('Timeout');
    return {ok:true,json:async()=>({completed:body.action==='status'?options.completed!==false:true})};
  }};
  vm.runInNewContext(source,context);return {window,root,calls,store};
}
test('self deletion warns for every status, requires typed confirmation and password, and clears password after a lost response',async()=>{
 const f=setup(deletion,{timeout:true});f.window.SNHAccountDeletion.mount(f.root,{actorId:'self'});
 assert.match(f.root.text(),/does not cancel PayPal/);assert.match(f.root.text(),/Basic or inactive membership/);
 const inputs=f.root.all('input');assert.equal(inputs.find(i=>i.type==='password').autocomplete,'current-password');assert.equal(inputs.find(i=>i.type==='text').pattern,'DELETE');assert.ok(inputs.every(i=>i.required));
 inputs.find(i=>i.type==='password').value='secret';inputs.find(i=>i.type==='checkbox').checked=true;inputs.find(i=>i.type==='text').value='DELETE';
 const form=f.root.all('form')[0];await form.listeners.submit({preventDefault(){}});
 assert.equal(inputs.find(i=>i.type==='password').value,'');assert.equal(form.hidden,true);assert.equal(f.store.size,1);
 assert.equal(f.calls[0].memberId,null);assert.equal(f.calls[0].billingAcknowledged,true);
 const check=f.root.all('button').find(b=>b.textContent==='Check deletion status');await check.listeners.click();
 assert.ok(f.calls.includes('signOut'));assert.ok(f.calls.includes('signin.html?account=deleted'));assert.equal(f.store.size,0);
});
test('Website Administrator self deletion is explained; pending status can be checked without a valid session',async()=>{
 const admin=setup(deletion);admin.window.SNHAccountDeletion.mount(admin.root,{actorId:'self',websiteAdmin:true});assert.equal(admin.root.all('form').length,0);assert.match(admin.root.text(),/Another Website Administrator/);
 const pending=setup(deletion,{noSession:true,saved:[['snh-account-deletion:self','receipt']]});pending.window.SNHAccountDeletion.recoverPending(pending.root);
 await pending.root.all('button')[0].listeners.click();assert.match(pending.root.text(),/deletion completed/);assert.equal(pending.calls[0].action,'status');
});
test('admin deletion emphasizes the exact account, requires reason, and refreshes only after confirmed success',async()=>{
 let refreshed=0;const f=setup(deletion);f.window.SNHAccountDeletion.mount(f.root,{memberId:'target',actorId:'actor',name:'Member Name',email:'member@example.test',onDeleted:async()=>refreshed++});
 const target=f.root.all('p')[0];assert.deepEqual(target.all('strong').map(el=>el.textContent),['Member Name','member@example.test']);
 assert.equal(target.textContent+target.children.map(el=>el.textContent).join(''),'Permanently delete the website account for Member Name (member@example.test)?');
 const inputs=f.root.all('input');inputs[0].value='Requested';inputs.find(i=>i.type==='password').value='secret';inputs.find(i=>i.type==='checkbox').checked=true;inputs.find(i=>i.pattern==='DELETE').value='DELETE';
 await f.root.all('form')[0].listeners.submit({preventDefault(){}});assert.equal(f.calls[0].reason,'Requested');assert.equal(f.calls[0].memberId,'target');assert.equal(refreshed,1);assert.ok(!f.calls.includes('signOut'));
});
test('weekly graph uses a fixed year with monthly divisions, a counts table and gaps for missing weeks',async()=>{
 const row=(date,n)=>({snapshot_date:date,account_count:n,basic_count:n-1,full_access_count:1,volunteer_count:1,unverified_count:0});
 const f=setup(trends,{now:'2026-10-15T12:00:00Z',rows:[row('2026-09-27',4),row('2026-10-04',5),row('2026-10-15',6)]});await f.window.SNHMembershipTrends.render(f.root);
 assert.match(f.root.text(),/4 a.m. Eastern/);assert.match(f.root.text(),/2026-10-15/);assert.equal(f.root.all('table').length,1);
 assert.match(f.root.all('svg')[0].attributes['aria-label'],/X axis: date with monthly divisions. Y axis: number of accounts/);
 assert.equal(f.root.all('path').length,3);assert.equal(f.root.all('g').length,3);
 assert.equal(f.root.all('line').length,13);
 assert.match(f.root.text(),/Weekly membership counts/);
 assert.match(f.root.text(),/Nov 25/);assert.match(f.root.text(),/Oct 26/);
 const points=f.root.all('g')[0].all('text').map(c=>Number(c.attributes.x));
 assert.ok(points[0]>600,'new history stays at the end of the year instead of stretching across it');
 assert.ok(Math.abs((points[1]-points[0])/(points[2]-points[1])-7/11)<0.001,'points use actual dates, not month buckets');
 const empty=setup(trends);await empty.window.SNHMembershipTrends.render(empty.root);assert.equal(empty.root.all('svg').length,0);assert.match(empty.root.text(),/Earlier membership totals are not available/);
});

test('trends share a request with the cards, rescale, restore and inspect individual snapshots', async () => {
 const f=setup(trends,{now:'2026-10-15T12:00:00Z'});
 const cards=new Element('div');
 for(let i=0;i<4;i++)cards.append(new Element('p'));
 const row={account_count:28,basic_count:20,full_access_count:7,volunteer_count:1,unverified_count:0};
 const stats={...row,account_count:30,basic_count:19,full_access_count:9};
 let calls=0;
 f.window.snhSupabase.rpc=async()=>{calls++;return {data:[
   {...row,snapshot_date:'2026-09-13'}, {...stats,snapshot_date:'2026-09-20',volunteer_count:null}
 ]};};
 const api=f.window.SNHMembershipTrends;
 await api.refresh(cards,stats,f.root,false);
 assert.match(cards.text(),/\+2 since Sep 13.*−1 since Sep 13.*No change since Sep 13/);
 assert.equal(f.root.children.length,0);
 await api.render(f.root);
 const boxes=f.root.all('input');
 assert.deepEqual(boxes.map(b=>b.checked),[true,true,true,false,false]);
 assert.ok(!f.root.all('details')[0].open);
 boxes.forEach((b,i)=>{b.checked=i===3;});
 boxes[3].listeners.change();
 assert.equal(f.root.all('g').length,1);
 assert.equal(f.root.all('path').length,0);
 assert.match(f.root.text(),/Website Volunteers —/);
 assert.equal(f.root.all('svg')[0].all('text')[1].textContent,1);
 boxes[3].checked=false;
 boxes[3].listeners.change();
 assert.equal(f.root.all('svg').length,0);
 f.root.all('button')[0].listeners.click();
 assert.equal(f.root.all('g').length,5);
 const pick=f.root.all('select')[0];
 pick.value='0';pick.listeners.change();
 assert.match(f.root.text(),/Registered accounts 28.*Unverified accounts without Full Access 0/);
 f.root.all('rect').at(-1).listeners.pointerenter();
 assert.equal(pick.value,'1');
 assert.equal(calls,1);
});

test('trends recover after a failed request and omit deltas without a nearby snapshot', async () => {
 const f=setup(trends,{now:'2026-10-15T12:00:00Z'});
 const api=f.window.SNHMembershipTrends;
 f.window.snhSupabase.rpc=async()=>({error:true});
 await api.render(f.root);
 assert.match(f.root.text(),/retry/);
 f.window.snhSupabase.rpc=async()=>({data:[{snapshot_date:'2026-10-15',account_count:0}]});
 await api.render(f.root);
 assert.equal(f.root.all('path').length,0);
 assert.match(f.root.text(),/Registered accounts 0/);
 const cards=new Element('div');cards.append(new Element('p'));
 await api.refresh(cards,{account_count:5},f.root,false);
 assert.equal(cards.text(),'');
});

test('sample history only appears for an authorized empty staging response', async () => {
 const f=setup(trends,{now:'2026-10-15T12:00:00Z'});
 f.window.SNH_CONFIG.supabaseUrl='https://eptbdrwmcwogxcjleudv.supabase.co';
 const api=f.window.SNHMembershipTrends;
 const cards=new Element('div');cards.append(new Element('p'));
 const stats={account_count:9,basic_count:5,full_access_count:3,volunteer_count:2};
 await api.refresh(cards,stats,f.root,false);
 await api.render(f.root);
 assert.match(cards.text(),/Sample/);
 assert.match(f.root.text(),/Staging preview/);
 assert.equal(f.root.all('g').length,3);
 f.window.snhSupabase.rpc=async()=>({error:true});
 await api.refresh(cards,stats,f.root,false);
 await api.render(f.root);
 assert.doesNotMatch(f.root.text(),/Staging preview/);
 assert.match(f.root.text(),/retry/);
});

test('opening trends directly on staging previews empty history and switches to real snapshots on refresh', async () => {
 const f=setup(trends,{now:'2026-10-15T12:00:00Z'});
 f.window.SNH_CONFIG.supabaseUrl='https://eptbdrwmcwogxcjleudv.supabase.co';
 const api=f.window.SNHMembershipTrends;
 await api.render(f.root);
 assert.match(f.root.text(),/Staging preview/);
 assert.equal(f.root.all('g').length,3);
 const stats={account_count:8,basic_count:5,full_access_count:2,volunteer_count:3};
 f.window.snhSupabase.rpc=async()=>({data:[{...stats,snapshot_date:'2026-10-15',unverified_count:1}]});
 await api.refresh(new Element('div'),stats,f.root,true);
 assert.doesNotMatch(f.root.text(),/Staging preview/);
 assert.match(f.root.text(),/Registered accounts 8/);
});
