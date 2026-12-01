/**
 * NORASTOCK-008 review F1 — a LABELED manual OUT (POST /inventory/:id/transactions with custodyRecordIds) of a unit whose lot is
 * quarantined / recalled, against real PostgreSQL:
 *   - during an UNCOMMITTED recall (exclusive lot-status lock held): refused with 409 BATCH_STATUS_CHANGING, nothing written;
 *   - after the recall committed: a 'usage' (CONSUME terminal) is refused with BATCH_NOT_ASSIGNABLE exactly like custody consume;
 *   - a 'wastage' (DAMAGED terminal) of the same unit stays allowed: it takes the unit OUT of use (corrective path).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem } from './support.js';
import { lockLotStatusForChange } from '../../../src/services/inventory/lotStatusLock.js';

describe('labeled manual OUT respects the lot status (quarantine / recall)', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('uncommitted recall → BATCH_STATUS_CHANGING; committed recall → usage refused (BATCH_NOT_ASSIGNABLE), wastage allowed', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 2, trackingType: 'LOT' });
    const batch = await prisma.inventoryBatch.create({
      data: { siteId: site.id, itemId: item.id, lotNo: 'R-1', quantity: 2, receivedQuantity: 2, expiryDate: new Date(Date.now() + 365 * 86_400_000) } as never,
    });
    const unit = (qr: string) =>
      prisma.inventoryCustodyRecord.create({ data: { siteId: site.id, itemId: item.id, batchId: batch.id, qrCode: qr, location: 'WAREHOUSE', quantity: 1, isActive: true } });
    const u1 = await unit('NS-LOT-0001');
    const u2 = await unit('NS-LOT-0002');
    const post = (body: Record<string, unknown>) => sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send(body);
    const stock = async () => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ready!: () => void;
    const started = new Promise<void>((r) => (ready = r));
    const recall = prisma.$transaction(
      async (tx) => {
        await lockLotStatusForChange(tx, site.id, [batch.id]);
        await tx.inventoryBatch.update({ where: { id: batch.id }, data: { status: 'recalled' } });
        ready();
        await gate;
      },
      { timeout: 30_000 },
    );
    await started;
    const during = await post({ type: 'out', quantity: 1, reason: 'usage', custodyRecordIds: [u1.id] });
    release();
    await recall;
    expect(during.status).toBe(409);
    expect(during.body.code).toBe('BATCH_STATUS_CHANGING');
    expect(await stock()).toBe(2);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: u1.id } })).location).toBe('WAREHOUSE');

    const usage = await post({ type: 'out', quantity: 1, reason: 'usage', custodyRecordIds: [u1.id] });
    expect(usage.status).toBe(409);
    expect(usage.body.code).toBe('BATCH_NOT_ASSIGNABLE');
    expect(await stock()).toBe(2);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(2);

    const wastage = await post({ type: 'out', quantity: 1, reason: 'wastage', custodyRecordIds: [u2.id] });
    expect(wastage.status, JSON.stringify(wastage.body)).toBe(201);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: u2.id } })).location).toBe('DAMAGED');
    expect(await stock()).toBe(1);
  });
});
