'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),E=require('../boss-engine'),economy=require('../economy');
const port=34691,dbport=34690,url='http://127.0.0.1:'+port,key='123456789012345678901234',pid='player_economy_1',cid='clan_economy1';
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,k=key){const r=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':k},body:body?JSON.stringify(body):undefined});return {status:r.status,...await r.json()};}
async function start(strict=false){child=spawn(process.execPath,['server.js'],{cwd:require('path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ECONOMY_REQUIRE_V2:strict?'1':'0'},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
(async()=>{
  assert.deepEqual(economy.delta({ore:8,gems:5},{ore:3,gems:10}),{ore:-5,gems:5});
  assert.equal(economy.delta({ore:8},{ore:8}),null);
  assert.throws(()=>economy.donationCount(1.1));
  assert.notEqual(economy.receiptId('a','tx_1234567890123456'),economy.receiptId('b','tx_1234567890123456'));
  m=await mock.start(dbport,'test');await start();
  const sv=E.MB.newSave();sv.ore=100;sv.gems=450;sv.bosses[4]=true;sv.heroes.viking.lvl=25;sv.heroes.knight.lvl=25;
  assert.equal((await call('PUT','/saves/'+pid,{data:sv})).status,200);
  assert.equal((await call('POST','/clans/'+cid+'/create',{name:'Economy Clan',player:{id:pid,name:'Tester'}})).status,200);
  // Fixtures emulate payment receipt revisions preserved by the RPC.
  m.tables.saves[pid].data._yooCreditRev=4;m.tables.saves[pid].data._yooHeroes=['viking'];
  const b={playerId:pid,count:2,txId:crypto.randomUUID(),baseRev:1},path='/clans/'+cid+'/donate-v2';
  assert.equal((await call('POST',path,{...b,count:0})).error,'bad_count');
  assert.equal((await call('POST',path,{...b,count:50})).error,'not_enough_ore');
  assert.equal((await call('POST',path,{...b,baseRev:0})).error,'stale');
  assert.equal((await call('POST',path,b,'wrong-key-00000000000000')).status,403);
  m.ctl.dropEconomyResponse=true;
  assert.equal((await call('POST',path,b)).status,503);
  await stop();await start();
  const r=await call('POST',path,b);
  assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.duplicate,true);assert.equal(r.save.data.ore,60);assert.equal(r.save.data.gems,450);assert.equal(r.save.data._yooCreditRev,4);assert.deepEqual(r.save.data._yooHeroes,['viking']);assert.equal(r.clan.actPts,20);assert.equal(r.save.data.heroes.viking.lvl,25);
  assert.equal((await call('POST',path,{...b,count:1})).error,'tx_mismatch');
  assert.equal((await call('PUT','/saves/'+pid,{data:sv,baseRev:1})).status,409);
  const updated=await call('POST',path,{...b,count:3,txId:crypto.randomUUID(),baseRev:r.save.rev});assert.equal(updated.status,200);assert.equal(updated.save.data.ore,0);assert.equal(updated.clan.actPts,50);
  assert.equal((await call('POST',path,{...b,count:1,txId:crypto.randomUUID(),baseRev:updated.save.rev})).error,'not_enough_ore');
  const other='player_economy_2',otherkey='other123456789012345678';
  assert.equal((await call('PUT','/saves/'+other,{data:E.MB.newSave()},otherkey)).status,200);
  assert.equal((await call('POST',path,{...b,playerId:other,txId:crypto.randomUUID()},otherkey)).error,'not_member');
  assert.equal((await call('POST','/clans/'+cid+'/build',{playerId:other,buildKey:'forge'},otherkey)).error,'not_leader');
  assert.equal((await call('POST','/clans/'+cid+'/build',{playerId:pid,buildKey:'unknown'})).error,'bad_build');
  assert.equal((await call('POST','/clans/'+cid+'/donate',{playerId:pid,count:1,txId:'legacy'})).status,200);
  await stop();await start(true);
  assert.equal((await call('POST','/clans/'+cid+'/donate',{playerId:pid,count:1,txId:'legacy2'})).error,'update_required');
  console.log('PASS economy: legacy compatibility, stale save, atomic debit, preserved progress/payment markers, restart + lost response, membership, leader permissions, tx replay, strict opt-in');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
