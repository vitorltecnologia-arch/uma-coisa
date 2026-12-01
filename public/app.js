// Uma Coisa Por Vez — cliente PWA (sem framework).
const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const APP_VERSION = '2026.12.01-9';
// Endereço da API: vazio = mesmo servidor (computador); na nuvem vem de config.js.
const API = self.UMA_API || '';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KIND = {
  task: { label: 'Lembrete', emoji: '🔔' },
  focus: { label: 'Foco', emoji: '🧠' },
  appointment: { label: 'Compromisso', emoji: '📍' },
  routine: { label: 'Rotina', emoji: '🔁' },
};
const WD = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];
const WD_LONG = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

// ------------------------------------------------------------------ API
let token = localStorage.getItem('token');
let accountLost = false;

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = { 'X-Timezone': TZ };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth) headers.Authorization = `Bearer ${await ensureAccount()}`;
  // Indicador de "carregando" (a nuvem pode levar alguns segundos na primeira chamada).
  const busy = method !== 'GET';
  if (busy) document.body.dataset.busy = String((Number(document.body.dataset.busy) || 0) + 1);
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error('Sem conexão. Tente de novo em instantes.');
  } finally {
    if (busy) {
      const n = (Number(document.body.dataset.busy) || 1) - 1;
      if (n > 0) document.body.dataset.busy = String(n); else delete document.body.dataset.busy;
    }
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && auth) {
    // Nunca cria conta nova sozinho: pergunta antes (evita "perder" as tarefas sem querer).
    accountLost = true;
    throw new Error('Não encontrei a sua conta neste aparelho.');
  }
  if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
  return data;
}

async function ensureAccount() {
  if (token) return token;
  const r = await api('/api/register', { method: 'POST', body: { timezone: TZ }, auth: false });
  token = r.token;
  localStorage.setItem('token', token);
  return token;
}

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, ms);
}

