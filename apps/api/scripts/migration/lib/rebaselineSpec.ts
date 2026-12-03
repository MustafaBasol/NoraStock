/**
 * Static facts of the re-baseline verifier (docs/migration/rebaseline.md). PURE data and tiny pure functions: pinned by
 * test/unit/migration/rebaselineSpec.test.ts so a change to an immutable column set, a ledger sign convention or the write-path table is a
 * reviewed, deliberate act.
 */
import { ENTITY_DEFS } from './mapping.js';
import type { BundleEntity } from './bundle.js';

export const REBASELINE_VERIFIER_VERSION = 'norastock-rebaseline/2';

/** Evidence classes of a baseline (SPEC-011-CORROBORATED-GAP section 1). ORIGINAL_IMPORT is a MigrationImportRun, not a rebaseline run. */
export const EVIDENCE_CLASSES = ['HISTORICAL_BACKUP', 'HISTORICAL_BACKUP_CORROBORATED_GAP'] as const;
export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

/**
 * HARD BOUNDS of the corroborated-gap evidence class. Code constants: NOT configurable, no CLI flag, no env override; pinned by
 * test/unit/migration/rebaselineSpec.test.ts here and by the NoraMedi attestation tests. Justification (docs/migration/rebaseline.md): a
 * pre-deploy backup is taken minutes before a migration step; a gap beyond 1 h / 20 rows is no longer a small, fully cross-checkable window.
 */
export const GAP_ALLOWED_TABLES: readonly string[] = ['InventoryTransaction'];
export const GAP_MAX_ROWS_PER_ORG = 20;
export const GAP_MAX_INTERVAL_MS = 60 * 60 * 1000;
export const REBASELINE_REASONS = ['PRE_ATTESTATION_IMPORT', 'ORIGINAL_BUNDLE_LOST', 'RUN_RECORD_MISSING'] as const;
export type RebaselineReason = (typeof REBASELINE_REASONS)[number];
/** Reasons a REVOKED earlier import run still allows (the run record is gone / its bundle is gone). */
export const REASONS_AFTER_REVOKED_RUN: readonly RebaselineReason[] = ['RUN_RECORD_MISSING', 'ORIGINAL_BUNDLE_LOST'];
export const OPERATOR_REF_RE = /^[A-Za-z0-9._:-]{1,200}$/;
export const AUDIT_ACTION_IMPORT = 'migration.noramedi.import';
export const AUDIT_ACTION_REBASELINE = 'migration.noramedi.rebaseline_recorded';

