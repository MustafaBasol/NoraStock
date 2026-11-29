/**
 * Inventory service layer (ported from NoraMedi `src/services/api.ts`, inventory
 * slice only). Same relative paths as NoraMedi; the shared axios client lives in
 * `../lib/api` (baseURL `/api/v1`, bearer token + `x-organization-id` / `x-site-id`
 * headers). Tenancy is carried by those headers, so any `clinicId` query param or
 * body field a legacy caller still passes is stripped here — it is never sent.
 */
import { api as client } from '../lib/api';

export { apiErrorCode } from '../lib/api';

type Cfg = Record<string, any> | undefined;
const TENANT_KEYS = ['clinicId'];

function stripTenant<T>(value: T): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (typeof FormData !== 'undefined' && value instanceof FormData) return value;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value;
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const k of TENANT_KEYS) delete out[k];
  return out as T;
}

function cleanCfg(cfg: Cfg): Cfg {
  if (!cfg) return cfg;
  return cfg.params ? { ...cfg, params: stripTenant(cfg.params) } : cfg;
}

/**
 * NoraStock users have ONE display `name` (NoraMedi: firstName/lastName). The API returns `{ id, name }` for every user
 * reference; the ported screens render `${firstName} ${lastName}`. Normalise those references once, here, so each
 * screen resolves the name (firstName = display name, lastName = '').
 */
const USER_REF_KEYS = new Set(['performedBy', 'custodian', 'fromCustodian', 'toCustodian', 'actor', 'startedBy', 'approvedBy', 'pendingAcceptanceFor', 'createdBy']);

export function normalizeUserRefs<T>(data: T, depth = 0): T {
  if (!data || typeof data !== 'object' || depth > 6) return data;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data;
  if (Array.isArray(data)) {
    for (const entry of data) normalizeUserRefs(entry, depth + 1);
    return data;
  }
  const obj = data as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    if (!value || typeof value !== 'object') continue;
    const ref = value as Record<string, unknown>;
    if (USER_REF_KEYS.has(key) && !Array.isArray(value) && typeof ref.name === 'string' && !('firstName' in ref)) {
      ref.firstName = ref.name;
      ref.lastName = '';
    } else {
      normalizeUserRefs(value, depth + 1);
    }
  }
  return data;
}

const norm = <R extends { data?: unknown }>(res: R): R => {
  normalizeUserRefs(res?.data);
  return res;
};

/** Thin wrapper over the shared client that drops `clinicId` params/bodies. */
const api = {
  get: (url: string, cfg?: Cfg) => client.get(url, cleanCfg(cfg)).then(norm),
  delete: (url: string, cfg?: Cfg) => client.delete(url, cleanCfg(cfg)).then(norm),
  post: (url: string, data?: any, cfg?: Cfg) => client.post(url, stripTenant(data), cleanCfg(cfg)).then(norm),
  put: (url: string, data?: any, cfg?: Cfg) => client.put(url, stripTenant(data), cleanCfg(cfg)).then(norm),
  patch: (url: string, data?: any, cfg?: Cfg) => client.patch(url, stripTenant(data), cleanCfg(cfg)).then(norm),
};

export default api;

/** Tenant-scoped staff directories used by custody pickers (members of the selected site). */
export const userService = {
  getClinicStaff: (_siteId?: string, excludeUserId?: string) =>
    api.get('/users/clinic-staff', { params: { excludeUserId } }),
  getHandoverTargets: (_siteId?: string) => api.get('/users/handover-targets'),
  getClinicCustodyDirectory: (_siteId?: string) => api.get('/users/clinic-custody-directory'),
};

