import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedToUtc, localDate, localTime, inWindow } from '../server/time.js';
import { matches, occurrencesBetween, normalizeRule } from '../server/recurrence.js';
import { parseCapture } from '../server/capture.js';
import { decide } from '../server/policy.js';
import { DEFAULT_SETTINGS } from '../server/db.js';
import { horaDe, buildMessage } from '../server/messages.js';

const SP = 'America/Sao_Paulo';

test('fuso: conversão local ↔ UTC (inclui DST de Nova York)', () => {
  assert.equal(zonedToUtc('2026-12-01', '14:00', SP).toISOString(), '2026-12-01T17:00:00.000Z');
  assert.equal(zonedToUtc('2026-07-01', '09:00', 'America/New_York').toISOString(), '2026-07-01T13:00:00.000Z');
  assert.equal(zonedToUtc('2026-12-01', '09:00', 'America/New_York').toISOString(), '2026-12-01T14:00:00.000Z');
  // buraco do horário de verão (02:30 não existe em 08/03/2026 em NY) → avança
  assert.equal(localTime(zonedToUtc('2026-03-08', '02:30', 'America/New_York'), 'America/New_York'), '03:30');
  const d = new Date('2026-12-01T02:30:00Z');
  assert.equal(localDate(d, SP), '2026-11-30');
  assert.equal(localTime(d, SP), '23:30');
  assert.ok(inWindow(23 * 60 + 30, '23:00', '07:00'));
  assert.ok(inWindow(6 * 60, '23:00', '07:00'));
  assert.ok(!inWindow(12 * 60, '23:00', '07:00'));
});

test('recorrência: diária, dias úteis, seg/qua/sex, mensal, intervalo', () => {
  const a = '2026-11-30'; // segunda
  assert.ok(matches({ freq: 'daily' }, a, '2026-12-05'));
  assert.ok(matches({ freq: 'weekdays' }, a, '2026-12-04'));
  assert.ok(!matches({ freq: 'weekdays' }, a, '2026-12-05'));
  const smq = normalizeRule({ freq: 'weekly', days: [1, 3, 5] });
  assert.deepEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-04', '2026-12-06'].map((d) => matches(smq, a, d)), [true, false, true, true, false]);
  assert.ok(matches({ freq: 'monthly' }, '2026-01-31', '2026-02-28'));
  assert.ok(matches({ freq: 'monthly' }, '2026-01-15', '2026-03-15'));
  assert.ok(matches({ freq: 'interval', every: 3, unit: 'day' }, a, '2026-12-03'));
  assert.ok(!matches({ freq: 'interval', every: 3, unit: 'day' }, a, '2026-12-02'));
  assert.ok(!matches({ freq: 'daily', until: '2026-12-01' }, a, '2026-12-02'));
  const occ = occurrencesBetween({ date: a, time: '07:00', recurrence: smq }, new Date('2026-11-30T00:00:00Z'), new Date('2026-12-07T00:00:00Z'), SP);
  assert.deepEqual(occ.map((o) => o.key), ['2026-11-30T07:00', '2026-12-02T07:00', '2026-12-04T07:00']);
});

test('deixe comigo: entende frases do dia a dia', () => {
  const now = new Date('2026-11-30T15:00:00Z'); // 12:00 em SP, segunda
  const p1 = parseCapture('Não posso esquecer de ligar para o cliente amanhã.', { now, tz: SP });
  assert.equal(p1.title, 'Ligar para o cliente');
  assert.equal(p1.date, '2026-12-01');
  assert.equal(p1.time, '09:00');
  assert.equal(p1.summary, 'amanhã às 9h');
  const p2 = parseCapture('Amanhã preciso mandar orçamento para o cliente às 14h30', { now, tz: SP });
  assert.equal(p2.title, 'Mandar orçamento para o cliente');
  assert.equal(p2.time, '14:30');
  const p3 = parseCapture('pagar boleto sexta à tarde', { now, tz: SP });
  assert.equal(p3.title, 'Pagar boleto');
  assert.equal(p3.date, '2026-12-04');
  assert.equal(p3.time, '14:00');
  const p4 = parseCapture('comprar pão às 8', { now, tz: SP }); // 8h já passou → amanhã
  assert.equal(p4.date, '2026-12-01');
  const p5 = parseCapture('revisar contrato', { now, tz: SP, defaultDay: 'tomorrow' });
  assert.equal(p5.date, '2026-12-01');
  const p6 = parseCapture('dentista dia 15 às 10h', { now, tz: SP });
  assert.equal(p6.date, '2026-12-15');
  assert.equal(p6.title, 'Dentista');
});

test('textos: contextuais e sem culpa', () => {
  assert.equal(horaDe('Pagar conta de energia'), 'Hora de pagar conta de energia');
  assert.equal(horaDe('Caminhada'), 'Hora da caminhada');
  assert.equal(horaDe('Treino'), 'Hora do treino');
  const m = buildMessage('nudge', { task: { title: 'Trabalhar no projeto', kind: 'task' }, occ: { at: '2026-11-30T18:00:00Z' }, tz: SP });
  assert.match(m.body, /Você tinha planejado fazer isso às 15h\. Quer tentar agora ou prefere reorganizar\?/);
  for (const type of ['nudge', 'reschedule_offer']) {
    const msg = buildMessage(type, { task: { title: 'X', kind: 'task' }, occ: { at: '2026-11-30T18:00:00Z' }, tz: SP });
    assert.doesNotMatch(`${msg.title} ${msg.body}`, /atrasad|falhou|não concluída|pendente/i);
  }
});

