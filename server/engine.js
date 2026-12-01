// Motor de notificações: transforma tarefas em ocorrências, ocorrências em jobs
// agendados, e jobs vencidos (filtrados pela política) em notificações reais.
//
// Fluxo: usuário registra → materialize() cria ocorrências/jobs → tick() a cada
// 30s pega o que venceu → policy.decide() agrupa/adia/descarta → deliver() envia
// via canal (Web Push) → usuário toca numa ação → handleAction() atualiza o estado
// e agenda o que vem a seguir (ex.: "próximo passo").
import { occurrencesBetween, normalizeRule } from './recurrence.js';
import { decide, jobClass } from './policy.js';
import { buildMessage } from './messages.js';
import {
  zonedToUtc, localDate, localTime, addDays, hmToMinutes, isValidTimeZone, minutesToHm,
} from './time.js';

const MIN = 60000;
const HORIZON_H = 36;
const STALE_MIN = { prealert: 5, leave_soon: 5, leave_now: 10, start: 45, default: 60 };
const KINDS = ['task', 'focus', 'appointment', 'routine'];
const ASSISTIVE_TYPES = ['nudge', 'reschedule_offer', 'digest', 'hyperfocus', 'next_step'];
// Quando o sistema limita os botões (Chrome: 2), ficam os de menor rank — na ordem original.
// Ex.: lembrete → "ADIAR 15 MIN · CONCLUÍDO" (resolver sem abrir o app vale mais que "fazer agora").
const ACTION_RANK = { done: 0, start: 0, find_slot: 0, pause: 0, resume: 0, capture: 0, ack: 0, close_day: 0, snooze: 1, continue: 1, more10: 1, tomorrow: 1, end: 1, later15: 1, dismiss: 2, now: 2, open: 2, reorganize: 3 };
const ACTIONABLE_NOTIF = ['start', 'group', 'nudge', 'reschedule_offer', 'digest', 'next_step'];

export class Engine {
  constructor({ db, channels, signer, now = () => new Date(), log = console }) {
    Object.assign(this, { db, channels, signer, now, log });
    this.running = false;
  }

  // ======================================================================
  // Tarefas
  // ======================================================================

  validateTask(input, user, partial = false) {
    const t = {};
    const has = (k) => input[k] !== undefined;
    if (!partial || has('title')) {
      const title = String(input.title || '').trim();
      if (!title) throw httpError(400, 'Dê um nome para a tarefa.');
      t.title = title.slice(0, 200);
    }
    if (!partial || has('kind')) {
      t.kind = KINDS.includes(input.kind) ? input.kind : 'task';
    }
    if (!partial || has('date')) {
      t.date = /^\d{4}-\d{2}-\d{2}$/.test(input.date || '') ? input.date : localDate(this.now(), user.timezone);
    }
    if (has('time') || !partial) {
      t.time = input.time && /^\d{2}:\d{2}$/.test(input.time) ? input.time : null;
    }
    for (const k of ['duration_min', 'prealert_min', 'travel_min', 'priority']) {
      if (has(k)) {
        const v = input[k] === null || input[k] === '' ? null : Math.round(Number(input[k]));
        if (v !== null && (!Number.isFinite(v) || v < 0 || v > 24 * 60)) throw httpError(400, `${k} inválido`);
        t[k] = v;
      }
    }
    for (const k of ['next_step', 'message', 'emoji', 'source']) {
      if (has(k)) t[k] = input[k] ? String(input[k]).trim().slice(0, 300) : null;
    }
    if (has('important')) t.important = input.important ? 1 : 0;
    if (has('recurrence')) {
      try { t.recurrence = JSON.stringify(normalizeRule(input.recurrence)); } catch (e) { throw httpError(400, e.message); }
      if (t.recurrence === 'null') t.recurrence = null;
    }
    const kind = t.kind;
    if (kind === 'appointment' && !partial && t.prealert_min === undefined) t.prealert_min = 30;
    if (kind === 'focus' && !partial && !t.duration_min) t.duration_min = 25;
    return t;
  }

  async createTask(user, input) {
    const t = this.validateTask(input, user);
    const now = this.now().toISOString();
    const cols = Object.keys(t);
    const r = await this.db.run(
      `INSERT INTO tasks (user_id, ${cols.join(', ')}, created_at, updated_at) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?)`,
      user.id, ...cols.map((c) => t[c]), now, now,
    );
    const task = await this.db.getTask(r.lastId);
    await this.materializeTask(task, user, this.now());
    return task;
  }

