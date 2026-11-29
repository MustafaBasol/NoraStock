// Ported from NoraMedi server/src/routes/purchaseInvoices.ts @35fe2b53 — clinicId→siteId, requireProcurementPermission, logActivity→writeAuditLogInTx (create/update in-tx; approve/cancel audit lives in purchasing.ts tx), local money/storage-key helpers (procurementSupport.ts). Error codes unchanged.
/**
 * routes/purchaseInvoices.ts — US-05.4 purchase invoice CRUD + approve/cancel.
 *
 * Writes ('inventory.purchase.manage'): create/update a draft, approve,
 * cancel. Reads ('inventory.read'): list/detail. Site is always taken from
 * req.inventoryContext (never a client-supplied siteId).
 *
 * approve/cancel delegate to services/inventory/purchasing.ts, which does
 * ALL the stock/ledger/custody side effects inside one prisma.$transaction —
 * this route file only translates the domain errors it throws into HTTP
 * responses.
 *
 * Document attachment: the schema's `documentKey` is an object-storage key
 * in the tenant directory (see services/fileStorage.ts). This route does NOT
 * implement a new upload endpoint — that would duplicate the existing
 * attachment upload flow (routes/attachments.ts's buildStorageKey/saveFile
 * pattern). It accepts and validates a `documentKey` the caller already
 * obtained from that flow: it must be `isSafeStorageKey()` and must be
 * namespaced under this invoice's own site (`${siteId}/...`), so a
 * request cannot attach another site's uploaded file to this invoice.
 */

import express, { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireProcurementPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { isSafeStorageKey, toCanonicalMinorUnits } from '../services/inventory/procurementSupport.js';
import { SCALE, mulRound, roundQuantity, roundTo, roundUnitPrice, sumExact } from '../lib/decimalMath.js';
import { safeErrorFields } from '../utils/safeError.js';
import {
  approvePurchaseInvoice,
  cancelPurchaseInvoice,
  PurchaseInvoiceNotFoundError,
  PurchaseInvoiceEmptyError,
  PurchaseInvoiceNotDraftError,
  PurchaseInvoiceAlreadyCancelledError,
  PurchaseInvoiceCrossClinicReferenceError,
  PurchaseInvoiceLotNumberRequiredError,
  PurchaseInvoiceSerialNumberRequiredError,
  PurchaseInvoiceSerializedUnitPlanError,
  PurchaseInvoiceCancellationStockShortfallError,
  PurchaseInvoiceCancellationStockReservedError,
} from '../services/inventory/purchasing.js';
import { validateLocationForSite, LocationServiceError } from '../services/inventory/locationService.js';
import { QuantityPrecisionInvalidError } from '../services/inventory/quantityPrecision.js';
import {
  findLastApprovedPurchasePrices,
  MAX_PRICE_LOOKUP_ITEMS,
} from '../services/inventory/purchasePriceSource.js';
import {
  resolveSort,
  resolvePage,
  normalizeSearchTerm,
  numericRangeWhere,
  type SortSpec,
} from '../services/inventory/listQuery.js';
import {
  normalizeTraceabilityInput,
  type TraceabilityError,
} from '../services/inventory/traceabilityInput.js';

const router = express.Router();

export type LineInput = {
  inventoryItemId: string;
  description?: string | null;
  quantity: number;
  unitId?: string | null;
  unitPrice: number;
  vatRate?: number;
  batchLotNo?: string | null;
  serialNo?: string | null;
  /**
   * EPIC-05-TRACE-UNIT-001 — one entry per physical unit on a SERIALIZED
   * line of quantity N, in order. An empty entry is an explicit "this unit
   * has no manufacturer serial". Empty array = not supplied, and the legacy
   * single `serialNo` contract applies unchanged.
   */
  serialNumbers: string[];
  expiryDate?: Date | null;
  /**
   * EPIC-05-INV-PROC-CONSISTENCY-001 (controller review, finding #7/C2) —
   * GS1 AI (11), carried the same way expiryDate already is. Written into
   * InventoryBatch.manufactureDate at approval.
   */
  manufactureDate?: Date | null;
};

/**
 * Upper bound on per-unit serials for ONE invoice line. A SERIALIZED line
 * materializes one InventoryBatch + one InventoryCustodyRecord + one
 * InventoryTransaction per entry inside a single transaction, so an
 * unbounded array is an unbounded transaction. 500 is far above any real
 * dental receipt (implants arrive in tens) and far below a size that could
 * hold a connection open long enough to matter.
 */
const MAX_SERIAL_NUMBERS_PER_LINE = 500;

export class LineValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LineValidationError';
  }
}

