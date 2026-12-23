/**
 * Хранилище: состояние в памяти + надёжная запись в Supabase (или в файл, если Supabase не настроен).
 *
 * Принципы:
 *  1. Сервер НЕ принимает запросы, пока данные не загружены (ready=false → 503). Раньше загрузка шла в фоне:
 *     запрос, пришедший в первые секунды, создавал «пустой» клан и затирал настоящий в базе.
 *  2. Запись — write-behind: изменённые записи копятся в dirty-наборах и сбрасываются пачкой раз в ~1.5 с.
 *     При сбое остаются в dirty и повторяются с нарастающей паузой; при SIGTERM — финальный сброс.
 *     (Раньше при каждом сохранении перезаписывались ВСЕ кланы.)
 *  3. Облачные сохранения пишутся «сквозным» способом: клиент получает ok только после записи в БД.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sb = require('./supabase');
const antiCheat = require('./anti-cheat');

/* ---------- Константы (совпадают с клиентом: core.js) ---------- */
const SHARED_CLAN = 'global_astoria_clan';
const BOSS_MAX_HP = 5000000;
const BOSS_LVL = 10;
const CLAN_ID_RE = /^[A-Za-z0-9_\-]{1,48}$/;
const PLAYER_ID_RE = /^[A-Za-z0-9_.:\-@]{2,64}$/;
const BANNED_ID_RE = /^(bot_|npc_|test_|fake_|dummy_)/i;
const BANNED_NAME_RE = /^(bot|npc|test|admin|null|undefined|guest|гость)$/i;
const CLAN_NAME_RE = /^[A-Za-zА-Яа-яЁё +\-]+$/;
const MAX_CLANS = +process.env.MAX_CLANS || 5000;
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 200000;
const SNAPSHOT_MEMBERS = 50;
const MAX_SAVE_BYTES = 400 * 1024;
const clanMaxMembers = lvl => Math.max(10, 10 + (lvl - 1)) + (lvl >= 10 ? 1 : 0);   // MB.clanMaxMembers

/* ---------- Данные ---------- */
let bannedPlayers = new Set();
const isBanned = id => bannedPlayers.has(String(id));
function assertNotBanned(id) { if (isBanned(id)) throw httpError(403, 'account_banned'); }
async function refreshBans() { const rows = await backend.selectAll('player_bans','id'); bannedPlayers = new Set(rows.map(r=>String(r.id))); }
const players = new Map();      // id -> профиль (+ keyHash, named)
const clans = new Map();        // id -> клан
const memberOf = new Map();     // playerId -> clanId (кроме общего системного клана)
const saveMeta = new Map();     // playerId -> { keyHash, score, rev, updatedAt }
const authFails = new Map();    // playerId -> { count, lastAt, code } — отказы 403 (для панели поддержки)
const txSeen = new Map();       // txId -> ts (антидубль наград; в памяти)

const dirty = { players: new Set(), clans: new Set(), deletedClans: new Set() };
let ready = false;
let savesEnabled = true;
let loadError = null;
let flushTimer = null, flushing = false, retryDelay = 0, bossCommitBusy = false;
const stat = { loadedAt: 0, flushes: 0, lastFlushAt: 0, lastFlushError: null, backend: sb.enabled ? 'supabase' : 'file' };

/* ---------- Утилиты ---------- */
function cleanText(raw, max, fallback) {
  let s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f<>&"'`]/g, '').replace(/\s+/g, ' ').trim();
  s = s.slice(0, max || 24);
  return s || (fallback || '');
}
const clampInt = (v, min, max, dflt) => { const n = Math.round(+v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };
const hashKey = key => crypto.createHash('sha256').update(String(key)).digest('hex');
function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); } catch (e) { return false; }
}
function mondayKey(d) {
  const x = new Date(d || Date.now());
  const day = x.getUTCDay();
  x.setUTCDate(x.getUTCDate() + (day === 0 ? -6 : 1 - day));
  x.setUTCHours(0, 0, 0, 0);
  return x.toISOString().slice(0, 10);
}
const validClanId = id => typeof id === 'string' && CLAN_ID_RE.test(id);
const validPlayerId = id => typeof id === 'string' && PLAYER_ID_RE.test(id) && !BANNED_ID_RE.test(id);
function noteAuthFail(id, code) {
  if (!id) return;
  const f = authFails.get(String(id)) || { count: 0, firstAt: Date.now() };
  f.count++; f.lastAt = Date.now(); f.code = code;
  authFails.set(String(id), f);
  if (authFails.size > 500) authFails.delete(authFails.keys().next().value);
}
function httpError(status, code, extra) { const e = new Error(code); e.status = status; e.code = code; e.extra = extra || null; return e; }

/* ---------- Файловый бэкенд (локальная разработка / тесты, когда Supabase не настроен) ---------- */
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'store.json');
let fileDb = null;
function fileLoad() {
  if (fileDb) return fileDb;
  try { fileDb = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { fileDb = {}; }
  ['profiles', 'clans', 'saves', 'clan_meta', 'orders', 'player_bans'].forEach(t => { fileDb[t] = fileDb[t] || {}; });
  return fileDb;
}
function fileSave() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(fileDb), 'utf8');
  fs.renameSync(tmp, FILE);
}
const backend = sb.enabled ? sb : {
  async upsert(table, rows) { const db = fileLoad(); rows.forEach(r => { db[table][r.id] = Object.assign({}, db[table][r.id] || {}, r); }); fileSave(); },
  async selectAll(table, cols) {
    const db = fileLoad(); const want = cols && cols !== '*' ? cols.split(',').map(s => s.trim()) : null;
    return Object.values(db[table]).map(r => { if (!want) return r; const o = {}; want.forEach(k => { o[k] = r[k]; }); return o; });
  },
  async selectOne(table, id, cols) { const r = fileLoad()[table][id]; if (!r) return null; if (!cols || cols === '*') return r; const o = {}; cols.split(',').forEach(k => { o[k.trim()] = r[k.trim()]; }); return o; },
  async remove(table, id) { const db = fileLoad(); delete db[table][id]; fileSave(); }
};

