'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),MB=require('../battle-core'),engine=require('../forge-engine');
const port=34741,dbport=34740,key='forge-key-123456789012345',pid='player_forge_1',url='http://127.0.0.1:'+port;
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,k=key){const res=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':k},body:body?JSON.stringify(body):undefined});return {status:res.status,...await res.json()};}
async function start(){child=spawn(process.execPath,['server.js'],{cwd:require('node:path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ANALYTICS_KEY:'test-admin'},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
const body=items=>({playerId:pid,id:crypto.randomUUID(),items});
const op=(b,k=key)=>call('POST','/forge/craft',b,k);
const read=()=>call('GET','/saves/'+pid);
const initial=MB.newSave();initial.gems=1000;
const add=(r,slots)=>slots.map(slot=>{const it=MB.rollItem(initial,1,r,null,{r,slot,amu:'hp'});initial.bag.push(it);return it.id;});
const ids=add(0,['helmet','helmet','helmet','helmet','boots']),green=add(1,Array(5).fill('boots')),blue=add(2,Array(5).fill('helmet')),purple=add(3,Array(5).fill('gloves')),gold=add(4,Array(5).fill('helmet'));
const locked=add(0,Array(5).fill('boots'));initial.bag.find(i=>i.id===locked[0]).locked=true;
const equipped=add(0,Array(5).fill('gloves'));initial.heroes.viking.equip.gloves=equipped[0];
const originals=JSON.stringify(initial);
const distribution=Array.from({length:5},(_,i)=>engine.apply(initial,ids,()=>i).item.slot);
assert.deepEqual(distribution,['helmet','helmet','helmet','helmet','boots']);
assert.equal(JSON.stringify(initial),originals);
for(const [list,cost,r] of [[ids,20,1],[green,50,2],[blue,100,3],[purple,200,4]]){const out=engine.apply(initial,list,()=>0);assert.equal(out.cost,cost);assert.equal(out.item.r,r);assert.equal(out.data.bag.length,initial.bag.length-4);}
assert.throws(()=>engine.apply(initial,gold));
assert.throws(()=>engine.apply(initial,locked));
assert.throws(()=>engine.apply(initial,equipped));
(async()=>{m=await mock.start(dbport,'test');await start();
 assert.equal((await call('POST','/players/upsert',{id:pid,name:'Forge Tester',power:100})).status,200);
 initial._forgeRev=99;
 assert.equal((await call('PUT','/saves/'+pid,{data:initial,score:10})).status,200);
 const old=await read();assert.equal(old.data._forgeRev,undefined);
 const b=body(ids);
 assert.equal((await op(b,'incorrect-key-0000000000')).status,403);
 for(const bad of [locked,equipped,gold,[ids[0],ids[0],...ids.slice(2)],[...ids.slice(0,4),green[0]]])assert.equal((await op(body(bad))).status,400);
 m.ctl.dropForgeResponse=true;
 let r=await op(b);assert([200,503].includes(r.status),JSON.stringify(r));
 await stop();await start();
 r=await op(b);assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data.gems,980);assert.equal(r.save.data.bag.length,initial.bag.length-4);
 assert.equal(r.save.data._forgeRev,1);
 assert.equal((await op({...b,items:green})).status,409);
 assert.equal((await op(b)).save.data.gems,980);
 assert.equal((await call('PUT','/saves/'+pid,{data:old.data,score:old.score,baseRev:old.rev})).status,409);
 const v=await read();const bad=structuredClone(v.data);delete bad._forgeRev;assert.equal((await call('PUT','/saves/'+pid,{data:bad,baseRev:v.rev})).status,409);
 const concurrent=await Promise.all([op(body(green)),op(body(green))]);
 assert.equal(concurrent.filter(x=>x.status===200).length,1);
 assert.equal((await read()).data.gems,930);
 r=await op(body(blue));assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data.gems,830);
 r=await op(body(purple));assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data.gems,630);
 const fresh=await read();assert.equal((await call('PUT','/saves/'+pid,{data:fresh.data,score:fresh.score,baseRev:fresh.rev})).status,200);
 console.log('PASS forge: all costs/rarities, weighted slot, immutable input, equipped/locked/gold/mixed/duplicate rejection, authentication, receipt replay after restart, stale writes, concurrent trade, regular sync');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
