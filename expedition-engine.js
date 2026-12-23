'use strict';
const EX=require('./expedition-routes');
const MB=require('./battle-core');
const crypto=require('node:crypto');
function fail(code,status=400){const e=Error(code);e.code=code;e.status=status;throw e;}
function apply(s,b,now=Date.now(),rng=()=>crypto.randomInt(0,100000000)/100000000){
 const a=EX.slots(s);
 let result;
 if(b.action==='dispatch'){
  const err=EX.validate(s,b.route,b.heroes);if(err)fail(err);
  const r=EX.get(b.route),i=a.findIndex((x,i)=>!x&&i<EX.count(s)),bonus=EX.chance(s,r,b.heroes);
  if(i<0)fail('slots');
  a[i]={id:b.id,route:r.id,heroes:b.heroes.slice(),start:now,end:now+r.hours*3600000,bonus,ch:MB.topChapter(s)};
  result={slot:i,route:r.id};
 }else if(b.action==='cancel'){
  const i=b.slot;if(!Number.isInteger(i)||i<0||i>2)fail('slot');
  const x=a[i];if(!x||x.id!==b.expeditionId)fail('slot');
  a[i]=null;
  // No rewards/resources change. The same receipt/CAS transaction releases heroes.
  result={route:x.route,slot:i,heroes:x.heroes.slice(),cancelled:true};
 }else if(b.action==='claim'){
  const i=b.slot;if(!Number.isInteger(i)||i<0||i>2)fail('slot');
  const x=a[i];if(!x||x.id!==b.expeditionId)fail('slot');
  if(now<x.end)fail('not_ready');
  // Preserve already-determined rewards for old, in-flight expeditions.
  // New expeditions decide bonus only at claim, so cancellation cannot be used to reroll visible outcomes.
  const extra=typeof x.extra==='boolean'?x.extra:rng()*100<x.bonus;
  const r=EX.get(x.route),n=r.amount+(extra?Math.max(1,Math.floor(r.amount/2)):0),items=[];
  if(r.kind==='sparks'||r.kind==='ore'){if(s[r.kind]>1e9-n)fail('currency_limit');s[r.kind]+=n;}
  else if(r.kind==='pet'){const p=MB.petState(s);if(p.energy>1e9-n)fail('currency_limit');p.energy+=n;s._pets={...s._pets,...p};}
  else {if(s.bag.length+n>10000||s.nextId+n>1e9)fail('inventory_limit');const rr=MB.clanSeedRng(Number.isInteger(x.seed)?x.seed:crypto.randomBytes(4).readUInt32LE());for(let j=0;j<n;j++){const it=MB.rollItem(s,x.ch,undefined,rr,{r:r.kind==='gear'?1:2});s.bag.push(it);items.push(it);}}
  a[i]=null;result={route:r.id,amount:n,extra,items};
 }else fail('bad_operation');
 s._expedition={slots:a};
 // The existing transactional pet ledger also protects elemental energy.
 // All expedition operations advance the same revision, so stale older saves cannot restore rewards or erase state.
 if(!s._pets)s._pets=MB.petState(s);
 s._petRev=(Number(s._petRev)||0)+1;
 return result;
}
module.exports={...EX,apply};
