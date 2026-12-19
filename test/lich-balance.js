'use strict';
const assert=require('node:assert/strict'),MB=require('../battle-core');
const spec={type:'andoor',lvl:10,boss:true,clanBoss:true,hpMax:5000000,hpCur:5000000};
const save=MB.newSave();
const mk=(over={})=>MB.createBattle(save,['viking','knight','witch'],[{...spec,...over}],()=>0.5);
const boss=b=>MB.unit(b,'e0');
const heroes=b=>MB.alive(b,'hero');
function durable(b){for(const h of heroes(b)){h.hp=h.maxHp=100000;h.dodge=h.block=h.ctrl=0;h.def=500;}}
function hit(round,def,clanBoss=true){const b=mk({clanBoss});durable(b);for(const h of heroes(b))h.def=def;b.round=round;boss(b).turns=1;return MB.enemyAct(b,boss(b)).results[0].dmg;}
assert.equal(MB.CLAN_PROTOCOL,3);
assert.equal(boss(mk()).atk,250);assert.equal(boss(mk()).pierce,40);
assert.equal(boss(mk({clanBoss:false})).atk,47);
assert.equal(hit(1,0),250);assert.equal(hit(61,0),500);assert.equal(hit(81,0),750);
assert.equal(hit(1,10000),63);assert.equal(hit(61,10000),125);assert.equal(hit(81,10000),188);
assert.equal(hit(1,500),100);assert.equal(hit(61,500),350);assert.equal(hit(81,500),600);
assert.equal(hit(1,0,false),hit(81,0,false)); // campaign unchanged
for(const hp of [5000000,1234567,10000]){
 const b=mk({hpMax:hp,hpCur:hp});durable(b);
 const u=boss(b);u.turns=3;
 let ev=MB.enemyAct(b,u);assert.equal(ev.targets.length,3);assert.equal(ev.results.filter(r=>r.kind==='hit').length,3);assert.equal(u.shield,0);
 u.turns=6;u.st.poison={dur:2,pct:0.03,cap:100};u.shield=999;
 ev=MB.enemyAct(b,u);assert.equal(ev.targets.length,3);assert.equal(ev.results.filter(r=>r.kind==='hit').length,3);assert.equal(ev.results.filter(r=>r.kind==='shield').length,1);
 assert.equal(u.shield,450);assert.equal(u.st.poison,undefined);assert.equal(u.st.poisonImmune.dur,2);
 // A shield remains for one interval only; the poison immunity survives for two own turns.
 b.queue=['e0'];MB.nextTurn(b);assert.equal(u.shield,0);assert.equal(u.st.poisonImmune.dur,2);MB.enemyAct(b,u);assert.equal(u.st.poisonImmune.dur,1);
 b.queue=['e0'];MB.nextTurn(b);assert.equal(u.st.poisonImmune.dur,1);MB.enemyAct(b,u);
 b.queue=['e0'];MB.nextTurn(b);assert.equal(u.st.poisonImmune,undefined);
}
// Old campaign shield and action are unchanged; old clan sessions still use their original parameters.
const c=mk({clanBoss:false,hpMax:10000,hpCur:10000});boss(c).turns=4;const e=MB.enemyAct(c,boss(c));assert.equal(boss(c).shield,1200);assert.equal(e.results.length,1);assert.equal(e.results[0].kind,'shield');
const legacy=mk();legacy.clanProtocol=2;boss(legacy).atk=47;boss(legacy).pierce=0;boss(legacy).turns=4;assert.equal(MB.enemyAct(legacy,boss(legacy)).results[0].amt,600000);
const b=mk();durable(b);for(let i=0;i<400;i++)assert(MB.nextTurn(b));assert.equal(b.round,100);assert.equal(MB.nextTurn(b),null);assert.equal(b.result,'limit');
console.log('PASS: independent Lich attack, armor pierce, rage before armor, minimum damage, area attack, fixed shield+attack, expiry, poison immunity, campaign/legacy balance, round cap');
