// Agenda: o que está marcado em qualquer intervalo (inclusive recorrentes,
// remarcações e concluídas) e as janelas livres de cada dia.
import { occurrencesBetween } from './recurrence.js';
import { localDate, localTime, addDays, zonedToUtc } from './time.js';

export function createAgenda({ db, engine }) {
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
      addedBy: String(t.source || '').startsWith('convite:') ? String(t.message || '').replace(/^Pedido por\s*/i, '') : null,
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

  return { buildAgenda };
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

