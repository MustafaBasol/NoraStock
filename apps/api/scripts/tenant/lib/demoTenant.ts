/**
 * Demo tenant provisioning (production-safe). Library part; the CLI is scripts/tenant/provisionDemoTenant.ts.
 *
 * What it guarantees:
 *  - exactly ONE organization + ONE site for a given (integration client, NoraMedi organization id, NoraMedi site id);
 *  - the organization/site/link are created by the SAME service code the integration uses (provisionTenant), so the
 *    link/entitlement/audit rules of POST /integration/v1/provision apply unchanged;
 *  - the tenant is recognisable as a demo tenant by TWO independent markers that are both checked before anything is
 *    touched again: a deterministic slug `demo-nm-<hash>` and an append-only audit row `demo_tenant.provisioned`
 *    (an organization admin can edit `settings`, so the settings flag is informational only);
 *  - synthetic inventory only, written as the integration's NON-LOGIN service user (no password, no membership);
 *  - no password user is ever created, no secret is minted or printed, no other organization is read or written.
 *
 * `plan()` never writes. `apply()` writes nothing when the plan says `noop`.
 */
import { createHash } from 'node:crypto';
import type { IntegrationClient, Prisma } from '@prisma/client';
import prisma, { type Tx } from '../../../src/db.js';
import { writeAuditLogInTx } from '../../../src/audit/auditLog.js';
import { INTEGRATION_PLAN_CODE, provisionTenant } from '../../../src/integration/provisioning.js';
import { ensureServiceUser } from '../../../src/integration/serviceIdentity.js';
import { validatePublicKeyPem } from '../../../src/platform/helpers.js';

export const DEMO_SLUG_PREFIX = 'demo-nm-';
export const DEMO_ORG_NAME = '[DEMO] NoraMedi Demo Clinic (synthetic data)';
export const DEMO_SITE_NAME = 'Demo Clinic (synthetic)';
export const DEMO_MARKER_VERSION = 1;
export const AUDIT_PROVISIONED = 'demo_tenant.provisioned';
export const AUDIT_DATA_SEEDED = 'demo_tenant.data_seeded';
export const AUDIT_KEY_REGISTERED = 'demo_tenant.integration_key_registered';
const VIA = 'scripts/tenant/provisionDemoTenant';

export class DemoTenantRefusedError extends Error {}

export type DemoTenantOptions = {
  integrationIssuer: string;
  noramediOrganizationId: string;
  noramediSiteId: string;
  operator: string;
  /** Optional: register this PEM public key for the integration client (stored exactly like the platform route stores it). */
  publicKeyPem?: string;
  kid?: string;
};

export type PlanAction = { kind: string; detail: string };
export type Plan = {
  status: 'noop' | 'changes';
  slug: string;
  clientId: string;
  organizationId: string | null;
  siteId: string | null;
  actions: PlanAction[];
  warnings: string[];
};
export type Summary = {
  organizationId: string;
  siteId: string;
  slug: string;
  integrationClientId: string;
  externalOrganizationId: string;
  externalSiteId: string;
  tenantLinkId: string;
  serviceAccessEnabled: boolean;
  items: number;
  changed: boolean;
};

export function demoSlug(clientId: string, noramediOrganizationId: string): string {
  return `${DEMO_SLUG_PREFIX}${createHash('sha256').update(`${clientId}|${noramediOrganizationId}`).digest('hex').slice(0, 12)}`;
}

export function validateOptions(o: DemoTenantOptions): void {
  const idRe = /^[A-Za-z0-9._:-]{1,128}$/;
  if (!/^[A-Za-z0-9._@:+ -]{3,120}$/.test(o.operator)) throw new DemoTenantRefusedError('--operator must be 3-120 characters of [A-Za-z0-9._@:+ -] (who is running this)');
  if (!idRe.test(o.noramediOrganizationId)) throw new DemoTenantRefusedError('--noramedi-organization-id is missing or malformed');
  if (!idRe.test(o.noramediSiteId)) throw new DemoTenantRefusedError('--noramedi-site-id is missing or malformed');
  if (!o.integrationIssuer || o.integrationIssuer.length < 3) throw new DemoTenantRefusedError('--integration-issuer is required');
  if (!!o.publicKeyPem !== !!o.kid) throw new DemoTenantRefusedError('--public-key-file and --kid must be given together');
  if (o.kid && !/^[A-Za-z0-9._:-]{1,128}$/.test(o.kid)) throw new DemoTenantRefusedError('--kid is malformed');
}