const S = (patch = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), ...patch });
const job = (id, type, extra = {}) => ({ id, type, deferrals: 0, ...extra });
const task = (kind = 'task', extra = {}) => ({ kind, title: `t-${Math.random()}`, important: false, priority: 0, ...extra });
const occ = (at) => ({ id: Math.floor(Math.random() * 1e6), at, status: 'pending' });

test('política: 15 tarefas ao mesmo tempo viram UMA notificação', () => {
  const now = new Date('2026-11-30T17:00:00Z');
  const items = Array.from({ length: 15 }, (_, i) => ({ job: job(i + 1, 'start'), task: task('task', { important: i === 7 }), occ: occ(now.toISOString()) }));
  // a importante é "critical" e sai sozinha; as outras 14 viram um grupo
  const d = decide({ now, tz: SP, settings: S(), items, ignoredStreak: 0, lastSentAt: null, assistiveSentToday: 0, activeSession: null, lastActionableSent: null });
  assert.equal(d.send.length, 1);
  assert.equal(d.send[0].type, 'group');
  assert.equal(d.send[0].lead.job.id, 8, 'a importante lidera');
  assert.equal(d.send[0].group.length, 15);
});

test('política: modo silencioso adia lembretes e deixa passar o importante', () => {
  const now = new Date('2026-12-01T03:00:00Z'); // 00:00 SP
  const items = [
    { job: job(1, 'start'), task: task(), occ: occ(now.toISOString()) },
    { job: job(2, 'prealert'), task: task('appointment'), occ: occ(now.toISOString()) },
    { job: job(3, 'nudge'), task: task(), occ: occ(now.toISOString()) },
  ];
  const d = decide({ now, tz: SP, settings: S(), items, ignoredStreak: 0, lastSentAt: null, assistiveSentToday: 0, activeSession: null, lastActionableSent: null });
  assert.deepEqual(d.send.map((s) => s.lead.job.id), [2]);
  assert.equal(d.defer[0].job.id, 1);
  assert.equal(localTime(d.defer[0].until, SP), '07:00');
  assert.equal(d.drop[0].job.id, 3);
});

test('política: recua quando o usuário ignora, respeita orçamento e intensidade', () => {
  const now = new Date('2026-11-30T17:00:00Z');
  const base = { now, tz: SP, lastSentAt: null, activeSession: null, lastActionableSent: null };
  const nudge = () => [{ job: job(1, 'nudge'), task: task(), occ: occ(now.toISOString()) }];
  assert.equal(decide({ ...base, settings: S(), items: nudge(), ignoredStreak: 5, assistiveSentToday: 0 }).drop[0].reason, 'recuo:ignoradas');
  assert.equal(decide({ ...base, settings: S(), items: nudge(), ignoredStreak: 0, assistiveSentToday: 8 }).drop[0].reason, 'orçamento-diário');
  assert.equal(decide({ ...base, settings: S({ intensity: 'leve' }), items: nudge(), ignoredStreak: 0, assistiveSentToday: 0 }).drop[0].reason, 'intensidade');
  // lembrete pedido pelo usuário nunca é cortado por orçamento
  const start = [{ job: job(2, 'start'), task: task(), occ: occ(now.toISOString()) }];
  assert.equal(decide({ ...base, settings: S(), items: start, ignoredStreak: 9, assistiveSentToday: 99 }).send.length, 1);
});

test('política: durante o foco, outras tarefas esperam', () => {
  const now = new Date('2026-11-30T17:00:00Z');
  const items = [{ job: job(1, 'start'), task: task(), occ: occ(now.toISOString()) }];
  const d = decide({ now, tz: SP, settings: S(), items, ignoredStreak: 0, lastSentAt: null, assistiveSentToday: 0, lastActionableSent: null, activeSession: { plannedEnd: new Date(now.getTime() + 10 * 60000) } });
  assert.equal(d.defer.length, 1);
  assert.equal(d.defer[0].until.getTime(), now.getTime() + 10 * 60000);
});

test('afirmação do dia: muda a cada dia e vem no lembrete de acordar', async () => {
  const { buildMessage, affirmationFor, AFFIRMATIONS } = await import('../server/messages.js');
  assert.notEqual(affirmationFor('2026-12-01'), affirmationFor('2026-12-02'));
  assert.equal(affirmationFor('2026-12-01'), affirmationFor('2026-12-01'));
  const days = new Set(Array.from({ length: AFFIRMATIONS.length }, (_, i) => affirmationFor(`2026-12-${String(i + 1).padStart(2, '0')}`)));
  assert.ok(days.size >= 30, 'um mês sem repetir');
  const task = { title: 'Acordar, levantar e abrir a janela', kind: 'routine', emoji: '☀️', message: '{afirmacao}\nLevante e abra a janela.' };
  const m = buildMessage('start', { task, occ: { local_date: '2026-12-01', at: '2026-12-01T09:40:00Z' }, settings: { snoozeMinutes: 15 }, tz: 'America/Sao_Paulo' });
  assert.equal(m.title, '☀️ Bom dia!');
  assert.ok(m.body.startsWith(affirmationFor('2026-12-01')));
  assert.ok(m.body.endsWith('Levante e abra a janela.'));
});

test('bom dia com o nome da pessoa', async () => {
  const { buildMessage } = await import('../server/messages.js');
  const task = { title: 'Acordar', kind: 'routine', emoji: '☀️', message: '{afirmacao}' };
  const occ = { local_date: '2026-12-01', at: '2026-12-01T09:40:00Z' };
  assert.equal(buildMessage('start', { task, occ, settings: { name: 'João', snoozeMinutes: 15 }, tz: 'America/Sao_Paulo' }).title, '☀️ Bom dia, João!');
  assert.equal(buildMessage('start', { task, occ, settings: { name: '', snoozeMinutes: 15 }, tz: 'America/Sao_Paulo' }).title, '☀️ Bom dia!');
});
