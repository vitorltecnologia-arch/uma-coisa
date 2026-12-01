/* Service Worker — recebe Web Push com o app fechado, mostra notificações
 * reais do sistema e executa ações rápidas (CONCLUÍDO, ADIAR 15 MIN...) sem
 * abrir o aplicativo. */
importScripts('config.js'); // define self.UMA_API (endereço da API)
const API = self.UMA_API || '';
const VERSION = 'v10';
const SHELL = ['./', 'index.html', 'app.js', 'config.js', 'styles.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/badge-96.png'];
// Caminhos relativos ao lugar onde o app está publicado (ex.: /uma-coisa/ no GitHub Pages).
const rel = (p) => new URL(p, self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Rede primeiro para o app (sempre atualizado); cache só quando offline. API nunca é cacheada.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith(
    // 'no-cache': sempre confere com o servidor (o iPhone guardava a versão antiga por até 10 min).
    fetch(event.request, { cache: 'no-cache' })
      .then((res) => { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(event.request, copy)); return res; })
      .catch(() => caches.match(event.request).then((r) => r || caches.match(rel('index.html')))),
  );
});

// ---------------------------------------------------------------- push
self.addEventListener('push', (event) => {
  let p;
  try { p = event.data ? event.data.json() : null; } catch { p = null; }
  if (!p) p = { title: 'Uma Coisa Por Vez', body: event.data ? event.data.text() : '', data: { url: './' } };

  const maxActions = (self.Notification && Notification.maxActions) || 0;
  const options = {
    body: p.body,
    tag: p.tag,
    renotify: !!(p.tag && p.renotify),
    silent: !!p.silent,
    requireInteraction: !!p.requireInteraction,
    timestamp: p.timestamp,
    icon: rel(p.icon || 'icons/icon-192.png'),
    badge: rel(p.badge || 'icons/badge-96.png'),
    lang: p.lang || 'pt-BR',
    data: p.data || {},
    // Navegadores mostram no máximo `maxActions` botões (Chrome: 2; iOS/Firefox: 0).
    // A ordem já vem por importância; o resto fica na tela "Agora" ao tocar na notificação.
    actions: pickActions(p.actions || [], maxActions),
  };
  if (!p.silent) options.vibrate = [120, 60, 120];

  event.waitUntil((async () => {
    await self.registration.showNotification(p.title, options);
    broadcast({ type: 'push', payload: p });
  })());
});

// ---------------------------------------------------------------- cliques
self.addEventListener('notificationclick', (event) => {
  const n = event.notification;
  const data = n.data || {};
  const action = event.action || '';
  n.close();

  event.waitUntil((async () => {
    const meta = (data.actions || {})[action];

    // Toque no corpo (ou ação que precisa de tela): abre o app.
    if (!action || meta?.open) {
      if (data.token) postAction(data.token, action || 'open').catch(() => {});
      return openApp(meta?.url || data.url || './');
    }

    // Ação simples: resolve sem abrir o app.
    try {
      const res = await postAction(data.token, action);
      broadcast({ type: 'action', action, result: res });
      await confirm(action, res);
    } catch (err) {
      // Sem rede ou lembrete expirado: abre a tela "Agora" para o usuário decidir lá.
      return openApp(data.url || './');
    }
  })());
});

self.addEventListener('notificationclose', (event) => {
  const data = event.notification.data || {};
  if (data.token) event.waitUntil(postAction(data.token, 'closed').catch(() => {}));
});

// O navegador pode trocar a inscrição de push (expiração/rotação de chaves).
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const { vapidPublicKey } = await fetch(API + '/api/push/public-key').then((r) => r.json());
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidPublicKey) });
    await fetch(API + '/api/push/resubscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldEndpoint: event.oldSubscription?.endpoint, subscription: sub.toJSON() }),
    });
  })());
});

// ---------------------------------------------------------------- helpers
function pickActions(actions, max) {
  if (!max || actions.length <= max) return actions.map(({ action, title }) => ({ action, title }));
  const keep = new Set([...actions].map((a, i) => ({ a, i })).sort((x, y) => (x.a.rank ?? 2) - (y.a.rank ?? 2) || x.i - y.i).slice(0, max).map((x) => x.a));
  return actions.filter((a) => keep.has(a)).map(({ action, title }) => ({ action, title }));
}

async function postAction(token, action) {
  const res = await fetch(API + '/api/notification-action', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, action }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Pequena confirmação silenciosa (também é notificação real do sistema), some sozinha. */
async function confirm(action, res) {
  let title = null, body = '';
  if (action === 'snooze') {
    const t = res?.until ? new Date(res.until) : null;
    title = '⏰ Combinado.';
    body = t ? `Volto a chamar você às ${t.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.` : 'Volto a chamar você daqui a pouco.';
  } else if (action === 'done' && !res?.next) {
    title = '✓ Feito.';
    body = 'Uma coisa a menos na cabeça.';
  } else if ((action === 'now' || action === 'start') && res?.session) {
    title = '🧠 Foco ligado.';
    body = res.session.planned_min ? `Chamo você em ${res.session.planned_min} minutos.` : 'Bom trabalho.';
  } else if (action === 'later15') {
    title = '🌙 Combinado.'; body = 'Volto em 15 minutos.';
  } else if (action === 'pause') {
    title = '☕ Pausa.'; body = 'Respira. Chamo você quando a pausa acabar.';
  }
  if (!title) return;
  await self.registration.showNotification(title, { body, tag: 'confirmacao', silent: true, icon: rel('icons/icon-192.png'), badge: rel('icons/badge-96.png') });
  await new Promise((r) => setTimeout(r, 4000));
  for (const n of await self.registration.getNotifications({ tag: 'confirmacao' })) n.close();
}

async function openApp(url) {
  const target = rel(url);
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const w of wins) {
    if (new URL(w.url).origin === self.location.origin) {
      await w.focus();
      try { await w.navigate(target); } catch { w.postMessage({ type: 'navigate', url }); }
      return;
    }
  }
  return self.clients.openWindow(target);
}

async function broadcast(msg) {
  for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage(msg);
}

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
