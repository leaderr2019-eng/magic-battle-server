'use strict';
const MB = require('./battle-core');
const crypto = require('crypto');
const clone = x => JSON.parse(JSON.stringify(x));
const int = (x,lo,hi) => Number.isSafeInteger(x) && x>=lo && x<=hi;
function assert(ok, code='invalid_hero_save') { if (!ok) {const e=Error(code); e.status=400;e.code=code;throw e;} }
function newSession(save, clan, playerId, id, now=Date.now(), protocol=MB.CLAN_PROTOCOL) {
  const team=save.team?.slice(0,3);
  const busy=(save._expedition?.slots||[]).flatMap(x=>x?.heroes||[]);
  assert(!team?.some(k=>busy.includes(k)),'hero_in_expedition');
  assert(Array.isArray(team)&&team.length>=1&&new Set(team).size===team.length);
  assert(Array.isArray(save.unlocked)&&Array.isArray(save.bag)&&save.bosses?.[4], 'clan_locked');
  const used=new Set();
  for(const key of team) {
    const h=save.heroes?.[key];
    assert(Object.hasOwn(MB.HEROES,key)&&save.unlocked.includes(key)&&h&&int(h.lvl,1,MB.MAX_LEVEL)&&int(h.xp??0,0,MB.xpNeed(h.lvl)-1));
    let total=0;
    for(const t of MB.TREES) { const cols=h.tr?.[t.key];assert(Array.isArray(cols)&&cols.length===3);cols.forEach((v,i)=>{assert(int(v,0,t.cols[i].length));total+=v;}); }
    assert(total<=h.lvl-1);
    for(const sl of MB.SLOTS) {
      const itemId=h.equip?.[sl];if(!itemId)continue;
      const matches=save.bag.filter(it=>it.id===itemId);assert(matches.length===1&&!used.has(itemId));used.add(itemId);
      const it=matches[0];
      assert(it.slot===sl&&(!it.heroOnly||it.heroOnly===key)&&int(it.r,0,4)&&int(it.ch,1,5)&&int(it.up??0,0,MB.RARITY[it.r].maxUp)&&int(it.rank??0,0,MB.rankCap(it))&&(sl!=='amulet'||Object.hasOwn(MB.AMULETS,it.amu)));
    }
  }
  const clean=clone(save); clean.clan={...clan, builds:Object.fromEntries(Object.entries(clan.builds||{}).map(([k,v])=>[k,int(v,0,20)?v:0]))};
  const info=MB.clanBossInfo(clan), seed=crypto.randomBytes(4).readUInt32LE();
  const b=MB.createBattle(clean,team,[{type:info.art,lvl:info.lvl,displayLvl:info.displayLvl,boss:true,clanBoss:true,hpMax:info.maxHp,hpCur:clan.bossHp}],MB.clanSeedRng(seed));
  const units=clone(b.units).map(u=>{delete u.def0;delete u.skills;assert(Object.values(u).filter(v=>typeof v==='number').every(Number.isFinite));return u;});
  return {id,playerId,clanId:clan.id,week:clan.bossWeek,seed,units,protocol,pet:protocol>=4?MB.petSnapshot(clean):null,startedAt:now,expiresAt:now+24*3600000,team};
}
function keys(save, week) {
  const k=save.ckeys||{};
  if(k.date!==week) {k.date=week;k.free=2;}
  assert(int(k.free,0,2)&&int(k.paid??0,0,1000000),'invalid_keys');
  k.paid=k.paid||0;save.ckeys=k;return k;
}
function bump(save) {save._bossRev=(Number(save._bossRev)||0)+1;}
function start(save,week) {const k=keys(save,week);assert(k.free+k.paid>0,'no_boss_keys');if(k.free)k.free--;else k.paid--;bump(save);}
function buy(save,week) {const k=keys(save,week),cost=MB.CLAN_SHOP.find(x=>x.kind==='key').gems;assert(int(save.gems,cost,1e9),'not_enough_gems');save.gems-=cost;k.paid++;bump(save);}
function reward(save, team, r, seed) {
  for(const k of ['ccoin','sparks','ore','gems']) assert(int(save[k]??0,0,Number.MAX_SAFE_INTEGER-1000000),'invalid_currency');
  save.ccoin=(save.ccoin||0)+MB.CCOIN.clanFight;
  save.sparks=(save.sparks||0)+r.sparks;save.ore=(save.ore||0)+r.ore;save.gems=(save.gems||0)+r.gems;
  MB.grantXp(save,team,MB.XP.clanFight);
  if(r.win) {assert(Array.isArray(save.bag)&&int(save.nextId,1,Number.MAX_SAFE_INTEGER-1));const item=MB.rollItem(save,MB.topChapter(save),'purple',MB.clanSeedRng(seed^0x9e3779b9));save.bag.push(item);r.items=[item];r.chest='purple';}
  bump(save);
}
function score(s) {let n=0;for(const x of Object.values(s.progress||{}))n+=Math.max(0,Math.min(10,+x||0));for(const x of Object.values(s.bosses||{}))if(x)n+=10;n+=(s.unlocked||[]).length*5;for(const k of s.unlocked||[])n+=Math.max(1,+s.heroes?.[k]?.lvl||1);n+=3*(s.col?.best||0)+2*Object.values(s.skins||{}).filter(Boolean).length;return Math.round(n);}
module.exports={MB,newSession,keys,start,buy,reward,score,clone,assert,bump};
