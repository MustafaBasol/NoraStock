// Workstream C analytics DB-test fixtures (not a test file).
import prisma from '../../../src/db.js';

export async function addOut(
  site: { id: string },
  item: { id: string },
  userId: string,
  opts: Partial<{
    quantity: number;
    unitCost: number | null;
    reason: string;
    createdAt: Date;
    batchId: string | null;
    externalRefType: string | null;
    externalRefId: string | null;
    externalGroupRef: string | null;
    externalServiceRef: string | null;
    type: string;
    referenceType: string | null;
    referenceId: string | null;
  }> = {},
) {
  return prisma.inventoryTransaction.create({
    data: {
      siteId: site.id,
      itemId: item.id,
      type: opts.type ?? 'out',
      quantity: opts.quantity ?? 1,
      unitCost: opts.unitCost === undefined ? 10 : opts.unitCost,
      reason: opts.reason ?? 'usage',
      performedById: userId,
      createdAt: opts.createdAt ?? new Date(),
      batchId: opts.batchId ?? null,
      externalRefType: opts.externalRefType ?? null,
      externalRefId: opts.externalRefId ?? null,
      externalGroupRef: opts.externalGroupRef ?? null,
      externalServiceRef: opts.externalServiceRef ?? null,
      referenceType: opts.referenceType ?? null,
      referenceId: opts.referenceId ?? null,
    },
  });
}

export async function addBatch(
  site: { id: string },
  item: { id: string },
  opts: Partial<{ lotNo: string; expiryDate: Date | null; quantity: number; unitCost: number | null; status: string }> = {},
) {
  return prisma.inventoryBatch.create({
    data: {
      siteId: site.id,
      itemId: item.id,
      lotNo: opts.lotNo ?? 'L1',
      expiryDate: opts.expiryDate === undefined ? null : opts.expiryDate,
      quantity: opts.quantity ?? 5,
      receivedQuantity: opts.quantity ?? 5,
      unitCost: opts.unitCost === undefined ? 4 : opts.unitCost,
      status: opts.status ?? 'active',
    },
  });
}

export const daysFromNow = (d: number) => new Date(Date.now() + d * 86_400_000);
export const binaryParser = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};
