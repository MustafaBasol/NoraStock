/**
 * inventoryApiTypes.ts — TypeScript shapes for the EPIC-05 backend endpoints
 * this workstream (WS-G, clinic frontend) builds against.
 *
 * Scan (2.1), custody (2.2), suppliers and purchase invoices (2.3) below are
 * copied from the ACTUAL backend route/service code the other workstreams
 * landed in this same shared checkout while this frontend was being built
 * (server/src/routes/inventoryScan.ts, inventoryCustody.ts, suppliers.ts,
 * purchaseInvoices.ts, services/inventory/custodyService.ts,
 * scanResolver.ts) — reconciled, not guessed.
 *
 * Batch/expiry (2.4) and treatment-costing (2.6) had not landed yet at the
 * time this frontend was built, so those two sections remain this
 * workstream's best-guess assumption — see the WS-G report for what to
 * reconcile once WS-D/WS-F land.
 */

import type { CustodyLocation } from './custodyLabels';

export type { CustodyLocation };

// ── 2.1 Scan — POST /api/inventory/scan/resolve, /api/inventory/scan/batch-resolve ──
// Mirrors server/src/services/inventory/scanResolver.ts's ScanMatch exactly.
// Note: resolve does NOT return display fields (item name, location,
// custodian) — only ids. The frontend follows up with GET
// /inventory/custody/:id (below) when a custodyRecordId comes back, to get
// something to show the user.

/**
 * EPIC-05-GS1-UDI-001 — the decoded GS1/UDI package metadata a scan carries
 * back. Mirrors server/src/services/inventory/scanResolver.ts's Gs1ParsedDto.
 *
 * `gtin` is always the CANONICAL GTIN-14 (zero-padded, check digit verified)
 * — never the raw digits that happened to be on the carrier — so a DataMatrix
 * and the EAN-13 printed beside it produce the same string here.
 * `unsupportedAi` names an application identifier the package carries that the
 * parser deliberately does not interpret; the fields it did decode are still
 * exact, because each is validated as it is read.
 */
export interface Gs1Parsed {
  gtin: string | null;
  lot: string | null;
  /** AI (11), ISO-8601. */
  manufactureDate: string | null;
  /** AI (17), ISO-8601. */
  expiryDate: string | null;
  serial: string | null;
  unsupportedAi: string | null;
}

/**
 * EPIC-05-AIDC-001E (base) / R1 (expiry date) / R2 (manufacture date,
 * quantity) — the decoded HIBC/HIBCC package metadata a scan carries back.
 * Mirrors server/src/services/inventory/scanResolver.ts's HibcParsedDto.
 * Deliberately its OWN shape, not folded into `Gs1Parsed`: HIBC never
 * produces a GTIN (no non-GTIN product-identifier column exists in this
 * schema — see hibc.ts's THE BLOCKER), so `lic`/`pcn`/`unitOfMeasure` replace
 * `gtin` rather than reusing a field that would be permanently null.
 * `lic`/`pcn`/`unitOfMeasure` are always present together on a decode;
 * `lot`/`serial` mirror the secondary structure (serial may also arrive from
 * a supplemental `/S`, R2), at most one non-null pairing with lot.
 * `expiryDate`/`manufactureDate` are ISO-8601 like `Gs1Parsed`'s own dates,
 * `null` when hibc.ts decoded neither. `quantity` (R2) is DISPLAY-ONLY
 * package metadata — see hibc.ts's QUANTITY MAPPING POLICY; no code path
 * maps it onto a received stock quantity.
 */
export interface HibcParsed {
  lic: string;
  pcn: string;
  unitOfMeasure: string;
  lot: string | null;
  serial: string | null;
  expiryDate: string | null;
  manufactureDate: string | null;
  quantity: number | null;
}

/**
 * EPIC-05-GS1-UDI-001 extended this union ADDITIVELY: the five original
 * variants keep their exact shapes and gain an optional `parsed`, so code
 * written against the previous contract still compiles and still behaves.
 * `gs1_unmapped` is the one new variant — a package we fully understood whose
 * GTIN no product in this clinic claims yet.
 *
 * EPIC-05-AIDC-001E adds `hibcParsed` the same way, additively, on every
 * variant except `gs1_unmapped` (HIBC never produces a GTIN, so it never
 * reaches that variant).
 *
 * EPIC-05-AIDC-001F adds `hibc_unmapped` — the HIBC sibling of
 * `gs1_unmapped`: a decoded HIBC identity (LIC+PCN+unit-of-measure) no
 * product in this clinic claims yet — and a third `matchedBy: 'hibcIdentity'`
 * value on `item_barcode`, meaning the new `productIdScheme`/`productIdValue`
 * pair matched, never the legacy `barcode` column.
 *
 * EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section H) adds `ambiguous_serial`: the
 * scanned serial number matches more than one physical unit belonging to
 * DIFFERENT products (serialNo is unique only within one item — see
 * scanResolver.ts's own note). It carries no single `itemId` — deliberately
 * NOT resolved to an arbitrary one of the candidates.
 */
