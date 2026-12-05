/**
 * Tenant purge (right to erasure / contract end). DESTRUCTIVE.
 *
 *   tsx scripts/tenant/purgeOrganization.ts <org-slug>                    # dry run: prints row counts, deletes nothing
 *   tsx scripts/tenant/purgeOrganization.ts <org-slug> --confirm <org-slug>   # purge
 *
 * Everything runs in ONE transaction with `SET LOCAL norastock.ledger_purge='on'`
 * (the only sanctioned bypass of the append-only triggers on AuditLog,
 * InventoryTransaction, InventoryCustodyEvent and FreeTextOwnership). Rows are deleted children
 * first. Users are removed only when this organization was their only one
 * (never platform admins). A SYSTEM audit row (organizationId = null, counts
 * only — no personal data) records the purge.
 */
import { pathToFileURL } from 'node:url';
import type { Tx } from '../../src/db.js';

export type PurgeCounts = Record<string, number>;
export type PurgeResult = { organizationId: string; slug: string; dryRun: boolean; counts: PurgeCounts; total: number };

type Step = { name: string; run: (tx: Tx, dryRun: boolean) => Promise<number> };

function steps(organizationId: string, siteIds: string[], userIds: string[]): Step[] {
  const bySite = { siteId: { in: siteIds } };
  const byOrg = { organizationId };
  // Prisma delegates are structurally different per model; keep this table tiny and explicit.
  const step = (name: string, count: (tx: Tx) => Promise<number>, del: (tx: Tx) => Promise<{ count: number }>): Step => ({
    name,
    run: async (tx, dryRun) => (dryRun ? count(tx) : (await del(tx)).count),
  });
  return [
    // KVKK free-text ownership markers (no FK; keyed by siteId). Monotonic except for this purge.
    step('freeTextOwnership', (tx) => tx.freeTextOwnership.count({ where: bySite }), (tx) => tx.freeTextOwnership.deleteMany({ where: bySite })),
    step('countLines', (tx) => tx.inventoryCountLine.count({ where: bySite }), (tx) => tx.inventoryCountLine.deleteMany({ where: bySite })),
    step('countSessions', (tx) => tx.inventoryCountSession.count({ where: bySite }), (tx) => tx.inventoryCountSession.deleteMany({ where: bySite })),
    step('reservations', (tx) => tx.stockReservation.count({ where: bySite }), (tx) => tx.stockReservation.deleteMany({ where: bySite })),
    step('kitLines', (tx) => tx.consumptionKitLine.count({ where: { kit: bySite } }), (tx) => tx.consumptionKitLine.deleteMany({ where: { kit: bySite } })),
    step('custodyEvents', (tx) => tx.inventoryCustodyEvent.count({ where: bySite }), (tx) => tx.inventoryCustodyEvent.deleteMany({ where: bySite })),
    step('custodyRecords', (tx) => tx.inventoryCustodyRecord.count({ where: bySite }), (tx) => tx.inventoryCustodyRecord.deleteMany({ where: bySite })),
    step('movements', (tx) => tx.inventoryTransaction.count({ where: bySite }), (tx) => tx.inventoryTransaction.deleteMany({ where: bySite })),
    step('kits', (tx) => tx.consumptionKit.count({ where: bySite }), (tx) => tx.consumptionKit.deleteMany({ where: bySite })),
    step('purchaseInvoiceItems', (tx) => tx.purchaseInvoiceItem.count({ where: bySite }), (tx) => tx.purchaseInvoiceItem.deleteMany({ where: bySite })),
    step('purchaseInvoices', (tx) => tx.purchaseInvoice.count({ where: bySite }), (tx) => tx.purchaseInvoice.deleteMany({ where: bySite })),
    step('supplierTransactions', (tx) => tx.supplierTransaction.count({ where: bySite }), (tx) => tx.supplierTransaction.deleteMany({ where: bySite })),
    step('batches', (tx) => tx.inventoryBatch.count({ where: bySite }), (tx) => tx.inventoryBatch.deleteMany({ where: bySite })),
    step('suppliers', (tx) => tx.supplier.count({ where: bySite }), (tx) => tx.supplier.deleteMany({ where: bySite })),
    step('items', (tx) => tx.inventoryItem.count({ where: byOrg }), (tx) => tx.inventoryItem.deleteMany({ where: byOrg })),
    step('units', (tx) => tx.inventoryUnit.count({ where: bySite }), (tx) => tx.inventoryUnit.deleteMany({ where: bySite })),
    step('locations', (tx) => tx.inventoryLocation.count({ where: bySite }), (tx) => tx.inventoryLocation.deleteMany({ where: bySite })),
    step('integrationSiteLinks', (tx) => tx.integrationSiteLink.count({ where: bySite }), (tx) => tx.integrationSiteLink.deleteMany({ where: bySite })),
    step('integrationTenantLinks', (tx) => tx.integrationTenantLink.count({ where: byOrg }), (tx) => tx.integrationTenantLink.deleteMany({ where: byOrg })),
    step('integrationLinkCodes', (tx) => tx.integrationLinkCode.count({ where: byOrg }), (tx) => tx.integrationLinkCode.deleteMany({ where: byOrg })),
    step('launchCodes', (tx) => tx.launchCode.count({ where: byOrg }), (tx) => tx.launchCode.deleteMany({ where: byOrg })),
    step('externalIdentities', (tx) => tx.externalIdentity.count({ where: byOrg }), (tx) => tx.externalIdentity.deleteMany({ where: byOrg })),
    step('outboxEvents', (tx) => tx.outboxEvent.count({ where: byOrg }), (tx) => tx.outboxEvent.deleteMany({ where: byOrg })),
    step('inboxEvents', (tx) => tx.inboxEvent.count({ where: byOrg }), (tx) => tx.inboxEvent.deleteMany({ where: byOrg })),
    step('idempotencyRecords', (tx) => tx.idempotencyRecord.count({ where: byOrg }), (tx) => tx.idempotencyRecord.deleteMany({ where: byOrg })),
    step('notifications', (tx) => tx.notification.count({ where: byOrg }), (tx) => tx.notification.deleteMany({ where: byOrg })),
    step('invitations', (tx) => tx.invitation.count({ where: byOrg }), (tx) => tx.invitation.deleteMany({ where: byOrg })),
    step('apiKeys', (tx) => tx.apiKey.count({ where: byOrg }), (tx) => tx.apiKey.deleteMany({ where: byOrg })),
    step('siteAccess', (tx) => tx.siteAccess.count({ where: byOrg }), (tx) => tx.siteAccess.deleteMany({ where: byOrg })),
    step('memberships', (tx) => tx.membership.count({ where: byOrg }), (tx) => tx.membership.deleteMany({ where: byOrg })),
    step('entitlements', (tx) => tx.organizationEntitlement.count({ where: byOrg }), (tx) => tx.organizationEntitlement.deleteMany({ where: byOrg })),
    step('subscriptions', (tx) => tx.organizationSubscription.count({ where: byOrg }), (tx) => tx.organizationSubscription.deleteMany({ where: byOrg })),
    // Users that belonged to no other organization (checked before the memberships were removed).
    step('authSessions', (tx) => tx.authSession.count({ where: { userId: { in: userIds } } }), (tx) => tx.authSession.deleteMany({ where: { userId: { in: userIds } } })),
    step('passwordResetTokens', (tx) => tx.passwordResetToken.count({ where: { userId: { in: userIds } } }), (tx) => tx.passwordResetToken.deleteMany({ where: { userId: { in: userIds } } })),
    step('userNotifications', (tx) => tx.notification.count({ where: { userId: { in: userIds }, organizationId: { not: organizationId } } }), (tx) => tx.notification.deleteMany({ where: { userId: { in: userIds }, organizationId: { not: organizationId } } })),
    step('users', (tx) => tx.user.count({ where: { id: { in: userIds } } }), (tx) => tx.user.deleteMany({ where: { id: { in: userIds } } })),
    // NORASTOCK-012: operational (technical) events and their daily counts carry organization/integration ids and an opaque actor reference.
    step('operationalAuditEvents', (tx) => tx.operationalAuditEvent.count({ where: byOrg }), (tx) => tx.operationalAuditEvent.deleteMany({ where: byOrg })),
    step('operationalAuditRollups', (tx) => tx.operationalAuditRollup.count({ where: byOrg }), (tx) => tx.operationalAuditRollup.deleteMany({ where: byOrg })),
    step('auditLog', (tx) => tx.auditLog.count({ where: byOrg }), (tx) => tx.auditLog.deleteMany({ where: byOrg })),
    step('sites', (tx) => tx.site.count({ where: byOrg }), (tx) => tx.site.deleteMany({ where: byOrg })),
    step('organization', (tx) => tx.organization.count({ where: { id: organizationId } }), (tx) => tx.organization.deleteMany({ where: { id: organizationId } })),
  ];
}

