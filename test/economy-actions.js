'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),{MB}=require('../boss-engine'),E=require('../economy-actions'),B=require('../economy-battle');
const port=34693,dbport=34692,url='http://127.0.0.1:'+port,key='123456789012345678901234',pid='econ_test_rc2',normal='ordinary_player';
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,k=key){const r=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':k},body:body?JSON.stringify(body):undefined});return {status:r.status,...await r.json()};}
async function start(pilot=false){child=spawn(process.execPath,['server.js'],{cwd:require('path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ECONOMY_PILOT_IDS:pilot?pid+',ordinary_player':'',ECONOMY_PILOT_GIFT_IDS:pid},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
(async()=>{
 function auto(session){const b=B.battleFrom(session),a=[];let guard=0;while(!b.result&&guard++<6000){const t=MB.nextTurn(b);if(!t||t.skip)continue;if(t.unit.side==='hero'){const c=MB.autoChoose(b,t.unit);a.push([t.unit.id,c.si,c.target??null]);MB.act(b,t.unit,c.si,c.target);}else MB.enemyAct(b,t.unit);}return {a,result:b.result};}
 const n=Date.UTC(2026,11,21,12),s=MB.newSave();s.heroes.viking.lvl=25;s.heroes.knight.lvl=25;s.gems=10000;s.ore=100;s.sparks=1000;s.ccoin=1500;s.energy={val:100,ts:n-10*60000};
 const run=(a,over=s)=>E.action(over,a,{now:n,rng:()=>0.2,giftEnabled:true}).data;
 assert.equal(run({kind:'shop',product:'ore_100',gems:0,ore:1000000}).ore,200);
 assert.equal(run({kind:'shop',product:'ore_100'}).gems,9820);
 assert.equal(run({kind:'shop',product:'clan_sparks_1000'}).ccoin,1350);
 assert.equal(run({kind:'shop',product:'clan_sparks_1000'}).sparks,2000);
 assert.equal(run({kind:'shop',product:'pot_m'}).potions.m,1);
 assert.equal(run({kind:'shop',product:'chest_blue'}).bag[0].r,2);
 const pack=run({kind:'shop',product:'pack_viking_leg'});assert.equal(pack.bag.length,5);assert.throws(()=>run({kind:'shop',product:'pack_viking_leg'},pack),/already_owned/);
 const item=MB.rollItem(s,1,'blue',()=>0.01);s.bag.push(item);
 const up=run({kind:'upgrade',id:item.id});assert.equal(up.bag[0].up,1);assert.equal(up.sparks,960);
 assert.throws(()=>run({kind:'rank',id:item.id}),/rank_unavailable/);
 const r=JSON.parse(JSON.stringify(s));r.bag[0].up=10;assert.equal(run({kind:'rank',id:item.id},r).ore,80);
 assert.equal(run({kind:'scrap',ids:[item.id]}).ore,102);
 assert.throws(()=>run({kind:'scrap',ids:[item.id,item.id]}),/bad_items/);
 const eq=run({kind:'equip',hero:'viking',id:item.id});assert.throws(()=>run({kind:'scrap',ids:[item.id]},eq),/item_protected/);
 const locked=run({kind:'lock',id:item.id,locked:true});assert.throws(()=>run({kind:'scrap',ids:[item.id]},locked),/item_protected/);
 assert.equal(run({kind:'reset_talents',hero:'viking'}).gems,9800);
 assert.equal(run({kind:'energy_refresh'}).energy.val,103);
 assert.equal(run({kind:'drink',pot:'s'}).energy.val,143);
 const overflow=JSON.parse(JSON.stringify(s));overflow.energy.val=600;assert.equal(run({kind:'energy_refresh'},overflow).energy.val,600);
 assert.equal(run({kind:'elixir'}).gems,7000);
 assert.equal(run({kind:'elixir'}).energyElixir,true);
 const gift=run({kind:'gift'});assert.equal(gift.sparks,1300);assert.throws(()=>run({kind:'gift'},gift),/already_claimed/);
 const daily=run({kind:'daily'});assert.equal(daily.sparks,1100);assert.throws(()=>run({kind:'daily'},daily),/daily_unavailable/);
 const ev=run({kind:'event_attempt'});assert.equal(ev.gems,9980);assert.equal(ev.ev.extra,1);

 const eventBegin=E.action(s,{kind:'battle_start',mode:'event',squad:['viking','knight','burum']},{now:n});
 const evSession=eventBegin.reward.session;
 assert.equal(eventBegin.data.ev.freeUsed,1);
 assert.equal(eventBegin.data.unlocked.includes('burum'),false);
 assert.throws(()=>E.action(eventBegin.data,{kind:'battle_finish',sessionId:evSession.id,fled:false,actions:[],cleared:30},{now:n}),/illegal_action/);
 const evFlee=E.action(eventBegin.data,{kind:'battle_finish',sessionId:evSession.id,fled:true,actions:[],cleared:30},{now:n});
 assert.equal(evFlee.reward.cleared,0);assert.equal(evFlee.data.ev.pts,0);assert.equal(evFlee.data.ev.freeUsed,1);
 const runEv=MB.eventNewRun(evSession.squad),evB=MB.createEventBattle(evSession.snapshot,runEv,MB.clanSeedRng(evSession.seed)),choices=[];let queueGuard=0;
 while(queueGuard++<60000){
   if(evB.result==='win'){runEv.cleared=runEv.wave;if(runEv.wave>=MB.EVENT.waves)break;MB.eventNextWave(evB,runEv);}
   else if(evB.result==='lose'){if(!MB.eventSwapTrio(evSession.snapshot,evB,runEv))break;}
   const t=MB.nextTurn(evB);if(!t||t.skip)continue;
   if(t.unit.side==='hero'){const c=MB.autoChoose(evB,t.unit);choices.push([t.unit.id,c.si,c.target??null]);MB.act(evB,t.unit,c.si,c.target);}else MB.enemyAct(evB,t.unit);
 }
 const evFinish=E.action(eventBegin.data,{kind:'battle_finish',sessionId:evSession.id,fled:false,actions:choices,cleared:30},{now:n,rng:()=>0.2});
 assert.equal(evFinish.reward.cleared,runEv.cleared);assert.equal(evFinish.data.ev.pts,MB.eventPoints(runEv.cleared));
 assert.throws(()=>run({kind:'grant',gems:100000}),/unknown_action/);
 assert.equal(s.gems,10000);assert.equal(s.bag[0].up,0);
 m=await mock.start(dbport,'test');await start(false);
 assert.equal((await call('PUT','/saves/'+pid,{data:s})).status,200);
 assert.equal((await call('PUT','/saves/'+normal,{data:MB.newSave()})).status,200);
 const initial=m.tables.saves[pid];initial.data._yooCreditRev=8;initial.data._yooHeroes=['viking'];initial.data.paidOrders=['old-confirmed-order'];
 await stop();await start(true);
 const current=await call('GET','/saves/'+pid),b={playerId:pid,txId:crypto.randomUUID(),baseRev:current.rev,action:{kind:'shop',product:'ore_100',gems:0}};
 assert.equal((await call('POST','/economy/action',{...b,playerId:normal})).error,'economy_pilot_disabled');
 assert.equal((await call('POST','/economy/action',b,'wrong-key-00000000000000')).status,403);
 assert.equal((await call('PUT','/saves/'+pid,{data:{...current.data,gems:1000000},baseRev:current.rev})).error,'economy_server_authoritative');
 assert.equal((await call('PUT','/saves/'+pid,{data:{...current.data,progress:{1:10}},baseRev:current.rev})).error,'economy_server_authoritative');
 const normalSave=await call('GET','/saves/'+normal);assert.equal((await call('PUT','/saves/'+normal,{data:{...normalSave.data,gems:1000},baseRev:normalSave.rev})).status,200);
 m.ctl.failEconomyAction=true;assert.equal((await call('POST','/economy/action',b)).status,503);assert.equal(m.tables.saves[pid].data.gems,10000);
 m.ctl.dropEconomyResponse=true;assert.equal((await call('POST','/economy/action',b)).status,503);
 await stop();await start(true);
 const result=await call('POST','/economy/action',b);assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.duplicate,true);assert.equal(result.save.data.ore,200);assert.equal(result.save.data.gems,9820);assert.equal(result.save.data._yooCreditRev,8);assert.deepEqual(result.save.data.paidOrders,['old-confirmed-order']);
 assert.equal((await call('POST','/economy/action',{...b,action:{kind:'shop',product:'ore_30'}})).error,'tx_mismatch');
 const second={...b,txId:crypto.randomUUID(),baseRev:result.save.rev,action:{kind:'shop',product:'pot_s'}};
 const third={...second,txId:crypto.randomUUID()};
 const both=await Promise.all([call('POST','/economy/action',second),call('POST','/economy/action',third)]);assert.deepEqual(both.map(x=>x.status).sort(),[200,409]);
 const latest=await call('GET','/saves/'+pid);
 const send=(action,rev,txId=crypto.randomUUID())=>call('POST','/economy/action',{playerId:pid,txId,baseRev:rev,action});
 assert.equal((await send({kind:'battle_start',mode:'stage',ch:5,st:10},latest.rev)).error,'chapter_locked');
 const begin=await send({kind:'battle_start',mode:'stage',ch:1,st:1},latest.rev);
 assert.equal(begin.status,200,JSON.stringify(begin));const session=begin.reward.session;
 assert.equal(begin.save.data.energy.val,Math.min(MB.ENERGY.max,100+Math.max(0,Math.floor((session.startedAt-s.energy.ts)/(MB.ENERGY.regenMin*60000))))-20);
 assert.equal((await send({kind:'battle_start',mode:'stage',ch:1,st:1},begin.save.rev)).error,'battle_active');
 assert.equal((await send({kind:'battle_finish',sessionId:session.id,actions:[],fled:false,result:'win'},begin.save.rev)).status,400);
 const plays=auto(session);assert.equal(plays.result,'win');
 await stop();await start(true);
 const finishTx=crypto.randomUUID(),payload={kind:'battle_finish',sessionId:session.id,actions:plays.a,fled:false,ore:100000,gems:100000};
 const finished=await send(payload,begin.save.rev,finishTx);assert.equal(finished.status,200,JSON.stringify(finished));assert.equal(finished.save.data.progress[1],1);assert.equal(finished.save.data.gems,begin.save.data.gems);assert.equal(finished.save.data.sparks,begin.save.data.sparks+finished.reward.sparks);assert.equal(finished.save.data.bag.length,begin.save.data.bag.length+1);assert.equal(finished.save.data.dailyQuest.wins,1);
 const replay=await send(payload,begin.save.rev,finishTx);assert.equal(replay.duplicate,true);assert.equal(replay.save.data.sparks,finished.save.data.sparks);
 assert.equal((await send(payload,finished.save.rev)).error,'battle_missing');
 const next=await send({kind:'battle_start',mode:'stage',ch:1,st:2},finished.save.rev);
 const fled=await send({kind:'battle_finish',sessionId:next.reward.session.id,actions:[],fled:true},next.save.rev);
 assert.equal(fled.status,200);assert.equal(fled.reward.xp,0);assert.equal(fled.save.data.progress[1],1);
 console.log('PASS economy actions: server catalog, four currencies, items, energy, daily, verified campaign/event replay, no arbitrary grants, payment markers, isolation, failed transaction, retry/restart and concurrent revision');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