/* ---------- Нормализация записей (в т.ч. устаревших из прежней версии) ---------- */
function newClan(id, name) {
  return {
    id, name: name || id, emblem: null, desc: '', icon: 'axes_red',
    recruit: 'free', lvl: 1, exp: 0, pts: 0,
    bossHp: BOSS_MAX_HP, bossLvl: BOSS_LVL, bossWeek: mondayKey(), bossDefeatedThisWeek: false,
    actPts: 0, actClaimed: {}, builds: {}, members: [], applicants: [],
    bossRewards: [], bossKillSeq: 0, mvpPending: null,
    system: id === SHARED_CLAN, createdAt: Date.now(), updatedAt: Date.now()
  };
}
function normalizeClan(raw) {
  if (!raw || !raw.id) return null;
  const c = Object.assign(newClan(raw.id, raw.name), raw);
  c.members = (Array.isArray(c.members) ? c.members : []).filter(m => m && m.id).map(m => ({
    id: String(m.id), name: cleanText(m.name, 24, 'Игрок'), role: ['leader', 'officer', 'member'].indexOf(m.role) >= 0 ? m.role : 'member',
    contrib: +m.contrib || 0, bossDmg: +m.bossDmg || 0, power: +m.power || 0, joinedAt: m.joinedAt || 0
  }));
  c.applicants = Array.isArray(c.applicants) ? c.applicants.filter(a => a && a.id).slice(-50) : [];
  c.actClaimed = c.actClaimed && typeof c.actClaimed === 'object' ? c.actClaimed : {};
  c.builds = c.builds && typeof c.builds === 'object' ? c.builds : {};
  c.system = c.id === SHARED_CLAN;
  c.name = cleanText(c.name, 20, c.id);
  return c;
}
function reindexMembers() {
  memberOf.clear();
  for (const c of clans.values()) if (!c.system) c.members.forEach(m => { if (!memberOf.has(m.id)) memberOf.set(m.id, c.id); });
}

/* One-time approved clan rollback, guarded by the investigated snapshot.
 * Do not change saves, members, boss, activity, or payment data. */
function restoreInvestigatedClan(c) {
  if (!c || c.id !== 'clan_mx0qfhg4_exi3' || c.lvl !== 20 || ![13700, 1600].includes(c.exp) || c.pts !== 0) return false;
  const b = c.builds || {};
  if (Object.keys(b).length !== 4 || b.bank !== 7 || b.forge !== 4 || b.barracks !== 1 || b.infirmary !== 7) return false;
  if (!Array.isArray(c.members) || c.members.length !== 5 || c.members.map(m => m.contrib || 0).sort((a,b) => a-b).join(',') !== '0,25,40,155,170') return false;
  Object.assign(c, { lvl: 4, exp: 315, pts: 0, builds: { infirmary: 3 } });
  return true;
}

/* ---------- Загрузка ---------- */
async function init() {
  const t0 = Date.now();
  await refreshBans();
  const prof = await backend.selectAll('profiles', 'id,data');
  const cl = await backend.selectAll('clans', 'id,data');
  let meta = [];
  try { meta = await backend.selectAll('clan_meta', 'id,name,emblem'); } catch (e) { /* таблицы может не быть — не критично */ }
  let saves = [];
  try { saves = await backend.selectAll('saves', 'id,key_hash,score,rev,updated_at'); savesEnabled = true; }
  catch (e) {
    // таблицы saves ещё нет (не выполнен schema.sql): рейтинг и кланы работают, облачные сохранения отвечают 503 с понятной причиной
    if (/HTTP 404|PGRST205|does not exist/.test(e.message)) { savesEnabled = false; console.warn('[store] таблица saves недоступна — облачные сохранения отключены. Выполните schema.sql в Supabase. (' + e.message.slice(0, 120) + ')'); }
    else throw e;
  }

  players.clear(); clans.clear(); saveMeta.clear();
  // Строки, записанные прежней версией сервера (data = {name, power, level, avatar, unlocked, heroLevels, verified, ts}):
  // приводим к текущему формату, чтобы существующие игроки не пропали из рейтинга и их имена прошли очистку от HTML.
  prof.forEach(r => {
    if (!r || !r.id || !r.data) return;
    const d = r.data, nm = cleanText(d.name, 24, '');
    players.set(r.id, Object.assign({}, d, {
      id: r.id, name: nm || 'Игрок', named: !!nm, power: clampInt(d.power, 0, 1e9, 0), level: clampInt(d.level, 1, 1e6, 1),
      avatar: cleanText(d.avatar, 32, 'viking'), unlocked: Array.isArray(d.unlocked) ? d.unlocked : ['viking'], heroLevels: d.heroLevels && typeof d.heroLevels === 'object' ? d.heroLevels : {},
      createdAt: d.createdAt || null,        // у старых записей даты первого визита нет
      updatedAt: d.updatedAt || d.ts || Date.now()
    }));
  });
  const restored = [];
  cl.forEach(r => {
    const c = normalizeClan(Object.assign({}, r.data || {}, { id: r.id }));
    if (!c) return;
    if (restoreInvestigatedClan(c)) restored.push(c.id);
    clans.set(c.id, c);
  });
  meta.forEach(m => {   // миграция: название/герб из clan_meta, если в самом клане их нет
    const c = clans.get(m.id); if (!c) return;
    if (m.name && (!c.name || c.name === c.id || /^clan_/.test(c.name))) c.name = cleanText(m.name, 20, c.name);
    if (m.emblem && !c.emblem) c.emblem = m.emblem;
  });
  saves.forEach(r => saveMeta.set(r.id, { keyHash: r.key_hash, score: r.score || 0, rev: r.rev || 1, updatedAt: Date.parse(r.updated_at) || 0 }));
  if (!clans.has(SHARED_CLAN)) clans.set(SHARED_CLAN, newClan(SHARED_CLAN, 'Astoria'));
  reindexMembers();
  ready = true; loadError = null; stat.loadedAt = Date.now();
  // Persist the repaired live snapshot; retry through the ordinary dirty-write path.
  // A second flush after the old Render instance drains prevents a stale shutdown write.
  for (const id of restored) {
    touchClan(id);
    setTimeout(() => { if (clans.has(id)) touchClan(id); }, 60000).unref();
    console.log('[store] applied approved clan progression rollback');
  }
  console.log('[store] loaded (' + stat.backend + '): players=' + players.size + ' clans=' + clans.size + ' saves=' + saveMeta.size + ' in ' + (Date.now() - t0) + 'ms');
}
/** Загрузка с повторами: пока не удалась — сервер отвечает 503, а не работает с пустыми данными. */
async function start() {
  for (let attempt = 1; ; attempt++) {
    try { await init(); setInterval(()=>refreshBans().catch(e=>console.error('[bans] refresh failed',e.message)), 30000).unref(); return; } catch (e) {
      loadError = e.message;
      console.error('[store] load failed (attempt ' + attempt + '): ' + e.message);
      await new Promise(r => setTimeout(r, Math.min(30000, 2000 * attempt)));
    }
  }
}

