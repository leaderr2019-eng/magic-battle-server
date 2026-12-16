/**
 * Минимальный REST-клиент Supabase (PostgREST) — без зависимостей, только fetch (Node >= 18).
 * В отличие от прежней версии ВСЕ ошибки проверяются и попадают в status/логи:
 * молчаливые отказы (неверный ключ, RLS, нет таблицы) раньше выглядели как «всё работает», а данные не сохранялись.
 *
 * Переменные окружения:
 *   SUPABASE_URL   https://<project>.supabase.co
 *   SUPABASE_KEY   ключ **service_role** (Project Settings → API). Ключ anon при включённом RLS не сможет писать.
 */
'use strict';

const BASE = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const KEY = (process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const enabled = !!(BASE && KEY);

const status = { enabled, url: BASE ? BASE.replace(/^https?:\/\//, '') : null, lastOkAt: 0, lastError: null, lastErrorAt: 0, failures: 0 };

async function rest(method, path, opts) {
  opts = opts || {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(BASE + '/rest/v1/' + path, {
      method,
      signal: ctrl.signal,
      headers: Object.assign({ apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, opts.headers || {}),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const text = await res.text();
    if (!res.ok) throw new Error('Supabase ' + method + ' ' + path.split('?')[0] + ' → HTTP ' + res.status + ': ' + text.slice(0, 300));
    status.lastOkAt = Date.now();
    status.failures = 0;
    return text ? JSON.parse(text) : null;
  } catch (e) {
    const msg = e.name === 'AbortError' ? 'Supabase ' + method + ' ' + path.split('?')[0] + ' → timeout' : (e.message || String(e));
    status.lastError = msg; status.lastErrorAt = Date.now(); status.failures++;
    throw new Error(msg);
  } finally {
    clearTimeout(timer);
  }
}

/** Пакетный upsert по первичному ключу id. */
async function upsert(table, rows) {
  if (!enabled || !rows || !rows.length) return;
  for (let i = 0; i < rows.length; i += 100) {
    await rest('POST', table + '?on_conflict=id', {
      body: rows.slice(i, i + 100),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }
    });
  }
}

/** Все строки таблицы (постранично: PostgREST отдаёт максимум 1000 за запрос). */
async function selectAll(table, columns) {
  if (!enabled) return [];
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await rest('GET', table + '?select=' + encodeURIComponent(columns || '*') + '&order=id.asc&limit=1000&offset=' + offset);
    if (!Array.isArray(page)) break;
    out.push.apply(out, page);
    if (page.length < 1000) break;
  }
  return out;
}

async function selectOne(table, id, columns) {
  if (!enabled) return null;
  const r = await rest('GET', table + '?id=eq.' + encodeURIComponent(id) + '&select=' + encodeURIComponent(columns || '*') + '&limit=1');
  return Array.isArray(r) && r.length ? r[0] : null;
}

async function remove(table, id) {
  if (!enabled) return;
  await rest('DELETE', table + '?id=eq.' + encodeURIComponent(id), { headers: { Prefer: 'return=minimal' } });
}

async function rpc(name, body) { return rest('POST', 'rpc/' + name, {body}); }
module.exports = { rpc, enabled, status, upsert, selectAll, selectOne, remove };