// ------------------------------------------------------------------ Push
const push = {
  supported: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  isIOS: /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
  standalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
  get permission() { return 'Notification' in window ? Notification.permission : 'unsupported'; },

  async registration() {
    return navigator.serviceWorker.register('sw.js', { scope: './' }).then(() => navigator.serviceWorker.ready);
  },

  /** Pede permissão (precisa ser chamado a partir de um toque do usuário). */
  async enable() {
    if (!this.supported) throw new Error(this.isIOS && !this.standalone
      ? 'No iPhone, primeiro adicione o app à Tela de Início (Compartilhar → Adicionar à Tela de Início) e abra por lá.'
      : 'Este navegador não suporta notificações push.');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Sem permissão, não consigo chamar você. Você pode liberar nas configurações do navegador.');
    await this.sync();
  },

  /** Garante que o servidor conhece a inscrição deste aparelho. */
  async sync() {
    if (!this.supported || this.permission !== 'granted') return false;
    const reg = await this.registration();
    const { vapidPublicKey } = await api('/api/push/public-key', { auth: false });
    const key = b64ToBytes(vapidPublicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options?.applicationServerKey && !sameKey(sub.options.applicationServerKey, key)) {
      await sub.unsubscribe(); sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    return true;
  },

  async disable() {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
      await sub.unsubscribe();
    }
  },
};

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
function sameKey(a, b) {
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

function updatePill() {
  const pill = $('#push-pill');
  const p = push.permission;
  pill.hidden = false;
  pill.className = 'pill' + (p === 'granted' ? ' ok' : '');
  pill.textContent = p === 'granted' ? '🔔 Notificações ativas' : '🔕 Ativar notificações';
  pill.onclick = () => { location.hash = '#/ajustes'; };
}

// ------------------------------------------------------------------ Datas
const todayStr = () => new Date().toLocaleDateString('sv-SE');
const addDaysStr = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString('sv-SE'); };
function prettyDay(ymd) {
  const t = todayStr();
  if (ymd === t) return 'Hoje';
  if (ymd === addDaysStr(t, 1)) return 'Amanhã';
  return new Date(`${ymd}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });
}
const userName = () => { try { return localStorage.getItem('name') || ''; } catch { return ''; } };
const greeting = () => { const h = new Date().getHours(); const g = h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite'; return userName() ? `${g}, ${esc(userName())}` : g; };

// ------------------------------------------------------------------ Rotas
const routes = {
  '': viewToday,
  capturar: viewCapture,
  nova: viewTaskForm,
  editar: viewTaskForm,
  tarefas: viewTasks,
  agenda: viewAgenda,
  convite: viewGuest,
  encerrar: viewClosure,
  descanso: viewRest,
  ajustes: viewSettings,
  agora: viewNotification,
  reorganizar: viewReorganize,
};

async function render() {
  const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
  const params = new URLSearchParams(qs || '');
  const tab = path || 'hoje';
  const tabOf = { tarefas: 'agenda', editar: 'agenda' };
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === (tabOf[tab] || tab)));
  clearInterval(render.timer);
  document.body.classList.remove('night', 'guest');
  const fn = routes[path] || viewToday;
  try {
    await fn(params);
  } catch (e) {
    if (accountLost) return viewAccountLost();
    view.innerHTML = `<div class="card empty"><div class="big">😕</div><p>${esc(e.message)}</p><button class="btn" onclick="location.reload()">Tentar de novo</button></div>`;
  }
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ Hoje
async function viewToday() {
  const day = await api('/api/day');
  try { localStorage.setItem('name', day.name || ''); } catch { /* sem armazenamento */ }
  if (day.rest?.active) return viewRest(new URLSearchParams(), day.rest);
  const occs = day.occurrences;
  const next = occs.find((o) => o.id === day.nextId);
  const s = day.session;
  const pending = occs.filter((o) => o.status !== 'done');
  const done = occs.filter((o) => o.status === 'done');

  let html = `<h1>${greeting()}.</h1><p class="sub">${pending.length ? 'Uma coisa de cada vez.' : 'Nada pendente por agora.'}</p>`;
  html += onboardingBanner();

  if (s) {
    html += `<div class="card focus stack" id="focus">
      <div class="muted" style="color:inherit;opacity:.85">🧠 Em foco${s.title ? `: <b>${esc(s.title)}</b>` : ''}${s.paused_at ? ' · pausa' : ''}</div>
      <div class="timer" id="timer">--:--</div>
      <div class="row">
        ${s.paused_at ? `<button class="btn" data-focus="resume">Voltar</button>` : `<button class="btn" data-focus="pause">Pausa</button>`}
        ${s.occurrence_id ? `<button class="btn" data-act="done" data-id="${s.occurrence_id}">Concluí ✓</button>` : ''}
        <button class="btn" data-focus="end">Encerrar</button>
      </div></div>`;
  }

  if (next && (!s || s.occurrence_id !== next.id)) {
    const meta = [next.time ? `às ${next.time}` : 'sem horário', next.duration_min ? `${next.duration_min} min` : null].filter(Boolean).join(' · ');
    const startLabel = next.kind === 'focus' ? 'Começar' : next.kind === 'routine' ? 'Feito' : 'Fazer agora';
    html += `<div class="card next" style="margin-top:12px">
      <div class="label">🎯 Próximo passo</div>
      <div class="title">${esc(next.title)}</div>
      ${next.next_step ? `<p class="step">${esc(next.next_step)}</p>` : ''}
      <div class="meta">${esc(meta)}</div>
      <div class="row">
        ${next.kind === 'routine'
          ? `<button class="btn primary" data-act="done" data-id="${next.id}">${startLabel}</button>`
          : next.status === 'in_progress'
            ? `<button class="btn primary" data-act="done" data-id="${next.id}">Concluí ✓</button>`
            : `<button class="btn primary" data-act="start" data-id="${next.id}">${startLabel}</button>
               <button class="btn" data-act="done" data-id="${next.id}">Concluído</button>`}
        <a class="btn ghost" href="#/reorganizar?o=${next.id}">Reorganizar</a>
      </div>
      ${pending.length > 1 ? `<p class="muted" style="margin:14px 0 0">Depois cuidamos do restante (${pending.length - 1}).</p>` : ''}
    </div>`;
  } else if (!s && !pending.length) {
    html += `<div class="card empty"><div class="big">🌿</div><p><b>Cabeça leve.</b><br><span class="muted">Quando lembrar de algo, é só registrar — eu chamo você na hora certa.</span></p>
      <div class="row" style="justify-content:center"><a class="btn primary" href="#/capturar">Tirar algo da cabeça</a><a class="btn" href="#/nova">Nova tarefa</a></div></div>`;
  }

  const restPending = pending.filter((o) => o.id !== next?.id);
  if (restPending.length) html += `<h2>Depois</h2><div class="card"><ul class="list">${restPending.map(itemHtml).join('')}</ul></div>`;
  if (done.length) html += `<details class="collapsible"><summary>✓ Feitas hoje (${done.length})</summary><div class="card"><ul class="list">${done.map(itemHtml).join('')}</ul></div></details>`;
  html += `<p style="margin-top:24px"><a class="btn ghost block" href="#" id="quick-focus">🧠 Iniciar 25 min de foco livre</a></p>`;
  const evening = new Date().getHours() >= 17;
  html += day.rest?.closedToday
    ? `<p class="muted" style="text-align:center;margin-top:8px">🌙 Dia encerrado. <a href="#/encerrar">Revisar de novo</a></p>`
    : `<a class="${evening ? 'card closecard' : 'btn ghost block'}" href="#/encerrar" style="${evening ? '' : 'margin-top:4px'}">
        ${evening ? '<b>🌙 Encerrar meu dia</b><small>Organizar o que ficou aberto e deixar amanhã pronto. Uns 3 minutos.</small>' : '🌙 Encerrar meu dia'}</a>`;

  view.innerHTML = html;

  view.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await api(`/api/occurrences/${b.dataset.id}/action`, { method: 'POST', body: { action: b.dataset.act } });
      if (b.dataset.act === 'done') toast(r.next ? `✓ Feito. Próximo: ${r.next.title}` : '✓ Feito. Uma coisa a menos.');
      if (b.dataset.act === 'start') toast(r.session ? `🧠 Foco ligado. Chamo você em ${r.session.planned_min} min.` : 'Bora. Uma coisa só.');
    } catch (e) { toast(e.message); }
    render();
  }));
  view.querySelectorAll('.check').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/occurrences/${b.dataset.id}/action`, { method: 'POST', body: { action: 'done' } }).catch((e) => toast(e.message));
    render();
  }));
  view.querySelectorAll('[data-focus]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/focus/${s.id}/action`, { method: 'POST', body: { action: b.dataset.focus } }).catch((e) => toast(e.message));
    render();
  }));
  $('#quick-focus').addEventListener('click', async (e) => {
    e.preventDefault();
    await api('/api/focus', { method: 'POST', body: { minutes: 25 } });
    toast('🧠 Foco ligado. Chamo você em 25 minutos.');
    render();
  });

  if (s) {
    const tick = () => {
      const el = $('#timer'); if (!el) return;
      const start = new Date(s.started_at).getTime();
      const ref = s.paused_at ? new Date(s.paused_at).getTime() : Date.now();
      const elapsed = Math.floor((ref - start) / 1000);
      const left = s.planned_min ? s.planned_min * 60 - elapsed : null;
      const v = left !== null && left > 0 ? left : Math.abs(left ?? elapsed);
      el.textContent = `${left !== null && left <= 0 ? '+' : ''}${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
    };
    tick(); render.timer = setInterval(tick, 1000);
  }
}

function itemHtml(o) {
  const tags = [
    o.important ? '<span class="tag imp">importante</span>' : '',
    o.kind !== 'task' ? `<span class="tag">${KIND[o.kind].emoji} ${KIND[o.kind].label}</span>` : '',
    o.recurrence ? '<span class="tag">🔁</span>' : '',
    o.status === 'in_progress' ? '<span class="tag">em andamento</span>' : '',
  ].join('');
  return `<li class="item ${o.status === 'done' ? 'done' : ''}">
    <button class="check" data-id="${o.id}" aria-label="Concluir">${o.status === 'done' ? '✓' : ''}</button>
    <div class="time">${o.time || '—'}</div>
    <div class="what"><b>${esc(o.title)}</b><small>${tags}${o.next_step ? esc(o.next_step) : ''}</small></div>
    <a class="btn ghost" href="#/reorganizar?o=${o.id}" aria-label="Reorganizar">⋯</a>
  </li>`;
}

function onboardingBanner() {
  if (push.permission === 'granted') return '';
  if (push.isIOS && !push.standalone) {
    return `<div class="notice" style="margin-bottom:12px"><b>Para eu conseguir chamar você no iPhone:</b>
      <ol class="steps"><li>Toque em <b>Compartilhar</b> (□↑) no Safari</li><li><b>Adicionar à Tela de Início</b></li><li>Abra o app pelo ícone e ative as notificações</li></ol></div>`;
  }
  if (push.permission === 'denied') {
    return `<div class="notice" style="margin-bottom:12px"><b>Notificações bloqueadas.</b> Libere nas configurações do navegador para este site — sem isso eu não consigo lembrar você fora do app.</div>`;
  }
  return `<div class="notice stack" style="margin-bottom:12px"><div><b>Deixe que eu lembro por você.</b><br>Ative as notificações para eu chamar você na hora certa — mesmo com o app fechado.</div>
    <button class="btn primary" id="enable-push">🔔 Ativar notificações</button></div>`;
}

document.addEventListener('click', async (e) => {
  if (e.target?.id !== 'enable-push') return;
  try {
    await push.enable();
    updatePill();
    await api('/api/push/test', { method: 'POST' }).catch(() => {});
    toast('Pronto! Mandei uma notificação de teste.');
    render();
  } catch (err) { toast(err.message, 5000); }
});

// ------------------------------------------------------------------ Tirar da cabeça / Deixe comigo
async function viewCapture(params) {
  const fromWinddown = params.get('origem') === 'desacelerar';
  const shared = params.get('texto') || '';
  view.innerHTML = `
    <h1>${fromWinddown ? '🌙 Antes de encerrar o dia' : 'Tirar da cabeça'}</h1>
    <p class="sub">${fromWinddown ? 'Escreva o que está na sua cabeça. Eu guardo para amanhã.' : 'Escreva do seu jeito. Eu organizo e lembro você.'}</p>
    <form id="cap" class="stack">
      <textarea id="txt" placeholder="${fromWinddown ? 'Amanhã preciso mandar orçamento para o cliente.' : 'Não posso esquecer de ligar para o cliente amanhã.'}" autofocus>${esc(shared)}</textarea>
      <button class="btn primary block" id="go">${fromWinddown ? 'Guardar para amanhã' : 'Deixa comigo'}</button>
    </form>
    <div id="result" style="margin-top:16px"></div>`;
  const form = $('#cap'), result = $('#result');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#txt').value.trim();
    if (!text) return;
    if (fromWinddown) {
      // Desaceleração: salva direto para amanhã (sem fricção).
      const r = await api('/api/capture', { method: 'POST', body: { text, source: 'winddown' } });
      showSaved(r, true);
      return;
    }
    const p = await api('/api/capture/parse', { method: 'POST', body: { text } });
    result.innerHTML = `<div class="card stack">
      <div class="muted">Entendi assim:</div>
      <label class="field"><span>O quê</span><input type="text" id="p-title" value="${esc(p.title)}"></label>
      <div class="grid2">
        <label class="field"><span>Dia</span><input type="date" id="p-date" value="${p.date}"></label>
        <label class="field"><span>Hora do lembrete</span><input type="time" id="p-time" value="${p.time}"></label>
      </div>
      <p style="margin:0">Vou lembrar você <b>${esc(p.summary)}</b>. Pode ser?</p>
      <div class="row"><button class="btn primary" id="ok">Confirmar</button><button class="btn ghost" id="cancel">Cancelar</button></div>
    </div>`;
    $('#cancel').onclick = () => { result.innerHTML = ''; };
    $('#ok').onclick = async () => {
      const r = await api('/api/capture', { method: 'POST', body: { title: $('#p-title').value, date: $('#p-date').value, time: $('#p-time').value } });
      showSaved(r, false);
    };
  });

  function showSaved(r, again) {
    form.reset();
    result.innerHTML = `<div class="confirm"><b>${esc(r.confirmation.title)}</b>${esc(r.confirmation.body)}
      ${push.permission !== 'granted' ? '<p class="muted">Ative as notificações em Ajustes para eu conseguir chamar você.</p>' : ''}
      <div class="row" style="margin-top:12px">${again ? '<button class="btn" id="more">Mais alguma coisa?</button>' : ''}<a class="btn ghost" href="#/">Voltar ao dia</a></div></div>`;
    $('#more')?.addEventListener('click', () => { result.innerHTML = ''; $('#txt').focus(); });
  }
  if (shared) form.requestSubmit();
}

// ------------------------------------------------------------------ Nova / editar tarefa
async function viewTaskForm(params) {
  const id = params.get('id');
  const t = id ? (await api('/api/tasks')).find((x) => String(x.id) === id) : null;
  if (id && !t) throw new Error('Tarefa não encontrada.');
  const st = {
    kind: t?.kind || params.get('tipo') || 'task',
    freq: t?.recurrence?.freq || '',
    days: t?.recurrence?.days || [],
  };
  const v = (k, d = '') => esc(t?.[k] ?? d);

  view.innerHTML = `
    <h1>${t ? 'Editar' : 'Nova tarefa'}</h1>
    <form id="f">
      <div class="seg" id="kind" role="group" aria-label="Tipo">
        ${Object.entries(KIND).map(([k, x]) => `<button type="button" data-k="${k}" aria-pressed="${st.kind === k}"><i>${x.emoji}</i>${x.label}</button>`).join('')}
      </div>
      <p class="muted" id="kind-hint" style="margin:8px 2px 16px"></p>
      <label class="field"><span>O que é</span><input type="text" name="title" required value="${v('title', params.get('titulo') || '')}" placeholder="Pagar conta de energia"></label>
      <div class="grid2">
        <label class="field"><span>Dia</span><input type="date" name="date" required value="${v('date', params.get('data') || todayStr())}"></label>
        <label class="field"><span>Horário</span><input type="time" name="time" value="${v('time', params.get('hora') || '')}"></label>
      </div>
      <div id="avail" class="avail" aria-live="polite"></div>
      <label class="field" data-show="task focus routine"><span>Quanto tempo você reserva (min)</span><input type="number" name="duration_min" min="1" max="600" value="${v('duration_min', st.kind === 'focus' ? 25 : '')}" placeholder="10"></label>
      <label class="field" data-show="task focus"><span>Próximo passo concreto (opcional)</span><input type="text" name="next_step" value="${v('next_step')}" placeholder="Abra o projeto e revise a página inicial"></label>
      <div data-show="appointment">
        <div class="grid2">
          <label class="field"><span>Avisar antes (min)</span><input type="number" name="prealert_min" min="0" max="1440" value="${v('prealert_min', 30)}"></label>
          <label class="field"><span>Deslocamento (min)</span><input type="number" name="travel_min" min="0" max="600" value="${v('travel_min')}" placeholder="Ex.: 30"></label>
        </div>
      </div>

      <label class="field"><span>Repetir</span>
        <select name="freq">
          ${[['', 'Não repete'], ['daily', 'Todos os dias'], ['weekdays', 'Dias úteis (seg–sex)'], ['weekly', 'Dias da semana específicos'], ['monthly', 'Todo mês'], ['interval', 'A cada X dias']]
            .map(([k, l]) => `<option value="${k}" ${st.freq === k ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </label>
      <div id="days" class="chips" style="margin:-4px 0 14px" hidden>${WD.map((d, i) => `<button type="button" data-d="${i}" aria-pressed="${st.days.includes(i)}" aria-label="${WD_LONG[i]}">${d}</button>`).join('')}</div>
      <label class="field" id="every" hidden><span>A cada quantos dias</span><input type="number" name="every" min="1" max="365" value="${esc(t?.recurrence?.every || 2)}"></label>

      <details class="more"><summary>Mais opções</summary>
        <div class="switch"><div class="txt"><b>Importante</b><small>Passa pelo modo silencioso e vem antes das outras.</small></div><input type="checkbox" name="important" ${t?.important ? 'checked' : ''}></div>
        <label class="field" data-show="task focus routine" style="margin-top:12px"><span>Aviso antes (min, opcional)</span><input type="number" name="prealert_min_any" min="0" max="1440" value="${t && t.kind !== 'appointment' ? v('prealert_min') : ''}"></label>
        <label class="field"><span>Texto da notificação (opcional)</span><input type="text" name="message" value="${v('message')}" placeholder="Hora da caminhada."></label>
        <label class="field"><span>Emoji</span><input type="text" name="emoji" maxlength="4" value="${v('emoji')}" placeholder="🚶"></label>
      </details>

      <div class="row" style="margin-top:18px">
        <button class="btn primary" style="flex:1">${t ? 'Salvar' : 'Criar'}</button>
        ${t ? '<button type="button" class="btn danger" id="del">Excluir</button>' : ''}
      </div>
    </form>`;

  const form = $('#f');
  const hints = {
    task: 'Na hora, chega uma notificação com ações rápidas: fazer agora, adiar 15 min, concluído.',
    focus: 'Na hora: “🧠 Hora de começar. Seu único objetivo agora é…” — com COMEÇAR e ADIAR.',
    appointment: 'Aviso antes (com o horário de sair, se houver deslocamento).',
    routine: 'Para hábitos que se repetem: caminhada, remédio, água…',
  };
  const sync = () => {
    form.querySelectorAll('#kind button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.k === st.kind));
    form.querySelectorAll('[data-show]').forEach((el) => { el.hidden = !el.dataset.show.split(' ').includes(st.kind); });
    $('#kind-hint').textContent = hints[st.kind];
    const freq = form.freq.value;
    $('#days').hidden = freq !== 'weekly';
    $('#every').hidden = freq !== 'interval';
  };
  form.querySelectorAll('#kind button').forEach((b) => b.addEventListener('click', () => {
    st.kind = b.dataset.k;
    if (st.kind === 'routine' && !form.freq.value) form.freq.value = 'daily';
    if (st.kind === 'focus' && !form.duration_min.value) form.duration_min.value = 25;
    sync();
  }));
  form.freq.addEventListener('change', () => {
    if (form.freq.value === 'weekly' && !st.days.length) {
      st.days = [new Date(`${form.date.value}T12:00:00`).getDay()];
      form.querySelectorAll('#days button').forEach((b) => b.setAttribute('aria-pressed', st.days.includes(+b.dataset.d)));
    }
    sync();
  });
  form.querySelectorAll('#days button').forEach((b) => b.addEventListener('click', () => {
    const d = +b.dataset.d;
    st.days = st.days.includes(d) ? st.days.filter((x) => x !== d) : [...st.days, d];
    b.setAttribute('aria-pressed', st.days.includes(d));
  }));
  sync();

  // ---- disponibilidade: o que já tem nesse dia, conflito e horários livres ----
  const availEl = $('#avail');
  const renderAvail = async () => {
    const date = form.date.value;
    if (!date) { availEl.innerHTML = ''; return; }
    let day;
    try { day = (await api(`/api/agenda?from=${date}&days=1`)).agenda[0]; } catch { return; }
    if (form.date.value !== date) return; // o usuário mudou a data enquanto carregava
    const items = day.items.filter((i) => !t || i.taskId !== t.id);
    const time = form.time.value;
    const dur = Number(form.duration_min.value) || (st.kind === 'appointment' ? 60 : 15);
    const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
    const clash = time ? items.filter((i) => i.time && i.status !== 'done'
      && toMin(i.time) < toMin(time) + dur && toMin(time) < toMin(i.time) + (i.duration_min || 15)) : [];
    const label = (i) => `${i.time || '—'} ${i.emoji || KIND[i.kind]?.emoji || ''} ${esc(i.title)}`;
    let html = '';
    if (clash.length) {
      html += `<div class="warn">⚠️ <b>Esse horário já está ocupado:</b><br>${clash.map(label).join('<br>')}</div>`;
    } else if (time) {
      html += `<div class="okbox">✓ Horário livre em ${esc(prettyDay(date).toLowerCase())}.</div>`;
    }
    const show = items.slice(0, 6);
    html += `<details class="dayinfo"${clash.length ? ' open' : ''}><summary>${items.length ? `Nesse dia você já tem ${items.length} ${items.length === 1 ? 'coisa' : 'coisas'}` : 'Nesse dia você não tem nada marcado'}</summary>
      ${show.length ? `<ul>${show.map((i) => `<li>${label(i)}</li>`).join('')}${items.length > show.length ? `<li class="muted">e mais ${items.length - show.length}… <a href="#/agenda?dia=${date}">ver o dia</a></li>` : ''}</ul>` : ''}
    </details>`;
    const times = freeTimes(day.free, { dur: Math.min(dur, 120), isToday: date === todayStr() });
    html += `<div class="muted" style="margin:10px 0 2px">Horários livres:</div>${slotGroupsHtml(times, time)}`;
    availEl.innerHTML = html;
    availEl.querySelectorAll('[data-h]').forEach((b) => b.addEventListener('click', () => { form.time.value = b.dataset.h; renderAvail(); }));
  };
  let availTimer;
  const scheduleAvail = () => { clearTimeout(availTimer); availTimer = setTimeout(renderAvail, 250); };
  ['date', 'time', 'duration_min'].forEach((n) => form[n].addEventListener('input', scheduleAvail));
  renderAvail();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = form.elements;
    const freq = f.freq.value;
    const body = {
      title: f.title.value, kind: st.kind, date: f.date.value, time: f.time.value || null,
      duration_min: st.kind !== 'appointment' ? f.duration_min.value || null : null,
      next_step: f.next_step.value || null,
      prealert_min: st.kind === 'appointment' ? f.prealert_min.value || null : f.prealert_min_any.value || null,
      travel_min: st.kind === 'appointment' ? f.travel_min.value || null : null,
      important: f.important.checked,
      message: f.message.value || null, emoji: f.emoji.value || null,
      recurrence: freq ? { freq, days: freq === 'weekly' ? st.days : undefined, every: freq === 'interval' ? Number(f.every.value) : undefined, unit: 'day' } : null,
    };
    if (body.prealert_min && st.kind !== 'appointment') body.important = body.important || false;
    try {
      if (t) await api(`/api/tasks/${t.id}`, { method: 'PATCH', body });
      else {
        await api('/api/tasks', { method: 'POST', body });
        if (params.get('ideia')) await api(`/api/ideas/${params.get('ideia')}`, { method: 'PATCH', body: { status: 'done' } }).catch(() => {});
      }
      toast(body.time ? `✓ Combinado. Eu chamo você ${prettyDay(body.date).toLowerCase()} às ${body.time}.` : '✓ Registrado.');
      location.hash = `#/agenda?dia=${body.date}`; // mostra na agenda: fica claro que foi marcado
    } catch (err) { toast(err.message); }
  });
  $('#del')?.addEventListener('click', async () => {
    if (!confirm('Excluir esta tarefa e seus lembretes?')) return;
    await api(`/api/tasks/${t.id}`, { method: 'DELETE' });
    location.hash = '#/tarefas';
  });
}

// ------------------------------------------------------------------ Escolher dia e horário (componentes)
const hm2min = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const min2hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Horários livres prontos para tocar (de 30 em 30 min), só onde cabe a duração e sem o que já passou. */
function freeTimes(free, { step = 30, dur = 30, from = '07:00', to = '22:00', isToday = false } = {}) {
  const now = new Date();
  const minNow = isToday ? now.getHours() * 60 + now.getMinutes() + 10 : -1;
  const out = [];
  for (const f of free || []) {
    const end = Math.min(hm2min(f.end), hm2min(to));
    for (let t = Math.ceil(Math.max(hm2min(f.start), hm2min(from)) / step) * step; t + dur <= end; t += step) {
      if (t > minNow) out.push(t);
    }
  }
  return out;
}

/** Horários agrupados em Manhã / Tarde / Noite. */
function slotGroupsHtml(times, selected, emptyText = 'Dia cheio — dá para marcar sem horário.') {
  // Manhã, Tarde e Noite aparecem sempre; período sem nada livre diz isso em vez de sumir.
  const groups = [['🌅 Manhã', 0, 720, 'de manhã'], ['☀️ Tarde', 720, 1080, 'à tarde'], ['🌙 Noite', 1080, 1440, 'à noite']];
  const body = groups.map(([name, a, b, when]) => {
    const ts = times.filter((t) => t >= a && t < b);
    return `<div class="slotgroup"><div class="slotlabel">${name}</div>${ts.length
      ? `<div class="slots">${ts.map((t) => `<button type="button" data-h="${min2hm(t)}" aria-pressed="${min2hm(t) === selected}">${min2hm(t)}</button>`).join('')}</div>`
      : `<p class="slotempty">Sem horário livre ${when}.</p>`}</div>`;
  }).join('');
  return (times.length ? '' : `<p class="muted" style="margin:4px 0">${emptyText}</p>`) + body;
}

/** Fileira da semana: dia da semana em cima, número embaixo, quanto tem livre. */
function dayStripHtml(days, selected, today) {
  const WD3 = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
  return days.map((d) => {
    const dt = new Date(`${d.date}T12:00:00`);
    const top = d.date === today ? 'Hoje' : d.date === addDaysStr(today, 1) ? 'Amanhã' : WD3[dt.getDay()];
    const n = freeTimes(d.free, { isToday: d.date === today }).length;
    return `<button type="button" class="daychip${d.date === today ? ' today' : ''}" data-d="${d.date}" aria-pressed="${d.date === selected}">
      <small>${top}</small><b>${dt.getDate()}</b><i>${n ? `${Math.round(n / 2)}h livre` : 'cheio'}</i></button>`;
  }).join('');
}

// ------------------------------------------------------------------ Agenda
const WD_NAME = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const dateObj = (ymd) => new Date(`${ymd}T12:00:00`);
const mondayOf = (ymd) => { const d = dateObj(ymd); const wd = d.getDay(); return addDaysStr(ymd, wd === 0 ? -6 : 1 - wd); };

async function viewAgenda(params) {
  const today = todayStr();
  const sel = /^\d{4}-\d{2}-\d{2}$/.test(params.get('dia') || '') ? params.get('dia') : today;
  const onlyAppts = params.get('ver') === 'compromissos';
  const monday = mondayOf(sel);
  const [{ agenda }, appts] = await Promise.all([api(`/api/agenda?from=${monday}&days=7`), api('/api/appointments')]);
  const day = agenda.find((d) => d.date === sel) || { items: [], free: [] };
  const link = (d, extra = {}) => `#/agenda?${new URLSearchParams({ dia: d, ...(onlyAppts ? { ver: 'compromissos' } : {}), ...extra })}`;
  const d0 = dateObj(monday), d6 = dateObj(addDaysStr(monday, 6));
  const range = d0.getMonth() === d6.getMonth()
    ? `${d0.getDate()}–${d6.getDate()} ${MONTHS[d6.getMonth()]}` : `${d0.getDate()} ${MONTHS[d0.getMonth()]} – ${d6.getDate()} ${MONTHS[d6.getMonth()]}`;

  const visible = (items) => (onlyAppts ? items.filter((i) => !i.recurring) : items);
  const chips = agenda.map((d) => {
    const n = visible(d.items).length;
    const dd = dateObj(d.date);
    return `<a class="daychip${d.date === sel ? ' sel' : ''}${d.date === today ? ' today' : ''}" href="${link(d.date)}">
      <small>${WD_NAME[dd.getDay()].slice(0, 3)}</small><b>${dd.getDate()}</b><i>${n ? n : '·'}</i></a>`;
  }).join('');

  // linha do tempo: itens + janelas livres, em ordem
  const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const rows = [
    ...visible(day.items).map((i) => ({ at: i.time ? toMin(i.time) : -1, html: `<li class="item ${i.status === 'done' ? 'done' : ''}">
      <div class="time">${i.time || '—'}</div>
      <div class="what"><b>${i.emoji || KIND[i.kind]?.emoji || ''} ${esc(i.title)}</b>
      <small>${i.addedBy ? `💌 pedido por ${esc(i.addedBy)} · ` : ''}${i.recurring ? '🔁 rotina' : '📌 compromisso'}${i.duration_min ? ` · ${i.duration_min} min` : ''}${i.rescheduled ? ' · remarcado' : ''}${i.status === 'done' ? ' · ✓ feito' : ''}</small></div>
      <a class="btn ghost" href="#/editar?id=${i.taskId}" aria-label="Editar">✎</a></li>` })),
    ...(onlyAppts ? [] : day.free.map((f) => ({ at: toMin(f.start) - 0.5, html: `<li class="item free">
      <div class="time">${f.start}</div><div class="what"><b>🟢 Livre até ${f.end}</b></div>
      <a class="btn ghost" href="#/nova?data=${sel}&hora=${f.start}">Marcar</a></li>` }))),
  ].sort((a, b) => a.at - b.at).map((r) => r.html).join('');

  const sd = dateObj(sel);
  const strip = (x) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const apptRow = (a) => `<li class="item" data-q="${esc(strip(a.title))}"><div class="time" style="width:auto;min-width:64px">${esc(prettyDay(a.date).replace(/^(\w)/, (m) => m.toUpperCase()).split(',')[0])}<br><small>${a.time || 'sem hora'}</small></div>
    <div class="what"><b>${a.emoji || KIND[a.kind]?.emoji || ''} ${esc(a.title)}</b><small>${dateObj(a.date).toLocaleDateString('pt-BR')}</small></div>
    <a class="btn ghost" href="#/editar?id=${a.id}">✎</a></li>`;

  view.innerHTML = `<h1>Agenda</h1>
    <div class="weeknav">
      <a class="btn ghost" href="${link(addDaysStr(monday, -7))}" aria-label="Semana anterior">◀</a>
      <b>${range}</b>
      <a class="btn ghost" href="${link(addDaysStr(monday, 7))}" aria-label="Próxima semana">▶</a>
      ${sel !== today ? `<a class="btn ghost" href="${link(today)}">Hoje</a>` : ''}
    </div>
    <div class="daychips">${chips}</div>
    <div class="seg" style="margin:12px 0">
      <a href="#/agenda?dia=${sel}" role="button" aria-pressed="${!onlyAppts}">Tudo</a>
      <a href="#/agenda?dia=${sel}&ver=compromissos" role="button" aria-pressed="${onlyAppts}">Só compromissos</a>
    </div>
    <h2 style="margin-top:8px">${WD_NAME[sd.getDay()]}, ${sd.getDate()} de ${sd.toLocaleDateString('pt-BR', { month: 'long' })}</h2>
    <div class="card">${rows ? `<ul class="list">${rows}</ul>` : `<p class="muted" style="margin:0">${onlyAppts ? 'Nenhum compromisso avulso neste dia.' : 'Nada marcado neste dia.'}</p>`}</div>
    <p style="margin-top:12px"><a class="btn primary block" href="#/nova?data=${sel}">＋ Marcar algo neste dia</a></p>

    <h2>Meus compromissos</h2>
    <p class="muted" style="margin-top:-4px">Tudo o que você marcou (sem as rotinas), daqui pra frente.</p>
    <input type="text" id="q" placeholder="🔎 Procurar… ex.: trabalho, médico" autocomplete="off" style="margin-bottom:10px">
    <div class="card">${appts.length ? `<ul class="list" id="appts">${appts.map(apptRow).join('')}</ul><p class="muted" id="none" hidden style="margin:0">Não achei nada com esse nome. Se não aparece aqui, não está marcado.</p>`
      : '<p class="muted" style="margin:0">Nenhum compromisso marcado.</p>'}</div>
    <p style="margin-top:16px"><a class="btn ghost block" href="#/tarefas">Ver todas as tarefas e rotinas</a></p>`;

  $('#q')?.addEventListener('input', (e) => {
    const q = strip(e.target.value.trim());
    let n = 0;
    view.querySelectorAll('#appts [data-q]').forEach((li) => { const ok = !q || li.dataset.q.includes(q); li.hidden = !ok; n += ok; });
    const none = $('#none'); if (none) none.hidden = n > 0;
  });
  view.querySelector('.daychip.sel')?.scrollIntoView({ block: 'nearest', inline: 'center' });
}

// ------------------------------------------------------------------ Lista de tarefas
async function viewTasks() {
  const tasks = await api('/api/tasks');
  const rec = tasks.filter((t) => t.recurrence);
  const one = tasks.filter((t) => !t.recurrence).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
  const row = (t) => `<li class="item"><div class="time">${t.time || '—'}</div>
    <div class="what"><b>${KIND[t.kind].emoji} ${esc(t.title)}</b><small>${t.recurrence ? esc(t.recurrence_label) : esc(prettyDay(t.date))}${t.important ? ' · importante' : ''}</small></div>
    <a class="btn ghost" href="#/editar?id=${t.id}">Editar</a></li>`;
  const ideas = await api('/api/ideas').catch(() => []);
  const ideaRow = (i) => `<li class="item"><div class="what"><b>${i.kind === 'worry' ? '🫧' : i.kind === 'idea' ? '💡' : '📝'} ${esc(i.text)}</b>
    <small>${new Date(i.created_at).toLocaleDateString('pt-BR')}</small></div>
    <a class="btn ghost" href="#/nova?titulo=${encodeURIComponent(i.text.slice(0, 120))}&ideia=${i.id}">Virar tarefa</a>
    <button class="btn ghost" data-arch="${i.id}" aria-label="Arquivar">✕</button></li>`;
  view.innerHTML = `<h1>Tarefas</h1><p class="sub">Tudo o que eu estou lembrando por você.</p>
    ${ideas.length ? `<h2>💡 Ideias e anotações</h2><div class="card"><ul class="list">${ideas.map(ideaRow).join('')}</ul></div>` : ''}
    ${rec.length ? `<h2>Rotinas e recorrentes</h2><div class="card"><ul class="list">${rec.map(row).join('')}</ul></div>` : ''}
    <h2>Avulsas</h2>${one.length ? `<div class="card"><ul class="list">${one.map(row).join('')}</ul></div>` : '<p class="muted">Nenhuma.</p>'}
    <p style="margin-top:20px"><a class="btn primary block" href="#/nova">＋ Nova tarefa</a></p>`;
  view.querySelectorAll('[data-arch]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/ideas/${b.dataset.arch}`, { method: 'PATCH', body: { status: 'archived' } });
    render();
  }));
}