  async updateTask(user, id, input) {
    const task = await this.ownTask(user, id);
    const t = this.validateTask(input, user, true);
    const cols = Object.keys(t);
    await this.db.run(`UPDATE tasks SET ${cols.map((c) => `${c} = ?, `).join('')}updated_at = ?, materialized_until = NULL WHERE id = ?`,
      ...cols.map((c) => t[c]), this.now().toISOString(), task.id);
    // Ocorrências futuras ainda não tocadas são recriadas com os novos dados.
    const now = this.now();
    await this.db.tx(async () => {
      const recurring = !!task.recurrence;
      const rows = await this.db.all(
        `SELECT id FROM occurrences WHERE task_id = ? AND status = 'pending' AND rescheduled = 0 ${recurring ? 'AND at > ?' : ''}`,
        ...(recurring ? [task.id, now.toISOString()] : [task.id]),
      );
      for (const r of rows) {
        await this.db.cancelJobs('occurrence_id = ?', r.id);
        await this.db.run(`DELETE FROM occurrences WHERE id = ? AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.occurrence_id = occurrences.id)`, r.id);
        await this.db.run(`UPDATE occurrences SET status = 'skipped' WHERE id = ? AND status = 'pending'`, r.id);
      }
    });
    const fresh = await this.db.getTask(task.id);
    await this.materializeTask(fresh, user, now);
    return fresh;
  }

  async deleteTask(user, id) {
    const task = await this.ownTask(user, id);
    await this.db.run('UPDATE tasks SET archived = 1 WHERE id = ?', task.id);
    await this.db.cancelJobs('occurrence_id IN (SELECT id FROM occurrences WHERE task_id = ?)', task.id);
  }

  async ownTask(user, id) {
    const task = await this.db.getTask(Number(id));
    if (!task || task.user_id !== user.id) throw httpError(404, 'Tarefa não encontrada.');
    return task;
  }

  async ownOcc(user, id) {
    const occ = await this.db.getOcc(Number(id));
    if (!occ || occ.user_id !== user.id) throw httpError(404, 'Ocorrência não encontrada.');
    return occ;
  }

  // ======================================================================
  // Materialização: tarefas → ocorrências → jobs
  // ======================================================================

  async materializeTask(task, user, now) {
    if (task.archived) return;
    const horizon = new Date(now.getTime() + HORIZON_H * 3600000);
    if (task.materialized_until && new Date(task.materialized_until) > new Date(now.getTime() + 24 * 3600000)) return;
    const tz = user.timezone;
    const startOfToday = zonedToUtc(localDate(now, tz), '00:00', tz);
    const from = task.materialized_until ? new Date(Math.max(new Date(task.materialized_until), startOfToday)) : startOfToday;
    const occs = occurrencesBetween(task, from, horizon, tz);
    await this.db.tx(async () => {
      for (const o of occs) {
        const r = await this.db.run(
          `INSERT OR IGNORE INTO occurrences (task_id, user_id, occ_key, local_date, at, untimed) VALUES (?, ?, ?, ?, ?, ?)`,
          task.id, user.id, o.key, o.localDate, o.at.toISOString(), o.untimed ? 1 : 0,
        );
        if (r.changes) await this.scheduleOccurrence(await this.db.getOcc(r.lastId), task, user, now);
      }
      await this.db.run('UPDATE tasks SET materialized_until = ? WHERE id = ?', horizon.toISOString(), task.id);
    });
  }

  /** Cria os jobs de notificação de uma ocorrência (início, pré-alerta, saída, cutucadas). */
  async scheduleOccurrence(occ, task, user, now) {
    if (occ.untimed) return;
    const s = user.settings;
    const at = new Date(occ.at).getTime();
    const jobs = [];
    const add = (type, t, data) => { if (t > now.getTime() - MIN) jobs.push({ type, t, data }); };

    const prealertAt = task.prealert_min ? at - task.prealert_min * MIN : null;
    if (prealertAt && (task.kind === 'appointment' || task.important)) add('prealert', prealertAt);
    if (task.travel_min) {
      const leave = at - task.travel_min * MIN;
      const far = (t) => !prealertAt || Math.abs(t - prealertAt) >= 5 * MIN;
      if (far(leave - 15 * MIN)) add('leave_soon', leave - 15 * MIN);
      if (far(leave)) add('leave_now', leave);
    }
    if (!(task.kind === 'appointment' && prealertAt)) add('start', at);
    if (task.kind === 'task' || task.kind === 'focus') {
      add('nudge', at + (s.nudgeAfterMinutes || 20) * MIN);
      add('reschedule_offer', at + 90 * MIN);
    }
    for (const j of jobs) {
      await this.db.enqueue({ userId: user.id, type: j.type, occurrenceId: occ.id, fireAt: new Date(j.t), dedupeKey: `${j.type}:${occ.id}`, data: j.data });
    }
  }

