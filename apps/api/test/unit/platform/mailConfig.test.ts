import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/logger.js', () => ({ logger: { error: () => undefined, info: () => undefined, warn: () => undefined } }));

import { loadConfig } from '../../../src/config.js';
import { createMailProvider, LogMailProvider, MemoryMailProvider } from '../../../src/platform/mailProviders.js';

const PROD = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u:p@db:5432/x',
  NORASTOCK_JWT_SECRET: 'a'.repeat(48),
  NORASTOCK_SECRETS_KEY: 'k'.repeat(44),
  METRICS_TOKEN: 'm'.repeat(24),
  WEB_ORIGIN: 'https://stock.example.com',
  PUBLIC_BASE_URL: 'https://stock.example.com',
  MAIL_PROVIDER: 'smtp',
  MAIL_FROM: 'NoraStock <no-reply@mail.stock.example.com>',
  SMTP_HOST: 'smtp.provider.test',
};

describe('mail configuration', () => {
  it('defaults: memory in test, log in development', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/x' };
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).MAIL_PROVIDER).toBe('memory');
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).MAIL_PROVIDER).toBe('log');
  });

  it('security-review-2 defaults: verified inviter e-mail required in production only, trust proxy 1 hop, reset timing floor', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/x' };
    expect(loadConfig({ ...PROD, SMTP_USER: 'apikey', SMTP_PASSWORD: 'secret-pass' }).REQUIRE_VERIFIED_EMAIL).toBe('true');
    expect(loadConfig({ ...PROD, SMTP_USER: 'apikey', SMTP_PASSWORD: 'secret-pass', REQUIRE_VERIFIED_EMAIL: 'false' }).REQUIRE_VERIFIED_EMAIL).toBe('false');
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).REQUIRE_VERIFIED_EMAIL).toBe('false');
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).REQUIRE_VERIFIED_EMAIL).toBe('false');
    const c = loadConfig({ ...base, NODE_ENV: 'development' });
    expect(c.TRUST_PROXY_HOPS).toBe(1);
    expect(c.INVITATION_RATE_PER_ORG_HOUR).toBe(50);
    expect(c.INVITATION_RATE_PER_INVITER_HOUR).toBe(20);
    expect(c.PASSWORD_RESET_MIN_RESPONSE_MS).toBe(400);
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).PASSWORD_RESET_MIN_RESPONSE_MS).toBe(0);
    expect(loadConfig({ ...base, NODE_ENV: 'development', TRUST_PROXY_HOPS: '2' }).TRUST_PROXY_HOPS).toBe(2);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', TRUST_PROXY_HOPS: '9' })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it('production accepts a complete smtp configuration', () => {
    const c = loadConfig({ ...PROD, SMTP_USER: 'apikey', SMTP_PASSWORD: 'secret-pass' });
    expect(c.MAIL_PROVIDER).toBe('smtp');
    expect(c.SMTP_SECURE).toBe('false'); // STARTTLS enforced by the provider
  });

  it('production refuses log, memory and an unset provider', () => {
    for (const p of ['log', 'memory']) expect(() => loadConfig({ ...PROD, MAIL_PROVIDER: p })).toThrow(/MAIL_PROVIDER=smtp/);
    const { MAIL_PROVIDER: _p, ...unset } = PROD;
    void _p;
    expect(() => loadConfig(unset)).toThrow(/MAIL_PROVIDER=smtp/);
  });

  it('production refuses insecure SMTP, a placeholder sender and a missing host', () => {
    expect(() => loadConfig({ ...PROD, SMTP_ALLOW_INSECURE: 'true' })).toThrow(/SMTP_ALLOW_INSECURE/);
    expect(() => loadConfig({ ...PROD, MAIL_FROM: 'NoraStock <no-reply@norastock.invalid>' })).toThrow(/MAIL_FROM/);
    expect(() => loadConfig({ ...PROD, MAIL_FROM: 'no-reply@localhost' })).toThrow(/MAIL_FROM/);
    const { SMTP_HOST: _h, ...noHost } = PROD;
    void _h;
    expect(() => loadConfig(noHost)).toThrow(/SMTP_HOST/);
  });

  it('SMTP user and password must be set together; errors never echo the password', () => {
    expect(() => loadConfig({ ...PROD, SMTP_USER: 'u' })).toThrow(/SMTP_USER and SMTP_PASSWORD/);
    try {
      loadConfig({ ...PROD, SMTP_PASSWORD: 'super-secret-value' });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('super-secret-value');
    }
  });
});

describe('providers cannot be constructed in production', () => {
  it('the log provider refuses to construct when NODE_ENV=production (secret-bearing URLs are never logged)', () => {
    expect(() => new LogMailProvider('production')).toThrow(/production/);
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // even if a caller passes a wrong NODE_ENV argument, the process environment still blocks it
      expect(() => new LogMailProvider('development')).toThrow(/production/);
      expect(() => new MemoryMailProvider('test')).not.toThrow(); // memory has no log path; guarded by createMailProvider
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('createMailProvider only allows smtp (and never insecure smtp) in production', () => {
    expect(() => createMailProvider({ provider: 'log', nodeEnv: 'production' })).toThrow(/smtp/);
    expect(() => createMailProvider({ provider: 'memory', nodeEnv: 'production' })).toThrow(/smtp/);
    expect(() =>
      createMailProvider({ provider: 'smtp', nodeEnv: 'production', smtp: { host: 'h', port: 587, secure: false, allowInsecure: true } }),
    ).toThrow(/Insecure/);
    expect(createMailProvider({ provider: 'memory', nodeEnv: 'test' })).toBeInstanceOf(MemoryMailProvider);
  });
});