/**
 * EPIC-05-INV-PROC-CONSISTENCY-001 (controller review round 3, P0 #2) — a
 * line's lot/serial/date data failed the CANONICAL traceability contract
 * (services/inventory/traceabilityInput.ts), the same one routes/inventory.ts's
 * opening-batch path and the Excel importer already answer to. Kept distinct
 * from LineValidationError (a pure shape/type problem) because this one
 * carries the structured per-field refusal list a client needs to point the
 * operator at the right field, not just a message.
 */
export class LineTraceabilityValidationError extends Error {
  constructor(
    public readonly lineIndex: number,
    public readonly errors: TraceabilityError[],
  ) {
    super('Purchase invoice line traceability data is invalid');
    this.name = 'LineTraceabilityValidationError';
  }
}

/** NUMERIC(18,2) holds < 1e16; one line is capped well below so a whole invoice of lines cannot overflow. */
const MAX_LINE_AMOUNT = 1e12;

export function parseLines(raw: unknown): LineInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LineValidationError('items must be a non-empty array');
  }
  return raw.map((line: any, idx: number) => {
    if (!line || typeof line !== 'object') throw new LineValidationError(`items[${idx}] must be an object`);
    const inventoryItemId = line.inventoryItemId != null ? String(line.inventoryItemId) : '';
    if (!inventoryItemId) throw new LineValidationError(`items[${idx}].inventoryItemId is required`);
    // NORASTOCK-DECIMAL: every figure is quantised to its NUMERIC scale HERE, so the
    // value that is validated, totalled and persisted is one and the same number.
    const quantity = Number.isFinite(Number(line.quantity)) ? roundQuantity(Number(line.quantity)) : NaN;
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9) throw new LineValidationError(`items[${idx}].quantity must be a positive number of at most 1e9`);
    const unitPrice = Number.isFinite(Number(line.unitPrice)) ? roundUnitPrice(Number(line.unitPrice)) : NaN;
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 1e9) throw new LineValidationError(`items[${idx}].unitPrice must be a non-negative number of at most 1e9`);
    const vatRate = line.vatRate != null && Number.isFinite(Number(line.vatRate)) ? roundTo(Number(line.vatRate), SCALE.vatRate) : line.vatRate != null ? NaN : 0;
    // vatRate is a FRACTION (0.20 = 20%), matching schema.prisma's comment-free
    // but consistently-used convention across this file. 1 (100%) is the
    // highest rate that can ever be meaningful; anything above it is a unit
    // mistake (e.g. a caller sending "20" instead of "0.20"), not a real tax.
    if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 1) {
      throw new LineValidationError(`items[${idx}].vatRate must be between 0 and 1`);
    }
    if (mulRound(quantity, unitPrice, SCALE.money) >= MAX_LINE_AMOUNT) {
      throw new LineValidationError(`items[${idx}] amount (quantity x unitPrice) must be below ${MAX_LINE_AMOUNT}`);
    }
    // SHAPE only. Whether the COUNT matches the line's unit count, and
    // whether the entries are unique, is decided at APPROVAL by the single
    // canonical planner (services/inventory/trackingType.ts#planSerializedUnits)
    // — the point where the item's trackingType, its unit conversion and its
    // row lock are all in hand. Re-deriving quantityInBaseUnit here to
    // validate earlier would be a second copy of that conversion.
    let serialNumbers: string[] = [];
    if (line.serialNumbers !== undefined && line.serialNumbers !== null) {
      if (!Array.isArray(line.serialNumbers)) throw new LineValidationError(`items[${idx}].serialNumbers must be an array of strings`);
      if (line.serialNumbers.length > MAX_SERIAL_NUMBERS_PER_LINE) {
        throw new LineValidationError(`items[${idx}].serialNumbers may carry at most ${MAX_SERIAL_NUMBERS_PER_LINE} entries`);
      }
      serialNumbers = line.serialNumbers.map((entry: unknown) => (entry == null ? '' : String(entry).trim()));
    }

    // EPIC-05-INV-PROC-CONSISTENCY-001 (controller review round 3, P0 #2) —
    // lot/serial/manufacture/expiry go through the SAME normalization
    // boundary the opening-batch path (routes/inventory.ts) and the Excel
    // importer already call, rather than a THIRD ad-hoc `new Date(...)`
    // parser: an unparseable date, or an expiry before its own manufacture
    // date, is refused here — BEFORE any row exists — instead of reaching
    // Prisma as a raw Invalid Date or being written and only misbehaving
    // later at FEFO/approval time. This closes the direct-API bypass the
    // frontend's own manufactureAfterExpiry check could never enforce alone.
    const trace = normalizeTraceabilityInput({
      lotNumber: line.batchLotNo,
      serialNumber: line.serialNo,
      manufactureDate: line.manufactureDate,
      expiryDate: line.expiryDate,
    });
    if (!trace.ok) throw new LineTraceabilityValidationError(idx, trace.errors);

    return {
      inventoryItemId,
      description: line.description ? String(line.description) : null,
      quantity,
      unitId: line.unitId != null ? String(line.unitId) : null,
      unitPrice,
      vatRate,
      batchLotNo: trace.value.lotNo,
      serialNo: trace.value.serialNo,
      serialNumbers,
      expiryDate: trace.value.expiryDate,
      manufactureDate: trace.value.manufactureDate,
    };
  });
}

