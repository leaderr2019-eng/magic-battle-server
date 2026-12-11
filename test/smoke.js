// Интеграционный тест: сервер + мок Supabase. Запуск: node test/smoke.js
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const mock = require('./mock-supabase');

const KEY = 'test-service-role-key', MOCK_PORT = 34567, PORT = 34568, BASE = 'http://127.0.0.1:' + PORT;
let pass = 0, fail = 0;
const ok = (c, name, info) => { if (c) { pass++; console.log('  ✔ ' + name); } else { fail++; console.log('  ✘ ' + name + (info !== undefined ? '  → ' + JSON.stringify(info) : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(method, p, body, key) {
  const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { 'x-player-key': key } : {}), body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (e) { /* */ }
  return { s: r.status, j };
}
let child = null;
function startServer(extraEnv) {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT, SUPABASE_URL: 'http://127.0.0.1:' + MOCK_PORT, SUPABASE_KEY: KEY, ANALYTICS_KEY: 'adm-key-123', BATTLE_MIN_INTERVAL_MS: 0, RATE_GET: 100000, RATE_POST: 100000 }, extraEnv || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.out = ''; child.stdout.on('data', d => { child.out += d; }); child.stderr.on('data', d => { child.out += d; });
}
async function waitReady() { for (let i = 0; i < 100; i++) { try { const r = await call('GET', '/health'); if (r.j && r.j.ready) return true; } catch (e) { /* */ } await sleep(100); } return false; }
async function stopServer() { return new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); setTimeout(r, 6000); }); }
const ctl = (o) => fetch('http://127.0.0.1:' + MOCK_PORT + '/__ctl', { method: 'POST', body: JSON.stringify(o) });

