'use strict';
const vm=require('vm'), fs=require('fs'), assert=require('node:assert/strict');
const code=fs.readFileSync(__dirname+'/client/js/yandex-games.js','utf8');
const players={getUniqueID:()=> 'tester-ya',isAuthorized:()=>true,signature:'mock-signature'};
let flags={rewardedads:'true',interstitialads:'true',adinterval:'10'}, sdkEvents={}, consumed=[], calls=[], fakeNow=1000000, rewardBehavior='complete';
const sdk={
  environment:{i18n:{lang:'en'}}, getFlags:async()=>flags,getPlayer:async()=>players,
  on:(k,fn)=>sdkEvents[k]=fn, features:{LoadingAPI:{ready:()=>calls.push('ready')},GameplayAPI:{start:()=>calls.push('start'),stop:()=>calls.push('stop')}},
  getPayments:async()=>({getCatalog:async()=>[{id:'gems_100',price:'49 YAN'}],getPurchases:async()=>({signature:'purchase-list'}),consumePurchase:async token=>consumed.push(token)}),
  isAvailableMethod:async()=>true,leaderboards:{setScore:async(id,n)=>calls.push([id,n])},
  adv:{showRewardedVideo:({callbacks:c})=>{c.onOpen();if(rewardBehavior==='complete'){c.onRewarded();c.onRewarded();} c.onClose();},showFullscreenAdv:({callbacks:c})=>{c.onOpen();c.onClose(true);}}
};
class MockDate extends Date {static now(){return fakeNow;}}
const ctx={console,Date:MockDate,Promise,AbortController,setTimeout,clearTimeout,document:{addEventListener(){},hidden:false},location:{reload(){}},fetch:async(url,opts)=>{
  const data=url.endsWith('/status')?{ok:true,available:true}:url.endsWith('/auth/yandex')?{ok:true,playerId:'ya_'+'a'.repeat(48),key:'secret'}:{ok:true,tokens:['t1'],data:{v:1}};
  return {ok:true,json:async()=>data};
},MB_NET_CONFIG:{apiUrl:'https://test.invalid'},YaGames:{init:async opts=>{assert.equal(opts.signed,true);return sdk;}},MB:{SHOP:{gems:[{gems:100}]}},addEventListener(){}};
ctx.window=ctx; vm.createContext(ctx);vm.runInContext(code,ctx);
(async()=>{
  const ya=ctx.ASTORIA_YA;await ya.init();assert.equal(ya.lang,'en');assert.equal(ya.flags.adinterval,180);assert.equal(ya.canPay('gems_100'),true);
  assert.equal(ya.product({g:0}),'gems_100');assert.equal(ya.product({hero:'archer'}),'hero_yarra');assert.equal(ya.product({hero:'boar'}),'hero_hryundel');
  ya.ready();ya.ready();assert.equal(calls.filter(x=>x==='ready').length,1);
  ya.gameplay(true);ya.gameplay(true);ya.gameplay(false);assert.deepEqual(calls.slice(1),['start','stop']);
  sdkEvents.game_api_pause();assert.equal(ya.paused,true);sdkEvents.game_api_resume();assert.equal(ya.paused,false);
  assert.equal(await ya.rewarded(),true);rewardBehavior='cancel';assert.equal(await ya.rewarded(),false);
  assert.equal(await ya.interstitial(),false);fakeNow+=181000;assert.equal(await ya.interstitial(),true);assert.equal(await ya.interstitial(),false);
  await ya.publishScores(321,4);assert.deepEqual(calls.slice(-2),[['playerpower',321],['playerlevel',4]]);
  const r=await ya.reconcile();await ya.consume(r.tokens);assert.deepEqual(consumed,['t1']);
  flags={rewardedads:'false',interstitialads:'false',adinterval:'99999'};await ya.init();assert.equal(ya.flags.rewardedads,false);assert.equal(ya.flags.adinterval,3600);assert.equal(await ya.rewarded(),false);
  console.log('PASS mock SDK: init, catalog, flags, ready, pause, rewarded, interval, scores, pending and consume');
})().catch(e=>{console.error(e);process.exitCode=1;});
