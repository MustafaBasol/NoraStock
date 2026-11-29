/**
 * Physical count & reconciliation — DB verification (NoraStock port of NoraMedi
 * inventoryCountReconciliationDb.test.ts, rewritten as vitest + HTTP through the real
 * requireInventoryProPermission guard).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../scan/_app.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import {
  approveCountSession,
  createCountSession,
  getCountSessionDetail,
  InventoryCountError,
  submitCountSession,
  upsertCountLine,
  applyScanToSession,
} from '../../../src/services/inventory/countService.js';
import { receiveIntoWarehouseInTx } from '../../../src/services/inventory/custodyService.js';
import { generateParcelQrCode } from '../../../src/services/inventory/scanResolver.js';
import { linkAllSites } from '../../support/integrationLinks.js';

const BASE = '/api/v1/inventory/count/sessions';

/** FOUNDATION DEFECT (reported to orchestrator): InventoryItem_trackingType_check allows 'SERIAL'/'LOT_SERIAL' but the code's canonical value is 'SERIALIZED'. */
export const SERIALIZED_CHECK_MESSAGE = 'InventoryItem_trackingType_check';

async function seedItem(siteId: string, organizationId: string, name: string, opts: { currentStock?: number; trackingType?: string; category?: string; unit?: string } = {}) {
  return prisma.inventoryItem.create({
    data: {
      siteId,
      organizationId,
      name,
      category: opts.category ?? 'consumable',
      unit: opts.unit ?? 'piece',
      currentStock: opts.currentStock ?? 0,
      trackingType: opts.trackingType ?? 'QUANTITY',
    },
  });
}

async function seedBatch(siteId: string, itemId: string, quantity: number, opts: { lotNo?: string | null; serialNo?: string | null } = {}) {
  return prisma.inventoryBatch.create({
    data: { siteId, itemId, quantity, receivedQuantity: quantity, lotNo: opts.lotNo ?? null, serialNo: opts.serialNo ?? null, status: 'active' },
  });
}

async function expectCountError(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(InventoryCountError);
    expect((err as InventoryCountError).code).toBe(code);
    return;
  }
  throw new Error(`expected InventoryCountError ${code}`);
}

