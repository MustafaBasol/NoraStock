/**
 * KVKK free-text ownership (migration 20261211100000_free_text_ownership + POST /api/v1/inventory/free-text-ownership).
 *
 * NoraMedi's BFF overlays its retained pre-migration free text onto EMPTY NoraStock fields. A field written in
 * NoraStock after insert must be reported as NoraStock-owned so a deletion done in NoraStock is never resurrected.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { createIntegration, federatedToken, provisionTenant } from '../integration/helpers.js';
import { authenticate } from '../../../src/auth/authenticate.js';
import { errorHandler } from '../../../src/http/errors.js';
import { requireInventoryReadPermission } from '../../../src/middleware/inventoryAuth.js';
import { FREE_TEXT_OWNERSHIP_FIELDS } from '@norastock/contracts';

const PATH = '/api/v1/inventory/free-text-ownership';
const SECRET = 'KVKK-SECRET-TEXT-should-never-be-echoed';

beforeEach(resetDatabase);
afterAll(() => prisma.$disconnect());

const markers = (rowId?: string) =>
  prisma.freeTextOwnership.findMany({ where: rowId ? { rowId } : {}, orderBy: [{ tableName: 'asc' }, { column: 'asc' }] });

/** One row of every recorded table (all free text NULL, as the importer leaves them). */
async function seedSite(organizationId: string, siteId: string, userId: string) {
  const location = await prisma.inventoryLocation.create({ data: { siteId, name: `Shelf ${randomUUID().slice(0, 4)}`, normalizedName: `shelf ${randomUUID()}`, isDefault: true } });
  const supplier = await prisma.supplier.create({ data: { siteId, name: 'Supplier' } });
  const item = await prisma.inventoryItem.create({ data: { siteId, organizationId, name: 'Glove', currentStock: 5, trackingType: 'LOT' } });
  const batch = await prisma.inventoryBatch.create({ data: { siteId, itemId: item.id, lotNo: 'L1', quantity: 5, receivedQuantity: 5, supplierId: supplier.id } });
  const invoice = await prisma.purchaseInvoice.create({
    data: { siteId, supplierId: supplier.id, invoiceNo: `INV-${randomUUID().slice(0, 6)}`, invoiceDate: new Date(), createdById: userId, receivingLocationId: location.id },
  });
  const session = await prisma.inventoryCountSession.create({ data: { siteId, startedById: userId } });
  const line = await prisma.inventoryCountLine.create({ data: { siteId, sessionId: session.id, itemId: item.id, expectedQuantity: 5, countedQuantity: 5 } });
  const supplierTx = await prisma.supplierTransaction.create({ data: { siteId, supplierId: supplier.id, type: 'invoice', amount: 5, createdById: userId } });
  return { location, supplier, item, batch, invoice, session, line, supplierTx };
}