  /** Jobs diários do usuário: desaceleração e resumo da manhã. */
  async materializeUser(user, now) {
    const tz = user.timezone;
    const today = localDate(now, tz);
    for (const day of [today, addDays(today, 1)]) {
      if (user.settings.winddown?.enabled) {
        const t = zonedToUtc(day, user.settings.winddown.time, tz);
        if (t > now) await this.db.enqueue({ userId: user.id, type: 'winddown', fireAt: t, dedupeKey: `winddown:${user.id}:${day}` });
      }
      if (user.settings.morning?.enabled) {
        const t = zonedToUtc(day, user.settings.morning.time, tz);
        if (t > now) await this.db.enqueue({ userId: user.id, type: 'digest', fireAt: t, dedupeKey: `digest:${user.id}:${day}`, data: { day } });
      }
    }
  }

  /** Chamado quando configurações mudam: refaz os jobs diários. */
  async resetUserSchedule(user) {
    await this.db.cancelJobs(`user_id = ? AND type IN ('winddown', 'digest')`, user.id);
    await this.materializeUser(user, this.now());
  }

  // ======================================================================
  // Ciclo do agendador
  // ======================================================================

  start(intervalMs = 30000) {
    const loop = async () => {
      try { await this.tick(); } catch (e) { this.log.error('[agendador]', e); }
    };
    loop();
    this.timer = setInterval(loop, intervalMs);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  async tick() {
    if (this.running) return { skipped: 'em-andamento' };
    this.running = true;
    // Na nuvem podem existir várias instâncias: um "lock" no banco garante um ciclo por vez.
    const lock = this.db.driver.tryLock ? await this.db.driver.tryLock(424242) : true;
    if (!lock) { this.running = false; return { skipped: 'outra-instancia' }; }
    try {
      const now = this.now();
      for (const user of await this.db.allUsers()) {
        await this.materializeUser(user, now);
        for (const task of await this.db.activeTasks(user.id)) await this.materializeTask(task, user, now);
      }
      const due = await this.db.all(`SELECT * FROM jobs WHERE status = 'pending' AND fire_at <= ? ORDER BY user_id, fire_at`, now.toISOString());
      const byUser = Map.groupBy(due, (j) => j.user_id);
      for (const [userId, jobs] of byUser) {
        const user = await this.db.getUser(userId);
        if (user) await this.processUser(user, jobs, now);
      }
      return { ok: true, due: due.length };
    } finally {
      this.running = false;
      if (this.db.driver.unlock) await this.db.driver.unlock(424242);
    }
  }

  /** Carrega contexto de cada job e descarta o que perdeu sentido. */
  async loadItem(job, user, now) {
    const item = { job: { ...job, data: job.data ? JSON.parse(job.data) : null } };
    const age = (now - new Date(job.fire_at)) / MIN;
    if (age > (STALE_MIN[job.type] ?? STALE_MIN.default)) return { ...item, invalid: 'atrasado-demais' };

    if (job.occurrence_id) {
      item.occ = await this.db.getOcc(job.occurrence_id);
      item.task = item.occ && await this.db.getTask(item.occ.task_id);
      if (!item.occ || !item.task || item.task.archived) return { ...item, invalid: 'tarefa-removida' };
      const st = item.occ.status;
      if (st === 'done' || st === 'skipped') return { ...item, invalid: 'já-resolvida' };
      if (['start', 'nudge', 'reschedule_offer'].includes(job.type) && st !== 'pending') return { ...item, invalid: 'já-iniciada' };
    }
    if (job.session_id) {
      item.session = await this.db.get('SELECT * FROM focus_sessions WHERE id = ?', job.session_id);
      if (!item.session || item.session.ended_at) return { ...item, invalid: 'sessão-encerrada' };
      if (job.type === 'hyperfocus' && item.session.paused_at) return { ...item, invalid: 'em-pausa' };
      if (job.type === 'break_end' && !item.session.paused_at) return { ...item, invalid: 'pausa-já-encerrada' };
    }
    if (job.type === 'winddown') {
      const day = localDate(new Date(now.getTime() - 4 * 3600000), user.timezone);
      const closed = await this.db.get(`SELECT 1 FROM closure_sessions WHERE user_id = ? AND local_date = ? AND finished_at IS NOT NULL`, user.id, day);
      if (closed) return { ...item, invalid: 'dia-encerrado' };
    }
    if (job.type === 'digest') {
      const day = localDate(now, user.timezone);
      const list = await this.todayPending(user, day);
      const threshold = user.settings.morning?.threshold ?? 3;
      if (list.length < threshold) return { ...item, invalid: 'dia-leve' };
      const [lead] = list;
      item.digest = { lead, leadTask: await this.db.getTask(lead.task_id), count: list.length, importantCount: list.filter((o) => o.important).length };
      item.occ = lead; item.task = item.digest.leadTask;
    }
    return item;
  }

  async processUser(user, jobs, now) {
    const tz = user.timezone;
    const items = [];
    for (const job of jobs) {
      const item = await this.loadItem(job, user, now);
      if (item.invalid) await this.db.run(`UPDATE jobs SET status = 'dropped', reason = ? WHERE id = ?`, item.invalid, job.id);
      else items.push(item);
    }
    if (!items.length) return;

    const last = await this.db.get(`SELECT sent_at FROM notifications WHERE user_id = ? AND type NOT IN ('rescheduled', 'test') ORDER BY sent_at DESC LIMIT 1`, user.id);
    const lastAct = await this.db.get(
      `SELECT n.sent_at, n.interaction, o.status FROM notifications n LEFT JOIN occurrences o ON o.id = n.occurrence_id
       WHERE n.user_id = ? AND n.type IN (${ACTIONABLE_NOTIF.map(() => '?').join(',')}) ORDER BY n.sent_at DESC LIMIT 1`,
      user.id, ...ACTIONABLE_NOTIF,
    );
    const startOfToday = zonedToUtc(localDate(now, tz), '00:00', tz).toISOString();
    const assistiveSentToday = Number((await this.db.get(
      `SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND sent_at >= ? AND type IN (${ASSISTIVE_TYPES.map(() => '?').join(',')})`,
      user.id, startOfToday, ...ASSISTIVE_TYPES,
    )).c);
    const session = await this.activeSession(user);

    const decision = decide({
      now, tz, settings: user.settings,
      ignoredStreak: await this.ignoredStreak(user, now),
      lastSentAt: last ? new Date(last.sent_at) : null,
      lastActionableSent: lastAct ? { at: new Date(lastAct.sent_at), pending: !lastAct.interaction && (lastAct.status ?? 'pending') === 'pending' } : null,
      assistiveSentToday,
      // Modo descanso (depois de "Encerrar meu dia"): funciona como silêncio até a hora combinada.
      restUntil: user.rest_until && new Date(user.rest_until) > now ? new Date(user.rest_until) : null,
      activeSession: session && !session.paused_at
        ? { plannedEnd: session.planned_min ? new Date(new Date(session.started_at).getTime() + session.planned_min * MIN) : null }
        : null,
      items,
    });

    for (const { job, until } of decision.defer) {
      await this.db.run(`UPDATE jobs SET fire_at = ?, deferrals = deferrals + 1 WHERE id = ?`, until.toISOString(), job.id);
    }
    for (const { job, reason } of decision.drop) {
      await this.db.run(`UPDATE jobs SET status = 'dropped', reason = ? WHERE id = ?`, reason, job.id);
    }
    for (const d of decision.send) await this.deliver(user, d, now);
  }

  /** Quantas notificações seguidas (com > 30 min) o usuário deixou sem resposta. */
  async ignoredStreak(user, now) {
    const rows = await this.db.all(
      `SELECT interaction, sent_at FROM notifications WHERE user_id = ? AND delivered = 1
       AND type NOT IN ('rescheduled', 'test', 'prealert', 'leave_soon', 'leave_now') ORDER BY sent_at DESC LIMIT 10`, user.id,
    );
    let n = 0;
    for (const r of rows) {
      if (r.interaction && r.interaction !== 'closed') break;
      if (now - new Date(r.sent_at) > 30 * MIN) n++;
    }
    return n;
  }

  async activeSession(user) {
    return await this.db.get(`SELECT * FROM focus_sessions WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`, user.id);
  }

  // ======================================================================
  // Entrega
  // ======================================================================

  async deliver(user, decision, now) {
    const { lead, group, type } = decision;
    const tz = user.timezone;
    const ctx = { task: lead.task, occ: lead.occ, session: lead.session, data: lead.job.data, settings: user.settings, tz, now };
    let msg;
    if (type === 'digest') msg = buildMessage('digest', { ...ctx, ...lead.digest });
    else if (type === 'group') msg = buildMessage('group', { ...ctx, others: group.length - 1 });
    else msg = buildMessage(type, ctx);

    const occId = msg.occurrenceId ?? lead.occ?.id ?? null;
    const sessionId = lead.session?.id ?? lead.job.session_id ?? null;
    const cls = jobClass(lead.job, lead.task);
    const tag = type === 'winddown' ? 'desacelerar'
      : sessionId ? `foco-${sessionId}`
      : occId ? `ocorrencia-${occId}`
      : type;

    const notif = await this.db.run(
      `INSERT INTO notifications (user_id, type, occurrence_id, title, body, tag, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      user.id, type, occId, msg.title, msg.body, tag, now.toISOString(),
    );
    const notificationId = notif.lastId;
    const token = this.signer.sign({ n: notificationId, u: user.id, o: occId, s: sessionId });

    const payload = {
      v: 1,
      title: msg.title,
      body: msg.body,
      tag,
      renotify: true,
      silent: !!msg.silent,
      requireInteraction: cls === 'critical' || type === 'start' || type === 'group',
      timestamp: (lead.occ && !lead.occ.untimed ? new Date(lead.occ.at) : now).getTime(),
      icon: 'icons/icon-192.png',
      badge: 'icons/badge-96.png',
      lang: 'pt-BR',
      actions: msg.actions.map((a) => ({ action: a.action, title: a.title, rank: ACTION_RANK[a.action] ?? 2 })),
      data: {
        token,
        type,
        notificationId,
        occurrenceId: occId,
        // tocar no corpo abre a tela "Agora" com TODAS as ações (útil no iOS, que não mostra botões)
        url: `./#/agora?n=${notificationId}&t=${encodeURIComponent(token)}`,
        actions: Object.fromEntries(msg.actions.map((a) => [a.action, { title: a.title, open: !!a.open, url: a.url || null }])),
      },
    };

    const devices = await this.db.all('SELECT * FROM devices WHERE user_id = ?', user.id);
    const jobIds = group.map((g) => g.job.id).filter(Boolean);
    const markJobs = async (status, reason) => {
      for (const id of jobIds) {
        const isLead = id === lead.job.id;
        await this.db.run(`UPDATE jobs SET status = ?, reason = ?, notification_id = ? WHERE id = ?`,
          isLead ? status : (status === 'sent' ? 'dropped' : status), isLead ? reason : (status === 'sent' ? 'agrupado' : reason), notificationId, id);
      }
    };

    if (!devices.length) {
      await this.db.run('DELETE FROM notifications WHERE id = ?', notificationId);
      await markJobs('dropped', 'sem-dispositivo');
      return { ok: false, reason: 'sem-dispositivo' };
    }

    let ok = false, retry = false;
    for (const device of devices) {
      const channel = this.channels.get(device.channel);
      if (!channel) continue;
      const res = await channel.send(device, payload, {
        ttlSeconds: cls === 'critical' ? 15 * 60 : 60 * 60,
        urgency: cls === 'critical' || type === 'start' ? 'high' : 'normal',
        topic: tag.replace(/[^A-Za-z0-9]/g, '').slice(0, 32), // só letras e números (a Apple recusa hífen)
      });
      if (res.ok) {
        ok = true;
        await this.db.run('UPDATE devices SET last_success_at = ?, failures = 0 WHERE id = ?', now.toISOString(), device.id);
      } else if (res.gone) {
        this.log.info?.(`[push] removendo dispositivo ${device.id}: ${res.error}`);
        await this.db.run('DELETE FROM devices WHERE id = ?', device.id);
      } else {
        retry ||= !!res.retry;
        await this.db.run('UPDATE devices SET failures = failures + 1 WHERE id = ?', device.id);
        this.log.warn?.(`[push] falha no dispositivo ${device.id}: ${res.error}`);
      }
    }

    if (ok) {
      await this.db.run('UPDATE notifications SET delivered = 1 WHERE id = ?', notificationId);
      await markJobs('sent', null);
      return { ok: true, notificationId, payload };
    }
    await this.db.run('DELETE FROM notifications WHERE id = ?', notificationId);
    if (retry && lead.job.id && lead.job.attempts < 3) {
      await this.db.run(`UPDATE jobs SET attempts = attempts + 1, fire_at = ? WHERE id = ?`, new Date(now.getTime() + MIN).toISOString(), lead.job.id);
    } else {
      await markJobs('dropped', 'falha-no-envio');
    }
    return { ok: false };
  }

