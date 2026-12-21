/**
 * Платежи VK Play (браузерные игры): создание платёжного окна и приём уведомления об оплате.
 * Спецификация: «Интеграция платежей» (billing/client, уведомление GET с подписью md5).
 *
 * Переменные окружения:
 *   VKPLAY_GMRID    id игры на VK Play (по умолчанию 52280)
 *   VKPLAY_SECRET   «Секрет для API игр» (кабинет разработчика → Системные свойства)
 *
 * Порядок: клиент → POST /pay/create → сервер получает URL окна у VK Play → клиент открывает его →
 * VK Play зовёт GET /vkplay/billing (проверяем подпись, помечаем заказ оплаченным) →
 * клиент забирает оплаченные заказы (GET /pay/pending), начисляет товар у себя и подтверждает (POST /pay/ack).
 */
'use strict';
const crypto = require('crypto');
const store = require('./store');
const { httpError } = store;
const v3=require('./payments-v3');

const GMRID = String(process.env.VKPLAY_GMRID || '52280').trim();
const SECRET = String(process.env.VKPLAY_SECRET || '').trim();
const API = (process.env.VKPLAY_API || 'https://vkplay.ru').replace(/\/+$/, '');

// Каталог (цены принадлежат серверу — клиенту доверять нельзя). Совпадает с MB.SHOP в клиенте (core.js).
const CATALOG = {
  gems_100:  { amount: 49,  description: '100 изумрудов',  kind: 'gems', gems: 100 },
  gems_550:  { amount: 199, description: '550 изумрудов',  kind: 'gems', gems: 550 },
  gems_1200: { amount: 399, description: '1200 изумрудов', kind: 'gems', gems: 1200 },
  gems_3000: { amount: 899, description: '3000 изумрудов', kind: 'gems', gems: 3000 },
  hero_archer: { amount: 299, description: 'Герой: Ярра Огнецвет', kind: 'hero', hero: 'archer' },
  hero_boar:   { amount: 399, description: 'Герой: Хрюндель',      kind: 'hero', hero: 'boar' }
};

/** Ключ игрока платформенного аккаунта: HMAC от секрета игры и uid (одинаков на всех устройствах, подобрать без секрета нельзя). */
const deriveKey = uid => crypto.createHmac('sha256', SECRET).update('player-key:' + uid).digest('hex').slice(0, 48);
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex');
/** Подпись: параметры (без sign) по алфавиту ключей, склеены как key=value без разделителей и кодирования, + секрет. */
function signParams(params) {
  const str = Object.keys(params).sort().map(k => k + '=' + params[k]).join('');
  return md5(str + SECRET);
}
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/* ---------- GAS: проверка одноразового токена игрока (getAuthToken) ---------- */
/** GET https://vkplay.ru/app/[GMRID]/gas?uid&hash&ip&sign — подпись по всем параметрам + appid (как в уведомлении о платеже).
 *  Токен одноразовый: повторная проверка того же hash даёт ошибку, поэтому клиент берёт новый токен при каждом запуске. */
async function verifyToken(uid, hash, ip) {
  if (!SECRET) return { ok: false, error: 'not_configured' };
  if (!/^\d{1,20}$/.test(String(uid || '')) || !hash || String(hash).length > 200) return { ok: false, error: 'bad_token' };
  const params = { uid: String(uid), hash: String(hash), ip: ipv4(ip) || '0.0.0.0' };
  const sign = signParams(Object.assign({ appid: GMRID }, params));
  const qs = Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&') + '&sign=' + sign;
  let data;
  try {
    const res = await fetch(API + '/app/' + GMRID + '/gas?' + qs, { signal: AbortSignal.timeout(10000) });
    data = await res.json();
  } catch (e) { return { ok: false, error: 'gas_unreachable' }; }
  if (data && data.status === 'ok') return { ok: true };
  console.warn('[gas] отказ:', JSON.stringify(data).slice(0, 200));
  return { ok: false, error: String((data && data.errmsg) || 'gas_error').slice(0, 80) };
}