/* ---------- Запись (write-behind) ---------- */
function schedule(delay) {
  if (flushTimer || !ready) return;
  flushTimer = setTimeout(() => { flushTimer = null; flush(); }, delay == null ? 1500 : delay);
}
const touchPlayer = id => { dirty.players.add(id); schedule(); };
const touchClan = id => { const c = clans.get(id); if (c) c.updatedAt = Date.now(); dirty.clans.add(id); schedule(); };

async function flush() {
  if (flushing || !ready || bossCommitBusy) return;
  flushing = true;
  const pl = [...dirty.players], cl = [...dirty.clans], del = [...dirty.deletedClans];
  dirty.players.clear(); dirty.clans.clear(); dirty.deletedClans.clear();
  let failed = false;
  try {
    if (pl.length) {
      const rows = pl.map(id => players.get(id)).filter(Boolean).map(p => ({ id: p.id, data: p, updated_at: new Date(p.updatedAt || Date.now()).toISOString() }));
      try { await backend.upsert('profiles', rows); } catch (e) { pl.forEach(id => dirty.players.add(id)); failed = e; }
    }
    if (cl.length) {
      const rows = cl.map(id => clans.get(id)).filter(Boolean).map(c => ({ id: c.id, data: c, updated_at: new Date(c.updatedAt || Date.now()).toISOString() }));
      try { await backend.upsert('clans', rows); } catch (e) { cl.forEach(id => dirty.clans.add(id)); failed = e; }
    }
    for (const id of del) {
      try { await backend.remove('clans', id); try { await backend.remove('clan_meta', id); } catch (e) { /* */ } } catch (e) { dirty.deletedClans.add(id); failed = e; }
    }
  } finally { flushing = false; }
  if (failed) {
    stat.lastFlushError = failed.message || String(failed);
    retryDelay = Math.min(60000, retryDelay ? retryDelay * 2 : 3000);
    console.error('[store] flush failed, retry in ' + retryDelay + 'ms: ' + stat.lastFlushError);
    schedule(retryDelay);
  } else {
    retryDelay = 0; stat.flushes++; stat.lastFlushAt = Date.now(); stat.lastFlushError = null;
    if (dirty.players.size || dirty.clans.size || dirty.deletedClans.size) schedule();
  }
}
/** Финальный сброс при остановке контейнера (Render шлёт SIGTERM при деплое/перезапуске). */
async function shutdown(timeoutMs) {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  await Promise.race([
    (async () => { for (let i = 0; i < 3 && (dirty.players.size || dirty.clans.size || dirty.deletedClans.size); i++) await flush(); })(),
    new Promise(r => setTimeout(r, timeoutMs || 8000))
  ]);
}

/* ---------- Игроки и авторизация ---------- */
/** Идентификация по секретному ключу клиента (TOFU: ключ закрепляется за id при первом обращении).
 *  Без этого любой, кто видит id в рейтинге, мог бы писать от чужого имени (кик из клана, подмена рейтинга). */
/** Платформенные аккаунты (vkp_<uid>): ключ не случайный, а выводится сервером из секрета и uid — он одинаков на всех устройствах.
 *  Для них единственный правильный ключ известен серверу, поэтому «старая» привязка случайного ключа (из времён до входа через VK Play) не мешает. */
let keyDeriver = null;
function setKeyDeriver(fn) { keyDeriver = typeof fn === 'function' ? fn : null; }
function derivedHash(playerId) { const k = keyDeriver && keyDeriver(playerId); return k ? hashKey(k) : null; }
function authPlayer(playerId, key) {
  if (isBanned(playerId)) return {ok:false,status:403,code:'account_banned'};
  if (!validPlayerId(playerId)) return { ok: false, status: 400, code: 'bad_player_id' };
  const dh = derivedHash(playerId);
  if (/^ya_/i.test(playerId) && !dh) return {ok:false,status:403,code:'auth_required'};
  if (dh) {
    const h0 = key ? hashKey(key) : null;
    if (!h0) return { ok: false, status: 403, code: 'auth_required' };
    return sameHash(dh, h0) ? { ok: true, bound: false, bindHash: dh } : { ok: false, status: 403, code: 'bad_key' };
  }
  const p = players.get(playerId);
  const bound = p && p.keyHash;
  const h = key ? hashKey(key) : null;
  if (bound) {
    if (!h) return { ok: false, status: 403, code: 'auth_required' };
    return sameHash(bound, h) ? { ok: true, bound: true } : { ok: false, status: 403, code: 'bad_key' };
  }
  return { ok: true, bound: false, bindHash: h };
}
function requireAuth(playerId, key) {
  const a = authPlayer(playerId, key);
  if (!a.ok) { if (a.status === 403) noteAuthFail(playerId, a.code); throw httpError(a.status, a.code); }
  if (!a.bound && a.bindHash) {            // привязываем ключ к id (создаём «скрытую» запись, пока не пришёл профиль)
    let p = players.get(playerId);
    if (!p) {
      if (players.size >= MAX_PLAYERS) throw httpError(429, 'player_limit');
      p = { id: playerId, name: 'Игрок', power: 0, level: 1, avatar: 'viking', unlocked: ['viking'], heroLevels: {}, verified: false, named: false, createdAt: Date.now(), updatedAt: Date.now() };
      players.set(playerId, p);
    }
    p.keyHash = a.bindHash; touchPlayer(playerId);
  }
  return a;
}
/** Привилегированные действия: ключ обязателен (нельзя действовать «без ключа» за привязанного игрока и за непривязанного). */
function requireStrongAuth(playerId, key) {
  const a = requireAuth(playerId, key);
  if (!key) throw httpError(403, 'auth_required');
  return a;
}

