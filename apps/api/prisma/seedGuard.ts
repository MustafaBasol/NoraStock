/**
 * Demo-seed safety. The seed creates well-known demo accounts with a shared password, so it must
 * never run against production or against a database that is not obviously local/disposable.
 * There is deliberately NO production bootstrap mode here: the first production account is created
 * by self-service sign-up (or by the operator promoting it to platform admin in SQL, see
 * docs/operations/deployment.md).
 */
export class SeedRefusedError extends Error {}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db']);

export function assertSeedAllowed(env: NodeJS.ProcessEnv): void {
  if (env.NODE_ENV === 'production') throw new SeedRefusedError('Refusing to seed demo data when NODE_ENV=production.');
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
    throw new SeedRefusedError('Refusing to seed demo data unless NODE_ENV is explicitly "development" or "test".');
  }
  let host = '';
  try {
    host = new URL(env.DATABASE_URL ?? '').hostname.toLowerCase();
  } catch {
    throw new SeedRefusedError('Refusing to seed demo data: DATABASE_URL is missing or invalid.');
  }
  const local = LOCAL_HOSTS.has(host);
  if (!local && env.ALLOW_DEMO_SEED_NON_LOCAL !== 'true') {
    throw new SeedRefusedError('Refusing to seed demo data into a non-local database (set ALLOW_DEMO_SEED_NON_LOCAL=true for a staging database).');
  }
  if (!local && !env.DEMO_PASSWORD) {
    throw new SeedRefusedError('Refusing to seed a non-local database with the built-in default demo password: set DEMO_PASSWORD.');
  }
}