// ------------------------------------------------------------------ Reorganizar
async function viewReorganize(params) {
  const occId = params.get('o');
  const [day, suggestion] = await Promise.all([api('/api/day'), api(`/api/occurrences/${occId}/suggest`)]);
  const o = day.occurrences.find((x) => String(x.id) === occId);
  view.innerHTML = `<h1>Reorganizar</h1>
    <p class="sub">${o ? `<b>${esc(o.title)}</b> — ` : ''}tudo bem, o dia muda. Quando fica melhor?</p>
    <div class="stack">
      <button class="btn primary block" data-act="find_slot">Encontrar outro horário (${prettyDay(suggestion.date).toLowerCase()} às ${suggestion.time})</button>
      <button class="btn block" data-act="snooze">Daqui a 15 minutos</button>
      <button class="btn block" data-act="tomorrow">Amanhã, no mesmo horário</button>
    </div>
    <h2>Escolher</h2>
    <div class="card"><div class="grid2">
      <label class="field"><span>Dia</span><input type="date" id="r-date" value="${suggestion.date}"></label>
      <label class="field"><span>Hora</span><input type="time" id="r-time" value="${suggestion.time}"></label></div>
      <button class="btn block" id="r-save">Mover para este horário</button></div>
    <p style="margin-top:16px"><button class="btn ghost block" data-act="done">Já fiz ✓</button></p>`;
  view.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
    const r = await api(`/api/occurrences/${occId}/action`, { method: 'POST', body: { action: b.dataset.act } });
    toast(r.movedTo ? `✓ Combinado. Movi para ${new Date(r.movedTo).toLocaleString('pt-BR', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}.` : r.until ? '⏰ Combinado. Chamo você daqui a pouco.' : '✓ Feito.');
    location.hash = '#/';
  }));
  $('#r-save').addEventListener('click', async () => {
    await api(`/api/occurrences/${occId}/reschedule`, { method: 'POST', body: { date: $('#r-date').value, time: $('#r-time').value } });
    toast('✓ Combinado. Até lá, pode deixar comigo.');
    location.hash = '#/';
  });
}

