// 🌙 Fechamento cognitivo — "Encerrar o dia".
//
// Durante o dia o app ajuda a agir; à noite, ajuda a PARAR de agir:
//   pensamento → registro → organização → plano → encerramento.
//
// Este módulo:
//   - interpreta o "despejo mental" (tarefa? preocupação? ideia?) sem nunca criar
//     nada sozinho: tudo vira uma PROPOSTA que o usuário confirma ou edita;
//   - dá um destino a cada pendência (concluir, reagendar, cancelar, virar ideia, dividir);
//   - prepara o essencial de amanhã;
//   - encerra o dia e liga o modo descanso (só o essencial notifica).
//
// Linguagem: sem culpa e sem diagnóstico. Nunca "você falhou", nunca "você tem TDAH".
import { parseCapture } from './capture.js';
import { createAgenda, freeSlots } from './agenda.js';
import { localDate, localTime, addDays, weekday, zonedToUtc, nextLocalTime, relativeDay, prettyTime } from './time.js';
import { httpError } from './engine.js';

const STEPS = ['revisao', 'pendencias', 'despejo', 'amanha', 'checagem', 'fechamento'];
const WORRY = /(preocupad|ansios|nervos|aflit|angusti|com medo|\bmedo\b|tens[oa]\b|estressad|n[aã]o sei se|n[aã]o vou conseguir|n[aã]o vai dar|falta(m)? muit|atrasad|pesad[oa] demais|t[aá] dif[ií]cil)/i;
const IDEA = /^\s*(ideia|id[eé]ia|e se\b|talvez\b|seria (legal|bom)|pensei em|quem sabe)/i;
const ACTION_VERB = /\b(\p{L}+(ar|er|ir))\b/iu;

// ---------------------------------------------------------------- interpretação

/** Separa o texto livre em pensamentos (linhas e frases). */
export function splitThoughts(text) {
  return String(text || '')
    .split(/\n+|(?<=[.!?;])\s+(?=\p{Lu})/u)
    .map((s) => s.trim().replace(/^[-•*\d.)\s]+/, ''))
    .filter((s) => s.length > 1)
    .slice(0, 12);
}

/** "Estou preocupado porque ainda preciso terminar o site" → "terminar o site". */
export function worryObjective(text, opts) {
  let t = String(text)
    .replace(/,?\s*e\s+(ainda\s+)?falta(m)?\s+muit[ao]s?\s*(coisa|coisas)?[^.]*[.!]?\s*$/i, '')
    .replace(/^\s*(eu\s+)?(estou|est[oô]u|t[oô]|fico|ando|me\s+sinto)\s+(muito\s+|meio\s+|um\s+pouco\s+)?(preocupad[oa]|ansios[oa]|nervos[oa]|tens[oa]|aflit[oa]|estressad[oa])\s*(porque|pois|com|que|por|sobre)?\s*/i, '')
    .replace(/^\s*(com\s+)?medo\s+de\s+/i, '');
  const p = parseCapture(t, opts);
  let title = p.title.replace(/^(ainda|que|de)\s+/i, '').replace(/^(a|o)\s+/i, (m) => m);
  title = title.replace(/\s+(ainda|também)$/i, '');
  return { objective: title.charAt(0).toLocaleLowerCase('pt-BR') + title.slice(1), deadline: p.explicitDate ? p.date : null };
}

/**
 * Plano em etapas pequenas até o prazo (ou 3 dias, se não houver prazo).
 * Retorna [{date, title, duration_min}] — o horário é sugerido depois, olhando a agenda.
 */
export function makePlan(objective, { today, deadline = null }) {
  const start = addDays(today, 1);
  let days = [];
  if (deadline && deadline >= start) {
    for (let d = start; d <= deadline && days.length < 14; d = addDays(d, 1)) days.push(d);
  } else if (deadline) {
    days = [start];
  } else {
    days = [start, addDays(start, 1), addDays(start, 2)];
  }
  if (days.length > 4) {
    // espalha em até 4 etapas, sempre terminando no prazo
    const n = days.length;
    days = [0, Math.round((n - 1) / 3), Math.round((2 * (n - 1)) / 3), n - 1].map((i) => days[i]);
    days = [...new Set(days)];
  }
  const o = objective;
  const lastVerb = deadline ? 'Finalizar e entregar' : 'Concluir';
  // "entregar o site" já diz o fim: vira "Entregar o site" em vez de "Finalizar e entregar: entregar o site".
  const finalTitle = /^(entregar|terminar|finalizar|concluir|enviar|publicar)\b/i.test(o)
    ? o.charAt(0).toLocaleUpperCase('pt-BR') + o.slice(1) : `${lastVerb}: ${o}`;
  const templates = {
    1: [[finalTitle, 30]],
    2: [[`Listar o que falta e começar: ${o}`, 30], [finalTitle, 30]],
    3: [[`Listar o que falta e começar: ${o}`, 30], [`Avançar: ${o}`, 30], [finalTitle, 20]],
    4: [[`Listar o que falta e começar: ${o}`, 30], [`Avançar: ${o}`, 30], [`Revisar: ${o}`, 20], [finalTitle, 15]],
  };
  return templates[days.length].map(([title, duration_min], i) => ({ date: days[i], title, duration_min }));
}