/** Rounds one amount to cents using the same canonical rule sumMoney() uses per addend. */
export function roundMoney(amount: number): number {
  return toCanonicalMinorUnits(amount) / 100;
}

/**
 * Totals are always server-computed from the lines, never trusted from the
 * client — same principle as every other money-bearing create route in this
 * codebase. lineTotal is the line's gross amount (net + VAT); subtotal/
 * vatAmount/total are the header-level sums.
 *
 * ROUNDING CONTRACT (US-05.4-E2E131-VAT-001): each line's net and VAT amount
 * are rounded to cents FIRST (roundMoney, the same toFixed(6)-then-integer
 * rule server/src/utils/money.ts#sumMoney uses per addend — plain
 * `net * vatRate` float multiplication is never persisted directly). The
 * header subtotal/vatAmount/total are then the exact integer-cent sum of
 * those already-rounded per-line amounts, so `subtotal + vatAmount === total`
 * holds exactly (no double-rounding) and mixed VAT rates on one invoice never
 * accumulate float drift across lines.
 */
export function computeTotals(lines: LineInput[]) {
  const withTotals = lines.map((line) => {
    // NORASTOCK-DECIMAL: the products are EXACT decimal arithmetic (never a
    // double multiplication) rounded half-up to cents once per amount - the
    // same rule as before, minus the float representation error. The header
    // sums are exact sums of the already-rounded per-line amounts.
    const net = mulRound(line.quantity, line.unitPrice, SCALE.money);
    const vat = mulRound(net, line.vatRate ?? 0, SCALE.money);
    return { ...line, netAmount: net, vatAmount: vat, lineTotal: sumExact([net, vat], SCALE.money) };
  });
  const subtotal = sumExact(withTotals.map((l) => l.netAmount), SCALE.money);
  const vatAmount = sumExact(withTotals.map((l) => l.vatAmount), SCALE.money);
  const total = sumExact(withTotals.map((l) => l.lineTotal), SCALE.money);
  return { lines: withTotals, subtotal, vatAmount, total };
}

async function assertItemsBelongToSite(siteId: string, lines: LineInput[]): Promise<{ error: string; code: string } | null> {
  const ids = [...new Set(lines.map((l) => l.inventoryItemId))];
  const items = await prisma.inventoryItem.findMany({ where: { id: { in: ids }, siteId }, select: { id: true } });
  if (items.length !== ids.length) {
    return { error: 'One or more inventoryItemId values do not belong to this site', code: 'PURCHASE_INVOICE_ITEM_CROSS_CLINIC' };
  }
  return null;
}

/**
 * EPIC-05-UX-CONV-001 — a Pasif (inactive) product cannot be put on a NEW
 * purchase line. `alreadyOnInvoice` are the item ids a draft ALREADY carried
 * before this edit: PUT replaces the whole line set, so a product deactivated
 * after it was added must not make an unrelated edit (changing another line's
 * quantity) impossible — only ADDING the inactive product, or switching a line
 * to it, is refused. Returns the index of the first offending line so the
 * client can point at it.
 */
async function assertItemsActive(
  siteId: string,
  lines: LineInput[],
  alreadyOnInvoice: ReadonlySet<string> = new Set(),
): Promise<{ error: string; code: string; lineIndex: number } | null> {
  const candidateIds = [...new Set(lines.map((l) => l.inventoryItemId).filter((id) => !alreadyOnInvoice.has(id)))];
  if (candidateIds.length === 0) return null;
  const inactive = await prisma.inventoryItem.findMany({
    where: { id: { in: candidateIds }, siteId, isActive: false },
    select: { id: true },
  });
  if (inactive.length === 0) return null;
  const inactiveIds = new Set(inactive.map((i) => i.id));
  return {
    error: 'One or more products on this invoice are inactive; reactivate them or choose another product',
    code: 'PURCHASE_INVOICE_ITEM_INACTIVE',
    lineIndex: lines.findIndex((l) => inactiveIds.has(l.inventoryItemId)),
  };
}