// ------------------------------------------------------------------ Tela "Agora" (aberta pela notificação)
async function viewNotification(params) {
  const t = params.get('t');
  const info = await api(`/api/notification?t=${encodeURIComponent(t)}`, { auth: false });
  const n = info.notification;
  const occ = info.occurrence;
  const acts = [];
  if (occ && occ.status !== 'done') {
    if (occ.status === 'pending') acts.push(['start', info.task?.kind === 'focus' ? 'Começar' : 'Fazer agora', 'primary']);
    acts.push(['done', 'Concluído ✓', occ.status === 'in_progress' ? 'primary' : '']);
    if (occ.status === 'pending') acts.push(['snooze', 'Adiar 15 min', '']);
    acts.push(['find_slot', 'Encontrar outro horário', 'ghost']);
  }
  if (info.session && !info.session.ended_at) {
    acts.push(info.session.paused_at ? ['resume', 'Voltar', 'primary'] : ['pause', 'Pausar', '']);
    acts.push(['continue', 'Continuar', 'ghost'], ['end', 'Encerrar sessão', 'ghost']);
  }
  view.innerHTML = `<div class="card next">
      <div class="title" style="font-size:22px">${esc(n.title)}</div>
      <p class="step" style="white-space:pre-line">${esc(n.body)}</p>
      <div class="stack">${acts.map(([a, l, c]) => `<button class="btn block ${c}" data-a="${a}">${l}</button>`).join('')}</div>
      ${occ?.status === 'done' ? '<p class="muted">✓ Isso já está feito.</p>' : ''}
    </div>
    <p style="margin-top:16px"><a class="btn ghost block" href="#/">Ver meu dia</a></p>`;
  view.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    const res = await fetch(API + '/api/notification-action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t, action: b.dataset.a }) });
    const r = await res.json();
    if (!res.ok) { toast(r.error); return; }
    toast(b.dataset.a === 'done' ? (r.next ? `✓ Feito. Próximo: ${r.next.title}` : '✓ Feito.') : '✓ Combinado.');
    location.hash = '#/';
  }));
}

