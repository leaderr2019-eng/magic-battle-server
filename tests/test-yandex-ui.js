'use strict';
// VM smoke test: execute actual scripts against a minimal fake DOM and mocked SDK.
const vm=require('vm'), fs=require('fs'), assert=require('node:assert/strict');
const events={}, handlers={}, nodes={}, local=new Map();
class Elem {constructor(){this.style={};this.innerHTML='';this.complete=true;this.naturalWidth=1280;this.listeners={};this.classList={set:new Set(),add(c){this.set.add(c);},remove(c){this.set.delete(c);},contains(c){return this.set.has(c);},toggle(){}};}
 addEventListener(k,f){this.listeners[k]=f;} removeEventListener(){} querySelector(){return null;} querySelectorAll(){return [];}
 appendChild(){} focus(){} getContext(){return {};} getBoundingClientRect(){return {left:0,top:0,width:1280,height:720};}}
for(const x of ['#stage','#cv','#ui','#modal'])nodes[x]=new Elem();
class Sound {constructor(){this.paused=true;this.volume=0;this.readyState=1;this.duration=1;}play(){this.paused=false;return Promise.resolve();}pause(){this.paused=true;}addEventListener(){} cloneNode(){return new Sound();}}
const sdk={environment:{i18n:{lang:'ru'}},getFlags:async()=>({}),getPlayer:async()=>({getUniqueID:()=> 'guest-sdk',isAuthorized:()=>false}),getPayments:async()=>({getCatalog:async()=>[{id:'gems_100',price:'49 YAN'}]}),features:{LoadingAPI:{ready(){events.ready=true;}}},on(){}};
const context={console,Date,Math,Promise,AbortController,Uint8Array,Audio:Sound,Image:Elem,location:{hash:'',search:'',reload(){}},innerWidth:1000,innerHeight:650,URL,URLSearchParams,globalThis:null,navigator:{sendBeacon(){}},localStorage:{getItem:k=>local.get(k)||null,setItem:(k,v)=>local.set(k,v),removeItem:k=>local.delete(k)},document:{hidden:false,visibilityState:'visible',body:new Elem(),documentElement:{},querySelector:k=>nodes[k]||null,querySelectorAll:()=>[],getElementById:k=>nodes['#'+k]||null,createElement:()=>new Elem(),addEventListener(){},removeEventListener(){}},requestAnimationFrame(){},setTimeout,clearTimeout,setInterval:()=>0,clearInterval(){},addEventListener:(k,f)=>{(handlers[k]??=[]).push(f)},MB_NET_CONFIG:{mode:'local',apiUrl:'https://test.invalid',allowGuests:true},YaGames:{init:async()=>sdk},fetch:async()=>({ok:true,json:async()=>({ok:true,available:false})}),crypto:require('node:crypto').webcrypto,btoa,atob};
context.window=context;context.globalThis=context;vm.createContext(context);
for(const name of ['yandex-games','sprites','core','net','art','tutorial','ui']){
  vm.runInContext(fs.readFileSync(__dirname+'/client/js/'+name+'.js','utf8'),context,{filename:name+'.js'});
}
(async()=>{
  for(const f of handlers.load)await f();
  await new Promise(r=>setTimeout(r,200));
  assert.equal(events.ready,true);
  assert.match(nodes['#ui'].innerHTML,/data-act="campaign"/);
  assert.match(nodes['#stage'].style.transform,/scale\(0.78125\)/);
  assert.ok(local.has('astoria_yandex_v1_guest-sdk'));
  const click=nodes['#stage'].listeners.click;
  const target={dataset:{act:'shoptab',t:'gems'},closest(){return this;}};
  click({target,stopPropagation(){}});
  assert.match(nodes['#ui'].innerHTML,/49 YAN/);
  assert.match(nodes['#ui'].innerHTML,/gems/);
  assert.doesNotMatch(nodes['#ui'].innerHTML,/Купить \(тест\)/);
  console.log('PASS client startup smoke (mock DOM): hub, SDK LoadingAPI, viewport scaling, isolated storage, SDK shop price');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
