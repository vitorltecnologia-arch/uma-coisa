// Política de entrega: decide, a cada ciclo, o que vai virar notificação de verdade.
// Função pura (fácil de testar) — recebe os jobs vencidos de UM usuário e o contexto.
//
// Princípios:
//  1. O que o usuário marcou explicitamente (lembretes, compromissos) nunca é descartado
//     por "excesso" — no máximo agrupado ou adiado alguns minutos.
//  2. O que o sistema faz por iniciativa própria (cutucadas, resumo, próximo passo) tem
//     orçamento diário, intervalo mínimo e recua quando o usuário vem ignorando.
//  3. Várias coisas ao mesmo tempo viram UMA notificação: "🎯 Próximo passo: ...".
//  4. Modo silencioso: só passa o que for importante (se o usuário permitir).
import { inWindow, localMinutes, hmToMinutes, nextLocalTime } from './time.js';

export const INTENSITY = {
  leve: { nudges: false, maxAssistivePerDay: 3, minGapMin: 45, groupWindowMin: 20 },
  normal: { nudges: true, maxAssistivePerDay: 8, minGapMin: 15, groupWindowMin: 10 },
  intensa: { nudges: true, maxAssistivePerDay: 20, minGapMin: 5, groupWindowMin: 5 },
};

export const IGNORE_BACKOFF_THRESHOLD = 4;

const ASSISTIVE = new Set(['nudge', 'reschedule_offer', 'digest', 'hyperfocus', 'next_step']);
const ACTIONABLE = new Set(['start', 'nudge', 'reschedule_offer', 'digest']);
const RESPONSES = new Set(['rescheduled', 'test']); // resposta imediata a uma ação do usuário

/** Classe de um job: 'critical' | 'requested' | 'assistive' | 'response'. */
export function jobClass(job, task) {
  if (RESPONSES.has(job.type)) return 'response';
  if (['prealert', 'leave_soon', 'leave_now'].includes(job.type)) return 'critical';
  if (job.type === 'start' && task?.kind === 'appointment') return 'critical';
  if (task?.important && (job.type === 'start')) return 'critical';
  if (ASSISTIVE.has(job.type)) return 'assistive';
  return 'requested';
}

/** Qual chave de `settings.categories` governa este job. */
export function jobCategories(job, task) {
  const cats = [];
  switch (job.type) {
    case 'prealert': case 'leave_soon': case 'leave_now': cats.push('appointments'); break;
    case 'hyperfocus': case 'break_end': cats.push('breaks'); break;
    case 'winddown': cats.push('winddown'); break;
    case 'digest': cats.push('smart'); break;
    case 'nudge': case 'reschedule_offer': case 'next_step': cats.push('smart'); break;
    default: break;
  }
  if (task && ['start', 'nudge', 'reschedule_offer', 'focus_end', 'next_step'].includes(job.type)) {
    cats.push(task.kind === 'appointment' ? 'appointments' : task.kind === 'routine' ? 'routine' : 'tasks');
  }
  return cats;
}

/** Ordem de prioridade para "uma coisa por vez". Menor = mais urgente. */
export function priorityScore({ job, task, occ }) {
  let s = 0;
  if (task?.kind === 'appointment') s -= 1000;
  if (task?.important) s -= 500;
  s -= (task?.priority || 0) * 50;
  if (job.type === 'start') s -= 10;            // o que estava marcado para agora vem antes de cutucadas
  if (occ) s += new Date(occ.at).getTime() / 6e7; // depois, o que estava marcado mais cedo
  return s;
}

export function quietActive(settings, now, tz) {
  const q = settings.quiet;
  return !!(q?.enabled && inWindow(localMinutes(now, tz), q.start, q.end));
}

/**
 * @param ctx {{
 *   now: Date, tz: string, settings: object,
 *   ignoredStreak: number,
 *   lastSentAt: Date|null,                 // última notificação não-resposta enviada
 *   lastActionableSent: {at: Date, pending: boolean}|null,
 *   assistiveSentToday: number,
 *   activeSession: {plannedEnd: Date|null}|null,
 *   items: Array<{job, task?, occ?}>
 * }}
 * @returns {{ send: Array<{type, lead, group: Array}>, defer: Array<{job, until: Date}>, drop: Array<{job, reason}> }}
 */