async function assertSupplierBelongsToSite(siteId: string, supplierId: string): Promise<{ error: string; code: string } | null> {
  const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, siteId } });
  if (!supplier) {
    return { error: 'supplierId does not belong to this site', code: 'PURCHASE_INVOICE_SUPPLIER_CROSS_CLINIC' };
  }
  return null;
}

function validateDocumentKey(siteId: string, documentKey: unknown): { error: string; code: string } | null {
  if (documentKey == null) return null;
  const key = String(documentKey);
  if (!isSafeStorageKey(key) || !key.startsWith(`${siteId}/`)) {
    return { error: 'documentKey is not a valid object-storage key for this site', code: 'PURCHASE_INVOICE_DOCUMENT_KEY_INVALID' };
  }
  return null;
}

/**
 * EPIC-05-UX-CONV-002 — the columns `GET /purchase-invoices` will sort by.
 * Same contract as every other inventory list: an unknown key falls back to
 * the default ordering, nothing is interpolated into a query. See
 * services/inventory/listQuery.ts.
 */
const PURCHASE_INVOICE_SORTS: ReadonlyArray<SortSpec<Prisma.PurchaseInvoiceOrderByWithRelationInput>> = [
  { key: 'invoiceNo', build: (o) => [{ invoiceNo: o }] },
  { key: 'invoiceDate', build: (o) => [{ invoiceDate: o }] },
  { key: 'dueDate', build: (o) => [{ dueDate: o }] },
  { key: 'supplier', build: (o) => [{ supplier: { name: o } }, { invoiceDate: 'desc' }] },
  { key: 'total', build: (o) => [{ total: o }], requiresCapability: 'inventory.cost.read' },
  { key: 'status', build: (o) => [{ status: o }, { invoiceDate: 'desc' }] },
];

// SEC (NoraStock hardening; NoraMedi serves these to every inventory.read role): money fields only for inventory.cost.read,
// consistent with /purchase-invoices/last-prices and projectInventoryCost.
const INVOICE_COST_FIELDS = ['subtotal', 'vatAmount', 'total'] as const;
const INVOICE_LINE_COST_FIELDS = ['unitPrice', 'lineTotal'] as const;
function stripFields<T extends Record<string, unknown>>(row: T, fields: readonly string[], allowed: boolean): T {
  if (allowed) return row;
  const out: Record<string, unknown> = { ...row };
  for (const f of fields) delete out[f];
  return out as T;
}
function stripInvoiceCost<T extends Record<string, unknown>>(row: T, allowed: boolean): T {
  return stripFields(row, INVOICE_COST_FIELDS, allowed);
}
function stripInvoiceLineCost<T extends Record<string, unknown>>(row: T, allowed: boolean): T {
  return stripFields(row, INVOICE_LINE_COST_FIELDS, allowed);
}

const PURCHASE_INVOICE_LIST_DEFAULT_LIMIT = 50;
const PURCHASE_INVOICE_LIST_MAX_LIMIT = 500;

