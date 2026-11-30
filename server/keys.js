// Chaves do sistema (VAPID para Web Push, segredo para assinar tokens, segredo do agendador).
// Ordem: variáveis de ambiente → banco (tabela kv) → geradas na primeira execução e salvas no banco.
// Guardar no banco faz as chaves sobreviverem a atualizações e reinícios do servidor.
import crypto from 'node:crypto';
import webpush from 'web-push';

export async function loadKeys(db, env = {}) {
  let publicKey = env.VAPID_PUBLIC_KEY, privateKey = env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) {
    const existing = await db.kvGet('vapid');
    const vapid = existing ? JSON.parse(existing) : webpush.generateVAPIDKeys();
    const saved = JSON.parse(await db.kvSetIfMissing('vapid', JSON.stringify(vapid)));
    ({ publicKey, privateKey } = saved);
  }
  const random = () => crypto.randomBytes(32).toString('base64url');
  const appSecret = env.APP_SECRET || await db.kvSetIfMissing('app_secret', random());
  const cronSecret = env.CRON_SECRET || await db.kvSetIfMissing('cron_secret', random());
  return {
    appSecret,
    cronSecret,
    vapid: { publicKey, privateKey, subject: env.VAPID_SUBJECT || env.PUBLIC_URL || 'mailto:admin@example.com' },
  };
}
