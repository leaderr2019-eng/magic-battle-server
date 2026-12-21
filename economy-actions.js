'use strict';
// Server-owned economy operations. Never accept prices, balances or rewards
// from clients. Pilot is restricted to explicit synthetic accounts.
const {MB,clone,bump}=require('./boss-engine');
const {isDeepStrictEqual}=require('node:util');
const {randomInt}=require('node:crypto');
const {delta}=require('./economy');
const battle=require('./economy-battle');
const event=require('./economy-event');
const ads=require('./economy-ads');
const fail=(code,status=400)=>{const e=Error(code);e.code=code;e.status=status;throw e;};
const check=(v,code)=>{if(!v)fail(code);};
const int=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const pilot=pid=>/^econ_test_[a-zA-Z0-9_]+$/.test(pid)&&String(process.env.ECONOMY_PILOT_IDS||'').split(',').map(s=>s.trim()).includes(pid);
const preferences=new Set(['auto','speed','musicMuted','musicVol','sfxVol','sfxMuted','lang','_ts','name','avatar','playerId','authSource','authVerified']);
function guardPilot(old,next,baseRev,rev){
  if(!old)fail('pilot_bootstrap_required',409);
  if(baseRev!==rev)fail('stale',409);
  for(const k of new Set([...Object.keys(old),...Object.keys(next)])){
    if(preferences.has(k))continue;
    if(!isDeepStrictEqual(old[k],next[k]))fail('economy_server_authoritative',422);
  }
}
function debit(s,k,n){check(int(n,0,1e9)&&int(s[k],n,1e9),'not_enough_'+k);s[k]-=n;}
function credit(s,k,n){check(int(s[k],0,1e9)&&int(n,0,1e9-s[k]),'currency_limit');s[k]+=n;}
function potion(s,k,n){check(Object.hasOwn(MB.POTIONS,k)&&int(s.potions?.[k],0,1e9),'bad_potion');check(int(s.potions[k]+n,0,1e9),'not_enough_potions');s.potions[k]+=n;}
function energy(s,now,clan){
  check(int(s.energy?.val,0,1e9)&&int(s.energy?.ts,0,Number.MAX_SAFE_INTEGER),'bad_energy');
  // Honor banked energy above the cap; ignore a future timestamp rather than
  // creating negative recharge. Use server clan state, not uploaded buffs.
  s.energy.ts=Math.min(now,s.energy.ts);
  const view={...s,clan:clan||null};MB.energy(view,now);
}
function chest(s,kind,ch,rng){check(Object.hasOwn(MB.CHESTS,kind),'bad_chest');check(s.bag.length<10000,'inventory_full');const it=MB.rollItem(s,ch,kind,rng);s.bag.push(it);return it.id;}
function hero(s,k){check(typeof k==='string'&&s.unlocked.includes(k)&&Object.hasOwn(MB.HEROES,k)&&s.heroes[k],'bad_hero');return s.heroes[k];}
function item(s,id){check(int(id,1,1e9),'bad_item');const it=MB.findItem(s,id);check(it,'bad_item');return it;}
function owned(s,id){return Object.values(s.heroes).some(h=>Object.values(h.equip||{}).includes(id));}
function product(id){
  if(typeof id!=='string')return null;
  const catalog=[
    ...MB.SHOP.chests.map(x=>['chest_'+x.chest,x]),
    ...MB.SHOP.ore.map(x=>['ore_'+x.ore,x]),
    ...Object.entries(MB.POTIONS).map(([k,x])=>['pot_'+k,{gems:x.gems,pot:k}]),
    ...MB.SKIN_PACKS.map(x=>['pack_'+x.id,{gems:x.gems,pack:x.id}]),
    ...MB.CLAN_SHOP.filter(x=>x.kind!=='key').map(x=>['clan_'+x.kind+'_'+(x.chest||x.n),x])
  ];
  return catalog.find(([k])=>k===id)?.[1];
}
function reward(s,r,rng,chapter){for(const k of ['sparks','ore','gems','ccoin'])if(r[k])credit(s,k,r[k]);if(r.pot)potion(s,r.pot,1);return r.chest?[chest(s,r.chest,chapter,rng)]:[];}
function action(before,a,{now=Date.now(),clan=null,giftEnabled=false,adsEnabled=false,playerId=null,createClan=null,rng=()=>randomInt(0,0x100000000)/0x100000000}={}){
  check(a&&typeof a==='object'&&!Array.isArray(a),'bad_action');
  const s=clone(before), out={items:[]};let nextClan=null;
  if(s._econBattle&&!['battle_finish','energy_refresh'].includes(a.kind))fail('battle_active',409);
  switch(a.kind){
    case 'ad_begin': {check(adsEnabled,'ads_unavailable');out.ticket=ads.begin(s,a,now);break;}
    case 'ad_claim': {check(adsEnabled,'ads_unavailable');out.ad=ads.claim(s,a,now);break;}
    case 'ad_cancel': {check(adsEnabled,'ads_unavailable');ads.cancel(s,a,now);break;}
    case 'clan_create': {check(createClan&&!clan&&s.bosses?.[4],'clan_create_unavailable');debit(s,'gems',MB.CLAN.createCost);nextClan=createClan; s.clan=MB.mkClan(s,nextClan.name,true,1,nextClan.emblem,nextClan.desc,nextClan.icon,nextClan.recruit);s.clan.id=nextClan.id;s.clan.synced=true;break;}
    case 'clan_chest': {check(clan&&clan.members.some(m=>m.id===playerId),'not_member');check(int(a.index,0,MB.CLAN_CHESTS.length-1),'bad_chest');const r=MB.CLAN_CHESTS[a.index],k=playerId+'_'+a.index;check((clan.actPts||0)>=r.pts,'not_enough_points');check(!clan.actClaimed?.[k]&&!(s.clan?.id===clan.id&&s.clan.bossWeek===clan.bossWeek&&s.clan.actClaimed?.[a.index]),'already_claimed');nextClan=clone(clan);nextClan.actClaimed={...(nextClan.actClaimed||{}),[k]:now};out.items=reward(s,{...r,ccoin:r.cc},rng,MB.topChapter(s));break;}
    case 'clan_mvp': {const m=clan?.mvpPending;check(clan&&clan.members.some(x=>x.id===playerId)&&m?.playerId===playerId&&m.week===a.week,'not_eligible');check(!s.clanMvpClaimed?.[m.week],'already_claimed');out.items=[chest(s,'gold',MB.topChapter(s),rng)];s.clanMvpClaimed={...(s.clanMvpClaimed||{}),[m.week]:true};s.clanMvpPending=null;break;}
    case 'battle_start': {out.session=a.mode==='event'?event.begin(s,a,now,clan):battle.begin(s,a,now,clan);break;}
    case 'battle_finish': {Object.assign(out,s._econBattle?.ctx.mode==='event'?event.finish(s,a,now,rng):battle.finish(s,a,now,rng));break;}
    case 'daily_quest': {check(int(a.index,0,MB.DAILY_QUESTS.length-1),'bad_quest');const q=MB.DAILY_QUESTS[a.index],d=MB.dailyQuestState(s,new Date(now));check(!d.claimed[a.index]&&d.wins>=q.wins,'quest_unavailable');d.claimed[a.index]=true;out.items=reward(s,q,rng,1);break;}
    case 'shop': {const p=product(a.product);check(p,'unknown_product');
      if(p.pack){const pack=MB.SKIN_PACKS.find(x=>x.id===p.pack);check(!s.skins?.[pack.hero],'already_owned');check(s.bag.length+pack.slots.length<=10000,'inventory_full');}
      if(p.cc)debit(s,'ccoin',p.cc);else debit(s,'gems',p.gems);
      if(p.kind==='sparks')credit(s,'sparks',p.n);
      if(p.kind==='ore')credit(s,'ore',p.n);
      if(p.ore)credit(s,'ore',p.ore);
      if(p.pot)potion(s,p.pot,1);
      if(p.chest)out.items.push(chest(s,p.chest,MB.topChapter(s),rng));
      if(p.pack)out.items=MB.grantSkinPack(s,p.pack).map(it=>it.id);
      break;}
    case 'upgrade': {const i=item(s,a.id);check(MB.canUpgrade(i),'upgrade_unavailable');debit(s,'sparks',MB.upgradeCost((i.up||0)+1,i));i.up=(i.up||0)+1;break;}
    case 'rank': {const i=item(s,a.id);check(MB.canRankUp(i),'rank_unavailable');debit(s,'ore',MB.rankCost((i.rank||0)+1,i));i.rank=(i.rank||0)+1;break;}
    case 'scrap': {check(Array.isArray(a.ids)&&a.ids.length>0&&a.ids.length<=10000&&new Set(a.ids).size===a.ids.length,'bad_items');let n=0;for(const id of a.ids){const i=item(s,id);check(!i.locked&&!owned(s,id),'item_protected');let spent=0;for(let j=1;j<=(i.rank||0);j++)spent+=MB.rankCost(j,i);n+=MB.RARITY[i.r].ore+Math.floor(spent/2);}credit(s,'ore',n);const ids=new Set(a.ids);s.bag=s.bag.filter(i=>!ids.has(i.id));break;}
    case 'reset_talents': {const h=hero(s,a.hero);debit(s,'gems',MB.resetCost(h));h.resets=(h.resets||0)+1;h.tr=MB.newTree();break;}
    case 'talent': {const h=hero(s,a.hero),t=MB.TREES.find(t=>t.key===a.tree);check(t&&int(a.col,0,2)&&MB.freePts(h)>0&&h.tr[a.tree][a.col]<t.cols[a.col].length,'talent_unavailable');h.tr[a.tree][a.col]++;break;}
    case 'equip': {const h=hero(s,a.hero),i=item(s,a.id);check(!i.heroOnly||i.heroOnly===a.hero,'item_restricted');for(const v of Object.values(s.heroes))for(const slot of MB.SLOTS)if(v.equip?.[slot]===i.id)delete v.equip[slot];h.equip[i.slot]=i.id;break;}
    case 'unequip': {const h=hero(s,a.hero);check(MB.SLOTS.includes(a.slot),'bad_slot');delete h.equip[a.slot];break;}
    case 'lock': {const i=item(s,a.id);check(typeof a.locked==='boolean','bad_lock');i.locked=a.locked;break;}
    case 'team': {check(Array.isArray(a.heroes)&&a.heroes.length>=1&&a.heroes.length<=3&&new Set(a.heroes).size===a.heroes.length,'bad_team');a.heroes.forEach(k=>hero(s,k));s.team=a.heroes.slice();break;}
    case 'skin': {hero(s,a.hero);check(s.skins?.[a.hero]&&typeof a.enabled==='boolean','skin_unavailable');s.skinUse=s.skinUse||{};if(a.enabled)s.skinUse[a.hero]=s.skins[a.hero];else delete s.skinUse[a.hero];break;}
    case 'drink': {energy(s,now,clan);potion(s,a.pot,-1);check(s.energy.val<=1e9-MB.POTIONS[a.pot].amt,'energy_limit');s.energy.val+=MB.POTIONS[a.pot].amt;break;}
    case 'elixir': {energy(s,now,clan);check(!s.energyElixir,'already_owned');debit(s,'gems',MB.ENERGY_ELIXIR.gems);s.energyElixir=true;break;}
    case 'energy_refresh': {energy(s,now,clan);break;}
    case 'daily': {const d=MB.dailyState(s,new Date(now));check(d.canClaim,'daily_unavailable');s.daily.claimed[d.idx]=true;out.items=reward(s,MB.DAILY[d.idx],rng,MB.topChapter(s));break;}
    case 'gift': {check(giftEnabled,'gift_unavailable');const day=MB.adsDayKey(now);check(!s.gift?.date||s.gift.date<day,'already_claimed');s.gift={date:day};const g=MB.SHOP.gift;credit(s,'sparks',g.sparks);potion(s,g.potType,g.potN||1);break;}
    case 'event_attempt': {check(MB.eventBuyAttempt(s,now),'event_attempt_unavailable');break;}
    default:fail('unknown_action');
  }
  bump(s);out.delta=delta(before,s)||{};return {data:s,reward:out,clan:nextClan};
}
module.exports={pilot,guardPilot,action,product};