// ------------------------------------------------------------------ Ajustes
async function viewSettings() {
  const me = await api('/api/me');
  const s = me.settings;
  const devices = me.devices;
  const sw = (name, label, hint, checked) => `<label class="switch"><span class="txt"><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</span><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}></label>`;
  const time = (name, label, value) => `<label class="switch"><span class="txt"><b>${label}</b></span><input type="time" name="${name}" value="${value}"></label>`;
  const num = (name, label, value, hint) => `<label class="switch"><span class="txt"><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</span><input type="number" name="${name}" value="${value}" min="1" max="600" style="width:90px;min-width:0"></label>`;

  const permState = push.permission;
  view.innerHTML = `<h1>Ajustes</h1>
    <div class="row" style="align-items:center;justify-content:space-between;margin:-2px 0 6px">
      <span class="muted">Versão ${APP_VERSION}</span>
      <button class="btn" id="update-app">🔄 Atualizar o app</button>
    </div>
    <h2>Notificações neste aparelho</h2>
    <div class="card stack">
      ${permState === 'granted' && !devices.length
        ? `<p style="margin:0">⚠️ <b>Permissão concedida, mas este aparelho ainda não está inscrito.</b> Verifique a conexão e tente de novo.</p>
           <button class="btn primary" id="test">Tentar de novo</button>`
        : permState === 'granted'
        ? `<p style="margin:0">🔔 <b>Ativas.</b> ${devices.length} aparelho${devices.length === 1 ? '' : 's'} recebendo.</p>
           <div class="row"><button class="btn" id="test">Enviar teste</button><button class="btn ghost" id="off">Desativar neste aparelho</button></div>`
        : permState === 'denied'
          ? '<p style="margin:0">🔕 <b>Bloqueadas pelo navegador.</b> Libere nas configurações do site (ícone de cadeado na barra de endereço) e recarregue.</p>'
          : `${onboardingBanner()}<button class="btn primary block" id="enable-push">🔔 Ativar notificações</button>`}
      <p class="muted" style="margin:0">Fuso horário: ${esc(me.timezone)}</p>
    </div>

    <form id="s">
      <h2>Intensidade</h2>
      <div class="card">
        <div class="seg" id="intensity">${[['leve', '🌱 Leve'], ['normal', '🙂 Normal'], ['intensa', '⚡ Intensa']].map(([k, l]) => `<button type="button" data-v="${k}" aria-pressed="${s.intensity === k}">${l}</button>`).join('')}</div>
        <p class="muted" id="int-hint" style="margin:10px 2px 0"></p>
      </div>

      <h2>Modo silencioso</h2>
      <div class="card">
        ${sw('quiet.enabled', 'Silenciar à noite', 'Nada de notificações comuns nesse período.', s.quiet.enabled)}
        ${time('quiet.start', 'Começa às', s.quiet.start)}
        ${time('quiet.end', 'Termina às', s.quiet.end)}
        ${sw('quiet.allowImportant', 'Exceto o que é importante', 'Compromissos e tarefas marcadas como importantes ainda chegam.', s.quiet.allowImportant)}
      </div>

      <h2>O que eu posso avisar</h2>
      <div class="card">
        ${sw('categories.tasks', 'Tarefas', 'Lembretes e início de tarefas e blocos de foco.', s.categories.tasks)}
        ${sw('categories.appointments', 'Compromissos', 'Pré-alertas e hora de sair.', s.categories.appointments)}
        ${sw('categories.routine', 'Rotina', 'Hábitos recorrentes.', s.categories.routine)}
        ${sw('categories.breaks', 'Pausas', 'Aviso de hiperfoco e fim de pausa.', s.categories.breaks)}
        ${sw('categories.winddown', 'Encerrar o dia', 'Convite à noite para organizar o que ficou aberto.', s.categories.winddown)}
        ${sw('categories.smart', 'Lembretes inteligentes', 'Resumo da manhã, “próximo passo”, e quando algo não começou.', s.categories.smart)}
      </div>

      <h2>Ritmo do dia</h2>
      <div class="card">
        ${sw('morning.enabled', 'Resumo da manhã', 'Só quando o dia está cheio: “Você tem 3 coisas importantes hoje”.', s.morning.enabled)}
        ${time('morning.time', 'Horário do resumo', s.morning.time)}
        ${sw('winddown.enabled', '🌙 Convite para encerrar o dia', 'Depois de encerrar, o modo descanso segura tudo que não é importante até o fim do silêncio.', s.winddown.enabled)}
        ${time('winddown.time', 'Encerrar o dia às', s.winddown.time)}
        ${time('defaultReminderTime', 'Lembrete padrão (quando não digo a hora)', s.defaultReminderTime)}
        <label class="switch"><span class="txt"><b>Seu nome</b><small>Para eu chamar você: "Bom dia, João".</small></span><input type="text" name="name" value="${esc(s.name || '')}" maxlength="40" style="width:150px;min-width:0" placeholder="Seu nome"></label>
      </div>

      <h2>Foco e lembretes</h2>
      <div class="card">
        ${num('hyperfocusMinutes', 'Aviso de hiperfoco após (min)', s.hyperfocusMinutes)}
        ${num('breakMinutes', 'Duração da pausa (min)', s.breakMinutes)}
        ${num('snoozeMinutes', 'Adiar por (min)', s.snoozeMinutes)}
        ${num('nudgeAfterMinutes', 'Perguntar se começou após (min)', s.nudgeAfterMinutes, 'Se não iniciou no horário.')}
      </div>
      <button class="btn primary block" style="margin-top:18px">Salvar ajustes</button>
    </form>

    <h2>💌 Deixar alguém adicionar na sua rotina</h2>
    <div class="card stack" id="shares">
      <p style="margin:0">Crie um link para alguém de confiança (por exemplo, sua esposa) colocar coisas na sua rotina — "ir ao mercado", "passar na farmácia". Você é avisado na hora e lembrado no horário. A pessoa <b>não entra na sua conta</b> e só pode apagar o que ela mesma colocou.</p>
      <div id="share-list"></div>
      <label class="field" style="margin:0"><span>Nome de quem vai usar</span><input type="text" id="share-name" maxlength="30" placeholder="Ex.: Maria"></label>
      <label class="switch" style="border:0;padding:0"><span class="txt"><b>Pode ver o que está na minha agenda</b><small>Desligado: a pessoa vê só os horários livres e ocupados, sem os títulos.</small></span><input type="checkbox" id="share-view"></label>
      <button class="btn primary" id="share-create">Criar link</button>
      <div id="share-new" hidden></div>
    </div>

    <h2>Sua conta</h2>
    <div class="card stack">
      <p style="margin:0">🔑 <b>Código da sua conta.</b> Guarde num lugar seguro (por exemplo, mande para você mesmo no WhatsApp). Se o app for apagado ou você trocar de celular, é com ele que você volta para as suas tarefas.</p>
      <div class="row"><button class="btn" id="copy-code">Copiar meu código</button><button class="btn ghost" id="show-code">Mostrar</button></div>
      <code id="code" hidden style="word-break:break-all;font-size:13px"></code>
      <details><summary class="muted">Já tenho uma conta — entrar com código</summary>
        <input type="text" id="login-code" placeholder="Cole aqui o código" autocomplete="off" style="margin-top:8px">
        <button class="btn primary block" id="login" style="margin-top:8px">Entrar nesta conta</button>
      </details>
    </div>

    <h2>Últimas notificações</h2>
    <div class="card" id="hist"><p class="muted">Carregando…</p></div>`;

  $('#update-app').addEventListener('click', updateApp);
  const form = $('#s');
  let intensity = s.intensity;
  const intHints = {
    leve: 'Só o que você marcou. Sem cutucadas; no máximo 3 lembretes extras por dia.',
    normal: 'Lembretes marcados + uma pergunta gentil quando algo não começou.',
    intensa: 'Acompanha mais de perto, com intervalos menores entre avisos.',
  };
  const syncInt = () => {
    form.querySelectorAll('#intensity button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === intensity));
    $('#int-hint').textContent = intHints[intensity];
  };
  form.querySelectorAll('#intensity button').forEach((b) => b.addEventListener('click', () => { intensity = b.dataset.v; syncInt(); }));
  syncInt();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { intensity, quiet: {}, categories: {}, morning: {}, winddown: {} };
    for (const el of form.querySelectorAll('input[name]')) {
      const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
      const [a, b] = el.name.split('.');
      if (b) body[a][b] = v; else body[a] = v;
    }
    try {
      const saved = await api('/api/settings', { method: 'PUT', body });
      try { localStorage.setItem('name', saved.name || ''); } catch { /* sem armazenamento */ }
      toast('✓ Ajustes salvos.');
    } catch (err) { toast(err.message); }
  });
  $('#test')?.addEventListener('click', async () => {
    try { await push.sync(); await api('/api/push/test', { method: 'POST' }); toast('Enviei. Deve aparecer em instantes.'); } catch (err) { toast(err.message); }
  });
  $('#off')?.addEventListener('click', async () => { await push.disable(); toast('Desativado neste aparelho.'); render(); });
  const shareUrl = (tok) => `${location.origin}${location.pathname}#/convite?c=${tok}`;
  const loadShares = async () => {
    const list = await api('/api/shares').catch(() => []);
    $('#share-list').innerHTML = list.length ? `<ul class="list">${list.map((l) => `<li class="item"><div class="what"><b>💌 ${esc(l.label)}</b>
      <small>${l.canView ? 'vê a agenda' : 'vê só horários livres'} · ${l.added} ${l.added === 1 ? 'pedido ativo' : 'pedidos ativos'}</small></div>
      <button class="btn ghost" data-revoke="${l.id}">Desligar</button></li>`).join('')}</ul>` : '';
    $('#share-list').querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Desligar este link? Quem tem o link não consegue mais adicionar.')) return;
      await api(`/api/shares/${b.dataset.revoke}`, { method: 'DELETE' });
      toast('Link desligado.'); loadShares();
    }));
  };
  loadShares();
  $('#share-create').addEventListener('click', async () => {
    const label = $('#share-name').value.trim();
    if (!label) return toast('Escreva o nome de quem vai usar.');
    const r = await api('/api/shares', { method: 'POST', body: { label, canView: $('#share-view').checked } });
    const url = shareUrl(r.token);
    const msg = `Oi, ${label}! Por este link você pode colocar coisas na minha rotina (mercado, farmácia…) e eu sou lembrado na hora: ${url}`;
    const box = $('#share-new');
    box.hidden = false;
    box.innerHTML = `<p style="margin:0 0 8px">✓ Link criado para <b>${esc(label)}</b>. Mande agora — por segurança ele só aparece esta vez.</p>
      <div class="row"><a class="btn primary" href="https://wa.me/?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">Enviar pelo WhatsApp</a>
      <button class="btn" id="share-copy">Copiar link</button></div>`;
    $('#share-copy').onclick = async () => { try { await navigator.clipboard.writeText(url); toast('✓ Link copiado.'); } catch { prompt('Copie o link:', url); } };
    $('#share-name').value = '';
    loadShares();
  });
  $('#copy-code').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(token); toast('✓ Código copiado. Guarde num lugar seguro.'); }
    catch { $('#code').hidden = false; $('#code').textContent = token; toast('Selecione e copie o código.'); }
  });
  $('#show-code').addEventListener('click', () => { const c = $('#code'); c.hidden = !c.hidden; c.textContent = token; });
  $('#login').addEventListener('click', async () => {
    const code = $('#login-code').value.trim();
    if (!/^[\w-]+\.[\w-]+$/.test(code)) return toast('Esse código não parece certo. Confira e cole de novo.');
    const res = await fetch(API + '/api/me', { headers: { Authorization: `Bearer ${code}`, 'X-Timezone': TZ } });
    if (!res.ok) return toast('Não encontrei essa conta. Confira o código.');
    if (!confirm('Entrar nessa conta neste aparelho? O que foi criado nesta conta atual fica nela.')) return;
    localStorage.setItem('token', code); token = code;
    await push.sync().catch(() => {});
    toast('✓ Pronto. Você está na sua conta.');
    location.hash = '#/'; render();
  });

  const hist = await api('/api/history');
  const label = { start: 'tocou', now: 'fazer agora', done: 'concluído', snooze: 'adiou', closed: 'dispensou', open: 'abriu' };
  $('#hist').innerHTML = hist.length ? `<ul class="list">${hist.slice(0, 12).map((h) => `<li class="item"><div class="time">${new Date(h.sent_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</div>
    <div class="what"><b>${esc(h.title)}</b><small>${esc(h.body || '')}${h.interaction ? ` · <i>${esc(label[h.interaction] || h.interaction)}</i>` : ''}</small></div></li>`).join('')}</ul>`
    : '<p class="muted" style="margin:0">Nenhuma ainda.</p>';
}

// ------------------------------------------------------------------ 🌙 Encerrar o dia (fechamento cognitivo)
// Uma coisa por tela. Sem listas enormes, sem números de "pendentes", sem culpa.
const CLOSE_STEPS = ['revisao', 'pendencias', 'despejo', 'amanha', 'checagem', 'fechamento'];
const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
const WD_SHORT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const dayLabel = (ymd) => {
  const t = todayStr();
  if (ymd === t) return 'hoje';
  if (ymd === addDaysStr(t, 1)) return 'amanhã';
  const d = new Date(`${ymd}T12:00:00`);
  return `${WD_SHORT[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`;
};

async function viewClosure(params) {
  document.body.classList.add('night');
  const st = {
    sid: null, pending: [], idx: 0, queue: [],
  };
  const begin = await api('/api/closure/start', { method: 'POST', body: { source: params.get('origem') === 'notificacao' ? 'notificacao' : 'dashboard' } });
  st.sid = begin.session.id;
  const markStep = (step) => api(`/api/closure/${st.sid}/step`, { method: 'POST', body: { step } }).catch(() => {});

  const screen = (step, html) => {
    const i = CLOSE_STEPS.indexOf(step);
    view.innerHTML = `<div class="nightflow fade">
      <div class="dots" aria-hidden="true">${CLOSE_STEPS.map((_, k) => `<i class="${k <= i ? 'on' : ''}"></i>`).join('')}</div>
      ${html}
      <p class="later"><a href="#/">Continuar depois</a></p></div>`;
    window.scrollTo(0, 0);
  };
  const go = { revisao, pendencias, despejo, amanha, checagem, fechamento };

  // ---- 1. revisão ----
  function revisao() {
    const s = begin.summary;
    const lines = [
      s.done && `✅ ${plural(s.done, 'tarefa concluída', 'tarefas concluídas')}`,
      s.rescheduled && `↪️ ${plural(s.rescheduled, 'tarefa reagendada', 'tarefas reagendadas')}`,
      s.appointmentsTomorrow && `📅 ${plural(s.appointmentsTomorrow, 'compromisso amanhã', 'compromissos amanhã')}`,
      s.ideas && `💡 ${plural(s.ideas, 'ideia salva', 'ideias salvas')}`,
    ].filter(Boolean);
    screen('revisao', `<h1>🌙 ${userName() ? `${esc(userName())}, vamos` : 'Vamos'} encerrar seu dia?</h1>
      <p class="sub">Antes de descansar, vamos organizar o que ficou aberto.</p>
      <div class="ncard"><div class="label">Hoje</div>
        ${lines.length ? lines.map((l) => `<p>${l}</p>`).join('') : '<p>Hoje foi um dia mais quieto. Tudo bem.</p>'}
      </div>
      ${begin.alreadyClosed ? '<p class="muted">Você já tinha encerrado hoje. Dá para revisar de novo, sem problema.</p>' : ''}
      <button class="btn primary block" id="next">Continuar</button>`);
    $('#next').onclick = () => (begin.pendingCount ? pendencias() : despejo());
  }

  // ---- 2. pendências: cada uma ganha um destino ----
  async function pendencias() {
    markStep('pendencias');
    st.pending = await api(`/api/closure/${st.sid}/pending`);
    st.idx = 0;
    showPending();
  }
  function showPending(note) {
    const p = st.pending[st.idx];
    if (!p) {
      screen('pendencias', `<h1>✓ Cada coisa tem um destino.</h1>
        <p class="sub">${st.pending.length ? 'Nada ficou solto. O que precisa continuar já sabe quando.' : 'Nada ficou para trás hoje.'}</p>
        <p class="muted">Rotinas que não deram certo hoje voltam sozinhas no próximo dia — elas não viram pendência.</p>
        <button class="btn primary block" id="next">Continuar</button>`);
      $('#next').onclick = despejo;
      return;
    }
    const when = `${dayLabel(p.date)}${p.time ? ` às ${p.time}` : ''}`;
    screen('pendencias', `<h1>O que ficou para trás?</h1>
      <p class="sub">${st.idx === 0 ? 'Nem tudo precisa ser resolvido hoje. Vamos decidir o que realmente precisa continuar.' : 'Seu dia mudou. Vamos reorganizar.'}</p>
      ${note ? `<p class="okline">${esc(note)}</p>` : ''}
      <div class="ncard">
        <div class="label">${st.idx + 1} de ${st.pending.length}</div>
        <p class="ptitle">${esc(p.emoji || '')} ${esc(p.title)}</p>
        <small class="muted">Estava para ${esc(when)}${p.inProgress ? ' · você chegou a começar' : ''}</small>
        ${p.postponed ? '<p class="hint">Percebemos que esta já foi adiada algumas vezes. Quer dividir em etapas menores?</p>' : ''}
      </div>
      <div id="pp" class="choices">
        <button class="btn" data-a="done">✓ Concluí</button>
        <button class="btn" data-a="reschedule">↪️ Reagendar</button>
        <button class="btn" data-a="split">✂️ Dividir em etapas</button>
        <button class="btn" data-a="idea">💡 Virar ideia</button>
        <button class="btn" data-a="cancel">✕ Cancelar</button>
      </div>`);
    view.querySelectorAll('#pp [data-a]').forEach((b) => b.addEventListener('click', () => choose(p, b.dataset.a)));
  }
  async function resolve(p, body) {
    const r = await api(`/api/closure/${st.sid}/pending/${p.occurrenceId}`, { method: 'POST', body });
    st.idx++;
    showPending(r.message);
  }
  function choose(p, action) {
    const pp = $('#pp');
    if (action === 'reschedule') {
      pp.innerHTML = `<p class="q">Quando você quer cuidar disso?</p>
        <button class="btn" data-w="tomorrow">Amanhã</button>
        <button class="btn" data-w="week">Esta semana</button>
        <button class="btn" data-w="pick">Escolher data</button>
        <div id="pick" hidden class="grid2" style="margin-top:8px">
          <input type="date" id="pd" value="${addDaysStr(todayStr(), 1)}" min="${todayStr()}"><input type="time" id="pt" value="${p.time || ''}">
          <button class="btn primary" id="pok" style="grid-column:1/-1">Confirmar</button>
        </div>`;
      pp.querySelector('[data-w=tomorrow]').onclick = () => resolve(p, { action, when: 'tomorrow' });
      pp.querySelector('[data-w=week]').onclick = () => resolve(p, { action, when: 'week' });
      pp.querySelector('[data-w=pick]').onclick = () => { $('#pick').hidden = false; };
      $('#pok').onclick = () => resolve(p, { action, when: 'date', date: $('#pd').value, time: $('#pt').value || null });
      return;
    }
    if (action === 'split') {
      pp.innerHTML = `<p class="q">Quais são as etapas? Uma por dia, a partir de amanhã.</p>
        <div id="steps">${[1, 2, 3].map((n) => `<input type="text" placeholder="Etapa ${n}" class="stepin">`).join('')}</div>
        <button class="btn ghost" id="more">＋ etapa</button>
        <button class="btn primary" id="sok">Dividir</button>`;
      $('#more').onclick = () => $('#steps').insertAdjacentHTML('beforeend', '<input type="text" placeholder="Outra etapa" class="stepin">');
      $('#sok').onclick = () => {
        const steps = [...view.querySelectorAll('.stepin')].map((i) => i.value.trim()).filter(Boolean);
        if (!steps.length) return toast('Escreva pelo menos uma etapa.');
        resolve(p, { action, steps });
      };
      view.querySelector('.stepin').focus();
      return;
    }
    resolve(p, { action });
  }

  // ---- 3. despejo mental ----
  function despejo(again) {
    markStep('despejo');
    screen('despejo', `<h1>🧠 ${again ? 'Mais alguma coisa?' : 'Tem alguma coisa na sua cabeça?'}</h1>
      <p class="sub">${again ? 'Pode escrever do seu jeito.' : 'Antes de dormir, existe alguma coisa que você está tentando lembrar?'}</p>
      <textarea id="dump" rows="5" placeholder="Preciso mandar orçamento para o João amanhã.&#10;Tenho que comprar papel.&#10;Estou preocupado com o projeto do cliente."></textarea>
      <button class="btn primary block" id="org" style="margin-top:10px">Organizar</button>
      <button class="btn ghost block" id="skip">${again ? 'Era só isso' : 'Não tem nada agora'}</button>`);
    $('#skip').onclick = amanha;
    $('#org').onclick = async () => {
      const text = $('#dump').value.trim();
      if (!text) return amanha();
      const { items } = await api(`/api/closure/${st.sid}/interpret`, { method: 'POST', body: { text } });
      st.queue = items;
      nextThought();
    };
    $('#dump').focus();
  }
  function nextThought(note) {
    const it = st.queue.shift();
    if (!it) return despejo(true);
    const head = note ? `<p class="okline">${esc(note)}</p>` : '';
    if (it.type === 'task' || it.type === 'note') return proposeTask(it, head);
    if (it.type === 'worry') return proposeWorry(it, head);
    // ideia
    screen('despejo', `${head}<h1>💡 Uma ideia</h1>
      <div class="ncard"><p>${esc(it.text)}</p></div>
      <p class="q">Guardo como ideia, sem data?</p>
      <div class="choices"><button class="btn primary" id="keep">Guardar ideia</button><button class="btn" id="totask">Virar tarefa</button></div>`);
    $('#keep').onclick = async () => { const r = await api(`/api/closure/${st.sid}/thought`, { method: 'POST', body: { text: it.text, kind: 'idea' } }); nextThought(r.message); };
    $('#totask').onclick = () => proposeTask({ type: 'task', title: it.text, date: addDaysStr(todayStr(), 1), time: '09:00', original: it.original, explicitDate: false }, '');
  }
  function proposeTask(it, head, editing = false) {
    const when = `${dayLabel(it.date)}`;
    screen('despejo', `${head}<h1>Entendi:</h1>
      ${editing ? `<div class="ncard">
          <label class="field"><span>Tarefa</span><input type="text" id="et" value="${esc(it.title)}"></label>
          <div class="grid2"><label class="field"><span>Quando</span><input type="date" id="ed" value="${it.date}"></label>
          <label class="field"><span>Horário</span><input type="time" id="eh" value="${it.time || ''}"></label></div></div>`
        : `<div class="ncard">
          <p><span class="muted">Tarefa:</span> <b>${esc(it.title)}</b></p>
          <p><span class="muted">Quando:</span> ${esc(when)}${it.explicitDate ? '' : ' <small class="muted">(sugestão)</small>'}</p>
          <p><span class="muted">Horário sugerido:</span> ${esc(it.time)}</p></div>`}
      <p class="q">${it.type === 'note' && !editing ? 'Quer transformar em tarefa ou só registrar?' : 'Está correto?'}</p>
      <div class="choices">
        <button class="btn primary" id="ok">${editing ? 'Salvar' : 'Confirmar'}</button>
        ${editing ? '' : '<button class="btn" id="edit">Editar</button>'}
        <button class="btn ghost" id="note">Só registrar</button>
      </div>`);
    $('#ok').onclick = async () => {
      const body = editing ? { title: $('#et').value, date: $('#ed').value, time: $('#eh').value || null, original: it.original } : { ...it };
      const r = await api(`/api/closure/${st.sid}/task`, { method: 'POST', body });
      nextThought(`${r.message} ${r.reassurance}`);
    };
    $('#edit')?.addEventListener('click', () => proposeTask(it, head, true));
    $('#note').onclick = async () => { const r = await api(`/api/closure/${st.sid}/thought`, { method: 'POST', body: { text: it.original || it.title, kind: 'note' } }); nextThought(r.message); };
  }
  function proposeWorry(it, head) {
    screen('despejo', `${head}<h1>Entendi.</h1>
      <div class="ncard"><p class="quote">“${esc(it.original)}”</p></div>
      <p class="q">Você quer transformar isso em um plano para não precisar continuar pensando nisso agora?</p>
      <div class="choices"><button class="btn primary" id="plan">Criar plano</button><button class="btn" id="reg">Apenas registrar</button></div>`);
    $('#reg').onclick = async () => { const r = await api(`/api/closure/${st.sid}/thought`, { method: 'POST', body: { text: it.original, kind: 'worry' } }); nextThought(r.message); };
    $('#plan').onclick = () => editPlan(it);
  }
  function editPlan(it) {
    const row = (p, i) => `<div class="prow" data-i="${i}">
      <div class="pday">${esc(dayLabel(p.date))}</div>
      <input type="text" class="pt" value="${esc(p.title)}" aria-label="Etapa">
      <div class="pmeta"><input type="date" class="pd" value="${p.date}"><input type="time" class="ph" value="${p.time || ''}"><div class="pmin"><input type="number" class="pm" value="${p.duration_min}" min="5" max="240" aria-label="Minutos"><span class="muted">minutos</span>
      <button class="btn ghost prm" aria-label="Remover etapa">✕ remover</button></div></div></div>`;
    screen('despejo', `<h1>Plano</h1>
      <p class="sub">${it.deadline ? `Até ${esc(dayLabel(it.deadline))}, em etapas pequenas.` : 'Em etapas pequenas, nos próximos dias.'} Pode mudar o que quiser.</p>
      <div class="ncard" id="plan">${it.plan.map(row).join('')}</div>
      <button class="btn ghost" id="addp">＋ etapa</button>
      <button class="btn primary block" id="okp" style="margin-top:8px">Confirmar plano</button>`);
    const read = () => [...view.querySelectorAll('.prow')].map((r) => ({
      title: r.querySelector('.pt').value, date: r.querySelector('.pd').value, time: r.querySelector('.ph').value || null, duration_min: Number(r.querySelector('.pm').value) || 30,
    }));
    view.querySelectorAll('.prm').forEach((b) => b.addEventListener('click', () => { it.plan = read().filter((_, i) => i !== Number(b.closest('.prow').dataset.i)); editPlan(it); }));
    $('#addp').onclick = () => { const cur = read(); const last = cur.at(-1); it.plan = [...cur, { title: '', date: last ? addDaysStr(last.date, 1) : addDaysStr(todayStr(), 1), time: last?.time || '09:00', duration_min: 20 }]; editPlan(it); };
    $('#okp').onclick = async () => {
      const r = await api(`/api/closure/${st.sid}/plan`, { method: 'POST', body: { objective: it.objective, original: it.original, steps: read() } });
      nextThought(`${r.message} ${r.reassurance}`);
    };
  }

  // ---- 4. amanhã: só o essencial ----
  async function amanha() {
    markStep('amanha');
    const t = await api(`/api/closure/${st.sid}/tomorrow`);
    const li = (x) => `<li><b>${x.time || '—'}</b> ${esc(x.emoji || '')} ${esc(x.title)}</li>`;
    screen('amanha', `<h1>☀️ Amanhã</h1>
      <div class="ncard">
        ${t.firstItem ? `<p class="muted">Seu dia começa às <b>${t.firstItem.time}</b> — ${esc(t.firstItem.title)}</p>` : ''}
        <div class="label">Compromissos</div>
        ${t.appointments.length ? `<ul class="nlist">${t.appointments.map(li).join('')}</ul>` : '<p class="muted">Nenhum compromisso marcado.</p>'}
        ${t.priority.length ? `<div class="label">Prioridade</div><ul class="nlist">${t.priority.map(li).join('')}</ul>` : ''}
        ${t.routineCount ? `<div class="label">Rotina</div><p class="muted">🔁 ${plural(t.routineCount, 'lembrete de sempre', 'lembretes de sempre')} — eu chamo na hora.</p>` : ''}
      </div>
      <p class="sub" style="text-align:center">Você sabe o que acontece amanhã.</p>
      <button class="btn primary block" id="next">Continuar</button>`);
    $('#next').onclick = checagem;
  }

  // ---- 5. checagem final ----
  function checagem() {
    markStep('checagem');
    screen('checagem', `<h1>Mais uma coisa…</h1>
      <p class="sub">Existe alguma coisa importante que ainda não registramos?</p>
      <div class="choices col">
        <button class="btn" id="yes">Sim, quero registrar</button>
        <button class="btn primary" id="no">Não, está tudo certo</button>
      </div>`);
    $('#yes').onclick = () => despejo(true);
    $('#no').onclick = fechamento;
  }

  // ---- 6. fechamento ----
  function fechamento() {
    screen('fechamento', `<div class="closing">
      <div class="moon">🌙</div>
      <h1>Dia encerrado</h1>
      <p class="sub">Você não precisa resolver tudo hoje.</p>
      <ul class="checks">
        <li>✓ O que foi concluído está registrado.</li>
        <li>✓ O que ficou pendente foi organizado.</li>
        <li>✓ O que você não queria esquecer está salvo.</li>
        <li>✓ Amanhã já tem um ponto de partida.</li>
      </ul>
      <p class="rest-msg">Agora você pode descansar.</p>
      <button class="btn primary block" id="end">Encerrar meu dia</button></div>`);
    $('#end').onclick = async () => {
      const r = await api(`/api/closure/${st.sid}/finish`, { method: 'POST' });
      location.hash = `#/descanso?msg=${encodeURIComponent(r.message)}`;
    };
  }

  go.revisao();
}

// ------------------------------------------------------------------ 🌙 Modo descanso
async function viewRest(params, rest) {
  document.body.classList.add('night');
  rest ||= await api('/api/rest');
  if (!rest.active) { location.hash = '#/'; return; }
  const msg = params.get('msg');
  view.innerHTML = `<div class="restview fade">
    <div class="clock" id="clock"></div>
    ${msg ? `<p class="okline" style="text-align:center">${esc(msg)}</p>` : ''}
    <h1>🌙 Tudo está organizado${userName() ? `, ${esc(userName())}` : ''}.</h1>
    <p class="sub">O restante fica para amanhã.</p>
    <details class="remember"><summary>Lembrei de uma coisa</summary>
      <textarea id="rq" rows="3" placeholder="Escreva e eu guardo para amanhã."></textarea>
      <button class="btn block" id="rqok" style="margin-top:8px">Guardar</button>
      <p class="muted" id="rqmsg" hidden></p>
    </details>
    <p class="foot muted">Só o que for importante chama você até as ${esc(rest.endsAt || '')}.<br>
      <a href="#" id="wake">Preciso usar o app agora</a></p></div>`;
  const tick = () => { const el = $('#clock'); if (el) el.textContent = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); };
  tick(); render.timer = setInterval(tick, 30000);
  $('#rqok').onclick = async () => {
    const text = $('#rq').value.trim(); if (!text) return;
    const r = await api('/api/capture', { method: 'POST', body: { text, source: 'winddown' } });
    $('#rq').value = '';
    const m = $('#rqmsg'); m.hidden = false; m.textContent = `✓ Deixei isso registrado. ${r.confirmation.body}`;
  };
  $('#wake').onclick = async (e) => {
    e.preventDefault();
    if (!confirm('Sair do modo descanso? Os lembretes voltam ao normal.')) return;
    await api('/api/rest/end', { method: 'POST' });
    location.hash = '#/'; render();
  };
}