/** Closed result codes (the first failing check aborts with its code). */
export const REBASELINE_CODES = {
  // refusals (exit 1)
  USAGE: 'REBASELINE_USAGE',
  BUNDLE_INVALID: 'REBASELINE_BUNDLE_INVALID',
  BUNDLE_CHECKSUM_MISMATCH: 'REBASELINE_BUNDLE_CHECKSUM_MISMATCH',
  BUNDLE_NOT_BASELINE: 'REBASELINE_BUNDLE_NOT_BASELINE',
  TARGET_NOT_READY: 'REBASELINE_TARGET_NOT_READY',
  NO_ORIGINAL_IMPORT: 'REBASELINE_NO_ORIGINAL_IMPORT',
  BASELINE_AFTER_IMPORT: 'REBASELINE_BASELINE_AFTER_IMPORT',
  NOT_NEEDED: 'REBASELINE_NOT_NEEDED',
  REASON_NOT_ALLOWED: 'REBASELINE_REASON_NOT_ALLOWED',
  RUN_REVOKED: 'REBASELINE_RUN_REVOKED',
  GAP_TABLE_NOT_ALLOWED: 'REBASELINE_GAP_TABLE_NOT_ALLOWED',
  GAP_TOO_LARGE: 'REBASELINE_GAP_TOO_LARGE',
  GAP_INTERVAL_TOO_LONG: 'REBASELINE_GAP_INTERVAL_TOO_LONG',
  // verification failures (exit 2)
  BASELINE_COUNT_MISMATCH: 'REBASELINE_BASELINE_COUNT_MISMATCH',
  BASELINE_DIGEST_MISMATCH: 'REBASELINE_BASELINE_DIGEST_MISMATCH',
  BUNDLE_UNMAPPABLE: 'REBASELINE_BUNDLE_UNMAPPABLE',
  MISSING_LEGACY_ROW: 'REBASELINE_MISSING_LEGACY_ROW',
  IMMUTABLE_CHANGED: 'REBASELINE_IMMUTABLE_CHANGED',
  UNEXPLAINED_CHANGE: 'REBASELINE_UNEXPLAINED_CHANGE',
  UNAUTHORIZED_ROW: 'REBASELINE_UNAUTHORIZED_ROW',
  UNEXPLAINED_EXTRA: 'REBASELINE_UNEXPLAINED_EXTRA',
  UNAUDITED_WRITE_PATH: 'REBASELINE_UNAUDITED_WRITE_PATH',
  LEDGER_MISMATCH: 'REBASELINE_LEDGER_MISMATCH',
  CONCURRENT_MUTATION: 'REBASELINE_CONCURRENT_MUTATION',
  GAP_INTERVAL_END_MISMATCH: 'REBASELINE_GAP_INTERVAL_END_MISMATCH',
  GAP_ROW_OUT_OF_INTERVAL: 'REBASELINE_GAP_ROW_OUT_OF_INTERVAL',
  GAP_DUPLICATE: 'REBASELINE_GAP_DUPLICATE',
  GAP_DIGEST_MISMATCH: 'REBASELINE_GAP_DIGEST_MISMATCH',
  GAP_NOT_IMPORTED: 'REBASELINE_GAP_NOT_IMPORTED',
  GAP_ROW_MISMATCH: 'REBASELINE_GAP_ROW_MISMATCH',
  GAP_LEDGER_NOT_IMMUTABLE: 'REBASELINE_GAP_LEDGER_NOT_IMMUTABLE',
} as const;
/**
 * The corroborated gap takes the gap rows' VALUES from NoraStock's copy written by the original import (NoraMedi's projection sync may later rewrite
 * type / quantity / unitCost / quantityInBaseUnit of a legacy NoraMedi row, so the live NoraMedi copy is not independent for those columns). That copy is
 * trustworthy only while the ledger is append-only: the trigger must exist and be enabled, and its migration must have been applied BEFORE the original import.
 */
export const GAP_LEDGER_IMMUTABILITY = { trigger: 'ns_append_only_tx', table: 'InventoryTransaction', migration: '20261129070000_integrity_guards' } as const;
export type RebaselineCode = (typeof REBASELINE_CODES)[keyof typeof REBASELINE_CODES];
/** Codes that mean "verification failed" (exit 2); every other code is a refusal / usage error (exit 1). */
export const VERIFICATION_FAILED_CODES: ReadonlySet<string> = new Set([
  REBASELINE_CODES.BASELINE_COUNT_MISMATCH, REBASELINE_CODES.BASELINE_DIGEST_MISMATCH, REBASELINE_CODES.BUNDLE_CHECKSUM_MISMATCH, REBASELINE_CODES.BUNDLE_UNMAPPABLE, REBASELINE_CODES.MISSING_LEGACY_ROW,
  REBASELINE_CODES.IMMUTABLE_CHANGED, REBASELINE_CODES.UNEXPLAINED_CHANGE, REBASELINE_CODES.UNAUTHORIZED_ROW, REBASELINE_CODES.UNEXPLAINED_EXTRA,
  REBASELINE_CODES.UNAUDITED_WRITE_PATH, REBASELINE_CODES.LEDGER_MISMATCH, REBASELINE_CODES.CONCURRENT_MUTATION,
  REBASELINE_CODES.GAP_INTERVAL_END_MISMATCH, REBASELINE_CODES.GAP_ROW_OUT_OF_INTERVAL, REBASELINE_CODES.GAP_DUPLICATE, REBASELINE_CODES.GAP_DIGEST_MISMATCH, REBASELINE_CODES.GAP_NOT_IMPORTED, REBASELINE_CODES.GAP_ROW_MISMATCH, REBASELINE_CODES.GAP_LEDGER_NOT_IMMUTABLE,
]);

// ───────────────────────────── immutable / mutable column sets ─────────────────────────────

export type ImportedEntity = Exclude<BundleEntity, 'clinics' | 'users' | 'userClinicRoles' | 'recipes'>;

export interface EntityColumnSpec {
  table: string;
  /** Must be IDENTICAL in the baseline and in NoraStock (else REBASELINE_IMMUTABLE_CHANGED). */
  immutable: readonly string[];
  /** May differ only when the change is EXPLAINED by an audit row / audited parent (else REBASELINE_UNEXPLAINED_CHANGE). KVKK-redacted columns of non-ledger rows live here. */
  mutable: readonly string[];
  /** KVKK-redacted columns of LEDGER rows: null in every bundle, so they are not compared (the ledger tables are append-only, UPDATE is rejected by a trigger). */
  ignoredRedacted: readonly string[];
}

