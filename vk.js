/**
 * VK Games (мини-приложения ВКонтакте, каталог vk.ru/games): единый аккаунт и платежи голосами.
 * Документация: dev.vk.ru → «Подпись параметров запуска» (games/development/parameters-sign)
 *               и «Платежи голосами» (api/payments/notifications/*).
 *
 * Переменные окружения:
 *   VK_SECRET   «Защищённый ключ» (Secure key) игры: кабинет VK → игра → Разработка → Ключи доступа. Только на сервере (Render).
 *               Один и тот же ключ подписывает параметры запуска и платёжные уведомления.
 *   VK_APP_ID   id игры (по умолчанию 54930054)
 *   VK_SIGN_MAX_AGE_SEC  необязательно: не принимать параметры запуска старше N секунд (по умолчанию 0 = не проверять,
 *               потому что при перезагрузке страницы VK отдаёт те же параметры)
 *   VK_ASSETS_BASE  адрес клиента (для картинки товара в окне покупки), по умолчанию GitHub Pages игры
 *
 * Порядок платежа: клиент → VKWebAppShowOrderBox(item) → VK зовёт POST /vk/payments (get_item: название и цена в голосах;
 * order_status_change: оплата подтверждена) → сервер записывает заказ как «оплачен» → клиент забирает его через
 * GET /pay/pending, начисляет товар и подтверждает POST /pay/ack (те же методы, что и у VK Play).
 */
'use strict';
const crypto = require('crypto');
const pay = require('./pay');
const v3=require('./payments-v3');

const APP_ID = String(process.env.VK_APP_ID || '54930054').trim();
const SECRET = String(process.env.VK_SECRET || '').trim();
const MAX_AGE = Math.max(0, +process.env.VK_SIGN_MAX_AGE_SEC || 0);
const ASSETS = String(process.env.VK_ASSETS_BASE || 'https://leaderr2019-eng.github.io/magic-battle-gh/').replace(/\/?$/, '/');

const configured = () => !!SECRET;
const playerIdOf = uid => 'vk_' + String(uid);
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Каталог: цены в ГОЛОСАХ ВКонтакте (рубли в VK Games не принимаются). Идентификаторы товаров совпадают с pay.CATALOG и клиентом (MB.SHOP).
 *  ВАЖНО: цены в голосах должны совпадать с MB.SHOP.gems[].votes и MB.HEROES[].shop.votes в клиенте (core.js). */
const CATALOG = {
  gems_100:  { votes: 7,   ru: '100 изумрудов',  en: '100 Emeralds',  img: 'assets/ui/res_gems.png' },
  gems_550:  { votes: 28,  ru: '550 изумрудов',  en: '550 Emeralds',  img: 'assets/ui/res_gems.png' },
  gems_1200: { votes: 57,  ru: '1200 изумрудов', en: '1200 Emeralds', img: 'assets/ui/res_gems.png' },
  gems_3000: { votes: 129, ru: '3000 изумрудов', en: '3000 Emeralds', img: 'assets/ui/res_gems.png' },
  hero_archer: { votes: 43, ru: 'Герой: Ярра Огнецвет', en: 'Hero: Yarra Firebloom', hero: 'archer' },
  hero_boar:   { votes: 57, ru: 'Герой: Хрюндель',      en: 'Hero: Hryundel',         hero: 'boar' }
};

/* ---------- Проверка подписи параметров запуска ---------- */
/** Строка запуска (location.search без «?») → { ok, uid, reason }. Алгоритм — из документации VK:
 *  берём параметры vk_*, сортируем по имени, склеиваем key=value через «&» (значения URL-кодируются), HMAC-SHA256 ключом игры, base64url без «=». */
function verifyLaunchParams(search) {
  if (!SECRET) return { ok: false, reason: 'not_configured' };
  search = String(search || '').replace(/^\?/, '');
  if (!search || search.length > 4000) return { ok: false, reason: 'bad_params' };
  let sp; try { sp = new URLSearchParams(search); } catch (e) { return { ok: false, reason: 'bad_params' }; }
  const sign = sp.get('sign');
  const pairs = [];
  for (const [k, v] of sp.entries()) if (k.startsWith('vk_')) pairs.push([k, v]);
  if (!sign || !pairs.length) return { ok: false, reason: 'bad_params' };
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const qs = pairs.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  const expect = crypto.createHmac('sha256', SECRET).update(qs).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (!safeEq(expect, sign)) return { ok: false, reason: 'bad_sign' };
  const p = Object.fromEntries(pairs);
  if (String(p.vk_app_id || '') !== APP_ID) return { ok: false, reason: 'wrong_app' };
  if (!/^\d{1,20}$/.test(String(p.vk_user_id || '')) || p.vk_user_id === '0') return { ok: false, reason: 'no_user' };
  if (MAX_AGE) { const ts = +p.vk_ts; if (!ts || Date.now() / 1000 - ts > MAX_AGE) return { ok: false, reason: 'expired' }; }
  return { ok: true, uid: String(p.vk_user_id), platform: String(p.vk_platform || '') };
}