// ------------------------------------------------------------------ 💌 Convidado: adicionar na rotina de alguém
/** No celular de quem recebeu o convite, o app instalado vira "Rotina de <nome>" e abre direto na tela de adicionar. */
function becomeGuestApp(tok, ownerName) {
  try { localStorage.setItem('guestInvite', tok); } catch { /* sem armazenamento */ }
  const here = new URL(`./#/convite?c=${encodeURIComponent(tok)}`, location.href).href;
  const abs = (p) => new URL(p, location.href).href;
  const manifest = {
    name: `Rotina de ${ownerName}`, short_name: `Rotina ${ownerName}`.slice(0, 20), lang: 'pt-BR',
    start_url: here, scope: abs('./'), id: here, display: 'standalone',
    background_color: '#f6f3ee', theme_color: '#f6f3ee',
    icons: [
      { src: abs('icons/icon-192.png'), sizes: '192x192', type: 'image/png' },
      { src: abs('icons/icon-512.png'), sizes: '512x512', type: 'image/png' },
    ],
  };
  const link = document.querySelector('link[rel=manifest]');
  if (link && !link.dataset.guest) {
    link.href = URL.createObjectURL(new Blob([JSON.stringify(manifest)], { type: 'application/manifest+json' }));
    link.dataset.guest = '1';
  }
  const t = document.querySelector('meta[name=apple-mobile-web-app-title]');
  if (t) t.content = manifest.short_name;
  document.title = manifest.name;
}

