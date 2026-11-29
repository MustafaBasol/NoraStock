import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  /** REQUIRED (no default): an unset NODE_ENV must never silently select development secrets. */
  NODE_ENV: z.enum(['development', 'test', 'production']),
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
  /** Outbound webhook egress (SSRF) policy. Plain http is a non-production convenience only. */
  OUTBOUND_WEBHOOK_ALLOW_HTTP: z.enum(['true', 'false']).default('false'),
  /** Comma-separated extra destination ports besides 443 (https). */
  OUTBOUND_WEBHOOK_ALLOWED_PORTS: z.string().default(''),
  OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  OUTBOUND_WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(10_000),
  /** Resolve webhook hostnames when a platform admin registers a URL (delivery-time checks stay authoritative). */
  OUTBOUND_WEBHOOK_REGISTRATION_DNS_CHECK: z.enum(['true', 'false']).default('true'),
});

const DEV_JWT_PREFIX = 'dev-only';
const DEV_SECRETS_KEY_PREFIX = 'ZGV2LW9ubHkt';

/** Parse + cross-validate the environment. Throws without ever printing values. Exported for tests. */
export function loadConfig(env: NodeJS.ProcessEnv) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Never print values — only which keys are invalid.
    const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid NoraStock configuration: ${keys}`);
  }
  const c = parsed.data;
  for (const p of c.OUTBOUND_WEBHOOK_ALLOWED_PORTS.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) throw new Error('Invalid NoraStock configuration: OUTBOUND_WEBHOOK_ALLOWED_PORTS');
  }
  if (c.OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS > c.OUTBOUND_WEBHOOK_TIMEOUT_MS) throw new Error('Invalid NoraStock configuration: OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS');
  // The development secrets are only ever acceptable in an explicit development/test environment.
  if (c.NODE_ENV === 'production') {
    if (c.NORASTOCK_JWT_SECRET.startsWith(DEV_JWT_PREFIX) || c.NORASTOCK_SECRETS_KEY.startsWith(DEV_SECRETS_KEY_PREFIX)) {
      throw new Error('Refusing to start in production with development secrets');
    }
    if (c.OUTBOUND_WEBHOOK_ALLOW_HTTP === 'true') throw new Error('Refusing to start in production with OUTBOUND_WEBHOOK_ALLOW_HTTP=true');
    if (!c.METRICS_TOKEN) throw new Error('Refusing to start in production without METRICS_TOKEN');
    for (const key of ['WEB_ORIGIN', 'PUBLIC_BASE_URL'] as const) {
      let host = '';
      let protocol = '';
      try {
        const u = new URL(c[key]);
        host = u.hostname;
        protocol = u.protocol;
      } catch {
        throw new Error(`Invalid NoraStock configuration: ${key}`);
      }
      if (['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(host) || protocol !== 'https:') {
        throw new Error(`Refusing to start in production with a non-public or non-https ${key}`);
      }
    }
  }
  return c;
}

export const config = loadConfig(process.env);

export const isTest = config.NODE_ENV === 'test';