export const inventoryService = {
  getAll: (params?: any) => api.get('/inventory', { params }),
  getById: (id: string) => api.get(`/inventory/${id}`),
  create: (data: any) => api.post('/inventory', data),
  update: (id: string, data: any) => api.put(`/inventory/${id}`, data),
  /** Products are never hard-deleted: the API deactivates via PUT { isActive: false } (reactivate with true). */
  setActive: (id: string, isActive: boolean) => api.put(`/inventory/${id}`, { isActive }),
  getAlerts: () => api.get('/inventory/alerts'),
  /**
   * EPIC-05-UX-CONV-002 — distinct free-text `InventoryItem.supplier` values
   * for this clinic. Backs the Stock Management supplier filter, which cannot
   * be populated from /suppliers because the column is not a Supplier FK.
   */
  getSupplierNames: () => api.get('/inventory/supplier-names'),
  getTransactions: (id: string, params?: any) => api.get(`/inventory/${id}/transactions`, { params }),
  /**
   * EPIC-05-INV-PROC-CONSISTENCY-001 (Group G) — clinic-wide movement feed,
   * ordered by the ledger's own recency. Backs İşlem Geçmişi; see
   * server/src/routes/inventory.ts for why this replaced the old
   * item-list-then-per-item-fetch approximation.
   */
  getAllTransactions: (params?: any) => api.get('/inventory/transactions', { params }),
  addTransaction: (id: string, data: any) => api.post(`/inventory/${id}/transactions`, data),
  // EPIC-05-IMP-001 — Excel stock import. clinicId is required (never 'all')
  // since requireInventoryPermission() resolves the target clinic per-request.
  downloadImportTemplate: (clinicId: string) =>
    api.get('/inventory/import/template', {
      responseType: 'blob',
      params: { clinicId },
    }),
  importPreview: (file: File, clinicId: string) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post('/inventory/import/preview', fd, {
      params: { clinicId },
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  importConfirm: (file: File, clinicId: string) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post('/inventory/import/confirm', fd, {
      params: { clinicId },
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
};

export const inventoryUnitService = {
  getAll: (params?: any) => api.get('/inventory-units', { params }),
  create: (data: any) => api.post('/inventory-units', data),
  update: (id: string, data: any) => api.put(`/inventory-units/${id}`, data),
};
export const inventoryLocationService = {
  getAll: (params?: any) => api.get('/inventory/locations', { params }),
  create: (data: any) => api.post('/inventory/locations', data),
  update: (id: string, data: any) => api.patch(`/inventory/locations/${id}`, data),
  setDefault: (id: string) => api.post(`/inventory/locations/${id}/default`),
};

// EPIC-05-INV-CYCLE-001 — Physical Inventory Count & Reconciliation.
export const inventoryCountService = {
  getSessions: (params?: any) => api.get('/inventory/count/sessions', { params }),
  createSession: (data: any) => api.post('/inventory/count/sessions', data),
  getSession: (sessionId: string) => api.get(`/inventory/count/sessions/${sessionId}`),
  getEligibleBatches: (sessionId: string, itemId: string) =>
    api.get(`/inventory/count/sessions/${sessionId}/eligible-batches`, { params: { itemId } }),
  upsertLine: (sessionId: string, data: any) => api.post(`/inventory/count/sessions/${sessionId}/lines`, data),
  scan: (sessionId: string, code: string) => api.post(`/inventory/count/sessions/${sessionId}/scan`, { code }),
  submit: (sessionId: string, data?: any) => api.post(`/inventory/count/sessions/${sessionId}/submit`, data ?? {}),
  cancel: (sessionId: string) => api.post(`/inventory/count/sessions/${sessionId}/cancel`),
  approve: (sessionId: string, data?: any) => api.post(`/inventory/count/sessions/${sessionId}/approve`, data ?? {}),
};

export const inventoryScanService = {
  /** Same endpoint for both the keyboard-wedge and camera scan paths. Returns a raw ScanMatch (ids only, no display fields). */
  resolve: (code: string) => api.post('/inventory/scan/resolve', { code }),
  /** Rapid sequential scanning: many codes in one call; a miss on one never fails the others. */
  batchResolve: (codes: string[]) => api.post('/inventory/scan/batch-resolve', { codes }),
  /**
   * EPIC-05-GS1-UDI-001 — bind a scanned GTIN to an EXISTING product in the
   * caller's clinic. Requires `inventory.product.manage` server-side, which is
   * a strictly narrower permission than the `inventory.scan` that reached this
   * screen; the button being visible is never what authorizes the call.
   * Creating a NEW product is not this endpoint — that stays on
   * `inventoryService.create`, the pre-existing product-creation contract.
   */
  mapGtin: (gtin: string, itemId: string) => api.post('/inventory/scan/gtin-mappings', { gtin, itemId }),
  /**
   * EPIC-05-AIDC-001F — the HIBC sibling of `mapGtin`: bind a decoded HIBC
   * package's product identity to an EXISTING product in the caller's clinic.
   * `rawCode` is the raw scanned string, re-decoded server-side (never a
   * client-assembled LIC/PCN pair) — same `inventory.product.manage`
   * permission split, same "map-only, never create" boundary as `mapGtin`.
   */
  mapHibc: (rawCode: string, itemId: string) => api.post('/inventory/scan/hibc-mappings', { rawCode, itemId }),
};

// Every mutation below is a batch call (`custodyRecordIds: string[]`) per
// server/src/routes/inventoryCustody.ts, and always responds
// `{ results: CustodyMutationResult[] }` — one entry per parcel, even for a
// single-id call. Never a per-item modal (US-05.5): the whole scanned
// session's ids go in one request.
export const inventoryCustodyService = {
  // EPIC-05-UX-CONV-002 adds isActive: 'true' narrows the board to parcels
  // someone is holding RIGHT NOW; 'false' shows closed custody history.
  // Omitted keeps the pre-existing behaviour of returning both.
  getAll: (params?: { location?: string; custodianUserId?: string; itemId?: string; isActive?: string; physicalLocationId?: string }) => api.get('/inventory/custody', { params }),
  getMine: () => api.get('/inventory/custody/mine'),
  getOne: (id: string) => api.get(`/inventory/custody/${id}`),
  /** Ownership-scoped, no inventory.* permission required — see
   * server/src/routes/inventoryCustody.ts's assigned-to-me/:id handler.
   * The custody-assignment notification link for RECEPTIONIST/BILLING
   * recipients, who hold neither inventory.assigned.read nor
   * inventory.location.read (EPIC-05-UX-CONV-001, PR #555 review). */
  getAssignedToMe: (id: string) => api.get(`/inventory/custody/assigned-to-me/${id}`),
  /** Same ownership-scoped contract as getAssignedToMe above, LIST form —
   * EPIC-05-UX-CONV-001 (custody-chain operational-flow correction): a
   * WAREHOUSE_STAFF/WAREHOUSE_MANAGER self-custody view that does not
   * require inventory.assigned.read. */
  getAssignedToMeList: () => api.get('/inventory/custody/assigned-to-me'),
  /**
   * Warehouse/staff assigns to a named custodian (STAFF location).
   * `quantities` is an OPTIONAL per-record partial-quantity map, keyed by
   * custodyRecordId (EPIC-05-UX-CONV-001, custody-chain operational-flow
   * correction) — omit for the pre-existing full-record-transfer behavior.
   * A split result's `CustodyMutationResult.record` is the NEW destination
   * record; `sourceRecord` (present only when split) carries the source's
   * own reduced quantity.
   */
  transfer: (data: { custodyRecordIds: string[]; toCustodianUserId: string; isOverride?: boolean; overrideReason?: string | null; quantities?: Record<string, number> }) =>
    api.post('/inventory/custody/transfer', data),
  /**
   * EPIC-05-INV-TRANSFER-001 — physical InventoryLocation -> InventoryLocation
   * move within WAREHOUSE custody. `quantity` omitted moves the whole record;
   * `requestId` makes a retry idempotent (see custodyService.ts#transferPhysicalLocation).
   */
  transferLocation: (data: {
    custodyRecordId: string;
    fromLocationId: string;
    toLocationId: string;
    quantity?: number;
    requestId?: string | null;
    reason?: string | null;
  }) => api.post('/inventory/custody/transfer-location', data),
  /**
   * EPIC-05-CUSTODY-QUANTITY-001 — how much of an item's warehouse stock has
   * NO custody record behind it (and so is invisible to `transfer()`, which
   * can only name existing `custodyRecordIds`). Feeds the "assign from
   * warehouse stock" source in CustodyTransferModal. Gated backend-side on
   * the SAME `inventory.transfer.create` permission the write below is.
   */
  getAssignableStock: (itemId: string) => api.get(`/inventory/custody/assignable-stock/${itemId}`),
  /**
   * EPIC-05-TRACE-UNIT-001-R6 — the labeled warehouse identities and the
   * anonymous (unbacked) quantity a manual OUT / negative adjustment may
   * name as its physical source. Feeds the stock-movement modal's
   * "Çıkacak ürünleri seçin" selector; the movement itself still goes
   * through inventoryService.addTransaction, which re-resolves every id.
   */
  getOutSources: (itemId: string) => api.get(`/inventory/custody/out-sources/${itemId}`),
  /**
   * EPIC-05-CUSTODY-QUANTITY-001 — assigns QUANTITY-tracked warehouse stock
   * that has no custody record to one staff member, materializing exactly
   * `quantity` into custody inside the backend's own transaction. Answers a
   * single `StockAssignmentResultDto`, NOT the `{ results: [...] }` batch
   * envelope the record-based mutations use.
   *
   * `requestId` is an idempotency key: retrying the SAME logical assignment
   * with the SAME key returns the original result with `replayed: true`
   * instead of assigning a second time (the backend derives the parcel's
   * qrCode from it and leans on InventoryCustodyRecord's existing
   * `@@unique([clinicId, qrCode])`). Generate it ONCE per assignment intent
   * and reuse it across retries — a fresh key on every attempt provides no
   * protection at all.
   */
  assignFromStock: (data: {
    itemId: string;
    quantity: number;
    toCustodianUserId: string;
    requestId?: string;
    /**
     * EPIC-05-TRACE-UNIT-001 — REQUIRED for a LOT/SERIALIZED item and REFUSED
     * for a QUANTITY one. The lot is never inferred server-side; naming it is
     * what lets lot stock be assigned without inventing an identity, and the
     * named batch is carried onto the materialized parcel's own `batchId`.
     * It is also part of the idempotency key's logical command: the same
     * `requestId` with a different lot is a conflict, not a replay.
     */
    batchId?: string | null;
    /** Only meaningful for an expired lot, and only for a caller holding
     * `inventory.expiry.override` — same contract as CONSUME's own override. */
    overrideReason?: string | null;
  }) => api.post('/inventory/custody/assign-from-stock', data),
  /**
   * EPIC-05-TRACE-UNIT-001, one-click identity in R4 — an A4 PDF sheet of
   * adhesive labels for every PHYSICAL UNIT the named rows represent.
   *
   * ── WHAT ONE CLICK DOES ────────────────────────────────────────────────
   * Selecting an aggregate row of 30 and pressing print yields THIRTY labels
   * with thirty different codes, not one label saying "30 adet" and not
   * thirty copies of one code. The server expands each selected row to the
   * units it represents, bringing them into existence on the FIRST print
   * (canonical `NM-<uuid>` codes, minted server-side inside the transaction
   * that persists them) and reusing them on every print after that.
   *
   * The operator is never asked for a quantity and never asked to split
   * anything first: R3's separate "Tekil Birimlere Ayır" step is gone.
   *
   * ── STILL TRUE: A LABEL ONLY EVER CARRIES A PERSISTED CODE ─────────────
   * No code is minted client-side, and a reprint of the same selection
   * renders the SAME codes as the first print — the aggregate is inactive by
   * then, so the server recovers its already-created units from persisted
   * custody-event provenance instead of creating more. Stock is untouched
   * throughout: currentStock, batch quantities and inventory transactions are
   * never written by this path.
   *
   * `requestId` is a COMMAND key, never a physical identifier: mint it once
   * per print intent and resend it on retries. Correctness does not depend on
   * it — the server's idempotency is anchored in row state — but it ties the
   * retry to the same audited command.
   *
   * Fails CLOSED on any id outside the caller's clinic, and on a selection
   * whose expanded label count exceeds the server cap — refused BEFORE
   * anything is created, so a 450-unit selection can never leave 450
   * identities behind for a sheet that was never printed.
   *
   * `responseType: 'blob'` because the body is binary; an error response is
   * therefore also a Blob, and callers must read it back as text before
   * looking for `code` (see readBlobErrorCode in labelPrinting.ts). The two
   * counters the dialog needs ride on response headers for the same reason:
   * `X-Noramedi-Label-Count` and `X-Noramedi-Materialized-Units` (0 on a
   * reprint).
   */
  generateLabels: (custodyRecordIds: string[], requestId: string) =>
    api.post('/inventory/custody/labels', { custodyRecordIds, requestId }, { responseType: 'blob' }),
  /**
   * EPIC-05-TRACE-UNIT-001-R5 — the labeled/unlabeled read model behind the
   * label modal: per PRODUCT (per batch for LOT/SERIALIZED), how much is on
   * the warehouse shelf, how much of it already carries a sticker, and how
   * much does not.
   *
   * Source-agnostic by construction — the unlabeled figure is a subtraction
   * over current physical state, so an opening stock, an Excel import, a
   * manual `Stok Hareketi Ekle → Giriş` and an approved purchase invoice all
   * reach it through the same code. READS ONLY: opening the modal creates no
   * identities.
   */
  getLabelGroups: (params?: { itemId?: string }) =>
    api.get('/inventory/custody/label-groups', { params }),
  /**
   * EPIC-05-TRACE-UNIT-001-R5 — prints one PRODUCT GROUP rather than a list of
   * ticked rows, which is what lets the operator say "the 5 new ones" without
   * knowing which custody records those are (for unbacked stock, they do not
   * exist yet).
   *
   *   NEW       create exactly the missing identities, print only those
   *   EXISTING  create NOTHING, reprint the persisted codes
   *   ALL       create the missing identities, print existing + new
   *
   * Same blob response and the same two counter headers as generateLabels
   * above, and the same server-side permission split: printing is
   * inventory.location.read, creating identities is inventory.transfer.create.
   */
  generateGroupLabels: (
    data: { itemId: string; batchId?: string | null; mode: 'NEW' | 'EXISTING' | 'ALL'; requestId: string },
  ) => api.post('/inventory/custody/labels/group', data, { responseType: 'blob' }),
  /**
   * EPIC-05-TRACE-UNIT-001-R5 — the AGGREGATED custody board: one row per
   * product (per batch for LOT/SERIALIZED) with warehouse/assigned/in-transit
   * totals, instead of one row per physical box.
   *
   * Aggregated in the DATABASE over every matching row, so the totals are the
   * clinic's real totals rather than a sum of the capped page `getAll` returns.
   * The per-unit rows are unchanged and still reachable through getAll(itemId),
   * scan, and the assignment/history detail views.
   */
  getSummary: (params?: { location?: string; custodianUserId?: string; itemId?: string }) =>
    api.get('/inventory/custody/summary', { params }),
  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F, Chart 1) — "Depoda /
   * Zimmette / Karantinada" custody-record counts. Gated server-side on
   * `inventory.product.manage` — see services/inventory/custodyAnalytics.ts
   * for the metric definitions.
   */
  getCompositionAnalytics: () => api.get('/inventory/custody/analytics/composition'),
  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F, Chart 2) — top current
   * custodians by active custody-record count. Same permission gate as the
   * composition chart above.
   */
  getTopCustodianAnalytics: () => api.get('/inventory/custody/analytics/custodians'),
  /**
   * EPIC-05-TRACE-UNIT-001-R1 — the custody parcels ONE approved purchase
   * invoice materialized, so "print this delivery's labels" can be an action
   * on the invoice instead of a hunt through the whole custody board.
   *
   * Resolved server-side from the RECEIVE event's `purchase_invoice:<id>`
   * provenance — the authoritative link, written inside the approval's own
   * transaction. It is a READ that MINTS NOTHING: the response carries each
   * parcel's already-persisted qrCode, and a delivery that has not been
   * approved answers an empty list rather than materializing anything.
   *
   * Answers 404 PURCHASE_RECEIPT_NOT_FOUND for an invoice outside the
   * caller's clinic, indistinguishably from one that never existed.
   */
  getPurchaseReceiptLabelRecords: (purchaseInvoiceId: string) =>
    api.get(`/inventory/custody/by-purchase-invoice/${purchaseInvoiceId}`),
  /**
   * Initiates a handover to a practitioner (IN_TRANSIT, pending their accept).
   * `quantities` is an OPTIONAL per-record partial-quantity map, keyed by
   * custodyRecordId (EPIC-05-UX-CONV-001 production follow-up, GAP 1) — same
   * contract as `transfer()`'s own `quantities` field; omit for the
   * pre-existing full-record-handover behavior.
   */
  handover: (data: { custodyRecordIds: string[]; toPractitionerUserId: string; isOverride?: boolean; overrideReason?: string | null; quantities?: Record<string, number> }) =>
    api.post('/inventory/custody/handover', data),
  /** The named practitioner confirms a pending handover. */
  acceptHandover: (custodyRecordIds: string[]) =>
    api.post('/inventory/custody/accept', { custodyRecordIds }),
  /** Current holder initiates a return (-> RETURN_PENDING). */
  initiateReturn: (data: { custodyRecordIds: string[]; reason?: string | null }) =>
    api.post('/inventory/custody/return', data),
  /** Warehouse confirms physical receipt of a pending return (RETURN_PENDING -> WAREHOUSE). */
  receiveReturn: (custodyRecordIds: string[]) =>
    api.post('/inventory/custody/return/receive', { custodyRecordIds }),
  /**
   * `quantities` is an OPTIONAL per-record partial-quantity map, keyed by
   * custodyRecordId (EPIC-05-PROD-REMEDIATION-BATCH-001, Finding 2) — same
   * contract as `transfer()`/`handover()`'s own `quantities`; omit for the
   * pre-existing full-record-consume behavior.
   */
  consume: (data: {
    custodyRecordIds: string[];
    reason?: string | null;
    /** Optional generic reference to the external record the stock was consumed for. */
    externalRefType?: string | null;
    externalRefId?: string | null;
    externalGroupRef?: string | null;
    overrideReason?: string | null;
    quantities?: Record<string, number>;
  }) => api.post('/inventory/custody/consume', data),
};

// Paths and the raw-array-per-item response are copied from the actual
// server/src/routes/inventoryBatches.ts (landed by WS-D in this same
// checkout while this page was being built): the per-item list lives at
// /inventory/items/:itemId/batches, not /inventory/batches?itemId=; expiring
// and expired are two separate endpoints, each `{ total, batches: [...] }`.
export const inventoryBatchService = {
  getExpiring: (withinDays = 60, itemId?: string) => api.get('/inventory/batches/expiring', { params: { withinDays, itemId } }),
  getExpired: (itemId?: string) => api.get('/inventory/batches/expired', { params: { itemId } }),
  // ORG-ALL-CLINICS-001: `options.clinicId` addresses the item's OWN clinic explicitly (required from the aggregate view).
  getForItem: (itemId: string, options?: { clinicId?: string }) =>
    api.get(`/inventory/items/${itemId}/batches`, options?.clinicId ? { params: { clinicId: options.clinicId } } : undefined),
  receive: (itemId: string, data: any, options?: { clinicId?: string }) =>
    api.post(`/inventory/items/${itemId}/batches`, data, options?.clinicId ? { params: { clinicId: options.clinicId } } : undefined),
  /** US-05.1-FEFO-R1 — read-only: `{ recommendation: FefoRecommendationDto | null }`. */
  getFefoRecommendation: (itemId: string) => api.get(`/inventory/items/${itemId}/fefo-recommendation`),
  /** EPIC-05-UX-001 — backs the Lot Alerts page's preset counts in one call. */
  getAttention: () => api.get('/inventory/batches/attention'),
  /**
   * EPIC-05-UX-CONV-002 — the filterable/sortable/paginated batch read behind
   * the Lot / Serial / Expiry page. A strict superset of the three fixed
   * reads above (`/expiring`, `/expired`, `/attention`), which all still
   * exist and still behave exactly as they did.
   */
  search: (params?: Record<string, string | number | undefined>) =>
    api.get('/inventory/batches/search', { params }),
  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section E) — "Karantinaya Al". A
   * non-empty `reason` is required server-side (400
   * INVENTORY_QUARANTINE_REASON_REQUIRED); a `recalled` batch is refused (409
   * INVENTORY_BATCH_ALREADY_RECALLED) — recall is the more severe, terminal
   * state and must never be silently downgraded.
   */
  quarantine: (batchId: string, reason: string) =>
    api.patch(`/inventory/batches/${batchId}/quarantine`, { reason }),
  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section E) — "Karantinadan Çıkar /
   * Serbest Bırak". ONLY a currently `quarantined` batch may be released (409
   * INVENTORY_BATCH_NOT_QUARANTINED otherwise) — a `recalled` batch can never
   * reach `active` through this call. A non-empty `reason` is required. Pure
   * lifecycle-status flip: quantity and every custody record/event are
   * untouched.
   */
  release: (batchId: string, reason: string) =>
    api.patch(`/inventory/batches/${batchId}/release`, { reason }),
};

