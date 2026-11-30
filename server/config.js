// Configuração: variáveis de ambiente, com geração automática de chaves na 1ª execução.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import webpush from 'web-push';

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, 'keys.json');
  let stored = {};
  if (fs.existsSync(keyFile)) stored = JSON.parse(fs.readFileSync(keyFile, 'utf8'));

  let vapid = env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
    ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY }
    : stored.vapid;
  let appSecret = env.APP_SECRET || stored.appSecret;
  if (!vapid || !appSecret) {
    vapid ||= webpush.generateVAPIDKeys();
    appSecret ||= crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(keyFile, JSON.stringify({ vapid, appSecret }, null, 2), { mode: 0o600 });
    console.log(`[config] chaves VAPID/segredo gerados em ${keyFile} — guarde esse arquivo (trocar as chaves invalida as inscrições).`);
  }

  return {
    port: Number(env.PORT || 3000),
    host: env.HOST || '0.0.0.0',
    dbFile: env.DB_FILE || path.join(dataDir, 'app.db'),
    tickMs: Number(env.TICK_MS || 30000),
    appSecret,
    vapid: { ...vapid, subject: env.VAPID_SUBJECT || 'mailto:admin@example.com' },
  };
}