function upsertPlayer(p) {
  if(p) assertNotBanned(p.id);
  if (!p || !validPlayerId(String(p.id || ''))) return null;
  const id = String(p.id);
  let prev = players.get(id);
  if (!prev && players.size >= MAX_PLAYERS) throw httpError(429, 'player_limit');
  prev = prev || {};
  let name = cleanText(p.name, 24, '');
  if (!name || BANNED_NAME_RE.test(name)) name = prev.name && prev.named ? prev.name : 'Игрок';
  const heroLevels = {};
  const src = p.heroLevels && typeof p.heroLevels === 'object' ? p.heroLevels : (prev.heroLevels || {});
  Object.keys(src).slice(0, 24).forEach(k => { const v = Math.floor(+src[k]); const kk = cleanText(k, 24, ''); if (kk && v >= 1 && v <= 999) heroLevels[kk] = v; });
  const row = {
    id, name,
    power: clampInt(p.power != null ? p.power : prev.power, 0, 1e9, prev.power || 0),
    level: clampInt(p.level != null ? p.level : prev.level, 1, 1e6, prev.level || 1),
    avatar: cleanText(p.avatar, 32, prev.avatar || 'viking'),
    unlocked: Array.isArray(p.unlocked) ? p.unlocked.slice(0, 24).map(x => cleanText(x, 24, '')).filter(Boolean) : (prev.unlocked || ['viking']),
    heroLevels,
    verified: p.verified === true || prev.verified === true,
    named: true,
    keyHash: prev.keyHash,
    createdAt: prev.createdAt !== undefined ? prev.createdAt : Date.now(),   // новый игрок — фиксируем первый визит; старые остаются null
    updatedAt: Date.now()
  };
  players.set(id, row);
  touchPlayer(id);
  // обновляем строку игрока в его клане (имя/сила в списке участников)
  const cid = memberOf.get(id);
  const c = cid && clans.get(cid);
  const m = c && c.members.find(x => x.id === id);
  if (m) { m.name = row.name; m.power = row.power; touchClan(c.id); }
  return row;
}
const publicProfile = p => p && { id: p.id, name: p.name, power: p.power, level: p.level, avatar: p.avatar || 'viking', unlocked: p.unlocked || ['viking'], heroLevels: p.heroLevels || {}, verified: !!p.verified, ts: p.updatedAt };
const getPlayer = id => isBanned(id) ? null : publicProfile(players.get(String(id || '')));

/** Рейтинг. Гости (plr_*) ТЕПЕРЬ тоже в списке: идентификатор площадки может быть недоступен (песочница, SDK не распознан),
 *  и тогда исключение гостей оставляло каждому игроку рейтинг из одного себя. */
function getRating(by, limit) {
  const key = by === 'level' ? 'level' : 'power';
  const list = [...players.values()].filter(p => p.named && p.name && !isBanned(p.id) && !BANNED_ID_RE.test(p.id))
    .sort((a, b) => (b[key] || 0) - (a[key] || 0) || (b.power || 0) - (a.power || 0) || (a.id < b.id ? -1 : 1))
    .slice(0, Math.min(100, limit || 50));
  return list.map((p, i) => Object.assign({ rank: i + 1 }, publicProfile(p), { ts: undefined, verified: undefined }));
}

/* ---------- Кланы ---------- */
function getClan(id) {
  if (!validClanId(id)) return null;
  return clans.get(id) || null;
}
function nameTaken(name, exceptId) {
  const n = name.toLowerCase();
  for (const c of clans.values()) if (!c.system && c.id !== exceptId && c.members.length && c.name.toLowerCase() === n) return true;
  return false;
}
function createClan(id, fields) {
  if (!validClanId(id)) throw httpError(400, 'bad_clan_id');
  if (clans.size >= MAX_CLANS) throw httpError(429, 'clan_limit');
  const c = newClan(id, fields.name);
  c.name = fields.name;
  if (fields.emblem && typeof fields.emblem === 'object' && JSON.stringify(fields.emblem).length <= 2048) c.emblem = fields.emblem;
  c.desc = cleanText(fields.desc, 200, '');
  c.icon = cleanText(fields.icon, 32, 'axes_red');
  if (['free', 'apply', 'closed'].indexOf(fields.recruit) >= 0) c.recruit = fields.recruit;
  clans.set(id, c);
  touchClan(id);
  return c;
}
function addMember(clan, player, role) {
  assertNotBanned(player.id);
  let m = clan.members.find(x => x.id === player.id);
  if (!m) {
    m = { id: player.id, name: cleanText(player.name, 24, 'Игрок'), role: role || 'member', contrib: 0, bossDmg: 0, power: clampInt(player.power, 0, 1e9, 0), joinedAt: Date.now() };
    clan.members.push(m);
  } else {
    if (player.name) m.name = cleanText(player.name, 24, m.name);
    if (player.power != null) m.power = clampInt(player.power, 0, 1e9, m.power || 0);
  }
  if (!clan.system) memberOf.set(player.id, clan.id);
  clan.applicants = clan.applicants.filter(a => a.id !== player.id);
  touchClan(clan.id);
  return m;
}
function deleteClan(clan) {
  clan.members.forEach(m => { if (memberOf.get(m.id) === clan.id) memberOf.delete(m.id); });
  clans.delete(clan.id);
  dirty.clans.delete(clan.id);
  dirty.deletedClans.add(clan.id);
  schedule();
}
/** Убирает игрока из клана. Если ушёл лидер — лидерство получает офицер/самый активный; пустой клан удаляется. */
function removeMember(clan, playerId) {
  const idx = clan.members.findIndex(m => m.id === playerId);
  if (idx < 0) return { removed: false };
  const was = clan.members[idx];
  clan.members.splice(idx, 1);
  if (memberOf.get(playerId) === clan.id) memberOf.delete(playerId);
  if (!clan.system && clan.members.length === 0) { deleteClan(clan); return { removed: true, deleted: true, was }; }
  if (!clan.system && was.role === 'leader' && !clan.members.some(m => m.role === 'leader')) {
    const next = clan.members.slice().sort((a, b) => (b.role === 'officer') - (a.role === 'officer') || (b.contrib || 0) - (a.contrib || 0))[0];
    if (next) next.role = 'leader';
  }
  touchClan(clan.id);
  return { removed: true, was };
}
/** Один игрок — один клан: при вступлении в новый выходим из прежнего. */
function leaveOthers(playerId, exceptClanId) {
  const cid = memberOf.get(playerId);
  if (cid && cid !== exceptClanId) { const c = clans.get(cid); if (c) removeMember(c, playerId); else memberOf.delete(playerId); }
}
const roleOf = (clan, playerId) => { const m = clan.members.find(x => x.id === playerId); return m ? m.role : null; };
function requireRole(clan, playerId, allowed) {
  const r = roleOf(clan, playerId);
  if (!r) throw httpError(403, 'not_member');
  if (allowed.indexOf(r) < 0) throw httpError(403, 'forbidden');
  return r;
}