/**
 * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section E) — "Geri Çağır", the
 * Lot/Seri/SKT surface's lot-recall trigger for the EXISTING, already-hardened
 * `server/src/routes/inventoryRecall.ts` endpoint (US-05.1's legally-required
 * "which patients received product from this lot" deliverable). Distinct from
 * the unrelated PATIENT recall/reminder domain (`recallService`/`recall.json`
 * elsewhere in this app) — this is lot/serial recall.
 */
export const inventoryLotRecallService = {
  /**
   * `recallReference` is required server-side (400
   * INVENTORY_RECALL_REFERENCE_REQUIRED). Identifies the target lot by
   * `batchId` (this surface always has one in hand); `reason` is optional
   * free text carried onto the custody RECALL events this writes for every
   * still-active parcel of the lot.
   */
  register: (data: { batchId: string; recallReference: string; reason?: string | null }) =>
    api.post('/inventory/recall/register', data),
};

/** EPIC-05-UX-001 — the "Stok ve Tedarik Pro" dashboard's single aggregated read. */
export const inventoryDashboardService = {
  get: () => api.get('/inventory/dashboard'),
};

/**
 * EPIC-05-OPS-001 — the critical-stock drill-down behind the dashboard card.
 * READ ONLY: it never places an order. Acting on a suggestion goes through the
 * existing purchaseInvoiceService.create() draft flow.
 */