// ── GET /api/purchase-invoices ───────────────────────────────────────────────
// EPIC-05-UX-CONV-002 adds free-text search, an amount range, sorting and
// bounded pagination on top of the pre-existing supplier/status/date filters.
// The response stays a raw ARRAY (every existing consumer is unchanged); the
// page total travels in `X-Total-Count`, the resolved ordering in
// `X-Applied-Sort`/`X-Applied-Order`.
//
// Unlike GET /inventory, this list DOES default to a page: an invoice list
// grows monotonically forever, so "everything" is never the right default.
router.get('/purchase-invoices', requireProcurementPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId, permissions } = inventoryContext(req);
  const canReadCost = permissions.has('inventory.cost.read');
  const { supplierId, status, from, to } = req.query;

  const where: any = { siteId };
  if (supplierId) where.supplierId = String(supplierId);
  if (status) where.status = String(status);
  if (from || to) {
    where.invoiceDate = {};
    if (from) where.invoiceDate.gte = new Date(String(from));
    if (to) where.invoiceDate.lte = new Date(String(to));
  }

  const searchTerm = normalizeSearchTerm(req.query.search);
  if (searchTerm) {
    where.OR = [
      { invoiceNo: { contains: searchTerm, mode: 'insensitive' } },
      { supplier: { name: { contains: searchTerm, mode: 'insensitive' } } },
    ];
  }

  // SEC: the amount range and the `total` sort are cost oracles; without inventory.cost.read they are ignored.
  const amountRange = canReadCost ? numericRangeWhere(req.query.amountMin, req.query.amountMax) : null;
  if (amountRange) where.total = amountRange;

  const { orderBy, appliedSort, appliedOrder } = resolveSort<Prisma.PurchaseInvoiceOrderByWithRelationInput>({
    sort: req.query.sort,
    order: req.query.order,
    specs: PURCHASE_INVOICE_SORTS,
    defaultOrderBy: [{ invoiceDate: 'desc' }, { id: 'desc' }],
    tiebreaker: { id: 'desc' },
    defaultOrder: 'desc',
    capabilities: canReadCost ? new Set(['inventory.cost.read']) : new Set<string>(),
  });

  const { limit, offset } = resolvePage({
    limit: req.query.limit,
    offset: req.query.offset,
    defaultLimit: PURCHASE_INVOICE_LIST_DEFAULT_LIMIT,
    maxLimit: PURCHASE_INVOICE_LIST_MAX_LIMIT,
  });

  try {
    const [total, invoices] = await Promise.all([
      prisma.purchaseInvoice.count({ where }),
      prisma.purchaseInvoice.findMany({
        where,
        include: {
          supplier: { select: { id: true, name: true } },
          // EPIC-05-INV-PROC-CONSISTENCY-001 (D2) — the list needs a compact
          // item summary ("first 2-3 product names + N ürün") without a
          // detail fetch per row. This stays inside the SAME findMany
          // (no N+1): itemCount is derived from the full `items` array
          // BEFORE it is capped, so a later `take` here could never be
          // mistaken for the true count.
          items: { select: { id: true, inventoryItem: { select: { name: true } } } },
        },
        orderBy,
        skip: offset,
        take: limit,
      }),
    ]);

    res.setHeader('X-Total-Count', String(total));
    if (appliedSort) {
      res.setHeader('X-Applied-Sort', appliedSort);
      res.setHeader('X-Applied-Order', appliedOrder);
    }
    res.json(
      invoices.map((inv) => ({
        ...stripInvoiceCost(inv, canReadCost),
        itemCount: inv.items.length,
        itemNames: inv.items.slice(0, 3).map((it) => it.inventoryItem.name),
        items: undefined,
      })),
    );
  } catch (err) {
    console.error('Purchase invoices list error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch purchase invoices' });
  }
});

// ── GET /api/purchase-invoices/last-prices ───────────────────────────────────
// EPIC-05-UX-CONV-002 — the source behind "Birim Alış Fiyatı" auto-fill on a
// new invoice line.
//
// MOUNT ORDER IS LOAD-BEARING: `GET /purchase-invoices/:id` below matches ANY
// single segment, so this literal route must be registered BEFORE it or it
// would be answered as "an invoice whose id is 'last-prices'" (a 404). Same
// hazard routes/inventoryConsumptionReports.ts documents for
// `GET /inventory/:id`, and pinned by tests/inventoryRouteMountOrder.test.ts.
//
// GATE: `inventory.cost.read`, not `inventory.read`. This endpoint's whole
// payload is money. Every role that can create a purchase invoice
// (`inventory.purchase.manage` — OWNER / ORG_ADMIN / CLINIC_MANAGER /
// WAREHOUSE_MANAGER) also holds cost.read per the permission matrix, so the
// form is unaffected; WAREHOUSE_STAFF, which holds neither, is refused here
// exactly as it is refused every other cost field.
//
// See services/inventory/purchasePriceSource.ts for WHY the item's own
// `unitCost` column is deliberately not consulted.
router.get('/purchase-invoices/last-prices', requireProcurementPermission('inventory.cost.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const raw = typeof req.query.inventoryItemIds === 'string' ? req.query.inventoryItemIds : '';
  const inventoryItemIds = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);

  if (inventoryItemIds.length === 0) {
    return res.status(400).json({ error: 'inventoryItemIds is required', code: 'PURCHASE_PRICE_ITEMS_REQUIRED' });
  }
  if (inventoryItemIds.length > MAX_PRICE_LOOKUP_ITEMS) {
    return res.status(400).json({
      error: `inventoryItemIds may name at most ${MAX_PRICE_LOOKUP_ITEMS} items`,
      code: 'PURCHASE_PRICE_TOO_MANY_ITEMS',
    });
  }

  try {
    // Cross-clinic reads are impossible by construction: `siteId` comes
    // from inventoryContext(req) and is pinned on BOTH the line and its
    // parent invoice inside findLastApprovedPurchasePrices. An item id from
    // another clinic simply matches nothing and is absent from the result —
    // it is never reported as "exists but unpriced".
    const prices = await findLastApprovedPurchasePrices({ siteId, inventoryItemIds });
    res.json({ prices });
  } catch (err) {
    console.error('Purchase invoice last-price lookup error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to look up purchase prices' });
  }
});

