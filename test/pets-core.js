'use strict';
const assert=require('node:assert/strict'),MB=require('../battle-core'),E=require('../pet-engine'),crypto=require('node:crypto');
assert.equal(Array.from({length:59},(_,i)=>MB.petCost(i+2)).reduce((a,b)=>a+b),35000);
assert.equal([2,3,4,5].map(MB.petCost).reduce((a,b)=>a+b),100);
assert.equal(MB.petCost(60),1400);assert.equal(MB.petCost(61),0);
for(const key of Object.keys(MB.PETS)){
 assert.equal(MB.PETS[key].price,300);
 const fresh=MB.newSave();fresh.gems=299;
 const buy={action:'buy',pet:key,id:crypto.randomUUID()};
 assert.throws(()=>E.apply(fresh,buy),/not_enough_gems/);assert.equal(fresh.gems,299);assert(!fresh._pets?.levels?.[key]);
 fresh.gems=300;E.apply(fresh,buy);assert.equal(fresh.gems,0);assert.equal(fresh._pets.levels[key],1);
}
const s=MB.newSave();s.gems=1500;
const op=(action,body={},now=Date.now())=>E.apply(s,{action,id:crypto.randomUUID(),...body},now);
op('buy',{pet:'leaf'});assert.equal(s.gems,1200);assert.equal(s._pets.active,'leaf');assert.throws(()=>op('buy',{pet:'leaf'}),/pet_owned/);
op('buy',{pet:'fire'});op('buy',{pet:'water'});assert.equal(s.gems,600);
op('pack',{pack:2});assert.equal(s.gems,360);assert.equal(s._pets.energy,1500);
for(let l=1;l<5;l++)op('upgrade',{pet:'leaf',level:l});
assert.equal(s._pets.levels.leaf,5);assert.equal(s._pets.energy,1400);assert.throws(()=>op('upgrade',{pet:'leaf',level:4}),/pet_level_changed/);
op('select',{pet:'water'});assert.equal(s._pets.active,'water');
op('select',{pet:null});assert.equal(s._pets.active,null);
assert.throws(()=>op('select',{pet:'bad'}),/pet_not_owned/);
let now=Date.UTC(2026,11,21,5);
for(let i=0;i<5;i++){const id=crypto.randomUUID();op('ad_start',{id},now);assert.throws(()=>op('ad_claim',{ticket:id},now+1000),/pet_ad_ticket/);op('ad_claim',{ticket:id},now+3000);assert.throws(()=>op('ad_claim',{ticket:id},now+4000),/pet_ad_ticket/);now+=6000;}
assert.equal(s._pets.energy,1450);assert.throws(()=>op('ad_start',{},now),/pet_ad_limit/);
const id=crypto.randomUUID();now+=86400000;op('ad_start',{id},now);op('ad_claim',{ticket:id},now+3000);assert.equal(s._pets.ads,1);
assert.equal(MB.petValue('leaf',60),315);assert.equal(MB.petValue('fire',60,true),251);
s._pets.active='fire';s._pets.levels.fire=60;
const enemies=[{type:'andoor',lvl:10,boss:true,clanBoss:true,hpMax:5000000,hpCur:5000000}];
const make=key=>{s._pets.active=key;s._pets.levels[key]=60; const b=MB.createBattle(s,['viking','knight'],enemies,()=>0.5);b.units.forEach(u=>{u.hp=u.maxHp=1000000;u.atk=10;u.def=0;u.dodge=u.block=u.ctrl=0;});return b;};
const nextRound=b=>{for(let i=0;i<10;i++){const t=MB.nextTurn(b);if(t?.pet)return t.events[0];assert(t);assert(!b.result);}throw Error('pet action absent');};
let b=make('fire');
let events=[nextRound(b),nextRound(b),nextRound(b)];assert.deepEqual(events.map(x=>x.mass),[false,false,true]);
assert.deepEqual(events.map(x=>x.results.find(r=>r.kind==='hit').amt),[379,379,251]);assert.equal(b.round,3);
b=make('leaf');let hs=MB.alive(b,'hero');hs[0].hp-=500;hs[1].hp-=1000;
let r=nextRound(b);assert.equal(r.results[0].id,hs[1].id);assert.equal(r.results[0].amt,315);hs[0].st.noheal={dur:2};nextRound(b);r=nextRound(b);assert(r.results.every(x=>x.id!==hs[0].id));
b=make('water');hs=MB.alive(b,'hero');hs[0].hp-=1000;hs[0].shield=900;hs[0].shieldDur=99;
r=nextRound(b);assert.equal(hs[0].shield,900);assert.equal(hs[0].petShield,379);assert.equal(r.results[0].snap.shield,900);
r=nextRound(b);assert.equal(hs[0].petShield,379);assert.equal(hs[0].shield,900);r=nextRound(b);assert.equal(hs[0].petShield,251);assert.equal(hs[1].petShield,251);
// Full rounds only; next wave cannot create extra action, no reset to mass or duplicate.
const wave=MB.createEventBattle(s,{squad:['viking','knight'],wave:1,delta:0,trio:0},()=>0.5);
wave.round=2;wave.petTurns=2;wave.petRoundDone=1;MB.eventNextWave(wave,wave.ev);
assert.equal(wave.petRoundDone,2);assert.equal(wave.petTurns,2);assert(!MB.nextTurn(wave).pet);
assert.equal(nextRound(wave).mass,true);
b=make('fire');for(let i=0;i<100;i++)nextRound(b);
assert.equal(b.petTurns,100);assert.equal(MB.nextTurn(b),null);assert.equal(b.result,'limit');
console.log('PASS 35,000/700 days, prices, caps, ads/day, no duplicate ticket, targets, heal block, nonstacking shield, every third round, waves and 100-round limit');