export async function purgeOrganization(opts: { slug: string; confirm?: string | null }): Promise<PurgeResult> {
  const { default: prisma } = await import('../../src/db.js');
  const dryRun = !opts.confirm;
  if (opts.confirm && opts.confirm !== opts.slug) throw new Error('--confirm must repeat the organization slug exactly');

  const org = await prisma.organization.findUnique({ where: { slug: opts.slug } });
  if (!org) throw new Error(`Organization with slug "${opts.slug}" not found`);

  return prisma.$transaction(
    async (tx) => {
      if (!dryRun) await tx.$executeRawUnsafe(`SET LOCAL norastock.ledger_purge = 'on'`);
      const siteIds = (await tx.site.findMany({ where: { organizationId: org.id }, select: { id: true } })).map((s) => s.id);
      const members = await tx.membership.findMany({ where: { organizationId: org.id }, select: { userId: true } });
      const keyUsers = await tx.apiKey.findMany({ where: { organizationId: org.id }, select: { serviceUserId: true } });
      const candidates = [...new Set([...members.map((m) => m.userId), ...keyUsers.map((k) => k.serviceUserId)])];
      const kept = await tx.membership.findMany({
        where: { userId: { in: candidates }, organizationId: { not: org.id } },
        select: { userId: true },
      });
      const keptIds = new Set(kept.map((k) => k.userId));
      const admins = await tx.user.findMany({ where: { id: { in: candidates }, isPlatformAdmin: true }, select: { id: true } });
      for (const a of admins) keptIds.add(a.id);
      const userIds = candidates.filter((id) => !keptIds.has(id));

      const counts: PurgeCounts = {};
      let total = 0;
      for (const s of steps(org.id, siteIds, userIds)) {
        const n = await s.run(tx, dryRun);
        counts[s.name] = n;
        total += n;
      }
      if (!dryRun) {
        await tx.auditLog.create({
          data: {
            organizationId: null,
            actorType: 'SYSTEM',
            action: 'tenant.purged',
            entityType: 'Organization',
            entityId: org.id,
            metadata: { slug: org.slug, counts },
          },
        });
      }
      return { organizationId: org.id, slug: org.slug, dryRun, counts, total };
    },
    { timeout: 600_000, maxWait: 30_000 },
  );
}

function parseArgs(argv: string[]): { slug?: string; confirm?: string } {
  const out: { slug?: string; confirm?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--confirm') out.confirm = argv[++i];
    else if (a.startsWith('--confirm=')) out.confirm = a.slice('--confirm='.length);
    else if (!a.startsWith('--') && !out.slug) out.slug = a;
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.slug) {
    console.error('usage: purgeOrganization.ts <org-slug> [--confirm <org-slug>]   (dry run unless --confirm is given)');
    process.exit(2);
  }
  const result = await purgeOrganization({ slug: args.slug, confirm: args.confirm });
  console.log(`${result.dryRun ? 'DRY RUN (nothing deleted)' : 'PURGED'}: organization ${result.slug} (${result.organizationId})`);
  for (const [k, v] of Object.entries(result.counts)) if (v > 0) console.log(`  ${k.padEnd(24)} ${v}`);
  console.log(`  ${'total rows'.padEnd(24)} ${result.total}`);
  if (result.dryRun) console.log(`Re-run with --confirm ${result.slug} to delete.`);
  const { default: prisma } = await import('../../src/db.js');
  await prisma.$disconnect();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
