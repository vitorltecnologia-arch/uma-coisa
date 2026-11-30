// Tokens assinados embutidos em cada notificação. Permitem que o service worker
// execute ações ("CONCLUÍDO", "ADIAR 15 MIN") sem abrir o app e sem guardar
// credenciais — o token só vale para aquela notificação/ocorrência.
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

export function createSigner(secret) {
  const sign = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
  return {
    sign(obj, ttlSeconds = 60 * 60 * 24 * 3) {
      const body = Buffer.from(JSON.stringify({ ...obj, exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url');
      return `${body}.${sign(body)}`;
    },
    verify(token) {
      if (typeof token !== 'string' || !token.includes('.')) return null;
      const [body, mac] = token.split('.');
      const expected = sign(body);
      if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
      const obj = JSON.parse(Buffer.from(body, 'base64url').toString());
      if (obj.exp < Date.now() / 1000) return null;
      return obj;
    },
  };
}

export function hashSecret(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}
