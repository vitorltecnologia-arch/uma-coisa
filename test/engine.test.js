// Teste de ponta a ponta do motor com relógio simulado e canal em memória.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite } from '../server/db.js';
import { Engine } from '../server/engine.js';
import { MemoryChannel } from '../server/channels/index.js';
import { createSigner } from '../server/signer.js';

const SP = 'America/Sao_Paulo';

async function setup(startIso, settings = {}) {
  const clock = { t: new Date(startIso) };
  const db = await openSqlite(':memory:');
  const mem = new MemoryChannel();
  const engine = new Engine({ db, channels: { get: () => mem }, signer: createSigner('x'), now: () => new Date(clock.t), log: { info() {}, warn() {}, error: console.error } });
  await db.run('INSERT INTO users (id, secret_hash, timezone, settings, created_at) VALUES (?, ?, ?, ?, ?)', 'u1', 'h', SP, JSON.stringify(settings), clock.t.toISOString());
  await db.run(`INSERT INTO devices (user_id, channel, endpoint, keys, created_at) VALUES ('u1', 'webpush', 'https://push.example/1', '{}', ?)`, clock.t.toISOString());
  const user = () => db.getUser('u1');
  const advance = async (min) => {
    // avança minuto a minuto, rodando o agendador como no servidor real
    for (let i = 0; i < min; i++) { clock.t = new Date(clock.t.getTime() + 60000); await engine.tick(); }
  };
  const sent = () => mem.sent.map((s) => s.payload);
  const take = () => { const out = sent(); mem.sent.length = 0; return out; };
  return { db, engine, mem, clock, user, advance, sent, take };
}

// 13:50 em São Paulo (16:50 UTC), segunda 30/11/2026
const START = '2026-11-30T16:50:00Z';
const noWinddown = { winddown: { enabled: false }, morning: { enabled: false } };

test('lembrete às 14:00 chega com FAZER AGORA / ADIAR / CONCLUÍDO e ação funciona sem abrir o app', async () => {
  const h = await setup(START, noWinddown);
  await h.engine.createTask(await h.user(), { title: 'Pagar conta de energia', date: '2026-11-30', time: '14:00', duration_min: 10 });
  await h.advance(9);
  assert.equal(h.sent().length, 0, 'nada antes da hora');
  await h.advance(1);
  const [n] = h.take();
  assert.equal(n.title, '🔔 Hora de pagar conta de energia.');
  assert.match(n.body, /Você reservou 10 minutos para isso\./);
  assert.deepEqual(n.actions.map((a) => a.title), ['FAZER AGORA', 'ADIAR 15 MIN', 'CONCLUÍDO']);
  assert.ok(n.requireInteraction);

  // ADIAR 15 MIN (como o service worker faz: só com o token da notificação)
  const claims = h.engine.signer.verify(n.data.token);
  await h.engine.handleAction(await h.user(), { action: 'snooze', occurrenceId: claims.o, notificationId: claims.n });
  await h.advance(14);
  assert.equal(h.sent().length, 0, 'a cutucada de "não iniciou" foi cancelada pelo adiamento');
  await h.advance(1);
  const [again] = h.take();
  assert.match(again.body, /^Combinado, voltei\./);

  const c2 = h.engine.signer.verify(again.data.token);
  await h.engine.handleAction(await h.user(), { action: 'done', occurrenceId: c2.o, notificationId: c2.n });
  await h.advance(120);
  assert.equal(h.sent().length, 0, 'concluído: nenhum lembrete a mais');
});

test('bloco de foco: COMEÇAR → fim da sessão → hiperfoco silencioso', async () => {
  const h = await setup(START, { ...noWinddown, hyperfocusMinutes: 90 });
  await h.engine.createTask(await h.user(), { title: 'Estudar Python', kind: 'focus', date: '2026-11-30', time: '14:00' });
  await h.advance(10);
  const [n] = h.take();
  assert.equal(n.title, '🧠 Hora de começar.');
  assert.match(n.body, /Seu único objetivo agora é estudar Python por 25 minutos\.\nComeçar agora\?/);
  assert.deepEqual(n.actions.map((a) => a.title), ['COMEÇAR', 'ADIAR 15 MIN']);

  const c = h.engine.signer.verify(n.data.token);
  const r = await h.engine.handleAction(await h.user(), { action: 'start', occurrenceId: c.o, notificationId: c.n });
  assert.equal(r.session.planned_min, 25);
  await h.advance(25);
  const [end] = h.take();
  assert.equal(end.title, '✓ 25 minutos de estudar Python.');
  assert.deepEqual(end.actions.map((a) => a.title), ['CONCLUÍDO', 'MAIS 10 MIN']);
  // usuário ignora e continua focado...
  await h.advance(65);
  const [hf] = h.take();
  assert.equal(hf.title, '🧠 Você está focado há 1h30.');
  assert.equal(hf.body, 'Quer fazer uma pausa de 5 minutos?');
  assert.ok(hf.silent, 'não interrompe obrigatoriamente');
  assert.deepEqual(hf.actions.map((a) => a.title), ['PAUSAR', 'CONTINUAR']);
});