type Resolved = {
  client: IntegrationClient;
  slug: string;
  link: { id: string; organizationId: string; status: string; serviceAccessEnabled: boolean } | null;
  org: { id: string; slug: string; name: string; status: string } | null;
  /** The link exists but was left half-done by an interrupted run of THIS script (see isUnfinishedDemoProvision). */
  unfinished: boolean;
  siteId: string | null;
  itemCount: number;
  dataSeeded: boolean;
  keyState: 'none-requested' | 'present' | 'missing' | 'conflict';
  activeKeys: number;
};

async function hasAudit(organizationId: string, action: string): Promise<boolean> {
  return (await prisma.auditLog.count({ where: { organizationId, action, entityType: 'Organization', entityId: organizationId } })) > 0;
}

/** Interrupted between provisionTenant() and the marking transaction: only the integration's own provisioning row exists. */
async function isUnfinishedDemoProvision(org: { id: string; name: string }): Promise<boolean> {
  if (org.name !== DEMO_ORG_NAME) return false;
  const [members, items, audits] = await Promise.all([
    prisma.membership.count({ where: { organizationId: org.id } }),
    prisma.inventoryItem.count({ where: { organizationId: org.id } }),
    prisma.auditLog.findMany({ where: { organizationId: org.id }, select: { action: true } }),
  ]);
  return members === 0 && items === 0 && audits.length === 1 && audits[0]!.action === 'integration.tenant.provisioned';
}

async function resolve(o: DemoTenantOptions): Promise<Resolved> {
  validateOptions(o);
  const client = await prisma.integrationClient.findUnique({ where: { issuer: o.integrationIssuer } });
  if (!client) throw new DemoTenantRefusedError('No integration client with that issuer. Register it first (platform admin: POST /platform/integrations); this script never creates clients or secrets.');
  if (client.kind !== 'NORAMEDI') throw new DemoTenantRefusedError('The integration client is not of kind NORAMEDI.');
  if (client.status !== 'ACTIVE') throw new DemoTenantRefusedError('The integration client is not ACTIVE.');
  const slug = demoSlug(client.id, o.noramediOrganizationId);

  const link = await prisma.integrationTenantLink.findUnique({
    where: { integrationId_externalOrganizationId: { integrationId: client.id, externalOrganizationId: o.noramediOrganizationId } },
  });
  const slugOwner = await prisma.organization.findUnique({ where: { slug }, select: { id: true, slug: true, name: true, status: true } });
  let org = null as Resolved['org'];
  let unfinished = false;

  if (link) {
    org = await prisma.organization.findUnique({ where: { id: link.organizationId }, select: { id: true, slug: true, name: true, status: true } });
    if (!org) throw new DemoTenantRefusedError('Link points at a missing organization.');
    const marked = org.slug === slug && (await hasAudit(org.id, AUDIT_PROVISIONED));
    if (!marked) {
      unfinished = await isUnfinishedDemoProvision(org);
      if (!unfinished) {
        throw new DemoTenantRefusedError(
          `This NoraMedi organization id is already linked to organization ${org.id} (slug "${org.slug}"), which is NOT a demo tenant created by this script. Refusing to touch it.`,
        );
      }
      if (slugOwner && slugOwner.id !== org.id) throw new DemoTenantRefusedError(`Slug "${slug}" is taken by another organization.`);
    }
    if (org.status === 'CLOSED') throw new DemoTenantRefusedError('The demo organization is CLOSED.');
  } else if (slugOwner) {
    throw new DemoTenantRefusedError(`Slug "${slug}" already exists (organization ${slugOwner.id}) but is not linked to this NoraMedi organization id. Refusing.`);
  }

  // The external site id may only ever map to this tenant's link.
  const siteLink = await prisma.integrationSiteLink.findUnique({
    where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: o.noramediSiteId } },
    include: { site: { select: { id: true, organizationId: true } } },
  });
  if (siteLink && (!link || siteLink.tenantLinkId !== link.id)) throw new DemoTenantRefusedError('--noramedi-site-id is already linked to a different tenant. Refusing.');

  let siteId: string | null = siteLink?.siteId ?? null;
  if (org && !siteId) {
    const sites = await prisma.site.count({ where: { organizationId: org.id } });
    if (sites > 0) throw new DemoTenantRefusedError('The demo organization has sites, but none is linked to --noramedi-site-id. Refusing to add or adopt.');
  }
  if (org) {
    const sites = await prisma.site.count({ where: { organizationId: org.id } });
    if (sites > 1) throw new DemoTenantRefusedError('The demo organization has more than one site. Refusing.');
  }

  const itemCount = org ? await prisma.inventoryItem.count({ where: { organizationId: org.id } }) : 0;
  const dataSeeded = org && !unfinished ? await hasAudit(org.id, AUDIT_DATA_SEEDED) : false;
  if (itemCount > 0 && !dataSeeded) throw new DemoTenantRefusedError('The demo organization has inventory items that this script did not seed. Refusing.');

  let keyState: Resolved['keyState'] = 'none-requested';
  if (o.publicKeyPem) {
    const check = validatePublicKeyPem(o.publicKeyPem);
    if (!check.ok) throw new DemoTenantRefusedError(`Public key rejected: ${check.reason}`);
    const existing = await prisma.integrationKey.findUnique({ where: { integrationId_kid: { integrationId: client.id, kid: o.kid! } } });
    keyState = !existing ? 'missing' : existing.publicKeyPem === check.spkiPem && existing.status === 'ACTIVE' ? 'present' : 'conflict';
    if (keyState === 'conflict') throw new DemoTenantRefusedError(`Key id "${o.kid}" already exists with a different key or is retired. Refusing (use a new --kid).`);
  }
  const activeKeys = await prisma.integrationKey.count({ where: { integrationId: client.id, status: 'ACTIVE' } });
  return { client, slug, link, org, unfinished, siteId, itemCount, dataSeeded, keyState, activeKeys };
}

