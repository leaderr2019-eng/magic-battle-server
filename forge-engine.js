'use strict';
const MB=require('./battle-core');
const {randomInt}=require('node:crypto');
  const COSTS=Object.freeze([20,50,100,200]);
  const fail=code=>{const e=Error('forge_'+code);e.status=400;e.code=e.message;throw e;};
  function available(s,it){
    return !!it&&Number.isSafeInteger(it.id)&&it.id>0&&Number.isInteger(it.r)&&it.r>=0&&it.r<MB.RARITY.length&&
      MB.SLOTS.includes(it.slot)&&Number.isInteger(it.ch)&&it.ch>=1&&it.ch<=5&&
      (it.slot!=='amulet'||Object.hasOwn(MB.AMULETS,it.amu))&&!it.locked&&!it.heroOnly&&!it.skinIcon&&!it.customName&&
      !MB.ownerOf(s,it.id);
  }
  function eligible(s,it,r){
    return available(s,it)&&it.r<COSTS.length&&(r===undefined||it.r===r);
  }
  function preview(s,ids){
    if(!Array.isArray(ids)||ids.length!==5||new Set(ids).size!==5||ids.some(id=>!Number.isSafeInteger(id)||id<1))fail('five');
    const items=ids.map(id=>MB.findItem(s,id));
    if(items.some(it=>!eligible(s,it)))fail('unavailable');
    const r=items[0].r;
    if(items.some(it=>it.r!==r))fail('rarity');
    return {rarity:r+1,cost:COSTS[r],items};
  }

function apply(save,ids,pick=randomInt){
  const p=preview(save,ids);
  if(!Number.isSafeInteger(save.gems)||save.gems<p.cost)fail('gems');
  if(!Number.isSafeInteger(save.nextId)||save.nextId>=1e9)fail('unavailable');
  const next=structuredClone(save);
  const used=new Set(ids);
  next.bag=next.bag.filter(it=>!used.has(it.id));
  if(next.bag.length!==save.bag.length-5)fail('unavailable');
  const chosen=p.items.slice().sort((a,b)=>a.id-b.id)[pick(5)];
  if(!chosen)fail('random');
  const result={id:next.nextId++,slot:chosen.slot,r:p.rarity,ch:chosen.ch,up:0,rank:0};
  if(chosen.slot==='amulet')result.amu=chosen.amu;
  next.bag.push(result);next.gems-=p.cost;
  next._forgeRev=(Number.isSafeInteger(save._forgeRev)?save._forgeRev:0)+1;
  return {data:next,item:result,cost:p.cost};
}
module.exports={COSTS,available,eligible,preview,apply};
