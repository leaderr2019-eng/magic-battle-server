'use strict';
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),mock=require('./mock-supabase'),{MB}=require('../boss-engine');
const port=34701,dbport=34700,url='http://127.0.0.1:'+port,pk='fake-pikabu-key-for-test',vk='fake-vk-secret-for-test',app='555555',pid='pikabu_test_rc3',vid='vk_123456',other='pikabu_other_rc3';
let child,m;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function call(method,path,body,key){const r=await fetch(url+path,{method,headers:{'Content-Type':'application/json',...(key?{'x-player-key':key}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,...await r.json()};}
async function start(pilot=false){child=spawn(process.execPath,['server.js'],{cwd:require('path').join(__dirname,'..'),env:{...process.env,PORT:port,SUPABASE_URL:'http://127.0.0.1:'+dbport,SUPABASE_KEY:'test',RATE_POST:100000,RATE_GET:100000,PIKABU_SECRET:pk,VK_SECRET:vk,VK_APP_ID:app,PAYMENT_V3_STAGING:pilot?'1':'0',PAYMENT_V3_IDS:[pid,vid,other].join(',')},stdio:'ignore'});for(let i=0;i<100;i++){try{if((await call('GET','/health')).ready){await sleep(100);return;}}catch{}await sleep(50);}throw Error('server not ready');}
async function stop(){if(!child)return;await new Promise(r=>{child.once('exit',r);child.kill('SIGTERM');});child=null;}
function jwt(p){const a=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'),b=Buffer.from(JSON.stringify(p)).toString('base64url');return a+'.'+b+'.'+crypto.createHmac('sha256',pk).update(a+'.'+b).digest('base64url');}
async function vkn(id,product='gems_550',status='chargeable'){const p={app_id:app,notification_type:'order_status_change',order_id:String(id),user_id:'123456',item:product,item_price:'28',status};p.sig=crypto.createHash('md5').update(Object.keys(p).sort().map(k=>k+'='+p[k]).join('')+vk).digest('hex');const r=await fetch(url+'/vk/payments',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(p)});return r.json();}
const hmac=(s,p)=>crypto.createHmac('sha256',s).update(p).digest('hex').slice(0,48);
(async()=>{
 m=await mock.start(dbport,'test');await start(false);
 const key=hmac(pk,'pkb-player-key:'+pid),otherkey=hmac(pk,'pkb-player-key:'+other),vkkey=hmac(vk,'vk-player-key:123456');
 for(const [id,k] of [[pid,key],[other,otherkey],[vid,vkkey]]){const s=MB.newSave();s.gems=450;s.progress={1:3};assert.equal((await call('PUT','/saves/'+id,{data:s},k)).status,200);}
 assert.equal((await call('POST','/pikabu/prepare-v3',{playerId:pid,productId:'gems_100'},key)).error,'payment_v3_disabled');
 assert.ok((await vkn(111)).response);
 await stop();await start(true);
 const prep=await call('POST','/pikabu/prepare-v3',{playerId:pid,productId:'gems_100'},key);assert.equal(prep.status,200,JSON.stringify(prep));
 const p={purchaseId:'receipt_test_001',productId:'gems_100',isConsumable:true,developerPayload:prep.developerPayload},claim={playerId:pid,signedData:jwt(p)};
 assert.equal((await call('POST','/pikabu/reconcile-v3',{...claim,signedData:jwt({...p,developerPayload:'old'})},key)).error,'legacy_purchase_review');
 assert.equal((await call('POST','/pikabu/reconcile-v3',{...claim,playerId:other},otherkey)).error,'purchase_account_mismatch');
 assert.equal((await call('POST','/pikabu/reconcile-v3',{...claim,signedData:jwt({...p,productId:'gems_3000'})},key)).error,'purchase_account_mismatch');
 m.ctl.failPaymentCredit=true;assert.equal((await call('POST','/pikabu/reconcile-v3',claim,key)).status,500);assert.equal(m.tables.saves[pid].data.gems,450);
 m.ctl.dropPaymentResponse=true;assert.equal((await call('POST','/pikabu/reconcile-v3',claim,key)).status,500);
 await stop();await start(true);
 const r=await call('POST','/pikabu/reconcile-v3',claim,key);assert.equal(r.status,200);assert.equal(r.duplicate,true);assert.equal(r.data.gems,550);assert.deepEqual(r.data.progress,{1:3});
 const heroPrep=await call('POST','/pikabu/prepare-v3',{playerId:pid,productId:'hero_yarra'},key);
 const h=await call('POST','/pikabu/reconcile-v3',{playerId:pid,signedData:jwt({purchaseId:'hero_002',productId:'hero_yarra',isConsumable:false,developerPayload:heroPrep.developerPayload})},key);assert.equal(h.status,200);assert.ok(h.data.unlocked.includes('archer'));
 assert.equal((await call('PUT','/saves/'+pid,{data:r.data,baseRev:r.rev},key)).status,409);
 assert.equal((await call('PUT','/saves/'+pid,{data:{...h.data,unlocked:['viking','knight']},baseRev:h.rev},key)).status,409);
 m.ctl.failOrdersWrite=true;assert.ok((await vkn(222)).error);assert.equal(m.tables.orders.vk_222,undefined);
 assert.ok((await vkn(222)).response);assert.ok((await vkn(222)).response);
 const pending=await call('GET','/pay/pending?playerId='+vid,null,vkkey);assert.deepEqual(pending.list.map(x=>x.orderId),['vk_111']);
 assert.equal((await call('POST','/pay/ack',{playerId:vid,orderId:'vk_222'},vkkey)).error,'server_delivery_required');
 const vr=await call('POST','/pay/reconcile-v3',{playerId:vid},vkkey);assert.equal(vr.status,200,JSON.stringify(vr));assert.equal(vr.save.data.gems,1000);assert.equal(m.tables.orders.vk_111.data.status,'paid');assert.equal(m.tables.orders.vk_222.data.status,'delivered');
 const vr2=await call('POST','/pay/reconcile-v3',{playerId:vid},vkkey);assert.equal(vr2.save.data.gems,1000);
 // Refunded before delivery never receives a reward.
 assert.ok((await vkn(333)).response);assert.ok((await vkn(333,'gems_550','refunded')).response);
 assert.equal((await call('POST','/pay/reconcile-v3',{playerId:vid},vkkey)).save.data.gems,1000);
 console.log('PASS payment-v3: signed Pikabu receipts, bound payload, old orders unchanged, VK delivery, legacy ack isolation, failures/restart, refunds, stale save, paid hero preservation');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await stop();m?.srv.close();});
