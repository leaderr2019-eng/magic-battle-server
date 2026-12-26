'use strict';
const crypto = require('crypto');
const store = require('./store');
const db = require('./supabase');
const { CATALOG } = require('./pay');
const notify = require('./purchase-notifications');
const { httpError } = store;
const configured = () => db.enabled && !!process.env.YOOKASSA_SHOP_ID && !!process.env.YOOKASSA_SECRET_KEY;
const enabled = () => process.env.YOOKASSA_ENABLED === 'true' && configured();
async function request(path, body, id) {
  const res = await fetch('https://api.yookassa.ru/v3/' + path, {method: body ? 'POST' : 'GET', headers: {Authorization:'Basic '+Buffer.from(process.env.YOOKASSA_SHOP_ID+':'+process.env.YOOKASSA_SECRET_KEY).toString('base64'), 'Content-Type':'application/json', ...(id ? {'Idempotence-Key':id}: {})}, body:body ? JSON.stringify(body):undefined, signal:AbortSignal.timeout(15000)});
  if (!res.ok) throw httpError(502,'yookassa_error');
  return res.json();
}
async function create(playerId, productId, key, id) {
  if (!enabled() || process.env.YOOKASSA_DELIVERY_ENABLED !== 'true') throw httpError(503,'yookassa_disabled');
  if (!uuid(id)) throw httpError(400,'bad_order');
  store.requireStrongAuth(playerId,key);
  if (!await store.getSave(playerId,key)) throw httpError(409,'cloud_save_required');
  const prod = Object.hasOwn(CATALOG,productId) && CATALOG[productId];
  if (!prod || !['gems','hero'].includes(prod.kind)) throw httpError(400,'bad_product');
  const returnUrl = new URL(process.env.YOOKASSA_RETURN_URL || '');
  if (returnUrl.protocol !== 'https:') throw httpError(503,'bad_return_url');
  let o;
  try { o = await db.rpc('yookassa_reserve_order',{order_id:id,order_data:{id,playerId,productId,amount:prod.amount,kind:prod.kind,gems:prod.gems,hero:prod.hero,status:'created',createdAt:Date.now(),returnUrl:returnUrl.href}}); } catch(e) { if (/already_owned/.test(e.message)) throw httpError(409,'already_owned'); throw e; }
  if (o.playerId !== playerId || o.productId !== productId) throw httpError(409,'order_mismatch');
  id = o.id;
  if (!uuid(id)) throw httpError(409,'order_mismatch');
  if (o.paymentId) { const p=await request('payments/'+o.paymentId); await verify(o.paymentId); return {orderId:id,url:p.status==='pending'?p.confirmation?.confirmation_url:undefined}; }
  if (Date.now()-o.createdAt > 23*3600000) throw httpError(409,'order_expired');
  const p = await request('payments',{amount:{value:o.amount.toFixed(2),currency:'RUB'},capture:true,description:prod.description,confirmation:{type:'redirect',return_url:o.returnUrl},metadata:{orderId:id}},id);
  await db.rpc('yookassa_record_verified',{order_id:id,payment_id:p.id,payment_status:'pending',refund_data:null});
  return {orderId:id,url:p.confirmation?.confirmation_url};
}
async function status(playerId,key,id) {
  store.requireStrongAuth(playerId,key);
  if (!uuid(id)) throw httpError(400,'bad_order');
  const row=await db.selectOne('yookassa_orders',id,'data');
  if (!row || row.data.playerId!==playerId) throw httpError(404,'order_not_found');
  if (row.data.paymentId && !['delivered','canceled'].includes(row.data.status)) await verify(row.data.paymentId);
  const latest=(await db.selectOne('yookassa_orders',id,'data')).data;
  return {status:latest.status,deliveryRev:latest.deliveryRev||null,refunded:Object.keys(latest.refunds||{}).length>0};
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
  const result = await db.rpc('yookassa_record_verified',{order_id:id,payment_id:p.id,payment_status:status,refund_data:refund});
  // Only a new, non-test, verified paid transaction, not a refund or historical delivered order.
  if (!refundId && p.test===false && status==='paid_verified' && o.status!=='delivered' && result.status==='paid_verified') {
    try { await notify.enqueue('yookassa',p.id,o.playerId,o.productId,p.amount.value,'RUB'); }
    catch { console.warn('[telegram-purchases] YooKassa enqueue failed'); }
  }
  if (enabled() && process.env.YOOKASSA_DELIVERY_ENABLED === 'true' && result.status === 'paid_verified') return db.rpc('yookassa_deliver',{order_id:id});
  return result;
}
async function webhook(b) {
  if (!b || b.type!=='notification') throw httpError(400,'bad_notification');
  if (b.event==='refund.succeeded') return verify(b.object?.payment_id,b.object?.id);
  if (['payment.succeeded','payment.canceled'].includes(b.event)) return verify(b.object?.id);
  return {ok:true,ignored:true};
}
async function list(){ if(!db.enabled) throw httpError(503,'storage_required'); return (await db.selectAll('yookassa_orders','data')).map(r=>r.data); }
function receiptUrl(v) {
  try { const u=new URL(v); return u.protocol==='https:' && u.hostname==='lknpd.nalog.ru' && !u.port && !u.username && !u.password && /^\/api\/v1\/receipt\/[^/]+\/[^/]+\/(print|json)\/?$/.test(u.pathname) && !u.search && !u.hash ? u.href : null; } catch (_) { return null; }
}
async function history(playerId,key,offset=0) {
  const auth=store.authPlayer(playerId,key);
  if (!key || !auth.ok || (!auth.bound && !store.players.get(playerId)?.keyHash)) throw httpError(403,'auth_required');
  if (!await store.getSave(playerId,key)) throw httpError(403,'auth_required');
  if (!Number.isInteger(offset)||offset<0||offset>100000) throw httpError(400,'bad_offset');
  const rows=await db.rpc('yookassa_player_history',{player_id:playerId,page_offset:offset});
  return {list:rows.slice(0,50).map(o=>({...o,receiptUrl:receiptUrl(o.receiptUrl)})),more:rows.length>50};
}
module.exports={create,status,verify,list,webhook,history,receiptUrl};
