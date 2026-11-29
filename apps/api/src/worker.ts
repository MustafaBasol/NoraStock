// STUB — background worker (outbox dispatcher, expiry/low-stock scans, pruning).
process.env.NORASTOCK_PROCESS_NAME ??= 'norastock-worker';
const { logger } = await import('./logger.js');
logger.info('NoraStock worker started (no jobs registered yet)');