(async () => {
  const m = await mock.start(MOCK_PORT, KEY);
  // «наследие»: строки в формате прежней версии сервера (профиль без служебных полей, клан с названием в clan_meta, HTML в имени)
  m.tables.profiles = { legacy_1: { id: 'legacy_1', data: { id: 'legacy_1', name: 'Старожил', power: 777, level: 5, avatar: 'knight', unlocked: ['viking', 'knight'], heroLevels: { viking: 7 }, verified: false, ts: 1700000000000 }, updated_at: 'x' },
                         legacy_2: { id: 'legacy_2', data: { id: 'legacy_2', name: '<b>Хакер</b>', power: 5, level: 1, ts: 1700000000001 }, updated_at: 'x' } };
  m.tables.clans = { clan_legacy: { id: 'clan_legacy', data: { id: 'clan_legacy', name: 'clan_legacy', lvl: 3, members: [{ id: 'legacy_1', name: 'Старожил', role: 'leader', power: 777 }], applicants: [{ id: 'app_1', name: 'Заявитель', power: 10 }] }, updated_at: 'x' } };
  m.tables.clan_meta = { clan_legacy: { id: 'clan_legacy', name: 'Старая Гвардия', emblem: { icon: 'axes_red' } } };
  console.log('\n[1] Запуск и готовность (данные грузятся до приёма запросов)');
  await ctl({ delayMs: 700 });
  startServer();
  let saw503 = false;
  for (let i = 0; i < 30 && !saw503; i++) { try { const r = await call('GET', '/rating'); if (r.s === 503) saw503 = true; } catch (e) { /* ещё не слушает */ } await sleep(60); }
  ok(saw503, 'пока данные грузятся, API отвечает 503, а не работает «вслепую»');
  await ctl({ delayMs: 0 });
  ok(await waitReady(), 'после загрузки /health.ready = true');

  console.log('\n[2] Рейтинг: игроки видят друг друга (в т.ч. гости plr_*)');
  const A = { id: 'plr_aaaa_1', key: 'keyA-0123456789abcdef', name: 'Артур' }, B = { id: 'plr_bbbb_2', key: 'keyB-0123456789abcdef', name: 'Борис' }, C = { id: 'vk_777', key: 'keyC-0123456789abcdef', name: 'Вера' };
  for (const [p, power, lvl] of [[A, 500, 10], [B, 900, 14], [C, 300, 6]]) {
    const r = await call('POST', '/players/upsert', { id: p.id, name: p.name, power, level: lvl, avatar: 'knight', unlocked: ['viking', 'knight'], heroLevels: { viking: 5, knight: 5 }, verified: false }, p.key);
    ok(r.s === 200 && r.j.ok, 'upsert ' + p.id, r);
  }
  const rt = await call('GET', '/rating?by=power&limit=100');
  ok(rt.s === 200 && rt.j.list.length === 5, 'GET /rating: 3 новых + 2 из прежней базы', rt.j.list.map(p => p.name));
  ok(rt.j.list.some(p => p.id === 'legacy_1' && p.name === 'Старожил' && p.power === 777), 'игрок из прежней базы Supabase виден в рейтинге');
  ok(!rt.j.list.some(p => /[<>]/.test(p.name)), 'HTML в именах из прежней базы вырезан при загрузке', rt.j.list.map(p => p.name));
  ok(rt.j.list[0].id === B.id && rt.j.list[0].rank === 1, 'порядок по силе, rank проставлен');
  ok(rt.j.list[0].avatar === 'knight' && rt.j.list[0].heroLevels && rt.j.list[0].heroLevels.viking === 5, 'аватар и уровни героев в рейтинге');
  const xss = await call('POST', '/players/upsert', { id: 'plr_xss_3', name: '<svg onload=alert(1)>', power: 1, level: 1 }, 'keyX-0123456789abcdef');
  ok(!/[<>]/.test(xss.j.player.name), 'HTML в имени вырезается', xss.j.player.name);
  const spoof = await call('POST', '/players/upsert', { id: A.id, name: 'Взлом', power: 99999999, level: 1 }, 'wrong-key-0123456789ab');
  ok(spoof.s === 403, 'чужой ключ не может перезаписать рейтинг игрока', spoof);
  const noKey = await call('POST', '/players/upsert', { id: A.id, name: 'Взлом', power: 1, level: 1 });
  ok(noKey.s === 403, 'запрос без ключа за привязанного игрока отклоняется', noKey);

  console.log('\n[3] Кланы: создатель → другие игроки видят и вступают');
  const created = await call('POST', '/clans/clan_t1_abcd/create', { name: 'Стражи Зари', emblem: { icon: 'axes_red' }, desc: 'тест', player: { id: A.id, name: A.name, power: 500 } }, A.key);
  ok(created.s === 200 && created.j.created && created.j.clan.myRole === 'leader', 'create: создатель — лидер', created);
  const top = await call('GET', '/clans/top');
  ok(top.j.list.some(c => c.name === 'Стражи Зари' && c.members === 1), 'другой игрок видит клан в /clans/top', top.j);
  ok(top.j.list.some(c => c.id === 'clan_legacy' && c.name === 'Старая Гвардия' && c.members === 1), 'клан из прежней базы: название берётся из clan_meta');
  const dupName = await call('POST', '/clans/clan_t2_dddd/create', { name: 'стражи зари', player: { id: B.id, name: B.name } }, B.key);
  ok(dupName.s === 409, 'повторное имя клана отклоняется', dupName);
  const badName = await call('POST', '/clans/clan_t9_zzzz/create', { name: '<b>x</b>', player: { id: B.id, name: B.name } }, B.key);
  ok(badName.s === 400, 'недопустимое имя клана отклоняется', badName);
  const joinB = await call('POST', '/clans/clan_t1_abcd/join', { player: { id: B.id, name: B.name, power: 900, role: 'leader' } }, B.key);
  ok(joinB.s === 200 && joinB.j.clan.myRole === 'member', 'join: роль решает сервер (попытка role=leader игнорируется)', joinB.j && joinB.j.clan && joinB.j.clan.myRole);
  const mem = await call('GET', '/clans/mymembership?id=' + B.id);
  ok(mem.j.clanId === 'clan_t1_abcd' && mem.j.role === 'member', 'mymembership видит вступившего', mem.j);
  const viewA = await call('GET', '/clans/clan_t1_abcd?playerId=' + A.id, null, A.key);
  ok(viewA.j.clan.members.length === 2 && viewA.j.clan.members.some(x => x.id === B.id), 'лидер видит нового участника', viewA.j.clan.members);
  const viewNoClan = await call('GET', '/clans/clan_nonexistent');
  ok(viewNoClan.s === 404, 'несуществующий клан → 404 (клиент не стирает свой клан)', viewNoClan.s);
  const open = await call('GET', '/clans/global_astoria_clan');
  ok(open.s === 200 && open.j.clan.id === 'global_astoria_clan', 'общий клан доступен');

  console.log('\n[4] Режим «по заявке», роли, исключение, передача лидерства');
  const rec = await call('POST', '/clans/clan_t1_abcd/recruit', { playerId: A.id, recruit: 'apply' }, A.key);
  ok(rec.s === 200 && rec.j.clan.recruit === 'apply', 'лидер меняет режим приёма');
  const recBad = await call('POST', '/clans/clan_t1_abcd/recruit', { playerId: B.id, recruit: 'closed' }, B.key);
  ok(recBad.s === 403, 'рядовой участник не может менять режим приёма', recBad);
  const joinC = await call('POST', '/clans/clan_t1_abcd/join', { player: { id: C.id, name: C.name } }, C.key);
  ok(joinC.s === 409 && joinC.j.error === 'apply_required', 'в клан «по заявке» нельзя вступить напрямую', joinC);
  ok((await call('POST', '/clans/clan_t1_abcd/apply', { player: { id: C.id, name: C.name, power: 300 } }, C.key)).s === 200, 'заявка подана');
  ok((await call('GET', '/clans/clan_t1_abcd/appstatus?id=' + C.id)).j.pending === true, 'appstatus: заявка в ожидании');
  ok((await call('GET', '/clans/clan_nonexistent/appstatus?id=' + C.id)).j.pending === false, 'appstatus не создаёт клан и не падает');
  const viewA2 = await call('GET', '/clans/clan_t1_abcd?playerId=' + A.id, null, A.key);
  ok(viewA2.j.clan.applicants.length === 1, 'лидер видит заявку');
  const viewB2 = await call('GET', '/clans/clan_t1_abcd?playerId=' + B.id, null, B.key);
  ok(viewB2.j.clan.applicants.length === 0, 'рядовому участнику заявки не показываются');
  ok((await call('POST', '/clans/clan_t1_abcd/approve', { playerId: B.id, appId: C.id }, B.key)).s === 403, 'рядовой участник не может принять заявку');
  ok((await call('POST', '/clans/clan_t1_abcd/approve', { playerId: A.id, appId: C.id }, A.key)).s === 200, 'лидер принимает заявку');
  ok((await call('GET', '/clans/mymembership?id=' + C.id)).j.clanId === 'clan_t1_abcd', 'принятый игрок состоит в клане');
  ok((await call('GET', '/clans/clan_t1_abcd/appstatus?id=' + C.id)).j.pending === false, 'после принятия заявка снята');
  ok((await call('POST', '/clans/clan_t1_abcd/role', { actorId: A.id, targetId: B.id, role: 'officer' }, A.key)).s === 200, 'назначен офицер (роль сохраняется на сервере)');
  ok((await call('POST', '/clans/clan_t1_abcd/leave', { playerId: C.id, actorId: B.id }, B.key)).s === 200, 'офицер исключает рядового');
  ok((await call('POST', '/clans/clan_t1_abcd/leave', { playerId: A.id, actorId: B.id }, B.key)).s === 403, 'офицер не может исключить лидера');
  ok((await call('GET', '/clans/mymembership?id=' + C.id)).j.clanId === null, 'исключённый больше не в клане');
  ok((await call('POST', '/clans/clan_t1_abcd/leader', { actorId: A.id, targetId: B.id }, A.key)).s === 200, 'лидерство передано');
  ok((await call('GET', '/clans/mymembership?id=' + B.id)).j.role === 'leader', 'новый лидер — Борис');

  console.log('\n[5] Босс, пожертвования, сундуки');
  await call('POST', '/clans/clan_t1_abcd/recruit', { playerId: B.id, recruit: 'free' }, B.key);
  const bt = await call('POST', '/clans/clan_t1_abcd/battle', { txId: 'tx1', player: { id: A.id, name: A.name, power: 500 }, dealt: 400000 }, A.key);
  ok(bt.s === 200 && bt.j.reward.dealt === 400000 && bt.j.clan.bossHp === 4600000, 'бой: урон списан с босса', bt.j.clan && bt.j.clan.bossHp);
  const bt2 = await call('POST', '/clans/clan_t1_abcd/battle', { txId: 'tx1', player: { id: A.id, name: A.name }, dealt: 400000 }, A.key);
  ok(bt2.j.duplicate === true && bt2.j.reward.dealt === 0, 'повтор того же txId не удваивает награду');
  ok((await call('POST', '/clans/clan_t1_abcd/chest', { player: { id: A.id }, chestIdx: 0 }, A.key)).s === 400, 'сундук без очков активности недоступен');
  await call('POST', '/clans/clan_t1_abcd/donate', { txId: 'd1', player: { id: A.id, name: A.name }, count: 20 }, A.key);
  const ch = await call('POST', '/clans/clan_t1_abcd/chest', { player: { id: A.id }, chestIdx: 0 }, A.key);
  ok(ch.s === 200 && ch.j.clan.actClaimed[0] === true, 'сундук выдан, actClaimed — массив для игрока', ch.j.clan && ch.j.clan.actClaimed);
  ok((await call('POST', '/clans/clan_t1_abcd/chest', { player: { id: A.id }, chestIdx: 0 }, A.key)).s === 409, 'повторный клейм → 409 (клиент не выдаст награду второй раз)');
  const kill = await call('POST', '/clans/clan_t1_abcd/battle', { txId: 'tx2', player: { id: B.id, name: B.name }, dealt: 2000000 }, B.key);
  const kill2 = await call('POST', '/clans/clan_t1_abcd/battle', { txId: 'tx3', player: { id: B.id, name: B.name }, dealt: 2000000 }, B.key);
  const kill3 = await call('POST', '/clans/clan_t1_abcd/battle', { txId: 'tx4', player: { id: B.id, name: B.name }, dealt: 2000000 }, B.key);
  ok(kill3.j.reward && kill3.j.reward.win === true && kill3.j.clan.bossDefeatedThisWeek === true, 'босс побеждён — награда за убийство', kill3.j.reward);
  ok((await call('POST', '/clans/clan_t1_abcd/battle', { txId: 'tx5', player: { id: A.id }, dealt: 1000 }, A.key)).s === 409, 'после победы бой на этой неделе недоступен');

  console.log('\n[6] Облачные сохранения');
  const sv = { v: 1, gems: 50, progress: { 1: 4 } };
  ok((await call('PUT', '/saves/' + A.id, { data: sv, score: 40 }, A.key)).j.rev === 1, 'сохранение записано (rev 1)');
  ok((await call('GET', '/saves/' + A.id)).s === 403, 'чтение без ключа запрещено');
  ok((await call('GET', '/saves/' + A.id, null, 'wrong-key-0123456789ab')).s === 403, 'чтение с чужим ключом запрещено');
  const g = await call('GET', '/saves/' + A.id, null, A.key);
  ok(g.s === 200 && g.j.data.progress[1] === 4 && g.j.score === 40, 'владелец получает своё сохранение');
  const stale = await call('PUT', '/saves/' + A.id, { data: { v: 1, fresh: true }, score: 12 }, A.key);
  ok(stale.s === 409 && stale.j.score === 40, 'менее продвинутое сохранение не затирает более продвинутое (новое устройство)');
  ok((await call('PUT', '/saves/' + A.id, { data: sv, score: 55 }, A.key)).j.rev === 2, 'более продвинутое принимается (rev 2)');
  ok((await call('PUT', '/saves/' + A.id, { data: sv, score: 55 }, 'wrong-key-0123456789ab')).s === 403, 'чужой ключ не может писать сохранение');
  ok((await call('GET', '/saves/nobody_here', null, A.key)).s === 404, 'нет сохранения → 404');

  console.log('\n[7] Сбои Supabase: данные не теряются, запись повторяется');
  await ctl({ failNext: 4 });
  await call('POST', '/players/upsert', { id: C.id, name: 'Вера', power: 4242, level: 9 }, C.key);
  await sleep(2300);
  const h1 = await call('GET', '/health');
  ok(h1.j.db.supabase.lastError || h1.j.db.pendingWrites > 0, 'ошибка записи зафиксирована в /health', h1.j.db);
  for (let i = 0; i < 20 && ((await call('GET', '/health')).j.db.pendingWrites > 0); i++) await sleep(500);
  ok((await call('GET', '/health')).j.db.pendingWrites === 0, 'после восстановления БД очередь записи сброшена');

  console.log('\n[8] Рестарт сервера: ничего не потеряно');
  await sleep(1800);
  await stopServer();
  const t = m.tables;
  ok(Object.keys(t.profiles || {}).length >= 5 && t.profiles[C.id].data.power === 4242, 'профили в Supabase (в т.ч. записанный в момент сбоя)');
  ok(t.clans && t.clans.clan_t1_abcd && t.clans.clan_t1_abcd.data.members.length === 2, 'клан и его участники в Supabase');
  ok(t.saves && t.saves[A.id] && t.saves[A.id].rev === 2 && !JSON.stringify(t.saves[A.id]).includes(A.key), 'сохранение в Supabase, ключ хранится только как хеш');
  startServer();
  ok(await waitReady(), 'сервер поднялся после рестарта');
  const rt2 = await call('GET', '/rating?by=power&limit=100');
  ok(rt2.j.list.length === 6 && rt2.j.list.some(p => p.id === C.id && p.power === 4242), 'рейтинг восстановлен целиком', rt2.j.list.length);
  const top2 = await call('GET', '/clans/top');
  ok(top2.j.list.some(c => c.id === 'clan_t1_abcd' && c.members === 2), 'клан и участники восстановлены');
  ok((await call('GET', '/clans/mymembership?id=' + A.id)).j.clanId === 'clan_t1_abcd', 'членство восстановлено');
  ok((await call('POST', '/players/upsert', { id: A.id, name: 'Взлом', power: 1 }, 'wrong-key-0123456789ab')).s === 403, 'привязка ключа пережила рестарт');
  ok((await call('GET', '/saves/' + A.id, null, A.key)).j.rev === 2, 'облачное сохранение читается после рестарта');
  const bossAfter = await call('GET', '/clans/clan_t1_abcd?playerId=' + A.id, null, A.key);
  ok(bossAfter.j.clan.bossDefeatedThisWeek === true, 'состояние босса пережило рестарт');

  console.log('\n[9] WebSocket-рассылка');
  const events = [];
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?clanId=clan_t1_abcd');
  ws.onmessage = e => events.push(JSON.parse(e.data));
  await sleep(500);
  ok(events.length && events[0].type === 'clan_state' && events[0].clan.id === 'clan_t1_abcd', 'при подключении приходит снимок клана');
  ok(events[0].clan.applicants === undefined && events[0].clan.actClaimed === undefined, 'в рассылке нет персональных полей (клиент не затрёт локальные данные)');
  await call('POST', '/clans/clan_t1_abcd/donate', { player: { id: B.id, name: B.name }, count: 1 }, B.key);
  await sleep(400);
  ok(events.some(e => e.event && e.event.kind === 'donate'), 'действие участника рассылается по WebSocket');
  ws.close();

  // платежи VK Play: без секрета сервер просит повторить позже, с неверной подписью — отказывает (полные проверки — test/pay.js)
  const bill = await call('GET', '/vkplay/billing?uid=u1&sum=10&tid=t_777&merchant_param=' + encodeURIComponent('{}') + '&sign=bad');
  ok(bill.s === 200 && bill.j.status === 'error', 'vkplay/billing без верной подписи ничего не принимает');
  console.log('\n[9b] Панель аналитики: /admin/stats');
  await call('POST', '/analytics', { playerId: A.id, name: A.name, event: 'login', level: 10, power: 500, sessionMs: 120000 });
  await call('POST', '/analytics', { playerId: B.id, name: B.name, event: 'battle_win', level: 14, power: 900, sessionMs: 60000 });
  const adm0 = await fetch(BASE + '/admin/stats'); ok(adm0.status === 403, 'без ключа /admin/stats закрыт');
  const adm1 = await fetch(BASE + '/admin/stats?key=wrong'); ok(adm1.status === 403, 'с неверным ключом закрыт');
  const adm2 = await fetch(BASE + '/admin/stats', { headers: { 'x-api-key': 'adm-key-123' } });
  const ad = await adm2.json();
  ok(adm2.status === 200 && ad.ok, 'с верным ключом (заголовок x-api-key) данные отдаются');
  const pre = await fetch(BASE + '/admin/stats', { method: 'OPTIONS', headers: { 'Access-Control-Request-Headers': 'x-api-key', Origin: 'https://x.example' } });
  ok((pre.headers.get('access-control-allow-headers') || '').includes('x-api-key'), 'CORS разрешает заголовок x-api-key (дашборд с другого домена)');
  ok(ad.totals.players >= 5 && ad.totals.clans === 2 && ad.totals.withClan >= 3, 'сводка: игроки, кланы, игроки в кланах', ad.totals);
  ok(ad.activity.online >= 3 && ad.activity.dau >= 3, 'активность: онлайн / DAU считаются по последнему визиту', ad.activity);
  ok(ad.players.some(p => p.id === 'legacy_1' && p.createdAt === null) && ad.players.some(p => p.id === A.id && p.createdAt > 0), 'дата первого визита: у новых есть, у старых записей null');
  ok(ad.registrations.length === 30 && ad.registrations.reduce((s, r) => s + r.count, 0) >= 3, 'регистрации по дням за 30 дней');
  const cl = ad.clans.find(c => c.id === 'clan_t1_abcd');
  ok(cl && cl.members === 2 && cl.leader && cl.memberList.length === 2 && cl.bossDefeated === true, 'клан: состав, лидер, босс', cl && { m: cl.members, l: cl.leader });
  ok(ad.players.find(p => p.id === A.id).hasSave === true && ad.players.find(p => p.id === A.id).saveScore > 0, 'у игрока видно облачное сохранение и его счёт');
  ok(ad.players.find(p => p.id === A.id).clanName === 'Стражи Зари', 'у игрока указан его клан');
  ok(Array.isArray(ad.problems) && ad.server.db.backend === 'supabase', 'блок проблем данных и диагностика сервера');
  ok(ad.events.byType.login === 1 && ad.events.byType.battle_win === 1 && ad.events.sessionAvgMs === 90000, 'события: типы и средняя длительность сессии', ad.events);
  ok(!JSON.stringify(ad).includes('keyHash') && !JSON.stringify(ad).includes(A.key), 'в сводке нет ключей и хешей игроков');
  console.log('\n[9c] Сброс привязки устройства (поддержка): потерян ключ / другое окно с тем же id');
  const K2 = 'newdevice-0123456789abcdef';
  const lost = await call('POST', '/players/upsert', { id: A.id, name: A.name, power: 500, level: 10 }, K2);
  ok(lost.s === 403 && lost.j.error === 'bad_key', 'ДО сброса: другое окно с тем же id получает 403 bad_key (как в игре — «не сохраняется»)', lost);
  ok((await call('PUT', '/saves/' + A.id, { data: { v: 1 }, score: 999 }, K2)).s === 403, 'и облако: 403');
  const af = await (await fetch(BASE + '/admin/stats', { headers: { 'x-api-key': 'adm-key-123' } })).json();
  ok(af.authFails.some(f => f.id === A.id && f.code === 'bad_key' && f.count >= 2), 'в сводке видно, у кого отказы доступа 403 (кого чинить)', af.authFails);
  ok((await call('POST', '/admin/unbind', { playerId: A.id })).s === 403, 'сброс без ключа админки запрещён');
  const unb = await fetch(BASE + '/admin/unbind', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': 'adm-key-123' }, body: JSON.stringify({ playerId: A.id }) });
  const ub = await unb.json();
  ok(unb.status === 200 && ub.unboundProfile === true && ub.unboundSave === true, 'с ключом админки привязка профиля и сохранения сброшена', ub);
  const afAfter = await (await fetch(BASE + '/admin/stats', { headers: { 'x-api-key': 'adm-key-123' } })).json();
  ok(!afAfter.authFails.some(f => f.id === A.id), 'после сброса игрок исчезает из списка отказов');
  ok((await fetch(BASE + '/admin/unbind', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': 'adm-key-123' }, body: JSON.stringify({ playerId: 'nobody_x' }) })).status === 404, 'несуществующий игрок → 404');
  const gs = await call('GET', '/saves/' + A.id, null, K2);
  ok(gs.s === 200 && gs.j.data && gs.j.score > 0, 'новое окно получает своё СТАРОЕ сохранение (прогресс не потерян) и закрепляет ключ', gs.s);
  ok((await call('POST', '/players/upsert', { id: A.id, name: A.name, power: 500, level: 10 }, K2)).s === 200, 'рейтинг и действия снова работают с новым ключом');
  ok((await call('POST', '/players/upsert', { id: A.id, name: 'x', power: 1, level: 1 }, A.key)).s === 403, 'прежний ключ после сброса больше не действует');
  ok((await call('PUT', '/saves/' + A.id, { data: { v: 1, again: true }, score: 999 }, K2)).s === 200, 'облачное сохранение снова пишется');
  A.key = K2;
  const adm9 = await (await fetch(BASE + '/admin/stats', { headers: { 'x-api-key': 'adm-key-123' } })).json();
  ok(adm9.players.find(p => p.id === A.id).keyBound === true, 'в сводке видно, привязан ли ключ');
  console.log('\n[10] Неверный ключ Supabase виден сразу');
  await stopServer();
  startServer({ SUPABASE_KEY: 'wrong-service-key' });
  await sleep(2500);
  const hb = await call('GET', '/health').catch(() => ({ j: null }));
  ok(hb.j && hb.j.ready === false && hb.j.db.loadError && /401/.test(hb.j.db.loadError), 'с неверным ключом сервер не «притворяется рабочим»: ready=false и причина в /health', hb.j && hb.j.db && hb.j.db.loadError);
  const rr = await call('GET', '/rating');
  ok(rr.s === 503, 'и не отдаёт пустой рейтинг вместо настоящего');
  await stopServer();

  console.log('\n[11] Таблица saves не создана: сервис не падает');
  await ctl({ missingTables: ['saves'] });
  startServer();
  ok(await waitReady(), 'сервер готов и без таблицы saves');
  ok((await call('GET', '/rating')).s === 200 && (await call('GET', '/clans/top')).s === 200, 'рейтинг и кланы работают');
  const nosv = await call('PUT', '/saves/' + A.id, { data: { v: 1 }, score: 1 }, A.key);
  ok(nosv.s === 503 && nosv.j.error === 'saves_unavailable', 'облачное сохранение честно отвечает 503 saves_unavailable', nosv);
  ok((await call('GET', '/health')).j.db.cloudSaves === 'table_missing', '/health показывает причину');
  await stopServer();
  startServer({ ANALYTICS_KEY: '' });
  await waitReady();
  ok((await fetch(BASE + '/admin/stats', { headers: { 'x-api-key': 'anything' } })).status === 403, 'без ANALYTICS_KEY админка выключена (а не открыта всем)');
  await stopServer();
  m.srv.close();
  console.log('\nИтого: ' + pass + ' ✔, ' + fail + ' ✘');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); if (child) child.kill(); process.exit(2); });
