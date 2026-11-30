// Driver Postgres (Supabase). Usa uma conexão única por instância: assim
// BEGIN/COMMIT valem para todas as consultas da transação.
import postgres from 'postgres';
import { createStore } from './db.js';
import { translate } from './sql-pg.js';

export { translate };

export function openPostgres(url) {
  const sql = postgres(url, { max: 1, prepare: false, idle_timeout: 20, connect_timeout: 15, onnotice: () => {},
    connection: { search_path: 'app' } });
  const cache = new Map();
  const tr = (q) => { let t = cache.get(q); if (!t) { t = translate(q); cache.set(q, t); } return t; };
  return createStore({
    async all(q, params) { return [...await sql.unsafe(tr(q), params)]; },
    async run(q, params) {
      const r = await sql.unsafe(tr(q), params);
      const lastId = r[0]?.id;
      return { changes: r.count ?? r.length, lastId: lastId === undefined ? null : (typeof lastId === 'string' && /^\d+$/.test(lastId) ? Number(lastId) : lastId) };
    },
    async begin() { await sql.unsafe('BEGIN'); },
    async commit() { await sql.unsafe('COMMIT'); },
    async rollback() { await sql.unsafe('ROLLBACK'); },
    async close() { await sql.end({ timeout: 2 }); },
    async tryLock(key) { return (await sql.unsafe('SELECT pg_try_advisory_lock($1) AS ok', [key]))[0].ok; },
    async unlock(key) { await sql.unsafe('SELECT pg_advisory_unlock($1)', [key]); },
  });
}
