// "Deixe comigo": transforma uma frase solta em um lembrete.
//   "Não posso esquecer de ligar para o cliente amanhã."
//     → { title: 'Ligar para o cliente', date: amanhã, time: '09:00' }
//   "Amanhã preciso mandar orçamento para o cliente às 14h"
//     → { title: 'Mandar orçamento para o cliente', date: amanhã, time: '14:00' }
import { addDays, weekday, localDate, localMinutes, hmToMinutes, prettyTime, relativeDay } from './time.js';

const WD = { domingo: 0, segunda: 1, terca: 2, quarta: 3, quinta: 4, sexta: 5, sabado: 6 };
const strip = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

const FILLERS = [
  /(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(eu\s+)?(n[aã]o\s+posso\s+(me\s+)?esquecer\s+(de|da|do)?)/iu,
  /(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(n[aã]o\s+(me\s+)?(deixa|deixe)\s+esquecer\s+(de|da|do)?)/iu,
  /(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(me\s+)?lembr(e|a|ar)\s+(-?me\s+)?(de|da|do)?(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu,
  /(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(n[aã]o\s+)?esquecer\s+(de|da|do)?(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu,
  /(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(eu\s+)?(preciso|tenho\s+que|tenho\s+de|devo|vou)\s+(de\s+)?/iu,
  /(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))deixa\s+comigo(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu,
];

/**
 * @param text frase do usuário
 * @param opts {now: Date, tz: string, defaultTime: 'HH:MM', defaultDay: 'today'|'tomorrow'}
 */
export function parseCapture(text, { now, tz, defaultTime = '09:00', defaultDay = 'auto' }) {
  let s = ` ${String(text || '').trim()} `;
  const today = localDate(now, tz);
  let date = null, time = null, period = null;

  const take = (re, fn) => {
    const m = s.match(re);
    if (!m) return false;
    fn(m);
    s = s.replace(m[0], ' ');
    return true;
  };

  // ---- dia ----
  take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))depois\s+de\s+amanh[aã](?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, () => { date = addDays(today, 2); })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))amanh[aã](?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, () => { date = addDays(today, 1); })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))hoje(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, () => { date = today; })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(?:na\s+|no\s+|nessa\s+|nesta\s+|pr[oó]xim[ao]\s+)?(domingo|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado)(?:-feira)?(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, (m) => {
      const target = WD[strip(m[1].toLowerCase())];
      let diff = (target - weekday(today) + 7) % 7;
      if (diff === 0) diff = 7;
      date = addDays(today, diff);
    })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/u, (m) => {
      const [y0] = today.split('-').map(Number);
      let y = m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : y0;
      const cand = `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
      date = cand < today && !m[3] ? `${y + 1}${cand.slice(4)}` : cand;
    })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))dia\s+(\d{1,2})(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, (m) => {
      const d = Number(m[1]);
      const [y, mo] = today.split('-').map(Number);
      let cand = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (cand < today) cand = mo === 12 ? `${y + 1}-01-${String(d).padStart(2, '0')}` : `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      date = cand;
    });

  // ---- hora ----
  take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(?:[àa]s?\s+|ao\s+)?meio[-\s]dia(?:\s+e\s+meia)?(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, (m) => { time = /meia/.test(m[0]) ? '12:30' : '12:00'; })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(?:[àa]s?\s+)?meia[-\s]noite(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, () => { time = '00:00'; })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(?:[àa]s?\s+|por\s+volta\s+d[ae]s?\s+)?(\d{1,2})(?:\s*(?:h|:|hs|horas?)\s*(\d{2})?)(?:\s*min)?(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, (m) => {
      time = `${String(m[1]).padStart(2, '0')}:${m[2] || '00'}`;
    })
    || take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))[àa]s\s+(\d{1,2})(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, (m) => { time = `${String(m[1]).padStart(2, '0')}:00`; });
  if (time && Number(time.slice(0, 2)) > 23) time = null;

  take(/(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))(?:de|pela|na|à|a)\s+(manh[aã]|tarde|noite)(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))/iu, (m) => { period = strip(m[1].toLowerCase()); });
  if (!period) take(/(?<![\p{L}\d])(?:bem\s+|logo\s+)?cedo(?![\p{L}\d])/iu, () => { period = 'manha'; });
  if (time && period && ['tarde', 'noite'].includes(period)) {
    const h = Number(time.slice(0, 2));
    if (h < 12) time = `${String(h + 12).padStart(2, '0')}${time.slice(2)}`;
  }
  if (!time && period) time = { manha: '09:00', tarde: '14:00', noite: '19:00' }[period];

  // ---- título ----
  for (const re of FILLERS) s = s.replace(re, ' ');
  let title = s.replace(/\s+/g, ' ').replace(/^[\s,.;:-]+|[\s,.;:!-]+$/g, '').trim();
  title = title.replace(/^(que|de|a|o)\s+/i, '');
  if (!title) title = String(text || '').trim();
  title = title.charAt(0).toLocaleUpperCase('pt-BR') + title.slice(1);

  const explicitTime = !!time;
  const explicitDate = !!date;
  if (!date) {
    // Sem dia: se ainda dá tempo hoje, hoje; à noite (ou na desaceleração), amanhã.
    const late = localMinutes(now, tz) >= hmToMinutes('18:00');
    date = defaultDay === 'tomorrow' || (defaultDay === 'auto' && late && !time) ? addDays(today, 1) : today;
  }
  if (!time) time = defaultTime;
  // Hora já passou hoje? Joga para amanhã.
  if (date === today && hmToMinutes(time) <= localMinutes(now, tz)) {
    if (explicitTime) date = addDays(today, 1);
    else time = nextRoundTime(localMinutes(now, tz) + 60);
  }

  return {
    title: title.slice(0, 200),
    date, time, explicitTime, explicitDate,
    summary: `${relativeDay(date, today)} às ${prettyTime(time)}`,
  };
}

function nextRoundTime(min) {
  const v = Math.min(Math.ceil(min / 15) * 15, 23 * 60 + 45);
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
}
