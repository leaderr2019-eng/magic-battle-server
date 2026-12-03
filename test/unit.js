// Модульные проверки сводки аналитики без сети (файловое хранилище во временной папке)
'use strict';
process.env.DATA_DIR = require('os').tmpdir() + '/mb-unit-' + Date.now();
delete process.env.SUPABASE_URL; delete process.env.SUPABASE_KEY;
const store = require('../store');
let pass = 0, fail = 0;
const ok = (c, n, i) => { if (c) { pass++; console.log('  ✔ ' + n); } else { fail++; console.log('  ✘ ' + n + (i !== undefined ? ' → ' + JSON.stringify(i) : '')); } };
(async () => {
  await store.start();
  console.log('\n[unit] Сводка аналитики');
  store.upsertPlayer({ id: 'u_1', name: 'Один', power: 100, level: 3 });
  const c = store.createClan('clan_old', { name: 'Старый' });
  store.addMember(c, { id: 'u_1', name: 'Один', power: 100 }, 'leader');
  c.members[0].bossDmg = 900000; c.bossHp = 100000; c.bossDefeatedThisWeek = true; c.actPts = 300; c.bossWeek = '2020-01-06';   // «прошлая неделя»
  const a = store.adminSnapshot().clans.find(x => x.id === 'clan_old');
  ok(a.bossDmgWeek === 0 && a.bossHp === store.BOSS_MAX_HP && a.bossDefeated === false && a.actPts === 0, 'у неактивного клана показываются данные новой недели, а не прошлой', a);
  ok(c.bossHp === 100000 && c.members[0].bossDmg === 900000, 'сводка ничего не изменяет в данных (только читает)');
  store.upsertPlayer({ id: 'u_2', name: 'Два', power: 5, level: 1 });
  const snap = store.adminSnapshot();
  ok(snap.players.find(p => p.id === 'u_2').createdAt > 0, 'у нового игрока записана дата первого визита');
  ok(snap.problems.length === 0 || !snap.problems.some(p => /лидеров/.test(p)), 'клан с одним лидером не считается проблемным', snap.problems);
  console.log('\nИтого unit: ' + pass + ' ✔, ' + fail + ' ✘');
  process.exit(fail ? 1 : 0);
})();
