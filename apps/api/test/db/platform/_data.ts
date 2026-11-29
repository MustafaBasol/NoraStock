/** Writes one row into every tenant-owned table of a site (consistent enough for export/purge tests). */
import prisma from '../../../src/db.js';

export async function seedTenantData(organizationId: string, siteId: string, userId: string, tag = 'T') {
  const unit = await prisma.inventoryUnit.create({ data: { siteId, name: `${tag}-piece`, abbreviation: `${tag}pc` } });
  const location = await prisma.inventoryLocation.create({ data: { siteId, name: `${tag} Shelf`, normalizedName: `${tag.toLowerCase()} shelf`, isDefault: true } });
  const supplier = await prisma.supplier.create({ data: { siteId, name: `${tag} Supplier` } });
  const item = await prisma.inventoryItem.create({
    data: { siteId, organizationId, name: `${tag} Glove`, currentStock: 5, consumptionUnitId: unit.id, trackingType: 'LOT', gtin: `0900${Math.floor(Math.random() * 1e9)}` },
  });
  const batch = await prisma.inventoryBatch.create({ data: { siteId, itemId: item.id, lotNo: `${tag}-L1`, quantity: 5, receivedQuantity: 5, supplierId: supplier.id } });
  const tx = await prisma.inventoryTransaction.create({
    data: { siteId, itemId: item.id, type: 'in', quantity: 5, performedById: userId, unitId: unit.id, batchId: batch.id, locationId: location.id },
  });
  const record = await prisma.inventoryCustodyRecord.create({ data: { siteId, itemId: item.id, batchId: batch.id, qrCode: `${tag}-QR1`, quantity: 1 } });
  await prisma.inventoryCustodyEvent.create({
    data: {
      siteId, custodyRecordId: record.id, itemId: item.id, batchId: batch.id, type: 'CONSUMED', toLocation: 'CONSUMED', quantity: 1, actorUserId: userId,
      subjectRef: `${tag}-subject-token`, externalVisitRef: `${tag}-visit`, externalGroupRef: `${tag}-group`, externalRefId: `${tag}-ref`,
    },
  });
  const invoice = await prisma.purchaseInvoice.create({
    data: { siteId, supplierId: supplier.id, invoiceNo: `${tag}-INV1`, invoiceDate: new Date(), createdById: userId, receivingLocationId: location.id },
  });
  await prisma.purchaseInvoiceItem.create({ data: { siteId, invoiceId: invoice.id, inventoryItemId: item.id, quantity: 5, unitPrice: 1, lineTotal: 5 } });
  await prisma.supplierTransaction.create({ data: { siteId, supplierId: supplier.id, type: 'invoice', amount: 5, createdById: userId } });
  const session = await prisma.inventoryCountSession.create({ data: { siteId, startedById: userId } });
  await prisma.inventoryCountLine.create({ data: { siteId, sessionId: session.id, itemId: item.id, expectedQuantity: 5, countedQuantity: 5 } });
  const kit = await prisma.consumptionKit.create({ data: { siteId, name: `${tag} Kit` } });
  await prisma.consumptionKitLine.create({ data: { kitId: kit.id, itemId: item.id, quantity: 1 } });
  await prisma.stockReservation.create({ data: { siteId, itemId: item.id, quantity: 1, groupId: `${tag}-grp`, createdById: userId } });
  await prisma.notification.create({ data: { organizationId, userId, type: 'x', title: `${tag} note` } });
  await prisma.auditLog.create({ data: { organizationId, siteId, action: `${tag}.seeded` } });
  await prisma.outboxEvent.create({ data: { organizationId, siteId, eventType: 'stock.movement.recorded', aggregateType: 'InventoryTransaction', aggregateId: tx.id, payload: {} } });
  return { item, batch, tx, record };
}
