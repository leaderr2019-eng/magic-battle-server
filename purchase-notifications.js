'use strict';
// Notifications are not part of entitlement delivery. All queued IDs are unique.
const crypto = require('crypto');
const db = require('./supabase');
const pkb = require('./pkb');
const products = Object.freeze({
  gems_100:'100 изумрудов', gems_550:'550 изумрудов', gems_1200:'1200 изумрудов', gems_3000:'3000 изумрудов',
  hero_archer:'Герой: Ярра Огнецвет', hero_yarra:'Герой: Ярра Огнецвет',
  hero_boar:'Герой: Хрюндель', hero_pig:'Герой: Хрюндель', hero_hryundel:'Герой: Хрюндель'
});
const platforms={vk_play:'VK Play',vk_games:'ВКонтакте',yookassa:'ЮKassa (RuStore / браузер)',pikabu:'Пикабу Игры',yandex:'Яндекс Игры'};
const marker='astoria-notify-v1';
const clean = (x,n=120) => String(x??'').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,n);
const configured = () => db.enabled && /^\d+:[A-Za-z0-9_-]+$/.test(process.env.TELEGRAM_BOT_TOKEN||'') && /^-?\d+$/.test(process.env.TELEGRAM_CHAT_ID||'');
const ignoredYandex = id => (process.env.TELEGRAM_YANDEX_TEST_PLAYERS||'').split(',').map(s=>s.trim()).includes(id);
async function enqueue(platform,id,player,product,amount=null,currency=null) {
  if(!db.enabled) throw new Error('notification_storage_unavailable');
  if(!Object.hasOwn(platforms,platform)||!Object.hasOwn(products,product)||!id||!player) throw new Error('invalid_notification');
  await db.rpc('astoria_notify_enqueue',{p_id:platform+':'+id,p_platform:platform,p_player:player,p_product:product,p_amount:amount==null?null:String(amount),p_currency:currency});
  wake();
}
async function fromPikabu(signedData) {
  const p=pkb.verifySigned(signedData);
  // Only SDK-signed new purchases with an explicit live-mode flag; old permanent goods are not rebroadcast.
  if(!p||typeof p.purchaseId!=='string'||p.purchaseId.length<1||p.purchaseId.length>200||
     typeof p.playerId!=='string'||p.playerId.length<1||p.playerId.length>200||
     !Object.hasOwn(products,p.productId)||typeof p.isTestPurchase!=='boolean') return false;
  if(p.isTestPurchase||p.developerPayload!==marker) return true;
  await enqueue('pikabu',p.purchaseId,p.playerId,p.productId);
  return true;
}
function format(row,name) {
  if(row.platform==='test') return '✅ Heroes of Astoria: Magic Battle — Telegram подключён. Это тестовое сообщение, не покупка.';
  let total=row.amount==null?'Не передана площадкой':clean(row.amount)+(row.currency==='RUB'?' ₽':row.currency==='VOTES'?' голосов':' '+clean(row.currency));
  const title=row.platform==='yandex'?'🧾 Подтверждённая покупка (Яндекс)':'💰 Новая покупка!';
  return [title,'Heroes of Astoria: Magic Battle','','Площадка: '+(platforms[row.platform]||clean(row.platform)),
    'Товар: '+(products[row.product]||clean(row.product)), 'Сумма: '+total,
    'Игрок: '+(clean(name,50)||'не указан'),'Номер: '+crypto.createHash('sha256').update(row.id).digest('hex').slice(0,12),
    'Время: '+new Date(row.created_at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+' МСК',
    ...(row.platform==='yandex'?['Примечание: SDK не различает тестовые и реальные платежи.']:[])].join('\n');
}
async function sendMessage(text) {
  // Never log a fetch exception containing a secret-bearing URL.
  let response, body;
  try {
    response=await fetch('https://api.telegram.org/bot'+process.env.TELEGRAM_BOT_TOKEN+'/sendMessage',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({chat_id:process.env.TELEGRAM_CHAT_ID,text}),signal:AbortSignal.timeout(10000)});
    body=await response.json();
  } catch { throw Object.assign(new Error('telegram_network'),{delay:30}); }
  if(!response.ok||body?.ok!==true) throw Object.assign(new Error('telegram_http_'+response.status),{delay:Math.max(30,Number(body?.parameters?.retry_after)||0)});
}
let running=false,timer=null;
async function drain() {
  if(running||!configured()) return;
  running=true;
  try {
    for(let i=0;i<20;i++){
      const lease=crypto.randomUUID();
      const rows=await db.rpc('astoria_notify_claim',{p_lease:lease});
      const row=rows?.[0]; if(!row) break;
      let error=null, delay=30;
      try {
        if(row.platform!=='yandex'||!ignoredYandex(row.player_id)){
          let profile; try { profile=await db.selectOne('profiles',row.player_id,'data'); } catch {}
          await sendMessage(format(row,profile?.data?.name));
        }
      } catch(e) { error=e.message; delay=Math.max(e.delay||0,Math.min(3600,15*2**Math.min(row.attempts,8))); }
      await db.rpc('astoria_notify_finish',{p_id:row.id,p_lease:lease,p_ok:!error,p_delay:delay,p_error:error||''});
      if(error) {console.warn('[telegram-purchases]',error); break;}
    }
  } catch { console.warn('[telegram-purchases] queue unavailable'); }
  finally { running=false; }
}
function wake(){if(configured()) setImmediate(()=>{void drain();});}
function start(){
  if(timer||!configured())return;
  console.info('[telegram-purchases] enabled');
  timer=setInterval(drain,5000);timer.unref();
  // A single clearly labelled setup message, persisted across restarts.
  db.rpc('astoria_notify_enqueue',{p_id:'test:telegram-setup-v1',p_platform:'test',p_player:'setup',p_product:'setup',p_amount:null,p_currency:null})
    .then(wake).catch(()=>console.warn('[telegram-purchases] setup test queue unavailable'));
  wake();
}
async function test(){if(!configured())throw new Error('telegram_not_configured'); await sendMessage('✅ Heroes of Astoria: Magic Battle — тест Telegram. Это не покупка.');}
module.exports={enqueue,fromPikabu,format,start,configured,test,marker};
