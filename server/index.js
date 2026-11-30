// Rodar no computador: node server/index.js
import path from 'node:path';
import { openSqlite } from './db.js';
import { loadKeys } from './keys.js';
import { createChannels } from './channels/index.js';
import { createSigner } from './signer.js';
import { Engine } from './engine.js';
import { createRouter } from './router.js';
import { createServer } from './app.js';

const env = process.env;
const port = Number(env.PORT || 3000);
const db = await openSqlite(env.DB_FILE || path.join(path.resolve(env.DATA_DIR || 'data'), 'app.db'));
const keys = await loadKeys(db, env);
const channels = createChannels({ vapid: keys.vapid });
const signer = createSigner(keys.appSecret);
const engine = new Engine({ db, channels, signer });
const server = createServer(createRouter({ db, engine, channels, signer, cronSecret: keys.cronSecret }));

server.listen(port, env.HOST || '0.0.0.0', () => {
  console.log(`Uma Coisa Por Vez rodando em http://localhost:${port}`);
  engine.start(Number(env.TICK_MS || 30000));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { engine.stop(); server.close(() => process.exit(0)); });
}
