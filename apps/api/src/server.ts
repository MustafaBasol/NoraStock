import { createApp } from './app.js';
import { config } from './config.js';
import prisma from './db.js';
import { logger } from './logger.js';
import { getMailProvider } from './platform/mail.js';

// Fail fast on an unusable mail configuration.
getMailProvider();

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