test('tarefa não iniciada: pergunta gentil, depois oferece novo horário; ENCONTRAR HORÁRIO remarca', async () => {
  const h = await setup(START, noWinddown);
  await h.engine.createTask(await h.user(), { title: 'Trabalhar no projeto', date: '2026-11-30', time: '14:00' });
  await h.advance(10); h.take();
  await h.advance(20);
  const [nudge] = h.take();
  assert.equal(nudge.body, 'Você tinha planejado fazer isso às 14h. Quer tentar agora ou prefere reorganizar?');
  assert.deepEqual(nudge.actions.map((a) => a.title), ['FAZER AGORA', 'REORGANIZAR', 'ADIAR 15 MIN']);
  await h.advance(70);
  const [offer] = h.take();
  assert.equal(offer.body, 'Tudo bem. Seu dia mudou. Quer que eu encontre outro horário?');
  const c = h.engine.signer.verify(offer.data.token);
  const r = await h.engine.handleAction(await h.user(), { action: 'find_slot', occurrenceId: c.o, notificationId: c.n });
  assert.ok(new Date(r.movedTo) > h.clock.t);
  const [conf] = h.take();
  assert.equal(conf.title, '✓ Combinado.');
  assert.match(conf.body, /Movi “Trabalhar no projeto” para hoje às \d\d:\d\d/);
});

test('compromisso: pré-alerta com horário de saída + aviso 15 min antes de sair', async () => {
  const h = await setup('2026-11-30T21:50:00Z', { ...noWinddown, quiet: { enabled: false } }); // 18:50 SP
  await h.engine.createTask(await h.user(), { title: 'Consulta médica', kind: 'appointment', date: '2026-11-30', time: '20:00', prealert_min: 30, travel_min: 45 });
  await h.advance(70);
  const titles = h.take().map((n) => `${n.title} | ${n.body}`);
  assert.deepEqual(titles, [
    '⏰ Daqui a 15 minutos você precisa sair. | Consulta médica — 20:00.',
    '🚪 Hora de sair. | Consulta médica — 20:00. Bom caminho!',
    '⏰ Em 30 minutos: | Consulta médica — 20:00.\nVocê precisa sair às 19:15.',
  ]);
});

test('vários ao mesmo tempo: uma notificação só, e o "próximo passo" ao concluir', async () => {
  const h = await setup(START, noWinddown);
  for (const t of ['Responder o cliente João', 'Enviar nota fiscal', 'Ligar para o banco']) {
    await h.engine.createTask(await h.user(), { title: t, date: '2026-11-30', time: '14:00', priority: t.includes('João') ? 2 : 0 });
  }
  await h.advance(10);
  const out = h.take();
  assert.equal(out.length, 1);
  assert.equal(out[0].title, '🎯 Próximo passo:');
  assert.equal(out[0].body, 'Responder o cliente João.\nDepois cuidamos do restante (2 na fila).');
  const c = h.engine.signer.verify(out[0].data.token);
  const r = await h.engine.handleAction(await h.user(), { action: 'done', occurrenceId: c.o, notificationId: c.n });
  assert.ok(r.next);
  const [next] = h.take();
  assert.equal(next.title, '✓ Feito. 🎯 Próximo passo:');
  assert.match(next.body, /Depois cuidamos do restante\./);
});

test('rotina seg/qua/sex às 07:00 e desaceleração às 22:30', async () => {
  const h = await setup('2026-11-30T09:55:00Z', { morning: { enabled: false } }); // 06:55 SP segunda
  await h.engine.createTask(await h.user(), { title: 'Caminhada', kind: 'routine', emoji: '🚶', date: '2026-11-30', time: '07:00', recurrence: { freq: 'weekly', days: [1, 3, 5] } });
  await h.advance(6);
  const [walk] = h.take();
  assert.equal(walk.title, '🚶 Hora da caminhada.');
  await h.advance(60 * 16 + 30); // até 23:31
  const wd = h.take().find((n) => n.tag === 'desacelerar');
  assert.equal(wd.title, '🌙 Está chegando seu horário de desacelerar.');
  assert.deepEqual(wd.actions.map((a) => a.title), ['ENCERRAR DIA', '15 MINUTOS DEPOIS', 'NÃO AGORA']);
  assert.equal(wd.body, 'Quer encerrar o dia e deixar amanhã organizado?');
  await h.advance(60 * 7 + 40); // terça 07:11 — rotina não toca na terça
  assert.equal(h.take().filter((n) => n.title.includes('caminhada')).length, 0);
});

test('resumo da manhã só quando o dia está cheio', async () => {
  const h = await setup('2026-11-30T10:50:00Z', { winddown: { enabled: false } }); // 07:50 SP
  for (const [t, imp] of [['A', true], ['B', true], ['C', false], ['D', true]]) {
    await h.engine.createTask(await h.user(), { title: `Tarefa ${t}`, date: '2026-11-30', important: imp });
  }
  await h.advance(11);
  const [d] = h.take();
  assert.equal(d.title, '📋 Você tem 3 coisas importantes hoje.');
  assert.match(d.body, /^Vamos começar pela primeira\?\n🎯 Tarefa A/);
});

test('inscrição expirada (410) é removida', async () => {
  const h = await setup(START, noWinddown);
  h.mem.fail = () => ({ ok: false, gone: true, error: '410' });
  const r = await h.engine.sendNow(await h.user(), 'test');
  assert.equal(r.status, 'dropped');
  assert.equal((await h.db.all('SELECT * FROM devices')).length, 0);
});