const colsOf = (entity: string): string[] => ENTITY_DEFS.find((d) => d.entity === entity)!.columns;
const without = (cols: string[], drop: readonly string[]): string[] => cols.filter((c) => !drop.includes(c));

/**
 * Per imported entity. Ledger rows (transactions, custody events, supplier transactions, count lines, invoice items) are fully immutable
 * apart from the redacted columns and TWO derived columns that the code itself fills in later (documented below).
 *
 *   countLines.adjustmentTransactionId  set by the count approval (countService.ts approveCountSession), audited by inventory_count_approved
 *   purchaseInvoiceItems.quantityInBaseUnit  set by the invoice approval (purchasing.ts approvePurchaseInvoice), audited by purchase_invoice.approve
 *   (updatedAt of those two rows moves with them)
 */
export const ENTITY_COLUMN_SPECS: Readonly<Record<ImportedEntity, EntityColumnSpec>> = {
  units: { table: 'InventoryUnit', immutable: ['id', 'siteId', 'createdAt'], mutable: ['name', 'abbreviation', 'isActive', 'allowsFractionalQuantity', 'updatedAt'], ignoredRedacted: [] },
  locations: { table: 'InventoryLocation', immutable: ['id', 'siteId', 'createdAt'], mutable: ['name', 'normalizedName', 'isActive', 'isDefault', 'updatedAt'], ignoredRedacted: [] },
  suppliers: {
    table: 'Supplier', immutable: ['id', 'siteId', 'createdAt'],
    mutable: ['name', 'taxNumber', 'taxOffice', 'contactName', 'phone', 'email', 'address', 'paymentTermDays', 'notes', 'isActive', 'updatedAt'], ignoredRedacted: [],
  },
  items: {
    table: 'InventoryItem', immutable: ['id', 'siteId', 'organizationId', 'createdAt'],
    mutable: ['name', 'category', 'unit', 'currentStock', 'minimumStock', 'maximumStock', 'unitCost', 'supplier', 'barcode', 'gtin', 'productIdScheme', 'productIdValue', 'notes', 'isActive', 'updatedAt', 'purchaseUnitId', 'consumptionUnitId', 'conversionFactor', 'trackingType'],
    ignoredRedacted: [],
  },
  batches: {
    table: 'InventoryBatch',
    immutable: ['id', 'siteId', 'itemId', 'lotNo', 'serialNo', 'manufacturerBarcode', 'manufactureDate', 'expiryDate', 'receivedQuantity', 'unitCost', 'supplierId', 'receivedAt', 'createdAt'],
    mutable: ['quantity', 'status', 'recalledAt', 'recallReference', 'notes', 'updatedAt'], ignoredRedacted: [],
  },
  purchaseInvoices: {
    table: 'PurchaseInvoice', immutable: ['id', 'siteId', 'createdById', 'createdAt'],
    mutable: ['supplierId', 'invoiceNo', 'invoiceDate', 'dueDate', 'subtotal', 'vatAmount', 'total', 'currency', 'status', 'notes', 'documentKey', 'approvedAt', 'approvedById', 'cancelledAt', 'cancelledById', 'cancellationReason', 'updatedAt', 'receivingLocationId'],
    ignoredRedacted: [],
  },
  purchaseInvoiceItems: {
    table: 'PurchaseInvoiceItem',
    immutable: ['id', 'siteId', 'invoiceId', 'inventoryItemId', 'description', 'quantity', 'unitId', 'unitPrice', 'vatRate', 'lineTotal', 'batchLotNo', 'serialNo', 'serialNumbers', 'expiryDate', 'manufactureDate', 'createdAt'],
    mutable: ['quantityInBaseUnit', 'updatedAt'], ignoredRedacted: [],
  },
  transactions: { table: 'InventoryTransaction', immutable: without(colsOf('transactions'), ['notes']), mutable: [], ignoredRedacted: ['notes'] },
  countSessions: {
    table: 'InventoryCountSession', immutable: ['id', 'siteId', 'startedById', 'scopeType', 'locationId', 'category', 'createdAt'],
    mutable: ['status', 'notes', 'submittedAt', 'approvedAt', 'approvedById', 'updatedAt', 'reconciliationReason'], ignoredRedacted: [],
  },
  countLines: {
    table: 'InventoryCountLine', immutable: ['id', 'siteId', 'sessionId', 'itemId', 'batchId', 'expectedQuantity', 'countedQuantity', 'createdAt'],
    mutable: ['adjustmentTransactionId', 'updatedAt'], ignoredRedacted: ['note'],
  },
  custodyRecords: {
    table: 'InventoryCustodyRecord', immutable: ['id', 'siteId', 'itemId', 'batchId', 'qrCode', 'createdAt'],
    mutable: ['location', 'physicalLocationId', 'custodianUserId', 'quantity', 'isActive', 'pendingAcceptanceForUserId', 'lastEventAt', 'updatedAt'], ignoredRedacted: [],
  },
  custodyEvents: { table: 'InventoryCustodyEvent', immutable: without(colsOf('custodyEvents'), ['reason', 'overrideReason', 'externalVisitRef']), mutable: [], ignoredRedacted: ['reason', 'overrideReason', 'externalVisitRef'] },
  supplierTransactions: { table: 'SupplierTransaction', immutable: without(colsOf('supplierTransactions'), ['description']), mutable: [], ignoredRedacted: ['description'] },
};