export type ScanMatch =
  | { kind: 'custody_qr'; custodyRecordId: string; itemId: string; batchId: string | null; parsed?: Gs1Parsed; hibcParsed?: HibcParsed }
  | { kind: 'batch_serial'; batchId: string; itemId: string; custodyRecordId: string | null; parsed?: Gs1Parsed; hibcParsed?: HibcParsed }
  | { kind: 'batch_barcode'; batchId: string; itemId: string; custodyRecordId: string | null; parsed?: Gs1Parsed; hibcParsed?: HibcParsed }
  | { kind: 'item_barcode'; itemId: string; matchedBy?: 'gtin' | 'barcode' | 'hibcIdentity'; parsed?: Gs1Parsed; hibcParsed?: HibcParsed }
  | { kind: 'gs1_unmapped'; parsed: Gs1Parsed }
  | { kind: 'hibc_unmapped'; hibcParsed: HibcParsed }
  | { kind: 'ambiguous_serial'; serialNo: string; candidates: Array<{ batchId: string; itemId: string }> }
  | { kind: 'not_found'; hibcParsed?: HibcParsed };

// ── 2.2 Custody — server/src/services/inventory/custodyService.ts ────────────
// GET /api/inventory/custody and /api/inventory/custody/mine both return a
// raw ARRAY of these (not wrapped in `{ records: [...] }`).

