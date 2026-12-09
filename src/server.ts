import { createApp } from './app.js';
import { config } from './config.js';
import { openDb } from './db.js';
import { EventProcessor } from './webhooks.js';

const db = openDb(config.dbPath);
const processor = new EventProcessor(db);
processor.start(); // also recovers events received before a crash/restart

const app = createApp({ db, webhookSecret: config.webhookSecret, processor });
const server = app.listen(config.port, () => {
  console.log(`wallet service listening on http://localhost:${config.port} (db: ${config.dbPath})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    processor.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
