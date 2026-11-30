// Textos das notificações (pt-BR). Regras de tom:
//  - contextual: diz O QUE fazer agora, nunca "você tem uma tarefa pendente";
//  - conversa, não alarme: "Quer tentar agora ou prefere reorganizar?";
//  - nunca culpa: nada de "atrasada", "você falhou", "não concluída";
//  - uma coisa por vez: sempre um único próximo passo.
import { localTime, localDate, prettyTime, relativeDay } from './time.js';

export const KIND_EMOJI = { task: '🔔', focus: '🧠', appointment: '📍', routine: '🔁' };

/** "Pagar conta" → "pagar conta" (preserva siglas/nomes como "PIX", "João"). */
export function lowerFirst(s) {
  if (!s) return s;
  if (s.length > 1 && s[1] === s[1].toUpperCase() && /[A-ZÀ-Ý]/.test(s[1])) return s;
  return s[0].toLocaleLowerCase('pt-BR') + s.slice(1);
}

function stripDot(s) { return s.replace(/[.!\s]+$/u, ''); }

/** "Pagar conta" → "Hora de pagar conta"; "Caminhada" → "Hora da caminhada"; "Treino" → "Hora do treino". */
export function horaDe(title) {
  const t = stripDot(title.trim());
  const first = t.split(/\s+/)[0].toLowerCase();
  const looksVerb = first.length > 3 && /(ar|er|ir|or|ôr)$/.test(first);
  if (looksVerb) return `Hora de ${lowerFirst(t)}`;
  let prep = 'de';
  if (/as$/.test(first)) prep = 'das';
  else if (/os$/.test(first)) prep = 'dos';
  else if (/a$/.test(first)) prep = 'da';
  else if (/o$/.test(first)) prep = 'do';
  return `Hora ${prep} ${lowerFirst(t)}`;
}

export function prettyMinutes(min) {
  if (min < 60) return `${min} minutos`;
  const h = Math.floor(min / 60), m = min % 60;
  if (!m) return h === 1 ? '1 hora' : `${h} horas`;
  return `${h}h${String(m).padStart(2, '0')}`;
}

const A = {
  now: { action: 'now', title: 'FAZER AGORA' },
  start: { action: 'start', title: 'COMEÇAR' },
  snooze: (m) => ({ action: 'snooze', title: `ADIAR ${m} MIN` }),
  done: { action: 'done', title: 'CONCLUÍDO' },
  doneShort: { action: 'done', title: 'FEITO' },
  reorganize: { action: 'reorganize', title: 'REORGANIZAR', open: true },
  findSlot: { action: 'find_slot', title: 'ENCONTRAR HORÁRIO' },
  tomorrow: { action: 'tomorrow', title: 'AMANHÃ' },
  pause: { action: 'pause', title: 'PAUSAR' },
  cont: { action: 'continue', title: 'CONTINUAR' },
  more10: { action: 'more10', title: 'MAIS 10 MIN' },
  resume: { action: 'resume', title: 'VOLTAR' },
  end: { action: 'end', title: 'ENCERRAR' },
  ack: { action: 'ack', title: 'ENTENDI' },
  capture: { action: 'capture', title: 'REGISTRAR', open: true },
  allGood: { action: 'dismiss', title: 'ESTÁ TUDO CERTO' },
  viewDay: { action: 'open', title: 'VER O DIA', open: true },
};

function occTime(occ, tz) { return localTime(new Date(occ.at), tz); }

/** Ações principais de "começar" de acordo com o tipo de tarefa. */
function startActions(task, s) {
  if (task.kind === 'focus') return [A.start, A.snooze(s.snoozeMinutes)];
  if (task.kind === 'routine') return [A.doneShort, A.snooze(s.snoozeMinutes)];
  return [A.now, A.snooze(s.snoozeMinutes), A.done];
}

