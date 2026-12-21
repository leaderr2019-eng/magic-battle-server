'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),{MB}=require('../boss-engine'),E=require('../economy-actions');
const port=34703,dbport=34702,url='http://127.0.0.1:'+port,key='123456789012345678901234',pid='econ_test_rc3',cid='clan_econ_rc3';
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body){const r=await fetch(url+path,{method,headers:{'Content-Type':'application/json','x-player-key':key},body:body?JSON.stringify(body):undefined});return {status:r.status,...await r.json()};}
async function start(pilot=false){child=spawn(process.execPath,['server.js'],{cwd:require('path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,ECONOMY_PILOT_IDS:pilot?pid:'',ECONOMY_PILOT_AD_IDS:pid},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready)return;}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
(async()=>{
 const n=Date.UTC(2026,11,21,12),s=MB.newSave();s.gems=500;s.sparks=100;s.bosses[4]=true;s.heroes.viking.lvl=25;s.heroes.knight.lvl=25;
 const begin=E.action(s,{kind:'ad_begin',reward:'sparks'},{now:n,adsEnabled:true});const ticket=begin.reward.ticket;
 assert.throws(()=>E.action(begin.data,{kind:'ad_claim',ticketId:ticket.id,rewarded:true},{now:n,adsEnabled:true}),/ad_ticket_time/);
 assert.throws(()=>E.action(begin.data,{kind:'ad_claim',ticketId:ticket.id,rewarded:false},{now:n+4000,adsEnabled:true}),/ad_not_rewarded/);
 assert.throws(()=>E.action(begin.data,{kind:'ad_begin',reward:'pot'},{now:n+4000,adsEnabled:true}),/ad_pending/);
 const claim=E.action(begin.data,{kind:'ad_claim',ticketId:ticket.id,rewarded:true,sparks:999999},{now:n+4000,adsEnabled:true});
 assert.equal(claim.data.sparks,200);assert.equal(claim.reward.ad.verification,'client_attested');assert.equal(claim.data.ads.n,1);
 assert.throws(()=>E.action(claim.data,{kind:'ad_claim',ticketId:ticket.id,rewarded:true},{now:n+5000,adsEnabled:true}),/ad_ticket_missing/);
 const cap={...claim.data,ads:{date:MB.adsDayKey(n),n:10,potN:5}};assert.throws(()=>E.action(cap,{kind:'ad_begin',reward:'sparks'},{now:n+9000,adsEnabled:true}),/ad_limit/);
 assert.throws(()=>E.action(s,{kind:'ad_begin',reward:'sparks'},{now:n}),/ads_unavailable/);
 const pot=E.action(s,{kind:'ad_begin',reward:'pot'},{now:n,adsEnabled:true});assert.equal(E.action(pot.data,{kind:'ad_claim',ticketId:pot.reward.ticket.id,rewarded:true},{now:n+4000,adsEnabled:true}).data.potions.s,2);
 m=await mock.start(dbport,'test');await start(false);
 assert.equal((await call('PUT','/saves/'+pid,{data:s})).status,200);
 await stop();await start(true);
 const current=await call('GET','/saves/'+pid),send=(action,rev,txId=crypto.randomUUID())=>call('POST','/economy/action',{playerId:pid,txId,baseRev:rev,action});
 const a={kind:'clan_create',clanId:cid,name:'Тестовый клан'},tx=crypto.randomUUID();
 m.ctl.failEconomyAction=true;assert.equal((await send(a,current.rev,tx)).status,503);assert.equal(m.tables.clans?.[cid],undefined);assert.equal(m.tables.saves[pid].data.gems,500);
 m.ctl.dropEconomyResponse=true;assert.equal((await send(a,current.rev,tx)).status,503);
 await stop();await start(true);
 const created=await send(a,current.rev,tx);assert.equal(created.status,200,JSON.stringify(created));assert.equal(created.duplicate,true);assert.equal(created.save.data.gems,400);assert.equal(created.clan.myRole,'leader');
 assert.equal((await send(a,created.save.rev)).error,'clan_create_unavailable');
 // Seed earned activity and last-week MVP in staging only.
 await stop();m.tables.clans[cid].data.actPts=750;m.tables.clans[cid].data.mvpPending={playerId:pid,week:'2026-12-14',dmg:1000};await start(true);
 const ct={kind:'clan_chest',index:0},ctid=crypto.randomUUID(),ch=await send(ct,created.save.rev,ctid);assert.equal(ch.status,200,JSON.stringify(ch));assert.equal(ch.save.data.sparks,130);assert.equal(ch.save.data.ore,10);assert.equal(ch.save.data.ccoin,25);assert.equal(ch.save.data.bag.length,1);
 assert.equal((await send(ct,created.save.rev,ctid)).duplicate,true);assert.equal((await send(ct,ch.save.rev)).error,'already_claimed');
 const mv=await send({kind:'clan_mvp',week:'2026-12-14'},ch.save.rev);assert.equal(mv.status,200,JSON.stringify(mv));assert.equal(mv.save.data.bag.at(-1).r,4);assert.equal((await send({kind:'clan_mvp',week:'2026-12-14'},mv.save.rev)).error,'already_claimed');
 assert.equal((await call('POST','/clans/'+cid+'/chest',{playerId:pid,chestIdx:1})).error,'update_required');
 console.log('PASS rewards-v3: bounded ad tickets, callback limitation, daily limits, clan creation atomicity, chest and MVP idempotency, failure and retry');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