/* ---------- Заказы (в памяти + Supabase, таблица orders) ---------- */
const orders = new Map();      // orderId -> { id, playerId, vkUid, product, amount, status, tid, createdAt, paidAt, ackAt }
const tids = new Map();        // tid -> orderId (идемпотентность уведомлений)
let persistent = false;

async function load() {
  try {
    const rows = await store.backend.selectAll('orders', 'id,data');
    rows.forEach(r => { if (r && r.data && r.data.id) { orders.set(r.data.id, r.data); if (r.data.tid) tids.set(r.data.tid, r.data.id); } });
    persistent = true;
    console.log('[pay] заказов загружено: ' + orders.size);
  } catch (e) {
    persistent = false;
    console.warn('[pay] таблица orders недоступна — заказы хранятся только в памяти. Выполните schema.sql. (' + String(e.message).slice(0, 120) + ')');
  }
}
async function save(o) {
  if (!persistent) {if(require('./supabase').enabled)throw httpError(503,'orders_storage_unavailable');return;}
  await store.backend.upsert('orders', [{ id: o.id, data: o, updated_at: new Date().toISOString() }]);
}

const newOrderId = () => 'o_' + Date.now().toString(36) + crypto.randomBytes(5).toString('hex');
const ipv4 = ip => { const m = String(ip || '').match(/(\d{1,3}(?:\.\d{1,3}){3})/); return m ? m[1] : ''; };

/** POST /pay/create: { playerId, productId, vkUid } (+ x-player-key) → { orderId, url } */
async function createOrder(playerId, vkUid, productId, ip) {
  if(!persistent)throw httpError(503,'orders_storage_unavailable');
  if (!SECRET) throw httpError(503, 'billing_not_configured');
  const prod = Object.hasOwn(CATALOG,productId)&&CATALOG[productId];
  if (!prod) throw httpError(400, 'bad_product');
  if (!/^\d{1,20}$/.test(String(vkUid || ''))) throw httpError(400, 'bad_vk_uid');
  if (prod.kind === 'hero') {   // уже оплаченного героя второй раз не продаём
    for (const o of orders.values()) if (o.playerId === playerId && o.product === productId && o.status !== 'created') throw httpError(409, 'already_owned');
  }
  const o = { id: newOrderId(), playerId, vkUid: String(vkUid), product: productId, amount: prod.amount, status: 'created', tid: null, createdAt: Date.now() };
  if(v3.enabled(playerId))o.deliveryMode='server_v3';
  const merchant = {
    uid: String(vkUid), ip: ipv4(ip), amount: prod.amount, currency: 'RUB',
    description: prod.description.slice(0, 50), item_id: productId, additional_param: o.id
  };
  const mp = JSON.stringify(merchant);
  const sign = signParams({ merchant_param: mp });
  let data;
  try {
    const res = await fetch(API + '/app/' + GMRID + '/billing/client?sign=' + sign, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'merchant_param=' + encodeURIComponent(mp),
      signal: AbortSignal.timeout(15000)
    });
    data = await res.json();
  } catch (e) { throw httpError(502, 'billing_unreachable'); }
  if (!data || data.status !== 'ok' || !data.url) {
    console.warn('[pay] billing/client отказ:', JSON.stringify(data).slice(0, 300));
    throw httpError(502, 'billing_error', { errcode: data && data.errcode, errmsg: data && data.errmsg });
  }
  await save(o);
  orders.set(o.id, o);
  return { orderId: o.id, url: data.url };
}

