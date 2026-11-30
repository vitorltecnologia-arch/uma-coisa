// Rotas da API, independentes de servidor: roda no Node (server/app.js)
// e no Deno do Supabase (supabase/functions/api/index.ts).
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { DEFAULT_SETTINGS, mergeSettings } from './db.js';
import { hashSecret } from './signer.js';
import { httpError } from './engine.js';
import { parseCapture } from './capture.js';
import { localDate, addDays, isValidTimeZone, zonedToUtc, localTime } from './time.js';
import { describeRule, occurrencesBetween } from './recurrence.js';

export function createRouter({ db, engine, channels, signer, cronSecret = null }) {
  const routes = [];
  const route = (method, pattern, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth });
  };

  const authUser = async (headers) => {
    const m = String(headers.authorization || '').match(/^Bearer ([\w-]+)\.([\w-]+)$/);
    if (!m) throw httpError(401, 'Não autenticado.');
    const user = await db.getUser(m[1]);
    const ok = user && crypto.timingSafeEqual(Buffer.from(user.secret_hash), Buffer.from(hashSecret(m[2])));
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
    return { date: day, today: localDate(now, user.timezone), occurrences: rows, nextId: next?.id ?? null, session };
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

  async function buildAgenda(user, from, days) {
    const tz = user.timezone;
    const start = zonedToUtc(from, '00:00', tz);
    const end = zonedToUtc(addDays(from, days), '00:00', tz);
    const tasks = await db.activeTasks(user.id);
    // ocorrências já materializadas (status, remarcações) no intervalo
    const occRows = await db.all(
      `SELECT * FROM occurrences WHERE user_id = ? AND ((local_date >= ? AND local_date < ?) OR (at >= ? AND at < ?))`,
      user.id, from, addDays(from, days), start.toISOString(), end.toISOString(),
    );
    const byKey = new Map(occRows.map((o) => [`${o.task_id}|${o.occ_key}`, o]));
    const items = [];
    const seen = new Set();
    const push = (t, o, computed) => {
      const at = new Date(o?.at ?? computed.at);
      const untimed = o ? !!o.untimed : computed.untimed;
      const date = o ? o.local_date : computed.localDate;
      if (date < from || date >= addDays(from, days)) return;
      items.push({
        taskId: t.id, occurrenceId: o?.id ?? null, date, time: untimed ? null : localTime(at, tz),
        title: t.title, emoji: t.emoji, kind: t.kind, important: t.important,
        duration_min: t.duration_min || (t.kind === 'appointment' ? 60 : null),
        recurring: !!t.recurrence, status: o?.status ?? 'pending', rescheduled: !!o?.rescheduled,
      });
    };
    for (const t of tasks) {
      for (const c of occurrencesBetween(t, start, end, tz)) {
        const o = byKey.get(`${t.id}|${c.key}`);
        if (o) seen.add(o.id);
        if (o?.status === 'skipped') continue;
        push(t, o, c);
      }
    }
    // remarcadas para dentro do intervalo (a data original pode estar fora)
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    for (const o of occRows) {
      if (seen.has(o.id) || o.status === 'skipped' || !taskById.has(o.task_id)) continue;
      if (o.rescheduled) push(taskById.get(o.task_id), o, null);
    }
    items.sort((a, b) => (a.date + (a.time ?? '00:00')).localeCompare(b.date + (b.time ?? '00:00')) || a.title.localeCompare(b.title));
    const out = [];
    for (let i = 0; i < days; i++) {
      const date = addDays(from, i);
      const dayItems = items.filter((x) => x.date === date);
      out.push({ date, items: dayItems, free: freeSlots(dayItems) });
    }
    return { from, days, today: localDate(engine.now(), tz), agenda: out };
  }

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

/** Janelas livres (>= 30 min) entre 06:00 e 23:00, juntando o que se sobrepõe. */
export function freeSlots(items, { start = '06:00', end = '23:00', min = 30 } = {}) {
  const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const busy = items.filter((x) => x.time && x.status !== 'done')
    .map((x) => [toMin(x.time), toMin(x.time) + Math.max(x.duration_min || 15, 5)])
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  let cur = toMin(start);
  const stop = toMin(end);
  for (const [a, b] of busy) {
    if (a - cur >= min && a <= stop) out.push({ start: fmt(cur), end: fmt(Math.min(a, stop)) });
    cur = Math.max(cur, b);
  }
  if (stop - cur >= min) out.push({ start: fmt(cur), end: fmt(stop) });
  return out;
}

function validateSettings(s) {
  const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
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