/**
 * Interpreta um pensamento. Nunca decide sozinho: devolve uma proposta.
 *  - task:  { title, date, time, explicitDate, summary }
 *  - worry: { objective, deadline, plan }   (oferece CRIAR PLANO ou APENAS REGISTRAR)
 *  - idea:  { text }
 */
export function interpretThought(text, { now, tz, defaultTime = '09:00' }) {
  const today = localDate(now, tz);
  const opts = { now, tz, defaultTime, defaultDay: 'tomorrow' };
  if (IDEA.test(text)) return { type: 'idea', text: text.replace(IDEA, '').replace(/^[\s:,-]+/, '') || text, original: text };
  if (WORRY.test(text)) {
    const { objective, deadline } = worryObjective(text, opts);
    return { type: 'worry', original: text, objective, deadline, plan: makePlan(objective, { today, deadline }) };
  }
  const p = parseCapture(text, opts);
  const looksTask = ACTION_VERB.test(p.title) || p.explicitDate || p.explicitTime;
  return {
    type: looksTask ? 'task' : 'note',
    original: text,
    title: p.title,
    date: p.date,
    time: p.time,
    explicitDate: p.explicitDate,
    explicitTime: p.explicitTime,
    when: relativeDay(p.date, today),
    summary: `${relativeDay(p.date, today)} às ${prettyTime(p.time)}`,
  };
}

// ---------------------------------------------------------------- serviço