// ── GET /api/purchase-invoices/:id ───────────────────────────────────────────
router.get('/purchase-invoices/:id', requireProcurementPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId, permissions } = inventoryContext(req);
  const id = getParam(req, 'id');

  try {
    const invoice = await prisma.purchaseInvoice.findFirst({
      where: { id, siteId },
      include: {
        supplier: true,
        items: { include: { inventoryItem: { select: { id: true, name: true, trackingType: true, isActive: true } }, unit: true } },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Purchase invoice not found', code: 'PURCHASE_INVOICE_NOT_FOUND' });
    const canReadCost = permissions.has('inventory.cost.read');
    res.json({
      ...stripInvoiceCost(invoice, canReadCost),
      items: invoice.items.map((it) => stripInvoiceLineCost(it, canReadCost)),
    });
  } catch (err) {
    console.error('Purchase invoice get error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch purchase invoice' });
  }
});

// ── POST /api/purchase-invoices ──────────────────────────────────────────────
router.post('/purchase-invoices', requireProcurementPermission('inventory.purchase.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const { supplierId, invoiceNo, invoiceDate, dueDate, currency, notes, documentKey, locationId } = req.body;

  if (!supplierId || !invoiceNo || !invoiceDate) {
    return res.status(400).json({ error: 'supplierId, invoiceNo, and invoiceDate are required', code: 'PURCHASE_INVOICE_FIELDS_REQUIRED' });
  }

  let lines: LineInput[];
  try {
    lines = parseLines(req.body.items);
  } catch (err) {
    if (err instanceof LineValidationError) return res.status(400).json({ error: err.message, code: 'PURCHASE_INVOICE_LINE_INVALID' });
    if (err instanceof LineTraceabilityValidationError) {
      return res.status(400).json({
        error: err.message,
        code: 'PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID',
        lineIndex: err.lineIndex,
        details: err.errors,
      });
    }
    throw err;
  }

  const supplierErr = await assertSupplierBelongsToSite(siteId, String(supplierId));
  if (supplierErr) return res.status(400).json(supplierErr);

  const itemErr = await assertItemsBelongToSite(siteId, lines);
  if (itemErr) return res.status(400).json(itemErr);

  const inactiveErr = await assertItemsActive(siteId, lines);
  if (inactiveErr) return res.status(409).json(inactiveErr);

  const docErr = validateDocumentKey(siteId, documentKey);
  if (docErr) return res.status(400).json(docErr);

  // EPIC-05-INV-WAREHOUSE-001 — optional requested receiving destination.
  // Omitted means "use the clinic's default location", resolved at approval.
  if (locationId != null) {
    try {
      await validateLocationForSite(siteId, String(locationId));
    } catch (err) {
      if (err instanceof LocationServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      throw err;
    }
  }

  const { lines: linesWithTotals, subtotal, vatAmount, total } = computeTotals(lines);

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      const created = await tx.purchaseInvoice.create({
        data: {
          siteId,
          supplierId: String(supplierId),
          invoiceNo: String(invoiceNo),
          invoiceDate: new Date(String(invoiceDate)),
          dueDate: dueDate ? new Date(String(dueDate)) : null,
          subtotal,
          vatAmount,
          total,
          currency: currency ? String(currency) : 'TRY',
          status: 'draft',
          notes: notes ? String(notes) : null,
          documentKey: documentKey ? String(documentKey) : null,
          receivingLocationId: locationId != null ? String(locationId) : null,
          createdById: userId,
          items: {
            create: linesWithTotals.map((line) => ({
              siteId,
              inventoryItemId: line.inventoryItemId,
              description: line.description,
              quantity: line.quantity,
              unitId: line.unitId,
              unitPrice: line.unitPrice,
              vatRate: line.vatRate ?? 0,
              lineTotal: line.lineTotal,
              batchLotNo: line.batchLotNo,
              serialNo: line.serialNo,
              serialNumbers: line.serialNumbers,
              expiryDate: line.expiryDate,
              manufactureDate: line.manufactureDate,
            })),
          },
        },
        include: { items: true },
      });
      await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId, siteId, action: 'purchase_invoice.create', entityType: 'purchase_invoice', entityId: created.id, metadata: { invoiceNo: created.invoiceNo, supplierId: created.supplierId, total: created.total, currency: created.currency } });
      return created;
    });

    res.status(201).json(invoice);
  } catch (err: any) {
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'An invoice with this number already exists for this supplier', code: 'PURCHASE_INVOICE_NUMBER_DUPLICATE' });
    }
    console.error('Purchase invoice create error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to create purchase invoice' });
  }
});

