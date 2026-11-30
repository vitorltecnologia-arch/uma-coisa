// Camada de canais de entrega. O agendador produz um payload neutro
// ({title, body, tag, actions, data, ...}) e cada canal sabe entregá-lo.
//
// Hoje: 'webpush' (PWA — Chrome/Edge/Firefox/Android, Safari macOS e iOS 16.4+ instalado).
// Amanhã: adicionar 'fcm' (Android nativo) e 'apns' (iOS nativo) implementando a mesma
// interface `send(device, payload, opts) -> {ok, gone?, retry?, error?}` e registrando aqui.
// A tabela `devices` já guarda o canal de cada dispositivo.
import { WebPushChannel } from './webpush.js';

export function createChannels(config) {
  const channels = new Map();
  channels.set('webpush', new WebPushChannel(config.vapid));
  return {
    get: (name) => channels.get(name),
    publicInfo: () => ({ webpush: { vapidPublicKey: config.vapid.publicKey } }),
  };
}

/** Canal falso para testes: guarda tudo que seria enviado. */
export class MemoryChannel {
  constructor() { this.sent = []; this.fail = null; }
  async send(device, payload, opts) {
    if (this.fail) return this.fail(device, payload);
    this.sent.push({ device, payload, opts });
    return { ok: true };
  }
}