export function createClosure({ db, engine }) {
  const { buildAgenda } = createAgenda({ db, engine });
  const nowIso = () => engine.now().toISOString();

  /** O "dia" do fechamento vira às 4h: encerrar à 00:30 ainda é sobre o dia anterior. */
  const closureDate = (user) => localDate(new Date(engine.now().getTime() - 4 * 3600000), user.timezone);

  async function getSession(user, id) {
    const s = await db.get('SELECT * FROM closure_sessions WHERE id = ? AND user_id = ?', Number(id), user.id);
    if (!s) throw httpError(404, 'Fechamento não encontrado.');
    return s;
  }

  async function finishedToday(user) {
    return !!(await db.get('SELECT 1 FROM closure_sessions WHERE user_id = ? AND local_date = ? AND finished_at IS NOT NULL', user.id, closureDate(user)));
  }

  async function record(session, user, kind, action, taskId = null) {
    await db.run('INSERT INTO closure_items (session_id, user_id, kind, action, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      session.id, user.id, kind, action, taskId, nowIso());
  }

  async function markStep(session, step) {
    const steps = JSON.parse(session.steps || '[]');
    if (STEPS.includes(step) && !steps.includes(step)) {
      steps.push(step);
      await db.run('UPDATE closure_sessions SET steps = ? WHERE id = ?', JSON.stringify(steps), session.id);
    }
  }

  // ---- etapa 1: revisão (só números, nada de lista enorme) ----
  async function summary(user, session) {
    const tz = user.timezone;
    const day = session.local_date;
    const start = zonedToUtc(day, '04:00', tz).toISOString();
    const done = (await db.get(`SELECT COUNT(*) c FROM occurrences WHERE user_id = ? AND status = 'done' AND (local_date = ? OR done_at >= ?)`, user.id, day, start)).c;
    const resched = (await db.get(
      `SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND sent_at >= ? AND interaction IN ('snooze', 'find_slot', 'tomorrow')`, user.id, start)).c
      + (await db.get(`SELECT COUNT(*) c FROM closure_items WHERE session_id = ? AND action = 'reschedule'`, session.id)).c;
    const ideas = (await db.get(`SELECT COUNT(*) c FROM thoughts WHERE user_id = ? AND created_at >= ? AND kind IN ('idea', 'note')`, user.id, start)).c;
    const tomorrow = await tomorrowEssentials(user, session);
    return {
      done: Number(done), rescheduled: Number(resched), ideas: Number(ideas),
      appointmentsTomorrow: tomorrow.appointments.length,
    };
  }

  // ---- etapa 2: pendências (só o que ficou sem destino; rotinas voltam sozinhas) ----
  async function pending(user, session) {
    const from = addDays(session.local_date, -7);
    const rows = await db.all(
      `SELECT o.id, o.task_id, o.local_date, o.at, o.untimed, o.status, o.snooze_count, o.rescheduled,
              t.title, t.kind, t.emoji, t.duration_min, t.important, t.date AS task_date, t.time AS task_time
       FROM occurrences o JOIN tasks t ON t.id = o.task_id
       WHERE o.user_id = ? AND o.status IN ('pending', 'in_progress') AND t.archived = 0 AND t.recurrence IS NULL
         AND t.kind != 'appointment' AND o.local_date >= ? AND o.local_date <= ?
       ORDER BY t.important DESC, o.local_date, o.at`, user.id, from, session.local_date,
    );
    const out = [];
    for (const r of rows) {
      const times = Number((await db.get(`SELECT COUNT(*) c FROM closure_items WHERE task_id = ? AND action = 'reschedule'`, r.task_id)).c);
      out.push({
        occurrenceId: r.id, taskId: r.task_id, title: r.title, kind: r.kind, emoji: r.emoji, important: !!r.important,
        date: r.local_date, time: r.untimed ? null : localTime(new Date(r.at), user.timezone),
        inProgress: r.status === 'in_progress',
        // aprendizado sem julgamento: só uma sugestão quando algo já foi adiado algumas vezes
        postponed: r.snooze_count >= 2 || times >= 1 || !!r.rescheduled,
      });
    }
    return out;
  }

  /** Dia mais leve desta semana (a partir de depois de amanhã). */
  async function lightestDayThisWeek(user, today) {
    const start = addDays(today, 2);
    const wd = weekday(today);
    const daysLeft = wd === 0 ? 0 : 7 - wd; // até domingo
    const n = Math.max(daysLeft - 1, 3);
    const { agenda } = await buildAgenda(user, start, n);
    const candidates = agenda.filter((d) => weekday(d.date) !== 0 || n <= 3);
    candidates.sort((a, b) => a.items.length - b.items.length || a.date.localeCompare(b.date));
    return (candidates[0] || agenda[0]).date;
  }

  /** Primeiro horário livre do dia (depois das 09:00) que caiba a duração. */
  async function suggestTime(user, date, duration = 30) {
    const { agenda } = await buildAgenda(user, date, 1);
    const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
    const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    for (const f of freeSlots(agenda[0].items, { start: '09:00', end: '21:00', min: duration })) {
      const s = toMin(f.start);
      return fmt(Math.ceil(s / 15) * 15 <= toMin(f.end) - duration ? Math.ceil(s / 15) * 15 : s);
    }
    return user.settings.defaultReminderTime || '09:00';
  }

  /** Primeiro horário livre a partir de `from` (mesmo dia) que caiba a duração. */
  async function freeTimeFrom(user, date, from, duration = 30) {
    const { agenda } = await buildAgenda(user, date, 1);
    const slot = freeSlots(agenda[0].items, { start: from, end: '22:00', min: duration })[0];
    return slot ? slot.start : from;
  }

  async function resolvePending(user, session, occurrenceId, { action, when, date, time, steps }) {
    const occ = await engine.ownOcc(user, occurrenceId);
    const task = await db.getTask(occ.task_id);
    const today = session.local_date;
    let message;
    switch (action) {
      case 'done':
        await engine.handleAction(user, { action: 'done', occurrenceId: occ.id, notify: false });
        message = '✓ Concluída. Fica registrado.';
        break;
      case 'reschedule': {
        let target = date;
        if (when === 'tomorrow') target = addDays(today, 1);
        else if (when === 'week') target = await lightestDayThisWeek(user, today);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(target || '')) throw httpError(400, 'Escolha quando.');
        const t = /^\d{2}:\d{2}$/.test(time || '') ? time : (occ.untimed ? await suggestTime(user, target, task.duration_min || 30) : localTime(new Date(occ.at), user.timezone));
        // Tarefa avulsa: muda a própria tarefa (agenda, "meus compromissos" e lembretes acompanham).
        await engine.updateTask(user, task.id, { date: target, time: t });
        message = `✓ Está planejado para ${relativeDay(target, localDate(engine.now(), user.timezone))} às ${prettyTime(t)}.`;
        break;
      }
      case 'cancel':
        await engine.deleteTask(user, task.id);
        message = 'Tudo bem. Não precisa mais pensar nisso.';
        break;
      case 'idea':
        await db.run(`INSERT INTO thoughts (user_id, session_id, text, kind, status, created_at) VALUES (?, ?, ?, 'idea', 'open', ?)`,
          user.id, session.id, task.title, nowIso());
        await engine.deleteTask(user, task.id);
        message = '💡 Guardei como ideia. Sem data, sem pressão.';
        break;
      case 'split': {
        const list = (steps || []).map((x) => (typeof x === 'string' ? { title: x } : x)).filter((x) => x?.title?.trim()).slice(0, 8);
        if (!list.length) throw httpError(400, 'Escreva pelo menos uma etapa.');
        let d = addDays(today, 1);
        for (const st of list) {
          const dur = Number(st.duration_min) || 20;
          const date2 = st.date || d;
          const t2 = st.time || await suggestTime(user, date2, dur);
          const nt = await engine.createTask(user, { title: st.title.trim(), date: date2, time: t2, duration_min: dur, kind: 'task', source: 'fechamento' });
          await record(session, user, 'pending', 'split-step', nt.id);
          d = addDays(date2, 1);
        }
        await engine.deleteTask(user, task.id);
        message = `✓ Dividi em ${list.length} ${list.length === 1 ? 'etapa' : 'etapas'}, uma por dia, começando amanhã.`;
        break;
      }
      default:
        throw httpError(400, 'Destino inválido.');
    }
    await record(session, user, 'pending', action, task.id);
    return { ok: true, message };
  }

  // ---- etapa 3: despejo mental ----
  function interpret(user, text) {
    const items = splitThoughts(text).map((t) => interpretThought(t, {
      now: engine.now(), tz: user.timezone, defaultTime: user.settings.defaultReminderTime,
    }));
    return { items };
  }

  async function withSuggestedTimes(user, plan) {
    const out = [];
    for (const st of plan) out.push({ ...st, time: st.time || await suggestTime(user, st.date, st.duration_min) });
    return out;
  }

  async function confirmTask(user, session, { title, date, time, duration_min, original }) {
    if (!title?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw httpError(400, 'Falta o quê ou quando.');
    const task = await engine.createTask(user, { title, date, time: time || null, duration_min: duration_min || null, kind: 'task', source: 'fechamento' });
    if (original) {
      await db.run(`INSERT INTO thoughts (user_id, session_id, text, kind, status, task_id, created_at) VALUES (?, ?, ?, 'note', 'planned', ?, ?)`,
        user.id, session.id, original, task.id, nowIso());
    }
    await record(session, user, 'thought', 'task', task.id);
    const today = localDate(engine.now(), user.timezone);
    return {
      task,
      message: date === addDays(today, 1) ? '✓ Está planejado para amanhã.' : `✓ Está planejado para ${relativeDay(date, today)}.`,
      reassurance: 'Você não precisa continuar tentando lembrar disso.',
    };
  }

  async function confirmPlan(user, session, { objective, original, steps }) {
    const list = (steps || []).filter((s) => s?.title?.trim() && /^\d{4}-\d{2}-\d{2}$/.test(s.date || '')).slice(0, 8);
    if (!list.length) throw httpError(400, 'O plano está vazio.');
    const ids = [];
    for (const st of list) {
      const t = await engine.createTask(user, {
        title: st.title.trim(), date: st.date, time: st.time || null, duration_min: Number(st.duration_min) || 30,
        kind: 'task', source: 'plano',
      });
      ids.push(t.id);
      await record(session, user, 'plan', 'plan-step', t.id);
    }
    await db.run(`INSERT INTO thoughts (user_id, session_id, text, kind, status, task_id, created_at) VALUES (?, ?, ?, 'worry', 'planned', ?, ?)`,
      user.id, session.id, original || objective || 'Plano', ids[0], nowIso());
    return { ok: true, tasks: ids.length, message: '✓ Está planejado.', reassurance: 'Você não precisa resolver isso agora.' };
  }

  async function saveThought(user, session, { text, kind = 'note' }) {
    if (!String(text || '').trim()) throw httpError(400, 'Nada para registrar.');
    const k = ['idea', 'worry', 'note'].includes(kind) ? kind : 'note';
    await db.run(`INSERT INTO thoughts (user_id, session_id, text, kind, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)`,
      user.id, session?.id ?? null, String(text).trim().slice(0, 1000), k, nowIso());
    if (session) await record(session, user, 'thought', k === 'idea' ? 'idea' : 'note');
    return { ok: true, message: '✓ Deixei isso registrado.' };
  }

  // ---- etapa 4: amanhã (só o essencial) ----
  async function tomorrowEssentials(user, session) {
    const tomorrow = addDays(session.local_date, 1);
    const { agenda } = await buildAgenda(user, tomorrow, 1);
    const items = agenda[0].items;
    const appointments = items.filter((i) => i.time && (i.kind === 'appointment' || !i.recurring)).slice(0, 5);
    const priority = items.filter((i) => !i.recurring && (i.important || !i.time || i.kind === 'focus'))
      .concat(items.filter((i) => !i.recurring && i.time && i.kind === 'task' && !appointments.includes(i)))
      .filter((v, i, a) => a.indexOf(v) === i && !appointments.includes(v)).slice(0, 3);
    const routines = items.filter((i) => i.recurring);
    return {
      date: tomorrow,
      appointments: appointments.map((i) => ({ time: i.time, title: i.title, emoji: i.emoji })),
      priority: priority.map((i) => ({ time: i.time, title: i.title, emoji: i.emoji })),
      firstItem: items.find((i) => i.time) ? { time: items.find((i) => i.time).time, title: items.find((i) => i.time).title } : null,
      routineCount: routines.length,
    };
  }

  // ---- fluxo ----
  async function start(user, { source = 'dashboard' } = {}) {
    const day = closureDate(user);
    let session = await db.get('SELECT * FROM closure_sessions WHERE user_id = ? AND local_date = ? ORDER BY id DESC LIMIT 1', user.id, day);
    const alreadyClosed = !!session?.finished_at;
    if (!session || alreadyClosed) {
      const r = await db.run('INSERT INTO closure_sessions (user_id, local_date, source, started_at) VALUES (?, ?, ?, ?)', user.id, day, source, nowIso());
      session = await db.get('SELECT * FROM closure_sessions WHERE id = ?', r.lastId);
    }
    await markStep(session, 'revisao');
    return { session: { id: session.id, date: day }, alreadyClosed, summary: await summary(user, session), pendingCount: (await pending(user, session)).length };
  }

  async function finish(user, session) {
    const now = engine.now();
    const items = await db.all('SELECT kind, action FROM closure_items WHERE session_id = ?', session.id);
    const stats = {};
    for (const i of items) stats[`${i.kind}:${i.action}`] = (stats[`${i.kind}:${i.action}`] || 0) + 1;
    await markStep(session, 'fechamento');
    await db.run('UPDATE closure_sessions SET finished_at = ?, stats = ? WHERE id = ?', now.toISOString(), JSON.stringify(stats), session.id);
    // Modo descanso até o fim do horário de silêncio (ex.: 06:30 de amanhã).
    const endHm = user.settings.quiet?.end || '06:30';
    const restUntil = nextLocalTime(now, endHm, user.timezone);
    await db.run('UPDATE users SET rest_until = ? WHERE id = ?', restUntil.toISOString(), user.id);
    // O convite de desacelerar de hoje não precisa mais tocar.
    await db.cancelJobs(`user_id = ? AND type = 'winddown' AND fire_at <= ?`, user.id, restUntil.toISOString());
    return { ok: true, restUntil: restUntil.toISOString(), message: '✓ Está tudo guardado. Amanhã continuamos daqui.' };
  }

  async function restStatus(user) {
    const u = await db.getUser(user.id);
    const active = !!(u.rest_until && new Date(u.rest_until) > engine.now());
    return { active, until: active ? u.rest_until : null, endsAt: active ? localTime(new Date(u.rest_until), user.timezone) : null, closedToday: await finishedToday(user) };
  }

  async function endRest(user) {
    await db.run('UPDATE users SET rest_until = NULL WHERE id = ?', user.id);
    return { ok: true };
  }

  async function ideas(user) {
    return db.all(`SELECT id, text, kind, status, created_at FROM thoughts WHERE user_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 50`, user.id);
  }

  async function updateThought(user, id, { status }) {
    if (!['open', 'archived', 'done'].includes(status)) throw httpError(400, 'Status inválido.');
    await db.run('UPDATE thoughts SET status = ? WHERE id = ? AND user_id = ?', status, Number(id), user.id);
    return { ok: true };
  }

  return {
    getSession, finishedToday, freeTimeFrom, markStep, start, summary, pending, resolvePending, interpret, withSuggestedTimes,
    confirmTask, confirmPlan, saveThought, tomorrowEssentials, finish, restStatus, endRest, ideas, updateThought,
  };
}