  /** Envia imediatamente (respostas a ações e teste). */
  async sendNow(user, type, { occurrenceId = null, data = null } = {}) {
    const now = this.now();
    const id = await this.db.enqueue({ userId: user.id, type, occurrenceId, fireAt: now, data });
    const job = await this.db.get('SELECT * FROM jobs WHERE id = ?', id);
    await this.processUser(user, [job], now);
    return await this.db.get('SELECT status, reason FROM jobs WHERE id = ?', id);
  }

  // ======================================================================
  // Ações do usuário (vindas da notificação ou do app)
  // ======================================================================

  async handleAction(user, { action, occurrenceId, sessionId, notificationId, notify = true }) {
    const now = this.now();
    const s = user.settings;
    if (notificationId) {
      await this.db.run(`UPDATE notifications SET interaction = ?, interacted_at = ? WHERE id = ? AND user_id = ? AND (interaction IS NULL OR interaction = 'closed')`,
        action, now.toISOString(), notificationId, user.id);
    }
    const occ = occurrenceId ? await this.ownOcc(user, occurrenceId) : null;
    const task = occ ? await this.db.getTask(occ.task_id) : null;
    let session = sessionId ? await this.db.get('SELECT * FROM focus_sessions WHERE id = ? AND user_id = ?', sessionId, user.id) : null;
    if (!session && occ) session = await this.db.get('SELECT * FROM focus_sessions WHERE occurrence_id = ? AND ended_at IS NULL', occ.id);
    const result = { action, ok: true };

    switch (action) {
      case 'open': case 'ack': case 'dismiss': case 'closed': case 'reorganize': case 'capture': case 'close_day':
        break;

      case 'later15': {
        // "15 MINUTOS DEPOIS" no convite para encerrar o dia
        const at = new Date(now.getTime() + 15 * MIN);
        await this.db.enqueue({ userId: user.id, type: 'winddown', fireAt: at });
        result.until = at.toISOString();
        break;
      }

      case 'now': case 'start': {
        if (!occ) throw httpError(400, 'Nada para começar.');
        await this.db.run(`UPDATE occurrences SET status = 'in_progress', started_at = ? WHERE id = ?`, now.toISOString(), occ.id);
        await this.db.cancelJobs(`occurrence_id = ? AND type IN ('start', 'nudge', 'reschedule_offer')`, occ.id);
        const minutes = task.duration_min || (task.kind === 'focus' ? 25 : null);
        if (minutes || task.kind === 'focus') result.session = await this.startFocus(user, { occurrenceId: occ.id, title: task.title, minutes });
        break;
      }

      case 'done': {
        if (occ) {
          await this.db.run(`UPDATE occurrences SET status = 'done', done_at = ? WHERE id = ?`, now.toISOString(), occ.id);
          await this.db.cancelJobs('occurrence_id = ?', occ.id);
        }
        if (session) await this.endFocus(user, session.id);
        result.next = await this.suggestNext(user, occ?.id, notify);
        break;
      }

      case 'snooze': {
        if (!occ) throw httpError(400, 'Nada para adiar.');
        const minutes = s.snoozeMinutes || 15;
        await this.db.run(`UPDATE occurrences SET snooze_count = snooze_count + 1, status = 'pending' WHERE id = ?`, occ.id);
        await this.db.cancelJobs(`occurrence_id = ? AND type IN ('start', 'nudge', 'reschedule_offer')`, occ.id);
        const count = occ.snooze_count + 1;
        const at = new Date(now.getTime() + minutes * MIN);
        // Depois de adiar algumas vezes, em vez de insistir, oferece reorganizar — sem culpa.
        if (count >= 3) await this.db.enqueue({ userId: user.id, type: 'reschedule_offer', occurrenceId: occ.id, fireAt: at });
        else await this.db.enqueue({ userId: user.id, type: 'start', occurrenceId: occ.id, fireAt: at, data: { snoozed: true } });
        result.until = at.toISOString();
        break;
      }

      case 'find_slot': case 'tomorrow': {
        if (!occ) throw httpError(400, 'Nada para reorganizar.');
        const slot = action === 'tomorrow' ? this.tomorrowSlot(user, occ, task) : await this.findSlot(user, occ, task, now);
        await this.moveOccurrence(user, occ, task, slot);
        result.movedTo = slot.toISOString();
        await this.sendNow(user, 'rescheduled', { occurrenceId: occ.id });
        break;
      }

      case 'pause': {
        if (!session) break;
        await this.db.run('UPDATE focus_sessions SET paused_at = ? WHERE id = ?', now.toISOString(), session.id);
        await this.db.cancelJobs(`session_id = ? AND type IN ('hyperfocus', 'focus_end')`, session.id);
        await this.db.enqueue({ userId: user.id, type: 'break_end', sessionId: session.id, fireAt: new Date(now.getTime() + (s.breakMinutes || 5) * MIN) });
        break;
      }

      case 'continue': {
        if (!session) break;
        await this.db.cancelJobs(`session_id = ? AND type = 'hyperfocus'`, session.id);
        await this.db.enqueue({ userId: user.id, type: 'hyperfocus', sessionId: session.id, fireAt: new Date(now.getTime() + 45 * MIN) });
        break;
      }

      case 'resume': {
        if (!session) break;
        await this.db.run('UPDATE focus_sessions SET paused_at = NULL WHERE id = ?', session.id);
        await this.db.cancelJobs(`session_id = ? AND type = 'break_end'`, session.id);
        await this.db.enqueue({ userId: user.id, type: 'hyperfocus', sessionId: session.id, fireAt: new Date(now.getTime() + (s.hyperfocusMinutes || 90) * MIN) });
        break;
      }

      case 'more10': {
        if (!session) break;
        await this.db.run('UPDATE focus_sessions SET planned_min = COALESCE(planned_min, 0) + 10 WHERE id = ?', session.id);
        await this.db.cancelJobs(`session_id = ? AND type = 'focus_end'`, session.id);
        await this.db.enqueue({ userId: user.id, type: 'focus_end', sessionId: session.id, occurrenceId: session.occurrence_id, fireAt: new Date(now.getTime() + 10 * MIN) });
        break;
      }

      case 'end': {
        if (session) await this.endFocus(user, session.id);
        break;
      }

      default:
        throw httpError(400, `Ação desconhecida: ${action}`);
    }
    return result;
  }

