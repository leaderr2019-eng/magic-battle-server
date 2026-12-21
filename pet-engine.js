'use strict';
const MB=require('./battle-core');
const int=(x,lo,hi)=>Number.isSafeInteger(x)&&x>=lo&&x<=hi;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function fail(code,status=400){const e=Error(code);e.code=code;e.status=status;throw e;}
function apply(save,body,now=Date.now()){
  const p=MB.petState(save), day=MB.adsDayKey(now), action=body.action;
  if(p.day!==day){p.day=day;p.ads=0;}
  const old=save._pets?.ticket;
  if(old&&UUID.test(old.id)&&int(old.at,0,now))p.ticket={id:old.id,at:old.at};
  const key=body.pet, valid=typeof key==='string'&&Object.hasOwn(MB.PETS,key);
  const spend=gems=>{if(!int(save.gems,gems,1e9))fail('not_enough_gems');save.gems-=gems;};
  let reward=0;
  switch(action){
    case 'buy':
      if(!valid)fail('bad_pet');
      if(Object.hasOwn(p.levels,key))fail('pet_owned');
      spend(MB.PETS[key].price);p.levels[key]=1;
      if(!p.active)p.active=key;
      break;
    case 'select':
      if(key!==null&&(!valid||!Object.hasOwn(p.levels,key)))fail('pet_not_owned');
      p.active=key;break;
    case 'upgrade': {
      if(!valid||!Object.hasOwn(p.levels,key))fail('pet_not_owned');
      if(p.levels[key]>=MB.PET_MAX_LEVEL)fail('pet_max');
      if(body.level!==p.levels[key])fail('pet_level_changed',409);
      const cost=MB.petCost(p.levels[key]+1);
      if(p.energy<cost)fail('not_enough_elemental_energy');
      p.energy-=cost;p.levels[key]++;break;
    }
    case 'pack': {
      if(!int(body.pack,0,MB.PET_PACKS.length-1))fail('bad_pack');
      const pack=MB.PET_PACKS[body.pack];
      if(p.energy>1e9-pack.energy)fail('pet_energy_limit');
      spend(pack.gems);p.energy+=pack.energy;break;
    }
    case 'ad_start':
      if(p.ads>=MB.PET_AD_LIMIT)fail('pet_ad_limit');
      if(!UUID.test(body.id))fail('bad_operation');
      // One outstanding ticket per account, expires after ten minutes.
      p.ticket={id:body.id,at:now};break;
    case 'ad_claim':
      if(!p.ticket||p.ticket.id!==body.ticket||now-p.ticket.at>600000||now-p.ticket.at<2000)fail('pet_ad_ticket');
      if(p.ads>=MB.PET_AD_LIMIT)fail('pet_ad_limit');
      if(p.energy>1e9-MB.PET_AD_REWARD)fail('pet_energy_limit');
      delete p.ticket;p.ads++;p.energy+=MB.PET_AD_REWARD;reward=MB.PET_AD_REWARD;break;
    default:fail('bad_pet_action');
  }
  save._pets=p;
  save._petRev=(Number.isSafeInteger(save._petRev)?save._petRev:0)+1;
  return {action,reward};
}
module.exports={apply,UUID};
