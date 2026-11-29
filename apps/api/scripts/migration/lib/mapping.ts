/**
 * Pure NoraMedi bundle row -> NoraStock row mapping (porting-guide.md "Mapping rules").
 *
 *   clinicId                       -> siteId (via IntegrationSiteLink)
 *   user ids                       -> NoraStock user ids via ExternalIdentity (externalSubject = NoraMedi user id)
 *   patientId                      -> never present; custody events carry the exporter's opaque subjectRef
 *   appointmentId                  -> externalVisitRef
 *   treatmentCaseId                -> externalGroupRef
 *   treatmentPlanProcedureId       -> externalRefType 'treatment_procedure' / externalRefId
 *   packageApplicationId           -> externalRefType 'package_application' / externalRefId
 *   serviceId | treatmentPackageId -> externalServiceRef
 *   any clinical link              -> externalSource 'noramedi'
 * Every source id (items, batches, movements, ...) is preserved 1:1: DHBS 302 / VEM / e-invoice links reference
 * movement ids.
 */
import { createHash } from 'node:crypto';
import type { BundleEntity } from './bundle.js';
import type { Rec } from './pgutil.js';

export const EXTERNAL_SOURCE = 'noramedi';
export const SUBJECT_REF_RE = /^nm1_[0-9a-f]{40}$/;

/** Statuses of custody parcels that are physically gone (terminal; isActive must be false). */
export const TERMINAL_CUSTODY_LOCATIONS = ['CONSUMED', 'LOST', 'DAMAGED', 'EXPIRED'] as const;

/** EXACT derivation shared with the NoraStock federated login (do not change). */
export function syntheticEmail(issuer: string, externalUserId: string, integrationId: string): string {
  const h = createHash('sha256').update(`${issuer}|${externalUserId}`).digest('hex').slice(0, 24);
  return `${h}@${integrationId.slice(0, 8)}.federated.invalid`;
}

export class MappingError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export interface Anomaly {
  code: string;
  entity: string;
  id: string;
  message: string;
}

export interface TargetCtx {
  organizationId: string;
  siteIdByClinic: Map<string, string>;
  /** NoraMedi user id -> NoraStock user id. */
  userIdBySource: Map<string, string>;
}

export interface EntityDef {
  entity: BundleEntity;
  table: string;
  /** Target columns in INSERT order. */
  columns: string[];
  /** Append-only ledger: always compared on every column. */
  ledger: boolean;
  /**
   * Columns compared when the target may legitimately have moved on (post-live). Identity/definition fields that
   * never change after creation. Ledgers ignore this.
   */
  stable: string[];
  map(row: Rec, ctx: TargetCtx, anomalies: Anomaly[]): Rec;
}

function site(ctx: TargetCtx, row: Rec): string {
  const s = ctx.siteIdByClinic.get(row.clinicId);
  if (!s) throw new MappingError('CLINIC_NOT_LINKED', `clinic ${String(row.clinicId)} has no IntegrationSiteLink`);
  return s;
}

function user(ctx: TargetCtx, id: string | null | undefined, required = false): string | null {
  if (id == null) {
    if (required) throw new MappingError('USER_REQUIRED', 'required user reference is null');
    return null;
  }
  const u = ctx.userIdBySource.get(id);
  if (!u) throw new MappingError('USER_UNMAPPED', `user ${id} is not in the bundle/mapping`);
  return u;
}

const pick = (row: Rec, cols: string[]): Rec => Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));

