import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const source = 'https://pinballmap.com/api/v1/user_submissions/location.json';
const baseline = new URL('../data/pinballmap-location-8908-activity.json', import.meta.url);
const read = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const hash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const movement = t => ['new_lmx', 'remove_machine'].includes(t);
const day = new Intl.DateTimeFormat('sv-SE', { timeZone:'America/New_York' });

export function sanitize(rows) {
  const ids = new Map();
  for (const r of rows) {
    const {id, submission_type, created_at, location_id, machine_id, machine_name, deleted_at} = r;
    if (location_id !== 8908 || !Number.isSafeInteger(id) || !Number.isFinite(Date.parse(created_at))
        || !/(Z|[+-]\d\d:\d\d)$/.test(created_at) || !/^[a-z_]+$/.test(submission_type)
        || (movement(submission_type) && !Number.isSafeInteger(machine_id))) throw Error('Invalid activity or unexpected location');
    const item = {id, submission_type, created_at, location_id, machine_id:machine_id ?? null,
      machine_name:machine_name ?? null, deleted_at:deleted_at ?? null};
    if (ids.has(id) && JSON.stringify(ids.get(id)) !== JSON.stringify(item)) throw Error('Conflicting submission ID ' + id);
    ids.set(id, item);
  }
  return [...ids.values()].sort((a,b) => Date.parse(a.created_at)-Date.parse(b.created_at) || a.id-b.id);
}

export async function fetchAll(get) {
  const rows = [], sizes = [];
  let count, pages, first;
  for (let page=1; page<=1000; page++) {
    const {pagy, user_submissions: batch} = await get(page);
    if (page===1) {
      count = Number(pagy?.count);
      pages = Number(pagy?.pages);
      if (!Number.isSafeInteger(count) || count<1 || !Number.isSafeInteger(pages) || pages<1 || pages>1000) throw Error('Invalid pagination');
      first = hash(sanitize(batch));
    }
    if (Number(pagy.count)!==count || Number(pagy.pages)!==pages || Number(pagy.page ?? page)!==page || !batch.length) throw Error('Feed changed or page missing');
    rows.push(...batch);
    sizes.push(batch.length);
    if (page===pages) break;
  }
  const check = await get(1);
  if (Number(check.pagy.count)!==count || hash(sanitize(check.user_submissions))!==first || sanitize(rows).length!==count)
    throw Error('Incomplete or changing feed. Repeat full download.');
  return {meta:{fetched_at:new Date().toISOString(), submission_count:count, pages, sizes, first_page_rechecked:true}, user_submissions:rows};
}

async function getPage(page) {
  const token = process.env.PINBALLMAP_API_TOKEN?.trim();
  if (!token) throw Error('Set PINBALLMAP_API_TOKEN or provide an export file.');
  const url = new URL(source);
  url.search = new URLSearchParams({id:'8908', limit:'50', page:String(page), api_token:token});
  const res = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(30000)}).catch(()=>null);
  if (!res?.ok) throw Error('Pinball Map request failed on page ' + page + ' (' + (res?.status ?? 'network') + ')');
  return res.json().catch(()=>{throw Error('Invalid API response')});
}

const normalized = row => ({...row, created_at:Date.parse(row.created_at),
  deleted_at:row.deleted_at ? Date.parse(row.deleted_at) : null});

export function compare(original, rows) {
  const before = new Map(original.map(r=>[r.id,r])), after = new Set(rows.map(r=>r.id));
  const added=[], changed=[], unmatched=[], open=new Map(), counts={};
  let pairs=0;
  for (const r of rows) {
    const {id,submission_type:t,machine_id:m} = r;
    if (!before.has(id)) added.push(id);
    else if (hash(normalized(before.get(id)))!==hash(normalized(r))) changed.push(id);
    counts[t]=(counts[t]||0)+1;
    if (r.deleted_at || !movement(t)) continue;
    if (t==='new_lmx') {
      if (open.has(m)) unmatched.push({type:'consecutive arrivals',ids:[open.get(m),id],machine_id:m});
      open.set(m,id);
    } else if (open.delete(m)) pairs++;
    else unmatched.push({type:'departure without arrival',id,machine_id:m});
  }
  return {counts, pairs, unmatched, open_arrivals:[...open.values()], added, changed,
    missing:original.filter(r=>!after.has(r.id)).map(r=>r.id)};
}

async function main() {
  const [input,output] = process.argv.slice(2);
  if (!input || !output) throw Error('Usage: node scripts/audit-pinballmap.mjs --live|--baseline|export.json new-output-directory');
  const old = await read(baseline);
  const original = sanitize(old.user_submissions);
  if (original.length!==314) throw Error('Original 314-row baseline required');
  const feed = input==='--live' ? await fetchAll(getPage) : input==='--baseline' ? old : await read(input);
  const rows = sanitize(feed.user_submissions);
  const expected = feed.meta?.submission_count ?? feed.pagy?.count;
  if (!rows.length || (expected!=null && +expected!==rows.length)) throw Error('Export count mismatch');
  const manifest = {source,location_id:8908,mode:input==='--live'?'live':input==='--baseline'?'baseline only':'supplied export',
    retrieved:feed.meta?.fetched_at ?? null, pages:feed.meta?.sizes ?? null,
    first_page_rechecked:feed.meta?.first_page_rechecked === true, records:rows.length, duplicate_ids:feed.user_submissions.length-rows.length,
    first:rows[0].created_at,last:rows.at(-1).created_at, sha256:hash(rows),baseline_sha256:hash(original),
    ...compare(original,rows)};
  const dir = resolve(output);
  await mkdir(dir);
  const save=(name,obj)=>writeFile(join(dir,name),JSON.stringify(obj,null,2)+'\n',{flag:'wx'});
  await save('activity.json',{meta:{location_id:8908,submission_count:rows.length,fetched_at:manifest.retrieved},user_submissions:rows});
  await save('movements.json',rows.filter(r=>movement(r.submission_type)&&!r.deleted_at)
    .map(r=>({...r,club_date:day.format(new Date(r.created_at))})));
  await save('audit.json',manifest);
  console.log(JSON.stringify(manifest));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(e=>{ console.error(e instanceof SyntaxError?'Invalid export JSON':e.message); process.exitCode=1; });