export async function plan(o: DemoTenantOptions): Promise<Plan> {
  const r = await resolve(o);
  const actions: PlanAction[] = [];
  const warnings: string[] = [];
  if (r.keyState === 'missing') actions.push({ kind: 'register-key', detail: `register public key kid=${o.kid} for the integration client` });
  if (!r.link) actions.push({ kind: 'provision-tenant', detail: `create organization + site and link them to NoraMedi org ${o.noramediOrganizationId} / site ${o.noramediSiteId} (service access enabled)` });
  if (!r.link || r.unfinished) actions.push({ kind: 'mark-demo', detail: `set slug ${r.slug}, demo marker in settings, audit ${AUDIT_PROVISIONED}` });
  if (!r.dataSeeded) actions.push({ kind: 'seed-synthetic-data', detail: `${SYNTHETIC_ITEMS.length} synthetic items, units, 1 location, 1 supplier, opening balances` });
  if (r.keyState === 'none-requested' && r.activeKeys === 0) warnings.push('The integration client has no ACTIVE key: NoraMedi cannot authenticate until a key is registered (platform admin, or pass --public-key-file/--kid).');
  return { status: actions.length ? 'changes' : 'noop', slug: r.slug, clientId: r.client.id, organizationId: r.org?.id ?? null, siteId: r.siteId, actions, warnings };
}