  async startFocus(user, { occurrenceId = null, title = null, minutes = null }) {
    const now = this.now();
    const current = await this.activeSession(user);
    if (current) await this.endFocus(user, current.id);
    const r = await this.db.run(
      `INSERT INTO focus_sessions (user_id, occurrence_id, title, planned_min, started_at) VALUES (?, ?, ?, ?, ?)`,
      user.id, occurrenceId, title, minutes, now.toISOString(),
    );
    const id = r.lastId;
    if (minutes) await this.db.enqueue({ userId: user.id, type: 'focus_end', sessionId: id, occurrenceId, fireAt: new Date(now.getTime() + minutes * MIN) });
    await this.db.enqueue({ userId: user.id, type: 'hyperfocus', sessionId: id, fireAt: new Date(now.getTime() + (user.settings.hyperfocusMinutes || 90) * MIN) });
    return await this.db.get('SELECT * FROM focus_sessions WHERE id = ?', id);
  }

  async endFocus(user, sessionId) {
    await this.db.run('UPDATE focus_sessions SET ended_at = ? WHERE id = ? AND user_id = ? AND ended_at IS NULL', this.now().toISOString(), sessionId, user.id);
    await this.db.cancelJobs('session_id = ?', sessionId);
  }

  /** O que fazer agora? Pendentes de hoje, prioridade → horário. */
  async todayPending(user, day) {
    return await this.db.all(
      `SELECT o.*, t.title, t.kind, t.important, t.priority FROM occurrences o JOIN tasks t ON t.id = o.task_id
       WHERE o.user_id = ? AND o.local_date = ? AND o.status IN ('pending', 'in_progress') AND t.archived = 0 AND t.kind != 'appointment'
       ORDER BY t.important DESC, t.priority DESC, o.untimed ASC, o.at ASC`, user.id, day,
    );
  }

