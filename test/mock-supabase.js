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
