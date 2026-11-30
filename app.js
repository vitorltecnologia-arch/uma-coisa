// Uma Coisa Por Vez — cliente PWA (sem framework).
const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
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
  if (res.status === 401 && auth) { localStorage.removeItem('token'); token = null; }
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
const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite'; };

// ------------------------------------------------------------------ Rotas
const routes = {
  '': viewToday,
  capturar: viewCapture,
  nova: viewTaskForm,
  editar: viewTaskForm,
  tarefas: viewTasks,
  agenda: viewAgenda,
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
  const fn = routes[path] || viewToday;
  try {
    await fn(params);
  } catch (e) {
    view.innerHTML = `<div class="card empty"><div class="big">😕</div><p>${esc(e.message)}</p><button class="btn" onclick="location.reload()">Tentar de novo</button></div>`;
  }
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ Hoje
async function viewToday() {
  const day = await api('/api/day');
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
      <label class="field"><span>O que é</span><input type="text" name="title" required value="${v('title')}" placeholder="Pagar conta de energia"></label>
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
    if (day.free.length) {
      html += `<div class="muted" style="margin:8px 0 4px">Horários livres:</div><div class="chips freechips">${day.free.slice(0, 8)
        .map((f) => `<button type="button" data-h="${f.start}">${f.start}–${f.end}</button>`).join('')}</div>`;
    }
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
      else await api('/api/tasks', { method: 'POST', body });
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
      <small>${i.recurring ? '🔁 rotina' : '📌 compromisso'}${i.duration_min ? ` · ${i.duration_min} min` : ''}${i.rescheduled ? ' · remarcado' : ''}${i.status === 'done' ? ' · ✓ feito' : ''}</small></div>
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
  view.innerHTML = `<h1>Tarefas</h1><p class="sub">Tudo o que eu estou lembrando por você.</p>
    ${rec.length ? `<h2>Rotinas e recorrentes</h2><div class="card"><ul class="list">${rec.map(row).join('')}</ul></div>` : ''}
    <h2>Avulsas</h2>${one.length ? `<div class="card"><ul class="list">${one.map(row).join('')}</ul></div>` : '<p class="muted">Nenhuma.</p>'}
    <p style="margin-top:20px"><a class="btn primary block" href="#/nova">＋ Nova tarefa</a></p>`;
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
        ${sw('categories.winddown', 'Desaceleração', 'Convite para tirar coisas da cabeça à noite.', s.categories.winddown)}
        ${sw('categories.smart', 'Lembretes inteligentes', 'Resumo da manhã, “próximo passo”, e quando algo não começou.', s.categories.smart)}
      </div>

      <h2>Ritmo do dia</h2>
      <div class="card">
        ${sw('morning.enabled', 'Resumo da manhã', 'Só quando o dia está cheio: “Você tem 3 coisas importantes hoje”.', s.morning.enabled)}
        ${time('morning.time', 'Horário do resumo', s.morning.time)}
        ${sw('winddown.enabled', 'Horário de desacelerar', null, s.winddown.enabled)}
        ${time('winddown.time', 'Desacelerar às', s.winddown.time)}
        ${time('defaultReminderTime', 'Lembrete padrão (quando não digo a hora)', s.defaultReminderTime)}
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

    <h2>Últimas notificações</h2>
    <div class="card" id="hist"><p class="muted">Carregando…</p></div>`;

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
    try { await api('/api/settings', { method: 'PUT', body }); toast('✓ Ajustes salvos.'); } catch (err) { toast(err.message); }
  });
  $('#test')?.addEventListener('click', async () => {
    try { await push.sync(); await api('/api/push/test', { method: 'POST' }); toast('Enviei. Deve aparecer em instantes.'); } catch (err) { toast(err.message); }
  });
  $('#off')?.addEventListener('click', async () => { await push.disable(); toast('Desativado neste aparelho.'); render(); });

  const hist = await api('/api/history');
  const label = { start: 'tocou', now: 'fazer agora', done: 'concluído', snooze: 'adiou', closed: 'dispensou', open: 'abriu' };
  $('#hist').innerHTML = hist.length ? `<ul class="list">${hist.slice(0, 12).map((h) => `<li class="item"><div class="time">${new Date(h.sent_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</div>
    <div class="what"><b>${esc(h.title)}</b><small>${esc(h.body || '')}${h.interaction ? ` · <i>${esc(label[h.interaction] || h.interaction)}</i>` : ''}</small></div></li>`).join('')}</ul>`
    : '<p class="muted" style="margin:0">Nenhuma ainda.</p>';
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
  if ('serviceWorker' in navigator) push.registration().catch(() => {});
  updatePill();
  await ensureAccount().catch(() => {});
  push.sync().catch(() => {});
  render();
})();
