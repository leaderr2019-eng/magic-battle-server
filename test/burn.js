'use strict';
// Automated regression checks for the local burn version (Node.js optional).
const assert=require('node:assert/strict'),MB=require('../battle-core.js');
const fs=require('node:fs'),vm=require('node:vm');
const make=(boss=false)=>{
  const s=MB.newSave();
  const b=MB.createBattle(s,['archer','witch'],[
    {type:boss?'andoor':'penek',lvl:1,hpMax:1000},
    {type:'beetle',lvl:1,hpMax:1000}
  ],()=>0.5);
  for(const u of b.units)Object.assign(u,{atk:u.side==='hero'?20:1,def:0,dodge:0,crit:0,extra:0,stun:0,block:0,ctrl:0,regen:0,supPow:1,specPow:1,spd:u.side==='hero'?20:5});
  b.pet=null;
  return {b,a:MB.unit(b,'h0'),w:MB.unit(b,'h1'),e:MB.unit(b,'e0'),other:MB.unit(b,'e1')};
};
function tick(b,u){
  b.queue=[u.id];const turn=MB.nextTurn(b);assert(turn&&turn.unit===u);
  const event=turn.events.find(e=>e.effect==='burn');if(!turn.skip&&u.alive)MB.enemyAct(b,u);
  return {event,turn};
}
const ignite=(x,t=x.e)=>MB.act(x.b,x.a,2,t.id);
const arrow=(x,t=x.e)=>MB.act(x.b,x.a,0,t.id);
// Fire Arrow alone does not ignite.
let x=make();arrow(x);assert(!x.e.st.burn);assert(!x.e.st.poison);
let r=ignite(x);assert.equal(r.results[0].status,'burn');assert.equal(x.a.cds[2],4);
assert.deepEqual(r.results[0].snap.burn,{stacks:1,dur:3});assert(!x.e.st.poison);
let events=[tick(x.b,x.e).event,tick(x.b,x.e).event,tick(x.b,x.e).event];
assert.deepEqual(events.map(e=>e.dmg),[104,64,32]);
assert.deepEqual(events.map(e=>e.stage),[1,2,3]);
assert.deepEqual(events.map(e=>e.snap.burn?.dur??0),[2,1,0]);
assert(!events[2].snap.st.includes('burn'));assert(!x.e.st.burn);assert(!tick(x.b,x.e).event);
arrow(x);assert(!x.e.st.burn);
// Two stacks; refresh exactly three turns. Retargeting does not refresh old target.
x=make();ignite(x);assert.equal(tick(x.b,x.e).event.dmg,104);
r=arrow(x);assert.deepEqual(r.results[0].snap.burn,{stacks:2,dur:3});assert.equal(x.a.cds[2],3);
arrow(x,x.other);assert(!x.other.st.burn);
events=[tick(x.b,x.e).event,tick(x.b,x.e).event,tick(x.b,x.e).event];
assert.deepEqual(events.map(e=>e.dmg),[136,84,42]);assert(!x.e.st.burn);
// Three stacks, fourth is refresh only (damage does not increase).
x=make();ignite(x);tick(x.b,x.e);arrow(x);tick(x.b,x.e);arrow(x);
assert.deepEqual(x.e.st.burn.stacks,3);assert.equal(tick(x.b,x.e).event.dmg,160);
arrow(x);assert.equal(x.e.st.burn.stacks,3);assert.equal(x.e.st.burn.dur,3);
events=[tick(x.b,x.e).event,tick(x.b,x.e).event,tick(x.b,x.e).event];
assert.deepEqual(events.map(e=>e.dmg),[160,98,49]);assert(!x.e.st.burn);
// Poison separate and unchanged; both apply on the same turn.
x=make();MB.act(x.b,x.w,1);ignite(x);
const both=tick(x.b,x.e).turn.events.filter(e=>e.t==='tick');
assert.deepEqual(both.map(e=>[e.effect||'poison',e.dmg]),[['poison',80],['burn',104]]);
assert(x.e.st.poison&&x.e.st.burn);
// Distinct immunity, boss cap based on caster attack.
x=make(true);x.e.maxHp=x.e.hp=5000000;x.e.st.poisonImmune={dur:2};
ignite(x);assert(x.e.st.burn);assert.equal(tick(x.b,x.e).event.dmg,260);assert(!x.e.st.poison);
// Dodge, shield, freeze/stun, death: no burn on missed arrow, absorb ticks, no double decrement.
x=make();x.e.dodge=100;r=ignite(x);assert(r.results[0].dodge);assert(!x.e.st.burn);
x=make();ignite(x);x.e.shield=40;x.e.shieldDur=3;let hp=x.e.hp;
let t=tick(x.b,x.e).event;assert.equal(t.absorbed,40);assert.equal(x.e.hp,hp-(104-40));
x=make();ignite(x);x.e.st.freeze={dur:1};t=tick(x.b,x.e);assert(t.turn.skip);assert.equal(x.e.st.burn.dur,2);
assert.equal(tick(x.b,x.e).event.dmg,64);
x=make();ignite(x);x.e.hp=1;let death=tick(x.b,x.e);assert(death.turn.died);assert(!x.e.alive);assert(!x.e.st.burn);
// A missed reinforcement does not alter current duration or stacks.
x=make();ignite(x);tick(x.b,x.e);x.e.dodge=100;r=arrow(x);assert(r.results[0].dodge);assert.equal(x.e.st.burn.dur,2);assert.equal(x.e.st.burn.stacks,1);
// Old clan sessions retain the old arrow and poison effect, not burn.
x=make(true);
const session={units:x.b.units,seed:42,protocol:4,pet:{key:'fire',level:1}};
const old=MB.clanSessionBattle(session),oldA=MB.unit(old,'h0');
assert.equal(oldA.skills[2].status.type,'poison');assert.equal(oldA.skills[0].reinforceBurn,undefined);assert(old.pet);
const next=MB.clanSessionBattle({...session,protocol:5});
assert.equal(MB.unit(next,'h0').skills[2].status.type,'burn');assert(next.pet);
console.log('PASS burn: 1/2/3 stacks, exact three ticks, max cap/refresh, 4-turn cooldown, non-burning/missed targets, poison coexistence, immunity, boss cap, shield, freeze, death, legacy clan protocol.');