/** Недельный сброс: босс, очки активности, сундуки, MVP прошлой недели. */
function tickWeek(clan) {
  if(bossCommitBusy)return false;
  const wk = mondayKey();
  if (clan.bossWeek === wk) return false;
  let top = null;
  clan.members.forEach(m => { const d = m.bossDmg || 0; if (d > 0 && (!top || d > top.dmg)) top = { id: m.id, name: m.name, dmg: d }; });
  if (top) clan.mvpPending = { playerId: top.id, name: top.name, dmg: top.dmg, week: clan.bossWeek, at: Date.now() };
  clan.members.forEach(m => { m.bossDmg = 0; });
  clan.bossWeek = wk; clan.bossHp = BOSS_MAX_HP; clan.bossLvl = BOSS_LVL; clan.bossDefeatedThisWeek = false;
  clan.actPts = 0; clan.actClaimed = {};
  touchClan(clan.id);
  return true;
}
const CLAN_MAX_LEVEL = 20, CLAN_MAX_EXP = 80 * CLAN_MAX_LEVEL;
function visibleClanExp(clan) {
  const exp = Math.max(0, Math.floor(Number(clan.exp) || 0));
  return clan.lvl >= CLAN_MAX_LEVEL ? Math.min(CLAN_MAX_EXP, exp) : exp;
}
function addClanExp(clan, amount) {
  clan.exp = Math.max(0, Math.floor(Number(clan.exp) || 0)) + Math.max(0, Math.floor(Number(amount) || 0));
  while (clan.lvl < CLAN_MAX_LEVEL && clan.exp >= 80 * clan.lvl) { clan.exp -= 80 * clan.lvl; clan.lvl++; clan.pts = (clan.pts || 0) + 1; }
  clan.exp = visibleClanExp(clan);
}

/** Представление клана для клиента.
 *  viewerId → добавляются personal-поля (actClaimed как МАССИВ — именно его ждёт клиент; заявки — только лидеру/офицеру).
 *  Без viewerId (рассылка по WebSocket) этих ключей нет совсем: клиент не затирает свои локальные данные пустыми. */
function publicClan(clan, viewerId) {
  const rank = m => (m.role === 'leader' ? 3e12 : m.role === 'officer' ? 2e12 : 0) + (m.bossDmg || 0) * 1e3 + (m.contrib || 0);
  let members = clan.members.filter(m=>!isBanned(m.id)).sort((a, b) => rank(b) - rank(a));
  if (members.length > SNAPSHOT_MEMBERS) {
    const top = members.slice(0, SNAPSHOT_MEMBERS);
    const me = viewerId && members.find(m => m.id === viewerId);
    if (me && top.indexOf(me) < 0) top.push(me);
    members = top;
  }
  const out = {
    id: clan.id, name: clan.name, desc: clan.desc || '', icon: clan.icon || 'axes_red', emblem: clan.emblem || undefined,
    lvl: clan.lvl, exp: visibleClanExp(clan), pts: clan.pts || 0,
    bossHp: clan.bossHp, bossLvl: clan.bossLvl, bossWeek: clan.bossWeek, bossDefeatedThisWeek: !!clan.bossDefeatedThisWeek,
    recruit: clan.recruit || 'free', actPts: clan.actPts || 0, builds: clan.builds || {},
    membersTotal: clan.members.filter(m=>!isBanned(m.id)).length, maxMembers: clanMaxMembers(clan.lvl),
    members: members.map(m => ({ id: m.id, name: m.name, role: m.role || 'member', contrib: m.contrib || 0, bossDmg: m.bossDmg || 0, power: m.power || 0 })),
    bossRewards: clan.bossRewards || [], mvpPending: clan.mvpPending || null, updatedAt: clan.updatedAt
  };
  if (viewerId) {
    const claimed = clan.actClaimed || {};
    out.actClaimed = [0, 1, 2].map(i => !!claimed[viewerId + '_' + i]);
    const r = roleOf(clan, viewerId);
    out.applicants = (r === 'leader' || r === 'officer') ? clan.applicants : [];
    out.myRole = r || null;
  }
  return out;
}
function topClans(limit) {
  const list = [];
  for (const c of clans.values()) {
    if (c.system || !c.members.some(m=>!isBanned(m.id))) continue;
    list.push({ id: c.id, name: c.name, desc: c.desc || '', icon: c.icon || 'axes_red', lvl: c.lvl || 1, members: c.members.length, maxMembers: clanMaxMembers(c.lvl),
      power: c.members.filter(m=>!isBanned(m.id)).reduce((s, m) => s + (m.power || 0), 0), emblem: c.emblem || null, recruit: c.recruit || 'free', bossDefeated: !!c.bossDefeatedThisWeek });
  }
  list.sort((a, b) => b.power - a.power || b.lvl - a.lvl || (a.id < b.id ? -1 : 1));
  return list.slice(0, limit || 100);
}
function markTx(txId) {
  if (!txId) return false;
  if (txSeen.has(txId)) return false;
  txSeen.set(txId, Date.now());
  if (txSeen.size > 20000) { let n = 0; for (const k of txSeen.keys()) { txSeen.delete(k); if (++n >= 5000) break; } }
  return true;
}

