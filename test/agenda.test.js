import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite } from '../server/db.js';
import { Engine } from '../server/engine.js';
import { createRouter, freeSlots } from '../server/router.js';
import { MemoryChannel } from '../server/channels/index.js';
import { createSigner } from '../server/signer.js';

async function setup(nowIso) {
  const db = await openSqlite(':memory:');
  const mem = new MemoryChannel();
  const channels = { get: () => mem, publicInfo: () => ({ webpush: { vapidPublicKey: 'x' } }) };
  const signer = createSigner('s');
  const engine = new Engine({ db, channels, signer, now: () => new Date(nowIso), log: { info() {}, warn() {}, error() {} } });
  const handle = createRouter({ db, engine, channels, signer });
  const call = async (method, path, body, token) => {
    const [pathname, qs] = path.split('?');
    const r = await handle({ method, pathname, query: new URLSearchParams(qs || ''), headers: { 'x-timezone': 'America/Sao_Paulo', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const { token } = await call('POST', '/api/register', { timezone: 'America/Sao_Paulo' });
  return { call: (m, p, b) => call(m, p, b, token) };
}

test('agenda: mostra recorrentes e avulsos em qualquer semana, com horários livres', async () => {
  const { call } = await setup('2026-11-30T20:00:00Z'); // seg 17:00 SP
  await call('POST', '/api/tasks', { title: 'Ler um livro', kind: 'routine', date: '2026-12-01', time: '15:00', duration_min: 40, recurrence: { freq: 'weekly', days: [1, 2, 3, 4] } });
  await call('POST', '/api/tasks', { title: 'Terminar o trabalho da faculdade', date: '2026-12-11', time: '19:00', duration_min: 60 });
  await call('POST', '/api/tasks', { title: 'Dentista', kind: 'appointment', date: '2026-12-15', time: '10:00' });

  // semana seguinte (fora do que o agendador já preparou)
  const { agenda } = await call('GET', '/api/agenda?from=2026-12-07&days=7');
  assert.equal(agenda.length, 7);
  const mon = agenda.find((d) => d.date === '2026-12-07');
  assert.deepEqual(mon.items.map((i) => `${i.time} ${i.title}`), ['15:00 Ler um livro']);
  assert.ok(mon.items[0].recurring);
  assert.deepEqual(mon.free, [{ start: '06:00', end: '15:00' }, { start: '15:40', end: '23:00' }]);
  const fri = agenda.find((d) => d.date === '2026-12-11');
  assert.deepEqual(fri.items.map((i) => i.title), ['Terminar o trabalho da faculdade']);
  assert.equal(agenda.find((d) => d.date === '2026-12-12').items.length, 0);

  // "será que eu marquei?": busca sem acento e sem diferença de maiúsculas
  const found = await call('GET', '/api/appointments?q=TRABALHO');
  assert.deepEqual(found.map((a) => `${a.date} ${a.title}`), ['2026-12-11 Terminar o trabalho da faculdade']);
  const all = await call('GET', '/api/appointments');
  assert.deepEqual(all.map((a) => a.title), ['Terminar o trabalho da faculdade', 'Dentista']);
});

test('agenda: tarefa concluída e remarcada aparecem certas', async () => {
  const { call } = await setup('2026-12-01T12:00:00Z'); // ter 09:00 SP
  const t = await call('POST', '/api/tasks', { title: 'Pagar conta', date: '2026-12-01', time: '10:00' });
  const day = await call('GET', '/api/day');
  const occ = day.occurrences.find((o) => o.task_id === t.id);
  await call('POST', `/api/occurrences/${occ.id}/reschedule`, { date: '2026-12-02', time: '16:00' });
  const { agenda } = await call('GET', '/api/agenda?from=2026-12-01&days=2');
  assert.equal(agenda[0].items.length, 0, 'saiu de terça');
  assert.deepEqual(agenda[1].items.map((i) => `${i.time} ${i.title} ${i.rescheduled}`), ['16:00 Pagar conta true']);
});

test('horários livres juntam compromissos sobrepostos', () => {
  const free = freeSlots([
    { time: '13:00', duration_min: 40 }, { time: '13:20', duration_min: 30 }, { time: '14:30', duration_min: 15 },
  ], { start: '12:00', end: '16:00' });
  assert.deepEqual(free, [{ start: '12:00', end: '13:00' }, { start: '13:50', end: '14:30' }, { start: '14:45', end: '16:00' }]);
});

test('conta unida: a chave antiga leva para a conta principal', async () => {
  const { openSqlite: open } = await import('../server/db.js');
  const db = await open(':memory:');
  const engine = new Engine({ db, channels: { get: () => null, publicInfo: () => ({ webpush: {} }) }, signer: createSigner('s'), log: { info() {}, warn() {}, error() {} } });
  const handle = createRouter({ db, engine, channels: { publicInfo: () => ({ webpush: {} }) }, signer: createSigner('s') });
  const req = (method, pathname, token, body) => handle({ method, pathname, query: new URLSearchParams(), headers: { authorization: `Bearer ${token}` }, body });
  const main = (await req('POST', '/api/register', null, {})).body.token;
  const other = (await req('POST', '/api/register', null, {})).body.token;
  await req('POST', '/api/tasks', main, { title: 'Tarefa principal', date: '2026-12-01' });
  const [oid] = other.split('.');
  const u = await db.get('SELECT secret_hash FROM users WHERE id = ?', oid);
  await db.run('INSERT INTO user_aliases (alias_id, user_id, secret_hash, created_at) VALUES (?, ?, ?, ?)', oid, main.split('.')[0], u.secret_hash, 'x');
  await db.run('DELETE FROM users WHERE id = ?', oid);
  const r = await req('GET', '/api/tasks', other);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map((t) => t.title), ['Tarefa principal']);
  assert.equal((await req('GET', '/api/tasks', `${oid}.errado`)).status, 401, 'chave errada continua barrada');
});

test('um aparelho, um registro: reinstalar substitui a inscrição antiga', async () => {
  const { openSqlite: open } = await import('../server/db.js');
  const db = await open(':memory:');
  const engine = new Engine({ db, channels: { get: () => null }, signer: createSigner('s'), log: { info() {}, warn() {}, error() {} } });
  const handle = createRouter({ db, engine, channels: { publicInfo: () => ({}) }, signer: createSigner('s') });
  const tok = (await handle({ method: 'POST', pathname: '/api/register', query: new URLSearchParams(), headers: {}, body: { timezone: 'America/Sao_Paulo' } })).body.token;
  const sub = (ep, ua) => handle({ method: 'POST', pathname: '/api/push/subscribe', query: new URLSearchParams(), headers: { authorization: `Bearer ${tok}`, 'user-agent': ua }, body: { subscription: { endpoint: ep, keys: { p256dh: 'a', auth: 'b' } } } });
  await sub('https://web.push.apple.com/1', 'iPhone');
  await sub('https://web.push.apple.com/2', 'iPhone');
  await sub('https://fcm.googleapis.com/3', 'Notebook');
  const eps = (await db.all('SELECT endpoint FROM devices ORDER BY id')).map((d) => d.endpoint);
  assert.deepEqual(eps, ['https://web.push.apple.com/2', 'https://fcm.googleapis.com/3']);
});