// ── PUT /api/purchase-invoices/:id ───────────────────────────────────────────
// Editing a draft only — an approved/cancelled invoice is immutable.
router.put('/purchase-invoices/:id', requireProcurementPermission('inventory.purchase.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const id = getParam(req, 'id');
  const { supplierId, invoiceNo, invoiceDate, dueDate, currency, notes, documentKey, locationId } = req.body;

  try {
    const existing = await prisma.purchaseInvoice.findFirst({ where: { id, siteId } });
    if (!existing) return res.status(404).json({ error: 'Purchase invoice not found', code: 'PURCHASE_INVOICE_NOT_FOUND' });
    if (existing.status !== 'draft') {
      return res.status(409).json({ error: 'Only a draft invoice can be edited', code: 'PURCHASE_INVOICE_NOT_DRAFT' });
    }

    if (supplierId != null) {
      const supplierErr = await assertSupplierBelongsToSite(siteId, String(supplierId));
      if (supplierErr) return res.status(400).json(supplierErr);
    }

    const docErr = validateDocumentKey(siteId, documentKey);
    if (docErr) return res.status(400).json(docErr);

    if (locationId != null) {
      try {
        await validateLocationForSite(siteId, String(locationId));
      } catch (err) {
        if (err instanceof LocationServiceError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        throw err;
      }
    }

    let itemsUpdate: ReturnType<typeof computeTotals> | null = null;
    if (req.body.items !== undefined) {
      let lines: LineInput[];
      try {
        lines = parseLines(req.body.items);
      } catch (err) {
        if (err instanceof LineValidationError) return res.status(400).json({ error: err.message, code: 'PURCHASE_INVOICE_LINE_INVALID' });
        if (err instanceof LineTraceabilityValidationError) {
          return res.status(400).json({
            error: err.message,
            code: 'PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID',
            lineIndex: err.lineIndex,
            details: err.errors,
          });
        }
        throw err;
      }
      const itemErr = await assertItemsBelongToSite(siteId, lines);
      if (itemErr) return res.status(400).json(itemErr);
      const currentLines = await prisma.purchaseInvoiceItem.findMany({
        where: { invoiceId: id, siteId },
        select: { inventoryItemId: true },
      });
      const inactiveErr = await assertItemsActive(siteId, lines, new Set(currentLines.map((l) => l.inventoryItemId)));
      if (inactiveErr) return res.status(409).json(inactiveErr);
      itemsUpdate = computeTotals(lines);
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (itemsUpdate) {
        // Draft-only edit: replace the line set wholesale. Safe because an
        // approved invoice (which has already normalized quantities/batches
        // against its line ids) can never reach this branch.
        await tx.purchaseInvoiceItem.deleteMany({ where: { invoiceId: id } });
        await tx.purchaseInvoiceItem.createMany({
          data: itemsUpdate.lines.map((line) => ({
            siteId,
            invoiceId: id,
            inventoryItemId: line.inventoryItemId,
            description: line.description,
            quantity: line.quantity,
            unitId: line.unitId,
            unitPrice: line.unitPrice,
            vatRate: line.vatRate ?? 0,
            lineTotal: line.lineTotal,
            batchLotNo: line.batchLotNo,
            serialNo: line.serialNo,
            serialNumbers: line.serialNumbers,
            expiryDate: line.expiryDate,
            manufactureDate: line.manufactureDate,
          })),
        });
      }

      const row = await tx.purchaseInvoice.update({
        where: { id },
        data: {
          ...(supplierId != null && { supplierId: String(supplierId) }),
          ...(invoiceNo != null && { invoiceNo: String(invoiceNo) }),
          ...(invoiceDate != null && { invoiceDate: new Date(String(invoiceDate)) }),
          ...(dueDate !== undefined && { dueDate: dueDate ? new Date(String(dueDate)) : null }),
          ...(currency != null && { currency: String(currency) }),
          ...(notes !== undefined && { notes: notes ? String(notes) : null }),
          ...(documentKey !== undefined && { documentKey: documentKey ? String(documentKey) : null }),
          ...(locationId !== undefined && { receivingLocationId: locationId ? String(locationId) : null }),
          ...(itemsUpdate && { subtotal: itemsUpdate.subtotal, vatAmount: itemsUpdate.vatAmount, total: itemsUpdate.total }),
        },
        include: { items: true },
      });
      await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId, siteId, action: 'purchase_invoice.update', entityType: 'purchase_invoice', entityId: id, metadata: { invoiceNo: row.invoiceNo, total: row.total, itemsReplaced: itemsUpdate != null } });
      return row;
    });

    res.json(updated);
  } catch (err: any) {
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'An invoice with this number already exists for this supplier', code: 'PURCHASE_INVOICE_NUMBER_DUPLICATE' });
    }
    console.error('Purchase invoice update error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to update purchase invoice' });
  }
});

