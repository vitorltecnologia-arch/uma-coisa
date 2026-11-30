// Regras de recorrência avaliadas em datas LOCAIS do usuário.
//
// rule = null (evento único) | {
//   freq: 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval',
//   days?: number[]   // weekly: dias da semana 0..6 (padrão: dia da âncora)
//   every?: number    // weekly/interval: a cada N (semanas / dias). Padrão 1.
//   unit?: 'day'|'week' // interval: unidade (padrão 'day')
//   until?: 'YYYY-MM-DD'
// }
import { addDays, weekday, diffDays, daysInMonth, zonedToUtc, localDate } from './time.js';

export const FREQS = ['daily', 'weekdays', 'weekly', 'monthly', 'interval'];

export function normalizeRule(rule) {
  if (!rule || !rule.freq) return null;
  if (!FREQS.includes(rule.freq)) throw new Error(`recorrência inválida: ${rule.freq}`);
  const out = { freq: rule.freq };
  if (rule.freq === 'weekly' || (rule.freq === 'interval' && rule.unit === 'week')) {
    const days = [...new Set((rule.days || []).map(Number))].filter((d) => d >= 0 && d <= 6).sort();
    if (days.length) out.days = days;
  }
  if (rule.freq === 'weekly' || rule.freq === 'interval') {
    const every = Math.max(1, Math.min(365, Number(rule.every) || 1));
    if (every > 1 || rule.freq === 'interval') out.every = every;
  }
  if (rule.freq === 'interval') out.unit = rule.unit === 'week' ? 'week' : 'day';
  if (rule.until) out.until = rule.until;
  return out;
}

/** A data local `ymd` é uma ocorrência da regra ancorada em `anchor`? */
export function matches(rule, anchor, ymd) {
  if (ymd < anchor) return false;
  if (!rule) return ymd === anchor;
  if (rule.until && ymd > rule.until) return false;
  const wd = weekday(ymd);
  const dd = diffDays(anchor, ymd);
  switch (rule.freq) {
    case 'daily':
      return true;
    case 'weekdays':
      return wd >= 1 && wd <= 5;
    case 'weekly':
    case 'interval': {
      if (rule.freq === 'interval' && rule.unit !== 'week') return dd % (rule.every || 1) === 0;
      const days = rule.days?.length ? rule.days : [weekday(anchor)];
      if (!days.includes(wd)) return false;
      // semanas contadas a partir do domingo da semana da âncora
      const weekIdx = Math.floor((dd + weekday(anchor)) / 7);
      return weekIdx % (rule.every || 1) === 0;
    }
    case 'monthly': {
      const [ay, am, ad] = anchor.split('-').map(Number);
      const [y, m, d] = ymd.split('-').map(Number);
      void ay; void am;
      const target = Math.min(ad, daysInMonth(y, m)); // dia 31 → último dia do mês
      return d === target;
    }
    default:
      return false;
  }
}

/**
 * Ocorrências de uma tarefa cujo instante cai em [fromUtc, toUtc).
 * Tarefas sem horário geram ocorrências "sem hora" (untimed) ancoradas às 00:00 locais.
 */
export function occurrencesBetween(task, fromUtc, toUtc, tz) {
  const out = [];
  const startDay = addDays(localDate(fromUtc, tz), -1);
  const endDay = addDays(localDate(toUtc, tz), 1);
  let day = task.date > startDay ? task.date : startDay;
  let guard = 0;
  while (day <= endDay && guard++ < 800) {
    if (matches(task.recurrence, task.date, day)) {
      const at = zonedToUtc(day, task.time || '00:00', tz);
      if (at >= fromUtc && at < toUtc) {
        out.push({ key: task.time ? `${day}T${task.time}` : day, localDate: day, at, untimed: !task.time });
      }
    }
    day = addDays(day, 1);
  }
  return out;
}

const DAY_SHORT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

export function describeRule(rule) {
  if (!rule) return '';
  switch (rule.freq) {
    case 'daily': return 'todos os dias';
    case 'weekdays': return 'dias úteis';
    case 'monthly': return 'todo mês';
    case 'weekly': {
      const d = (rule.days || []).map((x) => DAY_SHORT[x]).join(', ');
      const base = rule.every > 1 ? `a cada ${rule.every} semanas` : 'toda semana';
      return d ? `${base} (${d})` : base;
    }
    case 'interval':
      if (rule.unit === 'week') return `a cada ${rule.every} semana${rule.every > 1 ? 's' : ''}`;
      return rule.every === 1 ? 'todos os dias' : `a cada ${rule.every} dias`;
    default: return '';
  }
}
