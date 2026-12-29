import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rebuild } from './rebuild.mjs';
const pay=['stamp','S','T0002','txn','USD',4000,'2026-06-02T18:00:00Z','payer','mail','agreement'];
const row=['manual','stamp','mail',null,1,null,null,null,'dues',null,null,null,'2026-06-02'];
const sync=['sync','txn','mail',null,1,4000,4000,null,'dues',[],null,null,'2026-06-02'];
test('one payment survives overlap in either source order',()=>{
  for(const inputs of [[row,sync],[sync,row]]) {
    const r=rebuild([pay],inputs,[],[]);
    assert.equal(r.overlaps,1);
    assert.equal(r.payments.length,1);
    assert.equal(r.allocations.length,1);
    assert.equal(r.allocations[0][5],true);
  }
});
test('missing, conflicting and ambiguous matches fail closed',()=>{
  assert.throws(()=>rebuild([], [row],[],[]));
  assert.throws(()=>rebuild([pay,pay],[sync],[],[]));
  assert.throws(()=>rebuild([pay,[...pay.slice(0,3),'second',...pay.slice(4)]],[row],[],[]));
  assert.throws(()=>rebuild([pay],[sync,sync],[],[]));
});
test('unknown incoming money stays outside dues',()=>{
  const r=rebuild([pay],[],[],[]);
  assert.equal(r.payments[0][8],'outside');
  assert.equal(r.allocations.length,0);
});
test('family split counts a single payment and distinct beneficiaries',()=>{
  const f=[...pay]; f[5]=9000;
  const d=[...sync]; d[5]=d[6]=9000; d[8]='family'; d[9]=['a','b','c'];
  assert.throws(()=>rebuild([f],[d],[],[]));
  d[13]=[3000,3000,3000];
  const r=rebuild([f],[d],[],[]);
  assert.equal(r.payments.length,1);
  assert.deepEqual(r.allocations.map(a=>a[4]),[3000,3000,3000]);
});
