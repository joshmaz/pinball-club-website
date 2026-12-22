import test from 'node:test';
import assert from 'node:assert/strict';
import { pages, summarize, reconcile } from '../supabase/functions/inbound-email/inbox-sync.mjs';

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

test('dashboard sends re-read current state, retries do not use webhook folder or count', async () => {
  const writes = [];
  const db = { rpc(name,args) { writes.push([name,args]); return {}; } };
  const event = {type:'inbox.email.sent',data:{source:'dashboard',inbox_id:inbox.id,
    thread_id:thread.id,email_id:reply.id,thread:{folder:'archive'}}};
  const request = async url => Response.json(url.endsWith(inbox.id) ? inbox :
    url.endsWith(thread.id) ? thread : {data:[inbound,reply],has_more:false});
  await reconcile(db,'mock',event,request);
  assert.deepEqual(writes.map(w => w[0]),['snh_inbox_send','snh_sync_inbox']);
  assert.equal(writes[1][1].p_unread,null);
  assert.equal(writes[1][1].p_threads[0].folder,'inbox');
  writes.length=0;
  await reconcile(db,'mock',{...event,data:{...event.data,source:'agent'}},request);
  assert.deepEqual(writes.map(w => w[0]),['snh_sync_inbox']);
});

test('failed scans publish only failure state and stop on long throttling', async () => {
  const writes=[];
  const db = { rpc(name,args) { writes.push(args); return {}; } };
  await assert.rejects(reconcile(db,'mock',null,async () => new Response(null,{status:429,headers:{'retry-after':'60'}})));
  assert.equal(writes.length,1);
  assert.equal(writes[0].p_failed,true);
  assert.equal(writes[0].p_unread,undefined);
});
