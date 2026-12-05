import { describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { parseBootstrapEnv } from '../../../scripts/bootstrap/parseEnv.js';
import { validatePasswordStrength } from '../../../src/auth/password.js';
import { isReservedEmail } from '../../../src/platform/helpers.js';
import { loadConfig } from '../../../src/config.js';

const deps = { isReservedEmail, validatePasswordStrength };
const GOOD = { BOOTSTRAP_ADMIN_EMAIL: 'Ops@Example.com', BOOTSTRAP_ADMIN_PASSWORD: 'Str0ng-Passw0rd-For-Staging!', BOOTSTRAP_ORGANIZATION_NAME: 'Acme Staging' };

describe('production bootstrap input', () => {
  it('requires explicit e-mail and a strong password; never has demo defaults', () => {
    expect(() => parseBootstrapEnv({}, deps)).toThrow(/BOOTSTRAP_ADMIN_EMAIL/);
    expect(() => parseBootstrapEnv({ BOOTSTRAP_ADMIN_EMAIL: 'a@b.co' }, deps)).toThrow(/BOOTSTRAP_ADMIN_PASSWORD is required/);
    expect(() => parseBootstrapEnv({ BOOTSTRAP_ADMIN_EMAIL: 'a@b.co', BOOTSTRAP_ADMIN_PASSWORD: 'short' }, deps)).toThrow(/too weak/);
  });
  it('normalises the e-mail, defaults the name, never echoes the password', () => {
    const r = parseBootstrapEnv(GOOD, deps);
    expect(r).toMatchObject({ email: 'ops@example.com', name: 'Platform Admin', organizationName: 'Acme Staging' });
    try {
      parseBootstrapEnv({ ...GOOD, BOOTSTRAP_ADMIN_PASSWORD: 'weak' }, deps);
    } catch (e) {
      expect((e as Error).message).not.toContain('weak\'');
      expect((e as Error).message).not.toContain('BOOTSTRAP_ADMIN_PASSWORD=weak');
    }
  });
  it('rejects reserved (federated/service) e-mail domains', () => {
    expect(() => parseBootstrapEnv({ ...GOOD, BOOTSTRAP_ADMIN_EMAIL: 'x@y.federated.invalid' }, deps)).toThrow(/reserved/);
  });
});

const PROD = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u:p@db:5432/x',
  NORASTOCK_JWT_SECRET: 'a'.repeat(48),
  NORASTOCK_SECRETS_KEY: 'k'.repeat(44),
  METRICS_TOKEN: 'm'.repeat(24),
  WEB_ORIGIN: 'https://stock.example.com',
  PUBLIC_BASE_URL: 'https://stock.example.com',
  MAIL_PROVIDER: 'smtp',
  SMTP_HOST: 'smtp.mail.test',
  MAIL_FROM: 'NoraStock <no-reply@mail.test>',
};