// ── synthetic data (deterministic content, clearly synthetic) ────────────────
type SyntheticItem = {
  name: string;
  category: string;
  tracking: 'QUANTITY' | 'LOT';
  purchaseUnit: 'box' | 'pack' | 'piece';
  factor: number;
  min: number;
  max: number;
  /** Opening balance in BASE units. */
  opening: number;
  unitCost: number;
  /** LOT items: lot number + days until expiry (anchored at apply time). */
  lot?: { no: string; expiryInDays: number };
};
export const SYNTHETIC_ITEMS: readonly SyntheticItem[] = [
  { name: 'DEMO Synthetic Exam Gloves M', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'box', factor: 100, min: 200, max: 1000, opening: 600, unitCost: 1.8 },
  { name: 'DEMO Synthetic Face Masks', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'box', factor: 50, min: 100, max: 500, opening: 250, unitCost: 1.3 },
  { name: 'DEMO Synthetic Syringes 5 ml', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'box', factor: 100, min: 100, max: 400, opening: 60, unitCost: 0.92 },
  { name: 'DEMO Synthetic Saliva Ejectors', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'pack', factor: 100, min: 200, max: 800, opening: 120, unitCost: 0.55 },
  { name: 'DEMO Synthetic Anesthetic Cartridges', category: 'medication', tracking: 'LOT', purchaseUnit: 'box', factor: 50, min: 50, max: 300, opening: 150, unitCost: 8.2, lot: { no: 'DEMO-LOT-A1', expiryInDays: 300 } },
  { name: 'DEMO Synthetic Composite A2', category: 'material', tracking: 'LOT', purchaseUnit: 'piece', factor: 1, min: 3, max: 20, opening: 8, unitCost: 890, lot: { no: 'DEMO-LOT-B1', expiryInDays: 20 } },
  { name: 'DEMO Synthetic Bonding Agent', category: 'material', tracking: 'LOT', purchaseUnit: 'piece', factor: 1, min: 2, max: 12, opening: 5, unitCost: 1250, lot: { no: 'DEMO-LOT-C1', expiryInDays: 150 } },
  { name: 'DEMO Synthetic Endodontic File Set', category: 'instrument', tracking: 'QUANTITY', purchaseUnit: 'piece', factor: 1, min: 5, max: 30, opening: 3, unitCost: 640 },
];
const UNITS = {
  piece: { name: 'DEMO Piece', abbreviation: 'dpc' },
  box: { name: 'DEMO Box', abbreviation: 'dbx' },
  pack: { name: 'DEMO Pack', abbreviation: 'dpk' },
} as const;

