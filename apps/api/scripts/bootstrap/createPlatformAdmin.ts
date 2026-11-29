/**
 * Production-safe bootstrap: creates the FIRST platform administrator and (optionally) their organization from
 * explicit environment input. It is NOT the demo seed (prisma/seed.ts refuses NODE_ENV=production) and creates no
 * demo accounts, items or sample data.
 *
 *   BOOTSTRAP_ADMIN_EMAIL=ops@example.com \
 *   BOOTSTRAP_ADMIN_NAME="Platform Admin" \
 *   BOOTSTRAP_ADMIN_PASSWORD='<>=12 chars, strong>' \
 *   BOOTSTRAP_ORGANIZATION_NAME="Acme Staging"   # optional; omit for a platform-admin-only account
 *   tsx scripts/bootstrap/createPlatformAdmin.ts
 *
 * Idempotent: if the user already exists nothing is overwritten (password is never reset here) and the script exits 0.
 * The operator-provided address is marked verified (REQUIRE_VERIFIED_EMAIL would otherwise stop the first admin from inviting).
 * The password is read from the environment only, never printed or logged.
 */
import prisma from '../../src/db.js';
import { hashPassword, validatePasswordStrength } from '../../src/auth/password.js';
import { writeAuditLogInTx } from '../../src/audit/auditLog.js';
import { createOrganizationWithOwner } from '../../src/platform/organizationFactory.js';
import { isReservedEmail } from '../../src/platform/helpers.js';
import { parseBootstrapEnv } from './parseEnv.js';

const input = parseBootstrapEnv(process.env, { isReservedEmail, validatePasswordStrength });

const existing = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true, isPlatformAdmin: true } });
if (existing) {
  console.log(`bootstrap: user ${input.email} already exists (platformAdmin=${existing.isPlatformAdmin}); nothing changed.`);
  await prisma.$disconnect();
  process.exit(0);
}

const passwordHash = await hashPassword(input.password);
await prisma.$transaction(async (tx) => {
  const user = await tx.user.create({
    data: { email: input.email, name: input.name, passwordHash, isPlatformAdmin: true, locale: input.locale, lastLoginAt: null, emailVerifiedAt: new Date() },
  });
  let organizationId: string | null = null;
  if (input.organizationName) {
    const org = await createOrganizationWithOwner(tx, { userId: user.id, name: input.organizationName, locale: input.locale });
    organizationId = org.id;
  }
  await writeAuditLogInTx(tx, {
    actorUserId: user.id,
    organizationId,
    action: 'bootstrap.platform_admin_created',
    entityType: 'User',
    entityId: user.id,
    metadata: { organizationId, via: 'scripts/bootstrap/createPlatformAdmin' },
  });
});
console.log(`bootstrap: created platform admin ${input.email}${input.organizationName ? ` and organization "${input.organizationName}"` : ''}.`);
await prisma.$disconnect();
