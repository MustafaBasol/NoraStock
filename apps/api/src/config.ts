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
  /** Verify-only previous JWT secret for a zero-downtime rotation window (never used to sign). Remove after >= ACCESS_TOKEN_TTL_SECONDS. */
  NORASTOCK_JWT_SECRET_PREVIOUS: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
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
  /**
   * LOCAL END-TO-END TESTING ONLY (a webhook receiver on 127.0.0.1 with a random port, e.g. the NoraMedi adapter E2E).
   * Opens loopback ONLY (127.0.0.0/8, ::1 - never RFC 1918, link-local/metadata or any other private range) on any port.
   * Honoured only when NODE_ENV is development or test; production refuses to start with it set to true.
   */
  OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E: z.enum(['true', 'false']).default('false'),
  /** Comma-separated extra destination ports besides 443 (https). */
  OUTBOUND_WEBHOOK_ALLOWED_PORTS: z.string().default(''),
  OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  OUTBOUND_WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(10_000),
  /** Resolve webhook hostnames when a platform admin registers a URL (delivery-time checks stay authoritative). */
  OUTBOUND_WEBHOOK_REGISTRATION_DNS_CHECK: z.enum(['true', 'false']).default('true'),
  /**
   * Outbound e-mail provider. Unset: `log` in development, `memory` in test, and a startup
   * REFUSAL in production (`smtp` is the only production provider).
   */
  MAIL_PROVIDER: z.enum(['smtp', 'memory', 'log']).optional(),
  /** RFC 5322 From, e.g. `NoraStock <no-reply@mail.example.com>`. Required in production. */
  MAIL_FROM: z.string().min(3).max(200).default('NoraStock <no-reply@norastock.invalid>'),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  /** true = implicit TLS (port 465); false = STARTTLS is REQUIRED (port 587). */
  SMTP_SECURE: z.enum(['true', 'false']).default('false'),
  /** Local development ONLY (plaintext SMTP, e.g. Mailpit). Refused in production. */
  SMTP_ALLOW_INSECURE: z.enum(['true', 'false']).default('false'),
  SMTP_USER: z.string().min(1).optional(),
  /** Secret. Never logged, never echoed in config errors. */
  SMTP_PASSWORD: z.string().min(1).optional(),
  /** Max security e-mails (reset / verification / invitation) per recipient address per hour. */
  MAIL_RATE_PER_RECIPIENT_HOUR: z.coerce.number().int().min(1).max(1000).default(5),
  /** Max verification-resend / reset requests per client IP per hour. */
  MAIL_RATE_PER_IP_HOUR: z.coerce.number().int().min(1).max(10_000).default(20),
  MAIL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  /** SENT / DEAD outbox rows (and their recipient address) are deleted after this many days. */
  MAIL_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /**
   * Creating invitations requires the inviter's e-mail to be verified (native sessions; federated/delegated sessions are verified
   * by the integration's assertion). Unset: `true` in production, `false` in development/test.
   */
  REQUIRE_VERIFIED_EMAIL: z.enum(['true', 'false']).optional(),
  /** Max invitation e-mails per organization per hour (abuse: the From domain is ours, the content is partly caller-controlled). */
  INVITATION_RATE_PER_ORG_HOUR: z.coerce.number().int().min(1).max(10_000).default(50),
  /** Max invitation e-mails per inviting user per hour. */
  INVITATION_RATE_PER_INVITER_HOUR: z.coerce.number().int().min(1).max(10_000).default(20),
  /**
   * Number of reverse-proxy hops in front of the API (express `trust proxy`). 1 = exactly one trusted proxy (default);
   * 0 = no proxy (use the socket address; X-Forwarded-For is ignored). Set it to the real hop count, never higher.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  /**
   * Per-client-IP budget (per minute) of REJECTED (401) calls on the unauthenticated /api/integration/v1 token / launch /
   * provision / events endpoints; beyond it the IP is answered 429 until the window ends. Successful calls never count.
   */
  INTEGRATION_RATE_PER_IP_MINUTE: z.coerce.number().int().min(1).max(100_000).default(60),
  /**
   * Minimum response time (ms) of POST /auth/password-reset/request, so existing and unknown addresses are indistinguishable by
   * timing. Unset: 400 in production/development, 0 in test.
   */
  PASSWORD_RESET_MIN_RESPONSE_MS: z.coerce.number().int().min(0).max(5_000).optional(),
  /**
   * NORASTOCK-012 service-session lifecycle. Expired SERVICE AuthSession rows (integration background work) are deleted by the
   * worker in bounded batches. `off` = never delete, `dry-run` = count + record the run but delete nothing, `on` = delete.
   * Only kind = SERVICE rows bound to an integration and a tenant link are ever eligible; user sessions are never touched.
   */
  SERVICE_SESSION_CLEANUP_MODE: z.enum(['on', 'dry-run', 'off']).default('on'),
  /** An expired SERVICE session is kept this long after `expiresAt` (diagnostics) before it becomes eligible. Must exceed the access-token lifetime. */
  SERVICE_SESSION_RETENTION_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /**
   * Expired DELEGATED (server-side human token exchange) sessions. Same predicate shape and safety as SERVICE cleanup (never refreshable, no
   * refresh-token tombstones, the exchange itself is in the append-only AuditLog) but a separate switch: they carry a human user id, ip and
   * user agent, so production starts in `dry-run` (count + record only) until the owner approves deletion; `on` elsewhere. `off` is refused in production.
   */
  DELEGATED_SESSION_CLEANUP_MODE: z.enum(['on', 'dry-run', 'off']).optional(),
  /** An expired DELEGATED session is kept this long after `expiresAt` before it becomes eligible. Must exceed the access-token lifetime. */
  DELEGATED_SESSION_RETENTION_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /** Rows deleted per transaction (bounded transaction size, short row locks). */
  RETENTION_BATCH_SIZE: z.coerce.number().int().min(50).max(10_000).default(1000),
  /** Upper bound of batches one run may execute (the rest waits for the next run: a backlog never starves the worker). */
  RETENTION_MAX_BATCHES_PER_RUN: z.coerce.number().int().min(1).max(1000).default(20),
  /** Per-batch PostgreSQL lock_timeout (a batch that cannot get a lock in time rolls back and the run is recorded FAILED; the next run retries). */
  RETENTION_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(2000),
  /** Per-batch PostgreSQL statement_timeout (bounds one batch; the interactive transaction timeout is this + 10 s). */
  RETENTION_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(200).max(300_000).default(30_000),
  /** Interval between retention runs of the worker. */
  RETENTION_INTERVAL_MS: z.coerce.number().int().min(10_000).max(86_400_000).default(300_000),
  /** A RUNNING retention run older than this is considered interrupted (crashed worker) and may be taken over. */
  RETENTION_LEASE_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  /**
   * Secure reuse of a live SERVICE session by a later token exchange with IDENTICAL grants (same service identity, link, sites, scopes,
   * actor reference and signing key). The session's expiry is never extended; revocation and every per-request check still apply.
   */
  SERVICE_SESSION_REUSE: z.enum(['on', 'off']).default('on'),
  /** A session is reused only while at least this many seconds of its lifetime remain (so the caller never receives an almost-dead token). */
  SERVICE_SESSION_REUSE_MIN_REMAINING_SECONDS: z.coerce.number().int().min(30).max(600).default(180),
  /**
   * Retention of OPERATIONAL audit events (high-frequency technical events such as "service session established"). They are NOT
   * protected evidence: business, security, authorization, migration and cutover audit lives in the append-only AuditLog and is
   * never deleted by this job. Older events are folded into OperationalAuditRollup (daily counts, no actor data) and deleted.
   * The period is a product-owner / legal decision; this is the configurable default.
   */
  OPERATIONAL_AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).optional(),
  /**
   * off = never delete, dry-run = count + record the run only, on = fold into the rollup and delete (IRREVERSIBLE).
   * Unset: `on` in development/test, `dry-run` in production (audit deletion is never silently activated there). `off` is refused in production.
   * `on` in production additionally requires OPERATIONAL_AUDIT_RETENTION_DAYS to be set explicitly (the approved retention period).
   */
  OPERATIONAL_AUDIT_RETENTION_MODE: z.enum(['on', 'dry-run', 'off']).optional(),
  /** Retention of the daily rollup rows (counts only; no personal data). */
  OPERATIONAL_AUDIT_ROLLUP_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(730),
  /**
   * Restore-time authorization fence (docs/operations/restore-fence.md). `enforce` = api/worker refuse to start when the database is
   * not the one the independent boot ledger describes (restored / foreign / ledger missing with data); a recovery acknowledgement
   * switches the process into read-only PENDING_VERIFICATION until the restore is verified. Unset: `enforce` in production, `off` elsewhere.
   */
  RECOVERY_FENCE_MODE: z.enum(['enforce', 'off']).optional(),
  /** The independent boot ledger (JSON). MUST live on a volume that is NOT part of the database being restored. */
  RECOVERY_STATE_FILE: z.string().min(1).max(500).default('/var/lib/norastock-state/boot-ledger.json'),
  /** Worker heartbeat: how often the ledger watermark is refreshed (a revocation younger than this may be missing from the ledger after a crash). */
  RECOVERY_HEARTBEAT_SECONDS: z.coerce.number().int().min(5).max(3600).default(15),
  /**
   * S2: production refuses RECOVERY_FENCE_MODE=off, and a heartbeat interval above 60 s (a wider window of revocations missing from the ledger), unless this is set
   * to exactly the acknowledgement string below. It is a deliberate, greppable decision to run without restore protection, never a default.
   */
  RECOVERY_FENCE_ALLOW_OFF: z.string().max(100).optional(),
  /** Build identity reported by /healthz and /readyz (set by the image: release tag or git SHA). */
  BUILD_VERSION: z.string().max(64).default('dev'),
});