/** GET /vkplay/billing — уведомление об оплате. Возвращает объект для ответа VK Play. */
let notificationQueue=Promise.resolve();
function onNotification(q){const task=notificationQueue.then(()=>notificationLocked(q));notificationQueue=task.catch(()=>{});return task;}
async function notificationLocked(q) {
  if (!SECRET) return { status: 'error', errcode: 0, errmsg: 'not_configured' };      // errcode 0 = «повторите позже»
  const uid = q.get('uid'), sum = q.get('sum'), tid = q.get('tid'), mp = q.get('merchant_param'), given = q.get('sign');
  if (uid == null || sum == null || tid == null || mp == null || !given) return { status: 'error', errcode: 2000, errmsg: 'bad_params' };
  const expect = signParams({ uid, sum, tid, merchant_param: mp });
  if (!safeEq(expect, String(given).toLowerCase())) { console.warn('[pay] неверная подпись, tid=' + tid); return { status: 'error', errcode: 5001, errmsg: 'bad_sign' }; }
  if(!persistent)return {status:'error',errcode:0,errmsg:'retry'};
  if (tids.has(tid)) return { status: 'ok' };                                           // повтор уведомления — не зачисляем второй раз
  let param = {}; try { param = JSON.parse(mp) || {}; } catch (e) { /* пустой */ }
  const o = orders.get(String(param.additional_param || ''));
  if (!o || String(o.vkUid) !== String(uid)) {
    console.warn('[pay] платёж без известного заказа, tid=' + tid + ' uid=' + uid + ' param=' + mp.slice(0, 200));
    if(!o)return {status:'error',errcode:0,errmsg:'retry'};
    return { status: 'ok' };                                                            // оплата дошла, но сопоставить нечего: фиксируем в логах для ручного разбора
  }
  const next=o.status==='created'?{...o,status:'paid',tid,paidSum:sum,paidAt:Date.now()}:o;
  try { await save(next); } catch (e) { console.error('[pay] save', e.message); return { status: 'error', errcode: 0, errmsg: 'retry' }; }
  orders.set(next.id,next);tids.set(tid,o.id);
  return { status: 'ok' };
}

/** Заказ внешней платформы (VK Games): id задаёт платформа, подпись уведомления уже проверена вызывающим кодом. Идемпотентно по o.id. */
async function recordExternalOrder(o) {
  await save(o);
  orders.set(o.id, o);
  if (o.tid) tids.set(o.tid, o.id);
}
const getOrder = id => orders.get(String(id)) || null;
/** Был ли у игрока оплачен этот товар (возвращённые заказы не считаются). */
function ownsHero(playerId, productId) {
  for (const o of orders.values()) if (o.playerId === playerId && o.product === productId && (o.status === 'paid' || o.status === 'delivered')) return true;
  return false;
}

function pending(playerId) {
  const list = [];
  for (const o of orders.values()) if (o.playerId === playerId && o.status === 'paid' && o.deliveryMode!=='server_v3') list.push({ orderId: o.id, productId: o.product, tid: o.tid });
  return list;
}
async function ack(playerId, orderId) {
  const o = orders.get(String(orderId));
  if (!o || o.playerId !== playerId) throw httpError(404, 'order_not_found');
  if(o.deliveryMode==='server_v3')throw httpError(409,'server_delivery_required');
  if (o.status === 'paid') { const next={...o,status:'delivered',ackAt:Date.now()}; await save(next);orders.set(next.id,next); }
  return { ok: true };
}
async function reconcileV3(playerId){
  // Read committed orders from storage, never memory. Old pending and delivered
  // orders are intentionally excluded: they may have been paid out by legacy clients.
  const rows=await store.backend.selectAll('orders','id,data');
  const list=[];
  for(const row of rows){const o=row.data;if(o?.playerId===playerId&&o.deliveryMode==='server_v3'){orders.set(o.id,o);if(o.status!=='paid')continue;
    const result=await v3.creditVK(playerId,o.id);const latest=await store.backend.selectOne('orders',o.id,'data');if(latest?.data)orders.set(o.id,latest.data);list.push({orderId:o.id,rev:result.rev});
  }}
  return list;
}
function orderStatus(playerId, orderId) {
  const o = orders.get(String(orderId));
  if (!o || o.playerId !== playerId) throw httpError(404, 'order_not_found');
  return { orderId: o.id, status: o.status, productId: o.product };
}

module.exports = { ready:()=>persistent, reconcileV3, load, createOrder, onNotification, pending, ack, orderStatus, recordExternalOrder, getOrder, ownsHero, signParams, deriveKey, verifyToken, CATALOG, configured: () => !!SECRET, GMRID };