/** Clinical reference mapping of an InventoryTransaction. Exported for unit tests. */
export function mapTransactionRefs(src: Rec, anomalies: Anomaly[]): Rec {
  const procedure: string | null = src.treatmentPlanProcedureId ?? null;
  const application: string | null = src.packageApplicationId ?? null;
  const hasAny = !!(src.treatmentCaseId || procedure || src.serviceId || src.treatmentPackageId || application);
  let refType: string | null = null;
  let refId: string | null = null;
  if (procedure && application) {
    // package_completed movements are linked to the LAST procedure AND the package application. The movement's
    // identity stays the procedure's (DHBS reads by procedure) unless the movement is the package-level one.
    if (src.reason === 'package_completed') {
      refType = 'package_application';
      refId = application;
      if (!(src.referenceType === 'PROCEDURE' && src.referenceId === procedure)) {
        anomalies.push({ code: 'SECONDARY_REF_NOT_REPRESENTABLE', entity: 'transactions', id: src.id, message: 'procedure link not carried (referenceType/referenceId do not hold it)' });
      }
    } else {
      refType = 'treatment_procedure';
      refId = procedure;
      anomalies.push({ code: 'SECONDARY_REF_NOT_REPRESENTABLE', entity: 'transactions', id: src.id, message: 'packageApplicationId not carried (procedure takes precedence)' });
    }
  } else if (procedure) {
    refType = 'treatment_procedure';
    refId = procedure;
  } else if (application) {
    refType = 'package_application';
    refId = application;
  }
  let serviceRef: string | null = src.serviceId ?? src.treatmentPackageId ?? null;
  if (src.serviceId && src.treatmentPackageId && src.serviceId !== src.treatmentPackageId) {
    anomalies.push({ code: 'SECONDARY_REF_NOT_REPRESENTABLE', entity: 'transactions', id: src.id, message: 'both serviceId and treatmentPackageId set; serviceId kept' });
    serviceRef = src.serviceId;
  }
  return {
    externalSource: hasAny ? EXTERNAL_SOURCE : null,
    externalRefType: refType,
    externalRefId: refId,
    externalGroupRef: src.treatmentCaseId ?? null,
    externalServiceRef: serviceRef,
  };
}

const UNIT_COLS = ['id', 'siteId', 'name', 'abbreviation', 'isActive', 'allowsFractionalQuantity', 'createdAt', 'updatedAt'];
const LOCATION_COLS = ['id', 'siteId', 'name', 'normalizedName', 'isActive', 'isDefault', 'createdAt', 'updatedAt'];
const SUPPLIER_COLS = ['id', 'siteId', 'name', 'taxNumber', 'taxOffice', 'contactName', 'phone', 'email', 'address', 'paymentTermDays', 'notes', 'isActive', 'createdAt', 'updatedAt'];
const ITEM_COLS = ['id', 'siteId', 'organizationId', 'name', 'category', 'unit', 'currentStock', 'minimumStock', 'maximumStock', 'unitCost', 'supplier', 'barcode', 'gtin', 'productIdScheme', 'productIdValue', 'notes', 'isActive', 'createdAt', 'updatedAt', 'purchaseUnitId', 'consumptionUnitId', 'conversionFactor', 'trackingType'];
const BATCH_COLS = ['id', 'siteId', 'itemId', 'lotNo', 'serialNo', 'manufacturerBarcode', 'manufactureDate', 'expiryDate', 'quantity', 'receivedQuantity', 'unitCost', 'supplierId', 'receivedAt', 'status', 'recalledAt', 'recallReference', 'notes', 'createdAt', 'updatedAt'];
const INVOICE_COLS = ['id', 'siteId', 'supplierId', 'invoiceNo', 'invoiceDate', 'dueDate', 'subtotal', 'vatAmount', 'total', 'currency', 'status', 'notes', 'documentKey', 'approvedAt', 'approvedById', 'cancelledAt', 'cancelledById', 'cancellationReason', 'createdById', 'createdAt', 'updatedAt', 'receivingLocationId'];
const INVOICE_ITEM_COLS = ['id', 'siteId', 'invoiceId', 'inventoryItemId', 'description', 'quantity', 'unitId', 'quantityInBaseUnit', 'unitPrice', 'vatRate', 'lineTotal', 'batchLotNo', 'serialNo', 'serialNumbers', 'expiryDate', 'manufactureDate', 'createdAt', 'updatedAt'];
const TX_COLS = ['id', 'siteId', 'itemId', 'type', 'quantity', 'unitCost', 'reason', 'performedById', 'notes', 'createdAt', 'unitId', 'quantityInBaseUnit', 'batchId', 'locationId', 'referenceType', 'referenceId', 'externalSource', 'externalRefType', 'externalRefId', 'externalGroupRef', 'externalServiceRef', 'kitId', 'idempotencyKey'];
const CUSTODY_RECORD_COLS = ['id', 'siteId', 'itemId', 'batchId', 'qrCode', 'location', 'physicalLocationId', 'custodianUserId', 'quantity', 'isActive', 'pendingAcceptanceForUserId', 'lastEventAt', 'createdAt', 'updatedAt'];
const CUSTODY_EVENT_COLS = ['id', 'siteId', 'custodyRecordId', 'itemId', 'batchId', 'type', 'fromLocation', 'fromCustodianUserId', 'toLocation', 'toCustodianUserId', 'fromPhysicalLocationId', 'toPhysicalLocationId', 'quantity', 'reason', 'peerCustodyRecordId', 'requestId', 'subjectRef', 'externalSource', 'externalRefType', 'externalRefId', 'externalGroupRef', 'externalVisitRef', 'overrideReason', 'isOverride', 'actorUserId', 'createdAt'];
const COUNT_SESSION_COLS = ['id', 'siteId', 'status', 'notes', 'startedById', 'submittedAt', 'approvedAt', 'approvedById', 'createdAt', 'updatedAt', 'scopeType', 'locationId', 'category', 'reconciliationReason'];
const COUNT_LINE_COLS = ['id', 'siteId', 'sessionId', 'itemId', 'batchId', 'expectedQuantity', 'countedQuantity', 'note', 'createdAt', 'updatedAt', 'adjustmentTransactionId'];
const SUPPLIER_TX_COLS = ['id', 'siteId', 'supplierId', 'type', 'amount', 'currency', 'description', 'referenceType', 'referenceId', 'dueDate', 'createdById', 'createdAt'];