export const purchaseSuggestionService = {
  get: () => api.get('/inventory/purchase-suggestions'),
};

/**
 * EPIC-05-AN-001 — patient / practitioner consumption & cost traceability.
 *
 * Mounted under `/inventory-reports/**`, a sibling of `/inventory/**`, because
 * the backend's `GET /inventory/:id` catch-all would otherwise shadow it (see
 * server/src/routes/inventoryConsumptionReports.ts). axios drops undefined
 * params, so an unset filter never becomes `?patientId=undefined`.
 */
export type ConsumptionReportParams = {
  from?: string;
  to?: string;
  practitionerId?: string;
  itemId?: string;
  batchId?: string;
  /** Opaque group reference (NoraMedi treatment case); subject-linkage roles only. */
  externalGroupRef?: string;
  externalServiceRef?: string;
  externalRefType?: string;
  /** Opaque reference id (NoraMedi procedure); subject-linkage roles only. */
  externalRefId?: string;
};

export const inventoryConsumptionReportService = {
  /** Subject-linkage roles only: other roles get 403 INVENTORY_PATIENT_LINKAGE_DENIED. */
  byGroup: (params?: ConsumptionReportParams) =>
    api.get('/inventory-reports/consumption/by-group', { params }),
  byPractitioner: (params?: ConsumptionReportParams) =>
    api.get('/inventory-reports/consumption/by-practitioner', { params }),
  byService: (params?: ConsumptionReportParams) =>
    api.get('/inventory-reports/consumption/by-service', { params }),
  detail: (params?: ConsumptionReportParams) =>
    api.get('/inventory-reports/consumption/detail', { params }),
};