export interface CustodyRecordDto {
  id: string;
  clinicId: string;
  itemId: string;
  batchId: string | null;
  qrCode: string;
  location: CustodyLocation;
  /** EPIC-05-INV-WAREHOUSE-001 — set only while `location === 'WAREHOUSE'`. */
  physicalLocationId: string | null;
  custodianUserId: string | null;
  quantity: number;
  isActive: boolean;
  /** Set while a HANDOVER is awaiting the named user's POST /custody/accept. */
  pendingAcceptanceForUserId: string | null;
  lastEventAt: string;
  item: { id: string; name: string; trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED'; unit: string };
  batch: { id: string; lotNo: string | null; serialNo: string | null; expiryDate: string | null } | null;
  custodian: { id: string; firstName: string; lastName: string } | null;
}

/**
 * Every custody mutation (transfer/handover/accept/return/consume/loss) is a
 * BATCH call — POST body `{ custodyRecordIds: string[] }` — and always
 * responds `{ results: CustodyMutationResult[] }`, one entry per parcel, even
 * for a single-id call. HTTP status is 200 when every parcel succeeded, 207
 * when the batch is a mix (never a hard failure just because one scanned
 * parcel couldn't transition — US-05.5).
 */
/**
 * The raw (relation-free) shape a split's reduced SOURCE record comes back
 * as — a plain `inventoryCustodyRecord.update()` result, unlike `record`
 * above which is always the fully-populated CustodyRecordDto shape.
 */
export interface CustodySourceRemainderDto {
  id: string;
  quantity: number;
  location: CustodyLocation;
  custodianUserId: string | null;
}

/**
 * EPIC-05-TRACE-UNIT-001-R5 — GET /inventory/custody/label-groups.
 *
 * ONE labelable warehouse group: a PRODUCT for QUANTITY stock, a PRODUCT +
 * BATCH for LOT/SERIALIZED stock. This is the product-level answer to "how
 * many stickers does this still need", and it is deliberately NOT a list of
 * parcels — the whole point of R5 is that unlabeled stock may have no parcel
 * row to list yet.
 *
 * The three quantities always satisfy
 *   warehousePhysicalQuantity === labeledQuantity + unlabeledQuantity
 * except under pre-existing custody/stock drift, which the server reports
 * honestly as `reconciled: false` rather than papering over.
 */
export interface WarehouseLabelGroupDto {
  groupKey: string;
  itemId: string;
  itemName: string;
  unit: string | null;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
  isExpired: boolean;
  /** "Depoda" — on the warehouse shelf right now. */
  warehousePhysicalQuantity: number;
  /** "Kayıtlı etiket" — quantity already carrying its own persisted NM-* code. */
  labeledQuantity: number;
  /** How many stickers that is. Differs from the quantity for a fractional container. */
  labeledIdentityCount: number;
  /** "Yeni / etiketsiz" — aggregateQuantity + unbackedQuantity. */
  unlabeledQuantity: number;
  /** The unlabeled part sitting under an aggregate parcel code. */
  aggregateQuantity: number;
  /** The unlabeled part with no custody row at all. */
  unbackedQuantity: number;
  /** False signals pre-existing custody/stock drift, never a client error. */
  reconciled: boolean;
  /** Labels a NEW print would produce. */
  newLabelCount: number;
  /** Labels an EXISTING (reprint) would produce. */
  existingLabelCount: number;
}

/**
 * EPIC-05-TRACE-UNIT-001-R5 — GET /inventory/custody/summary. One row per
 * product (per batch for LOT/SERIALIZED), aggregated in the database over
 * EVERY active custody row, not over the capped page the row list returns.
 */
export interface CustodySummaryRowDto {
  groupKey: string;
  itemId: string;
  itemName: string;
  unit: string | null;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
  totalActiveQuantity: number;
  warehouseQuantity: number;
  /** STAFF + PRACTITIONER — "Zimmetli". */
  assignedQuantity: number;
  inTransitQuantity: number;
  returnPendingQuantity: number;
  /** How many physical custody rows this one line aggregates. */
  recordCount: number;
  custodians: Array<{
    userId: string;
    firstName: string | null;
    lastName: string | null;
    quantity: number;
  }>;
}

export type CustodyMutationResult =
  | {
      custodyRecordId: string;
      ok: true;
      record: CustodyRecordDto;
      event: { id: string };
      /**
       * Present ONLY when a partial-quantity transfer split the record
       * (EPIC-05-UX-CONV-001, custody-chain operational-flow correction):
       * `record` above is the NEW destination record (its id differs from
       * `custodyRecordId`, which stays the original SOURCE id), and
       * `sourceRecord` is the source's own updated (reduced-quantity) row.
       * A full transfer never carries this field — `record.id ===
       * custodyRecordId` and nothing was split.
       */
      sourceRecord?: CustodySourceRemainderDto;
    }
  | { custodyRecordId: string; ok: false; code: string; message: string };

/**
 * GET /api/inventory/custody/assignable-stock/:itemId —
 * EPIC-05-CUSTODY-QUANTITY-001. How much of this item's warehouse stock has
 * NO InventoryCustodyRecord backing it, and may therefore be assigned to a
 * staff member through POST /inventory/custody/assign-from-stock.
 *
 * `unmaterializedWarehouseStock` is `currentStock - heldOutsideWarehouse -
 * warehouseCustodyQuantity`, clamped at 0 — the exact quantity the bridge
 * may materialize, and never a unit more (see
 * server/src/services/inventory/stockAvailability.ts). It is READ OUTSIDE
 * ANY LOCK and is stale the instant it arrives: treat it as the maximum the
 * UI may OFFER, never as a guarantee. The backend re-derives it under a FOR
 * UPDATE lock and is the only authority on whether an assignment succeeds.
 *
 * `assignableFromStock` is false for LOT/SERIALIZED items — a lot/serial
 * parcel's identity is its batch, so an anonymous `currentStock` remainder
 * cannot be attributed to one. Those tracking types keep the pre-existing
 * record-based transfer path unchanged.
 */
export interface AssignableWarehouseStockDto {
  itemId: string;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  currentStock: number;
  heldOutsideWarehouse: number;
  warehouseCustodyQuantity: number;
  unmaterializedWarehouseStock: number;
  assignableFromStock: boolean;
  /**
   * EPIC-05-TRACE-UNIT-001 — the lot/serial parcels a LOT/SERIALIZED item may
   * currently be assigned FROM. Always empty for a QUANTITY item, whose stock
   * has no per-parcel identity by design.
   *
   * A LOT assignment must NAME one of these: the backend never infers which
   * lot an anonymous `currentStock` remainder belongs to, so the identity is
   * supplied by the operator and carried onto the materialized parcel.
   */
  lots: AssignableLotDto[];
}

/** One lot/serial parcel offered by the assignment probe. */
export interface AssignableLotDto {
  batchId: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
  status: string;
  batchQuantity: number;
  custodyQuantity: number;
  /** What may still be materialized from this lot — already clamped by the item's own remainder. */
  unmaterializedQuantity: number;
  isExpired: boolean;
  /** False when expired, not `active`, or fully materialized. The UI must not offer it. */
  assignable: boolean;
}

/**
 * POST /api/inventory/custody/assign-from-stock — NOT the
 * `{ results: [...] }` batch envelope every custody mutation uses. This
 * contract names ONE item and ONE quantity, so it answers with the single
 * assignment it made (or, on a `requestId` retry, the one it already made).
 *
 * `replayed: true` means the call was an idempotent retry matched on the
 * caller's `requestId`: nothing new was written and `custodyRecordId` is the
 * record the ORIGINAL request created. Render it as a success, never as a
 * second assignment.
 */
export interface StockAssignmentResultDto {
  custodyRecordId: string;
  itemId: string;
  quantity: number;
  toCustodianUserId: string;
  replayed: boolean;
}

/**
 * GET /api/inventory/custody/assigned-to-me/:id — the ownership-scoped
 * fallback for a recipient with no inventory.* permission at all
 * (RECEPTIONIST/BILLING, EPIC-05-UX-CONV-001 PR #555 review). Deliberately a
 * narrower projection than CustodyRecordDto: no custodianUserId, no
 * pendingAcceptanceForUserId, no isActive/qrCode — this is a read-only
 * "what did I just get handed" view, not a custody-management surface.
 */
export interface AssignedCustodyRecordDto {
  id: string;
  clinicId: string;
  quantity: number;
  location: CustodyLocation;
  lastEventAt: string;
  item: { id: string; name: string; trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED'; unit: string };
  batch: { lotNo: string | null; serialNo: string | null; expiryDate: string | null } | null;
}

export interface CustodyDetailDto {
  record: CustodyRecordDto & { pendingAcceptanceFor: { id: string; firstName: string; lastName: string } | null };
  events: {
    id: string;
    type: string;
    fromLocation: string | null;
    fromCustodianUserId: string | null;
    toLocation: string;
    toCustodianUserId: string | null;
    quantity: number;
    reason: string | null;
    isOverride: boolean;
    overrideReason: string | null;
    actorUserId: string;
    createdAt: string;
    /**
     * EPIC-05-UX-CONV-001D — staff display names for the three participation
     * roles, so a custody timeline reads "Ayse -> Mehmet" rather than two
     * UUIDs. First/last name only; never contact details or role. Null when
     * that leg had no holder (e.g. a WAREHOUSE leg carries no custodian).
     *
     * The events array itself is already narrowed server-side by the caller's
     * history scope (server/src/services/inventory/custodyHistoryVisibility.ts):
     * a DENTIST or ASSISTANT only ever receives the legs they took part in,
     * so these names are always a counterpart the caller already dealt with.
     */
    fromCustodian?: { id: string; firstName: string; lastName: string } | null;
    toCustodian?: { id: string; firstName: string; lastName: string } | null;
    actor?: { id: string; firstName: string; lastName: string } | null;
    externalRefType?: string | null;
    externalRefId?: string | null;
    externalGroupRef?: string | null;
  }[];
}

// ── 2.4 Batches / expiry — server/src/routes/inventoryBatches.ts (WS-D) ──────
// GET /api/inventory/items/:itemId/batches returns a raw ARRAY of these
// (FEFO-ordered, each flagged). GET /api/inventory/batches/expiring and
// /api/inventory/batches/expired both return `{ total, batches: [...] }`
// (expiring also carries `withinDays`) — NOT wrapped in `{ items: [...] }`.
// `isExpiringSoon` deliberately excludes already-expired batches
// (batchService.ts), so a combined "needs attention" view merges both
// endpoints' results rather than reading one.

export interface InventoryBatchDto {
  id: string;
  itemId: string;
  lotNo: string | null;
  serialNo: string | null;
  manufacturerBarcode: string | null;
  manufactureDate: string | null;
  expiryDate: string | null;
  quantity: number;
  receivedQuantity: number;
  unitCost: number | null;
  notes: string | null;
  receivedAt: string;
  status: string;
  isExpired: boolean;
  isExpiringSoon: boolean;
  /** Present on the expiring/expired report rows, absent on the per-item list (the item is already known there). */
  /** Owning clinic (always on the wire; the aggregate expiry reads span clinics). */
  clinicId?: string;
  item?: { id: string; name: string; trackingType: string; /** PRODUCT status (InventoryItem.isActive) — not the lot's own `status`. Present on the lot search rows. */ isActive?: boolean };
}

export interface ExpiringBatchesResponse {
  withinDays: number;
  total: number;
  batches: InventoryBatchDto[];
}

// ── FEFO recommendation — US-05.1-FEFO-R1 ─────────────────────────────────────
// GET /api/inventory/items/:itemId/fefo-recommendation — read-only, never
// allocates/mutates. `recommendation` is null when nothing usable is found
// (no valid lot, not a request failure).

export interface FefoRecommendationDto {
  batchId: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
  quantity: number;
}

export interface FefoRecommendationResponse {
  recommendation: FefoRecommendationDto | null;
}

export interface ExpiredBatchesResponse {
  total: number;
  batches: InventoryBatchDto[];
}

// ── 2.3 Purchasing — server/src/routes/suppliers.ts, purchaseInvoices.ts ────
// GET /api/suppliers and GET /api/purchase-invoices both return a raw ARRAY
// (not wrapped). Field names match schema.prisma's Supplier/PurchaseInvoice
// models exactly (taxNumber/taxOffice/paymentTermDays, NOT "taxId"; line
// unitPrice, NOT "unitCost"; status is lowercase 'draft'|'approved'|'cancelled').

/**
 * EPIC-05-INV-WAREHOUSE-001 — server/src/routes/inventoryLocations.ts.
 * GET /api/inventory/locations returns a raw ARRAY of these, ordered
 * default-first then active-first then name. A clinic with zero rows gets
 * one self-healed back (`{ name: 'Main Warehouse', isDefault: true,
 * isActive: true }`) rather than an empty array.
 */
export interface InventoryLocationDto {
  id: string;
  clinicId: string;
  name: string;
  normalizedName: string;
  isActive: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

// ── EPIC-05-INV-CYCLE-001 — server/src/routes/inventoryCount.ts ────────────

export type InventoryCountScopeType = 'CLINIC' | 'LOCATION';
export type InventoryCountSessionStatus = 'open' | 'submitted' | 'approved' | 'cancelled';

export interface InventoryCountLineDto {
  id: string;
  sessionId: string;
  itemId: string;
  batchId: string | null;
  expectedQuantity: number;
  countedQuantity: number;
  note: string | null;
  adjustmentTransactionId: string | null;
  createdAt: string;
  updatedAt: string;
  item?: { id: string; name: string; category: string; trackingType: string; unit: string };
  batch?: { id: string; lotNo: string | null; serialNo: string | null; expiryDate: string | null } | null;
}

export interface InventoryCountSessionDto {
  id: string;
  clinicId: string;
  status: InventoryCountSessionStatus;
  notes: string | null;
  scopeType: InventoryCountScopeType;
  locationId: string | null;
  category: string | null;
  reconciliationReason: string | null;
  startedById: string;
  submittedAt: string | null;
  approvedAt: string | null;
  approvedById: string | null;
  createdAt: string;
  updatedAt: string;
  startedBy?: { id: string; firstName: string; lastName: string };
  approvedBy?: { id: string; firstName: string; lastName: string } | null;
  location?: { id: string; name: string } | null;
  lines?: InventoryCountLineDto[];
  varianceSummary?: { variantLines: number; totalLines: number };
}

/** F3-EPIC05-PROD-REMEDIATION-BATCH-001 (Finding 1) — one selectable eligible
 * lot/serial for the count session's manual-entry batch picker. */
export interface EligibleCountBatchDto {
  batchId: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
  status: string;
  quantity: number;
}

export interface EligibleCountBatchesResponseDto {
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  batches: EligibleCountBatchDto[];
}

export interface InventoryCountApprovedLineDto {
  lineId: string;
  itemId: string;
  batchId: string | null;
  expectedQuantity: number;
  countedQuantity: number;
  variance: number;
  transactionId: string | null;
}

export interface InventoryCountApprovalResultDto {
  session: { id: string; status: InventoryCountSessionStatus; approvedAt: string | null; approvedById: string | null };
  lines: InventoryCountApprovedLineDto[];
  idempotent: boolean;
}

export interface SupplierDto {
  id: string;
  name: string;
  taxNumber: string | null;
  taxOffice: string | null;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  paymentTermDays: number | null;
  notes: string | null;
  isActive: boolean;
}

export interface PurchaseInvoiceLineDto {
  id?: string;
  inventoryItemId: string;
  description?: string | null;
  quantity: number;
  unitId?: string | null;
  unitPrice: number;
  vatRate?: number;
  lineTotal?: number;
  batchLotNo?: string | null;
  serialNo?: string | null;
  /** EPIC-05-TRACE-UNIT-001 — one entry per physical unit on a SERIALIZED line. */
  serialNumbers?: string[];
  expiryDate?: string | null;
  /** EPIC-05-INV-PROC-CONSISTENCY-001 (controller review, finding #7/C2) — GS1 AI (11), carried the same way expiryDate already is. */
  manufactureDate?: string | null;
  inventoryItem?: { id: string; name: string; trackingType: string; /** PRODUCT status; false = Pasif. */ isActive?: boolean };
  /** The unit the line was entered in (GET /purchase-invoices/:id includes it). */
  unit?: { id: string; name: string; abbreviation: string } | null;
}

export type PurchaseInvoiceStatus = 'draft' | 'approved' | 'cancelled';

export interface PurchaseInvoiceDto {
  id: string;
  invoiceNo: string;
  invoiceDate: string;
  dueDate: string | null;
  status: PurchaseInvoiceStatus;
  supplierId: string;
  supplier?: { id: string; name: string };
  subtotal: number;
  vatAmount: number;
  total: number;
  currency: string;
  notes: string | null;
  items: PurchaseInvoiceLineDto[];
  itemCount?: number;
  /** First few product names on the invoice — list-page summary only (see itemCount for the full total). */
  itemNames?: string[];
  createdAt: string;
}

// ── 2.6 Treatment cost — server/src/routes/treatmentCosting.ts (WS-F) ────────
// GET /api/treatment-costing/services returns a raw ARRAY; the contract's
// ServiceCostBreakdown fields are spread FLAT into each row alongside
// serviceId/name/category/basePrice/laborCostRate/overheadRate — NOT nested
// under a `breakdown` key, and the id field is `serviceId`, not
// `appointmentTypeId`.

export interface ServiceCostBreakdown {
  materialCost: number;
  laborCost: number;
  overheadCost: number;
  totalCost: number;
  price: number | null;
  grossProfit: number | null;
  marginRate: number | null;
  isLossMaking: boolean;
  components: {
    inventoryItemId: string;
    name: string;
    quantity: number;
    unitCost: number;
    lineCost: number;
  }[];
}

export interface ServiceCostRowDto extends ServiceCostBreakdown {
  serviceId: string;
  name: string;
  category: string | null;
  basePrice: number | null;
  laborCostRate: number | null;
  overheadRate: number | null;
  // Additive (Phase 9D R4-A): `price` is the canonical CURRENT tariff, present
  // only when it is in the clinic currency.
  priceComparable?: boolean;
  priceCurrency?: string | null;
  priceUnavailableReason?: 'UNRESOLVED' | 'CURRENCY_MISMATCH' | null;
}

// GET /api/treatment-costing/profitability?from=&to=&practitionerId=
export interface ProfitabilityServiceRowDto {
  serviceId: string;
  name: string;
  completedCount: number;
  unitCost: ServiceCostBreakdown;
  totalRevenue: number;
  totalCost: number;
  totalGrossProfit: number;
}

export interface ProfitabilityReportDto {
  period: { from: string | null; to: string | null };
  practitionerId: string | null;
  services: ProfitabilityServiceRowDto[];
  totals: {
    totalRevenue: number;
    totalCost: number;
    totalGrossProfit: number;
    marginRate: number | null;
    lossMakingServiceCount: number;
    completedProcedureCount: number;
    comparableProcedureCount?: number;
    nonComparableProcedureCount?: number;
    comparableServiceCount?: number;
    nonComparableServiceCount?: number;
  };
  reportingCurrency?: string;
  nonComparableServices?: { serviceId: string; name: string; completedCount: number }[];
}

// ── 2.7 EPIC-05-UX-001 — server/src/routes/inventoryDashboard.ts ────────────
// GET /api/inventory/dashboard. Every field a role's permission matrix does
// not grant comes back `null` — the backend enforces visibility, never the
// frontend, so render a locked/empty state on `null`, never assume 0.

export interface InventoryDashboardKpisDto {
  totalInventoryValue: number | null;
  criticalStockItemCount: number;
  expiringLotsWithin60Days: number | null;
  openSupplierPayable: number | null;
  consumptionCostThisMonth: number | null;
  activeCustodyCount: number | null;
}

export interface ConsumptionTrendPointDto {
  month: string; // "YYYY-MM"
  quantity: number | null;
  treatmentUseQuantity: number | null;
  otherQuantity: number | null;
  cost: number | null;
}

export interface TopConsumedItemDto {
  itemId: string;
  name: string;
  quantity: number | null;
  cost: number | null;
}

export interface SupplierPurchasingPointDto {
  month: string; // "YYYY-MM"
  invoiceCount: number;
  total: number;
}

export interface InventoryDashboardChartsDto {
  consumptionTrend: ConsumptionTrendPointDto[];
  topConsumedItems: TopConsumedItemDto[];
  supplierPurchasing: SupplierPurchasingPointDto[] | null;
}

export interface InventoryDashboardActionCenterDto {
  criticalStockItemCount: number;
  expiringLotsWithin60Days: number | null;
  recalledOrQuarantinedCount: number | null;
  pendingPurchaseInvoicesCount: number | null;
  activeCustodyCount: number | null;
}

export interface InventoryDashboardDto {
  kpis: InventoryDashboardKpisDto;
  charts: InventoryDashboardChartsDto;
  actionCenter: InventoryDashboardActionCenterDto;
  generatedAt: string;
  windowMonths: number;
  expiryWindowDays: number;
}

// GET /api/inventory/batches/attention
export interface BatchAttentionBucketDto {
  batches: InventoryBatchDto[];
  truncated: boolean;
}

export interface BatchAttentionResponseDto {
  expiringSoon: BatchAttentionBucketDto;
  recalled: BatchAttentionBucketDto;
  quarantined: BatchAttentionBucketDto;
}

// ── EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — manager analytics ──────
// GET /api/inventory/custody/analytics/composition — Chart 1. See
// server/src/services/inventory/custodyAnalytics.ts for the exact metric
// definitions: a dimensionless custody-record COUNT per bucket, never a
// quantity summed across items with different units.
export interface CustodyCompositionAnalyticsDto {
  depoda: number;
  zimmette: number;
  karantinada: number;
  total: number;
}

// GET /api/inventory/custody/analytics/custodians — Chart 2.
export interface CustodianAnalyticsEntryDto {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  count: number;
}

export interface CustodianAnalyticsResponseDto {
  top: CustodianAnalyticsEntryDto[];
  otherCount: number;
  otherCustodianCount: number;
  totalCustodians: number;
  totalRecords: number;
}
// GET /api/inventory/purchase-suggestions — EPIC-05-OPS-001.
// Every financial/supplier field is nullable BECAUSE THE BACKEND NULLS IT for a
// caller without inventory.cost.read / inventory.supplier.manage. Rendering a
// null is the only correct handling — never re-fetch it from somewhere else.
export type TargetStockSource = 'MINIMUM_STOCK';
export type CriticalStockSeverity = 'OUT_OF_STOCK' | 'BELOW_MINIMUM' | 'AT_MINIMUM';
export type SuggestionBasis = 'TARGET_DEFICIT' | 'MANUAL_ENTRY_REQUIRED';
export type ManualEntryReason = 'NO_TARGET_STOCK' | 'TARGET_ALREADY_MET';

export interface SuggestionUnitDto {
  id: string;
  name: string;
  abbreviation: string;
}

export interface LastPurchaseDto {
  supplierId: string | null;
  supplierName: string | null;
  invoiceId: string | null;
  invoiceNo: string | null;
  invoiceDate: string;
  /** Per `unit` below, which MAY be the purchase unit — never assume base units. */
  unitPrice: number | null;
  currency: string | null;
  unit: SuggestionUnitDto | null;
}

export interface PurchaseSuggestionDto {
  itemId: string;
  name: string;
  category: string;
  trackingType: string;
  severity: CriticalStockSeverity;
  currentStock: number;
  minimumStock: number;
  baseUnit: SuggestionUnitDto | null;
  legacyUnitLabel: string;
  targetStock: number | null;
  targetStockSource: TargetStockSource | null;
  /** max(0, targetStock - currentStock); null means the operator must type it. */
  suggestedQty: number | null;
  purchaseRequired: true;
  suggestionBasis: SuggestionBasis;
  manualEntryReason: ManualEntryReason | null;
  purchaseUnit: SuggestionUnitDto | null;
  conversionFactor: number | null;
  suggestedPurchaseUnitQty: number | null;
  requiresLotNoOnPurchase: boolean;
  requiresSerialNoOnPurchase: boolean;
  lastPurchase: LastPurchaseDto | null;
}

export interface PurchaseSuggestionResponseDto {
  items: PurchaseSuggestionDto[];
  criticalStockItemCount: number;
  returnedCount: number;
  truncated: boolean;
  scanTruncated: boolean;
  /** Always false — this workflow never places an external order. */
  automaticOrderingEnabled: false;
  draftPurchaseFlow: string;
  generatedAt: string;
}

/**
 * The starter line handed to PurchaseInvoiceFormModal's `prefill` prop — a
 * convenience default only, never trusted (the backend re-validates the item
 * and supplier against the caller's clinic on submit). EPIC-05-INV-PROC-
 * CONSISTENCY-001 (round 4) moved PurchaseSuggestions.tsx's own hand-off from
 * router state to a local prop, so this is passed directly rather than round-
 * tripped through navigation.
 */
export interface PurchaseDraftPrefill {
  inventoryItemId: string;
  itemName: string;
  quantity: number | null;
  unitPrice: number | null;
  supplierId: string | null;
}

/**
 * GET /inventory/custody/by-purchase-invoice/:invoiceId — one row per
 * physical/aggregate custody parcel this approved purchase invoice's own
 * RECEIVE event materialized. Read-only; mints nothing. See
 * server/src/services/inventory/custodyService.ts#resolvePurchaseReceiptLabelRecords.
 */
export interface PurchaseReceiptLabelRecordDto {
  id: string;
  qrCode: string;
  quantity: number;
  isActive: boolean;
  location: string;
  itemId: string;
  itemName: string;
  unitLabel: string | null;
  trackingType: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
  /**
   * How many labels PRINTING THIS ROW actually produces — an active
   * aggregate materializes `quantity` labels, everything else prints 1 (or,
   * for an already-exhausted/reprinted aggregate, however many materialized
   * units replaced it). Never assume one row equals one label.
   */
  labelCount: number;
}

/**
 * EPIC-05-TRACE-UNIT-001-R6 — GET /inventory/custody/out-sources/:itemId.
 * The physical sources a manual OUT / negative adjustment may name: the
 * labeled WAREHOUSE identities (scan or pick — the ONLY identities such a
 * movement may consume) and the anonymous, unbacked quantity it may draw
 * without naming one. Advisory: the server re-resolves every id under the
 * item lock and never trusts this list.
 */
export interface ManualOutEligibleUnitDto {
  custodyRecordId: string;
  qrCode: string;
  quantity: number;
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: string | null;
}

export interface ManualOutSourcesDto {
  itemId: string;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  units: ManualOutEligibleUnitDto[];
  /** Stock with NO custody row — consumable anonymously (QUANTITY items; 0 for tracked). */
  unbackedQuantity: number;
  /** Warehouse quantity under carton rows — NOT consumable through a manual OUT until labeled. */
  aggregateQuantity: number;
  batches: Array<{
    batchId: string;
    lotNo: string | null;
    serialNo: string | null;
    expiryDate: string | null;
    status: string;
    unbackedQuantity: number;
    aggregateQuantity: number;
  }>;
}

/** The physical-source half of a POST /inventory/:id/transactions body (R6). */
export interface ManualStockMovementSourceSelection {
  custodyRecordIds: string[];
  unlabeledQuantity: number;
  unlabeledBatchId: string | null;
  /** Client-side only (never sent): Σ quantity of the selected identities, for the Save gate. */
  selectedPhysicalQuantity?: number;
}

// ── EPIC-05-INV-ABC-001 — ABC (Pareto) classification analytics ───────────

export type AbcClass = 'A' | 'B' | 'C' | 'UNCLASSIFIED';

/** How trustworthy an item's contributionMetric is — never a fabricated cost. */
export type AbcUsageBasis = 'NO_USAGE' | 'FULLY_PRICED' | 'PARTIALLY_PRICED' | 'FULLY_UNPRICED';

export interface AbcItemDto {
  itemId: string;
  itemName: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  /** Consumption value (quantity × movement-time unitCost snapshot) in the window. 0 for UNCLASSIFIED. */
  contributionMetric: number;
  /** Share of the CLASSIFIABLE total. 0 for UNCLASSIFIED. */
  contributionPercentage: number;
  /** Running share in rank order. Null for UNCLASSIFIED — it is not on the curve. */
  cumulativePercentage: number | null;
  rank: number | null;
  abcClass: AbcClass;
  usageQuantity: number;
  usageEventCount: number;
  usageBasis: AbcUsageBasis;
  unpricedQuantity: number;
  currentStock: number;
  /** currentStock × the item's current unitCost. Null when the caller lacks cost visibility or the item has no cost. */
  currentValue: number | null;
}

export interface AbcClassBucketDto {
  count: number;
  contributionValue: number;
  currentStock: number;
  currentValue: number;
}

export interface AbcSummaryDto {
  totalItems: number;
  totalClassifiedItems: number;
  unclassifiedCount: number;
  byClass: Record<AbcClass, AbcClassBucketDto>;
}

export interface AbcClassificationResponseDto {
  window: {
    clinicId: string;
    timezone: string;
    from: string;
    to: string;
    days: number;
    defaultWindowDays: number;
    maxWindowDays: number;
  };
  thresholds: { A: number; B: number };
  summary: AbcSummaryDto;
  items: AbcItemDto[];
}

// ── EPIC-05-INV-RISK-001 — dead-stock / expiry / inventory risk analytics ──

export type InventoryRiskType = 'EXPIRED' | 'EXPIRING_SOON' | 'DEAD_STOCK' | 'UNKNOWN_EXPIRY';
export type InventoryRiskSeverity = 'CRITICAL' | 'WARNING' | 'INFO';

export interface InventoryRiskRowDto {
  itemId: string;
  itemName: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  currentStock: number;
  /** Present only on a batch-level row (EXPIRED/EXPIRING_SOON/UNKNOWN_EXPIRY). */
  batchId?: string;
  lotNo?: string | null;
  serialNo?: string | null;
  /** Present only when the caller holds inventory.expiry.read AND the row is batch-level. */
  expiryDate?: string | null;
  daysToExpiry?: number | null;
  batchRemainingQty?: number;
  /** Present only on a DEAD_STOCK row. Null when no clinical consumption was ever recorded. */
  lastClinicalConsumptionAt?: string | null;
  daysSinceConsumption?: number | null;
  riskType: InventoryRiskType;
  severity: InventoryRiskSeverity;
  /** Plain-English backend description, kept for API/audit consumers — the UI renders its OWN localized explanation instead. */
  reason: string;
  /** Present only when the caller holds inventory.cost.read. Null when no cost is known — never guessed. */
  exposureValue?: number | null;
}

export interface InventoryRiskSummaryDto {
  expiredCount: number;
  expiringSoonCount: number;
  deadStockCount: number;
  unknownExpiryCount: number;
  expiryThresholdDays: number;
  deadStockThresholdDays: number;
  /**
   * UNIQUE underlying inventory exposure — the backend nets out the case
   * where a batch-level risk row (EXPIRED/EXPIRING_SOON/UNKNOWN_EXPIRY) and a
   * DEAD_STOCK row for the same item both cover some of the same physical
   * stock, so this is never a naive sum of every row's own exposureValue.
   * Present only when the caller holds inventory.cost.read.
   */
  exposureValue?: number;
  /**
   * Whether `exposureValue` reflects FULL cost coverage of the risk set.
   * False when at least one at-risk batch or item with a non-zero unique
   * contribution lacks a resolvable unit cost — in that case `exposureValue`
   * is a PARTIAL total (unpriced rows are silently excluded from the sum),
   * and the UI must not present it as complete. Gated identically to
   * `exposureValue` (present only when the caller holds inventory.cost.read).
   */
  exposureValueComplete?: boolean;
}

export interface InventoryRiskResponseDto {
  window: { clinicId: string; timezone: string; generatedAt: string };
  summary: InventoryRiskSummaryDto;
  risks: InventoryRiskRowDto[];
}