describe('JWT dual-secret rotation window + proxy config', () => {
  it('production refuses a dev-prefixed or identical previous secret, accepts a distinct strong one', () => {
    expect(() => loadConfig({ ...PROD, NORASTOCK_JWT_SECRET_PREVIOUS: 'dev-only-' + 'x'.repeat(30) })).toThrow(/NORASTOCK_JWT_SECRET_PREVIOUS/);
    expect(() => loadConfig({ ...PROD, NORASTOCK_JWT_SECRET_PREVIOUS: PROD.NORASTOCK_JWT_SECRET })).toThrow(/NORASTOCK_JWT_SECRET_PREVIOUS/);
    expect(loadConfig({ ...PROD, NORASTOCK_JWT_SECRET_PREVIOUS: 'b'.repeat(48) }).NORASTOCK_JWT_SECRET_PREVIOUS).toBe('b'.repeat(48));
    expect(() => loadConfig({ ...PROD, NORASTOCK_JWT_SECRET_PREVIOUS: 'short' })).toThrow(/NORASTOCK_JWT_SECRET_PREVIOUS/);
  });
  it('an empty NORASTOCK_JWT_SECRET_PREVIOUS (compose passes unset variables as empty strings) means "no previous secret"', () => {
    expect(loadConfig({ ...PROD, NORASTOCK_JWT_SECRET_PREVIOUS: '' }).NORASTOCK_JWT_SECRET_PREVIOUS).toBeUndefined();
  });
  it('empty-string variables (compose `${VAR:-}`) are treated as unset, incl. optional SMTP credentials', () => {
    const c = loadConfig({ ...PROD, MAIL_PROVIDER: 'smtp', SMTP_HOST: 'smtp.mail.test', MAIL_FROM: 'NoraStock <no-reply@mail.test>', SMTP_USER: '', SMTP_PASSWORD: '', MAIL_RATE_PER_IP_HOUR: '' });
    expect(c.SMTP_USER).toBeUndefined();
    expect(c.MAIL_RATE_PER_IP_HOUR).toBe(20);
  });
  it('TRUST_PROXY_HOPS defaults to 1 and is bounded', () => {
    expect(loadConfig(PROD).TRUST_PROXY_HOPS).toBe(1);
    expect(loadConfig({ ...PROD, TRUST_PROXY_HOPS: '2' }).TRUST_PROXY_HOPS).toBe(2);
    expect(() => loadConfig({ ...PROD, TRUST_PROXY_HOPS: '9' })).toThrow(/TRUST_PROXY_HOPS/);
  });
  it('verifyAccessToken accepts tokens signed with the previous secret only while it is configured', async () => {
    const OLD = 'old-secret-'.padEnd(40, 'o');
    const NEW = 'new-secret-'.padEnd(40, 'n');
    const sign = (secret: string) =>
      jwt.sign({ sub: 'u1', sid: 's1', typ: 'access', amr: 'pwd' }, secret, { algorithm: 'HS256', expiresIn: 60, issuer: 'norastock', audience: 'norastock-api' });
    const load = async (env: Record<string, string>) => {
      const saved = { ...process.env };
      Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x', ...env });
      delete process.env.NORASTOCK_JWT_SECRET_PREVIOUS;
      if (env.NORASTOCK_JWT_SECRET_PREVIOUS) process.env.NORASTOCK_JWT_SECRET_PREVIOUS = env.NORASTOCK_JWT_SECRET_PREVIOUS;
      const { vi } = await import('vitest');
      vi.resetModules();
      const mod = await import('../../../src/auth/tokens.js');
      process.env = saved;
      return mod;
    };
    const during = await load({ NORASTOCK_JWT_SECRET: NEW, NORASTOCK_JWT_SECRET_PREVIOUS: OLD });
    expect(during.verifyAccessToken(sign(OLD))?.sub).toBe('u1');
    expect(during.verifyAccessToken(sign(NEW))?.sub).toBe('u1');
    expect(during.verifyAccessToken(sign('z'.repeat(40)))).toBeNull();
    // New tokens are always signed with the CURRENT secret.
    const t = during.signAccessToken({ sub: 'u2', sid: 's2', amr: 'pwd' });
    expect(() => jwt.verify(t, NEW)).not.toThrow();
    expect(() => jwt.verify(t, OLD)).toThrow();
    const after = await load({ NORASTOCK_JWT_SECRET: NEW });
    expect(after.verifyAccessToken(sign(OLD))).toBeNull();
    expect(after.verifyAccessToken(sign(NEW))?.sub).toBe('u1');
  });
});