/**
 * EPIC-05-INV-ABC-001 — ABC (Pareto) classification analytics.
 *
 * Mounted under `/inventory-analytics/**`, a sibling of `/inventory/**` for
 * the same reason as `/inventory-reports/**` above: `GET /inventory/:id`
 * would otherwise shadow it. READ ONLY — there is no mutation endpoint here.
 */
export type AbcClassificationParams = {
  from?: string;
  to?: string;
  periodDays?: number;
  category?: string;
  activeOnly?: boolean;
};

export const inventoryAbcClassificationService = {
  get: (params?: AbcClassificationParams) => api.get('/inventory-analytics/abc', { params }),
};

/**
 * EPIC-05-INV-RISK-001 — unified dead-stock/expiry/inventory-risk analytics.
 *
 * Same mount reasoning as ABC above. READ ONLY — there is no mutation
 * endpoint here either.
 */
export type InventoryRiskParams = {
  category?: string;
  activeOnly?: boolean;
  riskType?: 'EXPIRED' | 'EXPIRING_SOON' | 'DEAD_STOCK' | 'UNKNOWN_EXPIRY';
  expiryDays?: number;
  deadStockDays?: number;
};

export const inventoryRiskAnalyticsService = {
  get: (params?: InventoryRiskParams) => api.get('/inventory-analytics/risk', { params }),
};