/** Entities with a per-clinic digest in the signed attestation (MIGRATION_PROBE_TABLES order is kept by importRun.PROBE_TABLE_ENTITIES). */
export const NON_PROBE_ENTITIES: readonly ImportedEntity[] = ['units', 'custodyEvents', 'countLines', 'purchaseInvoiceItems', 'supplierTransactions'];

// ───────────────────────────── ledger sign conventions ─────────────────────────────

/**
 * NoraStock's own convention (test/db/stock-core/ledgerProperty.test.ts applyRow; reversal.ts / purchasing.ts use `quantityInBaseUnit ?? quantity`):
 *   'in'         +(quantityInBaseUnit ?? quantity)
 *   'out'        -(quantityInBaseUnit ?? quantity)
 *   'adjustment' an ABSOLUTE SET (routes/inventory.ts, countService.ts): the row alone does not carry a signed delta. The delta is taken from the
 *                audit row that explains it: manual adjustment -> metadata.resultingStock - metadata.previousStock; count approval ->
 *                metadata.lines[transactionId].variance (= counted - expected; the count writes with a compare-and-swap on `expected`).
 * A batch-linked row moves its batch by the same signed delta.
 */
export function signedDeltaOfPlainMovement(type: string, quantity: number, quantityInBaseUnit: number | null): number | null {
  const q = quantityInBaseUnit ?? quantity;
  if (type === 'in') return q;
  if (type === 'out') return -q;
  return null; // 'adjustment' (needs audit evidence) or an unknown type
}

/**
 * Effect of ONE custody event on the per-(item, batch, location-label) custody quantity (custodyService.ts). Returns null when the event
 * is of a shape this verifier does not model (-> REBASELINE_UNEXPLAINED_EXTRA, never silently ignored).
 *   RECEIVE                     +qty at toLocation
 *   TRANSFER/HANDOVER/RETURN/CONSUME/LOST/DAMAGED/EXPIRED/COUNT/...  -qty at fromLocation, +qty at toLocation (zero when both labels are equal:
 *                               a partial-split SOURCE event, LOCATION_TRANSFER and RECALL do not move quantity between location labels)
 *   ADJUSTMENT                  by reason: UNIT_MATERIALIZE_SOURCE: and purchase_invoice_cancellation: -qty at fromLocation;
 *                               UNIT_MATERIALIZE_UNIT: +qty at toLocation
 */
export function custodyEventEffects(e: { type: string; fromLocation: string | null; toLocation: string | null; quantity: number; reason: string | null }): Array<{ location: string; qty: number }> | null {
  const out: Array<{ location: string; qty: number }> = [];
  if (e.type === 'ADJUSTMENT') {
    const r = e.reason ?? '';
    if (r.startsWith('UNIT_MATERIALIZE_SOURCE:') || r.startsWith('purchase_invoice_cancellation:')) return e.fromLocation ? [{ location: e.fromLocation, qty: -e.quantity }] : null;
    if (r.startsWith('UNIT_MATERIALIZE_UNIT:')) return e.toLocation ? [{ location: e.toLocation, qty: e.quantity }] : null;
    return null;
  }
  if (e.type === 'RECEIVE') return e.toLocation ? [{ location: e.toLocation, qty: e.quantity }] : null;
  if (!e.fromLocation || !e.toLocation) return null;
  if (e.fromLocation !== e.toLocation) {
    out.push({ location: e.fromLocation, qty: -e.quantity }, { location: e.toLocation, qty: e.quantity });
  }
  return out;
}