const build = {
  start({ task, occ, settings: s, data }) {
    const prefix = data?.snoozed ? 'Combinado, voltei. ' : '';
    if (task.kind === 'focus') {
      const goal = `${lowerFirst(stripDot(task.title))}${task.duration_min ? ` por ${task.duration_min} minutos` : ''}`;
      const lines = [`${prefix}Seu único objetivo agora é ${goal}.`];
      if (task.next_step) lines.push(`Primeiro passo: ${stripDot(task.next_step)}.`);
      lines.push('Começar agora?');
      return { title: `${task.emoji || '🧠'} Hora de começar.`, body: lines.join('\n'), actions: startActions(task, s) };
    }
    if (task.kind === 'appointment') {
      return { title: `${task.emoji || '📍'} Agora: ${stripDot(task.title)}`, body: task.message || task.next_step || 'Está na hora.', actions: [A.ack] };
    }
    const lines = [];
    if (task.message) lines.push(task.message);
    if (task.next_step) lines.push(`🎯 Próximo passo: ${stripDot(task.next_step)}.`);
    if (task.duration_min) lines.push(`Você reservou ${task.duration_min} minutos para isso.`);
    if (!lines.length && task.kind !== 'routine') lines.push('Uma coisa de cada vez. Dá para resolver agora?');
    return {
      title: `${task.emoji || KIND_EMOJI[task.kind] || '🔔'} ${horaDe(task.title)}.`,
      body: prefix + lines.join('\n'),
      actions: startActions(task, s),
    };
  },

  prealert({ task, occ, tz }) {
    const t = occTime(occ, tz);
    const lines = [`${stripDot(task.title)} — ${t}.`];
    if (task.travel_min) {
      const leave = localTime(new Date(new Date(occ.at).getTime() - task.travel_min * 60000), tz);
      lines.push(`Você precisa sair às ${leave}.`);
    }
    if (task.next_step) lines.push(stripDot(task.next_step) + '.');
    return { title: `⏰ Em ${prettyMinutes(task.prealert_min)}:`, body: lines.join('\n'), actions: [A.ack] };
  },

  leave_soon({ task, occ, tz }) {
    return {
      title: '⏰ Daqui a 15 minutos você precisa sair.',
      body: `${stripDot(task.title)} — ${occTime(occ, tz)}.`,
      actions: [A.ack],
    };
  },

  leave_now({ task, occ, tz }) {
    return {
      title: '🚪 Hora de sair.',
      body: `${stripDot(task.title)} — ${occTime(occ, tz)}. Bom caminho!`,
      actions: [A.ack],
    };
  },

  nudge({ task, occ, tz }) {
    return {
      title: `🎯 ${stripDot(task.title)}`,
      body: `Você tinha planejado fazer isso às ${prettyTime(occTime(occ, tz))}. Quer tentar agora ou prefere reorganizar?`,
      actions: [task.kind === 'focus' ? A.start : A.now, A.reorganize, A.snooze(15)],
    };
  },

  reschedule_offer({ task }) {
    return {
      title: `🎯 ${stripDot(task.title)}`,
      body: 'Tudo bem. Seu dia mudou. Quer que eu encontre outro horário?',
      actions: [A.findSlot, A.tomorrow],
    };
  },

  focus_end({ session }) {
    const what = session.title ? ` de ${lowerFirst(stripDot(session.title))}` : ' de foco';
    return {
      title: `✓ ${session.planned_min} minutos${what}.`,
      body: 'Como foi? Pode marcar como feito ou seguir mais um pouco.',
      actions: session.occurrence_id ? [A.done, A.more10] : [A.end, A.more10],
    };
  },

  hyperfocus({ session, settings: s, now }) {
    const elapsed = Math.round((now - new Date(session.started_at)) / 60000);
    return {
      title: `🧠 Você está focado há ${prettyMinutes(elapsed)}.`,
      body: `Quer fazer uma pausa de ${s.breakMinutes} minutos?`,
      actions: [A.pause, A.cont],
      silent: true, // não interrompe obrigatoriamente
    };
  },

  break_end({ session }) {
    const what = session.title ? lowerFirst(stripDot(session.title)) : 'o que você estava fazendo';
    return { title: '☕ Pausa feita.', body: `Voltar para ${what}?`, actions: [A.resume, A.end] };
  },

  winddown() {
    return {
      title: '🌙 Está chegando seu horário de desacelerar.',
      body: 'Antes de encerrar o dia, existe alguma coisa que você precisa tirar da cabeça?',
      actions: [{ ...A.capture, url: './#/capturar?origem=desacelerar' }, A.allGood],
    };
  },

  digest({ lead, leadTask, count, importantCount, tz, settings: s }) {
    const n = importantCount || count;
    const title = importantCount
      ? `📋 Você tem ${n} ${n === 1 ? 'coisa importante' : 'coisas importantes'} hoje.`
      : `📋 Hoje tem ${n} coisas no seu dia.`;
    const when = lead.untimed ? '' : ` — ${prettyTime(occTime(lead, tz))}`;
    return {
      title,
      body: `Vamos começar pela primeira?\n🎯 ${stripDot(leadTask.title)}${when}`,
      actions: [leadTask.kind === 'focus' ? A.start : A.now, A.viewDay],
      occurrenceId: lead.id,
    };
  },

  group({ task, occ, others, settings: s }) {
    const step = task.next_step ? `${stripDot(task.title)}: ${lowerFirst(stripDot(task.next_step))}` : stripDot(task.title);
    return {
      title: '🎯 Próximo passo:',
      body: `${step}.\nDepois cuidamos do restante${others > 0 ? ` (${others} na fila)` : ''}.`,
      actions: startActions(task, s),
      occurrenceId: occ.id,
    };
  },

  next_step({ task, occ, settings: s }) {
    return {
      title: '✓ Feito. 🎯 Próximo passo:',
      body: `${stripDot(task.next_step ? `${task.title}: ${lowerFirst(task.next_step)}` : task.title)}.\nDepois cuidamos do restante.`,
      actions: startActions(task, s).slice(0, 2),
      occurrenceId: occ.id,
      silent: true,
    };
  },

  rescheduled({ task, occ, tz, now }) {
    const day = relativeDay(occ.local_date, localDate(now, tz));
    return {
      title: '✓ Combinado.',
      body: `Movi “${stripDot(task.title)}” para ${day} às ${occTime(occ, tz)}. Até lá, pode deixar comigo.`,
      actions: [],
      silent: true,
    };
  },

  test() {
    return {
      title: '🔔 Notificações ativadas.',
      body: 'É assim que eu vou chamar você quando chegar a hora. Pode deixar o resto comigo.',
      actions: [],
    };
  },
};

export function buildMessage(type, ctx) {
  const fn = build[type];
  if (!fn) throw new Error(`tipo de notificação desconhecido: ${type}`);
  return fn(ctx);
}
