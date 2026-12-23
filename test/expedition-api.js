'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),MB=require('../battle-core');
const port=34751,dbport=34750,key='expedition-key-123456789012345',pid='player_exp_1',url='http://127.0.0.1:'+port;
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,k=key){const res=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':k},body:body?JSON.stringify(body):undefined});return {status:res.status,...await res.json()};}
async function start(){child=spawn(process.execPath,['server.js'],{cwd:require('node:path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ANALYTICS_KEY:'test-admin'},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}

const op=(b,k=key)=>call('POST','/expeditions/action',b,k);
const read=()=>call('GET','/saves/'+pid);
const initial=MB.newSave();initial.unlocked=MB.HERO_ORDER.slice();initial.team=['viking','knight'];initial.bosses={1:true,2:true,3:true,4:true,5:true};
for(const k of initial.unlocked)initial.heroes[k].lvl=15;
const spare=initial.unlocked.filter(k=>!initial.team.includes(k));
const b={playerId:pid,id:crypto.randomUUID(),action:'dispatch',route:'forest',heroes:[spare[0]]};
(async()=>{m=await mock.start(dbport,'test');await start();
 assert.equal((await call('POST','/players/upsert',{id:pid,name:'Expedition Tester',power:100})).status,200);
 initial._expedition={slots:[{route:'forest',end:0,heroes:[spare[0]]}]};
 assert.equal((await call('PUT','/saves/'+pid,{data:initial,score:10})).status,200);
 const old=await read();assert.equal(old.data._expedition,undefined);
 assert.equal((await op(b,'incorrect-key-0000000000')).status,403);
 assert.equal((await op({...b,heroes:['viking']})).status,400);
 m.ctl.dropPetResponse=true;
 let r=await op(b);assert([200,503].includes(r.status),JSON.stringify(r));
 await stop();await start();
 r=await op(b);assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data._petRev,1);
 const i=r.receipt.result.slot,exp=r.save.data._expedition.slots[i];
 assert.equal(exp.id,b.id);assert.equal(exp.end-exp.start,7200000);
 assert.equal((await op({...b,route:'mine'})).status,409);
 const claim={playerId:pid,id:crypto.randomUUID(),action:'claim',slot:i,expeditionId:exp.id};
 assert.equal((await op(claim)).status,400);
 const v=await read();const bad=structuredClone(v.data);bad._expedition={slots:[]};
 assert.equal((await call('PUT','/saves/'+pid,{data:bad,baseRev:v.rev})).status,200);
 assert.equal((await read()).data._expedition.slots[i].id,b.id);
 assert.equal((await call('PUT','/saves/'+pid,{data:old.data,baseRev:old.rev})).status,409);
 // Advance only the mock DB timer; real requests cannot supply or alter the end date.
 m.tables.saves[pid].data._expedition.slots[i].end=Date.now()-1;
 const race=await Promise.all([op(claim),op({...claim,id:crypto.randomUUID()})]);
 assert.equal(race.filter(x=>x.status===200).length,1,JSON.stringify(race));
 const success=race.find(x=>x.status===200),latest=await read();
 assert.equal(latest.data.sparks,old.data.sparks+success.receipt.result.amount);
 assert.equal(latest.data._expedition.slots[i],null);
 assert.equal((await op({...claim,id:success.receipt.id})).save.data.sparks,latest.data.sparks);
 // Cancellation of a running expedition uses the very same atomic ledger.
 const start2={...b,id:crypto.randomUUID()};
 r=await op(start2);assert.equal(r.status,200,JSON.stringify(r));
 const slot=r.receipt.result.slot,active=r.save.data._expedition.slots[slot];
 assert.equal(active.extra,undefined);assert.equal(active.seed,undefined);
 const cancel={playerId:pid,id:crypto.randomUUID(),action:'cancel',slot,expeditionId:active.id};
 assert.equal((await op(cancel,'wrong-key-0000000000000')).status,403);
 assert.equal((await op({...cancel,expeditionId:'wrong'})).status,400);
 const preCancel=await read();
 m.ctl.dropPetResponse=true;
 let cancelled=await op(cancel);assert([200,503].includes(cancelled.status),JSON.stringify(cancelled));
 await stop();await start();
 cancelled=await op(cancel);assert.equal(cancelled.status,200,JSON.stringify(cancelled));
 assert.equal(cancelled.receipt.result.cancelled,true);assert.equal(cancelled.save.data._expedition.slots[slot],null);
 for(const key of ['sparks','ore','gems','bag','_pets','heroes'])assert.deepEqual(cancelled.save.data[key],preCancel.data[key],key);
 assert.equal((await call('PUT','/saves/'+pid,{data:preCancel.data,baseRev:preCancel.rev})).status,409);
 assert.equal((await op({...cancel,id:crypto.randomUUID(),action:'claim'})).status,400);
 // Old receipt replay cannot clear a new expedition in the same slot.
 const start3={...b,id:crypto.randomUUID()};
 r=await op(start3);assert.equal(r.status,200,JSON.stringify(r));
 assert.equal(r.receipt.result.slot,slot);
 cancelled=await op(cancel);assert.equal(cancelled.status,200);
 assert.equal(cancelled.save.data._expedition.slots[slot].id,start3.id);
 assert.equal((await op({...cancel,id:crypto.randomUUID()})).status,400);
 // Completed expedition: claim and cancel race, exactly one transaction may win.
 m.tables.saves[pid].data._expedition.slots[slot].end=Date.now()-1;
 const beforeRace=await read(),ready={playerId:pid,id:crypto.randomUUID(),action:'claim',slot,expeditionId:start3.id};
 const race2=await Promise.all([op(ready),op({...ready,id:crypto.randomUUID(),action:'cancel'})]);
 assert.equal(race2.filter(x=>x.status===200).length,1,JSON.stringify(race2));
 const winner=race2.find(x=>x.status===200),afterRace=await read();
 assert.equal(afterRace.data.sparks,beforeRace.data.sparks+(winner.receipt.result.amount||0));
 assert.equal(afterRace.data._expedition.slots[slot],null);
 console.log('PASS expedition API: auth, server timer, stale saves, lost response/restart, cancel replay, stale slot, no reward, concurrent cancel/claim');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
