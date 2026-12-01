// Convites: alguém de confiança (ex.: a esposa) adiciona coisas na sua rotina
// por um link, SEM entrar na sua conta.
//
// O que o convidado pode fazer:
//   - ver os seus horários livres (e, se você permitir, os títulos da agenda);
//   - adicionar uma tarefa (vira lembrete normal, com "Pedido por <nome>");
//   - apagar o que ELE mesmo adicionou.
// O que ele NÃO vê nem mexe: suas anotações, preocupações, "Encerrar o dia",
// ajustes, código da conta ou qualquer outra tarefa.
import crypto from 'node:crypto';
import { createAgenda } from './agenda.js';
import { localDate, addDays } from './time.js';
import { hashSecret } from './signer.js';
import { httpError } from './engine.js';

const MAX_PER_DAY = 30;

export function createShare({ db, engine }) {
  const { buildAgenda } = createAgenda({ db, engine });
  const nowIso = () => engine.now().toISOString();

  async function create(user, { label, canView }) {
    const name = String(label || '').replace(/[<>]/g, '').trim().slice(0, 30);
    if (!name) throw httpError(400, 'Diga o nome de quem vai usar o link.');
    const token = crypto.randomBytes(18).toString('base64url');
    const r = await db.run('INSERT INTO share_links (user_id, token_hash, label, can_view, created_at) VALUES (?, ?, ?, ?, ?)',
      user.id, hashSecret(token), name, canView ? 1 : 0, nowIso());
    return { id: r.lastId, label: name, canView: !!canView, token };
  }

  async function list(user) {
    const rows = await db.all('SELECT id, label, can_view, created_at FROM share_links WHERE user_id = ? AND revoked_at IS NULL ORDER BY id', user.id);
    const out = [];
    for (const r of rows) {
      const n = await db.get(`SELECT COUNT(*) c FROM tasks WHERE user_id = ? AND source = ? AND archived = 0`, user.id, `convite:${r.id}`);
      out.push({ id: r.id, label: r.label, canView: !!r.can_view, createdAt: r.created_at, added: Number(n.c) });
    }
    return out;
  }

  async function revoke(user, id) {
    await db.run('UPDATE share_links SET revoked_at = ? WHERE id = ? AND user_id = ?', nowIso(), Number(id), user.id);
    return { ok: true };
  }

  async function resolve(token) {
    const link = token && await db.get('SELECT * FROM share_links WHERE token_hash = ? AND revoked_at IS NULL', hashSecret(String(token)));
    if (!link) throw httpError(404, 'Este convite não existe mais. Peça um link novo.');
    const owner = await db.getUser(link.user_id);
    if (!owner) throw httpError(404, 'Este convite não existe mais.');
    return { link, owner };
  }

  /** O que o convidado vê: nome do dono, 7 dias (livres + títulos se permitido) e o que ele adicionou. */
  async function view(token, fromDate) {
    const { link, owner } = await resolve(token);
    const today = localDate(engine.now(), owner.timezone);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') && fromDate >= today ? fromDate : today;
    const { agenda } = await buildAgenda(owner, from, 7);
    const source = `convite:${link.id}`;
    const mine = (await db.all(`SELECT id, title, date, time FROM tasks WHERE user_id = ? AND source = ? AND archived = 0 AND date >= ? ORDER BY date, time`,
      owner.id, source, addDays(today, -1)));
    return {
      owner: owner.settings.name || 'você',
      guest: link.label,
      canView: !!link.can_view,
      today,
      days: agenda.map((d) => ({
        date: d.date,
        free: d.free,
        // sem permissão: só ocupado/livre, sem títulos
        items: d.items.map((i) => ({
          time: i.time,
          duration_min: i.duration_min,
          title: link.can_view || i.addedBy === link.label ? i.title : 'Ocupado',
          mine: i.addedBy === link.label,
        })).filter((i) => i.time || link.can_view || i.mine),
      })),
      added: mine,
    };
  }

  async function add(token, { title, date, time }) {
    const { link, owner } = await resolve(token);
    const t = String(title || '').trim().slice(0, 160);
    if (!t) throw httpError(400, 'Escreva o que é.');
    const today = localDate(engine.now(), owner.timezone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date < today) throw httpError(400, 'Escolha um dia de hoje em diante.');
    const hm = /^\d{2}:\d{2}$/.test(time || '') ? time : null;
    const since = new Date(engine.now().getTime() - 86400000).toISOString();
    const recent = await db.get(`SELECT COUNT(*) c FROM tasks WHERE user_id = ? AND source = ? AND created_at >= ?`, owner.id, `convite:${link.id}`, since);
    if (Number(recent.c) >= MAX_PER_DAY) throw httpError(429, 'Muitos pedidos hoje. Tente amanhã.');
    const task = await engine.createTask(owner, {
      title: t, date, time: hm, kind: 'task', source: `convite:${link.id}`, message: `Pedido por ${link.label}`, duration_min: 15,
    });
    // Avisa o dono na hora (respeita o silêncio da noite e o modo descanso).
    await engine.sendNow(owner, 'shared_added', { data: { by: link.label, title: t, date, time: hm } }).catch(() => {});
    return { ok: true, id: task.id, message: `✓ Adicionado. ${owner.settings.name || 'Ele'} vai ser lembrado${hm ? ' na hora' : ' nesse dia'}.` };
  }

  async function remove(token, taskId) {
    const { link, owner } = await resolve(token);
    const task = await db.getTask(Number(taskId));
    if (!task || task.user_id !== owner.id || task.source !== `convite:${link.id}`) throw httpError(404, 'Você só pode apagar o que você adicionou.');
    await engine.deleteTask(owner, task.id);
    return { ok: true };
  }

  return { create, list, revoke, view, add, remove };
}
