'use strict';
// Yandex Games: verify signatures against the game's private payment key.
// No client-controlled amounts, product IDs outside whitelist or unsigned receipts accepted.
const crypto = require('crypto');
const db = require('./supabase');
const secret = (process.env.YANDEX_GAMES_SECRET || '').trim();
const enabled = () => secret.length >= 16 && db.enabled;
const PRODUCTS = Object.freeze({ gems_100:100, gems_550:550, gems_1200:1200, gems_3000:3000, hero_yarra:'archer', hero_hryundel:'boar' });
const idRe = /^ya_[a-f0-9]{48}$/;
const fail = (status,code) => Object.assign(new Error(code),{status,code});
const mac = str => crypto.createHmac('sha256',secret).update(str).digest('hex');
const isId = id => idRe.test(String(id));
function deriveKey(id) { return isId(id) && enabled() ? mac('astoria:player:'+id) : null; }
function verify(signature) {
  if (!enabled()) throw fail(503,'yandex_not_configured');
  if (typeof signature !== 'string' || signature.length > 200000) throw fail(400,'bad_signature');
  const parts=signature.split('.');
  if(parts.length!==2 || !parts.every(p=>/^[A-Za-z0-9+/=_-]+$/.test(p))) throw fail(403,'bad_signature');
  const bytes=Buffer.from(parts[1],'base64'), sig=Buffer.from(parts[0],'base64');
  const expected=crypto.createHmac('sha256',secret).update(bytes).digest();
  if(sig.length!==expected.length || !crypto.timingSafeEqual(sig,expected)) throw fail(403,'bad_signature');
  let payload; try { payload=JSON.parse(bytes.toString('utf8')); } catch { throw fail(400,'bad_signature'); }
  if(!payload || typeof payload!=='object' || (payload.algorithm && payload.algorithm!=='HMAC-SHA256')) throw fail(403,'bad_signature');
  return payload;
}
function recent(p) {
  const t=Number(p.issuedAt);
  if (!Number.isFinite(t) || Math.abs(Date.now()/1000-t)>900) throw fail(403,'expired_signature');
}
// Profile schema varies across SDK versions; accept only signed identifier fields.
// A purchase envelope (array or product/token fields) cannot be used as player authentication.
function auth(signature, claimedId) {
  const p=verify(signature);
  if(p.issuedAt!=null) recent(p);
  const x=p.data && typeof p.data==='object' ? p.data : p;
  if(Array.isArray(x)||x.product||x.token||x.purchaseToken||x.productID||x.isAuthorized===false) throw fail(403,'not_player');
  const uid=x.uniqueID ?? x.uniqueId ?? x.id ?? x.uid ?? x.playerId ?? x.playerID;
  if(typeof uid!=='string' || uid.length<2 || uid.length>512 || uid!==String(claimedId)) throw fail(403,'player_id_mismatch');
  const playerId='ya_'+crypto.createHash('sha256').update(uid).digest('hex').slice(0,48);
  return {ok:true,playerId,key:deriveKey(playerId)};
}
function payloadFor(id, product) {
  if(!enabled() || !isId(id) || !Object.hasOwn(PRODUCTS,product)) throw fail(400,'unknown_product');
  return 'astoria-v1:'+mac('astoria:order:'+id+':'+product);
}
function assertKey(id,key) {
  const expected=deriveKey(id);
  if(!expected || typeof key!=='string' || key.length!==expected.length || !crypto.timingSafeEqual(Buffer.from(key),Buffer.from(expected))) throw fail(403,'auth_required');
}
function parsePurchases(signature,id) {
  const p=verify(signature); recent(p);
  // Only list returned from getPurchases, not the initial purchase response (which can be waiting).
  if(!Array.isArray(p.data) || p.data.length>500) throw fail(400,'bad_purchase_list');
  const purchases=[];
  for(const x of p.data) {
    if(!x || typeof x!=='object') continue;
    const product=x.product?.id ?? x.productID ?? x.productId;
    const token=x.token ?? x.purchaseToken;
    if(!Object.hasOwn(PRODUCTS,product) || typeof token!=='string' || !/^[A-Za-z0-9_.:-]{8,256}$/.test(token)) continue;
    // Signed getPurchases lists bought, outstanding goods. If a status is supplied, reject non-final ones.
    if(x.status!=null && !['success','succeeded','paid','completed','purchased','confirmed','done'].includes(String(x.status).toLowerCase())) continue;
    if(x.developerPayload!==payloadFor(id,product)) continue;
    purchases.push({token,product});
  }
  return purchases;
}
async function status() {
  if(!enabled()) return {ok:true,available:false};
  try { const r=await db.rpc('astoria_yandex_ready',{}); return {ok:true,available:r===true}; }
  catch { return {ok:true,available:false}; }
}
async function reconcile(id,key,signature) {
  assertKey(id,key);
  const list=parsePurchases(signature,id);
  const result=await db.rpc('astoria_yandex_credit',{p_player:id,p_purchases:list});
  if(!result || result.ok!==true || !Array.isArray(result.tokens)) throw fail(503,'credit_unavailable');
  return Object.assign(result,{matchedProducts:[...new Set(list.map(x=>x.product))]});
}
module.exports={enabled,isId,deriveKey,verify,auth,payloadFor,assertKey,parsePurchases,status,reconcile,PRODUCTS};