async function viewGuest(params) {
  document.body.classList.add('guest');
  const tok = params.get('c') || '';
  const res = await fetch(`${API}/api/shared/${encodeURIComponent(tok)}`, { headers: { 'X-Timezone': TZ } });
  const v = await res.json().catch(() => ({}));
  if (!res.ok) {
    view.innerHTML = `<div class="card empty"><div class="big">💌</div><p>${esc(v.error || 'Este convite não funciona mais.')}</p></div>`;
    return;
  }
  const owner = esc(v.owner);
  becomeGuestApp(tok, v.owner);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const day = (ymd) => {
    if (ymd === v.today) return 'Hoje';
    if (ymd === addDaysStr(v.today, 1)) return 'Amanhã';
    const d = new Date(`${ymd}T12:00:00`);
    return `${['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'][d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`;
  };
  const st = { date: v.today };
  view.innerHTML = `<h1>💌 Adicionar na rotina de ${owner}</h1>
    <p class="sub">Oi, ${esc(v.guest)}! O que ${owner} precisa fazer? Ele é avisado agora e lembrado na hora.</p>
    <div class="card stack">
      <label class="field" style="margin:0"><span>O quê</span><input type="text" id="g-title" maxlength="160" placeholder="Ir ao mercado, passar na farmácia…"></label>
      <div><span class="flabel">Dia</span><div class="daychips" id="g-days">${dayStripHtml(v.days, st.date, v.today)}</div></div>
      <div><span class="flabel">Horário</span><div id="g-avail"></div>
        <div class="chips" style="margin-top:10px"><button type="button" id="g-none">Sem horário</button><button type="button" id="g-other">Outro horário</button></div>
        <input type="time" id="g-time" hidden style="margin-top:8px"></div>
      <p class="okline" id="g-chosen" style="margin:0"></p>
      <button class="btn primary block" id="g-add">Adicionar na rotina de ${owner}</button>
    </div>
    <h2>O que você adicionou</h2>
    <div class="card" id="g-mine"></div>
    ${standalone ? '' : `<details class="card" style="margin-top:16px"><summary><b>📲 Colocar como app no seu celular</b></summary>
      <p style="margin:10px 0 4px"><b>iPhone (Safari):</b> toque em Compartilhar <span aria-hidden="true">□↑</span> → <b>Adicionar à Tela de Início</b> → Adicionar.</p>
      <p style="margin:4px 0"><b>Android (Chrome):</b> menu ⋮ → <b>Adicionar à tela inicial</b> (ou Instalar app).</p>
      <p class="muted" style="margin:4px 0 0">O ícone “Rotina ${owner}” abre direto aqui.</p></details>`}
    <p class="muted" style="margin-top:18px;text-align:center">Você não entra na conta de ${owner}: só vê ${v.canView ? 'a agenda dele' : 'os horários livres'} e o que você mesma(o) adicionou.</p>`;

  const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const renderAvail = () => {
    const d = v.days.find((x) => x.date === st.date);
    const t = $('#g-time').value;
    const times = freeTimes(d.free, { isToday: st.date === v.today });
    $('#g-chosen').textContent = `📅 ${day(st.date)}${t ? ` às ${t}` : ' · sem horário'}`;
    $('#g-none').setAttribute('aria-pressed', !t);
    const clash = t ? d.items.filter((i) => i.time && toMin(i.time) <= toMin(t) && toMin(t) < toMin(i.time) + (i.duration_min || 15)) : [];
    $('#g-avail').innerHTML = `${clash.length ? `<div class="warn">⚠️ ${owner} já tem algo nesse horário${v.canView ? `: ${clash.map((c) => esc(c.title)).join(', ')}` : ''}.</div>` : ''}
      <div class="muted" style="font-size:14px;margin:2px 0 4px">${owner} está livre:</div>${slotGroupsHtml(times, t, 'Dia cheio — dá para adicionar sem horário.')}
      ${v.canView && d.items.length ? `<details class="dayinfo"><summary>Ver a agenda desse dia (${d.items.length})</summary><ul>${d.items.map((i) => `<li>${i.time || '—'} ${esc(i.title)}</li>`).join('')}</ul></details>` : ''}`;
    $('#g-avail').querySelectorAll('[data-h]').forEach((b) => b.addEventListener('click', () => { $('#g-time').value = b.dataset.h; renderAvail(); }));
  };
  const renderMine = (list) => {
    $('#g-mine').innerHTML = list.length ? `<ul class="list">${list.map((a) => `<li class="item"><div class="time">${a.time || '—'}</div>
      <div class="what"><b>${esc(a.title)}</b><small>${day(a.date)}</small></div><button class="btn ghost" data-del="${a.id}">Apagar</button></li>`).join('')}</ul>`
      : '<p class="muted" style="margin:0">Nada ainda.</p>';
    $('#g-mine').querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Apagar este pedido?')) return;
      await fetch(`${API}/api/shared/${encodeURIComponent(tok)}/tasks/${b.dataset.del}`, { method: 'DELETE' });
      viewGuest(params);
    }));
  };
  view.querySelectorAll('#g-days [data-d]').forEach((b) => b.addEventListener('click', () => {
    st.date = b.dataset.d;
    view.querySelectorAll('#g-days [data-d]').forEach((x) => x.setAttribute('aria-pressed', x.dataset.d === st.date));
    $('#g-time').value = ''; // horário do outro dia pode não estar livre neste
    renderAvail();
  }));
  $('#g-time').addEventListener('input', renderAvail);
  $('#g-none').addEventListener('click', () => { $('#g-time').value = ''; $('#g-time').hidden = true; renderAvail(); });
  $('#g-other').addEventListener('click', () => { const i = $('#g-time'); i.hidden = false; i.focus(); i.showPicker?.(); });
  $('#g-add').addEventListener('click', async () => {
    const title = $('#g-title').value.trim();
    if (!title) return toast('Escreva o que é.');
    const r = await fetch(`${API}/api/shared/${encodeURIComponent(tok)}/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, date: st.date, time: $('#g-time').value || null }),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) return toast(out.error || 'Não deu certo. Tente de novo.');
    toast(out.message, 3500);
    viewGuest(params);
  });
  renderAvail();
  renderMine(v.added);
}

// ------------------------------------------------------------------ Conta não encontrada
function viewAccountLost() {
  view.innerHTML = `<h1>Não encontrei a sua conta</h1>
    <p class="sub">Para não separar as suas tarefas em duas contas, eu não crio uma nova sozinho.</p>
    <div class="card stack">
      <label class="field"><span>Cole o código da sua conta (Ajustes → Sua conta, no aparelho antigo)</span>
        <input type="text" id="lost-code" placeholder="Código da conta" autocomplete="off"></label>
      <button class="btn primary block" id="lost-login">Entrar na minha conta</button>
    </div>
    <p style="margin-top:20px"><button class="btn ghost block" id="lost-new">Começar uma conta nova, vazia</button></p>`;
  $('#lost-login').onclick = async () => {
    const code = $('#lost-code').value.trim();
    const res = await fetch(API + '/api/me', { headers: { Authorization: `Bearer ${code}`, 'X-Timezone': TZ } });
    if (!res.ok) return toast('Não encontrei essa conta. Confira o código.');
    localStorage.setItem('token', code); token = code; accountLost = false;
    await push.sync().catch(() => {});
    location.hash = '#/'; render();
  };
  $('#lost-new').onclick = () => {
    if (!confirm('Começar uma conta nova e vazia neste aparelho?')) return;
    localStorage.removeItem('token'); token = null; accountLost = false;
    location.hash = '#/'; render();
  };
}

// ------------------------------------------------------------------ Atualização automática
/** Botão "Atualizar o app": busca a versão nova e recarrega. Não apaga dados nem desliga as notificações. */
async function updateApp() {
  toast('Buscando a versão mais nova…', 4000);
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch { /* segue para recarregar mesmo assim */ }
  location.replace(`${location.pathname}?v=${Date.now()}#/ajustes`);
}

// Ao abrir (ou voltar para) o app, procura versão nova; se houver, recarrega uma vez sozinho.
function setupAutoUpdate() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded) return; // primeira instalação: não precisa recarregar
    reloaded = true;
    location.reload();
  });
  const check = () => navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {});
  check();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
}

