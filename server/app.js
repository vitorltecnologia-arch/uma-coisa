// Servidor HTTP: API JSON + arquivos estáticos do PWA. Sem framework.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, mergeSettings } from './db.js';
import { hashSecret } from './signer.js';
import { httpError } from './engine.js';
import { parseCapture } from './capture.js';
import { localDate, addDays, isValidTimeZone, zonedToUtc, localTime } from './time.js';
import { describeRule } from './recurrence.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

export function createApp({ db, engine, channels, signer }) {
  const routes = [];
  const route = (method, pattern, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth });
  };

  const authUser = (req) => {
    const h = req.headers.authorization || '';
    const m = h.match(/^Bearer ([\w-]+)\.([\w-]+)$/);
    if (!m) throw httpError(401, 'Não autenticado.');
    const user = db.getUser(m[1]);
    const ok = user && crypto.timingSafeEqual(Buffer.from(user.secret_hash), Buffer.from(hashSecret(m[2])));
    if (!ok) throw httpError(401, 'Não autenticado.');
    const tz = req.headers['x-timezone'];
    if (tz && tz !== user.timezone && isValidTimeZone(tz)) {
      engine.setTimezone(user, tz);
      return db.getUser(user.id);
    }
    return user;
  };

  // ---------- conta (anônima por dispositivo; pronta para login real depois) ----------
  route('POST', '/api/register', ({ body }) => {
    const id = crypto.randomUUID().replace(/-/g, '');
    const secret = crypto.randomBytes(24).toString('base64url');
    const tz = isValidTimeZone(body?.timezone) ? body.timezone : 'America/Sao_Paulo';
    db.run('INSERT INTO users (id, secret_hash, timezone, settings, created_at) VALUES (?, ?, ?, ?, ?)',
      id, hashSecret(secret), tz, '{}', new Date().toISOString());
    engine.materializeUser(db.getUser(id), engine.now());
    return { token: `${id}.${secret}`, userId: id };
  }, { auth: false });

  route('GET', '/api/me', ({ user }) => ({
    userId: user.id, timezone: user.timezone, settings: user.settings,
    devices: db.all('SELECT id, channel, user_agent, created_at, last_success_at FROM devices WHERE user_id = ?', user.id),
  }));

  route('GET', '/api/settings', ({ user }) => user.settings);
  route('PUT', '/api/settings', ({ user, body }) => {
    const next = mergeSettings(user.settings, body);
    validateSettings(next);
    db.run('UPDATE users SET settings = ? WHERE id = ?', JSON.stringify(next), user.id);
    const fresh = db.getUser(user.id);
    engine.resetUserSchedule(fresh);
    return fresh.settings;
  });

  // ---------- push ----------
  route('GET', '/api/push/public-key', () => channels.publicInfo().webpush, { auth: false });

  route('POST', '/api/push/subscribe', ({ user, body, req }) => {
    const sub = body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) throw httpError(400, 'Inscrição inválida.');
    if (!/^https:\/\//.test(sub.endpoint)) throw httpError(400, 'Endpoint inválido.');
    db.run(`INSERT INTO devices (user_id, channel, endpoint, keys, user_agent, created_at) VALUES (?, 'webpush', ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys, user_agent = excluded.user_agent, failures = 0`,
    user.id, sub.endpoint, JSON.stringify(sub.keys), String(req.headers['user-agent'] || '').slice(0, 200), new Date().toISOString());
    return { ok: true };
  });

  // Chamado pelo service worker quando o navegador troca a inscrição (pushsubscriptionchange).
  route('POST', '/api/push/resubscribe', ({ body }) => {
    const { oldEndpoint, subscription } = body || {};
    const dev = oldEndpoint && db.get('SELECT * FROM devices WHERE endpoint = ?', oldEndpoint);
    if (!dev || !subscription?.endpoint) throw httpError(404, 'Inscrição antiga não encontrada.');
    db.run('UPDATE devices SET endpoint = ?, keys = ?, failures = 0 WHERE id = ?', subscription.endpoint, JSON.stringify(subscription.keys), dev.id);
    return { ok: true };
  }, { auth: false });

  route('POST', '/api/push/unsubscribe', ({ user, body }) => {
    db.run('DELETE FROM devices WHERE user_id = ? AND endpoint = ?', user.id, body?.endpoint || '');
    return { ok: true };
  });

  route('POST', '/api/push/test', async ({ user }) => {
    const r = await engine.sendNow(user, 'test');
    if (r.status !== 'sent') throw httpError(409, r.reason === 'sem-dispositivo' ? 'Nenhum aparelho com notificações ativas.' : 'Não consegui entregar a notificação.');
    return { ok: true };
  });

  // ---------- tarefas ----------
  route('GET', '/api/tasks', ({ user }) =>
    db.activeTasks(user.id).map((t) => ({ ...t, recurrence_label: describeRule(t.recurrence) })));
  route('POST', '/api/tasks', ({ user, body }) => engine.createTask(user, body || {}));
  route('PATCH', '/api/tasks/:id', ({ user, body, params }) => engine.updateTask(user, params.id, body || {}));
  route('DELETE', '/api/tasks/:id', ({ user, params }) => { engine.deleteTask(user, params.id); return { ok: true }; });

  // ---------- dia ----------
  route('GET', '/api/day', ({ user, query }) => {
    const now = engine.now();
    for (const t of db.activeTasks(user.id)) engine.materializeTask(t, user, now);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(query.get('date') || '') ? query.get('date') : localDate(now, user.timezone);
    const rows = db.all(
      `SELECT o.*, t.title, t.kind, t.next_step, t.duration_min, t.important, t.emoji, t.recurrence, t.travel_min, t.prealert_min
       FROM occurrences o JOIN tasks t ON t.id = o.task_id
       WHERE o.user_id = ? AND o.local_date = ? AND t.archived = 0 AND o.status != 'skipped'
       ORDER BY o.untimed DESC, o.at ASC`, user.id, day,
    ).map((o) => ({ ...o, time: o.untimed ? null : localTime(new Date(o.at), user.timezone), important: !!o.important, recurrence: o.recurrence ? JSON.parse(o.recurrence) : null }));
    const next = engine.todayPending(user, day)[0] || null;
    const session = engine.activeSession(user);
    return { date: day, today: localDate(now, user.timezone), occurrences: rows, nextId: next?.id ?? null, session };
  });

  route('POST', '/api/occurrences/:id/action', async ({ user, params, body }) =>
    engine.handleAction(user, { action: body?.action, occurrenceId: Number(params.id), notify: false }));

  route('POST', '/api/occurrences/:id/reschedule', ({ user, params, body }) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body?.date || '')) throw httpError(400, 'Data inválida.');
    return engine.rescheduleOccurrence(user, params.id, body);
  });

  route('GET', '/api/occurrences/:id/suggest', ({ user, params }) => {
    const occ = engine.ownOcc(user, params.id);
    const task = db.getTask(occ.task_id);
    const slot = engine.findSlot(user, occ, task, engine.now());
    return { at: slot.toISOString(), date: localDate(slot, user.timezone), time: localTime(slot, user.timezone) };
  });

  // ---------- foco ----------
  route('POST', '/api/focus', ({ user, body }) =>
    engine.startFocus(user, { title: body?.title || null, minutes: Number(body?.minutes) || 25, occurrenceId: body?.occurrenceId || null }));
  route('POST', '/api/focus/:id/action', async ({ user, params, body }) =>
    engine.handleAction(user, { action: body?.action, sessionId: Number(params.id), notify: false }));

  // ---------- ações vindas da notificação (service worker) ----------
  // Autenticadas pelo token assinado que veio dentro da própria notificação.
  route('POST', '/api/notification-action', async ({ body }) => {
    const claims = signer.verify(body?.token);
    if (!claims) throw httpError(401, 'Este lembrete expirou.');
    const user = db.getUser(claims.u);
    if (!user) throw httpError(401, 'Usuário não encontrado.');
    return engine.handleAction(user, { action: String(body.action || 'open'), occurrenceId: claims.o, sessionId: claims.s, notificationId: claims.n });
  }, { auth: false });

  // Dados da notificação para a tela "Agora" (aberta ao tocar no corpo da notificação).
  route('GET', '/api/notification', ({ query }) => {
    const claims = signer.verify(query.get('t'));
    if (!claims) throw httpError(401, 'Este lembrete expirou.');
    const n = db.get('SELECT id, type, title, body, occurrence_id, interaction FROM notifications WHERE id = ? AND user_id = ?', claims.n, claims.u);
    if (!n) throw httpError(404, 'Notificação não encontrada.');
    const occ = n.occurrence_id ? db.getOcc(n.occurrence_id) : null;
    const task = occ ? db.getTask(occ.task_id) : null;
    const session = claims.s ? db.get('SELECT * FROM focus_sessions WHERE id = ?', claims.s) : null;
    return { notification: n, occurrence: occ, task: task && { id: task.id, title: task.title, kind: task.kind, next_step: task.next_step, duration_min: task.duration_min }, session };
  }, { auth: false });

  // ---------- "deixe comigo" ----------
  route('POST', '/api/capture/parse', ({ user, body }) => {
    const p = parseCapture(body?.text, {
      now: engine.now(), tz: user.timezone, defaultTime: user.settings.defaultReminderTime,
      defaultDay: body?.source === 'winddown' ? 'tomorrow' : 'auto',
    });
    return p;
  });

  route('POST', '/api/capture', ({ user, body }) => {
    let { title, date, time, text, source } = body || {};
    if (!title || !date) {
      const p = parseCapture(text, { now: engine.now(), tz: user.timezone, defaultTime: user.settings.defaultReminderTime, defaultDay: source === 'winddown' ? 'tomorrow' : 'auto' });
      title ||= p.title; date ||= p.date; time ||= p.time;
    }
    const task = engine.createTask(user, { title, date, time, kind: 'task', source: source === 'winddown' ? 'winddown' : 'capture' });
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

  // ---------- servidor ----------
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) {
        const r = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
        if (!r) throw httpError(404, 'Rota não encontrada.');
        const m = url.pathname.match(r.re);
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : null;
        const user = r.auth ? authUser(req) : null;
        const out = await r.handler({ req, user, body, params, query: url.searchParams });
        return send(res, 200, out);
      }
      return serveStatic(url.pathname, res);
    } catch (e) {
      if (!e.status) console.error(e);
      return send(res, e.status || 500, { error: e.status ? e.message : 'Erro interno.' });
    }
  });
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

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) { reject(httpError(413, 'Muito grande.')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(httpError(400, 'JSON inválido.')); } });
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function serveStatic(pathname, res) {
  let p = decodeURIComponent(pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Não encontrado');
  }
  const ext = path.extname(file);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
  // O service worker e o HTML não podem ficar presos em cache: atualizações chegam na hora.
  headers['Cache-Control'] = ['.html', '.js', '.webmanifest', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=86400';
  if (p === '/sw.js') headers['Service-Worker-Allowed'] = '/';
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}
