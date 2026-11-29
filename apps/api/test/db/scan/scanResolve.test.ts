/**
 * Scan resolution & identity mapping — DB verification (NoraStock).
 * Ports inventoryScanResolverAmbiguousSerial.test.ts onto a real database (the original mocked prisma) and adds
 * site-isolation, permission and entitlement coverage for routes/inventoryScan.ts.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';
import { resolveScan, resolveScanBatch, generateParcelQrCode, GS1_GROUP_SEPARATOR, HIBC_PRODUCT_ID_SCHEME } from '../../../src/services/inventory/scanResolver.js';
import { gtinCheckDigit } from '../../../src/services/inventory/gs1.js';
import { parseHibc } from '../../../src/services/inventory/hibc.js';
import { receiveIntoWarehouseInTx } from '../../../src/services/inventory/custodyService.js';

const BASE = '/api/v1/inventory/scan';
const withCheck = (body: string) => body + String(gtinCheckDigit(body));
const GTIN_A = withCheck('0763003170704'); // 14 digits
const GTIN_B = withCheck('0401234567890');
const HIBC_RAW = '+A999123457';

async function item(siteId: string, organizationId: string, name: string, extra: Record<string, unknown> = {}) {
  return prisma.inventoryItem.create({ data: { siteId, organizationId, name, currentStock: 5, ...extra } });
}

describe('scan: resolver against a real database', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function twoSites() {
    const org = await createOrganization();
    const siteA = await createSite(org.id);
    const siteB = await createSite(org.id);
    return { org, siteA, siteB };
  }

  it('a serial matching batches of TWO different items is ambiguous_serial with both candidates, never a guess', async () => {
    const { org, siteA } = await twoSites();
    const i1 = await item(siteA.id, org.id, 'A', { trackingType: 'LOT' });
    const i2 = await item(siteA.id, org.id, 'B', { trackingType: 'LOT' });
    const b1 = await prisma.inventoryBatch.create({ data: { siteId: siteA.id, itemId: i1.id, serialNo: 'SN-COLLIDE', quantity: 1, receivedQuantity: 1 } });
    const b2 = await prisma.inventoryBatch.create({ data: { siteId: siteA.id, itemId: i2.id, serialNo: 'SN-COLLIDE', quantity: 1, receivedQuantity: 1 } });
    const r = await resolveScan(siteA.id, 'SN-COLLIDE');
    expect(r.kind).toBe('ambiguous_serial');
    if (r.kind === 'ambiguous_serial') {
      expect(r.serialNo).toBe('SN-COLLIDE');
      expect(r.candidates.map((c) => c.batchId).sort()).toEqual([b1.id, b2.id].sort());
      expect(r.candidates.map((c) => c.itemId).sort()).toEqual([i1.id, i2.id].sort());
    }
  });

  it('a serial colliding in a DIFFERENT site does not trigger ambiguity and never resolves to the other site', async () => {
    const { org, siteA, siteB } = await twoSites();
    const iA = await item(siteA.id, org.id, 'A', { trackingType: 'LOT' });
    const iB = await item(siteB.id, org.id, 'Z', { trackingType: 'LOT' });
    const bA = await prisma.inventoryBatch.create({ data: { siteId: siteA.id, itemId: iA.id, serialNo: 'SN-SHARED', quantity: 1, receivedQuantity: 1 } });
    await prisma.inventoryBatch.create({ data: { siteId: siteB.id, itemId: iB.id, serialNo: 'SN-SHARED', quantity: 1, receivedQuantity: 1 } });
    const r = await resolveScan(siteA.id, 'SN-SHARED');
    expect(r.kind).toBe('batch_serial');
    if (r.kind === 'batch_serial') {
      expect(r.batchId).toBe(bA.id);
      expect(r.itemId).toBe(iA.id);
    }
    const onlyB = await prisma.inventoryBatch.create({ data: { siteId: siteB.id, itemId: iB.id, serialNo: 'SN-ONLY-B', quantity: 1, receivedQuantity: 1 } });
    expect(onlyB.id).toBeTruthy();
    expect((await resolveScan(siteA.id, 'SN-ONLY-B')).kind).toBe('not_found');
  });

  it('a unique serial resolves with its custody record; an unknown serial is not_found', async () => {
    const { org, siteA } = await twoSites();
    const user = await createMember(org.id, { role: 'OWNER' });
    const i = await item(siteA.id, org.id, 'S', { trackingType: 'SERIALIZED' }).catch(() => null);
    const it2 = i ?? (await item(siteA.id, org.id, 'S', { trackingType: 'LOT' }));
    const batch = await prisma.inventoryBatch.create({ data: { siteId: siteA.id, itemId: it2.id, serialNo: 'SN-UNIQUE', quantity: 1, receivedQuantity: 1 } });
    const custody = await prisma.$transaction((tx) =>
      receiveIntoWarehouseInTx(tx, { siteId: siteA.id, itemId: it2.id, batchId: batch.id, quantity: 1, actorUserId: user.user.id, qrCode: generateParcelQrCode() }),
    );
    const r = await resolveScan(siteA.id, 'SN-UNIQUE');
    expect(r).toMatchObject({ kind: 'batch_serial', batchId: batch.id, itemId: it2.id, custodyRecordId: custody.record.id });
    expect((await resolveScan(siteA.id, 'SN-NONE')).kind).toBe('not_found');
  });

  it('custody QR resolves only inside its own site', async () => {
    const { org, siteA, siteB } = await twoSites();
    const user = await createMember(org.id, { role: 'OWNER' });
    const iA = await item(siteA.id, org.id, 'A');
    const qr = generateParcelQrCode();
    const custody = await prisma.$transaction((tx) =>
      receiveIntoWarehouseInTx(tx, { siteId: siteA.id, itemId: iA.id, quantity: 1, actorUserId: user.user.id, qrCode: qr }),
    );
    expect(await resolveScan(siteA.id, qr)).toMatchObject({ kind: 'custody_qr', custodyRecordId: custody.record.id, itemId: iA.id });
    expect((await resolveScan(siteB.id, qr)).kind).toBe('not_found');
  });

  it('GS1 element string resolves by GTIN in its own site; another site\'s GTIN is only gs1_unmapped, never that site\'s item', async () => {
    const { org, siteA, siteB } = await twoSites();
    const iB = await item(siteB.id, org.id, 'B-owned', { gtin: GTIN_A });
    const iA = await item(siteA.id, org.id, 'A-owned', { gtin: GTIN_B });
    const rawA = `01${GTIN_B}10LOT1${GS1_GROUP_SEPARATOR}17301231`;
    const rawB = `01${GTIN_A}10LOT1${GS1_GROUP_SEPARATOR}17301231`;
    expect(await resolveScan(siteA.id, rawA)).toMatchObject({ kind: 'item_barcode', itemId: iA.id, matchedBy: 'gtin' });
    const cross = await resolveScan(siteA.id, rawB);
    expect(cross.kind).toBe('gs1_unmapped');
    expect(JSON.stringify(cross)).not.toContain(iB.id);
    // Plain GTIN literal and legacy barcode column are site-scoped too.
    expect((await resolveScan(siteA.id, GTIN_A)).kind).not.toBe('item_barcode');
    await prisma.inventoryItem.update({ where: { id: iA.id }, data: { barcode: 'LEGACY-1' } });
    expect(await resolveScan(siteA.id, 'LEGACY-1')).toMatchObject({ kind: 'item_barcode', itemId: iA.id, matchedBy: 'barcode' });
    expect((await resolveScan(siteB.id, 'LEGACY-1')).kind).toBe('not_found');
  });

  it('manufacturerBarcode on a batch resolves in-site only', async () => {
    const { org, siteA, siteB } = await twoSites();
    const iA = await item(siteA.id, org.id, 'A', { trackingType: 'LOT' });
    const bA = await prisma.inventoryBatch.create({ data: { siteId: siteA.id, itemId: iA.id, lotNo: 'L1', manufacturerBarcode: 'MFG-123', quantity: 2, receivedQuantity: 2 } });
    expect(await resolveScan(siteA.id, 'MFG-123')).toMatchObject({ kind: 'batch_barcode', batchId: bA.id, itemId: iA.id });
    expect((await resolveScan(siteB.id, 'MFG-123')).kind).toBe('not_found');
  });

  it('resolveScanBatch returns one result per code, a miss never fails the batch', async () => {
    const { org, siteA } = await twoSites();
    const iA = await item(siteA.id, org.id, 'A', { barcode: 'BC-1' });
    const out = await resolveScanBatch(siteA.id, ['BC-1', 'NOPE']);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ code: 'BC-1', kind: 'item_barcode', itemId: iA.id });
    expect(out[1].kind).toBe('not_found');
  });
});

describe('scan: HTTP routes (permissions, entitlement, isolation, mapping)', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('resolve: staff holding inventory.scan resolves; VIEWER is 403 INVENTORY_PERMISSION_DENIED; starter plan is 403 MODULE_NOT_ENTITLED', async () => {
    const t = await createTenantWithRoles(['WAREHOUSE_STAFF', 'VIEWER']);
    await item(t.site.id, t.org.id, 'X', { barcode: 'BC-9' });
    const ok = await api(t.members.WAREHOUSE_STAFF.token).post(`${BASE}/resolve`).query({ siteId: t.site.id }).send({ code: 'BC-9' });
    expect(ok.status).toBe(200);
    expect(ok.body.kind).toBe('item_barcode');
    const denied = await api(t.members.VIEWER.token).post(`${BASE}/resolve`).query({ siteId: t.site.id }).send({ code: 'BC-9' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    const bad = await api(t.members.WAREHOUSE_STAFF.token).post(`${BASE}/resolve`).query({ siteId: t.site.id }).send({});
    expect(bad.status).toBe(400);

    const starter = await createTenantWithRoles(['WAREHOUSE_STAFF'], { planCode: 'starter' });
    const ne = await api(starter.members.WAREHOUSE_STAFF.token).post(`${BASE}/resolve`).query({ siteId: starter.site.id }).send({ code: 'x' });
    expect(ne.status).toBe(403);
    expect(ne.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('resolve via HTTP never leaks another site\'s item, GTIN or custody QR; the caller cannot address a site it has no access to', async () => {
    const org = await createOrganization();
    const siteA = await createSite(org.id);
    const siteB = await createSite(org.id);
    const staffA = await createMember(org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: siteA.id }] });
    const owner = await createMember(org.id, { role: 'OWNER' });
    const iB = await item(siteB.id, org.id, 'B-only', { gtin: GTIN_A, barcode: 'B-BC' });
    const qr = generateParcelQrCode();
    await prisma.$transaction((tx) => receiveIntoWarehouseInTx(tx, { siteId: siteB.id, itemId: iB.id, quantity: 1, actorUserId: owner.user.id, qrCode: qr }));

    for (const code of [qr, 'B-BC', GTIN_A, `01${GTIN_A}10LOT1`]) {
      const r = await api(staffA.token).post(`${BASE}/resolve`).query({ siteId: siteA.id }).send({ code });
      expect(r.status).toBe(200);
      expect(r.body.kind === 'not_found' || r.body.kind === 'gs1_unmapped').toBe(true);
      expect(JSON.stringify(r.body)).not.toContain(iB.id);
    }
    const addressB = await api(staffA.token).post(`${BASE}/resolve`).query({ siteId: siteB.id }).send({ code: 'B-BC' });
    expect([401, 403, 404]).toContain(addressB.status);
    expect(addressB.body.kind).toBeUndefined();

    const batch = await api(staffA.token).post(`${BASE}/batch-resolve`).query({ siteId: siteA.id }).send({ codes: ['B-BC', qr] });
    expect(batch.status).toBe(200);
    expect(batch.body.results.map((x: { kind: string }) => x.kind)).toEqual(['not_found', 'not_found']);
    expect((await api(staffA.token).post(`${BASE}/batch-resolve`).query({ siteId: siteA.id }).send({ codes: [] })).status).toBe(400);
    expect((await api(staffA.token).post(`${BASE}/batch-resolve`).query({ siteId: siteA.id }).send({ codes: [1] })).status).toBe(400);
  });

  it('gtin-mappings: requires inventory.product.manage (staff 403); maps once, idempotent re-map, conflicts, foreign item 404, audit written', async () => {
    const t = await createTenantWithRoles(['WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER']);
    const other = await createOrganization();
    const otherSite = await createSite(other.id);
    const foreign = await item(otherSite.id, other.id, 'Foreign');
    const a = await item(t.site.id, t.org.id, 'Alpha');
    const b = await item(t.site.id, t.org.id, 'Beta');
    const url = `${BASE}/gtin-mappings`;
    const mgr = t.members.WAREHOUSE_MANAGER.token;

    const denied = await api(t.members.WAREHOUSE_STAFF.token).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_A, itemId: a.id });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('INVENTORY_PERMISSION_DENIED');

    const badGtin = await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: '123', itemId: a.id });
    expect(badGtin.status).toBe(400);
    expect(badGtin.body.code).toBe('INVENTORY_GTIN_INVALID');
    expect((await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_A })).body.code).toBe('INVENTORY_GTIN_MAPPING_ITEM_REQUIRED');
    expect((await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_A, itemId: foreign.id })).status).toBe(404);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: foreign.id } })).gtin).toBeNull();

    const ok = await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_A, itemId: a.id });
    expect(ok.status).toBe(200);
    expect(ok.body.alreadyMapped).toBe(false);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: a.id } })).gtin).toBe(GTIN_A);
    const again = await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_A, itemId: a.id });
    expect(again.status).toBe(200);
    expect(again.body.alreadyMapped).toBe(true);
    const differing = await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_B, itemId: a.id });
    expect(differing.status).toBe(409);
    expect(differing.body.code).toBe('INVENTORY_ITEM_GTIN_CONFLICT');
    const taken = await api(mgr).post(url).query({ siteId: t.site.id }).send({ gtin: GTIN_A, itemId: b.id });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('INVENTORY_GTIN_ALREADY_MAPPED');

    // The mapped GTIN now resolves; the same GTIN is free to be mapped in another site/tenant independently.
    expect(await resolveScan(t.site.id, `01${GTIN_A}10L1`)).toMatchObject({ kind: 'item_barcode', itemId: a.id });
    const audit = await prisma.auditLog.findFirst({ where: { action: 'inventory_item_identity_mapped', entityId: a.id } });
    expect(audit?.siteId).toBe(t.site.id);
    expect(audit?.organizationId).toBe(t.org.id);
  });

  it('hibc-mappings: re-decodes server-side, maps once, idempotent, conflicts, permission and isolation', async () => {
    expect(parseHibc(HIBC_RAW, { referenceYear: 2026 }).status).toBe('decoded');
    const t = await createTenantWithRoles(['WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER']);
    const other = await createOrganization();
    const otherSite = await createSite(other.id);
    const foreign = await item(otherSite.id, other.id, 'Foreign');
    const a = await item(t.site.id, t.org.id, 'Alpha');
    const b = await item(t.site.id, t.org.id, 'Beta');
    const url = `${BASE}/hibc-mappings`;
    const mgr = t.members.WAREHOUSE_MANAGER.token;

    expect((await api(t.members.WAREHOUSE_STAFF.token).post(url).query({ siteId: t.site.id }).send({ rawCode: HIBC_RAW, itemId: a.id })).status).toBe(403);
    const invalid = await api(mgr).post(url).query({ siteId: t.site.id }).send({ rawCode: 'not-hibc', itemId: a.id });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('INVENTORY_HIBC_INVALID');
    expect((await api(mgr).post(url).query({ siteId: t.site.id }).send({ rawCode: HIBC_RAW })).body.code).toBe('INVENTORY_HIBC_MAPPING_ITEM_REQUIRED');
    expect((await api(mgr).post(url).query({ siteId: t.site.id }).send({ rawCode: HIBC_RAW, itemId: foreign.id })).status).toBe(404);

    const ok = await api(mgr).post(url).query({ siteId: t.site.id }).send({ rawCode: HIBC_RAW, itemId: a.id });
    expect(ok.status).toBe(200);
    expect(ok.body.alreadyMapped).toBe(false);
    expect(ok.body.item.productIdScheme).toBe(HIBC_PRODUCT_ID_SCHEME);
    expect((await api(mgr).post(url).query({ siteId: t.site.id }).send({ rawCode: HIBC_RAW, itemId: a.id })).body.alreadyMapped).toBe(true);
    const taken = await api(mgr).post(url).query({ siteId: t.site.id }).send({ rawCode: HIBC_RAW, itemId: b.id });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('INVENTORY_HIBC_ALREADY_MAPPED');
    expect(await resolveScan(t.site.id, HIBC_RAW)).toMatchObject({ kind: 'item_barcode', itemId: a.id, matchedBy: 'hibcIdentity' });
    // Another site never resolves it.
    expect((await resolveScan(otherSite.id, HIBC_RAW)).kind).not.toBe('item_barcode');
    expect(randomUUID()).toBeTruthy();
  });
});
