// Utilitários de fuso horário baseados em Intl (sem dependências).
// Toda data "local" é uma string 'YYYY-MM-DD' e todo horário local é 'HH:MM',
// sempre interpretados no fuso IANA do usuário (ex.: 'America/Sao_Paulo').
// Instantes absolutos são Date / ISO em UTC.

const fmtCache = new Map();
function formatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { formatter(tz); return true; } catch { return false; }
}

export function tzParts(date, tz) {
  const out = {};
  for (const p of formatter(tz).formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out; // {year, month, day, hour, minute, second}
}

/** Deslocamento (minutos) do fuso em relação a UTC no instante dado. */
export function offsetMinutes(date, tz) {
  const p = tzParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const t = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((asUtc - t) / 60000);
}

const pad = (n) => String(n).padStart(2, '0');

/**
 * Converte data+hora locais de um fuso para o instante UTC.
 * Em "buracos" de horário de verão, avança para o primeiro horário válido;
 * em horários duplicados, escolhe a primeira ocorrência.
 */
export function zonedToUtc(ymd, hm, tz) {
  const [y, m, d] = ymd.split('-').map(Number);
  const [h, mi] = (hm || '00:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const off1 = offsetMinutes(new Date(guess), tz);
  let t = guess - off1 * 60000;
  const off2 = offsetMinutes(new Date(t), tz);
  if (off2 !== off1) {
    const t2 = guess - off2 * 60000;
    // se t2 reproduz a hora pedida, é a conversão correta; senão estamos num buraco de DST
    t = localTime(new Date(t2), tz) === `${pad(h)}:${pad(mi)}` ? t2 : Math.max(t, t2);
  }
  return new Date(t);
}

export function localDate(date, tz) {
  const p = tzParts(date, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function localTime(date, tz) {
  const p = tzParts(date, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** Minutos desde meia-noite local. */
export function localMinutes(date, tz) {
  const p = tzParts(date, tz);
  return p.hour * 60 + p.minute;
}

export function hmToMinutes(hm) {
  const [h, m] = hm.split(':').map(Number);
  return h * 60 + m;
}

export function minutesToHm(min) {
  const v = ((min % 1440) + 1440) % 1440;
  return `${pad(Math.floor(v / 60))}:${pad(v % 60)}`;
}

export function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** 0 = domingo ... 6 = sábado */
export function weekday(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function diffDays(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Formata 'HH:MM' no estilo brasileiro curto: 14:00, 9:30, 15h. */
export function prettyTime(hm) {
  const [h, m] = hm.split(':').map(Number);
  return m === 0 ? `${h}h` : `${h}:${pad(m)}`;
}

export const WEEKDAYS_PT = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

/** "hoje", "amanhã", "sexta (5/12)" relativo a `todayYmd`. */
export function relativeDay(ymd, todayYmd) {
  const diff = diffDays(todayYmd, ymd);
  if (diff === 0) return 'hoje';
  if (diff === 1) return 'amanhã';
  if (diff === -1) return 'ontem';
  const [, m, d] = ymd.split('-').map(Number);
  if (diff > 1 && diff < 7) return `${WEEKDAYS_PT[weekday(ymd)]} (${d}/${m})`;
  return `${d}/${m}`;
}

/** Está `minutes` dentro da janela [start, end) que pode cruzar a meia-noite? */
export function inWindow(minutes, startHm, endHm) {
  const s = hmToMinutes(startHm), e = hmToMinutes(endHm);
  if (s === e) return false;
  return s < e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

/** Próximo instante UTC (>= now) em que o relógio local marca `hm`. */
export function nextLocalTime(now, hm, tz) {
  const today = localDate(now, tz);
  const t = zonedToUtc(today, hm, tz);
  return t >= now ? t : zonedToUtc(addDays(today, 1), hm, tz);
}
