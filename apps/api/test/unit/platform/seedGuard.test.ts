import { describe, expect, it } from 'vitest';
import { assertSeedAllowed } from '../../../prisma/seedGuard.js';

const LOCAL = 'postgresql://u:p@127.0.0.1:5432/norastock_dev';

describe('demo seed guard', () => {
  it('refuses production regardless of anything else', () => {
    expect(() => assertSeedAllowed({ NODE_ENV: 'production', DATABASE_URL: LOCAL })).toThrow(/production/);
    expect(() => assertSeedAllowed({ NODE_ENV: 'production', DATABASE_URL: LOCAL, ALLOW_DEMO_SEED_NON_LOCAL: 'true', DEMO_PASSWORD: 'x' })).toThrow(/production/);
  });
  it('refuses an unset or unknown NODE_ENV', () => {
    expect(() => assertSeedAllowed({ DATABASE_URL: LOCAL })).toThrow(/explicitly/);
    expect(() => assertSeedAllowed({ NODE_ENV: 'staging', DATABASE_URL: LOCAL })).toThrow(/explicitly/);
  });
  it('allows a local development / test database', () => {
    expect(() => assertSeedAllowed({ NODE_ENV: 'development', DATABASE_URL: LOCAL })).not.toThrow();
    expect(() => assertSeedAllowed({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@postgres:5432/x' })).not.toThrow();
  });
  it('refuses a remote database unless explicitly allowed AND a non-default password is provided', () => {
    const remote = 'postgresql://u:p@db.internal.example.com:5432/x';
    expect(() => assertSeedAllowed({ NODE_ENV: 'development', DATABASE_URL: remote })).toThrow(/non-local/);
    expect(() => assertSeedAllowed({ NODE_ENV: 'development', DATABASE_URL: remote, ALLOW_DEMO_SEED_NON_LOCAL: 'true' })).toThrow(/DEMO_PASSWORD/);
    expect(() => assertSeedAllowed({ NODE_ENV: 'development', DATABASE_URL: remote, ALLOW_DEMO_SEED_NON_LOCAL: 'true', DEMO_PASSWORD: 'Long-unique-demo-pw-1' })).not.toThrow();
  });
  it('refuses a missing DATABASE_URL', () => {
    expect(() => assertSeedAllowed({ NODE_ENV: 'development' })).toThrow(/DATABASE_URL/);
  });
});
