import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import data from '../assets/js/public-data.js';

const source = await readFile(new URL('../assets/js/website-health.js', import.meta.url), 'utf8');
function element(tag) {
  return { tag, isConnected: true, children: [], appendChild(n) { this.children.push(n); },
    setAttribute(k,v) { this[k]=v; }, addEventListener(k,v) { this[k]=v; } };
}
function fixture() {
  const history = new Map(), calls = [];
  const outputs = {
    '/': '<main id="home-main">',
    '/snapshots/games.json': data.createSnapshot('games', [], '2024-01-01T00:00:00Z'),
    '/snapshots/events.json': data.createSnapshot('events', [], '2024-01-01T00:00:00Z'),
    runs: {workflow_runs:[{status:'completed', conclusion:'success', updated_at:new Date().toISOString()}]},
  };
  const window = {
    SNHPublicData: data, setTimeout: fn=>fn(),
    sessionStorage: {getItem:k=>history.get(k), setItem:(k,v)=>history.set(k,v)},
    fetch: async (url, options) => {
      calls.push({url,options});
      const value = outputs[url.startsWith('https://api.github.com/') ? 'runs' : url];
      if (typeof value === 'function') return value();
      if (typeof value === 'number') return new Response('', {status:value});
      return typeof value === 'string' ? new Response(value) : Response.json(value);
    },
  };
  vm.runInNewContext(source, {window, document:{createElement:element}, AbortSignal});
  const render = async (extra={}) => {
    const parent=element('div');
    await window.SNHWebsiteHealth.render(parent, { environment:'staging', jobs:{total:2,issues:0}, email:{clear:true,detail:'0 queued'}, ...extra });
    const rows = parent.children[0]?.children[1].children || [];
    return rows.map(row=>row.children.map(n=>n.textContent).join(' '));
  };
  return {outputs,calls,render};
}

test('old unchanged snapshots are readable and checks are anonymous and environment specific',async()=>{
  const {render,calls}=fixture();
  assert.deepEqual(await render({environment:'preview'}), []);
  const rows=await render();
  assert.equal(rows.length,6);
  assert.match(rows[0],/Available/);
  assert.match(rows[1],/Readable 0 records/);
  assert.match(rows[3],/Run passed/);
  assert.match(calls[3].url,/publish-staging-snapshots/);
  await render({environment:'production'});
  assert.match(calls[7].url,/reconcile-production-snapshots/);
  assert.ok(calls.every(c=>c.options.credentials==='omit' && c.options.referrerPolicy==='no-referrer'));
});

test('missing publication retries once, stays in one row and recovers once',async()=>{
  const {render,outputs,calls}=fixture();
  const key='/snapshots/games.json', original=outputs[key];
  await render();
  outputs[key]=404;
  const rows=await render();
  assert.equal(rows.filter(r=>r.includes('HTTP 404')).length,1);
  assert.match(rows[1],/restore.*Last OK/);
  assert.equal(calls.filter(c=>c.url===key).length,3);
  assert.match((await render())[1],/HTTP 404/);
  outputs[key]=original;
  assert.match((await render())[1],/Recovered/);
  assert.doesNotMatch((await render())[1],/Recovered/);
});

test('invalid homepage and JSON, failed comparison and absent telemetry stay distinct',async()=>{
  const {render,outputs}=fixture();
  outputs['/']='<html>error</html>';
  outputs['/snapshots/events.json']={events:[]};
  outputs.runs.workflow_runs.unshift({status:'completed',conclusion:'failure'});
  const rows=await render({jobs:{total:0,issues:0},email:{}});
  assert.match(rows[0],/Invalid content/);
  assert.match(rows[2],/Invalid content/);
  assert.match(rows[3],/Check run.*Last success.*failure/);
  assert.ok(rows.slice(4).every(s=>s.includes('No data')));
  outputs.runs=403;
  assert.match((await render())[3],/No data/);
});

test('transient errors recover silently, overdue runs and existing job and queue problems are visible',async()=>{
  const {render,outputs}=fixture();
  let attempt=0;
  outputs['/']=()=>++attempt===1 ? new Response('',{status:503}) : new Response('<main id="home-main">');
  outputs.runs.workflow_runs[0].updated_at = new Date(Date.now()-49*3600000).toISOString();
  const rows=await render({jobs:{total:3,issues:1},email:{issues:'Delivery delayed'}});
  assert.match(rows[0],/Available/);
  assert.match(rows[3],/Overdue/);
  assert.match(rows[4],/Review/);
  assert.match(rows[5],/Delivery delayed/);
});