/* ---------- Облачные сохранения ---------- */
async function getSave(playerId, key) {
  assertNotBanned(playerId);
  if (!savesEnabled) throw httpError(503, 'saves_unavailable');
  if (/^ya_/i.test(playerId) && !derivedHash(playerId)) throw httpError(403,'auth_required');
  const meta = saveMeta.get(playerId);
  if (!meta) return null;
  if (!key || String(key).length < 16) { noteAuthFail(playerId, 'auth_required'); throw httpError(403, 'auth_required'); }
  const dh = derivedHash(playerId);
  if (dh) {
    if (!sameHash(dh, hashKey(key))) { noteAuthFail(playerId, 'bad_key'); throw httpError(403, 'bad_key'); }
    if (meta.keyHash !== dh) { meta.keyHash = dh; await backend.upsert('saves', [{ id: playerId, key_hash: dh }]); }   // перепривязка старого случайного ключа
  } else if (!meta.keyHash) {                       // привязку сбросил администратор: ключ закрепляется за первым устройством, которое обратилось
    meta.keyHash = hashKey(key);
    await backend.upsert('saves', [{ id: playerId, key_hash: meta.keyHash }]);
  } else if (!sameHash(meta.keyHash, hashKey(key))) { noteAuthFail(playerId, 'bad_key'); throw httpError(403, 'bad_key'); }
  const row = await backend.selectOne('saves', playerId, 'data,rev,score,updated_at');
  if (!row || !row.data) return null;
  Object.assign(meta, {rev: row.rev, score: row.score, updatedAt: Date.parse(row.updated_at)||0});
  return { rev: meta.rev, score: meta.score, updatedAt: meta.updatedAt, data: row.data };
}
const saveWrites = new Map();
async function putSave(playerId, key, body) {
  const previous = saveWrites.get(playerId) || Promise.resolve();
  const task = previous.catch(()=>{}).then(()=>putSaveLocked(playerId,key,body));
  saveWrites.set(playerId,task);
  try { return await task; } finally { if(saveWrites.get(playerId)===task) saveWrites.delete(playerId); }
}
async function putSaveLocked(playerId, key, body) {
  assertNotBanned(playerId);
  if (!savesEnabled) throw httpError(503, 'saves_unavailable');
  if (!validPlayerId(playerId)) throw httpError(400, 'bad_player_id');
  if (!key || String(key).length < 16) throw httpError(403, 'auth_required');
  const h = hashKey(key);
  if (/^ya_/i.test(playerId)) { const dh=derivedHash(playerId); if(!dh || !sameHash(dh,h)) throw httpError(403,'bad_key'); }
  const data = body && body.data;
  if (!data || typeof data !== 'object') throw httpError(400, 'data_required');
  if (JSON.stringify(data).length > MAX_SAVE_BYTES) throw httpError(413, 'save_too_large');
  delete data._yooHeroes;
  if (/^ya_/i.test(playerId)) delete data._yaHeroes;
  let score;
  let previousData = null;
  const meta = saveMeta.get(playerId);
  if (meta) {
    const dh = derivedHash(playerId);
    if (dh) { if (!sameHash(dh, h)) { noteAuthFail(playerId, 'bad_key'); throw httpError(403, 'bad_key'); } }
    else if (meta.keyHash && !sameHash(meta.keyHash, h)) { noteAuthFail(playerId, 'bad_key'); throw httpError(403, 'bad_key'); }   // пустой keyHash = привязку сбросил администратор — новый ключ закрепится ниже
    // защита от затирания: менее продвинутое сохранение (например, новое устройство) не заменяет более продвинутое

    const old = await backend.selectOne('saves', playerId, 'data,rev,score,updated_at');
    previousData = old?.data || null;
    if (old) {
      Object.assign(meta,{rev:old.rev,score:old.score,updatedAt:Date.parse(old.updated_at)||0});
      if ((body.baseRev != null && Number(body.baseRev)!==meta.rev) || (old.data && old.data._yooCreditRev != null && Number(body.baseRev)!==meta.rev)) throw httpError(409,'stale',{score:meta.score,rev:meta.rev});
      if (old.data && old.data._yooCreditRev != null) { if (Number(data._yooCreditRev)!==Number(old.data._yooCreditRev)) throw httpError(409,'stale',{rev:meta.rev}); data._yooCreditRev=old.data._yooCreditRev; }
      else delete data._yooCreditRev;
      if (/^ya_/i.test(playerId)) {
        if (Number(body.baseRev)!==meta.rev) throw httpError(409,'stale',{rev:meta.rev});
        if (old.data?._yaCreditRev != null) {
          if (Number(data._yaCreditRev)!==Number(old.data._yaCreditRev)) throw httpError(409,'stale',{rev:meta.rev});
          data._yaCreditRev=old.data._yaCreditRev;
        } else delete data._yaCreditRev;
        if (Array.isArray(old.data?._yaHeroes)) {
          if(!Array.isArray(data.unlocked) || !old.data._yaHeroes.every(h=>data.unlocked.includes(h))) throw httpError(409,'stale',{rev:meta.rev});
          data._yaHeroes=old.data._yaHeroes;
        }
      }
      if (Array.isArray(old.data?._yooHeroes)) {
        if (!Array.isArray(data.unlocked) || !old.data._yooHeroes.every(h => data.unlocked.includes(h))) throw httpError(409,'stale',{rev:meta.rev});
        data._yooHeroes=old.data._yooHeroes;
      }
    }
    // Never allow a pre-forge snapshot to restore consumed equipment or gems.
    if(old?.data?._forgeRev != null) {
      if(Number(body.baseRev)!==meta.rev || Number(data._forgeRev)!==Number(old.data._forgeRev))throw httpError(409,'stale',{rev:meta.rev});
      data._forgeRev=old.data._forgeRev;
    }else delete data._forgeRev;
    // Pet ownership, level, energy and pending ad are server-only. Preserve them even for old clients.
    if(old?.data?._petRev != null) {
      if(Number(body.baseRev)!==meta.rev || Number(data._petRev)!==Number(old.data._petRev))throw httpError(409,'stale',{rev:meta.rev});
      data._petRev=old.data._petRev;data._pets=old.data._pets;
      if(old.data._expedition) data._expedition=old.data._expedition; else delete data._expedition;
    }else{delete data._petRev;delete data._pets;delete data._expedition;}
    if (old?.data?._bossRev != null) {
      if (Number(body.baseRev)!==meta.rev || Number(data._bossRev)!==Number(old.data._bossRev)) throw httpError(409,'stale',{rev:meta.rev});
      data._bossRev=old.data._bossRev; data.ckeys=old.data.ckeys;
      const claimed=Object.entries(old.data.clanBossDone||{}).filter(([id,v])=>v===true&&/^kill_[a-f0-9-]{36}$/.test(id));
      if(claimed.length)data.clanBossDone={...(data.clanBossDone||{}),...Object.fromEntries(claimed)};
    } else delete data._bossRev;
    const ev = old && old.data && old.data.ev;
    if (ev && ev.id === 'snow1' && (ev.pts || ev.runs || ev.bought || ev.freeUsed || ev.lvl)) {
      const next = data.ev;
      if (body.baseRev == null || !next || next.id !== ev.id || (+next.pts||0)<(+ev.pts||0) || (+next.lvl||0)<(+ev.lvl||0) || (+next.runs||0)<(+ev.runs||0)) throw httpError(409,'stale',{score:meta.score,rev:meta.rev});
    }
    
  }
  if (!meta) { requireStrongAuth(playerId,key); delete data._forgeRev; delete data._bossRev; delete data._petRev; delete data._pets; delete data._expedition; }
  if (!meta && /^ya_/i.test(playerId)) delete data._yaCreditRev;
  try { score = antiCheat.guard(data, previousData, players.get(playerId)?.createdAt); } catch(e) { console.warn('[anti-cheat]',playerId,e.code); throw e; }
  if (meta && score < meta.score && !body.force) throw httpError(409, 'stale', { score: meta.score, rev: meta.rev });
  const rev = meta ? meta.rev + 1 : 1;
  try { await backend.upsert('saves', [{ id: playerId, key_hash: h, score, rev, data, updated_at: new Date().toISOString() }]); } catch(e) { if (/stale save revision|stale purchase revision/.test(e.message)) throw httpError(409,'stale'); throw e; }   // сквозная запись
  saveMeta.set(playerId, { keyHash: h, score, rev, updatedAt: Date.now() });
  if (players.has(playerId)) {
    const cid=memberOf.get(playerId), derived=antiCheat.profile(data,cid&&clans.get(cid));
    const p=players.get(playerId); upsertPlayer({...p,...derived,id:playerId,name:data.name||p.name,avatar:data.avatar||p.avatar});
  }
  return { rev, score };
}


