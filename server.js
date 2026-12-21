/**
 * Heroes of Astoria — Magic Battle: API-сервер (рейтинг, кланы, облачные сохранения).
 * Без внешних зависимостей: Node.js >= 18. Хранилище — Supabase (REST) через store.js.
 *
 * Переменные окружения: см. README.md (SUPABASE_URL, SUPABASE_KEY, ANALYTICS_KEY, PORT, ...).
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const store = require('./store');
const antiCheat = require('./anti-cheat');
const economy = require('./economy');
const economyActions = require('./economy-actions');
const pay = require('./pay');
const paymentV3=require('./payments-v3');
const pkb = require('./pkb');
const vk = require('./vk');
const ya = require('./yandex-games');

const PORT = process.env.PORT || 3000;
const ANALYTICS_KEY = process.env.ANALYTICS_KEY || '';
const RATE_GET = +process.env.RATE_GET || 600;     // запросов/мин с одного IP (за мобильным NAT сидят многие игроки)
const RATE_POST = +process.env.RATE_POST || 300;

// Награды и формулы — как в клиенте (core.js)
const CLAN_FIGHT_XP = 20, CLAN_FIGHT_CC = 20, CLAN_KILL_XP = 500, CLAN_KILL_CC = 400;
const CLAN_FIGHT_EXP = 5, CLAN_KILL_EXP = 40;
const CHEST_PTS = [150, 375, 750];                  // MB.CLAN_CHESTS[i].pts
const { httpError } = store;

/* ---------- HTTP ---------- */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-player-key, x-api-key',
  'Access-Control-Max-Age': '86400'
};
function send(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }, CORS, extraHeaders || {}));
  res.end(body);
}
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(httpError(413, 'body_too_large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}); } catch (e) { reject(httpError(400, 'bad_json')); }
    });
    req.on('error', reject);
  });
}
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(httpError(413, 'body_too_large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const clientIp = req => { const xf = req.headers['x-forwarded-for']; return (xf ? String(xf).split(',')[0].trim() : req.socket.remoteAddress) || 'unknown'; };
const buckets = new Map();
function rateLimited(ip, isWrite) {
  const now = Date.now(), k = ip + (isWrite ? ':w' : ':r');
  let b = buckets.get(k);
  if (!b || now > b.reset) { b = { n: 0, reset: now + 60000 }; buckets.set(k, b); }
  return ++b.n > (isWrite ? RATE_POST : RATE_GET);
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60000).unref();
const parseUrl = req => new URL(req.url || '/', 'http://localhost');
const dec = s => { try { return decodeURIComponent(s); } catch (e) { throw httpError(400, 'bad_path'); } };

/* ---------- WebSocket (RFC 6455) ---------- */
const rooms = new Map();
const MAX_WS = 3000;
let wsCount = 0;
function wsFrame(opcode, payload) {
  const p = payload ? Buffer.from(payload) : Buffer.alloc(0), len = p.length;
  let h;
  if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
  else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(len, 6); }
  h[0] = 0x80 | opcode;
  return Buffer.concat([h, p]);
}
function broadcast(clan, event) {
  const set = rooms.get(clan.id);
  if (!set || !set.size) return;
  store.tickWeek(clan);
  const payload = JSON.stringify({ type: 'clan_state', event: event || null, clan: store.publicClan(clan) });
  for (const c of set) c.send(payload);
}
function broadcastRaw(clanId, obj) { const set = rooms.get(clanId); if (set) { const s = JSON.stringify(obj); for (const c of set) c.send(s); } }

function acceptWs(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || wsCount >= MAX_WS || !store.isReady()) { socket.destroy(); return; }
  socket.setNoDelay(true); socket.setKeepAlive(true, 30000);
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
    crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  let clanId = store.SHARED_CLAN;
  try { const id = parseUrl(req).searchParams.get('clanId'); if (id && store.validClanId(id)) clanId = id; } catch (e) { /* */ }

  wsCount++;
  const client = {
    alive: true, gone: false, lastSeen: Date.now(), buf: Buffer.alloc(0),
    send(text) { if (this.alive) { try { socket.write(wsFrame(0x1, text)); } catch (e) { /* */ } } },
    close() { if (!this.alive) return; this.alive = false; try { socket.write(wsFrame(0x8)); socket.end(); } catch (e) { /* */ } }
  };
  if (!rooms.has(clanId)) rooms.set(clanId, new Set());
  rooms.get(clanId).add(client);
  const clan = store.getClan(clanId);
  if (clan) { store.tickWeek(clan); client.send(JSON.stringify({ type: 'clan_state', event: null, clan: store.publicClan(clan) })); }

  // Протокольные ping-кадры: браузер отвечает pong САМ (JSON-«ping» с ответом клиента на прикладном уровне не нужен)
  const timer = setInterval(() => {
    if (!client.alive) return;
    if (Date.now() - client.lastSeen > 70000) { client.close(); return; }
    try { socket.write(wsFrame(0x9)); } catch (e) { /* */ }
  }, 25000);
  socket.on('data', chunk => {
    client.buf = Buffer.concat([client.buf, chunk]);
    while (client.buf.length >= 2) {
      const b = client.buf, opcode = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = b.readUInt32BE(2) * 4294967296 + b.readUInt32BE(6); off = 10; }
      if (len > 65536 || !masked) { client.close(); return; }
      if (b.length < off + 4 + len) return;
      const mask = b.slice(off, off + 4), data = Buffer.from(b.slice(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      client.buf = b.slice(off + 4 + len);
      client.lastSeen = Date.now();                      // любой кадр (pong, JSON-pong клиента, close) — признак живого соединения
      if (opcode === 0x8) { client.close(); return; }
      if (opcode === 0x9) { try { socket.write(wsFrame(0xA, data)); } catch (e) { /* */ } }
    }
  });
  const cleanup = () => {
    clearInterval(timer);
    if (!client.gone) { client.gone = true; client.alive = false; wsCount = Math.max(0, wsCount - 1); }
    const set = rooms.get(clanId); if (set) { set.delete(client); if (!set.size) rooms.delete(clanId); }
  };
  socket.on('close', cleanup);
  socket.on('error', () => { client.alive = false; try { socket.destroy(); } catch (e) { /* */ } });
}

/* ---------- Вспомогательное для клановых действий ---------- */
function getClanOr404(id) {
  const clan = store.getClan(id);
  if (!clan || (!clan.system && clan.members.length && clan.members.every(m=>store.isBanned(m.id)))) throw httpError(404, 'clan_not_found');
  store.tickWeek(clan);
  return clan;
}
/** Участник клана для боевых/экономических действий. Игрок, чьё вступление не дошло до сервера, в свободный клан вступает автоматически. */
function memberForAction(clan, player) {
  let m = clan.members.find(x => x.id === player.id);
  if (!m) {
    if (clan.system) { m = store.addMember(clan, player, 'member'); }
    else if (clan.recruit === 'free' && clan.members.length < store.clanMaxMembers(clan.lvl)) { store.leaveOthers(player.id, clan.id); m = store.addMember(clan, player, 'member'); }
    else throw httpError(403, 'not_member');
  } else {
    if (player.name) m.name = store.cleanText(player.name, 24, m.name);
    if (player.power != null) m.power = Math.max(0, Math.min(1e9, Math.round(+player.power || 0)));
  }
  return m;
}
const playerOf = (body) => {
  const p = Object.assign({}, body.player || {});
  if (!p.id && body.playerId) p.id = body.playerId;
  if (!p.id) throw httpError(400, 'player_id_required');
  p.id = String(p.id);
  // Clan member power is sourced from the validated server profile.
  p.power = store.getPlayer(p.id)?.power || 0;
  return p;
};
function validClanName(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (s.length < 1 || s.length > 20 || !store.CLAN_NAME_RE.test(s)) throw httpError(400, 'bad_name');
  return s;
}

/* ---------- Маршруты ---------- */
const routes = [];
const route = (method, re, fn, opts) => routes.push({ method, re, fn, opts: opts || {} });

route('GET', /^\/(?:health)?$/, async () => ({ ok: true, ready: store.isReady(), service: 'magic-battle-server', version: '2.7.0-rc.3', time: Date.now(), ws: wsCount, db: store.stats() }), { open: true });

/* --- игроки и рейтинг --- */
async function upsertHandler(c) {
  const b = await c.json(), pl = b.player || {};
  const id = b.id || pl.id;
  if (!id) throw httpError(400, 'id_required');
  store.requireStrongAuth(String(id), c.key);
  const pick = k => (b[k] != null ? b[k] : pl[k]);
  const prev=store.players.get(String(id));
  const saved=await store.getSave(String(id),c.key);
  let stats;
  if(saved) {
    const cid=store.memberOf.get(String(id));
    try {stats=antiCheat.profile(saved.data,cid&&store.clans.get(cid));}
    catch(e){console.warn('[anti-cheat] invalid rating source',id,e.code);throw e;}
  } else {
    stats={power:prev?.power||0,level:prev?.level||1,unlocked:prev?.unlocked||['viking'],heroLevels:prev?.heroLevels||{}};
  }
  const row = store.upsertPlayer({id,name:pick('name'),avatar:pick('avatar'),...stats,verified:prev?.verified===true});
  if (!row) throw httpError(400, 'bad_id');
  return { ok: true, player: store.getPlayer(id) };
}
route('POST', /^\/players\/upsert$/, upsertHandler);
route('POST', /^\/rating$/, upsertHandler);
route('GET', /^\/players\/profile$/, async c => {
  const p = store.getPlayer(c.u.searchParams.get('id'));
  if (!p) throw httpError(404, 'not_found');
  return { ok: true, profile: p };
});
route('GET', /^\/rating$/, async c => {
  const by = c.u.searchParams.get('by') === 'level' ? 'level' : 'power';
  const limit = Math.min(100, Math.max(1, parseInt(c.u.searchParams.get('limit') || '50', 10) || 50));
  return { ok: true, by, list: store.getRating(by, limit) };
});

/* --- аналитика --- */
let analyticsLog = [];
route('POST', /^\/analytics$/, async c => {
  const b = await c.json();
  const playerId = String(b.playerId || '').trim().slice(0, 64);
  if (!playerId) throw httpError(400, 'playerId_required');
  store.assertNotBanned(playerId);
  let extra = null; try { const j = JSON.stringify(b.extra); if (j && j.length <= 512) extra = b.extra; } catch (e) { /* */ }
  analyticsLog.push({ playerId, name: store.cleanText(b.name, 24, ''), event: String(b.event || 'unknown').slice(0, 32), level: Math.max(0, Math.floor(+b.level || 0)),
    power: Math.max(0, Math.floor(+b.power || 0)), sessionMs: Math.max(0, Math.floor(+b.sessionMs || 0)), extra, ts: Date.now() });
  if (analyticsLog.length > 5000) analyticsLog = analyticsLog.slice(-5000);
  return { ok: true };
});
/** Сравнение ключа админки без утечки по времени. */
const keyOk = (given, expected) => {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest(), b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
};
const eventDb = require('./supabase');
// Persistent audit: observations are not proof of cheating.
async function auditCombat(data) {
  if (!eventDb.enabled) throw httpError(503, 'audit_storage_unavailable');
  await eventDb.upsert('combat_audit', [{id: crypto.randomUUID(), data: {...data, ts: Date.now()}}]);
}
route('GET', /^\/admin\/combat-audit$/, async c => {
  if (!keyOk(c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403,'forbidden');
  if (!eventDb.enabled) throw httpError(503,'storage_unavailable');
  const rows = await eventDb.selectAll('combat_audit','id,data');
  const receipts=await eventDb.selectAll('boss_receipts','id,data');
  const pid=c.u.searchParams.get('playerId');
  const active=await eventDb.selectAll('boss_active','id,data');
  const pending=active.map(x=>({id:x.data.id,data:{mode:'clan_start',txId:x.data.id,playerId:x.data.playerId,clanId:x.data.clanId,ts:x.data.startedAt,status:x.data.expiresAt>Date.now()?'active':'expired',heroes:x.data.units.filter(u=>u.side==='hero').map(u=>({key:u.key,atk:u.atk,maxHp:u.maxHp})),reasons:[]}}));
  const records=rows.concat(receipts.filter(x=>x.data.mode==='clan_result'),pending).map(r=>({...r.data,id:r.id})).filter(r=>!pid||r.playerId===pid).sort((a,b)=>b.ts-a.ts);
  return {ok:true,records};
});
route('POST', /^\/event-attempt$/, async c => {
  const b = await c.json(), pid = String(b.playerId || '');
  store.requireStrongAuth(pid, c.key);
  const start = Date.UTC(2026,11,14,3), end = Date.UTC(2027,1,13,3);
  if (b.eventId !== 'snow1' || !/^[a-f0-9-]{36}$/.test(b.attemptId || '') || !Number.isInteger(b.startedAt) || b.startedAt < start || b.startedAt >= end || b.startedAt > Date.now()+60000 || !['free','paid'].includes(b.kind) || !['start','finish'].includes(b.phase) || !Number.isInteger(b.waves) || b.waves < 0 || b.waves > 30) throw httpError(400,'bad_attempt');
  if (!eventDb.enabled) throw httpError(503,'storage_unavailable');
  let points = 0; for(let n=1;n<=b.waves;n++) points += Math.round(10*Math.pow(1.08,n-1)) + ({10:50,20:150,30:400}[n]||0);
  const data = {playerId:pid, attemptId:b.attemptId, startedAt:b.startedAt, day:Math.floor((b.startedAt-start)/86400000)+1, kind:b.kind, phase:b.phase, waves:b.phase==='finish'?b.waves:null, points:b.phase==='finish'?points:null};
  const base = pid+':'+b.attemptId;
  const previous = await eventDb.selectOne('event_attempts',base+':'+b.phase,'data');
  if (previous) return {ok:true, duplicate:true};
  if (b.phase === 'finish') {
    const initial = await eventDb.selectOne('event_attempts',base+':start','data');
    const reasons = [];
    if (!initial) reasons.push('missing_start');
    else if (initial.data.startedAt !== b.startedAt || initial.data.kind !== b.kind) reasons.push('start_mismatch');
    if (reasons.length) await auditCombat({mode:'event',playerId:pid,attemptId:b.attemptId,waves:b.waves,points,reasons,status:'review'});
  }
  await eventDb.upsert('event_attempts',[{id:base+':'+b.phase,data}]);
  return {ok:true};
});
route('GET', /^\/admin\/event-attempts$/, async c => {
  if (!keyOk(c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403,'forbidden');
  if (!eventDb.enabled) throw httpError(503,'storage_unavailable');
  const rows = await eventDb.selectAll('event_attempts','id,data'), attempts = new Map();
  for(const row of rows){const a=row.data,k=a.playerId+':'+a.attemptId; if(!attempts.has(k)||a.phase==='finish') attempts.set(k,a);}
  return {ok:true, attempts:Array.from(attempts.values())};
});
/** Поддержка: сбросить привязку устройства игрока (только по ключу админки). */
route('POST', /^\/admin\/unbind$/, async c => {
  if (!ANALYTICS_KEY) throw httpError(403, 'admin_disabled');
  if (!keyOk(c.u.searchParams.get('key') || c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403, 'forbidden');
  const b = await c.json(), id = String(b.playerId || '');
  if (!store.validPlayerId(id)) throw httpError(400, 'bad_player_id');
  const r = await store.adminUnbind(id);
  if (!r.found) throw httpError(404, 'player_not_found');
  console.log('[admin] unbind', id, JSON.stringify(r));
  return { ok: true, playerId: id, unboundProfile: r.player, unboundSave: r.save };
});
/** Сводка для панели аналитики. Всегда требует ANALYTICS_KEY (если он не задан — эндпоинт выключен). */
route('GET', /^\/admin\/stats$/, async c => {
  if (!ANALYTICS_KEY) throw httpError(403, 'admin_disabled');
  if (!keyOk(c.u.searchParams.get('key') || c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403, 'forbidden');
  const snap = store.adminSnapshot();
  const byType = {}, sessions = [];
  analyticsLog.forEach(e => { byType[e.event] = (byType[e.event] || 0) + 1; if (e.sessionMs > 0) sessions.push(e.sessionMs); });
  sessions.sort((a, b) => a - b);
  const now = Date.now();
  return Object.assign({ ok: true }, snap, {
    server: { version: '2.7.0-rc.3', uptimeSec: Math.round(process.uptime()), ws: wsCount, now, db: store.stats() },
    events: {
      total: analyticsLog.length, last24h: analyticsLog.filter(e => now - e.ts < 86400000).length,
      uniquePlayers: new Set(analyticsLog.map(e => e.playerId)).size, byType,
      sessionAvgMs: sessions.length ? Math.round(sessions.reduce((s, x) => s + x, 0) / sessions.length) : 0,
      sessionMedianMs: sessions.length ? sessions[Math.floor(sessions.length / 2)] : 0,
      recent: analyticsLog.slice(-300).reverse(),
      note: 'Журнал событий хранится в памяти сервера (последние 5000) и очищается при перезапуске.'
    }
  });
});
route('GET', /^\/analytics$/, async c => {
  if (ANALYTICS_KEY && !keyOk(c.u.searchParams.get('key') || c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403, 'forbidden');
  const limit = Math.min(500, Math.max(1, parseInt(c.u.searchParams.get('limit') || '100', 10) || 100));
  const pid = c.u.searchParams.get('playerId');
  let list = analyticsLog.slice(-limit); if (pid) list = list.filter(e => e.playerId === pid);
  return { ok: true, count: list.length, list };
});

/* YooKassa phase 1: read-only admin ledger; checkout intentionally not exposed. */
const yoo = require('./yookassa');
route('GET', /^\/yookassa\/return$/, async () => ({ok:true,message:'Вернитесь в игру для проверки статуса платежа.'}), {open:true});
route('POST', /^\/api\/yookassa\/create$/, async c => {
  const b=await c.json(4096);
  return yoo.create(String(b.playerId||''),String(b.productId||''),c.key,b.orderId);
});
route('POST', /^\/api\/yookassa\/status$/, async c => {
  const b=await c.json(4096);
  return yoo.status(String(b.playerId||''),c.key,b.orderId);
});
route('POST', /^\/api\/yookassa\/history$/, async c => {
  const b=await c.json(4096);
  return yoo.history(String(b.playerId||''),c.key,b.offset);
});
route('POST', /^\/api\/yookassa\/webhook$/, async c => yoo.webhook(await c.json(32 * 1024)));
route('GET', /^\/admin\/yookassa-orders$/, async c => {
  if (!ANALYTICS_KEY || !keyOk(c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403,'forbidden');
  return {ok:true, list:await yoo.list()};
});

route('POST', /^\/admin\/yookassa-receipt$/, async c => {
  if (!ANALYTICS_KEY || !keyOk(c.req.headers['x-api-key'], ANALYTICS_KEY)) throw httpError(403,'forbidden');
  const b = await c.json(4096);
  if (typeof b.orderId !== 'string' || !/^[a-f0-9-]{36}$/i.test(b.orderId) || typeof b.ref !== 'string' || !b.ref.trim() || b.ref.length > 300) throw httpError(400,'bad_receipt');
  if (!yoo.receiptUrl(b.ref.trim())) throw httpError(400,'bad_receipt_url');
  return require('./supabase').rpc('yookassa_attach_receipt',{order_id:b.orderId,receipt_url:b.ref.trim()});
});

/* --- VK Play: платежи (подробности в pay.js) --- */
// Уведомление об оплате вызывает сервер VK Play (GET, подпись md5). Отвечаем JSON {"status":"ok"}.
route('GET', /^\/vkplay\/billing$/, async c => pay.onNotification(c.u.searchParams));
const vkPlayerId = vkUid => 'vkp_' + String(vkUid);
route('POST', /^\/pay\/create$/, async c => {
  const b = await c.json(), playerId = String(b.playerId || '');
  if (playerId !== vkPlayerId(b.vkUid)) throw httpError(403, 'not_platform_account');    // покупать можно только с платформенного аккаунта
  store.requireStrongAuth(playerId, c.key);
  const r = await pay.createOrder(playerId, b.vkUid, String(b.productId || ''), clientIp(c.req));
  return Object.assign({ ok: true }, r);
});
route('GET', /^\/pay\/pending$/, async c => {
  const playerId = String(c.u.searchParams.get('playerId') || '');
  store.requireStrongAuth(playerId, c.key);
  if(!pay.ready())throw httpError(503,'orders_storage_unavailable');
  return { ok: true, list: pay.pending(playerId) };
});
route('POST', /^\/pay\/ack$/, async c => {
  const b = await c.json(), playerId = String(b.playerId || '');
  store.requireStrongAuth(playerId, c.key);
  if(!pay.ready())throw httpError(503,'orders_storage_unavailable');
  return pay.ack(playerId, b.orderId);
});
route('GET', /^\/pay\/status$/, async c => {
  const playerId = String(c.u.searchParams.get('playerId') || '');
  store.requireStrongAuth(playerId, c.key);
  if(!pay.ready())throw httpError(503,'orders_storage_unavailable');
  return Object.assign({ ok: true }, pay.orderStatus(playerId, c.u.searchParams.get('orderId')));
});

// Staging opt-in only. Do not enable until old pending orders are reconciled.
route('POST', /^\/pay\/reconcile-v3$/, async c => {
  const b=await c.json(),id=String(b.playerId||'');store.requireStrongAuth(id,c.key);paymentV3.requireEnabled(id);
  if(!/^vkp?_\d+$/.test(id))throw httpError(403,'not_platform_account');
  const list=await pay.reconcileV3(id);return {ok:true,list,save:await store.getSave(id,c.key)};
});
route('POST', /^\/pikabu\/prepare-v3$/, async c => {
  const b=await c.json(),id=String(b.playerId||'');store.requireStrongAuth(id,c.key);paymentV3.requireEnabled(id);
  if(!pkb.configured()||c.key!==pkb.deriveKey(id))throw httpError(403,'not_platform_account');
  const save=await store.getSave(id,c.key);if(!save)throw httpError(409,'cloud_save_required');
  return {ok:true,developerPayload:paymentV3.payloadFor(id,b.productId,crypto.randomUUID())};
});
route('POST', /^\/pikabu\/reconcile-v3$/, async c => {
  const b=await c.json(),id=String(b.playerId||'');store.requireStrongAuth(id,c.key);paymentV3.requireEnabled(id);
  if(!pkb.configured()||c.key!==pkb.deriveKey(id))throw httpError(403,'not_platform_account');
  return paymentV3.creditPikabu(id,b.signedData);
});

/* --- VK Play: единый аккаунт. Ключ игрока выводится из uid платформы (одинаков на всех устройствах),
   поэтому прогресс и покупки следуют за аккаунтом, а не за устройством.
   Принадлежность uid подтверждается одноразовым токеном getAuthToken, который проверяет GAS (pay.verifyToken).
   Временный запасной режим VKPLAY_AUTH_MODE=trust отключает проверку — включать только если GAS недоступен. --- */
const AUTH_MODE = process.env.VKPLAY_AUTH_MODE || '';
store.setKeyDeriver(id => {
  if (ya.isId(id)) return ya.deriveKey(id);
  let m = /^vkp_(\d{1,20})$/.exec(String(id)); if (m) return pay.configured() ? pay.deriveKey(m[1]) : null;
  m = /^vk_(\d{1,20})$/.exec(String(id)); if (m) return vk.configured() ? vk.deriveKey(m[1]) : null;      // VK Games
  return null;
});
route('POST', /^\/auth\/vkplay$/, async c => {
  const b = await c.json(), uid = String(b.uid || '');
  if (!/^\d{1,20}$/.test(uid)) throw httpError(400, 'bad_uid');
  if (!pay.configured()) throw httpError(503, 'auth_not_configured');
  if (AUTH_MODE !== 'trust') {
    const v = await pay.verifyToken(uid, b.hash, clientIp(c.req));
    if (!v.ok) throw httpError(403, 'auth_not_verified', { reason: v.error });
  }
  store.assertNotBanned(vkPlayerId(uid));
  return { ok: true, playerId: vkPlayerId(uid), key: pay.deriveKey(uid), verified: AUTH_MODE !== 'trust' };
});

/* --- VK Games (vk.ru/games): единый аккаунт по подписи параметров запуска и платежи голосами (подробности в vk.js) ---
   Клиент присылает строку запуска (location.search); сервер проверяет подпись защищённым ключом игры и выдаёт ключ игрока. */
route('POST', /^\/auth\/vk$/, async c => {
  if (!vk.configured()) throw httpError(503, 'auth_not_configured');
  const b = await c.json();
  const v = vk.verifyLaunchParams(String(b.params || ''));
  if (!v.ok) throw httpError(403, 'auth_not_verified', { reason: v.reason });
  store.assertNotBanned(vk.playerIdOf(v.uid));
  return { ok: true, playerId: vk.playerIdOf(v.uid), key: vk.deriveKey(v.uid), platform: v.platform };
});
// Уведомления о платежах: POST application/x-www-form-urlencoded, ответ — JSON с кодом 200 (ошибки — в теле, см. vk.js).
route('POST', /^\/vk\/payments$/, async c => {
  if (!store.isReady()) return { error: { error_code: 2, error_msg: 'starting', critical: false } };      // VK повторит запрос
  return vk.onPayment(await c.raw(8 * 1024));
}, { open: true });

/* --- Пикабу Игры: единый аккаунт. Клиент присылает подписанные данные игрока (JWT), сервер проверяет подпись ключом игры
   и выдаёт ключ игрока, одинаковый на всех устройствах. Гостей (isAuthorized=false) не трогаем: у них прежняя привязка к устройству. --- */
route('POST', /^\/auth\/pikabu$/, async c => {
  if (!pkb.configured()) { console.warn('[pkb-auth] auth_not_configured'); throw httpError(503, 'auth_not_configured'); }
  const b = await c.json();
  const payload = pkb.verifySigned(String(b.signedData || ''));
  if (!payload) { console.warn('[pkb-auth] auth_not_verified'); throw httpError(403, 'auth_not_verified'); }
  const id = String(payload.id || '');
  if (!store.validPlayerId(id)) throw httpError(400, 'bad_player_id');
  store.assertNotBanned(id);
  if (!payload.isAuthorized) return { ok: true, guest: true, playerId: id };
  const key = pkb.deriveKey(id);
  await store.forceBindKey(id, key);
  console.info('[pkb-auth] verified');
  return { ok: true, playerId: id, key };
});

/* --- Yandex Games: separate signed authentication and receipt routes --- */
route('GET', /^\/yandex\/status$/, async () => ya.status());
route('POST', /^\/auth\/yandex$/, async c => {
  const b=await c.json(240*1024);
  const a=ya.auth(b.signature,b.uniqueID);
  await store.forceBindKey(a.playerId,a.key);
  return a;
});
route('POST', /^\/yandex\/prepare$/, async c => {
  const b=await c.json(4096);
  ya.assertKey(b.playerId,c.key);
  const state=await ya.status();
  if(!state.available) throw httpError(503,'yandex_not_configured');
  const s=await store.getSave(b.playerId,c.key);
  if(!s || s.data.v!==1) throw httpError(409,'save_required');
  const hero=ya.PRODUCTS[b.productId];
  if(typeof hero==='string' && (s.data.unlocked||[]).includes(hero)) throw httpError(409,'already_owned');
  return {ok:true,developerPayload:ya.payloadFor(b.playerId,b.productId)};
});
route('POST', /^\/yandex\/reconcile$/, async c => {
  const b=await c.json(240*1024);
  return ya.reconcile(b.playerId,c.key,b.signature);
});

/* --- облачные сохранения --- */
route('GET', /^\/saves\/([^/]+)$/, async c => {
  const id = dec(c.m[1]);
  const s = await store.getSave(id, c.key);
  if (!s) throw httpError(404, 'no_save');
  return { ok: true, rev: s.rev, score: s.score, updatedAt: s.updatedAt, data: s.data };
});
route('PUT', /^\/saves\/([^/]+)$/, async c => {
  const id = dec(c.m[1]);
  const b = await c.json(512 * 1024);
  const r = await store.putSave(id, c.key, b);
  return { ok: true, rev: r.rev, score: r.score };
});

/* --- кланы: списки --- */
route('GET', /^\/clans\/top$/, async c => ({ ok: true, list: store.topClans(Math.min(100, parseInt(c.u.searchParams.get('limit') || '100', 10) || 100)) }));
route('GET', /^\/clans\/mymembership$/, async c => {
  const id = c.u.searchParams.get('id');
  if (!id) throw httpError(400, 'id_required');
  store.assertNotBanned(id);
  const cid = store.memberOf.get(id);
  const clan = cid && store.clans.get(cid);
  if (!clan) return { ok: true, clanId: null };
  return { ok: true, clanId: clan.id, clanName: clan.name, role: store.roleOf(clan, id) };
});

/* --- кланы: создание и управление --- */
route('POST', /^\/clans\/([^/]+)\/create$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), player = playerOf(b);
  store.requireAuth(player.id, c.key);
  if(economyActions.pilot(player.id))throw httpError(409,'update_required');
  if (id === store.SHARED_CLAN) throw httpError(400, 'bad_clan_id');
  const existing = store.getClan(id);
  if (existing) {
    if (existing.members.some(m => m.id === player.id)) return { ok: true, existed: true, clan: store.publicClan(existing, player.id) };
    if (existing.members.length) throw httpError(409, 'clan_exists');
  }
  const name = validClanName(b.name);
  if (store.nameTaken(name, id)) throw httpError(409, 'name_taken');
  store.leaveOthers(player.id, id);
  const clan = existing || store.createClan(id, { name, emblem: b.emblem, desc: b.desc, icon: b.icon, recruit: b.recruit });
  clan.name = name;
  if (b.emblem && typeof b.emblem === 'object' && JSON.stringify(b.emblem).length <= 2048) clan.emblem = b.emblem;
  if (b.desc != null) clan.desc = store.cleanText(b.desc, 200, '');
  if (b.icon) clan.icon = store.cleanText(b.icon, 32, 'axes_red');
  if (['free', 'apply', 'closed'].indexOf(b.recruit) >= 0) clan.recruit = b.recruit;
  store.addMember(clan, player, 'leader');
  return { ok: true, created: true, clan: store.publicClan(clan, player.id) };
});
route('POST', /^\/clans\/([^/]+)\/rename$/, async c => {
  const id = dec(c.m[1]), b = await c.json();
  if (!String(b.name == null ? '' : b.name).trim()) return { ok: true, ignored: true };   // прежний клиент «распускал» клан пустым именем — теперь есть /disband
  const name = validClanName(b.name);
  let clan = store.getClan(id);
  if (!clan) {                                          // совместимость со старым клиентом: rename → join
    if (b.playerId) throw httpError(404, 'clan_not_found');
    if (store.nameTaken(name, id)) throw httpError(409, 'name_taken');
    clan = store.createClan(id, { name, emblem: b.emblem });
    return { ok: true, clan: store.publicClan(clan) };
  }
  if (clan.members.length) {
    if (!b.playerId) throw httpError(403, 'auth_required');
    store.requireStrongAuth(String(b.playerId), c.key);
    store.requireRole(clan, String(b.playerId), ['leader']);
  }
  if (name.toLowerCase() !== clan.name.toLowerCase() && store.nameTaken(name, id)) throw httpError(409, 'name_taken');
  clan.name = name;
  if (b.emblem && typeof b.emblem === 'object' && JSON.stringify(b.emblem).length <= 2048) clan.emblem = b.emblem;
  store.touchClan(clan.id); broadcast(clan, { kind: 'rename' });
  return { ok: true, clan: store.publicClan(clan, b.playerId) };
});
route('POST', /^\/clans\/([^/]+)\/join$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), player = playerOf(b);
  store.requireAuth(player.id, c.key);
  const clan = getClanOr404(id);
  if (clan.members.some(m => m.id === player.id)) { store.addMember(clan, player, null); return { ok: true, clan: store.publicClan(clan, player.id) }; }
  if (!clan.system) {
    if (clan.members.length && clan.recruit === 'closed') throw httpError(403, 'closed');
    if (clan.members.length && clan.recruit === 'apply') throw httpError(409, 'apply_required');
    if (clan.members.length >= store.clanMaxMembers(clan.lvl)) throw httpError(409, 'clan_full');
    store.leaveOthers(player.id, clan.id);
  }
  const role = clan.system ? 'member' : (clan.members.length === 0 ? 'leader' : 'member');   // роль решает сервер, а не клиент
  store.addMember(clan, player, role);
  broadcast(clan, { kind: 'join', playerName: player.name });
  return { ok: true, clan: store.publicClan(clan, player.id) };
});
route('POST', /^\/clans\/([^/]+)\/apply$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), player = playerOf(b);
  store.requireAuth(player.id, c.key);
  const clan = getClanOr404(id);
  if (clan.members.some(m => m.id === player.id)) return { ok: true, member: true };
  if (clan.recruit === 'closed') throw httpError(403, 'closed');
  if (clan.recruit === 'free') {                         // свободный клан: заявка не нужна — вступаем сразу
    if (clan.members.length >= store.clanMaxMembers(clan.lvl)) throw httpError(409, 'clan_full');
    store.leaveOthers(player.id, clan.id); store.addMember(clan, player, 'member'); broadcast(clan, { kind: 'join', playerName: player.name });
    return { ok: true, joined: true, clan: store.publicClan(clan, player.id) };
  }
  if (!clan.applicants.some(a => a.id === player.id)) {
    clan.applicants.push({ id: player.id, name: store.cleanText(player.name, 24, 'Игрок'), power: Math.max(0, Math.min(1e9, Math.round(+player.power || 0))), at: Date.now() });
    if (clan.applicants.length > 50) clan.applicants = clan.applicants.slice(-50);
    store.touchClan(clan.id);
  }
  return { ok: true };
});
/** Статус заявки игрока (для кнопки «Заявка отправлена»). Клан не создаёт. */
route('GET', /^\/clans\/([^/]+)\/appstatus$/, async c => {
  const clan = store.getClan(dec(c.m[1]));
  const id = c.u.searchParams.get('id');
  return { ok: true, pending: !!(clan && id && clan.applicants.some(a => a.id === id)) };
});
route('POST', /^\/clans\/([^/]+)\/approve$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), actor = String(b.playerId || '');
  const clan = getClanOr404(id);
  store.requireStrongAuth(actor, c.key); store.requireRole(clan, actor, ['leader', 'officer']);
  const idx = clan.applicants.findIndex(a => a.id === b.appId);
  if (idx >= 0) {
    if (clan.members.length >= store.clanMaxMembers(clan.lvl)) throw httpError(409, 'clan_full');
    const ap = clan.applicants[idx];
    store.leaveOthers(ap.id, clan.id);
    store.addMember(clan, ap, 'member');                 // addMember убирает игрока из заявок
    broadcast(clan, { kind: 'join', playerName: ap.name });
  }
  return { ok: true, clan: store.publicClan(clan, actor) };
});
route('POST', /^\/clans\/([^/]+)\/reject$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), actor = String(b.playerId || '');
  const clan = getClanOr404(id);
  store.requireStrongAuth(actor, c.key); store.requireRole(clan, actor, ['leader', 'officer']);
  clan.applicants = clan.applicants.filter(a => a.id !== b.appId);
  store.touchClan(clan.id);
  return { ok: true, clan: store.publicClan(clan, actor) };
});
route('POST', /^\/clans\/([^/]+)\/recruit$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), actor = String(b.playerId || '');
  const clan = getClanOr404(id);
  store.requireStrongAuth(actor, c.key); store.requireRole(clan, actor, ['leader', 'officer']);
  if (['free', 'apply', 'closed'].indexOf(b.recruit) < 0) throw httpError(400, 'bad_recruit');
  clan.recruit = b.recruit; if (b.recruit === 'closed') clan.applicants = [];
  store.touchClan(clan.id); broadcast(clan, { kind: 'recruit' });
  return { ok: true, clan: store.publicClan(clan, actor) };
});
route('POST', /^\/clans\/([^/]+)\/leave$/, async c => {
  const id = dec(c.m[1]), b = await c.json();
  const target = String(b.playerId || ''), actor = String(b.actorId || target);
  const clan = store.getClan(id);
  if (!clan) return { ok: true };                        // клана уже нет — выходить не откуда (идемпотентно)
  if (actor === target) { store.requireAuth(target, c.key); }
  else {                                                // исключение участника
    store.requireStrongAuth(actor, c.key);
    const ar = store.requireRole(clan, actor, ['leader', 'officer']);
    const tr = store.roleOf(clan, target);
    if (tr === 'leader') throw httpError(403, 'forbidden');
    if (ar === 'officer' && tr !== 'member') throw httpError(403, 'forbidden');
  }
  const r = store.removeMember(clan, target);
  if (!r.deleted) broadcast(clan, { kind: actor === target ? 'leave' : 'kick', playerName: r.was && r.was.name });
  else broadcastRaw(clan.id, { type: 'clan_disbanded', clanId: clan.id });
  return { ok: true };
});
route('POST', /^\/clans\/([^/]+)\/role$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), actor = String(b.actorId || b.playerId || '');
  const clan = getClanOr404(id);
  store.requireStrongAuth(actor, c.key); store.requireRole(clan, actor, ['leader']);
  const t = clan.members.find(m => m.id === b.targetId);
  if (!t || t.role === 'leader') throw httpError(400, 'bad_target');
  if (b.role !== 'officer' && b.role !== 'member') throw httpError(400, 'bad_role');
  t.role = b.role; store.touchClan(clan.id); broadcast(clan, { kind: 'role' });
  return { ok: true, clan: store.publicClan(clan, actor) };
});
route('POST', /^\/clans\/([^/]+)\/leader$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), actor = String(b.actorId || b.playerId || '');
  const clan = getClanOr404(id);
  store.requireStrongAuth(actor, c.key); store.requireRole(clan, actor, ['leader']);
  const t = clan.members.find(m => m.id === b.targetId);
  if (!t || t.id === actor) throw httpError(400, 'bad_target');
  t.role = 'leader'; clan.members.find(m => m.id === actor).role = 'officer';
  store.touchClan(clan.id); broadcast(clan, { kind: 'leader' });
  return { ok: true, clan: store.publicClan(clan, actor) };
});
route('POST', /^\/clans\/([^/]+)\/disband$/, async c => {
  const id = dec(c.m[1]), b = await c.json(), actor = String(b.playerId || '');
  const clan = store.getClan(id);
  if (!clan) return { ok: true };
  store.requireStrongAuth(actor, c.key); store.requireRole(clan, actor, ['leader']);
  broadcastRaw(clan.id, { type: 'clan_disbanded', clanId: clan.id });
  store.deleteClan(clan);
  return { ok: true };
});

