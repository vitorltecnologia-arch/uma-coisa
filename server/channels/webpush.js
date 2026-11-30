// Canal Web Push (RFC 8030 + VAPID RFC 8292, payload criptografado RFC 8291).
import webpush from 'web-push';

export class WebPushChannel {
  constructor(vapid) {
    this.vapid = vapid;
    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  }

  /**
   * @param device linha da tabela devices
   * @param payload objeto JSON (lido pelo service worker)
   * @param opts {ttlSeconds, urgency: 'very-low'|'low'|'normal'|'high', topic}
   */
  async send(device, payload, opts = {}) {
    const res = await this.#send(device, payload, opts);
    // Alguns serviços (ex.: Apple) são mais rígidos com o "topic": se recusarem, reenvia sem ele.
    if (!res.ok && opts.topic && /topic/i.test(res.error || '')) return this.#send(device, payload, { ...opts, topic: null });
    return res;
  }

  async #send(device, payload, opts) {
    const subscription = { endpoint: device.endpoint, keys: JSON.parse(device.keys) };
    try {
      const res = await webpush.sendNotification(subscription, JSON.stringify(payload), {
        TTL: opts.ttlSeconds ?? 3600,
        urgency: opts.urgency || 'normal',
        // 'topic' faz o serviço de push substituir mensagens antigas ainda não entregues
        // (ex.: aparelho offline) — evita acumular lembretes velhos.
        ...(opts.topic ? { topic: opts.topic } : {}),
        timeout: 10000,
      });
      return { ok: res.statusCode >= 200 && res.statusCode < 300 };
    } catch (err) {
      const code = err.statusCode;
      if (code === 404 || code === 410) return { ok: false, gone: true, error: `inscrição expirada (${code})` };
      if (code === 429 || (code >= 500 && code < 600) || !code) return { ok: false, retry: true, error: err.message };
      return { ok: false, error: `${code}: ${err.body || err.message}` };
    }
  }
}
