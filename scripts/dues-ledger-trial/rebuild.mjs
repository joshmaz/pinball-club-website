import {collectLive} from '../../supabase/functions/_shared/paypal-report.mjs';
import {createHash} from 'node:crypto';

// No writer or logging. Keep matching keys in the authorized comparison process.
export async function readReport(env) {
  const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,24);
  const all=new Map();
  for(let m=0;m<12;m+=3){
    const data=await collectLive({
      clientId:env.PAYPAL_LIVE_CLIENT_ID,secret:env.PAYPAL_LIVE_SECRET,
      start:new Date(Date.UTC(2026,m,1)).toISOString(),
      end:new Date(Math.min(Date.UTC(2026,m+3,1),Date.parse('2026-12-28T20:17:00Z'))).toISOString()
    });
    for (const r of data) {
      if (!(Number(r.gross?.value)>0)) continue;
      const mail=(r.email||'').trim().toLowerCase();
      if(!mail || !r.payerId || !r.id) throw Error('Missing provider identity');
      const key=JSON.stringify([r.id,r.event]);
      const row=[hash(mail+'|'+Math.floor(Date.parse(r.initiated)/1000)),r.status,r.event,
        hash(r.id),r.gross.currency_code,Math.round(Number(r.gross.value)*100),
        new Date(r.initiated).toISOString(),hash(r.payerId),hash(mail),r.reference?hash(r.reference):null];
      if(all.has(key)&&JSON.stringify(all.get(key))!==JSON.stringify(row)) throw Error('Changed event');
      all.set(key,row);
    }
  }
  return [...all.values()];
}

// Inputs are pseudonymous, in-memory extracts. Never serialize email or provider identifiers.
// Prices are integer cents. Every PayPal transaction has a single row, even on overlap.
export function rebuild(feed, decisions, links, before) {
  const check = (ok, why) => { if (!ok) throw Error(why); };
  const key = () => {
    const keys = new Map();
    return value => {
      if (value == null) return null;
      if (!keys.has(value)) keys.set(value,keys.size+1);
      return keys.get(value);
    };
  };
  const payer=key(), address=key(), member=key(), agreement=key(), person=key(), rule=key();
  const names = (mail, family) => person(JSON.stringify([mail,family]));
  const oldAccount=key(), oldPerson=key();
  const baseline=before.map(([mail,family,id,date,start,months,account,who,monitored]) =>
    [oldAccount(account),oldPerson(who),names(mail,family),member(id),date,start,months,monitored]);
  const contacts=links.map(x=>[address(x.mail),member(x.member),x.enabled,x.until_date]);
  const byId=new Map(), byStamp=new Map(), assigned=new Map();
  for (const row of feed) {
    const [stamp,status,,id,currency,gross,,pid,mail]=row;
    check(status==='S' && currency==='USD' && gross>0 && pid && mail && !byId.has(id),'Invalid or duplicate payment');
    byId.set(id,row);
    byStamp.set(stamp,byStamp.has(stamp)?null:row);
  }
  let overlaps=0;
  for (const d of decisions) {
    const [origin,ref,mail,,,gross]=d;
    const row=origin==='manual'?byStamp.get(ref):byId.get(ref);
    check(row && row[8]===mail && (gross==null || gross===row[5]),'Unresolved source match');
    const prior=assigned.get(row[3]);
    if (prior) {
      check((prior[0]==='manual') !== (origin==='manual'),'Duplicate decision');
      overlaps++;
      if(origin==='manual') continue;
    }
    assigned.set(row[3],d);
  }
  const gifts=feed.filter(r=>assigned.get(r[3])?.[8]==='gift' && r[2]==='T0002' && r[9]);
  const payments=[], allocations=[];
  const eastern=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York'});
  for (const r of feed) {
    const [, ,code,id,,gross,at,pid,mail,ref]=r;
    const tx=payments.length+1, d=assigned.get(id);
    const gift=gifts.find(g=>g[9]===ref && g[7]===pid && g[5]===gross && g[2]===code);
    const kind=d?.[8] ?? (gift?'gift':'outside');
    const date=eastern.format(new Date(at));
    if (d) check(d[12]===date,'Receipt date mismatch');
    const dues=d ? d[6]??gross : 0;
    const split=d?.[9]??[];
    const decision=d??(gift?assigned.get(gift[3]):null);
    payments.push([tx,payer(pid),address(mail),agreement(ref),code,date,gross,dues,kind,
      d?.[7]??null,rule(decision?.[10]),d?.[11]??null]);
    if(!dues) continue;
    check((kind==='family')===(split.length>0),'Invalid household');
    const shares=split.length<2 ? [dues] : d[13]?.length ? d[13] : decisions.find(x=>
      x[8]==='family' && x[2]===mail && x[6]===dues && x[13]?.length &&
      JSON.stringify(x[9])===JSON.stringify(split))?.[13];
    check(shares?.length===(split.length||1) && shares.every(v=>Number.isSafeInteger(v)&&v>0)
      && shares.reduce((a,b)=>a+b,0)===dues,'Unverified split');
    for(const [index,label] of (split.length?split:[null]).entries()){
      const each=shares[index];
      const contact=links.find(x=>x.mail===mail);
      const monitored=d[0]==='sync' && (code==='T0002'||kind==='family'||!!contact?.enabled)
        || d[0]==='manual' && !!contact?.enabled;
      allocations.push([tx,names(mail,label),d[3]??date,d[4],each,monitored]);
    }
  }
  return {payments,allocations,contacts,baseline,overlaps};
}

export function loadTrial(data,ddl,checks){
  const value=v=>{
    if(v==null)return "null";
    if(Number.isSafeInteger(v)||typeof v==='boolean')return String(v);
    if(typeof v==='string'&&/^[a-zA-Z0-9-]+$/.test(v))return "'"+v+"'";
    throw Error("Unexpected staging value");
  };
  const insert=(table,rows)=>"insert into "+table+" values "+rows.map(r=>"("+r.map(value).join(",")+")").join(",")+";\n";
  return "begin;\n"+ddl+insert("contact",data.contacts)+insert("payment",data.payments)
    +insert("allocation",data.allocations)+insert("baseline",data.baseline)+checks+"\ncommit;";
}
