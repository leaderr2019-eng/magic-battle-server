// VK Games: подпись параметров запуска, платёжные уведомления и сквозной сценарий через HTTP. Запуск: node test/vk.js
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const SECRET = 'wvl68m4dR1UpLrVRli', APP = '6736218', PORT = 34571, BASE = 'http://127.0.0.1:' + PORT;
process.env.VK_SECRET = SECRET; process.env.VK_APP_ID = APP;
const vk = require('../vk');

let pass = 0, fail = 0;
const ok = (c, n, i) => { if (c) { pass++; console.log('  ✔ ' + n); } else { fail++; console.log('  ✘ ' + n + (i !== undefined ? ' → ' + JSON.stringify(i) : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* независимая реализация алгоритма из документации (PHP-вариант) — чтобы тест не проверял код сам на себе */
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const phpSig = params => md5(Object.keys(params).filter(k => k !== 'sig').sort().map(k => k + '=' + params[k]).join('') + SECRET);
const form = params => new URLSearchParams(Object.assign({}, params, { sig: phpSig(params) })).toString();

async function http(method, p, body, headers) {
  const r = await fetch(BASE + p, { method, headers: headers || {}, body });
  let j = null; try { j = await r.json(); } catch (e) { /* */ }
  return { s: r.status, j };
}
const jsonPost = (p, o, key) => http('POST', p, JSON.stringify(o), Object.assign({ 'Content-Type': 'application/json' }, key ? { 'x-player-key': key } : {}));
const vkPost = params => http('POST', '/vk/payments', form(params), { 'Content-Type': 'application/x-www-form-urlencoded' });

(async () => {
  console.log('\n[1] Подпись параметров запуска');
  // вектор из документации VK (раздел «Подпись параметров запуска», пример на JavaScript)
  const good = 'vk_user_id=494075&vk_app_id=6736218&vk_is_app_user=1&vk_are_notifications_enabled=1&vk_language=ru&vk_access_token_settings=&vk_platform=android&sign=htQFduJpLxz7ribXRZpDFUH-XEUhC9rBPTJkjUFEkRA';
  const v = vk.verifyLaunchParams('?' + good);
  ok(v.ok && v.uid === '494075' && v.platform === 'android', 'пример из документации принят', v);
  ok(!vk.verifyLaunchParams(good.replace('494075', '494076')).ok, 'подмена vk_user_id отклонена');
  ok(vk.verifyLaunchParams(good.replace('htQF', 'XXXX')).reason === 'bad_sign', 'подделанная подпись отклонена');
  ok(vk.verifyLaunchParams(good + '&vk_extra=1').reason === 'bad_sign', 'лишний vk_-параметр меняет подпись → отклонено');
  ok(vk.verifyLaunchParams(good.replace(/&sign=.*/, '')).reason === 'bad_params', 'без sign отклонено');
  ok(vk.verifyLaunchParams('').reason === 'bad_params', 'пустая строка отклонена');
  ok(vk.deriveKey('1') !== vk.deriveKey('2') && vk.deriveKey('1') === vk.deriveKey('1'), 'ключ игрока стабилен и различен для разных uid');

  console.log('\n[2] Запуск сервера');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT, DATA_DIR: path.join(os.tmpdir(), 'mb-vk-' + Date.now()), SUPABASE_URL: '', SUPABASE_KEY: '', RATE_GET: 100000, RATE_POST: 100000 }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) { try { const r = await http('GET', '/health'); ready = !!(r.j && r.j.ready); } catch (e) { /* */ } if (!ready) await sleep(100); }
  ok(ready, 'сервер готов');

  try {
    console.log('\n[3] POST /auth/vk');
    const a1 = await jsonPost('/auth/vk', { params: good });
    ok(a1.s === 200 && a1.j.playerId === 'vk_494075' && a1.j.key === vk.deriveKey('494075'), 'верные параметры → playerId и ключ', a1);
    const a2 = await jsonPost('/auth/vk', { params: good.replace('494075', '1') });
    ok(a2.s === 403 && a2.j.reason === 'bad_sign', 'чужой uid с чужой подписью → 403', a2);
    const a3 = await jsonPost('/auth/vk', { params: 'vk_user_id=1' });
    ok(a3.s === 403, 'параметры без подписи → 403');
    const KEY = a1.j.key, PID = a1.j.playerId;
    const wrong = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': 'not-the-key-not-the-key-1234' });
    ok(wrong.s === 403, 'чужой ключ не открывает заказы игрока', wrong);

    console.log('\n[4] get_item');
    const base = { app_id: APP, lang: 'ru_RU', notification_type: 'get_item', order_id: '2044594', receiver_id: '494075', user_id: '494075', version: '5.132' };
    const g1 = await vkPost(Object.assign({ item: 'gems_550' }, base));
    ok(g1.j.response && g1.j.response.price === 28 && g1.j.response.item_id === 'gems_550' && g1.j.response.title === '550 изумрудов', 'название и цена в голосах', g1.j);
    ok(g1.j.response.title.length <= 48 && g1.j.response.expiration >= 600, 'title ≤ 48 символов, expiration в допустимых пределах');
    const g2 = await vkPost(Object.assign({ item: 'gems_550' }, base, { lang: 'en_US', notification_type: 'get_item_test' }));
    ok(g2.j.response && g2.j.response.title === '550 Emeralds', 'тестовое уведомление и английский язык', g2.j);
    const g3 = await vkPost(Object.assign({ item: 'nope' }, base));
    ok(g3.j.error && g3.j.error.error_code === 20 && g3.j.error.critical === true, 'неизвестный товар → ошибка 20', g3.j);
    const bad = await http('POST', '/vk/payments', new URLSearchParams(Object.assign({ item: 'gems_550' }, base, { sig: 'deadbeef' })).toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
    ok(bad.s === 200 && bad.j.error && bad.j.error.error_code === 10, 'неверная подпись → ошибка 10', bad);
    const wrongApp = await vkPost(Object.assign({ item: 'gems_550' }, base, { app_id: '1' }));
    ok(wrongApp.j.error && wrongApp.j.error.error_code === 11, 'чужой app_id → ошибка 11', wrongApp.j);
    const cyr = await vkPost(Object.assign({ item: 'гems_550 +' }, base));
    ok(cyr.j.error && cyr.j.error.error_code === 20, 'кириллица и «+» в параметрах декодируются и проверяются без падения', cyr.j);

    console.log('\n[5] order_status_change');
    const ord = { app_id: APP, date: '1656358147', item: 'gems_550', item_price: '28', notification_type: 'order_status_change', order_id: '777001', receiver_id: '494075', status: 'chargeable', user_id: '494075', version: '5.132' };
    const p1 = await vkPost(ord);
    ok(p1.j.response && p1.j.response.order_id === 777001 && p1.j.response.app_order_id === 777001, 'оплата принята, app_order_id возвращён', p1.j);
    const pend = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': KEY });
    ok(pend.j.list.length === 1 && pend.j.list[0].productId === 'gems_550', 'заказ виден клиенту через /pay/pending', pend.j);
    const p2 = await vkPost(ord);
    const pend2 = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': KEY });
    ok(p2.j.response && p2.j.response.order_id === 777001 && pend2.j.list.length === 1, 'повтор уведомления: тот же ответ, товар не дублируется');
    const ackR = await jsonPost('/pay/ack', { playerId: PID, orderId: pend.j.list[0].orderId }, KEY);
    const pend3 = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': KEY });
    ok(ackR.s === 200 && pend3.j.list.length === 0, 'после /pay/ack заказ исчезает');
    const p3 = await vkPost(Object.assign({}, ord, { notification_type: 'order_status_change_test', order_id: '777001' }));
    const pend4 = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': KEY });
    ok(p3.j.response && pend4.j.list.length === 1, 'тестовый заказ с тем же order_id — отдельный заказ (тестеры получают товар)', pend4.j);
    const p4 = await vkPost(Object.assign({}, ord, { order_id: '777002', item: 'gems_9' }));
    ok(p4.j.error && p4.j.error.error_code === 20, 'оплата неизвестного товара → ошибка 20', p4.j);

    console.log('\n[6] Герой: повторная покупка и возврат');
    const hero = { app_id: APP, date: '1656358147', item: 'hero_archer', item_price: '43', notification_type: 'order_status_change', order_id: '888001', receiver_id: '494075', status: 'chargeable', user_id: '494075', version: '5.132' };
    ok((await vkPost(hero)).j.response, 'герой куплен');
    const again = await vkPost(Object.assign({}, hero, { order_id: '888002' }));
    ok(again.j.error && again.j.error.error_code === 21 && again.j.error.critical === true, 'второй раз тот же герой → ошибка 21 (заказ отменяется, голоса не списываются)', again.j);
    const ref = await vkPost(Object.assign({}, hero, { status: 'refunded' }));
    ok(ref.j.response && ref.j.response.order_id === 888001, 'возврат принят');
    const pend5 = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': KEY });
    ok(!pend5.j.list.some(o => o.productId === 'hero_archer'), 'возвращённый заказ не выдаётся клиенту');
    const rebuy = await vkPost(Object.assign({}, hero, { order_id: '888003' }));
    ok(rebuy.j.response, 'после возврата героя можно купить снова');

    console.log('\n[7] Заказы другого игрока');
    const otherOrd = await vkPost(Object.assign({}, ord, { order_id: '777100', user_id: '5', receiver_id: '5' }));
    const pendMe = await http('GET', '/pay/pending?playerId=' + PID, null, { 'x-player-key': KEY });
    ok(otherOrd.j.response && !pendMe.j.list.some(o => o.orderId === 'vk_777100'), 'заказ другого user_id не попадает к этому игроку');
  } finally {
    child.kill('SIGTERM');
  }
  console.log('\n' + pass + ' пройдено, ' + fail + ' не пройдено');
  if (fail) console.log(out.slice(-1500));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
