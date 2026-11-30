/**
 * Production-safe demo tenant provisioning for a NoraMedi demo clinic. See docs/operations/demo-tenant.md.
 *
 *   tsx scripts/tenant/provisionDemoTenant.ts \
 *     --integration-issuer <issuer of the registered NORAMEDI integration client> \
 *     --noramedi-organization-id <NoraMedi demo organization id> \
 *     --noramedi-site-id <NoraMedi demo clinic/site id> \
 *     --operator "<who is running this>" \
 *     [--public-key-file <PEM public key> --kid <key id>] \
 *     [--confirm]            # without it: dry run, prints the plan, writes NOTHING
 *
 * DATABASE_URL selects the database. Creates no user with a password, mints/prints no secret, touches no other organization.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import prisma from '../../src/db.js';
import { apply, DemoTenantRefusedError, plan, type DemoTenantOptions } from './lib/demoTenant.js';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'integration-issuer': { type: 'string' },
      'noramedi-organization-id': { type: 'string' },
      'noramedi-site-id': { type: 'string' },
      operator: { type: 'string' },
      'public-key-file': { type: 'string' },
      kid: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const opts: DemoTenantOptions = {
    integrationIssuer: values['integration-issuer'] ?? '',
    noramediOrganizationId: values['noramedi-organization-id'] ?? '',
    noramediSiteId: values['noramedi-site-id'] ?? '',
    operator: values.operator ?? '',
    ...(values['public-key-file'] ? { publicKeyPem: readFileSync(values['public-key-file'], 'utf8') } : {}),
    ...(values.kid ? { kid: values.kid } : {}),
  };
  const p = await plan(opts);
  console.log(`demo tenant plan (${values.confirm ? 'APPLY' : 'DRY RUN'}): ${p.status}`);
  console.log(`  slug: ${p.slug}\n  integration client: ${p.clientId}`);
  for (const a of p.actions) console.log(`  - ${a.kind}: ${a.detail}`);
  for (const w of p.warnings) console.log(`  WARNING: ${w}`);
  if (!values.confirm) {
    console.log('Dry run only: nothing was written. Re-run with --confirm to apply.');
    return;
  }
  const s = await apply(opts);
  console.log(s.changed ? 'APPLIED.' : 'No changes (already provisioned).');
  console.log(JSON.stringify(s, null, 2));
}

try {
  await main();
} catch (err) {
  if (err instanceof DemoTenantRefusedError || (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
    console.error(`REFUSED: ${(err as Error).message}`);
    process.exitCode = 1;
  } else {
    console.error(err);
    process.exitCode = 2;
  }
} finally {
  await prisma.$disconnect();
}