/** FK-safe insertion order. */
export const ENTITY_DEFS: EntityDef[] = [
  { entity: 'units', table: 'InventoryUnit', columns: UNIT_COLS, ledger: false, stable: ['siteId', 'createdAt'],
    map: (r, c) => ({ ...pick(r, UNIT_COLS), siteId: site(c, r) }) },
  { entity: 'locations', table: 'InventoryLocation', columns: LOCATION_COLS, ledger: false, stable: ['siteId', 'createdAt'],
    map: (r, c) => ({ ...pick(r, LOCATION_COLS), siteId: site(c, r) }) },
  { entity: 'suppliers', table: 'Supplier', columns: SUPPLIER_COLS, ledger: false, stable: ['siteId', 'createdAt'],
    map: (r, c) => ({ ...pick(r, SUPPLIER_COLS), siteId: site(c, r) }) },
  { entity: 'items', table: 'InventoryItem', columns: ITEM_COLS, ledger: false, stable: ['siteId', 'organizationId', 'trackingType', 'createdAt'],
    map: (r, c) => ({ ...pick(r, ITEM_COLS), siteId: site(c, r), organizationId: c.organizationId, maximumStock: null }) },
  { entity: 'batches', table: 'InventoryBatch', columns: BATCH_COLS, ledger: false, stable: ['siteId', 'itemId', 'lotNo', 'serialNo', 'receivedQuantity', 'createdAt'],
    map: (r, c) => ({ ...pick(r, BATCH_COLS), siteId: site(c, r) }) },
  { entity: 'purchaseInvoices', table: 'PurchaseInvoice', columns: INVOICE_COLS, ledger: false, stable: ['siteId', 'supplierId', 'invoiceNo', 'invoiceDate', 'createdById', 'createdAt'],
    // documentKey points into NoraMedi's object storage, which is not migrated: carrying a dangling key would be wrong.
    map: (r, c) => ({ ...pick(r, INVOICE_COLS), siteId: site(c, r), documentKey: null,
      approvedById: user(c, r.approvedById), cancelledById: user(c, r.cancelledById), createdById: user(c, r.createdById, true) }) },
  { entity: 'purchaseInvoiceItems', table: 'PurchaseInvoiceItem', columns: INVOICE_ITEM_COLS, ledger: false, stable: ['siteId', 'invoiceId', 'inventoryItemId', 'createdAt'],
    map: (r, c) => ({ ...pick(r, INVOICE_ITEM_COLS), siteId: site(c, r), serialNumbers: r.serialNumbers ?? [] }) },
  { entity: 'transactions', table: 'InventoryTransaction', columns: TX_COLS, ledger: true, stable: [],
    map: (r, c, an) => ({ ...pick(r, TX_COLS), siteId: site(c, r), performedById: user(c, r.performedById, true), kitId: null, ...mapTransactionRefs(r, an) }) },
  { entity: 'countSessions', table: 'InventoryCountSession', columns: COUNT_SESSION_COLS, ledger: false, stable: ['siteId', 'startedById', 'createdAt'],
    map: (r, c) => ({ ...pick(r, COUNT_SESSION_COLS), siteId: site(c, r), startedById: user(c, r.startedById, true), approvedById: user(c, r.approvedById),
      scopeType: r.scopeType === 'CLINIC' ? 'SITE' : r.scopeType }) },
  { entity: 'countLines', table: 'InventoryCountLine', columns: COUNT_LINE_COLS, ledger: false, stable: ['siteId', 'sessionId', 'itemId', 'batchId', 'expectedQuantity', 'createdAt'],
    map: (r, c) => ({ ...pick(r, COUNT_LINE_COLS), siteId: site(c, r) }) },
  { entity: 'custodyRecords', table: 'InventoryCustodyRecord', columns: CUSTODY_RECORD_COLS, ledger: false, stable: ['siteId', 'itemId', 'batchId', 'qrCode', 'createdAt'],
    map: (r, c) => ({ ...pick(r, CUSTODY_RECORD_COLS), siteId: site(c, r), custodianUserId: user(c, r.custodianUserId), pendingAcceptanceForUserId: user(c, r.pendingAcceptanceForUserId) }) },
  { entity: 'custodyEvents', table: 'InventoryCustodyEvent', columns: CUSTODY_EVENT_COLS, ledger: true, stable: [],
    map: (r, c) => {
      if ('patientId' in r) throw new MappingError('RAW_PATIENT_ID', `custody event ${String(r.id)} carries a raw patientId; bundle rejected`);
      const subjectRef: string | null = r.subjectRef ?? null;
      if (subjectRef !== null && !SUBJECT_REF_RE.test(subjectRef)) throw new MappingError('BAD_SUBJECT_REF', `custody event ${String(r.id)} subjectRef is not an nm1_ token`);
      const hasClinical = !!(subjectRef || r.appointmentId || r.treatmentCaseId || r.treatmentPlanProcedureId);
      return {
        ...pick(r, CUSTODY_EVENT_COLS),
        siteId: site(c, r),
        fromCustodianUserId: user(c, r.fromCustodianUserId),
        toCustodianUserId: user(c, r.toCustodianUserId),
        actorUserId: user(c, r.actorUserId, true),
        subjectRef,
        externalSource: hasClinical ? EXTERNAL_SOURCE : null,
        externalRefType: r.treatmentPlanProcedureId ? 'treatment_procedure' : null,
        externalRefId: r.treatmentPlanProcedureId ?? null,
        externalGroupRef: r.treatmentCaseId ?? null,
        externalVisitRef: r.appointmentId ?? null,
      };
    } },
  { entity: 'supplierTransactions', table: 'SupplierTransaction', columns: SUPPLIER_TX_COLS, ledger: true, stable: [],
    map: (r, c) => ({ ...pick(r, SUPPLIER_TX_COLS), siteId: site(c, r), createdById: user(c, r.createdById, true) }) },
];

export const ENTITY_DEF_BY_NAME = new Map(ENTITY_DEFS.map((d) => [d.entity, d]));

// ───────────────────────────── comparison ─────────────────────────────

export function normalizeValue(v: unknown): string | number | boolean | null {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return JSON.stringify(v);
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'boolean') return v;
  return String(v);
}

/** Names of the columns whose value differs between the expected (mapped) row and the actual DB row. */
export function diffFields(expected: Rec, actual: Rec, fields: string[]): string[] {
  const out: string[] = [];
  for (const f of fields) {
    const a = normalizeValue(expected[f]);
    const b = normalizeValue(actual[f]);
    if (a !== b) out.push(f);
  }
  return out;
}

export function terminalLocation(location: string): boolean {
  return (TERMINAL_CUSTODY_LOCATIONS as readonly string[]).includes(location);
}

export const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
/** Quantities compare equal within float noise (the source rounds to <= 4 fraction digits). */
export const sameQty = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