/* --- кланы: состояние и игровые действия --- */
route('GET', /^\/clans\/([^/]+)$/, async c => {
  const clan = getClanOr404(dec(c.m[1]));
  const vid = c.u.searchParams.get('playerId');
  const a = vid ? store.authPlayer(vid, c.key) : null;
  return { ok: true, clan: store.publicClan(clan, a && a.ok ? vid : null) };
});
const bossEngine=require('./boss-engine');
const bossId = value => {if(typeof value!=='string'||!/^[a-f0-9-]{36}$/.test(value))throw httpError(400,'bad_session_id');return value;};
async function bossSave(pid,key) {const r=await store.getSave(pid,key);if(!r?.data)throw httpError(409,'cloud_save_required');antiCheat.inspect(r.data);return r;}
async function bossReceipt(id,pid) {
  const row=await eventDb.selectOne('boss_receipts',id,'data');
  if(row && row.data.playerId!==pid)throw httpError(403,'forbidden');
  return row?.data||null;
}
async function bossActive(pid) {return (await eventDb.selectOne('boss_active',pid,'data'))?.data||null;}
async function bossCommit(pid,sv,mode,id,session,result,clan) {
  const data=sv.data;
  if(JSON.stringify(data).length>400*1024)throw httpError(413,'save_too_large');
  return store.commitBoss({p_player:pid,p_rev:sv.rev,p_data:data,p_score:Math.max(sv.score||0,bossEngine.score(data)),p_mode:mode,p_id:id,p_session:session||null,p_result:result||null,p_clan:clan||null});
}
async function bossResponse(pid,key,receipt,clan) {
  const latest=await bossSave(pid,key);
  return {ok:true, reward:receipt.reward, result:receipt.result, receiptId:receipt.id, save:latest, clan:clan?store.publicClan(clan,pid):null};
}
route('POST', /^\/clans\/([^/]+)\/battle-start$/, async c=>{
  const b=await c.json(), pid=playerOf(b).id, id=bossId(b.sessionId);
  store.requireStrongAuth(pid,c.key);
  if(!eventDb.enabled)throw httpError(503,'boss_storage_unavailable');
  if(![2,bossEngine.MB.CLAN_PROTOCOL].includes(b.protocol))throw httpError(409,'update_required');
  const clan=getClanOr404(dec(c.m[1]));
  if(!clan.members.some(m=>m.id===pid))throw httpError(403,'not_member');
  const sv=await bossSave(pid,c.key), old=await bossActive(pid);
  if(old && old.expiresAt>Date.now() && old.week===store.mondayKey()) {
    if(old.clanId!==clan.id)throw httpError(409,'boss_active_other_clan');
    if(![2,bossEngine.MB.CLAN_PROTOCOL].includes(old.protocol)||(b.protocol===2&&old.protocol!==2))throw httpError(409,'update_required');
    return {ok:true, session:old, save:sv, resumed:true};
  }
  if(b.protocol!==bossEngine.MB.CLAN_PROTOCOL)throw httpError(409,'update_required');
  if(await bossReceipt(id,pid))throw httpError(409,'session_finished');
  if(clan.bossDefeatedThisWeek)throw httpError(409,'boss_defeated');
  if(Number(sv.data.clanLeaveCooldown)>Date.now())throw httpError(409,'clan_cooldown');
  const session=bossEngine.newSession(sv.data,clan,pid,crypto.randomUUID());
  bossEngine.start(sv.data,store.mondayKey());
  await bossCommit(pid,sv,'start',session.id,session,null,null);
  return {ok:true,session,save:await bossSave(pid,c.key)};
});
route('POST', /^\/clans\/([^/]+)\/battle$/, async c=>{
  const b=await c.json(),pid=playerOf(b).id;
  store.requireStrongAuth(pid,c.key);
  if(![2,bossEngine.MB.CLAN_PROTOCOL].includes(b.protocol)) {
    await auditCombat({mode:'clan',playerId:pid,clanId:dec(c.m[1]),claimed:Number.isFinite(b.dealt)?b.dealt:null,status:'rejected',reasons:['update_required']}).catch(()=>{});
    throw httpError(409,'update_required');
  }
  const id=bossId(b.sessionId), clanId=dec(c.m[1]);
  const prior=await bossReceipt(id,pid);
  if(prior) {if(prior.mode!=='clan_result'||prior.clanId!==clanId)throw httpError(400,'bad_session_id');return bossResponse(pid,c.key,prior,store.getClan(clanId));}
  const a=await bossActive(pid);
  if(!a||a.id!==id||a.clanId!==clanId)throw httpError(409,'session_missing');
  if(![2,bossEngine.MB.CLAN_PROTOCOL].includes(a.protocol)||(b.protocol===2&&a.protocol!==2))throw httpError(409,'update_required');
  let replay;
  try {replay=bossEngine.MB.clanReplay(a,b.actions,b.fled);}
  catch(e) {await auditCombat({mode:'clan',playerId:pid,clanId,txId:id,status:'rejected',reasons:[e.message]}).catch(()=>{});throw httpError(400,'invalid_battle_result');}
  const clan=store.getClan(clanId); if(clan)store.tickWeek(clan);
  const sv=await bossSave(pid,c.key);
  const valid=!!(clan&&clan.members.some(m=>m.id===pid)&&clan.bossWeek===a.week&&a.expiresAt>Date.now()&&!clan.bossDefeatedThisWeek);
  const next=valid?bossEngine.clone(clan):null;
  const dealt=valid?Math.min(replay.dealt,next.bossHp):0;
  const reward={dealt,sparks:Math.round(dealt/300),ore:0,gems:0,xp:CLAN_FIGHT_XP,cc:CLAN_FIGHT_CC,items:[],notes:[],win:false};
  if(next&&dealt>0) {
    const member=next.members.find(m=>m.id===pid);
    member.bossDmg=(member.bossDmg||0)+dealt;member.contrib=(member.contrib||0)+5;next.actPts=(next.actPts||0)+5;
    store.addClanExp(next,CLAN_FIGHT_EXP);next.bossHp-=dealt;
    if(next.bossHp<=0) {
      next.bossDefeatedThisWeek=true;reward.win=true;reward.gems=200;reward.ore=200;
      store.addClanExp(next,CLAN_KILL_EXP);next.bossKillSeq=(next.bossKillSeq||0)+1;
      next.bossRewards=(next.bossRewards||[]).concat({id:'kill_'+id,xp:CLAN_KILL_XP,cc:CLAN_KILL_CC,at:Date.now()}).slice(-8);
      next.bossHp=store.BOSS_MAX_HP;next.bossLvl=store.BOSS_LVL;
    }
  }
  if(next)next.updatedAt=Date.now();
  bossEngine.reward(sv.data,a.team,reward,a.seed);
  const result={mode:'clan_result',id,txId:id,playerId:pid,clanId,clanName:clan?.name,name:store.getPlayer(pid)?.name,ts:Date.now(),startedAt:a.startedAt,durationMs:Date.now()-a.startedAt,rounds:replay.rounds,heroes:replay.heroes,claimed:Number.isSafeInteger(b.dealt)?b.dealt:null,calculated:replay.dealt,accepted:dealt,bossHpBefore:clan?.bossHp,bossHpAfter:next?.bossHp??clan?.bossHp,reason:replay.result,result:replay.result,reward,status:'applied',reasons:valid?[]:['clan_or_week_changed']};
  if(Number.isSafeInteger(b.dealt)&&b.dealt!==replay.dealt)result.reasons.push('claimed_mismatch');
  await bossCommit(pid,sv,'finish',id,null,result,next);
  const updated=store.getClan(clanId);
  if(updated&&next)broadcast(updated,{kind:'battle',playerName:result.name,dealt,defeated:reward.win});
  return bossResponse(pid,c.key,result,updated);
});
route('POST', /^\/boss\/key$/, async c=>{
  const b=await c.json(),pid=playerOf(b).id,id=bossId(b.sessionId);
  store.requireStrongAuth(pid,c.key);
  if(![2,bossEngine.MB.CLAN_PROTOCOL].includes(b.protocol))throw httpError(409,'update_required');
  const old=await bossReceipt(id,pid);
  if(old){if(old.mode!=='key_purchase')throw httpError(400,'bad_session_id');return bossResponse(pid,c.key,old,null);}
  if(b.protocol!==bossEngine.MB.CLAN_PROTOCOL)throw httpError(409,'update_required');
  const sv=await bossSave(pid,c.key);bossEngine.buy(sv.data,store.mondayKey());
  const receipt={mode:'key_purchase',id,playerId:pid,ts:Date.now(),status:'applied'};
  await bossCommit(pid,sv,'buy',id,null,receipt,null);
  return bossResponse(pid,c.key,receipt,null);
});
route('POST', /^\/clans\/([^/]+)\/boss-claim$/, async c=>{
  const b=await c.json(),pid=playerOf(b).id,clanId=dec(c.m[1]);
  store.requireStrongAuth(pid,c.key);
  if(![2,bossEngine.MB.CLAN_PROTOCOL].includes(b.protocol)||typeof b.rewardId!=='string'||!/^kill_[a-f0-9-]{36}$/.test(b.rewardId))throw httpError(400,'bad_reward');
  const id='bonus_'+crypto.createHash('sha256').update(pid+'|'+clanId+'|'+b.rewardId).digest('hex');
  const prior=await bossReceipt(id,pid);if(prior)return bossResponse(pid,c.key,prior,store.getClan(clanId));
  const clan=getClanOr404(clanId), member=clan.members.find(m=>m.id===pid), r=(clan.bossRewards||[]).find(x=>x.id===b.rewardId);
  if(!member||!r||member.joinedAt>r.at)throw httpError(403,'not_eligible');
  const sv=await bossSave(pid,c.key),d=sv.data,k=b.hero;
  if(!Object.hasOwn(bossEngine.MB.HEROES,k)||!d.unlocked?.includes(k)||!d.heroes?.[k])throw httpError(400,'bad_hero');
  if(d.clanBossDone?.[r.id])throw httpError(409,'already_claimed');
  const coinsAlready=d.clanBossPending?.id===r.id&&d.clanBossPending.coinsGiven===true;
  d.ccoin=(d.ccoin||0)+(coinsAlready?0:CLAN_KILL_CC);bossEngine.MB.grantXp(d,[k],CLAN_KILL_XP);
  d.clanBossDone={...(d.clanBossDone||{}),[r.id]:true};if(d.clanBossPending?.id===r.id)d.clanBossPending=null;
  bossEngine.bump(d);
  const receipt={mode:'clan_bonus',id,playerId:pid,clanId,ts:Date.now(),status:'applied',reward:{xp:CLAN_KILL_XP,cc:CLAN_KILL_CC,hero:k}};
  await bossCommit(pid,sv,'claim',id,null,receipt,null);
  return bossResponse(pid,c.key,receipt,clan);
});
route('POST', /^\/boss\/recover$/, async c=>{
  const b=await c.json(),pid=playerOf(b).id;
  store.requireStrongAuth(pid,c.key);
  const a=await bossActive(pid);
  const receipt=b.sessionId?await bossReceipt(bossId(b.sessionId),pid):null;
  return {ok:true,session:a&&a.expiresAt>Date.now()?a:null,receipt:receipt?{id:receipt.id,reward:receipt.reward,result:receipt.result}:null,save:await bossSave(pid,c.key)};
});
// Pilot accounts only: no production player can opt in by modifying a client.
route('POST', /^\/economy\/action$/, async c => {
  const b=await c.json(),pid=playerOf(b).id;
  store.requireStrongAuth(pid,c.key);
  if(!economyActions.pilot(pid))throw httpError(409,'economy_pilot_disabled');
  if(!eventDb.enabled)throw httpError(503,'economy_storage_unavailable');
  const id=economy.receiptId(pid,b.txId),action=b.action;
  if(!action||typeof action!=='object'||Array.isArray(action))throw httpError(400,'bad_action');
  const fingerprint=crypto.createHash('sha256').update(JSON.stringify(action)).digest('hex');
  const prior=(await eventDb.selectOne('economy_receipts',id,'data'))?.data;
  if(prior){if(prior.playerId!==pid||prior.fingerprint!==fingerprint)throw httpError(409,'tx_mismatch');return {...await bossResponse(pid,c.key,prior,prior.clanId?store.getClan(prior.clanId):null),duplicate:true};}
  const sv=await bossSave(pid,c.key);
  if(b.baseRev!==sv.rev)throw httpError(409,'stale',{rev:sv.rev});
  const cid=store.memberOf.get(pid),clan=cid?getClanOr404(cid):null;
  let createClan=null;
  if(action.kind==='clan_create'){
    if(cid||!store.validClanId(action.clanId)||action.clanId===store.SHARED_CLAN||store.getClan(action.clanId))throw httpError(409,'clan_create_unavailable');
    const name=validClanName(action.name);if(store.nameTaken(name,action.clanId))throw httpError(409,'name_taken');
    createClan=store.draftClan(action.clanId,{name,desc:action.desc,icon:action.icon,emblem:action.emblem,recruit:action.recruit});
    createClan.members.push({id:pid,name:store.cleanText(sv.data.name,24,'Игрок'),role:'leader',contrib:0,bossDmg:0,power:antiCheat.profile(sv.data,null).power,joinedAt:Date.now()});
  }
  const opts={clan,createClan,playerId:pid,giftEnabled:String(process.env.ECONOMY_PILOT_GIFT_IDS||'').split(',').includes(pid),adsEnabled:String(process.env.ECONOMY_PILOT_AD_IDS||'').split(',').includes(pid)};
  const prepared=economyActions.action(sv.data,action,opts);
  antiCheat.inspect(prepared.data);
  if(JSON.stringify(prepared.data).length>400*1024)throw httpError(413,'save_too_large');
  const receipt={id,playerId:pid,fingerprint,kind:action.kind,clanId:prepared.clan?.id||null,index:action.kind==='clan_chest'?action.index:null,ts:Date.now(),reward:prepared.reward};
  await store.commitBoss({p_player:pid,p_rev:sv.rev,p_data:prepared.data,p_score:Math.max(sv.score,bossEngine.score(prepared.data)),p_id:id,p_result:receipt,p_clan:prepared.clan},'mb_economy_action');
  return bossResponse(pid,c.key,receipt,prepared.clan?store.getClan(prepared.clan.id):null);
});
// New clients opt into the transactional protocol. No changes to legacy
// donations until every published platform supports v2.
route('POST', /^\/clans\/([^/]+)\/donate-v2$/, async c => {
  const b=await c.json(), pid=playerOf(b).id, cid=dec(c.m[1]);
  store.requireStrongAuth(pid,c.key);
  if(!eventDb.enabled)throw httpError(503,'economy_storage_unavailable');
  const id=economy.receiptId(pid,b.txId), count=economy.donationCount(b.count);
  const old=(await eventDb.selectOne('economy_receipts',id,'data'))?.data;
  if(old){
    if(old.playerId!==pid||old.clanId!==cid||old.count!==count)throw httpError(409,'tx_mismatch');
    return {...await bossResponse(pid,c.key,old,store.getClan(cid)),duplicate:true};
  }
  const clan=getClanOr404(cid),sv=await bossSave(pid,c.key);
  if(Number(b.baseRev)!==sv.rev)throw httpError(409,'stale',{rev:sv.rev});
  const prepared=economy.prepareDonation(sv.data,clan,pid,count,store.addClanExp);
  const receipt={id,playerId:pid,clanId:cid,count,ts:Date.now(),reward:prepared.reward};
  await store.commitBoss({p_player:pid,p_rev:sv.rev,p_data:prepared.data,p_score:sv.score,p_id:id,p_result:receipt,p_clan:prepared.clan},'mb_economy_donate');
  const committed=store.getClan(cid);
  broadcast(committed,{kind:'donate',playerName:committed.members.find(m=>m.id===pid)?.name,count});
  return bossResponse(pid,c.key,receipt,committed);
});
route('POST', /^\/clans\/([^/]+)\/donate$/, async c => {
  const clan = getClanOr404(dec(c.m[1]));
  const b = await c.json(), player = playerOf(b);
  store.requireAuth(player.id, c.key);
  if (economyActions.pilot(player.id)||process.env.ECONOMY_REQUIRE_V2 === '1') throw httpError(409,'update_required');
  if (b.txId && !store.markTx('donate_' + player.id + ':' + String(b.txId).slice(0, 80))) return { ok: true, duplicate: true, clan: store.publicClan(clan, player.id) };
  const count = Math.max(1, Math.min(50, Math.floor(+b.count || 1)));
  const member = memberForAction(clan, player);
  member.contrib = (member.contrib || 0) + 10 * count; clan.actPts = (clan.actPts || 0) + 10 * count;
  store.addClanExp(clan, 25 * count);
  store.touchClan(clan.id); broadcast(clan, { kind: 'donate', playerName: member.name, count });
  console.log('[economy-observe]',JSON.stringify({source:'legacy_donation',playerId:player.id,clanId:clan.id,count}));
  return { ok: true, clan: store.publicClan(clan, player.id) };
});
route('POST', /^\/clans\/([^/]+)\/build$/, async c => {
  const clan = getClanOr404(dec(c.m[1]));
  const b = await c.json(), player = playerOf(b), key = String(b.buildKey || '');
  store.requireAuth(player.id, c.key);
  if (!bossEngine.MB.CLAN_BUILDINGS.some(x=>x.key===key)) throw httpError(400, 'bad_build');
  if (b.txId && !store.markTx('build_' + player.id + ':' + String(b.txId).slice(0, 80))) return { ok: true, duplicate: true, clan: store.publicClan(clan, player.id) };
  const member=clan.members.find(m=>m.id===player.id);
  if(!member || member.role!=='leader') throw httpError(403,'not_leader');
  if ((clan.pts || 0) < 1) throw httpError(400, 'no_points', { clan: store.publicClan(clan, player.id) });
  const cur = clan.builds[key] || 0;
  if (cur >= 20) throw httpError(400, 'max_level', { clan: store.publicClan(clan, player.id) });
  clan.builds[key] = cur + 1; clan.pts -= 1;
  store.touchClan(clan.id); broadcast(clan, { kind: 'build', buildKey: key });
  return { ok: true, clan: store.publicClan(clan, player.id) };
});
route('POST', /^\/clans\/([^/]+)\/chest$/, async c => {
  const clan = getClanOr404(dec(c.m[1]));
  const b = await c.json(), player = playerOf(b), idx = Math.floor(+b.chestIdx);
  store.requireAuth(player.id, c.key);
  if(economyActions.pilot(player.id))throw httpError(409,'update_required');
  if (!(idx >= 0 && idx < CHEST_PTS.length)) throw httpError(400, 'bad_chest');
  memberForAction(clan, player);
  if ((clan.actPts || 0) < CHEST_PTS[idx]) throw httpError(400, 'not_enough_points', { clan: store.publicClan(clan, player.id) });
  const k = player.id + '_' + idx;
  // 409, а не ok:true — клиент выдаёт награду на любой успешный ответ, повторный клейм не должен её давать
  if (clan.actClaimed[k]) throw httpError(409, 'already_claimed', { clan: store.publicClan(clan, player.id) });
  clan.actClaimed[k] = Date.now();
  store.touchClan(clan.id);
  return { ok: true, clan: store.publicClan(clan, player.id) };
});