  /** Depois de concluir: "✓ Feito. 🎯 Próximo passo: ...". Respeita a política (pode não enviar). */
  async suggestNext(user, excludeOccId, notify = true) {
    const now = this.now();
    const soon = new Date(now.getTime() + 60 * MIN);
    let next = null;
    for (const o of await this.todayPending(user, localDate(now, user.timezone))) {
      if (o.id === excludeOccId || o.status !== 'pending' || !(o.untimed || new Date(o.at) <= soon)) continue;
      // se o próprio lembrete dele toca nos próximos 10 min, deixa tocar
      const imminent = await this.db.get(`SELECT 1 FROM jobs WHERE occurrence_id = ? AND type = 'start' AND status = 'pending' AND fire_at BETWEEN ? AND ?`,
        o.id, now.toISOString(), new Date(now.getTime() + 10 * MIN).toISOString());
      if (!imminent) { next = o; break; }
    }
    if (!next) return null;
    if (notify) await this.sendNow(user, 'next_step', { occurrenceId: next.id });
    return { occurrenceId: next.id, title: next.title };
  }

  // ---------- reorganização ----------

  async findSlot(user, occ, task, now) {
    const tz = user.timezone;
    const dur = (task.duration_min || 30) * MIN;
    const buffer = 10 * MIN;
    const today = localDate(now, tz);
    const quietStart = user.settings.quiet?.enabled ? user.settings.quiet.start : '22:00';
    const limit = Math.min(zonedToUtc(today, quietStart, tz).getTime(), zonedToUtc(today, '23:30', tz).getTime());
    const busy = (await this.db.all(
      `SELECT o.at, t.duration_min FROM occurrences o JOIN tasks t ON t.id = o.task_id
       WHERE o.user_id = ? AND o.id != ? AND o.untimed = 0 AND o.status IN ('pending', 'in_progress') AND o.at BETWEEN ? AND ?`,
      user.id, occ.id, new Date(now.getTime() - 3 * 3600000).toISOString(), new Date(limit).toISOString(),
    )).map((b) => [new Date(b.at).getTime(), new Date(b.at).getTime() + (b.duration_min || 30) * MIN]);
    const step = 15 * MIN;
    let t = Math.ceil((now.getTime() + 20 * MIN) / step) * step;
    for (; t + dur <= limit; t += step) {
      if (!busy.some(([a, b]) => t < b + buffer && t + dur + buffer > a)) return new Date(t);
    }
    return this.tomorrowSlot(user, occ, task);
  }

