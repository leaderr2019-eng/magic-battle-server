/**
 * Пикабу Игры: проверка подписанных данных игрока (sdk.player.getSignedData() — JWT HS256 по секретному ключу игры).
 * Подтверждённый аккаунт получает ключ, выведенный сервером, — одинаковый на всех устройствах игрока.
 *
 * Переменная окружения: PIKABU_SECRET — «Секретный ключ» игры из Студии Пикабу Игры (хранить только на сервере).
 */
'use strict';
const crypto = require('crypto');
const SECRET = String(process.env.PIKABU_SECRET || '').trim();

const b64uJson = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** Возвращает payload ({id, isAuthorized, name, avatar}) или null, если подпись неверна. */
function verifySigned(signedData, secret) {
  secret = secret === undefined ? SECRET : secret;
  if (!secret || typeof signedData !== 'string' || signedData.length > 4000) return null;
  const parts = signedData.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = b64uJson(parts[0]);
    if (!header || header.alg !== 'HS256') return null;                            // другие алгоритмы (в том числе none) не принимаем
    const expect = crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest('base64url');
    const a = Buffer.from(expect, 'utf8'), b = Buffer.from(parts[2], 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = b64uJson(parts[1]);
    return payload && typeof payload === 'object' ? payload : null;
  } catch (e) { return null; }
}

const deriveKey = id => crypto.createHmac('sha256', SECRET).update('pkb-player-key:' + id).digest('hex').slice(0, 48);

module.exports = { verifySigned, deriveKey, configured: () => !!SECRET };