export const RECOVERY_FENCE_ALLOW_OFF_ACK = 'I_UNDERSTAND_THIS_DISABLES_RESTORE_PROTECTION';
const DEV_JWT_PREFIX = 'dev-only';
const DEV_SECRETS_KEY_PREFIX = 'ZGV2LW9ubHkt';

/** Parse + cross-validate the environment. Throws without ever printing values. Exported for tests. */
export function loadConfig(env: NodeJS.ProcessEnv) {
  // Container orchestrators (docker compose `${VAR:-}`, Kubernetes) pass unset variables as empty strings: treat '' as unset.
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (!parsed.success) {
    // Never print values — only which keys are invalid.
    const keys = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid NoraStock configuration: ${keys}`);
  }
  const mailProviderSet = parsed.data.MAIL_PROVIDER !== undefined;
  const c = {
    ...parsed.data,
    REQUIRE_VERIFIED_EMAIL: (parsed.data.REQUIRE_VERIFIED_EMAIL ?? (parsed.data.NODE_ENV === 'production' ? 'true' : 'false')) as 'true' | 'false',
    PASSWORD_RESET_MIN_RESPONSE_MS: parsed.data.PASSWORD_RESET_MIN_RESPONSE_MS ?? (parsed.data.NODE_ENV === 'test' ? 0 : 400),
    MAIL_PROVIDER: (parsed.data.MAIL_PROVIDER ?? (parsed.data.NODE_ENV === 'test' ? 'memory' : 'log')) as 'smtp' | 'memory' | 'log',
    OPERATIONAL_AUDIT_RETENTION_MODE: (parsed.data.OPERATIONAL_AUDIT_RETENTION_MODE ?? (parsed.data.NODE_ENV === 'production' ? 'dry-run' : 'on')) as 'on' | 'dry-run' | 'off',
    DELEGATED_SESSION_CLEANUP_MODE: (parsed.data.DELEGATED_SESSION_CLEANUP_MODE ?? (parsed.data.NODE_ENV === 'production' ? 'dry-run' : 'on')) as 'on' | 'dry-run' | 'off',
    RECOVERY_FENCE_MODE: (parsed.data.RECOVERY_FENCE_MODE ?? (parsed.data.NODE_ENV === 'production' ? 'enforce' : 'off')) as 'enforce' | 'off',
    /** Technical default (not an approved legal period): 14 days. */
    OPERATIONAL_AUDIT_RETENTION_DAYS: parsed.data.OPERATIONAL_AUDIT_RETENTION_DAYS ?? 14,
  };
  if (c.MAIL_PROVIDER === 'smtp') {
    if (!c.SMTP_HOST) throw new Error('Invalid NoraStock configuration: SMTP_HOST (required for MAIL_PROVIDER=smtp)');
    if (!!c.SMTP_USER !== !!c.SMTP_PASSWORD) throw new Error('Invalid NoraStock configuration: SMTP_USER and SMTP_PASSWORD must be set together');
  }
  for (const p of c.OUTBOUND_WEBHOOK_ALLOWED_PORTS.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) throw new Error('Invalid NoraStock configuration: OUTBOUND_WEBHOOK_ALLOWED_PORTS');
  }
  if (c.OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS > c.OUTBOUND_WEBHOOK_TIMEOUT_MS) throw new Error('Invalid NoraStock configuration: OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS');
  // NORASTOCK-012: an expired session must never be deletable while an access token for it could still be presented.
  if (c.SERVICE_SESSION_RETENTION_HOURS * 3600 <= c.ACCESS_TOKEN_TTL_SECONDS) throw new Error('Invalid NoraStock configuration: SERVICE_SESSION_RETENTION_HOURS (must exceed ACCESS_TOKEN_TTL_SECONDS)');
  if (c.DELEGATED_SESSION_RETENTION_HOURS * 3600 <= c.ACCESS_TOKEN_TTL_SECONDS) throw new Error('Invalid NoraStock configuration: DELEGATED_SESSION_RETENTION_HOURS (must exceed ACCESS_TOKEN_TTL_SECONDS)');
  // The development secrets are only ever acceptable in an explicit development/test environment.
  if (c.NODE_ENV === 'production') {
    if (c.SERVICE_SESSION_CLEANUP_MODE === 'off') throw new Error('Refusing to start in production with SERVICE_SESSION_CLEANUP_MODE=off (unbounded session growth)');
    if (c.OPERATIONAL_AUDIT_RETENTION_MODE === 'on' && parsed.data.OPERATIONAL_AUDIT_RETENTION_DAYS === undefined) {
      throw new Error('Refusing to start in production with OPERATIONAL_AUDIT_RETENTION_MODE=on without an explicit OPERATIONAL_AUDIT_RETENTION_DAYS (the approved retention period)');
    }
    if (c.RECOVERY_FENCE_ALLOW_OFF !== RECOVERY_FENCE_ALLOW_OFF_ACK) {
      if (c.RECOVERY_FENCE_MODE === 'off') throw new Error(`Refusing to start in production with RECOVERY_FENCE_MODE=off (no restore protection); to accept that explicitly set RECOVERY_FENCE_ALLOW_OFF=${RECOVERY_FENCE_ALLOW_OFF_ACK}`);
      if (c.RECOVERY_HEARTBEAT_SECONDS > 60) throw new Error(`Refusing to start in production with RECOVERY_HEARTBEAT_SECONDS>60 (a wide window of revocations missing from the restore ledger); to accept that explicitly set RECOVERY_FENCE_ALLOW_OFF=${RECOVERY_FENCE_ALLOW_OFF_ACK}`);
    }
    if (c.DELEGATED_SESSION_CLEANUP_MODE === 'off') throw new Error('Refusing to start in production with DELEGATED_SESSION_CLEANUP_MODE=off (use dry-run to observe without deleting)');
    if (c.OPERATIONAL_AUDIT_RETENTION_MODE === 'off') throw new Error('Refusing to start in production with OPERATIONAL_AUDIT_RETENTION_MODE=off (unbounded operational audit growth)');
    if (c.NORASTOCK_JWT_SECRET.startsWith(DEV_JWT_PREFIX) || c.NORASTOCK_SECRETS_KEY.startsWith(DEV_SECRETS_KEY_PREFIX)) {
      throw new Error('Refusing to start in production with development secrets');
    }
    if (c.NORASTOCK_JWT_SECRET_PREVIOUS !== undefined && (c.NORASTOCK_JWT_SECRET_PREVIOUS.startsWith(DEV_JWT_PREFIX) || c.NORASTOCK_JWT_SECRET_PREVIOUS === c.NORASTOCK_JWT_SECRET)) {
      throw new Error('Invalid NoraStock configuration: NORASTOCK_JWT_SECRET_PREVIOUS');
    }
    if (c.OUTBOUND_WEBHOOK_ALLOW_HTTP === 'true') throw new Error('Refusing to start in production with OUTBOUND_WEBHOOK_ALLOW_HTTP=true');
    if (c.OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E === 'true') throw new Error('Refusing to start in production with OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E=true');
    if (!mailProviderSet || c.MAIL_PROVIDER !== 'smtp') {
      throw new Error('Refusing to start in production without MAIL_PROVIDER=smtp (log/memory providers are development-only)');
    }
    if (c.SMTP_ALLOW_INSECURE === 'true') throw new Error('Refusing to start in production with SMTP_ALLOW_INSECURE=true');
    if (/@(norastock\.invalid|localhost|example\.(com|org|net))\b/i.test(c.MAIL_FROM) || !/@[^>\s]+\.[^>\s]+/.test(c.MAIL_FROM)) {
      throw new Error('Refusing to start in production without a real MAIL_FROM address');
    }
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
