import test from 'node:test';
import assert from 'node:assert/strict';
import {deleteAlias, reconcileRoutes, syncRoutes, provider, sendAliasNotice} from '../supabase/functions/_shared/directory-routing.mjs';

const address = 'alias@snhpinballclub.com';
const destination = 'member@example.org';
const active = {address,destination,enabled:true,rule:'existing'};
const drop = {enabled:true,matchers:[{type:'all'}],actions:[{type:'drop'}]};
function forward(email=destination,id='existing'){
  return {id,enabled:true,matchers:[{type:'literal',field:'to',value:address}],
    actions:[{type:'forward',value:[email]}]};
}
function fixture(existing=[],targets=[{email:destination,verified:'now'}]){
  const log=[];
  const api={
    rules: async()=>[...existing,drop],
    destinations:async()=>targets,
    forward:async(id,alias,email)=>{
      assert.equal(alias,address);
      log.push(id?'update':'create');
      existing=[forward(email,id||'new')];
      return {result:existing[0]};
    },
    remove:async id=>{assert.equal(id,'existing');log.push('remove');existing=[];},
    verify:async email=>{assert.equal(email,destination);log.push('verify');}
  };
  const run=async(row=active,apply=true,current)=> (await reconcileRoutes([row],api,apply,current))[0];
  return {run,api,log};
}
test('adopts matching rules without writing, then stays idempotent',async()=>{
  const {run,log}=fixture([forward()]);
  for(const shared of [true,false]){
    const row={...active,shared,rule:null};
    assert.equal((await run(row,false)).status,'adopt');
    assert.deepEqual(await run(row),{address,rule:'existing',status:'active'});
    assert.equal((await run()).status,'active');
  }
  assert.deepEqual(log,[]);
});
test('does not own divergent, duplicate, shared or reassigned rules',async()=>{
  for(const rules of [[forward('other@example.org')],[forward(),forward()]]){
    const {run,log}=fixture(rules);
    assert.equal((await run({...active,rule:null})).status,'conflict');
    assert.equal((await run({...active,shared:true})).status,'conflict');
    assert.deepEqual(log,[]);
  }
  const {run,log}=fixture([forward('other@example.org','unowned')]);
  assert.equal((await run()).status,'conflict');
  assert.deepEqual(log,[]);
});
test('removes old destination before verification, waits and activates once',async()=>{
  const targets=[];
  const {run,log}=fixture([forward('former@example.org')],targets);
  assert.equal((await run(active,false)).status,'remove');
  assert.deepEqual(log,[]);
  const next={...active,...await run()};
  assert.equal(next.status,'pending');
  assert.equal((await run(next)).status,'pending');
  targets[0].verified='now';
  assert.equal((await run(next)).status,'active');
  assert.deepEqual(log,['remove','verify','create']);
});
test('verified destination changes, suspension, eligibility loss and retry',async()=>{
  const {run,api,log}=fixture([forward('old@example.org')]);
  assert.equal((await run()).status,'active');
  assert.deepEqual(log,['update']);
  const disabled={...active,destination:null,enabled:false};
  const remove=api.remove;
  api.remove=async()=>{ throw Error('timeout'); };
  assert.equal((await run(disabled)).status,'revocation');
  api.remove=remove;
  assert.equal((await run(disabled)).status,'disabled');
  assert.equal((await run({...active,destination:null})).status,'ineligible');
  assert.deepEqual(log,['update','remove']);
});
test('no writes on stale data, unsafe catch-all or staging',async()=>{
  const {run,api,log}=fixture();
  await run(active,true,async()=>false);
  api.rules=async()=>[];
  assert.equal((await run()).status,'unsafe');
  await assert.rejects(syncRoutes({},true,{get:()=> 'staging'}),/not configured/);
  assert.deepEqual(log,[]);
});
test('reads all destination pages before deciding verification',async()=>{
  const client=provider('fixture',async url=>{
    const page=new URL(url).searchParams.get('page');
    return Response.json({success:true,result:[page],result_info:{total_count:2}});
  });
  assert.deepEqual(await client.destinations(),['1','2']);
});

test('introduce before verification, confirm after verified readback, skip steady state', async()=>{
  const targets=[];
  const {api,log}=fixture([],targets);
  let row={...active,rule:null,status:'queued'};
  const sync=async (apply=true)=>{
    const [next]=await reconcileRoutes([row],api,apply,undefined,async (_,kind)=>log.push(kind));
    if(apply) row={...row,...next};
  };
  await sync(false);
  assert.deepEqual(log,[]);
  await sync();
  await sync();
  assert.deepEqual(log,['intro','verify']);
  targets[0].verified='now';
  await sync();
  await sync();
  assert.deepEqual(log,['intro','verify','create','active']);
});

