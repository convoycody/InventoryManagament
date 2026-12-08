import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { startBillingLoop } from './workers/billingOutbox.js';
import { startProjectSyncLoop } from './workers/projectSync.js';

const app = await buildApp();
await migrate((m) => app.log.info(m));
await app.listen({ port: config.port, host: config.host });

if (config.runWorkers) {
  const log = (m: string) => app.log.info(m);
  startProjectSyncLoop(config.projectSyncIntervalMs, log);
  startBillingLoop(log);
}
