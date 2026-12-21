'use strict';
const assert=require('node:assert/strict'),crypto=require('crypto'),{spawn}=require('child_process'),mock=require('./mock-supabase'),E=require('../boss-engine'),MB=E.MB;
const port=34681,dbport=34680,url='http://127.0.0.1:'+port,key='123456789012345678901234',pid='player_boss_1';
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,k=key){const r=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':k},body:body?JSON.stringify(body):undefined});return {status:r.status,...await r.json()};}
async function start(){child=spawn(process.execPath,['server.js'],{cwd:require('path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ANALYTICS_KEY:'test-admin'},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
const endpoint='/clans/clan_testboss';
function payload(id,extra={}){return {protocol:MB.CLAN_PROTOCOL,sessionId:id,playerId:pid,...extra};}
function actions(session){const b=MB.clanSessionBattle(session),a=[];while(!b.result){const t=MB.nextTurn(b);if(!t||t.skip)continue;if(t.unit.side==='hero'){const c=MB.autoChoose(b,t.unit);a.push([t.unit.id,c.si,c.target??null]);MB.act(b,t.unit,c.si,c.target);}else MB.enemyAct(b,t.unit);}return a;}
(async()=>{m=await mock.start(dbport,'test');await start();
 const sv=MB.newSave();sv.bosses[4]=true;sv.heroes.viking.lvl=25;sv.heroes.knight.lvl=25;sv.gems=100;
 assert.equal((await call('POST','/players/upsert',{id:pid,name:'Tester',power:100})).status,200);
 assert.equal((await call('PUT','/saves/'+pid,{data:sv,score:E.score(sv)})).status,200);
 assert.equal((await call('POST',endpoint+'/create',{name:'Test Clan',player:{id:pid,name:'Tester'}})).status,200);
 let id=crypto.randomUUID();
 assert.equal((await call('POST',endpoint+'/battle-start',payload(id,{protocol:2}))).error,'update_required');
 assert.equal((await call('POST','/boss/key',payload(id,{protocol:2}))).error,'update_required');
 const begin=await call('POST',endpoint+'/battle-start',payload(id));
 assert.equal(begin.status,200,JSON.stringify(begin));assert.equal(begin.save.data.ckeys.free,1);id=begin.session.id;
 assert.equal(begin.session.protocol,4);assert.equal(begin.session.units.at(-1).atk,250);
 assert.equal((await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID(),{protocol:2}))).error,'update_required');
 assert.equal((await call('POST',endpoint+'/battle',payload(id,{protocol:2,actions:[],fled:true}))).error,'update_required');
 const resume=await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID()));assert.equal(resume.session.id,id);assert.equal(resume.save.data.ckeys.free,1);
 const a=actions(begin.session),expected=MB.clanReplay(begin.session,a,false);
 assert.equal((await call('POST',endpoint+'/battle',payload(id,{actions:[[a[0][0],9,null]],fled:false}))).status,400);
 assert.equal((await call('POST',endpoint+'/battle',payload(id,{actions:a,fled:false}),'wrong-key-00000000000000')).status,403);
 await stop();await start(); // active session survives restart
 m.ctl.dropBossResponse=true;
 const failed=await call('POST',endpoint+'/battle',payload(id,{actions:a,fled:false,dealt:2617262}));
 assert.equal(failed.status,503,JSON.stringify(failed));
 const finish=await call('POST',endpoint+'/battle',payload(id,{actions:a,fled:false,dealt:2617262}));
 assert.equal(finish.status,200,JSON.stringify(finish));assert.equal(finish.reward.dealt,expected.dealt);assert.equal(finish.save.data.ccoin,20);
 assert.equal(finish.clan.bossHp,5000000-expected.dealt);
 await stop();await start();
 const duplicate=await call('POST',endpoint+'/battle',payload(id,{actions:a,fled:false}));
 assert.equal(duplicate.save.data.ccoin,20);assert.equal(duplicate.reward.dealt,expected.dealt);
 assert.equal((await call('PUT','/saves/'+pid,{data:sv,score:99999,baseRev:duplicate.save.rev})).status,409);
 const buy=crypto.randomUUID(),r=await call('POST','/boss/key',payload(buy));assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.save.data.gems,50);assert.equal(r.save.data.ckeys.paid,1);
 const r2=await call('POST','/boss/key',payload(buy));assert.equal(r2.save.data.gems,50);
 const n=await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID()));assert.equal(n.save.data.ckeys.free,0);
 const legacy=m.tables.boss_active[pid].data;legacy.protocol=2;legacy.units.at(-1).atk=47;legacy.units.at(-1).pierce=0;
 const legacyResume=await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID(),{protocol:2}));assert.equal(legacyResume.session.protocol,2);
 const upgradedResume=await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID()));assert.equal(upgradedResume.session.protocol,2);
 const flee=await call('POST',endpoint+'/battle',payload(n.session.id,{actions:[],fled:true}));assert.equal(flee.reward.dealt,0);assert.equal(flee.save.data.ccoin,40);
 // Force a nearly defeated boss in the test fixture, then restart so server loads it.
 await stop();m.tables.clans.clan_testboss.data.bossHp=1;await start();
 const winStart=await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID()));
 assert.equal(winStart.status,200,JSON.stringify(winStart));assert.equal(winStart.save.data.ckeys.paid,0);
 const win=await call('POST',endpoint+'/battle',payload(winStart.session.id,{actions:actions(winStart.session),fled:false}));
 assert.equal(win.reward.win,true);assert.equal(win.reward.dealt,1);assert.equal(win.save.data.gems,250);assert.equal(win.save.data.ore,200);assert.equal(win.save.data.bag.length,1);assert.equal(win.clan.bossDefeatedThisWeek,true);
 assert.equal((await call('POST',endpoint+'/battle-start',payload(crypto.randomUUID()))).error,'boss_defeated');
 const bonus={protocol:MB.CLAN_PROTOCOL,playerId:pid,rewardId:win.clan.bossRewards.at(-1).id,hero:'viking'};
 const claim=await call('POST',endpoint+'/boss-claim',bonus);assert.equal(claim.status,200,JSON.stringify(claim));assert.equal(claim.save.data.ccoin,460);
 const claim2=await call('POST',endpoint+'/boss-claim',bonus);assert.equal(claim2.save.data.ccoin,460);
 const other=await call('POST','/boss/recover',{playerId:'other_player',sessionId:id},'another-key-0123456789');
 assert.equal(other.status,403);
  const invalid=MB.newSave();invalid.bosses[4]=true;invalid.heroes.viking.lvl=10000;
 assert.throws(()=>E.newSession(invalid,{id:'x',bossWeek:'x',bossHp:5000000,bossLvl:10},pid,id));
 console.log('PASS: replay, forged damage ignored, illegal move, auth isolation, resume, lost RPC response, restart idempotency, stale cloud, key purchase, flee, stat bounds');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
