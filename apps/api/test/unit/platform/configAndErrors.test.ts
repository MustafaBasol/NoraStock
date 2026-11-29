import { describe, expect, it, vi } from 'vitest';

const logged: unknown[][] = [];
vi.mock('../../../src/logger.js', () => ({ logger: { error: (...a: unknown[]) => logged.push(a), info: () => undefined, warn: () => undefined } }));

import { loadConfig } from '../../../src/config.js';
import { errorHandler } from '../../../src/http/errors.js';
import { apiKeyScopeAllows } from '../../../src/auth/authenticate.js';

const PROD_OK = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u:p@db:5432/x',
  NORASTOCK_JWT_SECRET: 'a'.repeat(48),
  NORASTOCK_SECRETS_KEY: 'k'.repeat(44),
  METRICS_TOKEN: 'm'.repeat(24),
  WEB_ORIGIN: 'https://stock.example.com',
  PUBLIC_BASE_URL: 'https://stock.example.com',
  MAIL_PROVIDER: 'smtp',
  MAIL_FROM: 'NoraStock <no-reply@mail.stock.example.com>',
  SMTP_HOST: 'smtp.mail.stock.example.com',
};

describe('config (L3, L4)', () => {
  it('NODE_ENV is required: an unset value never silently selects development secrets', () => {
    const { NODE_ENV: _omit, ...rest } = PROD_OK;
    void _omit;
    expect(() => loadConfig(rest)).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ ...rest, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });

  it('development and test accept the built-in development secrets', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/x' };
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).NORASTOCK_JWT_SECRET).toMatch(/^dev-only/);
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).NODE_ENV).toBe('test');
  });

  it('production accepts a complete public configuration', () => {
    expect(loadConfig(PROD_OK).NODE_ENV).toBe('production');
  });

  it('production refuses development secrets, a missing METRICS_TOKEN and localhost / non-https origins', () => {
    const { METRICS_TOKEN: _m, ...noMetrics } = PROD_OK;
    void _m;
    expect(() => loadConfig(noMetrics)).toThrow(/METRICS_TOKEN/);
    expect(() => loadConfig({ ...PROD_OK, NORASTOCK_JWT_SECRET: 'dev-only-insecure-jwt-secret-change-me-0000' })).toThrow(/development secrets/);
    expect(() => loadConfig({ ...PROD_OK, NORASTOCK_SECRETS_KEY: 'ZGV2LW9ubHktaW5zZWN1cmUtc2VjcmV0cy1rZXktMDA=' })).toThrow(/development secrets/);
    expect(() => loadConfig({ ...PROD_OK, WEB_ORIGIN: 'http://localhost:5174' })).toThrow(/WEB_ORIGIN/);
    expect(() => loadConfig({ ...PROD_OK, PUBLIC_BASE_URL: 'http://localhost:5174' })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => loadConfig({ ...PROD_OK, PUBLIC_BASE_URL: 'http://stock.example.com' })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => loadConfig({ ...PROD_OK, WEB_ORIGIN: 'https://127.0.0.1' })).toThrow(/WEB_ORIGIN/);
  });

  it('error messages never contain configuration values', () => {
    try {
      loadConfig({ ...PROD_OK, WEB_ORIGIN: 'http://localhost:5174', NORASTOCK_JWT_SECRET: 'x' });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('localhost');
    }
  });
});

describe('errorHandler (L12): Prisma errors never log the raw message', () => {
  it('logs name/code only for PrismaClient* errors, keeps the message for ordinary errors', () => {
    const res = { headersSent: false, status: () => res, json: () => res } as never;
    class PrismaClientKnownRequestError extends Error {
      code = 'P2025';
    }
    logged.length = 0;
    errorHandler(new PrismaClientKnownRequestError('Invalid `prisma.user.findUnique()` where: { email: "victim@example.com" }'), { path: '/x' } as never, res, () => undefined);
    errorHandler(new Error('plain failure'), { path: '/y' } as never, res, () => undefined);
    expect(JSON.stringify(logged[0])).not.toContain('victim@example.com');
    expect((logged[0]![0] as { err: Record<string, unknown> }).err).toEqual({ name: 'PrismaClientKnownRequestError', code: 'P2025' });
    expect((logged[1]![0] as { err: { message?: string } }).err.message).toBe('plain failure');
  });
});

describe('API key scopes (M9)', () => {
  it('[] and write keep full permissions; read-only allows GET/HEAD only', () => {
    expect(apiKeyScopeAllows([], 'POST')).toBe(true);
    expect(apiKeyScopeAllows(['write'], 'DELETE')).toBe(true);
    expect(apiKeyScopeAllows(['read', 'write'], 'PATCH')).toBe(true);
    expect(apiKeyScopeAllows(['read'], 'GET')).toBe(true);
    expect(apiKeyScopeAllows(['read'], 'head')).toBe(true);
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) expect(apiKeyScopeAllows(['read'], m)).toBe(false);
  });
});

describe('outbound webhook egress config', () => {
  it('production refuses plain-http egress; ports and timeouts are validated', () => {
    expect(() => loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_ALLOW_HTTP: 'true' })).toThrow(/OUTBOUND_WEBHOOK_ALLOW_HTTP/);
    expect(() => loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E: 'true' })).toThrow(/OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E/);
    expect(loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_ALLOWED_PORTS: '8443, 9443' }).OUTBOUND_WEBHOOK_ALLOWED_PORTS).toBe('8443, 9443');
    expect(() => loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_ALLOWED_PORTS: '0' })).toThrow(/OUTBOUND_WEBHOOK_ALLOWED_PORTS/);
    expect(() => loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_ALLOWED_PORTS: '70000' })).toThrow(/OUTBOUND_WEBHOOK_ALLOWED_PORTS/);
    expect(() => loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_ALLOWED_PORTS: 'abc' })).toThrow(/OUTBOUND_WEBHOOK_ALLOWED_PORTS/);
    expect(() => loadConfig({ ...PROD_OK, OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS: '20000' })).toThrow(/CONNECT_TIMEOUT/);
    expect(loadConfig({ DATABASE_URL: 'postgresql://u:p@localhost:5432/x', NODE_ENV: 'development', OUTBOUND_WEBHOOK_ALLOW_HTTP: 'true' }).OUTBOUND_WEBHOOK_ALLOW_HTTP).toBe('true');
  });
});