async function commitForge(args) {
  assertNotBanned(args.p_player);
  if(!sb.enabled)throw httpError(503,'forge_storage_unavailable');
  try {
    const r=await sb.rpc('mb_forge_commit',args),meta=saveMeta.get(args.p_player);
    if(meta)Object.assign(meta,{rev:r.rev,score:r.score,updatedAt:Date.now()});
    return r;
  }catch(e){if(/stale save revision|duplicate forge receipt/.test(e.message))throw httpError(409,'stale');throw httpError(503,'forge_storage_unavailable');}
}
async function commitPet(args) {
  if(!sb.enabled)throw httpError(503,'pet_storage_unavailable');
  try {
    const r=await sb.rpc('mb_pet_commit',args),meta=saveMeta.get(args.p_player);
    if(meta)Object.assign(meta,{rev:r.rev,score:r.score,updatedAt:Date.now()});
    return r;
  }catch(e){if(/stale save revision|duplicate pet receipt/.test(e.message))throw httpError(409,'stale');throw httpError(503,'pet_storage_unavailable');}
}
async function commitBoss(args) {
  assertNotBanned(args.p_player);
  if (!sb.enabled) throw httpError(503,'boss_storage_unavailable');
  const cid=args.p_clan?.id;
  while (flushing) await new Promise(r=>setTimeout(r,10));
  if (cid && dirty.clans.has(cid)) {
    await flush();
    if(dirty.clans.has(cid)) throw httpError(503,'boss_storage_unavailable');
  }
  bossCommitBusy=true;
  try {
    const receipt=await sb.rpc('mb_boss_commit',args);
    if(cid) clans.set(cid,args.p_clan);
    const meta=saveMeta.get(args.p_player);
    if(meta) Object.assign(meta,{rev:receipt.rev,score:receipt.score,updatedAt:Date.now()});
    return receipt;
  } catch(e) {
    // An RPC timeout does not establish whether the transaction committed. Reload the clan before any further write.
    if(cid) {
      try {const actual=await backend.selectOne('clans',cid,'data');if(!actual?.data)throw Error('missing clan');clans.set(cid,normalizeClan(actual.data));dirty.clans.delete(cid);}
      catch(reload) {ready=false;loadError='boss commit uncertain; restart required';console.error('[boss recovery]',reload.message);}
    }
    if(/stale save revision|boss active|duplicate boss receipt/.test(e.message))throw httpError(409,'stale');
    throw httpError(503,'boss_storage_unavailable');
  } finally {bossCommitBusy=false;if(dirty.clans.size||dirty.players.size||dirty.deletedClans.size)schedule();}
}
/* ---------- Сводка для панели аналитики (GET /admin/stats, только по ключу) ---------- */
const GUEST_ID_RE = /^(plr_|tx_|m_\d+_)/i;
const bucketize = (values, edges, labels) => {
  const out = labels.map(l => ({ label: l, count: 0 }));
  values.forEach(v => { let i = 0; while (i < edges.length && v >= edges[i]) i++; out[i].count++; });
  return out;
};
function adminSnapshot() {
  const now = Date.now(), DAY = 86400000;
  const all = [...players.values()].filter(p => p.named && p.name);
  const clanInfo = new Map();
  clans.forEach(c => { if (!c.system) c.members.forEach(m => clanInfo.set(m.id, { clan: c, member: m })); });
  const playersOut = all.map(p => {
    const ci = clanInfo.get(p.id), sm = saveMeta.get(p.id);
    return {
      id: p.id, name: p.name, power: p.power || 0, level: p.level || 1, avatar: p.avatar || 'viking',
      unlocked: p.unlocked || [], heroLevels: p.heroLevels || {}, verified: !!p.verified, guest: GUEST_ID_RE.test(p.id),
      lastSeen: p.updatedAt || null, createdAt: p.createdAt || null,
      clanId: ci ? ci.clan.id : null, clanName: ci ? ci.clan.name : null, role: ci ? ci.member.role : null,
      keyBound: !!p.keyHash, hasSave: !!sm, saveBound: !!(sm && sm.keyHash), saveScore: sm ? sm.score : null, saveRev: sm ? sm.rev : null, saveUpdatedAt: sm ? sm.updatedAt : null
    };
  }).sort((a, b) => b.power - a.power).slice(0, 5000);

  const seen = playersOut.map(p => p.lastSeen || 0);
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const created = playersOut.filter(p => p.createdAt);
  const eligible = created.filter(p => now - p.createdAt > DAY);                       // были бы в игре больше суток назад
  const returned = eligible.filter(p => (p.lastSeen || 0) - p.createdAt >= DAY);       // и заходили позже, чем через сутки после первого визита
  const regByDay = {};
  created.forEach(p => { const d = new Date(p.createdAt).toISOString().slice(0, 10); regByDay[d] = (regByDay[d] || 0) + 1; });
  const registrations = [];
  for (let i = 29; i >= 0; i--) { const d = new Date(now - i * DAY).toISOString().slice(0, 10); registrations.push({ date: d, count: regByDay[d] || 0 }); }

  const heroes = {}, avatars = {};
  playersOut.forEach(p => { p.unlocked.forEach(h => { heroes[h] = (heroes[h] || 0) + 1; }); avatars[p.avatar] = (avatars[p.avatar] || 0) + 1; });
  const sum = (arr, k) => arr.reduce((s, x) => s + (x[k] || 0), 0);

  const clansOut = [];
  const curWeek = mondayKey();
  clans.forEach(c => {
    if (c.system) return;
    const leaders = c.members.filter(m => m.role === 'leader');
    // Недельный сброс выполняется лениво (при обращении к клану). В сводке показываем «как будет после сброса», не изменяя данные,
    // иначе у неактивного клана до первого обращения висели бы цифры прошлой недели.
    const stale = c.bossWeek !== curWeek;
    clansOut.push({
      id: c.id, name: c.name, lvl: c.lvl || 1, exp: c.exp || 0, desc: c.desc || '', recruit: c.recruit || 'free',
      members: c.members.length, maxMembers: clanMaxMembers(c.lvl), power: sum(c.members, 'power'),
      bossHp: stale ? BOSS_MAX_HP : c.bossHp, bossMaxHp: BOSS_MAX_HP, bossLvl: c.bossLvl, bossDefeated: stale ? false : !!c.bossDefeatedThisWeek, bossWeek: stale ? curWeek : c.bossWeek,
      bossDmgWeek: stale ? 0 : sum(c.members, 'bossDmg'), actPts: stale ? 0 : (c.actPts || 0), applicants: (c.applicants || []).length,
      leaderCount: leaders.length, leader: leaders[0] ? { id: leaders[0].id, name: leaders[0].name } : null,
      createdAt: c.createdAt || null, updatedAt: c.updatedAt || null,
      memberList: c.members.map(m => ({ id: m.id, name: m.name, role: m.role, power: m.power || 0, contrib: m.contrib || 0, bossDmg: stale ? 0 : (m.bossDmg || 0) }))
    });
  });
  clansOut.sort((a, b) => b.power - a.power);
  const sc = clans.get(SHARED_CLAN);

  // проверки согласованности данных (для вкладки «Сервер»)
  const problems = [];
  clansOut.forEach(c => {
    if (c.members === 0) problems.push('Клан «' + c.name + '» без участников');
    else if (c.leaderCount !== 1) problems.push('Клан «' + c.name + '»: лидеров ' + c.leaderCount + ' (должен быть 1)');
    c.memberList.forEach(m => { if (!players.has(m.id)) problems.push('Участник «' + m.name + '» клана «' + c.name + '» не найден среди игроков'); });
  });
  let multi = 0; const cnt = new Map();
  clans.forEach(c => { if (!c.system) c.members.forEach(m => cnt.set(m.id, (cnt.get(m.id) || 0) + 1)); });
  cnt.forEach(n => { if (n > 1) multi++; });
  if (multi) problems.push('Игроков, состоящих сразу в нескольких кланах: ' + multi);

  return {
    generatedAt: now,
    totals: {
      players: playersOut.length, guests: playersOut.filter(p => p.guest).length, withClan: playersOut.filter(p => p.clanId).length,
      clans: clansOut.length, saves: saveMeta.size, withSave: playersOut.filter(p => p.hasSave).length,
      avgPower: playersOut.length ? Math.round(sum(playersOut, 'power') / playersOut.length) : 0,
      avgLevel: playersOut.length ? +(sum(playersOut, 'level') / playersOut.length).toFixed(1) : 0,
      legacyWithoutFirstSeen: playersOut.length - created.length
    },
    activity: {
      online: seen.filter(t => now - t < 6 * 60000).length, dau: seen.filter(t => now - t < DAY).length,
      wau: seen.filter(t => now - t < 7 * DAY).length, mau: seen.filter(t => now - t < 30 * DAY).length,
      newToday: created.filter(p => p.createdAt >= dayStart.getTime()).length, new7d: created.filter(p => now - p.createdAt < 7 * DAY).length,
      returnedDay1: returned.length, returnedEligible: eligible.length
    },
    registrations,
    distributions: {
      level: bucketize(playersOut.map(p => p.level), [6, 11, 21, 41, 81], ['1–5', '6–10', '11–20', '21–40', '41–80', '81+']),
      power: bucketize(playersOut.map(p => p.power), [100, 500, 1000, 2500, 5000], ['0–99', '100–499', '500–999', '1000–2499', '2500–4999', '5000+']),
      heroes, avatars
    },
    authFails: [...authFails.entries()].filter(([, f]) => now - f.lastAt < DAY).map(([id, f]) => ({ id, name: (players.get(id) || {}).name || null, code: f.code, count: f.count, firstAt: f.firstAt, lastAt: f.lastAt }))
      .sort((a, b) => b.lastAt - a.lastAt).slice(0, 100),
    players: playersOut, clans: clansOut,
    sharedClan: sc ? { members: sc.members.length, lvl: sc.lvl, exp: sc.exp, actPts: sc.actPts || 0, bossHp: sc.bossHp, bossDefeated: !!sc.bossDefeatedThisWeek } : null,
    problems
  };
}

