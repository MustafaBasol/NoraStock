import { randomUUID } from 'node:crypto';
import type { StockRole } from '@prisma/client';
import prisma from '../../src/db.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { sha256, randomToken } from '../../src/lib/crypto.js';

export async function createOrganization(opts: { name?: string; planCode?: string; features?: Record<string, boolean>; status?: 'ACTIVE' | 'SUSPENDED' | 'CLOSED' } = {}) {
  const name = opts.name ?? `Org ${randomUUID().slice(0, 8)}`;
  const org = await prisma.organization.create({
    data: { name, slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 6)}`, status: opts.status ?? 'ACTIVE' },
  });
  await prisma.organizationSubscription.create({ data: { organizationId: org.id, planCode: opts.planCode ?? 'enterprise', status: 'ACTIVE' } });
  for (const [featureKey, enabled] of Object.entries(opts.features ?? {})) {
    await prisma.organizationEntitlement.create({ data: { organizationId: org.id, featureKey, enabled, source: 'MANUAL' } });
  }
  return org;
}

export async function createSite(organizationId: string, name = `Site ${randomUUID().slice(0, 6)}`) {
  return prisma.site.create({ data: { organizationId, name } });
}

/**
 * Creates a user + ACTIVE membership. For OWNER/ORG_ADMIN (or allSites) the
 * role applies to all sites; otherwise pass `sites` with per-site roles.
 */
export async function createMember(
  organizationId: string,
  opts: { role: StockRole; allSites?: boolean; sites?: Array<{ siteId: string; role?: StockRole }>; name?: string },
) {
  const user = await prisma.user.create({
    data: { email: `u-${randomUUID()}@test.norastock.invalid`, name: opts.name ?? `User ${opts.role}`, passwordHash: null },
  });
  const membership = await prisma.membership.create({
    data: { organizationId, userId: user.id, role: opts.role, allSites: opts.allSites ?? false },
  });
  for (const s of opts.sites ?? []) {
    await prisma.siteAccess.create({
      data: { membershipId: membership.id, organizationId, siteId: s.siteId, userId: user.id, role: s.role ?? opts.role },
    });
  }
  const token = await createSessionToken(user.id);
  return { user, membership, token };
}

export async function createSessionToken(userId: string, kind: 'PASSWORD' | 'FEDERATED' = 'PASSWORD'): Promise<string> {
  const session = await prisma.authSession.create({
    data: { userId, kind, refreshTokenHash: sha256(randomToken()), expiresAt: new Date(Date.now() + 86_400_000) },
  });
  return signAccessToken({ sub: userId, sid: session.id, amr: kind === 'FEDERATED' ? 'fed' : 'pwd' });
}

/** One org, one site, and a member per requested role at that site. */
export async function createTenantWithRoles(roles: StockRole[], orgOpts: Parameters<typeof createOrganization>[0] = {}) {
  const org = await createOrganization(orgOpts);
  const site = await createSite(org.id);
  const members = {} as Record<StockRole, Awaited<ReturnType<typeof createMember>>>;
  for (const role of roles) {
    members[role] =
      role === 'OWNER' || role === 'ORG_ADMIN'
        ? await createMember(org.id, { role })
        : await createMember(org.id, { role, sites: [{ siteId: site.id }] });
  }
  return { org, site, members };
}