describe('NORASTOCK-012 retention configuration', () => {
  it('production defaults: session cleanup ON (mandatory), operational audit deletion DRY-RUN (never silently on), 24 h grace, reuse on with a 180 s minimum', () => {
    const c = loadConfig(PROD);
    expect(c).toMatchObject({
      SERVICE_SESSION_CLEANUP_MODE: 'on', SERVICE_SESSION_RETENTION_HOURS: 24, OPERATIONAL_AUDIT_RETENTION_MODE: 'dry-run', OPERATIONAL_AUDIT_RETENTION_DAYS: 14,
      SERVICE_SESSION_REUSE: 'on', SERVICE_SESSION_REUSE_MIN_REMAINING_SECONDS: 180, RETENTION_BATCH_SIZE: 1000, RETENTION_MAX_BATCHES_PER_RUN: 20,
    });
  });
  it('development/test default to operational audit retention ON; production needs an explicit approved period to turn deletion on', () => {
    expect(loadConfig({ ...PROD, NODE_ENV: 'development' }).OPERATIONAL_AUDIT_RETENTION_MODE).toBe('on');
    expect(() => loadConfig({ ...PROD, OPERATIONAL_AUDIT_RETENTION_MODE: 'on' })).toThrow(/explicit OPERATIONAL_AUDIT_RETENTION_DAYS/);
    const c = loadConfig({ ...PROD, OPERATIONAL_AUDIT_RETENTION_MODE: 'on', OPERATIONAL_AUDIT_RETENTION_DAYS: '30' });
    expect(c).toMatchObject({ OPERATIONAL_AUDIT_RETENTION_MODE: 'on', OPERATIONAL_AUDIT_RETENTION_DAYS: 30 });
  });
  it('production refuses to start with either cleanup switched off; dry-run is allowed (rollout)', () => {
    expect(() => loadConfig({ ...PROD, SERVICE_SESSION_CLEANUP_MODE: 'off' })).toThrow(/SERVICE_SESSION_CLEANUP_MODE=off/);
    expect(() => loadConfig({ ...PROD, OPERATIONAL_AUDIT_RETENTION_MODE: 'off' })).toThrow(/OPERATIONAL_AUDIT_RETENTION_MODE=off/);
    expect(loadConfig({ ...PROD, SERVICE_SESSION_CLEANUP_MODE: 'dry-run', OPERATIONAL_AUDIT_RETENTION_MODE: 'dry-run' }).SERVICE_SESSION_CLEANUP_MODE).toBe('dry-run');
  });
  it('the three switches are independent: any combination of session cleanup / DELEGATED cleanup / audit retention loads in production', () => {
    for (const s of ['on', 'dry-run']) for (const d of ['on', 'dry-run']) for (const a of ['dry-run']) {
      const c = loadConfig({ ...PROD, SERVICE_SESSION_CLEANUP_MODE: s, DELEGATED_SESSION_CLEANUP_MODE: d, OPERATIONAL_AUDIT_RETENTION_MODE: a });
      expect([c.SERVICE_SESSION_CLEANUP_MODE, c.DELEGATED_SESSION_CLEANUP_MODE, c.OPERATIONAL_AUDIT_RETENTION_MODE]).toEqual([s, d, a]);
    }
    const mixed = loadConfig({ ...PROD, SERVICE_SESSION_CLEANUP_MODE: 'on', OPERATIONAL_AUDIT_RETENTION_MODE: 'on', OPERATIONAL_AUDIT_RETENTION_DAYS: '30' });
    expect(mixed.DELEGATED_SESSION_CLEANUP_MODE).toBe('dry-run'); // enabling the others never enables DELEGATED deletion implicitly
  });
  it('DELEGATED cleanup: production default dry-run (observe only), dev/test on, off refused in production, grace must exceed the token lifetime', () => {
    expect(loadConfig(PROD).DELEGATED_SESSION_CLEANUP_MODE).toBe('dry-run');
    expect(loadConfig({ ...PROD, NODE_ENV: 'development' }).DELEGATED_SESSION_CLEANUP_MODE).toBe('on');
    expect(() => loadConfig({ ...PROD, DELEGATED_SESSION_CLEANUP_MODE: 'off' })).toThrow(/DELEGATED_SESSION_CLEANUP_MODE=off/);
    expect(() => loadConfig({ ...PROD, ACCESS_TOKEN_TTL_SECONDS: '7200', DELEGATED_SESSION_RETENTION_HOURS: '2' })).toThrow(/DELEGATED_SESSION_RETENTION_HOURS/);
  });
  it('retention timeouts are bounded and default to lock_timeout 2 s / statement_timeout 30 s', () => {
    expect(loadConfig(PROD)).toMatchObject({ RETENTION_LOCK_TIMEOUT_MS: 2000, RETENTION_STATEMENT_TIMEOUT_MS: 30_000 });
    expect(() => loadConfig({ ...PROD, RETENTION_LOCK_TIMEOUT_MS: '10' })).toThrow(/RETENTION_LOCK_TIMEOUT_MS/);
    expect(() => loadConfig({ ...PROD, RETENTION_STATEMENT_TIMEOUT_MS: '999999' })).toThrow(/RETENTION_STATEMENT_TIMEOUT_MS/);
  });
  it('the grace must exceed the access-token lifetime and every bound is validated', () => {
    expect(() => loadConfig({ ...PROD, ACCESS_TOKEN_TTL_SECONDS: '7200', SERVICE_SESSION_RETENTION_HOURS: '2' })).toThrow(/SERVICE_SESSION_RETENTION_HOURS/);
    expect(() => loadConfig({ ...PROD, SERVICE_SESSION_RETENTION_HOURS: '0' })).toThrow(/SERVICE_SESSION_RETENTION_HOURS/);
    expect(() => loadConfig({ ...PROD, RETENTION_BATCH_SIZE: '5' })).toThrow(/RETENTION_BATCH_SIZE/);
    expect(() => loadConfig({ ...PROD, OPERATIONAL_AUDIT_RETENTION_DAYS: '0' })).toThrow(/OPERATIONAL_AUDIT_RETENTION_DAYS/);
    expect(() => loadConfig({ ...PROD, SERVICE_SESSION_REUSE_MIN_REMAINING_SECONDS: '5' })).toThrow(/SERVICE_SESSION_REUSE_MIN_REMAINING_SECONDS/);
  });
});