// ───────────────────────────── write-path / audit table (docs §2.1) ─────────────────────────────

/** LEDGER_REPLAY: no audit row, but the rows are APPEND-ONLY ledger rows that are accepted only under the six ledger conditions + exact replay (docs section 5). SELF_HEAL: deterministic-shape row. */
export type PathStatus = 'AUDITED' | 'DERIVED' | 'UNAUDITED' | 'LEDGER_REPLAY' | 'SELF_HEAL';
export interface WritePath {
  id: string;
  status: PathStatus;
  /** Source of the write (verified against the code when this table was written). */
  source: string;
  tables: readonly string[];
  /** AuditLog action(s) the path writes ([] when none). */
  auditActions: readonly string[];
  /** How a row/change is tied to its audit row (or, for DERIVED, to which explained parent). */
  reference: string;
}

/**
 * EVERY NoraStock write path that creates or updates rows of the imported entities. Status:
 *   AUDITED   the path writes its own AuditLog row; rows reference it via entityId or a metadata key (reference column);
 *   DERIVED   no audit row of its own, but the rows are tied through a stored reference (referenceType/referenceId, reason anchor, FK) to an
 *             AUDITED parent / ledger row that is itself explained;
 *   UNAUDITED no audit row and no audited parent: rows of this path can NEVER be explained -> REBASELINE_UNAUDITED_WRITE_PATH:<id>.
 * An UNAUDITED path is a finding about NoraStock, not something the verifier may whitelist.
 */
