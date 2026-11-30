// Edge Function "api" do Supabase: a mesma API do servidor Node (server/router.js),
// usando o Postgres do projeto. O agendador é chamado a cada minuto pelo pg_cron
// (ver supabase/migrations/*_agendador.sql).
//
// Publicação: copie a pasta server/ para cá (scripts/deploy-supabase.sh faz isso).
import { openPostgres } from './server/db-pg.js';
import { loadKeys } from './server/keys.js';
import { createChannels } from './server/channels/index.js';
import { createSigner } from './server/signer.js';
import { Engine } from './server/engine.js';
import { createRouter } from './server/router.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, x-timezone, x-cron-secret, apikey, x-client-info',
  'Access-Control-Max-Age': '86400',
};

let appPromise: Promise<(req: unknown) => Promise<{ status: number; body: unknown }>> | null = null;

function app() {
  appPromise ??= (async () => {
    const db = openPostgres(Deno.env.get('SUPABASE_DB_URL')!);
    const keys = await loadKeys(db, { PUBLIC_URL: Deno.env.get('PUBLIC_URL') || 'https://vitorltecnologia-arch.github.io/uma-coisa/' });
    const channels = createChannels({ vapid: keys.vapid });
    const signer = createSigner(keys.appSecret);
    const engine = new Engine({ db, channels, signer });
    return createRouter({ db, engine, channels, signer, cronSecret: keys.cronSecret });
  })().catch((e) => { appPromise = null; throw e; });
  return appPromise;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  // A URL pública é /functions/v1/api/...; dentro da função chega como /api/...
  const pathname = url.pathname.replace(/^\/functions\/v1/, '');
  let body = null;
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    try { const t = await req.text(); body = t ? JSON.parse(t) : {}; }
    catch { return json(400, { error: 'JSON inválido.' }); }
  }
  const headers = Object.fromEntries([...req.headers].map(([k, v]) => [k.toLowerCase(), v]));
  try {
    const handle = await app();
    const out = await handle({ method: req.method, pathname, query: url.searchParams, headers, body });
    return json(out.status, out.body);
  } catch (e) {
    console.error(e);
    return json(500, { error: 'Erro interno.' });
  }
});

function json(status: number, obj: unknown) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