export const supplierService = {
  getAll: (params?: any) => api.get('/suppliers', { params }),
  getById: (id: string) => api.get(`/suppliers/${id}`),
  create: (data: any) => api.post('/suppliers', data),
  update: (id: string, data: any) => api.put(`/suppliers/${id}`, data),
};

export const purchaseInvoiceService = {
  getAll: (params?: any) => api.get('/purchase-invoices', { params }),
  getById: (id: string) => api.get(`/purchase-invoices/${id}`),
  create: (data: any) => api.post('/purchase-invoices', data),
  update: (id: string, data: any) => api.put(`/purchase-invoices/${id}`, data),
  /**
   * EPIC-05-UX-CONV-002 — most recent APPROVED purchase price per item, the
   * auto-fill source for a new invoice line's unit price. The response
   * carries each price's own `unitId`; the caller must only adopt it when
   * that matches the unit the line is being entered in. See
   * server/src/services/inventory/purchasePriceSource.ts for why the item's
   * own `unitCost` column is not the source.
   */
  getLastPrices: (inventoryItemIds: string[]) =>
    api.get('/purchase-invoices/last-prices', { params: { inventoryItemIds: inventoryItemIds.join(',') } }),
  approve: (id: string) => api.post(`/purchase-invoices/${id}/approve`),
  cancel: (id: string, reason: string) => api.post(`/purchase-invoices/${id}/cancel`, { reason }),
};


