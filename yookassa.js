'use strict';
const crypto = require('crypto');
const store = require('./store');
const db = require('./supabase');
const { CATALOG } = require('./pay');
const { httpError } = store;
const configured = () => db.enabled && !!process.env.YOOKASSA_SHOP_ID && !!process.env.YOOKASSA_SECRET_KEY;
const enabled = () => process.env.YOOKASSA_ENABLED === 'true' && configured();
async function request(path, body, id) {
  const res = await fetch('https://api.yookassa.ru/v3/' + path, {method: body ? 'POST' : 'GET', headers: {Authorization:'Basic '+Buffer.from(process.env.YOOKASSA_SHOP_ID+':'+process.env.YOOKASSA_SECRET_KEY).toString('base64'), 'Content-Type':'application/json', ...(id ? {'Idempotence-Key':id}: {})}, body:body ? JSON.stringify(body):undefined, signal:AbortSignal.timeout(15000)});
  if (!res.ok) throw httpError(502,'yookassa_error');
  return res.json();
}
const save = o => db.upsert('yookassa_orders',[{id:o.id,data:o}]);
async function create(playerId, productId, key) {
  if (!enabled()) throw httpError(503,'yookassa_disabled');
  store.requireStrongAuth(playerId,key);
  if (!await store.getSave(playerId,key)) throw httpError(409,'cloud_save_required');
  const prod = Object.hasOwn(CATALOG,productId) && CATALOG[productId];
  if (!prod || prod.kind !== 'gems') throw httpError(400,'bad_product');
  const id = crypto.randomUUID();
  const o = {id,playerId,productId,amount:prod.amount,gems:prod.gems,status:'created',createdAt:Date.now()};
  await save(o);
  const p = await request('payments',{amount:{value:prod.amount.toFixed(2),currency:'RUB'},capture:true,description:prod.description,confirmation:{type:'redirect',return_url:process.env.YOOKASSA_RETURN_URL},metadata:{orderId:id}},id);
  o.paymentId=p.id; await save(o);
  return {orderId:id,url:p.confirmation?.confirmation_url};
}
// Notifications are hints only. Fetch authoritative objects using merchant credentials.
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);
async function verify(paymentId, refundId) {
  if (!configured()) throw httpError(503,'yookassa_not_configured');
  if (!uuid(paymentId)) throw httpError(400,'bad_payment');
  const p = await request('payments/'+paymentId);
  if (p.id !== paymentId) throw httpError(409,'payment_mismatch');
  const id=p.metadata?.orderId;
  if (!uuid(id)) return {ok:true,ignored:true};
  const row=await db.selectOne('yookassa_orders',id,'data');
  if (!row) return {ok:true,ignored:true};
  const o=row.data;
  if ((o.paymentId && o.paymentId!==p.id) || p.amount?.currency!=='RUB' || p.amount?.value!==o.amount.toFixed(2)) throw httpError(409,'payment_mismatch');
  let refund=null;
  if (refundId) {
    if (!uuid(refundId)) throw httpError(400,'bad_refund');
    const r=await request('refunds/'+refundId);
    if(r.id!==refundId || r.payment_id!==p.id || r.status!=='succeeded' || r.amount?.currency!=='RUB') throw httpError(409,'refund_mismatch');
    refund={id:r.id,amount:r.amount.value};
  }
  const status=p.status==='succeeded' && p.paid===true?'paid_verified':p.status==='canceled'?'canceled':'pending';
  return db.rpc('yookassa_record_verified',{order_id:id,payment_id:p.id,payment_status:status,refund_data:refund});
}
async function webhook(b) {
  if (!b || b.type!=='notification') throw httpError(400,'bad_notification');
  if (b.event==='refund.succeeded') return verify(b.object?.payment_id,b.object?.id);
  if (['payment.succeeded','payment.canceled'].includes(b.event)) return verify(b.object?.id);
  return {ok:true,ignored:true};
}
async function list(){ if(!db.enabled) throw httpError(503,'storage_required'); return (await db.selectAll('yookassa_orders','data')).map(r=>r.data); }
module.exports={create,verify,list,webhook};