/** Служебная операция поддержки: сбросить привязку устройства (ключа) у игрока — например, если он потерял код восстановления
 *  или играл с одним платформенным id из разных окон. Ключ закрепится за первым устройством, которое обратится следующим. */
async function adminUnbind(playerId) {
  authFails.delete(String(playerId));
  const res = { player: false, save: false, found: false };
  const p = players.get(playerId);
  if (p) { res.found = true; if (p.keyHash) { delete p.keyHash; touchPlayer(playerId); res.player = true; } }
  const sm = saveMeta.get(playerId);
  if (sm) { res.found = true; if (sm.keyHash) { await backend.upsert('saves', [{ id: playerId, key_hash: '' }]); sm.keyHash = ''; res.save = true; } }
  return res;
}

/** Принудительная привязка ключа игрока — только после проверки подписи платформы (Пикабу): старый случайный ключ другого устройства перестаёт действовать. */
async function forceBindKey(playerId, key) {
  assertNotBanned(playerId);
  const h = hashKey(key);
  authFails.delete(String(playerId));
  const p = players.get(playerId);
  if (p && p.keyHash !== h) { p.keyHash = h; touchPlayer(playerId); }
  const sm = saveMeta.get(playerId);
  if (sm && sm.keyHash !== h) { await backend.upsert('saves', [{ id: playerId, key_hash: h }]); sm.keyHash = h; }
  return { ok: true };
}

function stats() {
  return { backend: stat.backend, cloudSaves: savesEnabled ? 'ok' : 'table_missing', players: players.size, clans: clans.size, saves: saveMeta.size, pendingWrites: dirty.players.size + dirty.clans.size + dirty.deletedClans.size,
    lastFlushAt: stat.lastFlushAt || null, lastFlushError: stat.lastFlushError, loadError, supabase: sb.enabled ? sb.status : { enabled: false } };
}

module.exports = {
  SHARED_CLAN, BOSS_MAX_HP, BOSS_LVL, clanMaxMembers, CLAN_NAME_RE,
  start, shutdown, isReady: () => ready, stats,
  cleanText, httpError, validClanId, validPlayerId, mondayKey,
  authPlayer, requireAuth, requireStrongAuth, isBanned, assertNotBanned, refreshBans,
  upsertPlayer, getPlayer, getRating,
  getClan, nameTaken, createClan, addMember, removeMember, leaveOthers, deleteClan, roleOf, requireRole, tickWeek, addClanExp,
  publicClan, topClans, touchClan, touchPlayer, markTx, memberOf, clans, players,
  getSave, putSave, commitBoss, commitPet, commitForge, adminSnapshot, adminUnbind, backend, setKeyDeriver, forceBindKey
};


