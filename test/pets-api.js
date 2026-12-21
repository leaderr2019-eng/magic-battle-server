'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),MB=require('../battle-core');
const port=34731,dbport=34730,key='pet-key-123456789012345',pid='player_pet_1',url='http://127.0.0.1:'+port;
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,k=key){const res=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':k},body:body?JSON.stringify(body):undefined});return {status:res.status,...await res.json()};}
async function start(){child=spawn(process.execPath,['server.js'],{cwd:require('node:path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ANALYTICS_KEY:'test-admin'},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
const body=(action,x={})=>({action,playerId:pid,id:crypto.randomUUID(),...x});
const op=(b,k=key)=>call('POST','/pets/action',b,k);
const read=()=>call('GET','/saves/'+pid);
const startBoss=(p)=>call('POST','/clans/clan_pet_1/battle-start',{playerId:pid,protocol:p,sessionId:crypto.randomUUID()});
async function finishBoss(session,protocol){return call('POST','/clans/clan_pet_1/battle',{playerId:pid,sessionId:session.id,protocol,actions:[],fled:true});}
(async()=>{m=await mock.start(dbport,'test');await start();
 const initial=MB.newSave();initial.gems=1000;initial.bosses[4]=true;initial.heroes.viking.lvl=25;initial._pets={levels:{fire:60},active:'fire',energy:999999};initial._petRev=999;
 assert.equal((await call('POST','/players/upsert',{id:pid,name:'Pet Tester',power:100})).status,200);
 assert.equal((await call('PUT','/saves/'+pid,{data:initial,score:10})).status,200);
 let v=await read();assert.equal(v.data._pets,undefined);assert.equal(v.data._petRev,undefined);
 const buy=body('buy',{pet:'fire'});assert.equal((await op(buy,'wrong-0000000000000000')).status,403);
 m.ctl.dropPetResponse=true;assert.equal((await op(buy)).status,503);
 await stop();await start();
 let r=await op(buy);assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data.gems,700);assert.equal(r.save.data._pets.levels.fire,1);
 r=await op(buy);assert.equal(r.save.data.gems,700);
 const pack=body('pack',{pack:0});r=await op(pack);assert.equal(r.save.data.gems,680);assert.equal(r.save.data._pets.energy,100);
 const u=body('upgrade',{pet:'fire',level:1}),u2=body('upgrade',{pet:'fire',level:1});
 const outs=await Promise.all([op(u),op(u2)]);assert.deepEqual(outs.map(x=>x.status).sort(),[200,409]);
 v=await read();assert.equal(v.data._pets.energy,90);assert.equal(v.data._pets.levels.fire,2);
 const forged=structuredClone(v.data);forged._pets.levels.fire=60;forged._pets.energy=999999;forged._petRev=v.data._petRev+1;
 assert.equal((await call('PUT','/saves/'+pid,{data:forged,score:v.score,baseRev:v.rev})).status,409);
 forged._petRev=v.data._petRev;assert.equal((await call('PUT','/saves/'+pid,{data:forged,score:v.score,baseRev:v.rev})).status,200);
 v=await read();assert.equal(v.data._pets.levels.fire,2);assert.equal(v.data._pets.energy,90);
 const old=structuredClone(v.data);delete old._pets;delete old._petRev;assert.equal((await call('PUT','/saves/'+pid,{data:old,score:v.score,baseRev:v.rev})).status,409);
 assert.equal((await op(body('ad_claim',{ticket:crypto.randomUUID()}))).status,400);
 const ad=body('ad_start');r=await op(ad);assert.equal(r.status,200);assert.equal((await op(body('ad_claim',{ticket:ad.id}))).status,400);
 await sleep(2050);const claim=body('ad_claim',{ticket:ad.id});r=await op(claim);assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data._pets.energy,100);assert.equal(r.save.data._pets.ads,1);
 assert.equal((await op(claim)).save.data._pets.energy,100);
 assert.equal((await op(body('ad_claim',{ticket:ad.id}))).status,400);
 assert.equal((await call('GET','/pets/'+pid,null,'bad-key-111111111111')).status,403);
 assert.equal((await call('POST','/clans/clan_pet_1/create',{name:'Pet Clan',player:{id:pid,name:'Pet Tester'}})).status,200);
 const oldBoss=await startBoss(3);assert.equal(oldBoss.status,200,JSON.stringify(oldBoss));assert.equal(oldBoss.session.protocol,3);assert.equal(oldBoss.session.pet,null);
 assert.equal((await finishBoss(oldBoss.session,4)).status,200);
 const newBoss=await startBoss(4);assert.equal(newBoss.status,200,JSON.stringify(newBoss));assert.deepEqual(newBoss.session.pet,{key:'fire',level:2});
 assert.equal((await startBoss(3)).error,'update_required');assert.equal((await finishBoss(newBoss.session,3)).error,'update_required');
 // Replay with explicit automatic companion turns, not client-reported damage.
 const b=MB.clanSessionBattle(newBoss.session),actions=[];let petActions=0;
 while(!b.result){const t=MB.nextTurn(b);if(!t)break;if(t.pet)petActions++;if(t.skip)continue;if(t.unit.side==='hero'){const c=MB.autoChoose(b,t.unit);actions.push([t.unit.id,c.si,c.target??null]);MB.act(b,t.unit,c.si,c.target);}else MB.enemyAct(b,t.unit);}
 assert(petActions>0);const expected=MB.clanReplay(newBoss.session,actions,false);
 const finish=await call('POST','/clans/clan_pet_1/battle',{playerId:pid,sessionId:newBoss.session.id,protocol:4,actions,fled:false,dealt:5000000});
 assert.equal(finish.status,200,JSON.stringify(finish));assert.equal(finish.reward.dealt,expected.dealt);
 console.log('PASS API: account auth, forged state stripped, duplicate purchases, RPC response loss/restart, concurrent level CAS, delayed save, ad ticket/duplicate, protocols 3/4, trusted pet snapshot and replay');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
