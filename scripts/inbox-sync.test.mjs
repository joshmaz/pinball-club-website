import test from 'node:test';
import assert from 'node:assert/strict';
import { pages, summarize, reconcile, inboxEvents } from '../supabase/functions/inbound-email/inbox-sync.mjs';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const inbox = {id:id(1),email_address:'support@snhpinballclub.com',unread:0};
const thread = {id:id(2),folder:'inbox'};
const inbound = {id:id(3),direction:'inbound',from:'A <sender@example.org>',subject:'Hello',
  received_at:'2026-12-01T00:00:00Z',html:'private',text:'private'};
const reply = {id:id(4),direction:'outbound',to:['sender@example.org'],subject:'Re: Hello',received_at:'2026-12-02T00:00:00Z'};

test('reply candidates require the latest correspondent and matching subject, never retain bodies', () => {
  const history = summarize(thread,[reply,inbound]);
  assert.equal(history.messages[1].candidate,true);
  assert.doesNotMatch(JSON.stringify(history),/private/);
  for (const change of [{to:['other@example.org']},{subject:'Fwd: Hello'},{subject:'Re: Other'}]) {
    assert.equal(summarize(thread,[inbound,{...reply,...change}]).messages[1].candidate,false);
  }
  assert.equal(summarize(thread,[{...inbound,reply_to:['other@example.org']},reply]).messages[1].candidate,false);
  assert.throws(() => summarize({...thread,email_count:3},[inbound]));
});

test('pagination advances by provider ID and rejects repeated or incomplete pages', async () => {
  const rows = await pages(async path => path.endsWith('after='+id(3)) ?
    {data:[reply],has_more:false} : {data:[inbound],has_more:true},'threads?folders=archive');
  assert.deepEqual(rows,[inbound,reply]);
  await assert.rejects(pages(async () => ({data:[reply],has_more:true}),'threads'));
  await assert.rejects(pages(async () => ({data:[]}), 'threads'));
});

test('system sends re-read current state, retries do not use webhook folder or count', async () => {
  const writes = [];
  const db = { rpc(name,args) { writes.push([name,args]); return {}; } };
  const event = {type:'inbox.email.sent',data:{source:'system',inbox_id:inbox.id,
    thread_id:thread.id,email_id:reply.id,thread:{folder:'archive'}}};
  const request = async url => Response.json(url.endsWith(inbox.id) ? inbox :
    url.endsWith(thread.id) ? thread : {data:[inbound,reply],has_more:false});
  await reconcile(db,'mock',event,request);
  assert.deepEqual(writes.map(w => w[0]),['snh_inbox_send_evidence','snh_sync_inbox']);
  assert.equal(writes[1][1].p_unread,null);
  assert.equal(writes[1][1].p_threads[0].folder,'inbox');
  writes.length=0;
  await reconcile(db,'mock',{...event,data:{...event.data,source:'agent'}},request);
  assert.equal(writes[0][1].p_source,'agent');
  assert.equal(writes[1][1].p_threads[0].messages[1].replyToId,inbound.id);
});

test('failed scans publish only failure state and stop on long throttling', async () => {
  const writes=[];
  const db = { rpc(name,args) { writes.push(args); return {}; } };
  await assert.rejects(reconcile(db,'mock',null,async () => new Response(null,{status:429,headers:{'retry-after':'60'}})));
  assert.equal(writes.length,1);
  assert.equal(writes[0].p_failed,true);
  assert.equal(writes[0].p_unread,undefined);
});

test('reply all, changed correspondent, automatic replies and forwarded messages', () => {
  const match = changes => summarize(thread,[inbound,{...reply,...changes}]).messages[1].candidate;
  assert.equal(match({to:['other@example.org'],cc:['Sender <SENDER@example.org>']}),true);
  for (const changes of [{received_at:inbound.received_at},{source:'agent'},{source:'api'},
    {headers:{'Auto-Submitted':'auto-replied'}},{headers:{'X-SNH-Club-Forward':'1'}},
    {headers:{Precedence:'bulk'}}]) assert.equal(match(changes),false);
  for (const subject of ['Automatic reply: Hello','Out of office','Fwd: Hello','FW: Hello']) {
    assert.equal(summarize(thread,[{...inbound,subject},{...reply,subject:'Re: '+subject}]).messages[1].candidate,false);
  }
  const later={...inbound,id:id(9),from:'other@example.org',received_at:'2026-12-01T01:00:00Z'};
  assert.equal(summarize(thread,[reply,later,inbound]).messages[2].candidate,false);
});

test('draft evidence can arrive early, late or twice without creating or overwriting a message', async () => {
  assert.ok(inboxEvents.includes('inbox.draft.sent'));
  const writes=[];
  const db={rpc(name,args){writes.push([name,args]);return {}}};
  const data={inbox_id:inbox.id,thread_id:thread.id,email_id:reply.id};
  const draft={type:'inbox.draft.sent',data:{...data,source:'dashboard',draft_id:id(8),
    draft:{type:'reply',reply_to_email_id:inbound.id,text:'secret body'}}};
  const request=async url=>Response.json(url.endsWith(inbox.id)?inbox:
    url.endsWith(thread.id)?thread:{data:[inbound,reply],has_more:false});
  await reconcile(db,'mock',draft,request);
  assert.equal(writes.length,1);
  assert.equal(writes[0][0],'snh_inbox_send_evidence');
  assert.equal(writes[0][1].p_reply,inbound.id);
  assert.doesNotMatch(JSON.stringify(writes),/secret body/);
  await reconcile(db,'mock',{type:'inbox.email.sent',data:{...data,source:'system'}},request);
  await reconcile(db,'mock',draft,request);
  assert.deepEqual(writes[0],writes[3]);
  assert.equal(writes[2][1].p_threads[0].messages[1].candidate,true);
  await assert.rejects(reconcile(db,'mock',{...draft,data:{...draft.data,draft_id:null}},request));
});

test('poll alone recovers a missed send without any additional endpoints', async () => {
  const writes=[], calls=[];
  const db={rpc(name,args){writes.push([name,args]);return {}}};
  await reconcile(db,'mock',null,async url=>{
    const path=decodeURIComponent(new URL(url).pathname.split('/').at(-1));
    calls.push(path);
    if(path.includes('@'))return Response.json({...inbox,email_address:path});
    if(path==='threads')return Response.json({data:[thread],has_more:false});
    return Response.json({data:[inbound,reply],has_more:false});
  });
  assert.equal(calls.length,9);
  assert.equal(writes.length,3);
  for(const [name,args] of writes){
    assert.equal(name,'snh_sync_inbox');
    assert.equal(args.p_threads[0].messages[1].replyToId,inbound.id);
  }
});