describe('FreeTextOwnership trigger', () => {
  it('records every listed free-text column of every mutable table when its value changes', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const r = await seedSite(org.id, site.id, members.OWNER.user.id);
    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: SECRET } });
    await prisma.inventoryBatch.update({ where: { id: r.batch.id }, data: { notes: SECRET } });
    await prisma.supplier.update({ where: { id: r.supplier.id }, data: { notes: SECRET } });
    await prisma.purchaseInvoice.update({ where: { id: r.invoice.id }, data: { notes: SECRET, documentKey: `sites/${site.id}/doc.pdf`, cancellationReason: SECRET } });
    await prisma.inventoryCountSession.update({ where: { id: r.session.id }, data: { notes: SECRET, reconciliationReason: SECRET } });
    await prisma.inventoryCountLine.update({ where: { id: r.line.id }, data: { note: SECRET } });
    await prisma.supplierTransaction.update({ where: { id: r.supplierTx.id }, data: { description: SECRET } });

    const rows = await markers();
    const got = rows.map((m) => `${m.tableName}.${m.column}@${m.rowId}`).sort();
    expect(got).toEqual(
      [
        `InventoryItem.notes@${r.item.id}`,
        `InventoryBatch.notes@${r.batch.id}`,
        `Supplier.notes@${r.supplier.id}`,
        `PurchaseInvoice.notes@${r.invoice.id}`,
        `PurchaseInvoice.documentKey@${r.invoice.id}`,
        `PurchaseInvoice.cancellationReason@${r.invoice.id}`,
        `InventoryCountSession.notes@${r.session.id}`,
        `InventoryCountSession.reconciliationReason@${r.session.id}`,
        `InventoryCountLine.note@${r.line.id}`,
        `SupplierTransaction.description@${r.supplierTx.id}`,
      ].sort(),
    );
    for (const m of rows) expect(m.siteId).toBe(site.id);
    // the contract's field table lists exactly what the trigger records
    const contract = Object.entries(FREE_TEXT_OWNERSHIP_FIELDS).flatMap(([t, cols]) => cols.map((c) => `${t}.${c}`)).sort();
    expect([...new Set(rows.map((m) => `${m.tableName}.${m.column}`))].sort()).toEqual(contract);
    // the marker table itself never holds free text
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  it('same value again adds nothing; clearing keeps the marker; unrelated updates and unchanged NULL writes record nothing', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const r = await seedSite(org.id, site.id, members.OWNER.user.id);
    // NULL -> NULL and updates of other columns are not writes of the free text
    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: null } });
    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { currentStock: 7, name: 'Glove 2' } });
    await prisma.inventoryBatch.update({ where: { id: r.batch.id }, data: { quantity: 4 } });
    expect(await markers()).toEqual([]);

    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: SECRET } });
    const [first] = await markers(r.item.id);
    expect(first).toMatchObject({ tableName: 'InventoryItem', column: 'notes', siteId: site.id });

    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: SECRET } });
    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: 'other text' } });
    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: null } }); // cleared in NoraStock
    const after = await markers(r.item.id);
    expect(after).toHaveLength(1);
    expect(after[0]!.firstWrittenAt.getTime()).toBe(first!.firstWrittenAt.getTime());
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: r.item.id } })).notes).toBeNull();
  });

  it('INSERTs (native or importer-style raw INSERT with or without text) record nothing', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    await prisma.inventoryItem.create({ data: { siteId: site.id, organizationId: org.id, name: 'With notes', notes: SECRET } });
    await prisma.supplier.create({ data: { siteId: site.id, name: 'S', notes: SECRET } });
    const s = await prisma.inventoryCountSession.create({ data: { siteId: site.id, startedById: members.OWNER.user.id, notes: SECRET } });
    expect(s.notes).toBe(SECRET);
    // the importer writes plain INSERT ... VALUES statements (scripts/migration/lib/importer.ts) with free text NULL
    const id = randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "InventoryItem" (id, "siteId", "organizationId", name, category, unit, "currentStock", "minimumStock", notes, "isActive", "createdAt", "updatedAt", "trackingType")
       VALUES ($1, $2, $3, 'Imported', 'consumable', 'piece', 3, 0, NULL, true, now(), now(), 'QUANTITY')`,
      id, site.id, org.id,
    );
    await prisma.$executeRawUnsafe(`INSERT INTO "Supplier" (id, "siteId", name, notes, "isActive", "createdAt", "updatedAt") VALUES ($1, $2, 'Imported', NULL, true, now(), now())`, randomUUID(), site.id);
    expect(await markers()).toEqual([]);
  });

  it('markers are monotonic: UPDATE/DELETE are rejected, and the marker outlives the described row', async () => {
    const { site } = await createTenantWithRoles(['OWNER']);
    const supplier = await prisma.supplier.create({ data: { siteId: site.id, name: 'Short-lived' } });
    await prisma.supplier.update({ where: { id: supplier.id }, data: { notes: SECRET } });
    await expect(prisma.freeTextOwnership.updateMany({ where: { rowId: supplier.id }, data: { siteId: 'x' } })).rejects.toThrow(/NS_APPEND_ONLY/);
    await expect(prisma.freeTextOwnership.deleteMany({ where: { rowId: supplier.id } })).rejects.toThrow(/NS_APPEND_ONLY/);
    await prisma.supplier.delete({ where: { id: supplier.id } });
    expect(await markers(supplier.id)).toHaveLength(1);
  });

  it('writes through the real routes (item PUT, supplier PUT) are recorded; a PUT that omits notes is not', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const t = members.OWNER.token;
    const item = await prisma.inventoryItem.create({ data: { siteId: site.id, organizationId: org.id, name: 'Route item' } });
    const supplier = await prisma.supplier.create({ data: { siteId: site.id, name: 'Route supplier' } });
    expect((await api(t).put(`/api/v1/inventory/${item.id}`).query({ siteId: site.id }).send({ name: 'Renamed' })).status).toBe(200);
    expect(await markers(item.id)).toEqual([]);
    expect((await api(t).put(`/api/v1/inventory/${item.id}`).query({ siteId: site.id }).send({ notes: SECRET })).status).toBe(200);
    expect((await api(t).put(`/api/v1/inventory/${item.id}`).query({ siteId: site.id }).send({ notes: '' })).status).toBe(200);
    expect((await api(t).put(`/api/v1/suppliers/${supplier.id}`).query({ siteId: site.id }).send({ notes: SECRET })).status).toBe(200);
    expect((await markers()).map((m) => `${m.tableName}.${m.column}`).sort()).toEqual(['InventoryItem.notes', 'Supplier.notes']);
  });
});

describe('POST /api/v1/inventory/free-text-ownership', () => {
  async function ownedFixture() {
    const a = await createTenantWithRoles(['OWNER', 'VIEWER']);
    const r = await seedSite(a.org.id, a.site.id, a.members.OWNER.user.id);
    await prisma.inventoryItem.update({ where: { id: r.item.id }, data: { notes: SECRET } });
    await prisma.purchaseInvoice.update({ where: { id: r.invoice.id }, data: { notes: SECRET, cancellationReason: SECRET } });
    await prisma.inventoryCountLine.update({ where: { id: r.line.id }, data: { note: SECRET } });
    return { a, r };
  }

  it('returns the owned (id, field) pairs of the caller\'s site only, sorted, without any text', async () => {
    const { a, r } = await ownedFixture();
    const ids = [r.item.id, r.batch.id, r.invoice.id, r.line.id, r.supplier.id, randomUUID()];
    const res = await api(a.members.VIEWER.token).post(PATH).query({ siteId: a.site.id }).send({ ids });
    expect(res.status).toBe(200);
    const expected = [
      { id: r.item.id, field: 'notes' },
      { id: r.invoice.id, field: 'cancellationReason' },
      { id: r.invoice.id, field: 'notes' },
      { id: r.line.id, field: 'note' },
    ].sort((x, y) => (x.id === y.id ? x.field.localeCompare(y.field) : x.id < y.id ? -1 : 1));
    expect(res.body).toEqual({ owned: expected });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    // body.siteId is the same selector as query.siteId
    const viaBody = await api(a.members.VIEWER.token).post(PATH).send({ ids, siteId: a.site.id });
    expect(viaBody.body).toEqual({ owned: expected });
  });

  it('cross-tenant / cross-site isolation: another tenant\'s or another site\'s ids are absent, and their sites are denied', async () => {
    const { a, r } = await ownedFixture();
    // tenant B with an owned item
    const b = await createTenantWithRoles(['OWNER']);
    const bItem = await prisma.inventoryItem.create({ data: { siteId: b.site.id, organizationId: b.org.id, name: 'B item' } });
    await prisma.inventoryItem.update({ where: { id: bItem.id }, data: { notes: SECRET } });
    // a second site of tenant A with an owned item; the VIEWER only has access to site 1
    const site2 = await createSite(a.org.id);
    const s2Item = await prisma.inventoryItem.create({ data: { siteId: site2.id, organizationId: a.org.id, name: 'Site 2 item' } });
    await prisma.inventoryItem.update({ where: { id: s2Item.id }, data: { notes: SECRET } });

    const ids = [r.item.id, bItem.id, s2Item.id];
    const viewer = await api(a.members.VIEWER.token).post(PATH).query({ siteId: a.site.id }).send({ ids });
    expect(viewer.status).toBe(200);
    expect(viewer.body.owned).toEqual([{ id: r.item.id, field: 'notes' }]);
    // only foreign ids: an empty answer, indistinguishable from unknown ids
    const foreignOnly = await api(a.members.VIEWER.token).post(PATH).query({ siteId: a.site.id }).send({ ids: [bItem.id, s2Item.id] });
    expect(foreignOnly.body).toEqual({ owned: [] });
    // even the org OWNER (all sites) only sees the RESOLVED site's markers
    const owner = await api(a.members.OWNER.token).post(PATH).query({ siteId: a.site.id }).send({ ids });
    expect(owner.body.owned).toEqual([{ id: r.item.id, field: 'notes' }]);
    expect((await api(a.members.OWNER.token).post(PATH).query({ siteId: site2.id }).send({ ids })).body.owned).toEqual([{ id: s2Item.id, field: 'notes' }]);
    // selecting a site the caller cannot reach is denied, never answered
    for (const siteId of [site2.id, b.site.id]) {
      const denied = await api(a.members.VIEWER.token).post(PATH).query({ siteId }).send({ ids });
      expect(denied.status, siteId).toBe(403);
      expect(denied.body.code).toBe('SITE_ACCESS_DENIED');
      expect(denied.body).not.toHaveProperty('owned');
    }
    // x-organization-id / x-site-id headers are selectors only
    const hdr = await api(a.members.VIEWER.token).post(PATH).set('x-site-id', b.site.id).set('x-organization-id', b.org.id).send({ ids });
    expect(hdr.status).toBe(403);
  });

  it('validates ids: required, non-empty, <= 500, strings only, unique (400)', async () => {
    const { a } = await ownedFixture();
    const post = (body: unknown) => api(a.members.VIEWER.token).post(PATH).query({ siteId: a.site.id }).send(body as object);
    for (const body of [{}, { ids: [] }, { ids: 'abc' }, { ids: [1, 2] }, { ids: [null] }, { ids: [''] }, { ids: ['x'.repeat(201)] }, { ids: ['a', 'a'] }, { ids: Array.from({ length: 501 }, () => randomUUID()) }]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    const max = await post({ ids: Array.from({ length: 500 }, () => randomUUID()) });
    expect(max.status).toBe(200);
    expect(max.body).toEqual({ owned: [] });
  });

  it('authentication and authorization: 401 without a token, 403 without inventory entitlement or site access', async () => {
    const { a, r } = await ownedFixture();
    expect((await api().post(PATH).query({ siteId: a.site.id }).send({ ids: [r.item.id] })).status).toBe(401);
    // a member of the org without any SiteAccess at this site
    const outsider = await createMember(a.org.id, { role: 'VIEWER' });
    const noAccess = await api(outsider.token).post(PATH).query({ siteId: a.site.id }).send({ ids: [r.item.id] });
    expect(noAccess.status).toBe(403);
    expect(noAccess.body.code).toBe('SITE_ACCESS_DENIED');
    // organization without the inventory module
    const off = await createOrganization({ features: { inventory: false } });
    const offSite = await createSite(off.id);
    const offOwner = await createMember(off.id, { role: 'OWNER' });
    const notEntitled = await api(offOwner.token).post(PATH).query({ siteId: offSite.id }).send({ ids: [r.item.id] });
    expect(notEntitled.status).toBe(403);
    expect(notEntitled.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('requireInventoryReadPermission enforces the inventory permission matrix (403 INVENTORY_PERMISSION_DENIED)', async () => {
    // Every role holds inventory.read, so the deny path is proven on the same guard with a permission VIEWER lacks.
    const app = express();
    app.use(express.json());
    app.use(authenticate);
    app.post('/probe', requireInventoryReadPermission('inventory.adjust'), (_req, res: Response) => { res.json({ ok: true }); });
    app.use(errorHandler);
    const { site, members } = await createTenantWithRoles(['OWNER', 'VIEWER']);
    const denied = await request(app).post('/probe').set('Authorization', `Bearer ${members.VIEWER.token}`).query({ siteId: site.id }).send({});
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'INVENTORY_PERMISSION_DENIED', required: ['inventory.adjust'] });
    const ok = await request(app).post('/probe').set('Authorization', `Bearer ${members.OWNER.token}`).query({ siteId: site.id }).send({});
    expect(ok.status).toBe(200);
  });

  it('is a read: a SUSPENDED organization (read-only) still answers, as its GET routes do', async () => {
    const { a, r } = await ownedFixture();
    await prisma.organization.update({ where: { id: a.org.id }, data: { status: 'SUSPENDED' } });
    expect((await api(a.members.VIEWER.token).get('/api/v1/inventory').query({ siteId: a.site.id })).status).toBe(200);
    const res = await api(a.members.VIEWER.token).post(PATH).query({ siteId: a.site.id }).send({ ids: [r.item.id] });
    expect(res.status).toBe(200);
    expect(res.body.owned).toEqual([{ id: r.item.id, field: 'notes' }]);
    // writes stay blocked
    expect((await api(a.members.OWNER.token).put(`/api/v1/inventory/${r.item.id}`).query({ siteId: a.site.id }).send({ notes: 'x' })).status).toBe(423);
  });

  it('works with a DELEGATED NoraMedi session (token exchange), scoped to the linked site', async () => {
    const integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
    const t = await provisionTenant(integ);
    const own = await prisma.inventoryItem.create({ data: { siteId: t.s1, organizationId: t.organizationId, name: 'Own' } });
    await prisma.inventoryItem.update({ where: { id: own.id }, data: { notes: SECRET } });
    const other = await provisionTenant(integ, undefined, 'b-');
    const foreign = await prisma.inventoryItem.create({ data: { siteId: other.s1, organizationId: other.organizationId, name: 'Foreign' } });
    await prisma.inventoryItem.update({ where: { id: foreign.id }, data: { notes: SECRET } });
    const delegated = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'nm-user-1' });
    expect((await prisma.authSession.findFirstOrThrow({ where: { userId: delegated.userId } })).kind).toBe('DELEGATED');
    const res = await api(delegated.token).post(PATH).query({ siteId: t.s1 }).send({ ids: [own.id, foreign.id] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ owned: [{ id: own.id, field: 'notes' }] });
    expect((await api(delegated.token).post(PATH).query({ siteId: other.s1 }).send({ ids: [foreign.id] })).status).toBe(403);
  });
});
