// 🌙 Fechamento cognitivo: fluxo completo de ponta a ponta (API + motor + notificações).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite } from '../server/db.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { MemoryChannel } from '../server/channels/index.js';
import { createSigner } from '../server/signer.js';
import { interpretThought, makePlan, splitThoughts } from '../server/closure.js';

const SP = 'America/Sao_Paulo';
const GUILT = /(falhou|deixou tarefas|não cumpriu|perdeu sua sequência|deveria ter|atrasad|incomplet|TDAH|diagn)/i;

async function setup(nowIso) {
  const clock = { t: new Date(nowIso) };
  const db = await openSqlite(':memory:');
  const mem = new MemoryChannel();
  const channels = { get: () => mem, publicInfo: () => ({ webpush: { vapidPublicKey: 'x' } }) };
  const signer = createSigner('s');
  const engine = new Engine({ db, channels, signer, now: () => new Date(clock.t), log: { info() {}, warn() {}, error: console.error } });
  const handle = createRouter({ db, engine, channels, signer });
  let token;
  const call = async (method, path, body, expect = 200) => {
    const [pathname, qs] = path.split('?');
    const r = await handle({ method, pathname, query: new URLSearchParams(qs || ''), headers: { 'x-timezone': SP, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });
    assert.equal(r.status, expect, `${method} ${path}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  ({ token } = await call('POST', '/api/register', { timezone: SP }));
  const userId = token.split('.')[0];
  await db.run(`INSERT INTO devices (user_id, channel, endpoint, keys, created_at) VALUES (?, 'webpush', 'https://push.example/1', '{}', ?)`, userId, clock.t.toISOString());
  const tick = async (min) => { for (let i = 0; i < min; i++) { clock.t = new Date(clock.t.getTime() + 60000); await engine.tick(); } };
  const sent = () => mem.sent.splice(0).map((s) => s.payload);
  return { call, db, engine, clock, tick, sent, userId };
}

test('interpretação: tarefa, preocupação com prazo e ideia — sempre como proposta', () => {
  const now = new Date('2026-12-01T00:30:00Z'); // seg 21:30 SP
  const t = interpretThought('Preciso mandar o orçamento para o João amanhã cedo.', { now, tz: SP });
  assert.equal(t.type, 'task');
  assert.equal(t.title, 'Mandar o orçamento para o João');
  assert.equal(t.date, '2026-12-01');
  assert.equal(t.time, '09:00');
  assert.ok(t.explicitDate);

  const w = interpretThought('Estou preocupado porque preciso entregar o site sexta e ainda falta muita coisa.', { now, tz: SP });
  assert.equal(w.type, 'worry');
  assert.equal(w.objective, 'entregar o site');
  assert.equal(w.deadline, '2026-12-04');
  assert.deepEqual(w.plan.map((p) => p.date), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
  assert.equal(w.plan.at(-1).title, 'Entregar o site');

  const w2 = interpretThought('Estou preocupado porque ainda preciso terminar o site', { now, tz: SP });
  assert.equal(w2.type, 'worry');
  assert.equal(w2.objective, 'terminar o site');
  assert.equal(w2.plan.length, 3, 'sem prazo: 3 dias');

  assert.equal(interpretThought('Ideia: fazer um quadro de avisos na portaria', { now, tz: SP }).type, 'idea');
  const amb = interpretThought('Tenho que comprar papel', { now, tz: SP });
  assert.equal(amb.type, 'task');
  assert.equal(amb.explicitDate, false, 'sem dia dito → precisa confirmar a sugestão');

  assert.deepEqual(splitThoughts('Comprar papel. Ligar para a Ana\n- Ver consulta'), ['Comprar papel.', 'Ligar para a Ana', 'Ver consulta']);
  assert.equal(makePlan('x', { today: '2026-12-01', deadline: '2026-12-20' }).length, 4, 'prazo longo: até 4 etapas');
});

test('fechamento de ponta a ponta: revisão → pendências → despejo → amanhã → encerrar → descanso', async () => {
  const h = await setup('2026-11-30T20:00:00Z'); // seg 17:00 SP
  const { call, db } = h;
  // dia: uma concluída, duas pendentes avulsas, uma rotina não feita (não deve virar pendência)
  const done = await call('POST', '/api/tasks', { title: 'Ligar para o banco', date: '2026-11-30', time: '10:00' });
  const a = await call('POST', '/api/tasks', { title: 'Enviar orçamento', date: '2026-11-30', time: '15:00' });
  const b = await call('POST', '/api/tasks', { title: 'Organizar o arquivo', date: '2026-11-30', time: '16:00' });
  const c = await call('POST', '/api/tasks', { title: 'Revisar contrato', date: '2026-11-30' });
  await call('POST', '/api/tasks', { title: 'Molhar as plantas', kind: 'routine', date: '2026-11-30', time: '11:40', recurrence: { freq: 'daily' } });
  const day = await call('GET', '/api/day');
  const occOf = (t) => day.occurrences.find((o) => o.task_id === t.id).id;
  await call('POST', `/api/occurrences/${occOf(done)}/action`, { action: 'done' });

  // 1. revisão
  const st = await call('POST', '/api/closure/start', { source: 'notificacao' });
  const sid = st.session.id;
  assert.equal(st.summary.done, 1);
  assert.equal(st.pendingCount, 3);

  // 2. pendências: só avulsas não concluídas; cada uma recebe um destino
  const pend = await call('GET', `/api/closure/${sid}/pending`);
  assert.deepEqual(pend.map((p) => p.title).sort(), ['Enviar orçamento', 'Organizar o arquivo', 'Revisar contrato']);
  const pOf = (t) => pend.find((p) => p.taskId === t.id).occurrenceId;
  const r1 = await call('POST', `/api/closure/${sid}/pending/${pOf(a)}`, { action: 'reschedule', when: 'tomorrow' });
  assert.match(r1.message, /^✓ Está planejado para amanhã às 15h\.$/);
  const moved = (await call('GET', '/api/tasks')).find((t) => t.id === a.id);
  assert.equal(moved.date, '2026-12-01', 'a própria tarefa muda (agenda e "meus compromissos" acompanham)');
  await call('POST', `/api/closure/${sid}/pending/${pOf(b)}`, { action: 'split', steps: ['Separar as pastas', 'Etiquetar as pastas'] });
  await call('POST', `/api/closure/${sid}/pending/${pOf(c)}`, { action: 'idea' });
  assert.equal((await call('GET', `/api/closure/${sid}/pending`)).length, 0, 'nenhuma pendência fica sem destino');
  const tasks = await call('GET', '/api/tasks');
  assert.ok(!tasks.some((t) => t.id === b.id || t.id === c.id));
  assert.deepEqual(tasks.filter((t) => t.source === 'fechamento').map((t) => `${t.date} ${t.title}`),
    ['2026-12-01 Separar as pastas', '2026-12-02 Etiquetar as pastas']);
  assert.equal((await call('GET', '/api/ideas')).map((i) => i.text)[0], 'Revisar contrato');

  // 3. despejo mental: nada é criado antes de confirmar
  const before = (await call('GET', '/api/tasks')).length;
  const { items } = await call('POST', `/api/closure/${sid}/interpret`, {
    text: 'Preciso mandar o orçamento para o João amanhã cedo.\nEstou preocupado porque preciso entregar o site sexta e ainda falta muita coisa.\nIdeia: quadro de avisos na portaria',
  });
  assert.deepEqual(items.map((i) => i.type), ['task', 'worry', 'idea']);
  assert.equal((await call('GET', '/api/tasks')).length, before, 'interpretar não cria nada sozinho');
  assert.ok(items[1].plan.every((p) => /^\d{2}:\d{2}$/.test(p.time)), 'plano já vem com horário livre sugerido');
  const ct = await call('POST', `/api/closure/${sid}/task`, { ...items[0], original: items[0].original });
  assert.equal(ct.message, '✓ Está planejado para amanhã.');
  assert.equal(ct.reassurance, 'Você não precisa continuar tentando lembrar disso.');
  const plan = items[1].plan.map((p, i) => (i === 0 ? { ...p, title: 'Página inicial' } : p)); // usuário edita antes de confirmar
  const cp = await call('POST', `/api/closure/${sid}/plan`, { objective: items[1].objective, original: items[1].original, steps: plan });
  assert.equal(cp.tasks, 4);
  assert.equal(cp.reassurance, 'Você não precisa resolver isso agora.');
  const sv = await call('POST', `/api/closure/${sid}/thought`, { text: items[2].text, kind: 'idea' });
  assert.equal(sv.message, '✓ Deixei isso registrado.');

  // 4. amanhã: só o essencial
  const tm = await call('GET', `/api/closure/${sid}/tomorrow`);
  assert.equal(tm.date, '2026-12-01');
  assert.ok(tm.appointments.some((x) => x.title === 'Enviar orçamento'));
  assert.ok(tm.appointments.length <= 5 && tm.priority.length <= 3);
  assert.equal(tm.routineCount, 1);
  await call('POST', `/api/closure/${sid}/step`, { step: 'amanha' });

  // linguagem: nada de culpa nem diagnóstico em nenhuma resposta
  for (const msg of [r1.message, ct.message, cp.message, sv.message]) assert.doesNotMatch(msg, GUILT);

  // 6. encerrar → modo descanso
  const fin = await call('POST', `/api/closure/${sid}/finish`);
  assert.equal(fin.message, '✓ Está tudo guardado. Amanhã continuamos daqui.');
  const rest = await call('GET', '/api/rest');
  assert.ok(rest.active);
  assert.equal(rest.endsAt, '07:00', 'até o fim do horário de silêncio');
  const session = await db.get('SELECT * FROM closure_sessions WHERE id = ?', sid);
  assert.ok(session.finished_at);
  assert.deepEqual(JSON.parse(session.steps), ['revisao', 'amanha', 'fechamento']);
  assert.ok(JSON.parse(session.stats)['pending:reschedule'] === 1);
  const metrics = await db.all('SELECT kind, action FROM closure_items WHERE session_id = ?', sid);
  assert.ok(metrics.length >= 8);
  assert.ok(!metrics.some((m) => 'text' in m), 'métricas sem conteúdo pessoal');
  const dayRest = await call('GET', '/api/day');
  assert.ok(dayRest.rest.active && dayRest.rest.closedToday);

  // durante o descanso: lembrete comum espera, importante passa
  await call('POST', '/api/tasks', { title: 'Ver e-mail', date: '2026-11-30', time: '17:10' });
  await call('POST', '/api/tasks', { title: 'Remédio da noite', date: '2026-11-30', time: '17:10', important: true });
  h.sent();
  await h.tick(11);
  const got = h.sent().map((p) => p.title);
  assert.ok(got.some((t) => /remédio/i.test(t)), 'importante passa');
  assert.ok(!got.some((t) => /e-mail/i.test(t)), 'comum espera o fim do descanso');

  // sair do descanso antes da hora
  await call('POST', '/api/rest/end');
  assert.equal((await call('GET', '/api/rest')).active, false);
});

test('convite das 21:40: ENCERRAR DIA / 15 MINUTOS DEPOIS / NÃO AGORA; some depois de encerrar', async () => {
  const h = await setup('2026-12-01T00:35:00Z'); // seg 21:35 SP
  await h.call('PUT', '/api/settings', { winddown: { enabled: true, time: '21:40' }, morning: { enabled: false } });
  await h.tick(6);
  const [inv] = h.sent();
  assert.equal(inv.title, '🌙 Está chegando seu horário de desacelerar.');
  assert.equal(inv.body, 'Quer encerrar o dia e deixar amanhã organizado?');
  assert.deepEqual(inv.actions.map((a) => a.title), ['ENCERRAR DIA', '15 MINUTOS DEPOIS', 'NÃO AGORA']);
  assert.ok(inv.data.actions.close_day.open, 'ENCERRAR DIA abre o fluxo no app');

  // 15 MINUTOS DEPOIS
  const r = await h.call('POST', '/api/notification-action', { token: inv.data.token, action: 'later15' });
  assert.ok(r.until);
  await h.tick(15);
  assert.equal(h.sent()[0]?.title, '🌙 Está chegando seu horário de desacelerar.');

  // depois de encerrar, um novo "15 min" não toca mais
  const st = await h.call('POST', '/api/closure/start', {});
  await h.call('POST', '/api/notification-action', { token: inv.data.token, action: 'later15' });
  await h.call('POST', `/api/closure/${st.session.id}/finish`);
  await h.tick(16);
  assert.equal(h.sent().length, 0);
});

test('sugestão de horário nunca cai em cima de outra coisa', async () => {
  const h = await setup('2026-12-01T00:30:00Z'); // seg 21:30 SP
  await h.call('POST', '/api/tasks', { title: 'Separar as pastas', date: '2026-12-01', time: '09:00', duration_min: 20 });
  const st = await h.call('POST', '/api/closure/start', {});
  const { items } = await h.call('POST', `/api/closure/${st.session.id}/interpret`, { text: 'Preciso mandar o orçamento para o João amanhã cedo.\nLigar para a Ana amanhã às 9h' });
  assert.equal(items[0].time, '09:20', 'cedo → primeiro horário livre de manhã');
  assert.equal(items[1].time, '09:00', 'hora dita pela pessoa é respeitada');
});
