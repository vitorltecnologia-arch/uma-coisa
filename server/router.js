// Rotas da API, independentes de servidor: roda no Node (server/app.js)
// e no Deno do Supabase (supabase/functions/api/index.ts).
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { DEFAULT_SETTINGS, mergeSettings } from './db.js';
import { hashSecret } from './signer.js';
import { httpError } from './engine.js';
import { parseCapture } from './capture.js';
import { localDate, addDays, isValidTimeZone, zonedToUtc, localTime } from './time.js';
import { describeRule } from './recurrence.js';
import { createAgenda, freeSlots } from './agenda.js';
import { createClosure } from './closure.js';
import { createShare } from './share.js';

export { freeSlots };

export function createRouter({ db, engine, channels, signer, cronSecret = null }) {
  const { buildAgenda } = createAgenda({ db, engine });
  const closure = createClosure({ db, engine });
  const share = createShare({ db, engine });
  const routes = [];
  const route = (method, pattern, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth });
  };

  const authUser = async (headers) => {
    const m = String(headers.authorization || '').match(/^Bearer ([\w-]+)\.([\w-]+)$/);
    if (!m) throw httpError(401, 'Não autenticado.');
    const same = (a, b) => a && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    const h = hashSecret(m[2]);
    let user = await db.getUser(m[1]);
    let ok = user && same(user.secret_hash, h);
    if (!user) {
      // Conta unida a outra: a chave antiga continua valendo e leva para a conta principal.
      const alias = await db.get('SELECT * FROM user_aliases WHERE alias_id = ?', m[1]);
      if (alias && same(alias.secret_hash, h)) { user = await db.getUser(alias.user_id); ok = !!user; }
    }
    if (!ok) throw httpError(401, 'Não autenticado.');
    const tz = headers['x-timezone'];
    if (tz && tz !== user.timezone && isValidTimeZone(tz)) {
      await engine.setTimezone(user, tz);
      return db.getUser(user.id);
    }
    return user;
  };

  // ---------- conta (anônima por dispositivo; pronta para login real depois) ----------
  route('POST', '/api/register', async ({ body }) => {
    const id = crypto.randomUUID().replace(/-/g, '');
    const secret = crypto.randomBytes(24).toString('base64url');
    const tz = isValidTimeZone(body?.timezone) ? body.timezone : 'America/Sao_Paulo';
    await db.run('INSERT INTO users (id, secret_hash, timezone, settings, created_at) VALUES (?, ?, ?, ?, ?)',
      id, hashSecret(secret), tz, '{}', new Date().toISOString());
    await engine.materializeUser(await db.getUser(id), engine.now());
    return { token: `${id}.${secret}`, userId: id };
  }, { auth: false });

  route('GET', '/api/me', async ({ user }) => ({
    userId: user.id, timezone: user.timezone, settings: user.settings,
    devices: await db.all('SELECT id, channel, user_agent, created_at, last_success_at FROM devices WHERE user_id = ?', user.id),
  }));

  route('GET', '/api/settings', ({ user }) => user.settings);
  route('PUT', '/api/settings', async ({ user, body }) => {
    const next = mergeSettings(user.settings, body);
    validateSettings(next);
    await db.run('UPDATE users SET settings = ? WHERE id = ?', JSON.stringify(next), user.id);
    const fresh = await db.getUser(user.id);
    await engine.resetUserSchedule(fresh);
    return fresh.settings;
  });

  // ---------- push ----------
  route('GET', '/api/push/public-key', () => channels.publicInfo().webpush, { auth: false });

  route('POST', '/api/push/subscribe', async ({ user, body, headers }) => {
    const sub = body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) throw httpError(400, 'Inscrição inválida.');
    if (!/^https:\/\//.test(sub.endpoint)) throw httpError(400, 'Endpoint inválido.');
    await db.run(`INSERT INTO devices (user_id, channel, endpoint, keys, user_agent, created_at) VALUES (?, 'webpush', ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys, user_agent = excluded.user_agent, failures = 0`,
    user.id, sub.endpoint, JSON.stringify(sub.keys), String(headers['user-agent'] || '').slice(0, 200), new Date().toISOString());
    // Um aparelho = um registro: inscrições antigas do mesmo aparelho (reinstalação, ícone repetido)
    // saem, para a notificação não chegar duas vezes.
    const ua = String(headers['user-agent'] || '').slice(0, 200);
    if (ua) await db.run('DELETE FROM devices WHERE user_id = ? AND user_agent = ? AND endpoint != ?', user.id, ua, sub.endpoint);
    return { ok: true };
  });

  // Chamado pelo service worker quando o navegador troca a inscrição (pushsubscriptionchange).
  route('POST', '/api/push/resubscribe', async ({ body }) => {
    const { oldEndpoint, subscription } = body || {};
    const dev = oldEndpoint && await db.get('SELECT * FROM devices WHERE endpoint = ?', oldEndpoint);
    if (!dev || !subscription?.endpoint) throw httpError(404, 'Inscrição antiga não encontrada.');
    await db.run('UPDATE devices SET endpoint = ?, keys = ?, failures = 0 WHERE id = ?', subscription.endpoint, JSON.stringify(subscription.keys), dev.id);
    return { ok: true };
  }, { auth: false });

  route('POST', '/api/push/unsubscribe', async ({ user, body }) => {
    await db.run('DELETE FROM devices WHERE user_id = ? AND endpoint = ?', user.id, body?.endpoint || '');
    return { ok: true };
  });

  route('POST', '/api/push/test', async ({ user }) => {
    const r = await engine.sendNow(user, 'test');
    if (r.status !== 'sent') throw httpError(409, r.reason === 'sem-dispositivo' ? 'Nenhum aparelho com notificações ativas.' : 'Não consegui entregar a notificação.');
    return { ok: true };
  });

  // ---------- tarefas ----------
  route('GET', '/api/tasks', async ({ user }) =>
    (await db.activeTasks(user.id)).map((t) => ({ ...t, recurrence_label: describeRule(t.recurrence) })));
  route('POST', '/api/tasks', ({ user, body }) => engine.createTask(user, body || {}));
  route('PATCH', '/api/tasks/:id', ({ user, body, params }) => engine.updateTask(user, params.id, body || {}));
  route('DELETE', '/api/tasks/:id', async ({ user, params }) => { await engine.deleteTask(user, params.id); return { ok: true }; });

  // ---------- dia ----------
  route('GET', '/api/day', async ({ user, query }) => {
    const now = engine.now();
    for (const t of await db.activeTasks(user.id)) await engine.materializeTask(t, user, now);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(query.get('date') || '') ? query.get('date') : localDate(now, user.timezone);
    const rows = (await db.all(
      `SELECT o.*, t.title, t.kind, t.next_step, t.duration_min, t.important, t.emoji, t.recurrence, t.travel_min, t.prealert_min
       FROM occurrences o JOIN tasks t ON t.id = o.task_id
       WHERE o.user_id = ? AND o.local_date = ? AND t.archived = 0 AND o.status != 'skipped'
       ORDER BY o.untimed DESC, o.at ASC`, user.id, day,
    )).map((o) => ({ ...o, time: o.untimed ? null : localTime(new Date(o.at), user.timezone), important: !!o.important, recurrence: o.recurrence ? JSON.parse(o.recurrence) : null }));
    const next = (await engine.todayPending(user, day))[0] || null;
    const session = (await engine.activeSession(user)) || null;
    return { date: day, today: localDate(now, user.timezone), occurrences: rows, nextId: next?.id ?? null, session, rest: await closure.restStatus(user), name: user.settings.name || '' };
  });

  // ---------- agenda: o que está marcado (inclusive recorrentes) e horários livres ----------
  route('GET', '/api/agenda', async ({ user, query }) => {
    const tz = user.timezone;
    const today = localDate(engine.now(), tz);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(query.get('from') || '') ? query.get('from') : today;
    const days = Math.min(Math.max(Number(query.get('days')) || 7, 1), 62);
    return buildAgenda(user, from, days);
  });

  // Compromissos avulsos (não recorrentes) daqui pra frente — "será que eu marquei?"
  route('GET', '/api/appointments', async ({ user, query }) => {
    const today = localDate(engine.now(), user.timezone);
    const q = String(query.get('q') || '').trim().toLowerCase();
    const strip = (x) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return (await db.activeTasks(user.id))
      .filter((t) => !t.recurrence && t.date >= today)
      .filter((t) => !q || strip(`${t.title} ${t.next_step || ''}`).includes(strip(q)))
      .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')))
      .map((t) => ({ id: t.id, title: t.title, kind: t.kind, emoji: t.emoji, date: t.date, time: t.time, duration_min: t.duration_min, important: t.important }));
  });

  // ---------- convites: alguém adiciona coisas na sua rotina (sem entrar na sua conta) ----------
  route('GET', '/api/shares', ({ user }) => share.list(user));
  route('POST', '/api/shares', ({ user, body }) => share.create(user, body || {}));
  route('DELETE', '/api/shares/:id', ({ user, params }) => share.revoke(user, params.id));
  route('GET', '/api/shared/:token', ({ params, query }) => share.view(params.token, query.get('from')), { auth: false });
  route('POST', '/api/shared/:token/tasks', ({ params, body }) => share.add(params.token, body || {}), { auth: false });
  route('DELETE', '/api/shared/:token/tasks/:id', ({ params }) => share.remove(params.token, params.id), { auth: false });

  // ---------- 🌙 fechamento cognitivo ("Encerrar o dia") ----------
  route('POST', '/api/closure/start', ({ user, body }) => closure.start(user, { source: body?.source === 'notificacao' ? 'notificacao' : 'dashboard' }));
  const sess = (user, id) => closure.getSession(user, id);
  route('POST', '/api/closure/:id/step', async ({ user, params, body }) => {
    await closure.markStep(await sess(user, params.id), body?.step);
    return { ok: true };
  });
  route('GET', '/api/closure/:id/pending', async ({ user, params }) => closure.pending(user, await sess(user, params.id)));
  route('POST', '/api/closure/:id/pending/:occ', async ({ user, params, body }) =>
    closure.resolvePending(user, await sess(user, params.id), Number(params.occ), body || {}));
  route('POST', '/api/closure/:id/interpret', async ({ user, params, body }) => {
    await sess(user, params.id);
    const { items } = closure.interpret(user, body?.text);
    for (const it of items) {
      if (it.type === 'worry') it.plan = await closure.withSuggestedTimes(user, it.plan);
      // Sem hora de relógio dita ("10h", "14:30"), sugere o primeiro horário livre — nunca em cima de outra coisa.
      if ((it.type === 'task' || it.type === 'note') && !/\d{1,2}\s*(h|:|horas?)/i.test(it.original)) {
        it.time = await closure.freeTimeFrom(user, it.date, it.time, 30);
        it.summary = `${it.when} às ${it.time}`;
      }
    }
    return { items };
  });
  route('POST', '/api/closure/:id/task', async ({ user, params, body }) => closure.confirmTask(user, await sess(user, params.id), body || {}));
  route('POST', '/api/closure/:id/plan', async ({ user, params, body }) => closure.confirmPlan(user, await sess(user, params.id), body || {}));
  route('POST', '/api/closure/:id/thought', async ({ user, params, body }) => closure.saveThought(user, await sess(user, params.id), body || {}));
  route('GET', '/api/closure/:id/tomorrow', async ({ user, params }) => closure.tomorrowEssentials(user, await sess(user, params.id)));
  route('POST', '/api/closure/:id/finish', async ({ user, params }) => closure.finish(user, await sess(user, params.id)));
  route('GET', '/api/rest', ({ user }) => closure.restStatus(user));
  route('POST', '/api/rest/end', ({ user }) => closure.endRest(user));
  route('GET', '/api/ideas', ({ user }) => closure.ideas(user));
  route('PATCH', '/api/ideas/:id', ({ user, params, body }) => closure.updateThought(user, params.id, body || {}));

  route('POST', '/api/occurrences/:id/action', ({ user, params, body }) =>
    engine.handleAction(user, { action: body?.action, occurrenceId: Number(params.id), notify: false }));

  route('POST', '/api/occurrences/:id/reschedule', ({ user, params, body }) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body?.date || '')) throw httpError(400, 'Data inválida.');
    return engine.rescheduleOccurrence(user, params.id, body);
  });

  route('GET', '/api/occurrences/:id/suggest', async ({ user, params }) => {
    const occ = await engine.ownOcc(user, params.id);
    const task = await db.getTask(occ.task_id);
    const slot = await engine.findSlot(user, occ, task, engine.now());
    return { at: slot.toISOString(), date: localDate(slot, user.timezone), time: localTime(slot, user.timezone) };
  });

  // ---------- foco ----------
  route('POST', '/api/focus', ({ user, body }) =>
    engine.startFocus(user, { title: body?.title || null, minutes: Number(body?.minutes) || 25, occurrenceId: body?.occurrenceId || null }));
  route('POST', '/api/focus/:id/action', ({ user, params, body }) =>
    engine.handleAction(user, { action: body?.action, sessionId: Number(params.id), notify: false }));

  // ---------- ações vindas da notificação (service worker) ----------
  // Autenticadas pelo token assinado que veio dentro da própria notificação.
  route('POST', '/api/notification-action', async ({ body }) => {
    const claims = signer.verify(body?.token);
    if (!claims) throw httpError(401, 'Este lembrete expirou.');
    const user = await db.getUser(claims.u);
    if (!user) throw httpError(401, 'Usuário não encontrado.');
    return engine.handleAction(user, { action: String(body.action || 'open'), occurrenceId: claims.o, sessionId: claims.s, notificationId: claims.n });
  }, { auth: false });

  // Dados da notificação para a tela "Agora" (aberta ao tocar no corpo da notificação).
  route('GET', '/api/notification', async ({ query }) => {
    const claims = signer.verify(query.get('t'));
    if (!claims) throw httpError(401, 'Este lembrete expirou.');
    const n = await db.get('SELECT id, type, title, body, occurrence_id, interaction FROM notifications WHERE id = ? AND user_id = ?', claims.n, claims.u);
    if (!n) throw httpError(404, 'Notificação não encontrada.');
    const occ = n.occurrence_id ? await db.getOcc(n.occurrence_id) : null;
    const task = occ ? await db.getTask(occ.task_id) : null;
    const session = claims.s ? await db.get('SELECT * FROM focus_sessions WHERE id = ?', claims.s) : null;
    return { notification: n, occurrence: occ || null, task: task && { id: task.id, title: task.title, kind: task.kind, next_step: task.next_step, duration_min: task.duration_min }, session: session || null };
  }, { auth: false });

  // ---------- "deixe comigo" ----------
  const parseFor = (user, text, source) => parseCapture(text, {
    now: engine.now(), tz: user.timezone, defaultTime: user.settings.defaultReminderTime,
    defaultDay: source === 'winddown' ? 'tomorrow' : 'auto',
  });
  route('POST', '/api/capture/parse', ({ user, body }) => parseFor(user, body?.text, body?.source));

  route('POST', '/api/capture', async ({ user, body }) => {
    let { title, date, time, text, source } = body || {};
    if (!title || !date) {
      const p = parseFor(user, text, source);
      title ||= p.title; date ||= p.date; time ||= p.time;
    }
    const task = await engine.createTask(user, { title, date, time, kind: 'task', source: source === 'winddown' ? 'winddown' : 'capture' });
    const today = localDate(engine.now(), user.timezone);
    const when = zonedToUtc(date, time, user.timezone);
    return {
      task,
      confirmation: {
        title: '✓ Deixei registrado.',
        body: `Vou lembrar você ${date === today ? 'hoje' : date === addDays(today, 1) ? 'amanhã' : `em ${date.split('-').reverse().slice(0, 2).join('/')}`} às ${localTime(when, user.timezone)}.`,
      },
    };
  });

  route('GET', '/api/history', ({ user }) => db.all(
    `SELECT n.id, n.type, n.title, n.body, n.sent_at, n.interaction FROM notifications n WHERE n.user_id = ? ORDER BY n.sent_at DESC LIMIT 50`, user.id));

  route('GET', '/api/health', () => ({ ok: true }), { auth: false });

  // Agendador na nuvem: chamado a cada minuto pelo pg_cron do Supabase.
  route('POST', '/api/cron/tick', async ({ headers }) => {
    if (!cronSecret || headers['x-cron-secret'] !== cronSecret) throw httpError(401, 'Não autorizado.');
    return engine.tick();
  }, { auth: false });

  /**
   * @param req {{ method, pathname, query: URLSearchParams, headers: object (chaves minúsculas), body }}
   * @returns {Promise<{status: number, body: any}>}
   */
  return async function handle(req) {
    try {
      const r = routes.find((x) => x.method === req.method && x.re.test(req.pathname));
      if (!r) throw httpError(404, 'Rota não encontrada.');
      const m = req.pathname.match(r.re);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const user = r.auth ? await authUser(req.headers) : null;
      const out = await r.handler({ user, body: req.body, params, query: req.query, headers: req.headers });
      return { status: 200, body: out ?? null };
    } catch (e) {
      if (!e.status) console.error(e);
      return { status: e.status || 500, body: { error: e.status ? e.message : 'Erro interno.' } };
    }
  };
}

function validateSettings(s) {
  const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
  s.name = String(s.name || '').replace(/[<>]/g, '').trim().slice(0, 40);
  if (!['leve', 'normal', 'intensa'].includes(s.intensity)) throw httpError(400, 'Intensidade inválida.');
  for (const v of [s.quiet.start, s.quiet.end, s.winddown.time, s.morning.time, s.defaultReminderTime]) {
    if (!hm.test(v)) throw httpError(400, `Horário inválido: ${v}`);
  }
  for (const k of ['hyperfocusMinutes', 'breakMinutes', 'snoozeMinutes', 'nudgeAfterMinutes']) {
    const v = Number(s[k]);
    if (!Number.isInteger(v) || v < 1 || v > 600) throw httpError(400, `${k} inválido`);
  }
  for (const k of Object.keys(DEFAULT_SETTINGS.categories)) s.categories[k] = !!s.categories[k];
}
