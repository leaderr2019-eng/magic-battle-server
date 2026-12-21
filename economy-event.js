'use strict';
// Ice Assault economy pilot. Only a replay of actual legal choices can
// produce cleared waves; a client-supplied wave count is never used.
const {MB,clone}=require('./boss-engine'),crypto=require('node:crypto');
const check=(v,code)=>{if(!v){const e=Error(code);e.status=400;e.code=code;throw e;}};
function begin(s,a,now,clan){
  check(!s._econBattle,'battle_active');
  const squad=a.squad;check(Array.isArray(squad)&&squad.length>=1&&squad.length<=MB.EVENT.maxHeroes&&new Set(squad).size===squad.length&&squad.every(k=>MB.eventRoster(s).includes(k)),'bad_squad');
  check(MB.eventSpendAttempt(s,now),'event_attempt_unavailable');
  MB.eventState(s,now).squad=squad.slice();
  const ids=new Set(Object.values(s.heroes).flatMap(h=>Object.values(h.equip||{})));
  const snapshot=clone({heroes:s.heroes,unlocked:s.unlocked,bag:s.bag.filter(i=>ids.has(i.id)),clan:clan||null});
  const session={id:crypto.randomUUID(),ctx:{mode:'event'},squad:squad.slice(),snapshot,seed:crypto.randomBytes(4).readUInt32LE(),protocol:MB.CLAN_PROTOCOL,startedAt:now,expiresAt:now+24*3600000};
  s._econBattle=session;return session;
}
function replay(session,actions,fled){
  check(Array.isArray(actions)&&actions.length<=12000&&typeof fled==='boolean','bad_actions');
  const sv=session.snapshot,run=MB.eventNewRun(session.squad),b=MB.createEventBattle(sv,run,MB.clanSeedRng(session.seed));
  let i=0,steps=0;
  while(steps++<60000){
    if(b.result==='win'){run.cleared=run.wave;if(run.wave>=MB.EVENT.waves)break;MB.eventNextWave(b,run);}
    else if(b.result==='lose'){if(!MB.eventSwapTrio(sv,b,run))break;}
    const t=MB.nextTurn(b);if(!t||t.skip)continue;
    if(t.unit.side!=='hero'){MB.enemyAct(b,t.unit);continue;}
    if(fled&&i===actions.length)break;
    const a=actions[i++],u=t.unit;
    check(Array.isArray(a)&&a.length===3&&a[0]===u.id&&Number.isInteger(a[1])&&a[1]>=0&&a[1]<=2&&u.cds[a[1]]===0,'illegal_action');
    const sk=u.skills[a[1]],target=MB.unit(b,a[2]);
    if(a[2]!=null)check(target?.alive&&(sk.target!=='enemy'||target.side==='enemy')&&(sk.target!=='ally'||target.side==='hero'),'illegal_target');
    MB.act(b,u,a[1],a[2]);
  }
  check(i===actions.length&&steps<60000&&(fled||b.result==='lose'||run.cleared===MB.EVENT.waves),'incomplete_or_extra_actions');
  return run.cleared;
}
function finish(s,a,now,rng){
  const session=s._econBattle;check(session?.ctx.mode==='event'&&session.id===a.sessionId,'battle_missing');
  check(typeof a.fled==='boolean','bad_fled');
  // Expired runs may be abandoned without rewards, never replayed for points.
  if(now>session.expiresAt){check(a.fled&&Array.isArray(a.actions)&&a.actions.length===0,'battle_expired');delete s._econBattle;return {result:'expired',items:[],pts:0,xp:0};}
  const cleared=replay(session,a.actions,a.fled),owned=new Set(s.unlocked);
  const e=MB.eventState(s,now),newPts=e.pts+MB.eventPoints(cleared);e.runs++;e.best=Math.max(e.best,cleared);e.pts=newPts;
  const out={cleared,pts:MB.eventPoints(cleared),levels:[],sparks:0,ore:0,gems:0,pots:{s:0,m:0,l:0},items:[],hero:null};
  // Use the canonical reward table, with a server RNG for every chest.
  while(e.lvl<MB.EVENT.track.length&&e.pts>=MB.EVENT.track[e.lvl][0]){
    const r=MB.EVENT.track[e.lvl++];out.levels.push(e.lvl);out.sparks+=r[1]||0;out.ore+=r[2]||0;out.gems+=r[3]||0;
    if(r[4]){out.pots[r[4]]++;s.potions[r[4]]=(s.potions[r[4]]||0)+1;}
    if(r[5]){check(s.bag.length<10000,'inventory_full');const it=MB.rollItem(s,5,r[5],rng);s.bag.push(it);out.items.push(it.id);}
    if(e.lvl===MB.EVENT.track.length&&!s.unlocked.includes(MB.EVENT.rewardHero)){s.unlocked.push(MB.EVENT.rewardHero);out.hero=MB.EVENT.rewardHero;}
  }
  for(const k of ['sparks','ore','gems']){check(Number.isSafeInteger(s[k]+out[k])&&s[k]+out[k]<=1e9,'currency_limit');s[k]+=out[k];}
  out.xp=2+Math.floor(cleared/5);MB.grantXp(s,session.squad.filter(k=>owned.has(k)),out.xp);delete s._econBattle;out.result=a.fled?'fled':'finished';return out;
}
module.exports={begin,finish,replay};