export const WRITE_PATHS: readonly WritePath[] = [
  { id: 'item_create', status: 'AUDITED', source: 'routes/inventory.ts POST /inventory', tables: ['InventoryItem', 'InventoryBatch', 'InventoryTransaction'], auditActions: ['inventory_item_created'], reference: 'entityId = item id; opening batch/transaction tied through item id + metadata.openingStock' },
  { id: 'item_update', status: 'AUDITED', source: 'routes/inventory.ts PUT /inventory/:id', tables: ['InventoryItem'], auditActions: ['inventory_item_updated', 'inventory_item_deactivated', 'inventory_item_reactivated'], reference: 'entityId = item id; metadata.changedFields lists the changed columns' },
  { id: 'item_identity_map', status: 'AUDITED', source: 'routes/inventoryScan.ts', tables: ['InventoryItem'], auditActions: ['inventory_item_identity_mapped'], reference: 'entityId = item id (gtin / productIdScheme / productIdValue)' },
  { id: 'manual_stock_movement', status: 'AUDITED', source: 'routes/inventory.ts POST /inventory/:id/transactions (out / adjustment below stock)', tables: ['InventoryTransaction', 'InventoryItem', 'InventoryBatch', 'InventoryCustodyRecord', 'InventoryCustodyEvent'], auditActions: ['inventory_manual_stock_movement'], reference: 'entityId = transaction id; metadata.transactionId / custodyEventIds / custodyRecordIds; custody events carry reason MANUAL_STOCK_OUT:<transactionId>:' },
  { id: 'manual_adjustment', status: 'AUDITED', source: 'routes/inventory.ts POST /inventory/:id/transactions (adjustment)', tables: ['InventoryTransaction', 'InventoryItem'], auditActions: ['inventory_adjustment'], reference: 'entityId = transaction id; metadata.previousStock / resultingStock give the signed delta' },
  { id: 'manual_stock_in', status: 'LEDGER_REPLAY', source: 'routes/inventory.ts POST /inventory/:id/transactions (type in)', tables: ['InventoryTransaction', 'InventoryItem'], auditActions: [], reference: 'none: a manual stock-in writes the ledger row and the stock increment but no AuditLog row' },
  { id: 'lot_receive', status: 'LEDGER_REPLAY', source: 'routes/inventoryBatches.ts POST /inventory/:id/batches (receive)', tables: ['InventoryBatch', 'InventoryTransaction', 'InventoryItem'], auditActions: [], reference: 'none: a lot/serial receipt writes batch + ledger + stock + weighted cost but no AuditLog row' },
  { id: 'batch_status', status: 'AUDITED', source: 'routes/inventoryBatches.ts quarantine / release', tables: ['InventoryBatch'], auditActions: ['inventory_batch_quarantined', 'inventory_batch_released'], reference: 'entityId = batch id' },
  { id: 'recall', status: 'AUDITED', source: 'routes/inventoryRecall.ts', tables: ['InventoryBatch', 'InventoryCustodyEvent'], auditActions: ['inventory_recall_registered'], reference: 'metadata.batchIds (entityId = first batch); RECALL events tied through batchId' },
  { id: 'integration_consume', status: 'AUDITED', source: 'services/consumption/consume.ts (POST /integration/v1/consume)', tables: ['InventoryTransaction', 'InventoryItem'], auditActions: ['stock.consumed'], reference: 'entityId = FIRST movement id; the other movements of the call share the idempotencyKey prefix (<scope>:<key>:<itemId>)' },
  { id: 'reservation_commit', status: 'AUDITED', source: 'services/consumption/reservations.ts commitReservation', tables: ['InventoryTransaction', 'InventoryItem'], auditActions: ['stock.reservation.committed'], reference: 'entityId = reservation group id = transaction.referenceId (referenceType RESERVATION)' },
  { id: 'integration_reversal', status: 'AUDITED', source: 'services/consumption/reversal.ts (POST /integration/v1/reversals)', tables: ['InventoryTransaction', 'InventoryItem'], auditActions: ['stock.movement.reversed'], reference: 'entityId = reversal transaction id' },
  { id: 'count_session', status: 'AUDITED', source: 'routes/inventoryCount.ts + services/inventory/countService.ts', tables: ['InventoryCountSession', 'InventoryCountLine'], auditActions: ['inventory_count_started', 'inventory_count_submitted', 'inventory_count_cancelled'], reference: 'entityId = session id; lines (created / edited while open) are tied through sessionId' },
  { id: 'count_approval', status: 'AUDITED', source: 'services/inventory/countService.ts approveCountSession', tables: ['InventoryCountSession', 'InventoryCountLine', 'InventoryTransaction', 'InventoryItem', 'InventoryBatch'], auditActions: ['inventory_count_approved'], reference: 'entityId = session id; metadata.lines[{lineId, transactionId, variance}]; transactions reference the session (referenceType COUNT_SESSION)' },
  { id: 'purchase_invoice_draft', status: 'AUDITED', source: 'routes/purchaseInvoices.ts POST / PUT', tables: ['PurchaseInvoice', 'PurchaseInvoiceItem'], auditActions: ['purchase_invoice.create', 'purchase_invoice.update'], reference: 'entityId = invoice id; metadata.total (and itemsReplaced); items tied through invoiceId' },
  { id: 'purchase_invoice_approve', status: 'AUDITED', source: 'services/inventory/purchasing.ts approvePurchaseInvoice', tables: ['PurchaseInvoice', 'PurchaseInvoiceItem', 'InventoryBatch', 'InventoryTransaction', 'InventoryItem', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'SupplierTransaction'], auditActions: ['purchase_invoice.approve'], reference: 'entityId = invoice id; transactions reference it (referenceType PURCHASE_INVOICE), RECEIVE events carry reason purchase_invoice:<id>, supplier debit carries referenceId' },
  { id: 'purchase_invoice_cancel', status: 'AUDITED', source: 'services/inventory/purchasing.ts cancelPurchaseInvoice', tables: ['PurchaseInvoice', 'InventoryBatch', 'InventoryTransaction', 'InventoryItem', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'SupplierTransaction'], auditActions: ['purchase_invoice.cancel'], reference: 'entityId = invoice id; reversal transactions / ADJUSTMENT events (reason purchase_invoice_cancellation:<id>) / supplier credit carry it' },
  { id: 'supplier', status: 'AUDITED', source: 'routes/suppliers.ts', tables: ['Supplier'], auditActions: ['supplier.create', 'supplier.update'], reference: 'entityId = supplier id' },
  { id: 'unit', status: 'AUDITED', source: 'routes/inventoryUnits.ts', tables: ['InventoryUnit'], auditActions: ['inventory_unit_created', 'inventory_unit_updated', 'inventory_unit_deactivated'], reference: 'entityId = unit id' },
  { id: 'location', status: 'AUDITED', source: 'routes/inventoryLocations.ts', tables: ['InventoryLocation'], auditActions: ['inventory_location_created', 'inventory_location_updated', 'inventory_location_deactivated', 'inventory_location_default_changed'], reference: 'entityId = location id; the default flag flips on the previous default too (same site)' },
  { id: 'location_default_selfheal', status: 'SELF_HEAL', source: 'services/inventory/locationService.ts ensureDefaultLocationInTx (runs on GET locations and other reads)', tables: ['InventoryLocation'], auditActions: [], reference: 'none: the default "Main Warehouse" row is created on first need without an audit row' },
  { id: 'custody_override', status: 'AUDITED', source: 'services/inventory/custodyService.ts applyTransition / applyMovementOrSplit (isOverride)', tables: ['InventoryCustodyRecord', 'InventoryCustodyEvent'], auditActions: ['inventory_custody_override'], reference: 'entityId = custody record id (single) / each of source+destination record (split); metadata.custodyEventId / counterpartCustodyEventId; matched on record + type + from/to' },
  { id: 'custody_materialize', status: 'AUDITED', source: 'services/inventory/custodyService.ts applyUnitMaterialization', tables: ['InventoryCustodyRecord', 'InventoryCustodyEvent'], auditActions: ['inventory_custody_units_materialized'], reference: 'entityId = source record; metadata.requestId / createdCustodyRecordIds; events carry reason UNIT_MATERIALIZE_SOURCE:<requestId> / UNIT_MATERIALIZE_UNIT:<requestId>:<source>' },
  { id: 'custody_transition', status: 'LEDGER_REPLAY', source: 'services/inventory/custodyService.ts transfer / handover / accept / return / consume / lost / damaged / expired / location transfer / partial split (NOT isOverride)', tables: ['InventoryCustodyRecord', 'InventoryCustodyEvent'], auditActions: [], reference: 'none: only an isOverride event gets an AuditLog row; an ordinary transition (including the SPLIT_SOURCE / SPLIT_DEST pair of a partial move) has none' },
  { id: 'custody_consume', status: 'LEDGER_REPLAY', source: 'services/inventory/custodyService.ts consumeCustody / approveLossReport (stock-moving custody exits)', tables: ['InventoryTransaction', 'InventoryItem', 'InventoryBatch', 'InventoryCustodyEvent'], auditActions: [], reference: 'none: the ledger row references the custody event (referenceType CUSTODY_EVENT) but neither is audited unless the event is an override' },
  { id: 'excel_import', status: 'UNAUDITED', source: 'services/inventory/inventoryImport.ts', tables: ['InventoryItem', 'InventoryBatch', 'InventoryTransaction'], auditActions: [], reference: 'only a per-run SUMMARY row (action inventory_import) (counts, entityId = site id) written OUTSIDE the transaction by a never-throwing writer: it names no row, so imported rows cannot be explained by it' },
];