/** Consumption kits (bill of materials) — apps/api/src/routes/consumptionKits.ts. */
export type ConsumptionKitLineInput = { itemId: string; quantity: number };
export type ConsumptionKitInput = { name: string; externalKey?: string | null; isActive?: boolean; lines: ConsumptionKitLineInput[] };
export const consumptionKitService = {
  getAll: () => api.get('/inventory/kits'),
  getById: (id: string) => api.get(`/inventory/kits/${id}`),
  create: (data: ConsumptionKitInput) => api.post('/inventory/kits', data),
  update: (id: string, data: ConsumptionKitInput) => api.put(`/inventory/kits/${id}`, data),
  /** Unused kit -> deleted; a kit referenced by the ledger -> deactivated (response says which). */
  remove: (id: string) => api.delete(`/inventory/kits/${id}`),
  /** The Idempotency-Key makes a double click / retry consume once. */
  consume: (id: string, data: { kitQuantity: number; insufficientStockMode?: 'block' | 'warn'; notes?: string }, idempotencyKey: string) =>
    api.post(`/inventory/kits/${id}/consume`, data, { headers: { 'Idempotency-Key': idempotencyKey } }),
};

/** Stock reservations — apps/api/src/routes/reservations.ts (created by integrations; users inspect / release). */
export const reservationService = {
  getAll: (params?: { status?: string; itemId?: string; limit?: number }) => api.get('/inventory/reservations', { params }),
  release: (groupId: string) => api.post(`/inventory/reservations/${encodeURIComponent(groupId)}/release`),
};
