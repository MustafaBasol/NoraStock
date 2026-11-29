/**
 * Synthetic NoraMedi organization: 2 clinics, users, QUANTITY/LOT/SERIALIZED items, batches, locations, movements
 * (including treatment-linked ones), a custody chain with a patient-linked CONSUME, counts, suppliers and invoices.
 * Nothing here is real data. All ids are deterministic so assertions can name them.
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';

const BASE = Date.UTC(2026, 2, 1, 8, 0, 0);
/** Timestamps with a non-zero millisecond part, to prove ms precision survives. */
export const ts = (minutes: number): string => new Date(BASE + minutes * 60_000 + 123).toISOString();
export const id = (ns: string): string => {
  const h = createHash('sha256').update(`seed|${ns}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export const IDS = {
  org: id('org'),
  c1: id('clinic1'),
  c2: id('clinic2'),
  uManager: id('user-manager'),
  uPractitioner: id('user-practitioner'),
  uWarehouse: id('user-warehouse'),
  uUnreferenced: id('user-unreferenced'),
  patient1: id('patient-1'),
  patient2: id('patient-2'),
  appt1: id('appointment-1'),
  case1: id('case-1'),
  proc1: id('procedure-1'),
  proc2: id('procedure-2'),
  service1: id('service-1'),
  package1: id('package-1'),
  packApp1: id('package-application-1'),
  // c1 inventory
  unitPiece: id('c1-unit-piece'),
  unitBox: id('c1-unit-box'),
  locMain: id('c1-loc-main'),
  locCabinet: id('c1-loc-cabinet'),
  sup1: id('c1-supplier-1'),
  sup2: id('c1-supplier-2'),
  itemQty: id('c1-item-qty'),
  itemQty2: id('c1-item-qty-anomaly'),
  itemLot: id('c1-item-lot'),
  itemSerial: id('c1-item-serial'),
  lotA: id('c1-batch-lotA'),
  lotB: id('c1-batch-lotB'),
  ser1: id('c1-batch-ser1'),
  ser2: id('c1-batch-ser2'),
  ser3: id('c1-batch-ser3'),
  custLotA: id('c1-cust-lotA'),
  custLotBw: id('c1-cust-lotB-wh'),
  custLotBs: id('c1-cust-lotB-staff'),
  custSer1: id('c1-cust-ser1'),
  custSer2: id('c1-cust-ser2'),
  custSer3: id('c1-cust-ser3'),
  custQty2: id('c1-cust-qty2'),
  txIn: id('c1-tx-in'),
  txRecipe: id('c1-tx-recipe'),
  txManual: id('c1-tx-manual'),
  txReversal: id('c1-tx-reversal'),
  txPackage: id('c1-tx-package'),
  txConsumeSer3: id('c1-tx-consume-ser3'),
  txCountAdj: id('c1-tx-count-adj'),
  txLotIn: id('c1-tx-lot-in'),
  evConsume: id('c1-ev-consume'),
  session1: id('c1-count-session'),
  inv1: id('c1-invoice-1'),
  // c2 inventory
  c2Unit: id('c2-unit'),
  c2Loc: id('c2-loc'),
  c2Sup: id('c2-supplier'),
  c2Item: id('c2-item'),
  c2Tx: id('c2-tx'),
};

const KEY_IDEM = 'noramedi:c1:procedure:procedure-1:completion';

async function ins(c: pg.Client, table: string, row: Record<string, unknown>): Promise<void> {
  const cols = Object.keys(row);
  await c.query(`INSERT INTO "${table}" (${cols.map((k) => `"${k}"`).join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, cols.map((k) => row[k]));
}

export async function seedNoraMedi(c: pg.Client): Promise<void> {
  await ins(c, 'Organization', { id: IDS.org, name: 'Synthetic Dental Group', slug: 'synthetic-dental-group', updatedAt: ts(0) });
  for (const [cid, name] of [[IDS.c1, 'Synthetic Clinic One'], [IDS.c2, 'Synthetic Clinic Two']] as const) {
    await ins(c, 'Clinic', { id: cid, organizationId: IDS.org, name, slug: name.toLowerCase().replace(/\W+/g, '-'), timezone: 'Europe/Istanbul', updatedAt: ts(0) });
  }
  const user = async (uid: string, first: string, last: string, email: string, clinicId: string, role: string) =>
    ins(c, 'User', { id: uid, clinicId, firstName: first, lastName: last, email, role, passwordHash: 'x', organizationId: IDS.org, updatedAt: ts(0) });
  await user(IDS.uManager, 'Mina', 'Manager', 'mina.manager@synthetic.test', IDS.c1, 'CLINIC_MANAGER');
  await user(IDS.uPractitioner, 'Pavel', 'Practitioner', 'pavel.practitioner@synthetic.test', IDS.c1, 'DENTIST');
  await user(IDS.uWarehouse, 'Wanda', 'Warehouse', 'wanda.warehouse@synthetic.test', IDS.c1, 'ASSISTANT');
  await user(IDS.uUnreferenced, 'Una', 'Unreferenced', 'una.unreferenced@synthetic.test', IDS.c1, 'RECEPTIONIST');
  for (const [uid, cid, role] of [[IDS.uManager, IDS.c1, 'CLINIC_MANAGER'], [IDS.uManager, IDS.c2, 'CLINIC_MANAGER'], [IDS.uPractitioner, IDS.c1, 'DENTIST'], [IDS.uWarehouse, IDS.c1, 'ASSISTANT'], [IDS.uUnreferenced, IDS.c1, 'RECEPTIONIST']] as const) {
    await ins(c, 'UserClinic', { id: id(`uc-${uid}-${cid}`), userId: uid, clinicId: cid, role, updatedAt: ts(0) });
  }

  // ── clinic 1: reference data ──
  await ins(c, 'InventoryUnit', { id: IDS.unitPiece, clinicId: IDS.c1, name: 'Adet', abbreviation: 'ad', allowsFractionalQuantity: false, createdAt: ts(1), updatedAt: ts(1) });
  await ins(c, 'InventoryUnit', { id: IDS.unitBox, clinicId: IDS.c1, name: 'Koli', abbreviation: 'kl', createdAt: ts(1), updatedAt: ts(1) });
  await ins(c, 'InventoryLocation', { id: IDS.locMain, clinicId: IDS.c1, name: 'Ana Depo', normalizedName: 'ana depo', isDefault: true, createdAt: ts(2), updatedAt: ts(2) });
  await ins(c, 'InventoryLocation', { id: IDS.locCabinet, clinicId: IDS.c1, name: 'Sterilizasyon Dolabı', normalizedName: 'sterilizasyon dolabı', createdAt: ts(2), updatedAt: ts(2) });
  await ins(c, 'Supplier', { id: IDS.sup1, clinicId: IDS.c1, name: 'Synthetic Dental Supply', taxNumber: '0000000000', phone: '+90 000 000 00 00', email: 'sales@supply.synthetic.test', paymentTermDays: 30, createdAt: ts(3), updatedAt: ts(3) });
  await ins(c, 'Supplier', { id: IDS.sup2, clinicId: IDS.c1, name: 'Synthetic Implants Ltd', createdAt: ts(3), updatedAt: ts(3) });

  // ── items ──
  const item = (o: Record<string, unknown>) => ins(c, 'InventoryItem', { clinicId: IDS.c1, organizationId: IDS.org, createdAt: ts(4), updatedAt: ts(40), ...o });
  // QUANTITY: in 100 +1.5 -10 -2 +2 -3 = 88.5  (fractional quantity on purpose)
  await item({ id: IDS.itemQty, name: 'Examination gloves (M)', category: 'consumable', unit: 'box', currentStock: 88.5, minimumStock: 20, unitCost: 12.345, gtin: '04012345678901', purchaseUnitId: IDS.unitBox, consumptionUnitId: IDS.unitPiece, conversionFactor: 100, trackingType: 'QUANTITY', supplier: 'Synthetic Dental Supply', barcode: 'SKU-GLOVE-M' });
  // QUANTITY item that carries a SOURCE anomaly: active custody (8) exceeds currentStock (5)
  await item({ id: IDS.itemQty2, name: 'Anomaly item', currentStock: 5, minimumStock: 0, trackingType: 'QUANTITY' });
  await item({ id: IDS.itemLot, name: 'Composite resin A2', category: 'consumable', currentStock: 35, minimumStock: 10, unitCost: 80, trackingType: 'LOT', productIdScheme: 'HIBC_LIC_PCN', productIdValue: 'A123PCN01X' });
  await item({ id: IDS.itemSerial, name: 'Titanium implant 4.1x10', category: 'implant', currentStock: 2, minimumStock: 1, unitCost: 900, trackingType: 'SERIALIZED', gtin: '04099999999994' });

  // ── batches ──
  const batch = (o: Record<string, unknown>) => ins(c, 'InventoryBatch', { clinicId: IDS.c1, createdAt: ts(10), updatedAt: ts(40), receivedAt: ts(10), ...o });
  await batch({ id: IDS.lotA, itemId: IDS.itemLot, lotNo: 'LOT-A-001', expiryDate: ts(60 * 24 * 365), manufactureDate: ts(-60 * 24 * 30), quantity: 20, receivedQuantity: 20, unitCost: 80, supplierId: IDS.sup1 });
  await batch({ id: IDS.lotB, itemId: IDS.itemLot, lotNo: 'LOT-B-002', expiryDate: ts(60 * 24 * 400), quantity: 15, receivedQuantity: 15, unitCost: 82.5, supplierId: IDS.sup1, status: 'quarantined', notes: 'held for QA' });
  await batch({ id: IDS.ser1, itemId: IDS.itemSerial, lotNo: 'IMP-LOT-7', serialNo: 'SN-0001', quantity: 1, receivedQuantity: 1, unitCost: 900, supplierId: IDS.sup2 });
  await batch({ id: IDS.ser2, itemId: IDS.itemSerial, lotNo: 'IMP-LOT-7', serialNo: 'SN-0002', quantity: 1, receivedQuantity: 1, unitCost: 900, supplierId: IDS.sup2 });
  await batch({ id: IDS.ser3, itemId: IDS.itemSerial, lotNo: 'IMP-LOT-7', serialNo: 'SN-0003', quantity: 0, receivedQuantity: 1, unitCost: 900, supplierId: IDS.sup2, status: 'depleted' });

  // ── purchase invoice (approved) with lot + serial lines ──
  await ins(c, 'PurchaseInvoice', { id: IDS.inv1, clinicId: IDS.c1, supplierId: IDS.sup2, invoiceNo: 'INV-2026-0001', invoiceDate: ts(8), dueDate: ts(60 * 24 * 30), subtotal: 2700, vatAmount: 486, total: 3186, status: 'approved', documentKey: 'tenant-dir/synthetic/invoice-0001.pdf', approvedAt: ts(9), approvedById: IDS.uManager, createdById: IDS.uManager, receivingLocationId: IDS.locMain, createdAt: ts(8), updatedAt: ts(9) });
  await ins(c, 'PurchaseInvoiceItem', { id: id('c1-invoice-1-line-1'), clinicId: IDS.c1, invoiceId: IDS.inv1, inventoryItemId: IDS.itemSerial, quantity: 3, unitId: IDS.unitPiece, quantityInBaseUnit: 3, unitPrice: 900, vatRate: 18, lineTotal: 2700, batchLotNo: 'IMP-LOT-7', serialNumbers: ['SN-0001', 'SN-0002', 'SN-0003'], expiryDate: ts(60 * 24 * 700), manufactureDate: ts(-60 * 24 * 10), createdAt: ts(8), updatedAt: ts(8) });
  await ins(c, 'SupplierTransaction', { id: id('c1-suptx-1'), clinicId: IDS.c1, supplierId: IDS.sup2, type: 'debit', amount: 3186, currency: 'TRY', description: 'Purchase invoice INV-2026-0001', referenceType: 'purchase_invoice', referenceId: IDS.inv1, dueDate: ts(60 * 24 * 30), createdById: IDS.uManager, createdAt: ts(9) });

  // ── movements (immutable ledger) ──
  const tx = (o: Record<string, unknown>) => ins(c, 'InventoryTransaction', { clinicId: IDS.c1, performedById: IDS.uManager, ...o });
  await tx({ id: IDS.txIn, itemId: IDS.itemQty, type: 'in', quantity: 100, unitCost: 12, reason: 'purchase', referenceType: 'PURCHASE_INVOICE', referenceId: IDS.inv1, createdAt: ts(11), unitId: IDS.unitPiece, quantityInBaseUnit: 100, locationId: IDS.locMain });
  await tx({ id: id('c1-tx-in-frac'), itemId: IDS.itemQty, type: 'in', quantity: 1.5, unitCost: 12, reason: 'purchase', createdAt: ts(12), notes: 'fractional receipt' });
  await tx({ id: IDS.txRecipe, itemId: IDS.itemQty, type: 'out', quantity: 10, unitCost: 12.345, reason: 'treatment_completed', treatmentCaseId: IDS.case1, treatmentPlanProcedureId: IDS.proc1, serviceId: IDS.service1, performedById: IDS.uPractitioner, referenceType: 'PROCEDURE', referenceId: IDS.proc1, createdAt: ts(20), unitId: IDS.unitPiece, quantityInBaseUnit: 10, idempotencyKey: KEY_IDEM });
  await tx({ id: IDS.txManual, itemId: IDS.itemQty, type: 'out', quantity: 2, reason: 'treatment_use', treatmentCaseId: IDS.case1, treatmentPlanProcedureId: IDS.proc2, performedById: IDS.uPractitioner, referenceType: 'PROCEDURE', referenceId: IDS.proc2, createdAt: ts(21), idempotencyKey: 'manual-request-0001', notes: 'extra gloves', locationId: IDS.locMain });
  await tx({ id: IDS.txReversal, itemId: IDS.itemQty, type: 'in', quantity: 2, reason: 'treatment_use_reversal', treatmentCaseId: IDS.case1, treatmentPlanProcedureId: IDS.proc2, referenceType: 'TREATMENT_MATERIAL_REVERSAL', referenceId: IDS.txManual, createdAt: ts(22) });
  await tx({ id: IDS.txPackage, itemId: IDS.itemQty, type: 'out', quantity: 3, reason: 'package_completed', treatmentCaseId: IDS.case1, treatmentPlanProcedureId: IDS.proc2, treatmentPackageId: IDS.package1, packageApplicationId: IDS.packApp1, performedById: IDS.uPractitioner, referenceType: 'PROCEDURE', referenceId: IDS.proc2, createdAt: ts(23) });
  await tx({ id: IDS.txLotIn, itemId: IDS.itemLot, type: 'in', quantity: 35, unitCost: 81, reason: 'purchase', createdAt: ts(13), batchId: IDS.lotA });
  await tx({ id: IDS.txConsumeSer3, itemId: IDS.itemSerial, type: 'out', quantity: 1, reason: 'custody_consume', batchId: IDS.ser3, locationId: IDS.locMain, referenceType: 'CUSTODY_EVENT', referenceId: IDS.evConsume, treatmentCaseId: IDS.case1, treatmentPlanProcedureId: IDS.proc1, performedById: IDS.uPractitioner, createdAt: ts(30) });
  await tx({ id: IDS.txCountAdj, itemId: IDS.itemLot, type: 'adjustment', quantity: -1, reason: 'count_adjustment', batchId: IDS.lotB, referenceType: 'COUNT_SESSION', referenceId: IDS.session1, createdAt: ts(35) });
  await tx({ id: id('c1-tx-adjust'), itemId: IDS.itemQty2, type: 'adjustment', quantity: 5, reason: 'adjustment', createdAt: ts(36) });

  // ── custody: records ──
  const rec = (o: Record<string, unknown>) => ins(c, 'InventoryCustodyRecord', { clinicId: IDS.c1, createdAt: ts(14), updatedAt: ts(40), lastEventAt: ts(40), ...o });
  await rec({ id: IDS.custLotA, itemId: IDS.itemLot, batchId: IDS.lotA, qrCode: 'QR-LOTA', location: 'WAREHOUSE', physicalLocationId: IDS.locMain, quantity: 20 });
  await rec({ id: IDS.custLotBw, itemId: IDS.itemLot, batchId: IDS.lotB, qrCode: 'QR-LOTB-W', location: 'WAREHOUSE', physicalLocationId: IDS.locCabinet, quantity: 10 });
  await rec({ id: IDS.custLotBs, itemId: IDS.itemLot, batchId: IDS.lotB, qrCode: 'QR-LOTB-S', location: 'STAFF', custodianUserId: IDS.uWarehouse, quantity: 5 });
  await rec({ id: IDS.custSer1, itemId: IDS.itemSerial, batchId: IDS.ser1, qrCode: 'QR-SER1', location: 'WAREHOUSE', physicalLocationId: IDS.locMain, quantity: 1 });
  await rec({ id: IDS.custSer2, itemId: IDS.itemSerial, batchId: IDS.ser2, qrCode: 'QR-SER2', location: 'PRACTITIONER', custodianUserId: IDS.uPractitioner, pendingAcceptanceForUserId: IDS.uPractitioner, quantity: 1 });
  await rec({ id: IDS.custSer3, itemId: IDS.itemSerial, batchId: IDS.ser3, qrCode: 'QR-SER3', location: 'CONSUMED', isActive: false, quantity: 1 });
  await rec({ id: IDS.custQty2, itemId: IDS.itemQty2, qrCode: 'QR-QTY2', location: 'WAREHOUSE', quantity: 8 }); // SOURCE ANOMALY: 8 > currentStock 5

  // ── custody: events (append-only), incl. the patient-linked CONSUME ──
  const ev = (o: Record<string, unknown>) => ins(c, 'InventoryCustodyEvent', { clinicId: IDS.c1, quantity: 1, actorUserId: IDS.uWarehouse, ...o });
  await ev({ id: id('c1-ev-receive-ser3'), custodyRecordId: IDS.custSer3, itemId: IDS.itemSerial, batchId: IDS.ser3, type: 'RECEIVE', toLocation: 'WAREHOUSE', toPhysicalLocationId: IDS.locMain, createdAt: ts(15) });
  await ev({ id: id('c1-ev-handover-ser3'), custodyRecordId: IDS.custSer3, itemId: IDS.itemSerial, batchId: IDS.ser3, type: 'HANDOVER', fromLocation: 'WAREHOUSE', toLocation: 'PRACTITIONER', toCustodianUserId: IDS.uPractitioner, requestId: 'handover-req-1', createdAt: ts(25) });
  await ev({ id: IDS.evConsume, custodyRecordId: IDS.custSer3, itemId: IDS.itemSerial, batchId: IDS.ser3, type: 'CONSUME', fromLocation: 'PRACTITIONER', fromCustodianUserId: IDS.uPractitioner, toLocation: 'CONSUMED', actorUserId: IDS.uPractitioner, patientId: IDS.patient1, appointmentId: IDS.appt1, treatmentCaseId: IDS.case1, treatmentPlanProcedureId: IDS.proc1, createdAt: ts(30) });
  await ev({ id: id('c1-ev-override'), custodyRecordId: IDS.custSer2, itemId: IDS.itemSerial, batchId: IDS.ser2, type: 'TRANSFER', fromLocation: 'WAREHOUSE', toLocation: 'PRACTITIONER', toCustodianUserId: IDS.uPractitioner, isOverride: true, overrideReason: 'urgent case', actorUserId: IDS.uManager, createdAt: ts(26) });

  // ── count session (approved) + lines linked to the posted adjustment ──
  await ins(c, 'InventoryCountSession', { id: IDS.session1, clinicId: IDS.c1, status: 'approved', notes: 'monthly count', startedById: IDS.uWarehouse, submittedAt: ts(33), approvedAt: ts(35), approvedById: IDS.uManager, createdAt: ts(32), updatedAt: ts(35), scopeType: 'CLINIC', reconciliationReason: 'broken vial' });
  await ins(c, 'InventoryCountLine', { id: id('c1-count-line-1'), clinicId: IDS.c1, sessionId: IDS.session1, itemId: IDS.itemLot, batchId: IDS.lotB, expectedQuantity: 16, countedQuantity: 15, adjustmentTransactionId: IDS.txCountAdj, createdAt: ts(33), updatedAt: ts(35) });
  await ins(c, 'InventoryCountLine', { id: id('c1-count-line-2'), clinicId: IDS.c1, sessionId: IDS.session1, itemId: IDS.itemQty, expectedQuantity: 88.5, countedQuantity: 88.5, createdAt: ts(33), updatedAt: ts(35) });

  // ── recipes (documentation / kits only) ──
  await ins(c, 'AppointmentTypeMaterial', { id: id('recipe-service-1'), clinicId: IDS.c1, serviceId: IDS.service1, inventoryItemId: IDS.itemQty, quantity: 10, unit: 'piece', updatedAt: ts(5) });
  await ins(c, 'AppointmentTypeMaterial', { id: id('recipe-service-1-optional'), clinicId: IDS.c1, serviceId: IDS.service1, inventoryItemId: IDS.itemLot, quantity: 1, isOptional: true, updatedAt: ts(5) });
  await ins(c, 'TreatmentPackageMaterial', { id: id('recipe-package-1'), clinicId: IDS.c1, packageId: IDS.package1, inventoryItemId: IDS.itemQty, quantity: 3, updatedAt: ts(5) });

  // ── clinic 2 (a second site; the same idempotency key as clinic 1 is legal: unique per clinic) ──
  await ins(c, 'InventoryUnit', { id: IDS.c2Unit, clinicId: IDS.c2, name: 'Adet', abbreviation: 'ad', createdAt: ts(1), updatedAt: ts(1) });
  await ins(c, 'InventoryLocation', { id: IDS.c2Loc, clinicId: IDS.c2, name: 'Ana Depo', normalizedName: 'ana depo', isDefault: true, createdAt: ts(2), updatedAt: ts(2) });
  await ins(c, 'Supplier', { id: IDS.c2Sup, clinicId: IDS.c2, name: 'Synthetic Dental Supply', createdAt: ts(3), updatedAt: ts(3) });
  await ins(c, 'InventoryItem', { id: IDS.c2Item, clinicId: IDS.c2, organizationId: IDS.org, name: 'Examination gloves (M)', currentStock: 40, minimumStock: 5, gtin: '04012345678901', purchaseUnitId: IDS.c2Unit, consumptionUnitId: IDS.c2Unit, conversionFactor: 1, createdAt: ts(4), updatedAt: ts(40) });
  await ins(c, 'InventoryTransaction', { id: IDS.c2Tx, clinicId: IDS.c2, itemId: IDS.c2Item, type: 'in', quantity: 40, reason: 'purchase', performedById: IDS.uManager, createdAt: ts(11), idempotencyKey: KEY_IDEM });
}