// ------------------------------------------------------------------ Boot
window.addEventListener('hashchange', render);
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'navigate') location.hash = new URL(e.data.url, location.origin).hash;
  if (e.data?.type === 'action' || e.data?.type === 'push') { if (!location.hash.includes('agora')) render(); }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (location.hash === '' || location.hash === '#/')) render(); });

(async function boot() {
  // Compartilhado de outro app (Web Share Target) → "Tirar da cabeça".
  const sp = new URLSearchParams(location.search);
  const shared = [sp.get('titulo'), sp.get('compartilhado')].filter(Boolean).join(' ');
  if (shared) { history.replaceState(null, '', `./#/capturar?texto=${encodeURIComponent(shared)}`); }
  let guestInvite = null;
  try { guestInvite = localStorage.getItem('guestInvite'); } catch { /* sem armazenamento */ }
  if (!token && guestInvite && !location.hash.startsWith('#/convite')) {
    // Este celular é de quem recebeu um convite: abre a tela de adicionar, não cria conta.
    history.replaceState(null, '', `./#/convite?c=${encodeURIComponent(guestInvite)}`);
  }
  const guest = location.hash.startsWith('#/convite');
  if ('serviceWorker' in navigator) push.registration().catch(() => {});
  setupAutoUpdate();
  if (!guest) {
    // Convidado (link de convite) não ganha conta nem notificações: só adiciona na rotina de quem convidou.
    updatePill();
    await ensureAccount().catch(() => {});
    push.sync().catch(() => {});
  }
  render();
})();
