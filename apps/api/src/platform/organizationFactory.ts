import type { Tx } from '../db.js';
import { randomToken } from '../lib/crypto.js';
import { slugify } from './helpers.js';

export const TRIAL_DAYS = 30;

async function uniqueSlug(tx: Tx, name: string): Promise<string> {
  const base = slugify(name);
  if (!(await tx.organization.findUnique({ where: { slug: base }, select: { id: true } }))) return base;
  for (;;) {
    const candidate = `${base}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
    if (!(await tx.organization.findUnique({ where: { slug: candidate }, select: { id: true } }))) return candidate;
  }
}

/**
 * Creates organization + default site + OWNER membership (all sites) +
 * 30-day trial subscription. Caller owns the transaction and the audit row.
 */
export async function createOrganizationWithOwner(
  tx: Tx,
  input: { userId: string; name: string; industry?: string; locale?: string; currency?: string; timezone?: string },
) {
  const locale = input.locale ?? 'tr';
  const organization = await tx.organization.create({
    data: {
      name: input.name,
      slug: await uniqueSlug(tx, input.name),
      industry: input.industry ?? 'GENERIC',
      defaultLocale: locale,
      ...(input.currency ? { currency: input.currency } : {}),
      ...(input.timezone ? { timezone: input.timezone } : {}),
    },
  });
  await tx.site.create({ data: { organizationId: organization.id, name: locale === 'tr' ? 'Merkez' : 'Main' } });
  await tx.membership.create({ data: { organizationId: organization.id, userId: input.userId, role: 'OWNER', allSites: true } });
  await tx.organizationSubscription.create({
    data: { organizationId: organization.id, planCode: 'trial', status: 'TRIALING', trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 86_400_000) },
  });
  return organization;
}
