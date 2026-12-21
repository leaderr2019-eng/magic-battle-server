'use strict';
// Single-fight economy pilot: server creates the enemies, spends energy,
// replays the hero actions, then awards the exact legacy balance values.
const {MB,clone}=require('./boss-engine');
const crypto=require('node:crypto');
const fail=(code,status=400)=>{const e=Error(code);e.status=status;e.code=code;throw e;};
const check=(v,code)=>{if(!v)fail(code);};
const int=(n,a,b)=>Number.isSafeInteger(n)&&n>=a&&n<=b;
function begin(s,a,now,clan){
  check(!s._econBattle,'battle_active');
  const mode=a.mode, ch=mode==='col'?5:a.ch;
  check(['stage','boss','col','lair'].includes(mode)&&int(ch,1,5),'bad_battle');
  const C=MB.CHAPTERS[ch-1],team=mode==='col'?[a.hero]:s.team;
  check(Array.isArray(team)&&team.length>=1&&team.length<=3&&new Set(team).size===team.length&&team.every(k=>s.unlocked.includes(k)&&s.heroes[k]),'bad_team');
  let enemies,ctx={mode,ch};
  if(mode==='stage'||mode==='boss'){
    check(ch<=MB.topChapter(s),'chapter_locked');
    if(mode==='stage'){check(int(a.st,1,10)&&a.st<=(s.progress[ch]||0)+1,'stage_locked');ctx.st=a.st;enemies=MB.stageEnemies(ch,a.st);}
    else{check(s.bosses[ch]||(s.progress[ch]||0)>=10,'boss_locked');enemies=MB.bossEnemies(ch,0);}
  }else if(mode==='col'){
    check(MB.coliseumOpen(s)&&int(a.f,1,MB.COLISEUM.floors)&&a.f<=(s.col.best||0)+1,'arena_locked');ctx.f=a.f;enemies=MB.coliseumFloor(a.f);
  }else{
    const lair=MB.lairState(s,new Date(now));check(s.bosses[ch]&&int(a.diff,0,2)&&a.diff<=(lair.diff[C.boss]||0)&&lair.used<MB.LAIR_WEEKLY.maxAttempts,'lair_locked');ctx.diff=a.diff;enemies=MB.bossEnemies(ch,MB.LAIR[a.diff].lvl);lair.used++;
  }
  check(int(s.energy?.val,0,1e9)&&int(s.energy?.ts,0,Number.MAX_SAFE_INTEGER),'bad_energy');s.energy.ts=Math.min(now,s.energy.ts);
  const view={...s,clan:clan||null};check(MB.spendEnergy(view,now),'not_enough_energy');
  const seed=crypto.randomBytes(4).readUInt32LE(),b=MB.createBattle(view,team,enemies,MB.clanSeedRng(seed));
  const units=clone(b.units).map(u=>{delete u.def0;delete u.skills;check(Object.values(u).filter(v=>typeof v==='number').every(Number.isFinite),'invalid_stats');return u;});
  const session={id:crypto.randomUUID(),ctx,team:team.slice(),units,seed,protocol:MB.CLAN_PROTOCOL,startedAt:now,expiresAt:now+24*3600000,bonus:team.reduce((v,k)=>v+MB.heroStats(view,k).sparksBonus,0)+MB.clanSparksBonus(view)};
  s._econBattle=session;return session;
}
function battleFrom(session){const b=MB.clanSessionBattle(session);b.clanBoss=false;return b;}
function replay(session,actions){
  check(Array.isArray(actions)&&actions.length<=2000,'bad_actions');
  const b=battleFrom(session);let i=0,steps=0;
  while(!b.result&&steps++<6000){
    const t=MB.nextTurn(b);if(!t||t.skip)continue;
    if(t.unit.side!=='hero'){MB.enemyAct(b,t.unit);continue;}
    const a=actions[i++],u=t.unit;check(Array.isArray(a)&&a.length===3&&a[0]===u.id&&int(a[1],0,2)&&u.cds[a[1]]===0,'illegal_action');
    const sk=u.skills[a[1]],target=MB.unit(b,a[2]);
    if(a[2]!=null&&(sk.target==='enemy'||sk.target==='ally'))check(target?.alive&&target.side===(sk.target==='enemy'?'enemy':'hero'),'illegal_target');
    else if(a[2]!=null)check(target?.alive,'illegal_target');
    MB.act(b,u,a[1],a[2]);
  }
  check(i===actions.length&&(b.result==='win'||b.result==='lose'),'incomplete_or_extra_actions');return b.result;
}
function finish(s,a,now,rng){
  const session=s._econBattle;
  check(session&&session.id===a.sessionId,'battle_missing');
  check(typeof a.fled==='boolean','bad_fled');
  // A surrender/expired session can never pay a reward. It still costs the
  // energy already committed at start, as in the original game.
  if(a.fled){delete s._econBattle;return {result:'fled',items:[],xp:0,sparks:0,ore:0,gems:0};}
  check(now<=session.expiresAt,'battle_expired');
  const result=replay(session,a.actions),c=session.ctx,C=MB.CHAPTERS[c.ch-1],out={result,items:[],xp:result==='win'?MB.XP.win:MB.XP.loss,sparks:0,ore:0,gems:0};
  const addItem=(ch,minR,fixed)=>{check(s.bag.length<10000,'inventory_full');const it=MB.rollItem(s,ch,minR,rng,fixed);s.bag.push(it);out.items.push(it.id);};
  if(result==='win'){
    let L,first=false,rarity='wood';
    if(c.mode==='stage'){L=MB.stageLevel(c.ch,c.st);first=(s.progress[c.ch]||0)<c.st;if(first){s.progress[c.ch]=c.st;out.xp+=MB.XP.firstStage;}}
    else if(c.mode==='boss'){L=MB.bossLevel(c.ch);first=!s.bosses[c.ch];rarity='blue';if(first){s.bosses[c.ch]=true;out.ore+=C.ore;out.gems+=50;out.xp+=MB.XP.firstBoss;if(C.unlock&&!s.unlocked.includes(C.unlock))s.unlocked.push(C.unlock);if(C.amulet)addItem(c.ch,0,{slot:'amulet',amu:C.amulet.type,r:C.amulet.r});}}
    else if(c.mode==='col'){L=MB.coliseumFloor(c.f)[0].lvl;first=s.col.best<c.f;rarity=c.f%5===0?'purple':'blue';if(first){s.col.best=c.f;out.gems+=30;out.ore+=20+c.f*4;if(c.f===MB.COLISEUM.floors&&!s.unlocked.includes(MB.COLISEUM.reward))s.unlocked.push(MB.COLISEUM.reward);}}
    else{rarity=null;out.ore+=MB.lairOreFor(C.boss,c.diff);const lair=MB.lairState(s,new Date(now));if((lair.diff[C.boss]||0)<=c.diff&&c.diff<2)lair.diff[C.boss]=c.diff+1;}
    if(c.mode!=='lair')out.sparks=Math.round(MB.sparksFor(L)*(first?2:1)*(1+session.bonus/100));
    if(rarity)addItem(c.mode==='col'?5:c.ch,rarity);
    for(const k of ['ore','gems','sparks']){check(int(s[k]+out[k],0,1e9),'currency_limit');s[k]+=out[k];}
    const q=MB.dailyQuestState(s,new Date(now));q.wins=(q.wins||0)+1;
  }
  MB.grantXp(s,session.team,out.xp);delete s._econBattle;return out;
}
module.exports={begin,finish,battleFrom,replay};