test('fail closed on introduction errors and retry confirmation without changing the rule', async()=>{
  const {api,log}=fixture([],[]);
  const fail=async()=>{throw Error('not accepted')};
  const [blocked]=await reconcileRoutes([active],api,true,undefined,fail);
  assert.equal(blocked.status,'intro_retry');
  assert.deepEqual(log,[]);
  const verified=fixture();
  const [retry]=await reconcileRoutes([active],verified.api,true,undefined,fail);
  assert.equal(retry.status,'notice_retry');
  await reconcileRoutes([{...active,...retry}],verified.api,true,undefined,async (_,kind)=>verified.log.push(kind));
  assert.deepEqual(verified.log,['create','active']);
});

test('do not announce a shared route, ordinary adoption, or a failed readback', async()=>{
  const {api,log}=fixture([forward()]);
  const notify=async (_,kind)=>log.push(kind);
  await reconcileRoutes([{...active,shared:true,status:'queued'},{...active,rule:null}],api,true,undefined,notify);
  assert.deepEqual(log,[]);
  const missing=fixture();
  missing.api.rules=async()=>[drop];
  await reconcileRoutes([active],missing.api,true,undefined,notify);
  assert.deepEqual(log,[]);
});

test('Resend uses only the resolved recipient, a stable key and the club template',async()=>{
  let accepted=false;
  const db={rpc:async (_,args)=>{if(args.p_provider) accepted=true; return {data:{id:'notice-id',accepted}};}};
  const env={get:k=>({SUPABASE_URL:'https://dawypferbucqanrkcdkj.supabase.co',
    RESEND_API_KEY:'fixture',NOTIFICATION_FROM:'Club <club@example.org>'})[k]};
  const calls=[];
  const send=()=>sendAliasNotice(db,'lease',env,active,'intro',async (_,options)=>{
    calls.push(options);
    return calls.length===1 ? new Response(null,{status:503}) : Response.json({id:'accepted'});
  });
  await assert.rejects(send());
  await send();
  await send();
  assert.equal(calls.length,2);
  assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);
  const body=JSON.parse(calls[1].body);
  assert.deepEqual(body.to,[destination]);
  assert.deepEqual(body.template,{id:'snhpc-alias-intro-v1',variables:{CLUB_ADDRESS:address}});
  await assert.rejects(sendAliasNotice(db,'lease',{get:()=> 'staging'},active,'intro'));
});

test('delete only the selected managed rule, confirm removal and preserve destinations',async()=>{
  const run=async({rules=[drop,forward()],row={},stage=false,stuck=false,fail=false}={})=>{
    const calls=[];
    const db={rpc:async(name,args)=>{
      calls.push(name);
      if(name==='snh_routing_snapshot') return {data:[{...active,revision:'rev',...row}]};
      if(name==='snh_routing_delete_alias') {
        assert.equal(args.p_address,address);
        assert.equal(args.p_revision,'rev');
        assert.equal(args.p_actor,'admin');
      }
      return {data:true};
    }};
    const env={get:key=>key==='SUPABASE_URL' ?
      (stage?'https://eptbdrwmcwogxcjleudv.supabase.co':'https://dawypferbucqanrkcdkj.supabase.co'):'test'};
    const request=async(url,{method})=>{
      calls.push(method);
      assert.match(url,/routing\/rules/);
      if(method==='DELETE'){
        assert.ok(url.endsWith('/existing'));
        if(!stuck) rules=rules.filter(r=>r.id!=='existing');
      }
      return Response.json({success:true,result:rules});
    };
    const result=deleteAlias(db,address,'rev','admin',env,request);
    if(fail) await assert.rejects(result); else await result;
    assert.equal(calls.at(-1),fail?'snh_routing_finish':'snh_routing_delete_alias');
    return calls.slice(1,-1);
  };
  assert.deepEqual(await run(),['GET','DELETE','GET']);
  assert.deepEqual(await run({rules:[drop],row:{enabled:false,rule:null}}),['GET']);
  assert.deepEqual(await run({stage:true}),[]);
  assert.deepEqual(await run({row:{shared:true},fail:true}),[]);
  assert.deepEqual(await run({row:{revision:'changed'},fail:true}),[]);
  assert.deepEqual(await run({rules:[drop,forward(destination,'unmanaged')],fail:true}),['GET']);
  assert.deepEqual(await run({rules:[forward()],fail:true}),['GET']);
  assert.deepEqual(await run({stuck:true,fail:true}),['GET','DELETE','GET']);
});
