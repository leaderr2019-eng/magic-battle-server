'use strict';
// Bounded client-attested ads. These tickets prevent bulk/replayed grants, but
// cannot prove an ad was watched on SDKs without provider-signed completion.
const {MB}=require('./boss-engine'),crypto=require('node:crypto');
const check=(v,code)=>{if(!v)throw Object.assign(Error(code),{status:409,code});};
function state(s,now){const day=MB.adsDayKey(now);if(!s.ads||s.ads.date!==day)s.ads={date:day,n:0,potN:0};return s.ads;}
function begin(s,a,now){
  check(['sparks','pot'].includes(a.reward),'bad_ad_reward');const ads=state(s,now),pot=a.reward==='pot';
  check((pot?ads.potN||0:ads.n||0)<(pot?MB.SHOP.ads.potPerDay:MB.SHOP.ads.perDay),'ad_limit');
  check(!s._adTicket||s._adTicket.expiresAt<=now,'ad_pending');
  check(!s._adLastAt||now-s._adLastAt>=3000,'ad_cooldown');
  const ticket={id:crypto.randomUUID(),reward:a.reward,assignedDay:ads.date,notBefore:now+3000,expiresAt:now+30*60000};
  s._adTicket=ticket;return ticket;
}
function claim(s,a,now){
  const t=s._adTicket;check(t&&t.id===a.ticketId,'ad_ticket_missing');
  check(a.rewarded===true,'ad_not_rewarded');check(now>=t.notBefore&&now<=t.expiresAt,'ad_ticket_time');
  const ads=state(s,now),pot=t.reward==='pot',k=pot?'potN':'n',cap=pot?MB.SHOP.ads.potPerDay:MB.SHOP.ads.perDay;
  // Day rollover is evaluated at claim time. Existing daily limits still apply.
  check((ads[k]||0)<cap,'ad_limit');ads[k]=(ads[k]||0)+1;
  if(pot){const p=MB.SHOP.ads.potType;check(Number.isSafeInteger(s.potions?.[p])&&s.potions[p]<1e9,'currency_limit');s.potions[p]++;}else{check(Number.isSafeInteger(s.sparks)&&s.sparks<=1e9-MB.SHOP.ads.reward,'currency_limit');s.sparks+=MB.SHOP.ads.reward;}
  delete s._adTicket;s._adLastAt=now;return {kind:t.reward,verification:'client_attested',amount:pot?1:MB.SHOP.ads.reward};
}
function cancel(s,a,now){check(s._adTicket?.id===a.ticketId,'ad_ticket_missing');delete s._adTicket;s._adLastAt=now;}
module.exports={begin,claim,cancel};
