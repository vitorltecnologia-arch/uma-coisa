// Convite: a esposa adiciona "ir ao mercado" na rotina do João, sem entrar na conta dele.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite } from '../server/db.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { MemoryChannel } from '../server/channels/index.js';
import { createSigner } from '../server/signer.js';

test('convite: adicionar, avisar o dono, ver só o permitido, apagar só o que adicionou, desligar', async () => {
  const db = await openSqlite(':memory:');
  const mem = new MemoryChannel();
  const channels = { get: () => mem, publicInfo: () => ({}) };
  const engine = new Engine({ db, channels, signer: createSigner('s'), now: () => new Date('2026-12-01T15:00:00Z'), log: { info() {}, warn() {}, error: console.error } }); // ter 12:00 SP
  const h = createRouter({ db, engine, channels, signer: createSigner('s') });
  const call = async (method, path, body, token, expect = 200) => {
    const [pathname, qs] = path.split('?');
    const r = await h({ method, pathname, query: new URLSearchParams(qs || ''), headers: token ? { authorization: `Bearer ${token}` } : {}, body });
    assert.equal(r.status, expect, `${method} ${path}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const joao = (await call('POST', '/api/register', { timezone: 'America/Sao_Paulo' })).token;
  await call('PUT', '/api/settings', { name: 'João', quiet: { enabled: false } }, joao);
  await db.run(`INSERT INTO devices (user_id, channel, endpoint, keys, created_at) VALUES (?, 'webpush', 'https://push.example/j', '{}', 'x')`, joao.split('.')[0]);
  await call('POST', '/api/tasks', { title: 'Ler um livro', kind: 'routine', date: '2026-12-01', time: '15:00', duration_min: 40, recurrence: { freq: 'daily' } }, joao);
  await call('POST', '/api/capture', { title: 'Consulta particular', date: '2026-12-02', time: '10:00' }, joao);
  const usersBefore = (await db.all('SELECT id FROM users')).length;

  // João cria o convite (só horários livres)
  const inv = await call('POST', '/api/shares', { label: 'Maria', canView: false }, joao);
  assert.ok(inv.token);

  // Maria abre: vê o nome do João e só "Ocupado", nunca os títulos
  const v = await call('GET', `/api/shared/${inv.token}`);
  assert.equal(v.owner, 'João');
  assert.equal(v.guest, 'Maria');
  const allTitles = v.days.flatMap((d) => d.items.map((i) => i.title));
  assert.ok(!allTitles.includes('Ler um livro') && !allTitles.includes('Consulta particular'));
  assert.ok(allTitles.includes('Ocupado'));
  assert.ok(v.days[0].free.length > 0);

  // Maria adiciona "Ir ao mercado" → vira tarefa do João + aviso na hora
  mem.sent.length = 0;
  const add = await call('POST', `/api/shared/${inv.token}/tasks`, { title: 'Ir ao mercado', date: '2026-12-01', time: '18:30' });
  assert.match(add.message, /^✓ Adicionado\. João vai ser lembrado na hora\./);
  const [notif] = mem.sent.map((s) => s.payload);
  assert.equal(notif.title, '📝 Maria adicionou na sua rotina');
  assert.equal(notif.body, 'Ir ao mercado — hoje às 18:30. Eu lembro você na hora.');
  const task = (await call('GET', '/api/tasks', null, joao)).find((t) => t.title === 'Ir ao mercado');
  assert.equal(task.message, 'Pedido por Maria');
  const ag = await call('GET', '/api/agenda?from=2026-12-01&days=1', null, joao);
  assert.equal(ag.agenda[0].items.find((i) => i.title === 'Ir ao mercado').addedBy, 'Maria');

  // na hora, o lembrete do João diz quem pediu
  mem.sent.length = 0;
  const later = new Engine({ db, channels, signer: createSigner('s'), now: () => new Date('2026-12-01T21:30:30Z'), log: { info() {}, warn() {}, error: console.error } });
  await later.tick();
  const rem = mem.sent.map((s) => s.payload).find((p) => /mercado/i.test(p.title));
  assert.equal(rem.title, '🔔 Hora de ir ao mercado.');
  assert.match(rem.body, /Pedido por Maria/);

  // Maria vê o que ela adicionou (com título) e pode apagar; não pode apagar o resto
  const v2 = await call('GET', `/api/shared/${inv.token}`);
  assert.deepEqual(v2.added.map((a) => a.title), ['Ir ao mercado']);
  const consulta = (await call('GET', '/api/tasks', null, joao)).find((t) => t.title === 'Consulta particular');
  await call('DELETE', `/api/shared/${inv.token}/tasks/${consulta.id}`, null, null, 404);
  await call('DELETE', `/api/shared/${inv.token}/tasks/${task.id}`);
  assert.ok(!(await call('GET', '/api/tasks', null, joao)).some((t) => t.title === 'Ir ao mercado'));

  // não cria conta para a Maria, e ela não entra na conta do João
  assert.equal((await db.all('SELECT id FROM users')).length, usersBefore);
  await call('GET', '/api/tasks', null, inv.token, 401);

  // com permissão de ver: títulos aparecem
  const inv2 = await call('POST', '/api/shares', { label: 'Maria', canView: true }, joao);
  const v3 = await call('GET', `/api/shared/${inv2.token}`);
  assert.ok(v3.days.flatMap((d) => d.items.map((i) => i.title)).includes('Ler um livro'));

  // desligar o link
  assert.equal((await call('GET', '/api/shares', null, joao)).length, 2);
  await call('DELETE', `/api/shares/${inv.id}`, null, joao);
  await call('GET', `/api/shared/${inv.token}`, null, null, 404);
  await call('POST', `/api/shared/${inv.token}/tasks`, { title: 'x', date: '2026-12-01' }, null, 404);
});