  tomorrowSlot(user, occ, task) {
    const tz = user.timezone;
    const day = addDays(localDate(this.now(), tz), 1);
    const time = occ.untimed ? user.settings.defaultReminderTime : localTime(new Date(occ.at), tz);
    return zonedToUtc(day, time || '09:00', tz);
  }

  async moveOccurrence(user, occ, task, when) {
    const tz = user.timezone;
    await this.db.cancelJobs('occurrence_id = ?', occ.id);
    await this.db.run(`UPDATE occurrences SET at = ?, local_date = ?, untimed = 0, status = 'pending', rescheduled = 1, snooze_count = 0 WHERE id = ?`,
      when.toISOString(), localDate(when, tz), occ.id);
    await this.scheduleOccurrence(await this.db.getOcc(occ.id), task, user, this.now());
  }

  /** Reagendar manualmente pelo app (data/hora escolhidas pelo usuário). */
  async rescheduleOccurrence(user, occId, { date, time }) {
    const occ = await this.ownOcc(user, occId);
    const task = await this.db.getTask(occ.task_id);
    const when = zonedToUtc(date, time || user.settings.defaultReminderTime, user.timezone);
    await this.moveOccurrence(user, occ, task, when);
    return await this.db.getOcc(occ.id);
  }

  async setTimezone(user, tz) {
    if (!isValidTimeZone(tz) || tz === user.timezone) return;
    await this.db.run('UPDATE users SET timezone = ? WHERE id = ?', tz, user.id);
    // Horários são "de parede" (14:00 local): ao mudar de fuso, recalculamos o futuro.
    const fresh = await this.db.getUser(user.id);
    for (const t of await this.db.activeTasks(user.id)) await this.updateTask(fresh, t.id, {});
    await this.resetUserSchedule(fresh);
  }
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

export { minutesToHm, hmToMinutes };
