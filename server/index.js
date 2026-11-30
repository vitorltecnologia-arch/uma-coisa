import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createChannels } from './channels/index.js';
import { createSigner } from './signer.js';
import { Engine } from './engine.js';
import { createApp } from './app.js';

const config = loadConfig();
const db = openDb(config.dbFile);
const channels = createChannels(config);
const signer = createSigner(config.appSecret);
const engine = new Engine({ db, channels, signer });
const server = createApp({ db, engine, channels, signer });

server.listen(config.port, config.host, () => {
  console.log(`Uma Coisa Por Vez rodando em http://localhost:${config.port}`);
  engine.start(config.tickMs);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { engine.stop(); server.close(() => process.exit(0)); });
}
