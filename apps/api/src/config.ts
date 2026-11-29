import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4100),
  DATABASE_URL: z.string().min(1),
  /** HS256 signing secret for NoraStock access tokens (>= 32 chars). */
  NORASTOCK_JWT_SECRET: z.string().min(32).default('dev-only-insecure-jwt-secret-change-me-0000'),
  /** 32-byte key (base64) for AES-256-GCM encryption of stored secrets. */
  NORASTOCK_SECRETS_KEY: z.string().min(40).default('ZGV2LW9ubHktaW5zZWN1cmUtc2VjcmV0cy1rZXktMDA='),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  WEB_ORIGIN: z.string().default('http://localhost:5174'),
  PUBLIC_BASE_URL: z.string().default('http://localhost:5174'),
  /** Comma-separated extra CORS origins (e.g. an embedding product). */
  CORS_EXTRA_ORIGINS: z.string().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Allow public self-service sign-up (standalone SaaS). */
  ALLOW_SELF_SIGNUP: z.enum(['true', 'false']).default('true'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(2000),
  /** Optional bearer token protecting /metrics (recommended in production). */
  METRICS_TOKEN: z.string().min(16).optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Never print values — only which keys are invalid.
  const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
  throw new Error(`Invalid NoraStock configuration: ${keys}`);
}

export const config = parsed.data;

if (config.NODE_ENV === 'production') {
  if (config.NORASTOCK_JWT_SECRET.startsWith('dev-only') || config.NORASTOCK_SECRETS_KEY.startsWith('ZGV2LW9ubHkt')) {
    throw new Error('Refusing to start in production with development secrets');
  }
}

export const isTest = config.NODE_ENV === 'test';