/** Ключ игрока: HMAC от секрета и uid — одинаков на всех устройствах, подобрать без секрета нельзя. */
const deriveKey = uid => crypto.createHmac('sha256', SECRET).update('vk-player-key:' + uid).digest('hex').slice(0, 48);

/* ---------- Платёжные уведомления ---------- */
const err = (code, msg, critical) => ({ error: { error_code: code, error_msg: msg, critical: !!critical } });
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex');

/** Подпись уведомления: параметры без sig по алфавиту, key=value без разделителей, + защищённый ключ, md5. */
function signNotification(params) {
  const str = Object.keys(params).filter(k => k !== 'sig').sort().map(k => k + '=' + params[k]).join('');
  return md5(str + SECRET);
}

/** body — сырая строка тела POST (application/x-www-form-urlencoded). Возвращает объект JSON-ответа для VK. */
let paymentQueue=Promise.resolve();
function onPayment(body){const task=paymentQueue.then(()=>paymentLocked(body));paymentQueue=task.catch(()=>{});return task;}
async function paymentLocked(body) {
  if (!SECRET) return err(2, 'not_configured', false);                                  // временная ошибка: VK повторит запрос
  const params = {};
  let sp; try { sp = new URLSearchParams(String(body || '')); } catch (e) { return err(11, 'bad_params', true); }
  for (const [k, v] of sp.entries()) params[k] = v;                                      // URLSearchParams декодирует «+» и %XX так же, как PHP
  if (!params.sig || !params.notification_type) return err(11, 'bad_params', true);
  if (!safeEq(signNotification(params), String(params.sig).toLowerCase())) { console.warn('[vk] неверная подпись уведомления'); return err(10, 'bad_sign', true); }
  if (String(params.app_id || '') !== APP_ID) return err(11, 'wrong_app', true);

  const isTest = /_test$/.test(params.notification_type);
  const type = params.notification_type.replace(/_test$/, '');
  const item = String(params.item || '');
  const prod = CATALOG[item];

  if (type === 'get_item') {
    if (!prod) return err(20, 'item_not_found', true);
    const en = /^en/i.test(params.lang || '');
    const r = { title: (en ? prod.en : prod.ru).slice(0, 48), price: prod.votes, item_id: item, expiration: 3600 };
    if (prod.img) r.photo_url = ASSETS + prod.img;
    return { response: r };
  }

  if (type === 'order_status_change') {
    if(!pay.ready())return err(2,'retry',false);
    const orderId = String(params.order_id || '');
    const uid = String(params.user_id || '');
    if (!/^\d{1,20}$/.test(orderId) || !/^\d{1,20}$/.test(uid)) return err(11, 'bad_params', true);
    const id = (isTest ? 'vkt_' : 'vk_') + orderId;                                      // тестовые order_id могут совпадать с боевыми
    const appOrderId = +orderId;                                                         // уникальный id заказа в приложении — берём id VK
    const ok = { response: { order_id: +orderId, app_order_id: appOrderId } };
    const playerId = playerIdOf(uid);
    const prev = pay.getOrder(id);

    if (params.status === 'chargeable') {
      if (prev) return ok;                                                               // повтор уведомления — тот же успешный ответ, товар второй раз не выдаём
      if (!prod) return err(20, 'item_not_found', true);
      if (prod.hero && pay.ownsHero(playerId, item)) return err(21, 'already_owned', true);   // VK отменит заказ, голоса не спишутся
      const o = { id, playerId, vkUid: uid, product: item, amount: +params.item_price || prod.votes, currency: 'VOTES', status: 'paid', tid: id, test: isTest, vkOrderId: orderId, createdAt: Date.now(), paidAt: Date.now(), paidSum: String(params.item_price || prod.votes) };
      if(v3.enabled(playerId))o.deliveryMode='server_v3';
      if (+params.item_price && +params.item_price !== prod.votes) console.warn('[vk] цена в заказе ' + params.item_price + ' ≠ каталогу ' + prod.votes + ' (item=' + item + ') — возможен устаревший кэш get_item');
      try { await pay.recordExternalOrder(o); } catch (e) { console.error('[vk] save', e.message); return err(2, 'retry', false); }
      return ok;
    }
    if (params.status === 'refunded') {                                                  // возврат инициирует поддержка VK; товар у игрока нужно снять вручную (см. README)
      if (prev && prev.status !== 'refunded') {
        const refunded={...prev,status:'refunded',refundedAt:Date.now()};
        console.warn('[vk] ВОЗВРАТ заказа ' + id + ' игрок ' + playerId + ' товар ' + item + ' — снимите товар вручную');
        try { await pay.recordExternalOrder(refunded); } catch (e) { return err(2, 'retry', false); }
      }
      return ok;
    }
    return err(11, 'bad_status', true);
  }
  return err(11, 'unsupported_notification', true);
}

module.exports = { verifyLaunchParams, deriveKey, onPayment, signNotification, playerIdOf, CATALOG, configured, APP_ID };

