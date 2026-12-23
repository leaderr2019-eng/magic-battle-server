/* Expedition route definitions and read-only state for web clients. */
(function(root){
 'use strict';
 const MB=typeof module==='object'&&module.exports?require('./battle-core.js'):root.MB;
 const ROUTES=Object.freeze([
  {id:'forest',name:'Зачарованный лес',en:'Enchanted Forest',hours:2,min:1,level:5,kind:'sparks',amount:300,art:'fon_mashroom.jpg',icon:'ui/spark.webp',reward:'Искры',rewardEn:'Sparks',desc:'Исследуйте древние тропы и соберите искры лесной магии.'},
  {id:'mine',name:'Заброшенная шахта',en:'Abandoned Mine',hours:4,min:1,level:10,kind:'ore',amount:15,art:'fon_shahta.jpg',icon:'ui/ore.webp',reward:'Руда',rewardEn:'Ore',desc:'Найдите уцелевшие залежи руды в старых подземельях.'},
  {id:'ruins',name:'Древние руины',en:'Ancient Ruins',hours:8,min:2,level:15,kind:'gear',amount:1,art:'fon_lich.jpg',icon:'ui/chest_green.webp',reward:'Необычное снаряжение',rewardEn:'Uncommon equipment',desc:'Разыщите забытое снаряжение среди древних камней.'},
  {id:'elemental',name:'Долина стихий',en:'Valley of Elements',hours:12,min:2,level:20,kind:'pet',amount:10,art:'fon_crystaallsnow.jpg',icon:'pets/energy.webp',reward:'Элементальная энергия',rewardEn:'Elemental energy',desc:'Соберите кристаллы, питающие магию питомцев.'},
  {id:'dragon',name:'Драконьи земли',en:'Dragonlands',hours:24,min:3,level:25,kind:'chest',amount:1,art:'fon_coliseum.jpg',icon:'ui/chest_silver.webp',reward:'Редкое снаряжение',rewardEn:'Rare equipment',desc:'Отправьте сильный отряд на поиски сокровищ драконов.'}
 ].map(Object.freeze));
 const get=id=>ROUTES.find(x=>x.id===id);
 const count=s=>s.bosses?.[5]?3:s.bosses?.[3]?2:s.bosses?.[1]?1:0;
 function slots(s){const a=s._expedition?.slots;return Array.from({length:3},(_,i)=>a?.[i]&&get(a[i].route)&&Array.isArray(a[i].heroes)&&Number.isFinite(a[i].end)?a[i]:null);}
 const busy=(s,k)=>slots(s).some(x=>x?.heroes.includes(k));
 const available=(s,k)=>s.unlocked.includes(k)&&s.heroes[k]&&!s.team.includes(k)&&!busy(s,k);
 const chance=(s,r,ks)=>ks.length?Math.min(45,10+Math.max(0,Math.floor(ks.reduce((n,k)=>n+s.heroes[k].lvl,0)/ks.length-r.level))+5*(ks.length-r.min)):0;
 function validate(s,route,ks){const r=get(route);if(!r||!count(s))return 'locked';if(slots(s).filter(Boolean).length>=count(s))return 'slots';if(slots(s).some(x=>x?.route===route))return 'route_busy';if(!Array.isArray(ks)||new Set(ks).size!==ks.length||ks.length<r.min||ks.length>3)return 'heroes';if(ks.some(k=>!available(s,k)||s.heroes[k].lvl<r.level))return 'unavailable';if(!s.unlocked.some(k=>!busy(s,k)&&!ks.includes(k)))return 'last_hero';return null;}
 const api={ROUTES,get,count,slots,busy,available,chance,validate};if(typeof module==='object'&&module.exports)module.exports=api;else root.MBExp=api;
})(typeof window==='object'?window:globalThis);
