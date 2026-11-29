import pino from 'pino';
import { config } from './config.js';

/** Structured JSON logger. Redacts credentials; never log patient/subject data. */
export const logger = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  base: { service: process.env.NORASTOCK_PROCESS_NAME ?? 'norastock-api' },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'password', '*.password', '*.token', '*.secret', 'assertion'],
    censor: '[redacted]',
  },
});
