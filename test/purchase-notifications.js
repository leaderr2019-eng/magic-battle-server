'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
process.env.PIKABU_SECRET='TEST-ONLY-SECRET';
const db=require('../supabase');
let calls=[];
db.rpc=async(name,args)=>{calls.push({name,args});return true};
Object.defineProperty(db,'enabled',{value:true});
const notify=require('../purchase-notifications');
function sign(p) {
 const a=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
 const b=Buffer.from(JSON.stringify(p)).toString('base64url');
 return a+'.'+b+'.'+crypto.createHmac('sha256',process.env.PIKABU_SECRET).update(a+'.'+b).digest('base64url');
}
(async()=>{
 const p={purchaseId:'purchase_1',playerId:'player_1',productId:'hero_pig',isConsumable:false,isTestPurchase:false,developerPayload:'astoria-notify-v1'};
 assert.equal(await notify.fromPikabu(sign({...p,isTestPurchase:true})),true);
 assert.equal(await notify.fromPikabu(sign({...p,developerPayload:''})),true);
 assert.equal(await notify.fromPikabu(sign({...p,isTestPurchase:undefined})),false);
 assert.equal(await notify.fromPikabu(sign({...p,productId:'unknown'})),false);
 assert.equal(await notify.fromPikabu(sign(p)+'x'),false);
 assert.equal(calls.length,0);
 assert.equal(await notify.fromPikabu(sign(p)),true);
 assert.equal(calls.length,1);
 assert.equal(calls[0].name,'astoria_notify_enqueue');
 assert.equal(calls[0].args.p_id,'pikabu:purchase_1');
 assert.equal(calls[0].args.p_amount,null);
 assert.equal(notify.configured(),false);
 const row={id:'vk_play:some-id',platform:'vk_play',product:'gems_100',amount:'49',currency:'RUB',created_at:'2026-12-26T14:00:00Z'};
 const msg=notify.format(row,'Example');
 assert.match(msg,/49 ₽/);
 assert.match(msg,/100 изумрудов/);
 assert.match(msg,/Example/);
 assert.ok(!msg.includes(row.id));
 console.log('purchase notification tests passed');
})().catch(err=>{console.error(err);process.exit(1)});