/** EAN-13 in the GS1 "internal use" range 299... : can never collide with a real product, clearly synthetic. */
function syntheticGtin(n: number): string {
  const body = `299${String(n).padStart(9, '0')}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

async function seedSynthetic(tx: Tx, organizationId: string, siteId: string, actorUserId: string): Promise<number> {
  const now = Date.now();
  const unitIds = new Map<string, string>();
  for (const [k, u] of Object.entries(UNITS)) {
    unitIds.set(k, (await tx.inventoryUnit.create({ data: { siteId, name: u.name, abbreviation: u.abbreviation, allowsFractionalQuantity: false } })).id);
  }
  const name = 'DEMO Main Store';
  const location = await tx.inventoryLocation.create({ data: { siteId, name, normalizedName: name.toLowerCase(), isDefault: true } });
  const supplier = await tx.supplier.create({
    data: { siteId, name: 'DEMO Synthetic Supplier', contactName: 'Synthetic Contact', email: 'demo-supplier@example.invalid', paymentTermDays: 30, notes: 'Synthetic demo data - not a real supplier.' },
  });
  let n = 0;
  for (const s of SYNTHETIC_ITEMS) {
    n += 1;
    const base = unitIds.get('piece')!;
    const purchase = unitIds.get(s.purchaseUnit)!;
    const item = await tx.inventoryItem.create({
      data: {
        siteId, organizationId, name: s.name, category: s.category, unit: 'piece', currentStock: 0, minimumStock: s.min, maximumStock: s.max,
        gtin: syntheticGtin(n), notes: 'Synthetic demo data.', purchaseUnitId: purchase, consumptionUnitId: base, conversionFactor: s.factor, trackingType: s.tracking,
      },
    });
    let batchId: string | null = null;
    if (s.lot) {
      batchId = (await tx.inventoryBatch.create({
        data: { siteId, itemId: item.id, lotNo: s.lot.no, expiryDate: new Date(now + s.lot.expiryInDays * 86_400_000), quantity: s.opening, receivedQuantity: s.opening, unitCost: s.unitCost, supplierId: supplier.id },
      })).id;
    }
    await tx.inventoryTransaction.create({
      data: {
        siteId, itemId: item.id, type: 'in', quantity: s.opening, quantityInBaseUnit: s.opening, unitCost: s.unitCost, reason: 'opening_balance',
        performedById: actorUserId, unitId: base, batchId, locationId: location.id, notes: 'Synthetic opening balance (demo tenant)',
      },
    });
    await tx.inventoryItem.update({ where: { id: item.id }, data: { currentStock: s.opening, unitCost: s.unitCost } });
  }
  return n;
}

export async function apply(o: DemoTenantOptions): Promise<Summary> {
  const p = await plan(o); // refusals happen here, before any write
  const r = await resolve(o);
  const client = r.client;
  const base = { actorType: 'SYSTEM' as const, integrationId: client.id };
  const meta = (extra: Record<string, unknown>): Prisma.InputJsonValue => ({ operator: o.operator, via: VIA, ...extra }) as Prisma.InputJsonValue;
  const changed = p.status === 'changes';

  if (r.keyState === 'missing') {
    const check = validatePublicKeyPem(o.publicKeyPem!);
    if (check.ok) {
      await prisma.$transaction(async (tx) => {
        const k = await tx.integrationKey.create({ data: { integrationId: client.id, kid: o.kid!, publicKeyPem: check.spkiPem } });
        await writeAuditLogInTx(tx, { ...base, action: AUDIT_KEY_REGISTERED, entityType: 'IntegrationKey', entityId: k.id, metadata: meta({ kid: k.kid, type: check.type }) });
      });
    }
  }

  let linkId = r.link?.id ?? null;
  let organizationId = r.org?.id ?? null;
  if (!r.link) {
    const res = await provisionTenant(client, {
      externalOrganizationId: o.noramediOrganizationId,
      organizationName: DEMO_ORG_NAME,
      industry: 'DENTAL',
      defaultLocale: 'en',
      currency: 'TRY',
      timezone: 'Europe/Istanbul',
      sites: [{ externalSiteId: o.noramediSiteId, name: DEMO_SITE_NAME }],
    });
    organizationId = res.organizationId;
    linkId = (await prisma.integrationTenantLink.findUniqueOrThrow({
      where: { integrationId_externalOrganizationId: { integrationId: client.id, externalOrganizationId: o.noramediOrganizationId } },
    })).id;
  }
  if (!organizationId || !linkId) throw new Error('unreachable: no organization');

  if (!r.link || r.unfinished) {
    await prisma.$transaction(async (tx) => {
      await tx.organization.update({
        where: { id: organizationId! },
        data: { slug: r.slug, settings: { demoTenant: { version: DEMO_MARKER_VERSION, kind: 'noramedi-demo', synthetic: true } } },
      });
      await writeAuditLogInTx(tx, {
        ...base, organizationId, action: AUDIT_PROVISIONED, entityType: 'Organization', entityId: organizationId,
        metadata: meta({ slug: r.slug, externalOrganizationId: o.noramediOrganizationId, externalSiteId: o.noramediSiteId, tenantLinkId: linkId }),
      });
    });
  }

  const site = await prisma.integrationSiteLink.findUniqueOrThrow({
    where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: o.noramediSiteId } },
  });
  if (site.tenantLinkId !== linkId) throw new Error('unreachable: site link mismatch');

  if (!r.dataSeeded) {
    await prisma.$transaction(async (tx) => {
      const actor = await ensureServiceUser(tx, client, organizationId!);
      const count = await seedSynthetic(tx, organizationId!, site.siteId, actor);
      await writeAuditLogInTx(tx, {
        ...base, siteId: site.siteId, organizationId, action: AUDIT_DATA_SEEDED, entityType: 'Organization', entityId: organizationId,
        metadata: meta({ items: count, synthetic: true }),
      });
    });
  }

  const link = await prisma.integrationTenantLink.findUniqueOrThrow({ where: { id: linkId } });
  const items = await prisma.inventoryItem.count({ where: { organizationId } });
  return {
    organizationId, siteId: site.siteId, slug: r.slug, integrationClientId: client.id, externalOrganizationId: o.noramediOrganizationId,
    externalSiteId: o.noramediSiteId, tenantLinkId: link.id, serviceAccessEnabled: link.serviceAccessEnabled, items, changed,
  };
}

export { INTEGRATION_PLAN_CODE };