/* ---------- Диспетчер ---------- */
let clanQueue=Promise.resolve();
async function serializedClan(fn) {const previous=clanQueue;let release;clanQueue=new Promise(r=>release=r);await previous;try{return await fn();}finally{release();}}
async function handle(req, res) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  const u = parseUrl(req);
  const pathname = u.pathname.replace(/\/+$/, '') || '/';
  try {
    if (pathname !== '/vk/payments' && rateLimited(clientIp(req), req.method !== 'GET')) throw httpError(429, 'too_many_requests');   // уведомления VK подписаны и приходят с адресов VK — не ограничиваем
    const key = req.headers['x-player-key'] ? String(req.headers['x-player-key']).slice(0, 128) : '';
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.re);
      if (!m) continue;
      if (!r.opts.open && !store.isReady()) return send(res, 503, { ok: false, error: 'starting', retryAfter: 5 }, { 'Retry-After': '5' });
      let cached = null;
      const ctx = { req, res, u, m, key, json: (limit) => cached || (cached = readJson(req, limit || 64 * 1024)), raw: (limit) => readRaw(req, limit || 16 * 1024) };
      const gated=/^\/(clans|boss|players|rating|auth|economy)(\/|$)/.test(pathname);
      // Read request before acquiring the shared clan lock.
      if(gated&&req.method==='POST') await ctx.json(pathname==='/economy/action'?512*1024:undefined);
      return send(res,200,await (gated?serializedClan(()=>r.fn(ctx)):r.fn(ctx)));
    }
    throw httpError(404, 'not_found');
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[error]', req.method, pathname, e);
    if (status === 403 && /^(bad_key|auth_required)$/.test(e.code || '')) console.warn('[403]', e.code, req.method, pathname, 'ip=' + clientIp(req), 'keyLen=' + (req.headers['x-player-key'] ? String(req.headers['x-player-key']).length : 0));
    if (!res.headersSent) send(res, status, Object.assign({ ok: false, error: (status >= 500 && status !== 503) ? 'server_error' : (e.code || e.message) }, e.extra || {}));
  }
}

