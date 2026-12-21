'use strict';
// RC3 staging-only fulfillment. New orders only; never replay legacy grants.
const crypto=require('node:crypto'),db=require('./supabase'),pkb=require('./pkb');
const fail=(status,code)=>{throw Object.assign(Error(code),{status,code});};
const enabled=id=>process.env.PAYMENT_V3_STAGING==='1'&&String(process.env.PAYMENT_V3_IDS||'').split(',').map(s=>s.trim()).includes(id);
const products=Object.freeze({gems_100:'gems_100',gems_550:'gems_550',gems_1200:'gems_1200',gems_3000:'gems_3000',hero_yarra:'hero_archer',hero_pig:'hero_boar'});
function requireEnabled(id){if(!enabled(id)||!db.enabled)fail(409,'payment_v3_disabled');}
function payloadFor(id,product,nonce){
  const secret=String(process.env.PIKABU_SECRET||'').trim();
  if(!secret||!Object.hasOwn(products,product)||typeof nonce!=='string'||!/^[a-f0-9-]{36}$/.test(nonce))fail(400,'bad_product');
  return 'astoria-v3:'+nonce+':'+crypto.createHmac('sha256',secret).update(JSON.stringify([id,product,nonce])).digest('hex');
}
function verifyPikabu(id,signed){
  const p=pkb.verifySigned(signed);
  if(!p||!Object.hasOwn(products,p.productId)||typeof p.purchaseId!=='string'||!/^[A-Za-z0-9_.:-]{1,256}$/.test(p.purchaseId)||p.isConsumable!==p.productId.startsWith('gems_'))fail(403,'bad_purchase_signature');
  if(p.playerId!=null&&String(p.playerId)!==id)fail(403,'purchase_account_mismatch');
  const nonce=typeof p.developerPayload==='string'&&p.developerPayload.split(':')[1];
  if(!nonce)fail(409,'legacy_purchase_review');
  const expected=payloadFor(id,p.productId,nonce);
  if(p.developerPayload!==expected)fail(403,'purchase_account_mismatch');
  return {provider:'pikabu',receiptId:p.purchaseId,product:products[p.productId],playerId:id,nonce,consumable:p.isConsumable};
}
async function creditPikabu(id,signed){requireEnabled(id);const p=verifyPikabu(id,signed);return db.rpc('mb_payment_v3_credit',{p_player:id,p_provider:'pikabu',p_id:p.receiptId,p_product:p.product,p_nonce:p.nonce});}
async function creditVK(id,orderId){requireEnabled(id);if(typeof orderId!=='string'||orderId.length>128)fail(400,'bad_order');return db.rpc('mb_payment_v3_credit',{p_player:id,p_provider:'vk',p_id:orderId,p_product:null,p_nonce:null});}
module.exports={enabled,requireEnabled,payloadFor,verifyPikabu,creditPikabu,creditVK};
