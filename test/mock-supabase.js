// Мок PostgREST (Supabase) для тестов: таблицы в памяти, upsert on_conflict=id, фильтр id=eq., limit/offset, delete.
'use strict';
const http = require('http');
function start(port, expectedKey) {
  const tables = {};
  const ctl = { failNext: 0, delayMs: 0, requests: 0, authFailures: 0 };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
      if (u.pathname === '/__ctl') { Object.assign(ctl, JSON.parse(Buffer.concat(chunks).toString() || '{}')); return reply(200, ctl); }
      ctl.requests++;
      const go = () => {
        if ((req.headers.apikey || '') !== expectedKey || req.headers.authorization !== 'Bearer ' + expectedKey) { ctl.authFailures++; return reply(401, { message: 'Invalid API key' }); }
        if (ctl.failNext > 0) { ctl.failNext--; return reply(500, { message: 'simulated failure' }); }
        if (u.pathname==='/rest/v1/rpc/mb_economy_action' && req.method==='POST') {
          const a=JSON.parse(Buffer.concat(chunks).toString()),sv=tables.saves?.[a.p_player];
          if(!sv||sv.rev!==a.p_rev)return reply(409,{message:'stale save revision'});
          const receipts=tables.economy_receipts ||= {};
          if(receipts[a.p_id])return reply(409,{message:'duplicate economy receipt'});
          if(ctl.failEconomyAction){ctl.failEconomyAction=false;return reply(500,{message:'simulated action failure'});}
          receipts[a.p_id]={id:a.p_id,data:a.p_result};
          Object.assign(sv,{data:a.p_data,rev:sv.rev+1,score:Math.max(sv.score,a.p_score),updated_at:new Date().toISOString()});
          if(ctl.dropEconomyResponse){ctl.dropEconomyResponse=false;res.destroy();return;}
          return reply(200,{rev:sv.rev,score:sv.score});
        }
        if (u.pathname==='/rest/v1/rpc/mb_economy_donate' && req.method==='POST') {
          const a=JSON.parse(Buffer.concat(chunks).toString()),sv=tables.saves?.[a.p_player];
          if(!sv||sv.rev!==a.p_rev)return reply(409,{message:'stale save revision'});
          const receipts=tables.economy_receipts ||= {};
          if(receipts[a.p_id])return reply(409,{message:'duplicate economy receipt'});
          const cl=tables.clans?.[a.p_clan.id],n=a.p_result.count;
          if(!cl?.data.members.some(m=>m.id===a.p_player)||sv.data.ore<20*n||a.p_data.ore!==sv.data.ore-20*n)return reply(400,{message:'invalid donation'});
          Object.assign(cl,{data:a.p_clan,updated_at:new Date().toISOString()});
          receipts[a.p_id]={id:a.p_id,data:a.p_result};
          Object.assign(sv,{data:a.p_data,rev:sv.rev+1,score:Math.max(sv.score,a.p_score),updated_at:new Date().toISOString()});
          if(ctl.dropEconomyResponse){ctl.dropEconomyResponse=false;res.destroy();return;}
          return reply(200,{rev:sv.rev,score:sv.score});
        }
        if (u.pathname==='/rest/v1/rpc/mb_boss_commit' && req.method==='POST') {
          const a=JSON.parse(Buffer.concat(chunks).toString()), sv=tables.saves?.[a.p_player];
          if(!sv||sv.rev!==a.p_rev)return reply(409,{message:'stale save revision'});
          const active=tables.boss_active ||= {}, receipts=tables.boss_receipts ||= {};
          const prev=active[a.p_player]?.data;
          if(receipts[a.p_id])return reply(409,{message:'duplicate boss receipt'});
          if(a.p_mode==='start') {
            if(prev&&prev.expiresAt>a.p_session.startedAt&&prev.week===a.p_session.week)return reply(409,{message:'boss active'});
            active[a.p_player]={id:a.p_player,data:a.p_session};
          } else if(a.p_mode==='finish') {
            if(!prev||prev.id!==a.p_id)return reply(409,{message:'boss session missing'});
            if(a.p_clan&&!tables.clans?.[a.p_clan.id])return reply(409,{message:'boss clan missing'});
            if(a.p_clan)tables.clans[a.p_clan.id]={id:a.p_clan.id,data:a.p_clan,updated_at:new Date().toISOString()};
            receipts[a.p_id]={id:a.p_id,data:a.p_result};delete active[a.p_player];
          } else if(['buy','claim'].includes(a.p_mode))receipts[a.p_id]={id:a.p_id,data:a.p_result};
          else return reply(400,{message:'invalid mode'});
          Object.assign(sv,{data:a.p_data,rev:sv.rev+1,score:Math.max(sv.score,a.p_score),updated_at:new Date().toISOString()});
          if(ctl.dropBossResponse){ctl.dropBossResponse=false;res.destroy();return;}
          return reply(200,{rev:sv.rev,score:sv.score});
        }
        const m = u.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
        if (!m) return reply(404, { message: 'no route' });
        if ((ctl.missingTables || []).indexOf(m[1]) >= 0) return reply(404, { code: 'PGRST205', message: "Could not find the table 'public." + m[1] + "'" });
        const t = tables[m[1]] = tables[m[1]] || {};
        const idEq = (u.searchParams.get('id') || '').replace(/^eq\./, '');
        if (req.method === 'POST') {
          const rows = JSON.parse(Buffer.concat(chunks).toString());
          (Array.isArray(rows) ? rows : [rows]).forEach(r => { t[r.id] = Object.assign({}, t[r.id] || {}, r); });
          return reply(201);
        }
        if (req.method === 'DELETE') { delete t[idEq]; return reply(204); }
        if (req.method === 'GET') {
          let rows = Object.values(t).sort((a, b) => (a.id < b.id ? -1 : 1));
          if (idEq) rows = rows.filter(r => r.id === idEq);
          const off = +u.searchParams.get('offset') || 0, lim = +u.searchParams.get('limit') || 1000;
          rows = rows.slice(off, off + Math.min(lim, 1000));
          const sel = u.searchParams.get('select');
          if (sel && sel !== '*') rows = rows.map(r => { const o = {}; sel.split(',').forEach(k => { o[k] = r[k]; }); return o; });
          return reply(200, rows);
        }
        reply(405, {});
      };
      ctl.delayMs ? setTimeout(go, ctl.delayMs) : go();
    });
  });
  return new Promise(r => srv.listen(port, () => r({ srv, tables, ctl })));
}
module.exports = { start };