export function decide(ctx) {
  const { now, tz, settings } = ctx;
  const intensity = INTENSITY[settings.intensity] || INTENSITY.normal;
  const out = { send: [], defer: [], drop: [] };
  const quietByClock = quietActive(settings, now, tz);
  const rest = !!(ctx.restUntil && ctx.restUntil > now);
  const quiet = quietByClock || rest;
  const quietEnd = !quiet ? null : new Date(Math.max(
    quietByClock ? nextLocalTime(now, settings.quiet.end, tz).getTime() : 0,
    rest ? ctx.restUntil.getTime() : 0,
  ));
  let assistiveBudget = intensity.maxAssistivePerDay - (ctx.assistiveSentToday || 0);
  const backoff = (ctx.ignoredStreak || 0) >= IGNORE_BACKOFF_THRESHOLD;
  const minutesSince = (d) => (d ? (now - d) / 60000 : Infinity);

  const candidates = [];
  for (const item of ctx.items) {
    const { job, task } = item;
    const cls = jobClass(job, task);
    item.cls = cls;

    if (cls === 'response') { out.send.push({ type: job.type, lead: item, group: [item] }); continue; }

    const off = jobCategories(job, task).find((c) => settings.categories?.[c] === false);
    if (off) { out.drop.push({ job, reason: `categoria:${off}` }); continue; }

    if (quiet) {
      const allowed = cls === 'critical' && settings.quiet.allowImportant;
      if (!allowed) {
        if (job.type === 'start') out.defer.push({ job, until: quietEnd });
        else out.drop.push({ job, reason: rest && !quietByClock ? 'descanso' : 'silencioso' });
        continue;
      }
    }

    if (cls === 'assistive') {
      if (!intensity.nudges && (job.type === 'nudge' || job.type === 'reschedule_offer')) {
        out.drop.push({ job, reason: 'intensidade' }); continue;
      }
      if (backoff && job.type !== 'hyperfocus') { out.drop.push({ job, reason: 'recuo:ignoradas' }); continue; }
      // "próximo passo" responde a uma ação do usuário: não espera intervalo.
      if (job.type !== 'next_step' && minutesSince(ctx.lastSentAt) < intensity.minGapMin) {
        if (job.type === 'digest' || job.deferrals >= 2) { out.drop.push({ job, reason: 'intervalo' }); continue; }
        out.defer.push({ job, until: new Date(ctx.lastSentAt.getTime() + intensity.minGapMin * 60000) });
        continue;
      }
    }

    // Em sessão de foco: não puxar o usuário para outra coisa (exceto o crítico e a própria sessão).
    if (ctx.activeSession && cls !== 'critical' && !job.session_id && ACTIONABLE.has(job.type)) {
      if ((job.deferrals || 0) < 3) {
        const end = ctx.activeSession.plannedEnd && ctx.activeSession.plannedEnd > now ? ctx.activeSession.plannedEnd : null;
        const until = new Date(Math.min(end ? end.getTime() : Infinity, now.getTime() + 30 * 60000));
        out.defer.push({ job, until });
        continue;
      }
    }

    candidates.push(item);
  }

  // ---- agrupamento: várias coisas "para fazer agora" viram uma só ----
  const actionable = candidates.filter((i) => ACTIONABLE.has(i.job.type) && i.task?.kind !== 'appointment');
  const others = candidates.filter((i) => !actionable.includes(i));

  // Se acabamos de chamar o usuário para outra coisa e ele ainda não respondeu,
  // uma nova cutucada não-crítica espera (o "próximo passo" chega quando ele concluir).
  const recentActionable = ctx.lastActionableSent && ctx.lastActionableSent.pending
    && minutesSince(ctx.lastActionableSent.at) < intensity.groupWindowMin;

  if (actionable.length) {
    actionable.sort((a, b) => priorityScore(a) - priorityScore(b));
    const digest = actionable.find((i) => i.job.type === 'digest');
    const lead = digest || actionable[0];
    const rest = actionable.filter((i) => i !== lead);
    const consumeAssistive = lead.cls === 'assistive';

    if (recentActionable && lead.cls !== 'critical') {
      // Lembretes pedidos esperam alguns minutos (e depois saem agrupados);
      // cutucadas do sistema simplesmente não acontecem.
      const until = new Date(ctx.lastActionableSent.at.getTime() + intensity.groupWindowMin * 60000);
      for (const i of actionable) {
        if (i.job.type === 'start' && (i.job.deferrals || 0) < 4) out.defer.push({ job: i.job, until });
        else if (i.job.type === 'start') { out.send.push({ type: 'start', lead: i, group: [i] }); }
        else out.drop.push({ job: i.job, reason: 'fila:uma-coisa-por-vez' });
      }
    } else if (consumeAssistive && assistiveBudget <= 0) {
      for (const i of actionable) out.drop.push({ job: i.job, reason: 'orçamento-diário' });
    } else {
      if (consumeAssistive) assistiveBudget--;
      if (digest) {
        out.send.push({ type: 'digest', lead: digest, group: actionable });
      } else if (rest.length) {
        out.send.push({ type: 'group', lead, group: actionable });
      } else {
        out.send.push({ type: lead.job.type, lead, group: [lead] });
      }
    }
  }

  for (const i of others) {
    if (i.cls === 'assistive') {
      if (assistiveBudget <= 0) { out.drop.push({ job: i.job, reason: 'orçamento-diário' }); continue; }
      assistiveBudget--;
    }
    out.send.push({ type: i.job.type, lead: i, group: [i] });
  }

  // Compromissos e críticos primeiro; respostas também saem logo.
  out.send.sort((a, b) => (a.lead.cls === 'critical' ? -1 : 0) - (b.lead.cls === 'critical' ? -1 : 0));
  return out;
}

export { hmToMinutes };