// ── POST /api/purchase-invoices/:id/approve ──────────────────────────────────
router.post('/purchase-invoices/:id/approve', requireProcurementPermission('inventory.purchase.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const id = getParam(req, 'id');

  try {
    // EPIC-05-UX-CONV-001 — approval RECEIVES stock, which is new business
    // activity, so a draft that still carries a product deactivated after the
    // line was added is refused here (before any stock code runs) and names the
    // line. The remedy is either reactivating the product or removing the line.
    const inactiveLine = await prisma.purchaseInvoiceItem.findFirst({
      where: { invoiceId: id, siteId, invoice: { status: 'draft' }, inventoryItem: { isActive: false } },
      select: { id: true },
    });
    if (inactiveLine) {
      return res.status(409).json({
        error: 'A product on this invoice is inactive; reactivate it or remove the line before approving',
        code: 'PURCHASE_INVOICE_ITEM_INACTIVE',
        lineId: inactiveLine.id,
      });
    }

    // The audit row + 'stock.movement.recorded' outbox events are written by the service INSIDE its transaction.
    const result = await approvePurchaseInvoice({ organizationId, siteId, invoiceId: id, actorUserId: userId, audit: auditFromRequest(req) });

    res.json(result);
  } catch (err) {
    handlePurchasingError(err, res);
  }
});

// ── POST /api/purchase-invoices/:id/cancel ───────────────────────────────────
router.post('/purchase-invoices/:id/cancel', requireProcurementPermission('inventory.purchase.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const id = getParam(req, 'id');
  const { reason } = req.body;

  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: 'reason is required to cancel a purchase invoice', code: 'PURCHASE_INVOICE_CANCEL_REASON_REQUIRED' });
  }

  try {
    await cancelPurchaseInvoice({ organizationId, siteId, invoiceId: id, actorUserId: userId, reason: String(reason).trim(), audit: auditFromRequest(req) });

    res.json({ invoiceId: id, status: 'cancelled' });
  } catch (err) {
    handlePurchasingError(err, res);
  }
});

function handlePurchasingError(err: unknown, res: Response): void {
  if (err instanceof PurchaseInvoiceNotFoundError) {
    res.status(404).json({ error: err.message, code: err.code });
    return;
  }
  // EPIC-05-INV-WAREHOUSE-001 — the invoice's requested receiving location
  // was deactivated (or never belonged to this clinic) since the draft was
  // saved; re-checked fresh at approval time, never trusted from the draft.
  if (err instanceof LocationServiceError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect D) — same code every other
  // quantity-precision violation in this codebase already reports (routes/
  // inventory.ts, routes/inventoryBatches.ts), not a purchasing-specific one.
  if (err instanceof QuantityPrecisionInvalidError) {
    res.status(400).json({ error: err.message, code: err.code });
    return;
  }
  // EPIC-05-TRACE-UNIT-001 — a serialized line whose per-unit serial data does
  // not describe N indivisible units. Reported BEFORE the generic 400 branch
  // below so the precise planner code (and its expected/received counts, or the
  // offending duplicate) reaches the client instead of a bare message.
  if (err instanceof PurchaseInvoiceSerializedUnitPlanError) {
    res.status(400).json({
      error: err.message,
      code: err.code,
      lineId: err.lineId,
      ...(err.expected !== undefined && { expected: err.expected }),
      ...(err.received !== undefined && { received: err.received }),
      ...(err.duplicate !== undefined && { duplicate: err.duplicate }),
    });
    return;
  }
  if (
    err instanceof PurchaseInvoiceEmptyError ||
    err instanceof PurchaseInvoiceCrossClinicReferenceError ||
    err instanceof PurchaseInvoiceLotNumberRequiredError ||
    err instanceof PurchaseInvoiceSerialNumberRequiredError
  ) {
    const lineId = (err as { lineId?: string }).lineId;
    res.status(400).json({ error: err.message, code: err.code, ...(lineId ? { lineId } : {}) });
    return;
  }
  if (
    err instanceof PurchaseInvoiceNotDraftError ||
    err instanceof PurchaseInvoiceAlreadyCancelledError ||
    err instanceof PurchaseInvoiceCancellationStockShortfallError ||
    err instanceof PurchaseInvoiceCancellationStockReservedError
  ) {
    res.status(409).json({ error: err.message, code: err.code });
    return;
  }
  console.error('Purchase invoice operation error:', safeErrorFields(err));
  res.status(500).json({ error: 'Purchase invoice operation failed' });
}

export default router;