const server = http.createServer((req, res) => { handle(req, res); });
server.on('upgrade', (req, socket) => {
  const u = parseUrl(req);
  if (u.pathname === '/ws' || u.pathname === '/ws/') acceptWs(req, socket); else socket.destroy();
});
// keep-alive дольше таймаута прокси Render (иначе редкие 502 на повторных запросах)
server.keepAliveTimeout = 65000; server.headersTimeout = 66000;

/* Пустые «заготовки» кланов (старый клиент: rename → join, а join не дошёл) — удаляем через час */
setInterval(() => {
  const limit = Date.now() - 3600000;
  for (const c of [...store.clans.values()]) if (!c.system && c.members.length === 0 && (c.updatedAt || 0) < limit) store.deleteClan(c);
}, 10 * 60000).unref();

server.listen(PORT, () => {
  console.log('[magic-battle-server] listening on :' + PORT);
  if (!process.env.SUPABASE_URL || !(process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)) console.warn('[warn] SUPABASE_URL/SUPABASE_KEY не заданы — данные пишутся в локальный файл и ПРОПАДУТ при деплое на Render.');
  if (!ANALYTICS_KEY) console.warn('[warn] ANALYTICS_KEY не задан — GET /analytics открыт всем.');
  store.start().then(() => pay.load()).catch(e => console.error('[start]', e));
});

let stopping = false;
async function stop(sig) {
  if (stopping) return; stopping = true;
  console.log('[' + sig + '] flushing…');
  try { await store.shutdown(8000); } catch (e) { console.error(e); }
  process.exit(0);
}
['SIGTERM', 'SIGINT'].forEach(s => process.on(s, () => stop(s)));
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));

