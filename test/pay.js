// Проверка платежей без сети: подпись, идемпотентность, сопоставление заказа
'use strict';
process.env.DATA_DIR = require('os').tmpdir() + '/mb-pay-' + Date.now();
process.env.VKPLAY_SECRET = 'testsecret'; process.env.VKPLAY_GMRID = '1';
delete process.env.SUPABASE_URL; delete process.env.SUPABASE_KEY;
const crypto = require('crypto');
const store = require('../store'); const pay = require('../pay');
let pass = 0, fail = 0;
const ok = (c, n, i) => { if (c) { pass++; console.log('  ✔ ' + n); } else { fail++; console.log('  ✘ ' + n + (i !== undefined ? ' → ' + JSON.stringify(i) : '')); } };
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
(async () => {
  await store.start(); await pay.load();
  // пример из документации: подпись = md5(отсортированные key=value + секрет)
  const sign = pay.signParams({ uid: '596343600', sum: '120.5', tid: '51aa3c7d-a32b-45ec-973e-10e6e9f70851', merchant_param: '{}' });
  ok(sign === md5('merchant_param={}sum=120.5tid=51aa3c7d-a32b-45ec-973e-10e6e9f70851uid=596343600testsecret'), 'формат подписи совпадает с документацией');
  // эмулируем VK Play: подменяем fetch
  global.fetch = async (url, opt) => ({ json: async () => ({ status: 'ok', url: 'https://pay.example/win' }) });
  const r = await pay.createOrder('vkp_77', '77', 'gems_550', '::ffff:8.8.8.8');
  ok(r.url && r.orderId, 'создан заказ и получен URL окна', r);
  let e = null; try { await pay.createOrder('vkp_77', '77', 'gems_1', '1.1.1.1'); } catch (x) { e = x; }
  ok(e && e.code === 'bad_product', 'неизвестный товар отклонён');
  const mk = (uid, tid, mp, goodSign) => { const q = new URLSearchParams({ uid, sum: '199', tid, merchant_param: mp }); q.set('sign', goodSign === false ? 'deadbeef' : pay.signParams({ uid, sum: '199', tid, merchant_param: mp })); return q; };
  const mp = JSON.stringify({ uid: '77', amount: 199, additional_param: r.orderId });
  ok((await pay.onNotification(mk('77', 't1', mp, false))).errcode === 5001, 'неверная подпись → 5001');
  ok(pay.pending('vkp_77').length === 0, 'без верной подписи ничего не зачислено');
  ok((await pay.onNotification(mk('77', 't1', mp))).status === 'ok', 'верное уведомление принято');
  ok(pay.pending('vkp_77').length === 1 && pay.pending('vkp_77')[0].productId === 'gems_550', 'заказ оплачен и ждёт выдачи');
  ok((await pay.onNotification(mk('77', 't1', mp))).status === 'ok' && pay.pending('vkp_77').length === 1, 'повтор уведомления не дублирует');
  ok((await pay.onNotification(mk('99', 't2', mp))).status === 'ok' && pay.pending('vkp_99').length === 0, 'чужой uid не получает заказ');
  await pay.ack('vkp_77', r.orderId);
  ok(pay.pending('vkp_77').length === 0, 'после подтверждения заказ не показывается');
  // платформенный аккаунт, к которому раньше привязался случайный ключ, должен принять ключ, выведенный сервером
  store.setKeyDeriver(id => { const m = /^vkp_(\d+)$/.exec(id); return m ? pay.deriveKey(m[1]) : null; });
  const good = pay.deriveKey('500');
  let bad = null; try { store.requireAuth('vkp_500', 'randomkey-randomkey-1234'); } catch (x) { bad = x; }
  ok(bad && bad.code === 'bad_key', 'случайный ключ для платформенного аккаунта отклоняется');
  ok(store.requireAuth('vkp_500', good).ok, 'выведенный сервером ключ принимается');
  store.getPlayer; const pl = store.players.get('vkp_500'); pl.keyHash = 'aa'.repeat(32);   // имитируем старую привязку чужого ключа
  ok(store.requireAuth('vkp_500', good).ok && pl.keyHash !== 'aa'.repeat(32), 'старая привязка перезаписывается выведенным ключом');
  // GAS: подпись по uid, hash, ip и appid; ответ ok / ошибка
  let seen = null;
  global.fetch = async url => { seen = String(url); return { json: async () => (/hash=GOOD/.test(seen) ? { status: 'ok' } : { status: 'error', errcode: 10, errmsg: 'gas_otp_error' }) }; };
  const g1 = await pay.verifyToken('500', 'GOOD', '::ffff:8.8.4.4');
  ok(g1.ok, 'GAS: верный токен принят');
  const expectSign = md5('appid=1hash=GOODip=8.8.4.4uid=500testsecret');
  ok(seen.indexOf('/app/1/gas?') > 0 && seen.indexOf('sign=' + expectSign) > 0, 'GAS: подпись = md5(appid,hash,ip,uid + секрет)', seen);
  const g2 = await pay.verifyToken('500', 'BAD', '8.8.4.4');
  ok(!g2.ok && g2.error === 'gas_otp_error', 'GAS: неверный токен отклонён');
  ok(!(await pay.verifyToken('abc', 'GOOD', '1.1.1.1')).ok, 'GAS: некорректный uid отклонён без запроса');
  // Пикабу: JWT HS256
  const pkb = require('../pkb');
  const b64u = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const jwt = (payload, secret, alg) => { const h = b64u({ typ: 'JWT', alg: alg || 'HS256' }), p = b64u(payload); return h + '.' + p + '.' + crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url'); };
  const good1 = jwt({ id: 'abc123', isAuthorized: true, name: 'X', avatar: '' }, 'pkbsecret');
  ok(pkb.verifySigned(good1, 'pkbsecret') && pkb.verifySigned(good1, 'pkbsecret').id === 'abc123', 'Пикабу: верная подпись принята');
  ok(pkb.verifySigned(good1, 'другой') === null, 'Пикабу: чужой ключ отклонён');
  ok(pkb.verifySigned(good1.slice(0, -2) + 'AA', 'pkbsecret') === null, 'Пикабу: подделанная подпись отклонена');
  ok(pkb.verifySigned(jwt({ id: 'a', isAuthorized: true }, 'pkbsecret', 'none'), 'pkbsecret') === null, 'Пикабу: алгоритм не HS256 отклонён');
  const forged = good1.split('.'); forged[1] = b64u({ id: 'victim', isAuthorized: true }); 
  ok(pkb.verifySigned(forged.join('.'), 'pkbsecret') === null, 'Пикабу: подмена id в payload отклонена');
  console.log('\nИтого pay: ' + pass + ' ✔, ' + fail + ' ✘'); process.exit(fail ? 1 : 0);
})();