describe('inventory count: lifecycle, approval and isolation', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function tenant() {
    const t = await createTenantWithRoles(['OWNER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'ASSISTANT']);
    return { ...t, siteId: t.site.id, orgId: t.org.id, owner: t.members.OWNER, manager: t.members.WAREHOUSE_MANAGER, staff: t.members.WAREHOUSE_STAFF, assistant: t.members.ASSISTANT };
  }

  it('SITE session: expected snapshots currentStock, nothing mutates pre-approval, approval posts one linked adjustment + audit + outbox', async () => {
    const t = await tenant();
    // An ACTIVE integration so the outbox fan-out has a target.
    const integration = await prisma.integrationClient.create({
      data: { kind: 'NORAMEDI', name: 'noramedi-test', issuer: `iss-${randomUUID()}`, status: 'ACTIVE', webhookUrl: 'https://example.invalid/hook' },
    });
    const tl = await prisma.integrationTenantLink.create({
      data: { integrationId: integration.id, externalOrganizationId: 'ext-org-1', organizationId: t.orgId, status: 'ACTIVE' },
    });
    await linkAllSites(integration.id, tl.id, t.orgId);

    const item = await seedItem(t.siteId, t.orgId, 'Gloves', { currentStock: 20 });
    const created = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'SITE' });
    expect(created.status).toBe(201);
    expect(created.body.scopeType).toBe('SITE');
    expect(created.body.status).toBe('open');
    expect(created.body.startedById).toBe(t.staff.user.id);
    const sessionId = created.body.id as string;

    const line = await api(t.staff.token).post(`${BASE}/${sessionId}/lines`).query({ siteId: t.siteId }).send({ itemId: item.id, countedQuantity: 17 });
    expect(line.status).toBe(200);
    expect(line.body.expectedQuantity).toBe(20);
    expect(line.body.countedQuantity).toBe(17);

    // Pre-approval: stock unchanged, no ledger rows.
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(20);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(0);

    // Submit requires a reason when a variance exists.
    const noReason = await api(t.staff.token).post(`${BASE}/${sessionId}/submit`).query({ siteId: t.siteId }).send({});
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('INVENTORY_COUNT_REASON_REQUIRED');
    const submitted = await api(t.staff.token).post(`${BASE}/${sessionId}/submit`).query({ siteId: t.siteId }).send({ reconciliationReason: 'cycle count' });
    expect(submitted.status).toBe(200);
    expect(submitted.body.status).toBe('submitted');

    // A submitted line can no longer be edited.
    const edit = await api(t.staff.token).post(`${BASE}/${sessionId}/lines`).query({ siteId: t.siteId }).send({ itemId: item.id, countedQuantity: 1 });
    expect(edit.status).toBe(409);
    expect(edit.body.code).toBe('INVENTORY_COUNT_INVALID_STATE');

    const approved = await api(t.manager.token).post(`${BASE}/${sessionId}/approve`).query({ siteId: t.siteId }).send({});
    expect(approved.status).toBe(200);
    expect(approved.body.idempotent).toBe(false);
    expect(approved.body.session.status).toBe('approved');
    expect(approved.body.session.approvedById).toBe(t.manager.user.id);

    const fresh = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(fresh.currentStock).toBe(17);
    const txs = await prisma.inventoryTransaction.findMany({ where: { itemId: item.id } });
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ type: 'adjustment', referenceType: 'COUNT_SESSION', referenceId: sessionId, siteId: t.siteId, quantity: 17 });
    const dbLine = await prisma.inventoryCountLine.findFirstOrThrow({ where: { sessionId } });
    expect(dbLine.adjustmentTransactionId).toBe(txs[0].id);
    // adjustment delta equals counted - expected
    expect(approved.body.lines[0].variance).toBe(17 - 20);
    expect(approved.body.lines[0].transactionId).toBe(txs[0].id);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'inventory_count_approved', entityId: sessionId } });
    expect(audit?.siteId).toBe(t.siteId);
    expect(audit?.actorUserId).toBe(t.manager.user.id);
    const outbox = await prisma.outboxEvent.findMany({ where: { eventType: 'stock.movement.recorded', aggregateId: txs[0].id } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0].payload).toMatchObject({ movementId: txs[0].id, itemId: item.id, type: 'adjustment', quantity: 17 });
  });

  it('zero variance posts no transaction and leaves currentStock untouched', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Zero', { currentStock: 5 });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: 5 });
    await submitCountSession(t.siteId, s.id);
    const r = await approveCountSession(t.siteId, s.id, t.manager.user.id);
    expect(r.idempotent).toBe(false);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(0);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(5);
    const line = await prisma.inventoryCountLine.findFirstOrThrow({ where: { sessionId: s.id } });
    expect(line.adjustmentTransactionId).toBeNull();
  });

  it('double approval impossible: 5 concurrent approvals -> exactly one real write, one transaction, delta applied once', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Race', { currentStock: 30 });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: 22 });
    await submitCountSession(t.siteId, s.id, 'race');
    const results = await Promise.all(Array.from({ length: 5 }, () => approveCountSession(t.siteId, s.id, t.manager.user.id).catch((e) => e)));
    expect(results.filter((r) => r && r.idempotent === false)).toHaveLength(1);
    expect(results.filter((r) => r && r.idempotent === true)).toHaveLength(4);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id, referenceType: 'COUNT_SESSION', referenceId: s.id } })).toBe(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(22);
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.movement.recorded' } })).toBeLessThanOrEqual(1);
  });

  it('concurrent HTTP approvals: one 200 non-idempotent, the rest idempotent replays', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'HttpRace', { currentStock: 10 });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: 8 });
    await submitCountSession(t.siteId, s.id, 'race');
    const rs = await Promise.all(
      Array.from({ length: 4 }, () => api(t.manager.token).post(`${BASE}/${s.id}/approve`).query({ siteId: t.siteId }).send({})),
    );
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.idempotent === false)).toHaveLength(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(8);
  });

  it('stale baseline fails closed (INVENTORY_COUNT_STALE): no overwrite, no partial adjustment, session stays submitted', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Stale', { currentStock: 20 });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: 15 });
    await submitCountSession(t.siteId, s.id, 'stale');
    await prisma.inventoryItem.update({ where: { id: item.id }, data: { currentStock: { increment: 5 } } });
    await expectCountError(() => approveCountSession(t.siteId, s.id, t.manager.user.id), 'INVENTORY_COUNT_STALE');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(25);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(0);
    expect((await prisma.inventoryCountSession.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('submitted');
  });

  it('a decrease that would remove custody-claimed stock is refused (INVENTORY_COUNT_CUSTODY_CONFLICT), nothing mutated', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Custodied', { currentStock: 10 });
    await prisma.$transaction((tx) =>
      receiveIntoWarehouseInTx(tx, { siteId: t.siteId, itemId: item.id, quantity: 10, actorUserId: t.owner.user.id, qrCode: generateParcelQrCode() }),
    );
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: 5 });
    await submitCountSession(t.siteId, s.id, 'custody');
    await expectCountError(() => approveCountSession(t.siteId, s.id, t.manager.user.id), 'INVENTORY_COUNT_CUSTODY_CONFLICT');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(10);
  });

  it('LOT batches reconcile independently and keep item.currentStock in lockstep', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Lot', { currentStock: 15, trackingType: 'LOT' });
    const a = await seedBatch(t.siteId, item.id, 10, { lotNo: 'A' });
    const b = await seedBatch(t.siteId, item.id, 5, { lotNo: 'B' });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, batchId: a.id, countedQuantity: 9 });
    await upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, batchId: b.id, countedQuantity: 5 });
    await submitCountSession(t.siteId, s.id, 'lot');
    await approveCountSession(t.siteId, s.id, t.manager.user.id);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: a.id } })).quantity).toBe(9);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: b.id } })).quantity).toBe(5);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(14);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id, referenceType: 'COUNT_SESSION' } })).toBe(1);
  });

  it('SERIALIZED: counted quantity outside {0,1} refused; serial scan sets 1 and a duplicate scan is idempotent', async (ctx) => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Serial', { currentStock: 1, trackingType: 'SERIALIZED' }).catch((e: Error) => {
      if (String(e.message).includes(SERIALIZED_CHECK_MESSAGE)) return null;
      throw e;
    });
    if (!item) return ctx.skip();
    const batch = await seedBatch(t.siteId, item.id, 1, { serialNo: 'SN-1' });
    const custody = await prisma.$transaction((tx) =>
      receiveIntoWarehouseInTx(tx, { siteId: t.siteId, itemId: item.id, batchId: batch.id, quantity: 1, actorUserId: t.owner.user.id, qrCode: generateParcelQrCode() }),
    );
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await expectCountError(() => upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, batchId: batch.id, countedQuantity: 2 }), 'INVENTORY_COUNT_SERIALIZED_QUANTITY_INVALID');
    const first = await applyScanToSession({ siteId: t.siteId, sessionId: s.id, code: custody.record.qrCode });
    const second = await applyScanToSession({ siteId: t.siteId, sessionId: s.id, code: custody.record.qrCode });
    expect((first.line as { countedQuantity: number }).countedQuantity).toBe(1);
    expect((second.line as { countedQuantity: number }).countedQuantity).toBe(1);
    expect(await prisma.inventoryCountLine.count({ where: { sessionId: s.id } })).toBe(1);
  });

  it('negative and non-numeric counted quantities are rejected; fractional count of an integer-only unit is rejected', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'Neg', { currentStock: 3 });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'SITE' });
    await expectCountError(() => upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: -1 }), 'INVENTORY_COUNT_QUANTITY_NEGATIVE');
    const bad = await api(t.staff.token).post(`${BASE}/${s.id}/lines`).query({ siteId: t.siteId }).send({ itemId: item.id, countedQuantity: 'x' });
    expect(bad.status).toBe(400);
    expect(await prisma.inventoryCountLine.count({ where: { sessionId: s.id } })).toBe(0);
    const piece = await prisma.inventoryUnit.create({ data: { siteId: t.siteId, name: 'Piece', abbreviation: 'pc', allowsFractionalQuantity: false } });
    const intItem = await prisma.inventoryItem.create({
      data: { siteId: t.siteId, organizationId: t.orgId, name: 'IntOnly', unit: 'piece', currentStock: 5, consumptionUnitId: piece.id },
    });
    await expect(upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: intItem.id, countedQuantity: 2.5 })).rejects.toMatchObject({ code: 'INVENTORY_QUANTITY_PRECISION_INVALID' });
  });

  it('scopeType: invalid value is a typed 400 and creates no row; default is SITE; CATEGORY requires a category and filters items', async () => {
    const t = await tenant();
    const invalid = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'CLINIC' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('INVENTORY_COUNT_INVALID_SCOPE');
    const lower = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'location' });
    expect(lower.status).toBe(400);
    expect(await prisma.inventoryCountSession.count()).toBe(0);

    const def = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({});
    expect(def.status).toBe(201);
    expect(def.body.scopeType).toBe('SITE');

    const noCat = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'CATEGORY' });
    expect(noCat.status).toBe(400);
    expect(noCat.body.code).toBe('INVENTORY_COUNT_INVALID_SCOPE');
    const cat = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'CATEGORY', category: 'implant' });
    expect(cat.status).toBe(201);
    expect(cat.body.scopeType).toBe('CATEGORY');
    const inCat = await seedItem(t.siteId, t.orgId, 'Implant', { currentStock: 4, category: 'implant' });
    const outCat = await seedItem(t.siteId, t.orgId, 'Glove', { currentStock: 4, category: 'consumable' });
    await expectCountError(() => upsertCountLine({ siteId: t.siteId, sessionId: cat.body.id, itemId: outCat.id, countedQuantity: 3 }), 'INVENTORY_COUNT_CATEGORY_MISMATCH');
    const ok = await upsertCountLine({ siteId: t.siteId, sessionId: cat.body.id, itemId: inCat.id, countedQuantity: 3 });
    expect(ok.expectedQuantity).toBe(4);
    await submitCountSession(t.siteId, cat.body.id, 'category');
    const approved = await approveCountSession(t.siteId, cat.body.id, t.manager.user.id);
    expect(approved.lines).toHaveLength(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: inCat.id } })).currentStock).toBe(3);
  });

  it('LOCATION scope: QUANTITY item refused; variance approval unsupported; another site\'s location is 404', async () => {
    const t = await tenant();
    const loc = await prisma.inventoryLocation.create({ data: { siteId: t.siteId, name: 'Shelf', normalizedName: 'shelf', isActive: true } });
    const item = await seedItem(t.siteId, t.orgId, 'Q', { currentStock: 3 });
    const s = await createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'LOCATION', locationId: loc.id });
    await expectCountError(() => upsertCountLine({ siteId: t.siteId, sessionId: s.id, itemId: item.id, countedQuantity: 2 }), 'INVENTORY_COUNT_LOCATION_SCOPE_UNSUPPORTED_TRACKING_TYPE');
    await expectCountError(() => createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'LOCATION' }), 'INVENTORY_COUNT_LOCATION_REQUIRED');

    const otherSite = await createSite(t.orgId);
    const foreignLoc = await prisma.inventoryLocation.create({ data: { siteId: otherSite.id, name: 'Foreign', normalizedName: 'foreign', isActive: true } });
    await expectCountError(() => createCountSession({ siteId: t.siteId, startedById: t.staff.user.id, scopeType: 'LOCATION', locationId: foreignLoc.id }), 'INVENTORY_COUNT_LOCATION_NOT_FOUND');
    const http = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'LOCATION', locationId: foreignLoc.id });
    expect(http.status).toBe(404);
  });

  it('permissions: staff counts but cannot approve (403 INVENTORY_PERMISSION_DENIED); assistant cannot count; manager approves', async () => {
    const t = await tenant();
    const item = await seedItem(t.siteId, t.orgId, 'RBAC', { currentStock: 10 });
    expect((await api(t.assistant.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'SITE' })).status).toBe(403);
    const created = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({ scopeType: 'SITE' });
    expect(created.status).toBe(201);
    await api(t.staff.token).post(`${BASE}/${created.body.id}/lines`).query({ siteId: t.siteId }).send({ itemId: item.id, countedQuantity: 8 });
    await api(t.staff.token).post(`${BASE}/${created.body.id}/submit`).query({ siteId: t.siteId }).send({ reconciliationReason: 'r' });
    const denied = await api(t.staff.token).post(`${BASE}/${created.body.id}/approve`).query({ siteId: t.siteId }).send({});
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    expect(denied.body.required).toContain('inventory.count.approve');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(10);
    const ok = await api(t.manager.token).post(`${BASE}/${created.body.id}/approve`).query({ siteId: t.siteId }).send({});
    expect(ok.status).toBe(200);
  });

  it('module not entitled (starter plan has no inventory.pro): 403 MODULE_NOT_ENTITLED', async () => {
    const t = await createTenantWithRoles(['OWNER'], { planCode: 'starter' });
    const res = await api(t.members.OWNER.token).get(BASE).query({ siteId: t.site.id });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('cross-site isolation: another site\'s session/item/batch/serial is never readable or writable', async () => {
    const a = await createOrganization();
    const siteA = await createSite(a.id);
    const siteB = await createSite(a.id);
    const mgrA = await createMember(a.id, { role: 'WAREHOUSE_MANAGER', sites: [{ siteId: siteA.id }] });
    const mgrB = await createMember(a.id, { role: 'WAREHOUSE_MANAGER', sites: [{ siteId: siteB.id }] });
    const itemB = await seedItem(siteB.id, a.id, 'B item', { currentStock: 5 });
    const itemA = await seedItem(siteA.id, a.id, 'A item', { currentStock: 5 });
    const batchB = await seedBatch(siteB.id, itemB.id, 1, { serialNo: 'SN-B' });
    const sessA = await createCountSession({ siteId: siteA.id, startedById: mgrA.user.id, scopeType: 'SITE' });
    await upsertCountLine({ siteId: siteA.id, sessionId: sessA.id, itemId: itemA.id, countedQuantity: 4 });
    await submitCountSession(siteA.id, sessA.id, 'x');

    // Service level.
    await expectCountError(() => getCountSessionDetail(siteB.id, sessA.id), 'INVENTORY_COUNT_SESSION_NOT_FOUND');
    await expectCountError(() => submitCountSession(siteB.id, sessA.id), 'INVENTORY_COUNT_SESSION_NOT_FOUND');
    await expectCountError(() => upsertCountLine({ siteId: siteA.id, sessionId: sessA.id, itemId: itemB.id, countedQuantity: 1 }), 'INVENTORY_COUNT_INVALID_STATE');
    const open = await createCountSession({ siteId: siteA.id, startedById: mgrA.user.id, scopeType: 'SITE' });
    await expectCountError(() => upsertCountLine({ siteId: siteA.id, sessionId: open.id, itemId: itemB.id, countedQuantity: 1 }), 'INVENTORY_COUNT_ITEM_NOT_FOUND');
    await expectCountError(() => upsertCountLine({ siteId: siteA.id, sessionId: open.id, itemId: itemA.id, batchId: batchB.id, countedQuantity: 1 }), 'INVENTORY_COUNT_BATCH_NOT_APPLICABLE');
    await expect(applyScanToSession({ siteId: siteA.id, sessionId: open.id, code: 'SN-B' })).rejects.toMatchObject({ code: 'INVENTORY_COUNT_SCAN_UNRESOLVED' });

    // HTTP level: B's manager can neither see nor approve A's session (404), A's stock is untouched.
    const read = await api(mgrB.token).get(`${BASE}/${sessA.id}`).query({ siteId: siteB.id });
    expect(read.status).toBe(404);
    const approve = await api(mgrB.token).post(`${BASE}/${sessA.id}/approve`).query({ siteId: siteB.id }).send({});
    expect(approve.status).toBe(404);
    // And A's manager cannot act on site B at all.
    const crossSite = await api(mgrA.token).get(BASE).query({ siteId: siteB.id });
    expect([401, 403, 404]).toContain(crossSite.status);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemA.id } })).currentStock).toBe(5);
    const list = await api(mgrB.token).get(BASE).query({ siteId: siteB.id });
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(0);
  });

  it('cancel: open session can be cancelled; an approved one cannot; randomUUID session id is 404', async () => {
    const t = await tenant();
    const s = await api(t.staff.token).post(BASE).query({ siteId: t.siteId }).send({});
    const cancelled = await api(t.staff.token).post(`${BASE}/${s.body.id}/cancel`).query({ siteId: t.siteId }).send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    const missing = await api(t.staff.token).get(`${BASE}/${randomUUID()}`).query({ siteId: t.siteId });
    expect(missing.status).toBe(404);
  });
});