/** Path ids verified by ledger replay instead of by audit. */
export const LEDGER_REPLAY_PATH_IDS: readonly string[] = WRITE_PATHS.filter((p) => p.status === 'LEDGER_REPLAY').map((p) => p.id);

/** Deterministic shape of ensureDefaultLocationInTx (services/inventory/locationService.ts, DEFAULT_LOCATION_NAME). */
export const SELF_HEAL_LOCATION = { name: 'Main Warehouse', normalizedName: 'main warehouse', isActive: true, isDefault: true } as const;

/** Shapes of the append-only ledger rows the LEDGER_REPLAY paths produce (condition 5). */
export const LEDGER_CUSTODY_EVENT_TYPES: readonly string[] = ['TRANSFER', 'HANDOVER', 'RETURN', 'CONSUME', 'LOST', 'DAMAGED', 'EXPIRED', 'LOCATION_TRANSFER', 'RECEIVE', 'RECALL', 'COUNT'];
export const LEDGER_TRANSACTION_SHAPES: readonly string[] = ['in:none', 'in:STOCK_MOVEMENT_REQUEST', 'in:batch', 'out:CUSTODY_EVENT'];
/** Custody locations whose records are inactive (custodyStateMachine isTerminalLocation). */
export const TERMINAL_CUSTODY_LOCATIONS: readonly string[] = ['CONSUMED', 'LOST', 'DAMAGED', 'EXPIRED'];

export const UNAUDITED_PATH_IDS: readonly string[] = WRITE_PATHS.filter((p) => p.status === 'UNAUDITED').map((p) => p.id);
