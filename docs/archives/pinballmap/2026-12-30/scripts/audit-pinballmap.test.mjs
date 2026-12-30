import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {sanitize,fetchAll,compare} from './audit-pinballmap.mjs';
const raw=JSON.parse(await readFile(new URL('../data/pinballmap-location-8908-activity.json',import.meta.url),'utf8')).user_submissions;
const baseline=sanitize(raw);
const page=n=>({pagy:{pages:7,page:n,count:314},user_submissions:raw.slice((n-1)*50,n*50)});
test('all seven baseline pages, replay and private-field removal',async()=>{
 const calls=[];
 const feed=await fetchAll(async n=>{calls.push(n);return page(n)});
 assert.deepEqual(calls,[1,2,3,4,5,6,7,1]);
 const clean=sanitize(feed.user_submissions);
 assert.equal(clean.length,314);
 assert.ok(clean.every(r=>!('submission' in r || 'user_id' in r || 'comment' in r || 'user_name' in r)));
 assert.equal(compare(baseline,clean).pairs,143);
 assert.equal(sanitize([...clean,clean[0]]).length,314);
 assert.throws(()=>sanitize([...clean,{...clean[0],machine_name:'conflict'}]),/Conflicting/);
});
test('fail closed on missing, repeated or changing pages',async()=>{
 await assert.rejects(fetchAll(async n=>n===2?page(1):page(n)),/missing/);
 await assert.rejects(fetchAll(async n=>n===2?{...page(n),user_submissions:page(1).user_submissions}:page(n)),/Incomplete/);
 let reads=0;
 await assert.rejects(fetchAll(async n=>n===1&&++reads>1?page(2):page(n)),/changing/);
});
test('reports changed, missing and new IDs and distinguishes open arrivals',()=>{
 const movement=baseline.find(r=>r.submission_type==='new_lmx');
 const result=compare(baseline,[...baseline.slice(1),{...movement,id:9999999,machine_id:999999,created_at:'2026-12-01T00:00:00Z'}].map(r=>r.id===movement.id?{...r,machine_name:'edited'}:r));
 assert.deepEqual(result.missing,[baseline[0].id]);
 assert.deepEqual(result.changed,[movement.id]);
 assert.deepEqual(result.added,[9999999]);
 assert.deepEqual(result.open_arrivals,[9999999]);
 assert.deepEqual(compare([],baseline.filter(r=>r.submission_type==='remove_machine')).unmatched.length,143);
});
test('same instant across offsets is unchanged',()=>{
 const row=baseline[0];
 assert.deepEqual(compare([row],[{...row,created_at:new Date(row.created_at).toISOString()}]).changed,[]);
});
