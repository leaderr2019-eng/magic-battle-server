'use strict';
// Conservative server-side integrity checks. Not a replacement for authoritative battle/economy rewards.
const {MB,score} = require('./boss-engine');
const int=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const obj=o=>o&&typeof o==='object'&&!Array.isArray(o);
function reject(code){const e=new Error(code);e.status=422;e.code=code;throw e;}
function check(ok,code='invalid_progress'){if(!ok)reject(code);}
function inspect(s){
  check(obj(s)&&s.v===1&&obj(s.heroes)&&Array.isArray(s.unlocked)&&Array.isArray(s.bag),'invalid_save');
  const unlocked=new Set(s.unlocked);
  check(unlocked.size===s.unlocked.length&&unlocked.size>=2&&unlocked.has('viking')&&unlocked.has('knight')&&[...unlocked].every(k=>Object.hasOwn(MB.HEROES,k)),'invalid_roster');
  const items=new Map(), equipped=new Set();
  let investment=0,xp=0;
  for(const key of ['sparks','ore','gems','ccoin'])check(int(s[key],0,1e9),'invalid_currency');
  check(s.bag.length<=10000&&int(s.nextId,1,1e9),'invalid_inventory');
  for(const it of s.bag){
    check(obj(it)&&int(it.id,1,s.nextId-1)&&!items.has(it.id)&&MB.SLOTS.includes(it.slot)&&int(it.r,0,4)&&int(it.ch,1,5),'invalid_inventory');
    check(int(it.up??0,0,MB.RARITY[it.r].maxUp)&&int(it.rank??0,0,MB.rankCap(it)),'invalid_item');
    if(it.slot==='amulet')check((it.up??0)===0&&Object.hasOwn(MB.AMULETS,it.amu),'invalid_item');
    else check((it.rank??0)>=Math.max(0,Math.ceil((it.up??0)/10)-1)&&(it.rank??0)<=Math.floor((it.up??0)/10),'invalid_rank');
    if(it.heroOnly)check(Object.hasOwn(MB.HEROES,it.heroOnly),'invalid_item');
    investment+=MB.upgradeCost(1,it)*(it.up??0)*((it.up??0)+1)/2;
    items.set(it.id,it);
  }
  for(const k of MB.HERO_ORDER){
    const h=s.heroes[k];
    // Older versions omit heroes released later; only unlocked heroes are mandatory.
    if(h==null&&!unlocked.has(k))continue;
    check(obj(h)&&int(h.lvl,1,MB.MAX_LEVEL)&&int(h.xp??0,0,MB.xpNeed(h.lvl)-1)&&obj(h.tr)&&obj(h.equip),'invalid_hero');
    let pts=0;
    for(const t of MB.TREES){
      const cols=h.tr[t.key];check(Array.isArray(cols)&&cols.length===3,'invalid_talents');
      cols.forEach((v,i)=>{check(int(v,0,t.cols[i].length),'invalid_talents');pts+=v;});
    }
    check(pts<=h.lvl-1,'invalid_talents');
    if(!unlocked.has(k))check(h.lvl===1&&(h.xp??0)===0&&pts===0,'locked_hero_progress');
    else xp+=2*(h.lvl-1)*(h.lvl+2)+(h.xp??0);
    for(const sl of MB.SLOTS){
      const id=h.equip[sl];if(id==null||id===0)continue;
      const it=items.get(id);check(unlocked.has(k)&&it&&it.slot===sl&&(!it.heroOnly||it.heroOnly===k)&&!equipped.has(id),'invalid_equipment');
      equipped.add(id);
    }
  }
  check(obj(s.progress)&&Object.entries(s.progress).every(([k,v])=>/^[1-5]$/.test(k)&&int(v,0,10)),'invalid_campaign');
  check(obj(s.bosses)&&Object.entries(s.bosses).every(([k,v])=>/^[1-5]$/.test(k)&&typeof v==='boolean'),'invalid_campaign');
  check(int(s.col?.best??0,0,MB.COLISEUM.floors),'invalid_coliseum');
  return {xp,sparkValue:investment+s.sparks};
}
// Validate cumulative growth against a server-owned baseline, not a per-save allowance.
// Existing cloud saves are grandfathered at their current value (older clients can play offline).
function guard(s,old,createdAt,now=Date.now()){
  const metrics=inspect(s);
  let base=old?._antiCheat;
  if(!obj(base)||!int(base.at,0,now)||!int(base.xp,0,1e12)||!int(base.sparkValue,0,1e12)){
    if(old){
      // Never use client-provided timestamps or claimed historic resource totals.
      let prev;try{prev=inspect(old);}catch{reject('previous_save_review_required');}
      base={at:now,xp:prev.xp,sparkValue:prev.sparkValue};
    }else{
      base={at:Math.min(now,Math.max(now-7*86400000,Number(createdAt)||now)),xp:0,sparkValue:0};
    }
  }
  const hours=Math.max(0,(now-base.at)/3600000);
  check(metrics.xp<=base.xp+15000+8000*hours,'implausible_xp_growth');
  check(metrics.sparkValue<=base.sparkValue+300000+100000*hours,'implausible_equipment_growth');
  s._antiCheat=base;
  return score(s);
}
function profile(s,clan){
  inspect(s);
  const view={...s,clan:clan?{builds:Object.fromEntries(Object.entries(clan.builds||{}).filter(([k,v])=>['forge','infirmary','barracks'].includes(k)&&int(v,0,20)))}:null};
  return {power:MB.accountPower(view),level:MB.accountLevel(view),unlocked:s.unlocked,heroLevels:Object.fromEntries(s.unlocked.map(k=>[k,s.heroes[k].lvl]))};
}
module.exports={inspect,guard,profile};
