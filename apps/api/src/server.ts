import { createApp } from './app.js';
import { config } from './config.js';
import prisma from './db.js';
import { logger } from './logger.js';
import { getMailProvider } from './platform/mail.js';
import { runStartupFence, startRuntimeCheck } from './recovery/fence.js';

// Fail fast on an unusable mail configuration.
getMailProvider();

// Restore fence: refuse to listen when the database is not the one the independent boot ledger describes (restored / foreign / ledger missing).
await runStartupFence('norastock-api');

// F2: a live API re-checks the database against the ledger on the heartbeat interval; on a mismatch it closes itself (503 RECOVERY_FENCE_ACTIVE).
startRuntimeCheck('norastock-api');

const app = createApp();
const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'NoraStock API listening'));

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
