// Ported from NoraMedi server/src/routes/inventory.ts @35fe2b53 — clinic→site (server-resolved via requireInventoryPermission), entitlement-free inline role checks → requireInventoryPermission(...) guards, treatmentCase joins → opaque external* refs, logActivity → audit/outbox, + maximumStock.
import express, { type Response } from 'express';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import prisma from '../db.js';
import { SCALE, roundQuantity, subRound, sumExact } from '../lib/decimalMath.js';
import type { Tx as DbTx, Numeric } from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import {
  mayViewSubjectLinkage,
  projectInventoryCost,
  canRecordInventoryTransactionType,
} from '../permissions/inventoryPermissions.js';
import { computeWarehouseAvailableStock } from '../services/inventory/stockAvailability.js';
import {
  acquireManualStockMovementRequestLock,
  resolveManualOutUnitsInTx,
  retireManualOutUnitsInTx,
  readManualOutUnlabeledCapacityInTx,
  consumeUnlabeledBatchQuantityInTx,
  CustodyServiceError,
  type CustodyActorContext,
} from '../services/inventory/custodyService.js';
import {
  resolveManualOutTerminal,
  planManualOutSelection,
  resolveSingleBatch,
  manualStockOutEventReason,
  quantitiesEqual,
  STOCK_MOVEMENT_REQUEST_ID_PATTERN,
  STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE,
} from '../services/inventory/manualStockOutReconciliation.js';
import { writeAuditLogInTx, auditFromRequest } from '../audit/auditLog.js';
import { enqueueOutboxEvent } from '../integration/outbox.js';
import { integrationSource } from '../integration/source.js';
import { enqueueLowStockEvent, notifyLowStock } from '../services/inventory/inventoryAlerts.js';
import { safeErrorFields } from '../utils/safeError.js';
import { MAX_MOVEMENT_QUANTITY } from '../services/consumption/consume.js';
import { reservedByItem } from '../services/consumption/common.js';
import { logger } from '../logger.js';
import {
  resolveSort,
  resolvePage,
  parseStockStatus,
  stockStatusWhere,
  normalizeSearchTerm,
  type SortSpec,
} from '../services/inventory/listQuery.js';
import {
  INVENTORY_TRACKING_TYPES,
  evaluateTrackingTypeTransition,
  parseInventoryTrackingType,
  type InventoryTrackingType,
} from '../services/inventory/trackingType.js';
import {
  computeQuantityInBaseUnit,
  isCoherentUnitConfiguration,
  isConsumptionUnitChangeBlocked,
  isConversionFactorChangeBlocked,
  isValidConversionFactor,
  isValidQuantity,
  InventoryUnitConversionError,
  resolveUnitRole,
} from '../services/inventory/inventoryUnitConversion.js';
import { normalizeGtin } from '../services/inventory/gs1.js';
import {
  buildTransactionHistoryWhere,
  type TransactionHistoryIntegrationContext,
  TransactionHistoryFilterError,
  TX_HISTORY_SORTS,
  TX_HISTORY_DEFAULT_ORDER_BY,
  TX_HISTORY_TIEBREAKER,
  TX_HISTORY_DEFAULT_LIMIT,
  TX_HISTORY_MAX_LIMIT,
} from '../services/inventory/transactionHistoryQuery.js';
import { siteTimezone } from '../services/inventory/transactionHistoryExport.js';
import {
  assertLotDataForTrackingType,
  LotDataRequiredError,
  SerialDataRequiredError,
  SerializedQuantityInvalidError,
} from '../services/inventory/batchService.js';
import {
  normalizeTraceabilityInput,
  type CanonicalTraceability,
} from '../services/inventory/traceabilityInput.js';
import { assertQuantityPrecision, QuantityPrecisionInvalidError } from '../services/inventory/quantityPrecision.js';

const router = express.Router();

/**
 * NoraStock: every route here is guarded by `requireInventoryPermission(...)`
 * (core feature `inventory`). NoraMedi's router was entitlement-free with
 * inline effective-role checks (see its SCOPE CORRECTION note); in NoraStock
 * the guard resolves the (organization, site, role) triple server-side, so
 * handlers read `inventoryContext(req)` and scope EVERY query by its `siteId`.
 * A body/query `siteId` is only a selector the guard re-authorizes.
 */

/**
 * EPIC-05-TRACE-UNIT-001 — the 400 payload for an unrecognized `trackingType`.
 * The accepted set is echoed back so a client never has to guess it.
 */
const TRACKING_TYPE_INVALID = {
  error: `trackingType must be one of: ${INVENTORY_TRACKING_TYPES.join(', ')}`,
  code: 'INVENTORY_TRACKING_TYPE_INVALID',
  accepted: INVENTORY_TRACKING_TYPES,
} as const;

/** Narrow a thrown value to a specific Prisma error code (P2002 = unique violation). */
function isPrismaKnownError(err: unknown, code: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;
}

/** DB triggers reject cross-site references; surfaced as 400 CROSS_SITE_REFERENCE (code must not rely on it). */
function isCrossSiteReference(err: unknown): boolean {
  return /NS_CROSS_SITE|cross.?site/i.test(String((err as { message?: unknown })?.message ?? ''));
}

/** EPIC-05-GS1-UDI-001 — the two GTIN refusals shared by create and update. */
const GTIN_INVALID = {
  error: 'gtin must be a valid GTIN-8/12/13/14 with a correct check digit',
  code: 'INVENTORY_GTIN_INVALID',
} as const;
const GTIN_ALREADY_MAPPED = {
  error: 'Another product in this site is already mapped to this GTIN',
  code: 'INVENTORY_GTIN_ALREADY_MAPPED',
} as const;

const MAXIMUM_STOCK_INVALID = {
  error: 'maximumStock must be a non-negative number and not lower than minimumStock',
  code: 'INVENTORY_MAXIMUM_STOCK_INVALID',
} as const;

const EXTERNAL_REF_INVALID = {
  error: 'External references must be non-empty strings of at most 200 characters',
  code: 'INVENTORY_EXTERNAL_REF_INVALID',
} as const;
const EXTERNAL_REF_MAX_LENGTH = 200;

/**
 * Opaque external context (NoraMedi's treatmentCaseId / treatmentPlanProcedureId
 * / serviceId, now caller-owned strings). NoraStock validates only the SHAPE:
 * the integrated product validates its own references before calling.
 * `undefined` = absent, `null` = invalid shape.
 */
function parseExternalRef(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > EXTERNAL_REF_MAX_LENGTH) return null;
  return trimmed;
}

/** Fields that tie a ledger row to an external subject/clinical context (hidden from roles without subject-linkage visibility). */
const EXTERNAL_LINKAGE_FIELDS = ['externalGroupRef', 'externalRefType', 'externalRefId', 'externalServiceRef'] as const;

function stripExternalLinkage<T extends Record<string, unknown>>(row: T): T {
  const copy: Record<string, unknown> = { ...row };
  for (const f of EXTERNAL_LINKAGE_FIELDS) delete copy[f];
  return copy as T;
}

/**
 * EPIC-05-UX-CONV-002 — the columns `GET /inventory` will sort by, and the
 * ONLY ones. A `?sort=` value outside this list falls back to the route's
 * documented default ordering (see listQuery.ts rule 1); nothing a caller
 * sends is ever interpolated into a query.
 *
 * `unitCost` carries `requiresCapability` because the value is stripped from
 * the response for a role without `inventory.cost.read`
 * (projectInventoryCost) — ordering BY a column whose values were just
 * removed would hand that role the cost ranking anyway.
 */
const INVENTORY_ITEM_SORTS: ReadonlyArray<SortSpec<Prisma.InventoryItemOrderByWithRelationInput>> = [
  { key: 'name', build: (o) => [{ name: o }] },
  { key: 'category', build: (o) => [{ category: o }, { name: 'asc' }] },
  { key: 'currentStock', build: (o) => [{ currentStock: o }] },
  { key: 'minimumStock', build: (o) => [{ minimumStock: o }] },
  { key: 'unitCost', build: (o) => [{ unitCost: o }], requiresCapability: 'inventory.cost.read' },
  { key: 'supplier', build: (o) => [{ supplier: o }, { name: 'asc' }] },
  { key: 'updatedAt', build: (o) => [{ updatedAt: o }] },
];

/**
 * Hard ceiling on one `GET /inventory` response. A caller that sends no
 * `limit` still gets this many rows at most; `X-Total-Count` reports the real
 * total whenever it is not.
 */
const INVENTORY_LIST_MAX_LIMIT = 2000;

/** Cap on the distinct free-text supplier values the filter dropdown offers. */
const SUPPLIER_NAME_OPTION_LIMIT = 200;

/**
 * Validates that a purchase/consumption unit reference belongs to the item's
 * own site and is active. Returns an error payload (never throws) so
 * routes can respond with a precise, localizable code.
 */
async function validateUnitReference(
  siteId: string,
  unitId: string,
): Promise<{ error: string; code: string } | null> {
  const unit = await prisma.inventoryUnit.findFirst({ where: { id: unitId, siteId } });
  if (!unit) {
    return { error: 'Inventory unit not found in this site', code: 'INVENTORY_UNIT_CROSS_SITE' };
  }
  if (!unit.isActive) {
    return { error: 'Inventory unit is inactive and cannot be assigned to new records', code: 'INVENTORY_UNIT_INACTIVE' };
  }
  return null;
}

// ── GET /inventory ───────────────────────────────────────────────────────────
// Server-side sorting, stock-status/supplier filtering and bounded pagination
// (see services/inventory/listQuery.ts). The response is a raw ARRAY; metadata
// travels in headers (`X-Total-Count`, `X-Applied-Sort`, `X-Applied-Order`).
// `unitCost` is stripped per role (projectInventoryCost) unless the caller
// holds `inventory.cost.read`.
router.get('/inventory', requireInventoryPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { category, lowStock, search, isActive, supplier } = req.query;
  const { siteId, role, permissions } = inventoryContext(req);

  // `sort=unitCost` is only honoured when the caller's role holds
  // inventory.cost.read; ordering by a stripped column would leak the ranking.
  const capabilities = new Set<string>();
  if (permissions.has('inventory.cost.read')) capabilities.add('inventory.cost.read');

  const where: Prisma.InventoryItemWhereInput = { siteId };
  // EPIC-05-UX-CONV-001 — product lifecycle filter: `true` (default) | `false` | `all`.
  if (isActive === 'all') {
    // no isActive constraint
  } else if (isActive !== undefined) {
    where.isActive = isActive === 'true';
  } else {
    where.isActive = true;
  }
  if (category) where.category = String(category);
  const searchTerm = normalizeSearchTerm(search);
  if (searchTerm) {
    where.OR = [
      { name: { contains: searchTerm, mode: 'insensitive' } },
      { supplier: { contains: searchTerm, mode: 'insensitive' } },
      { barcode: { contains: searchTerm, mode: 'insensitive' } },
    ];
  }
  const supplierTerm = normalizeSearchTerm(supplier);
  if (supplierTerm) where.supplier = { contains: supplierTerm, mode: 'insensitive' };

  // `lowStock=true` is the PRE-EXISTING spelling of `stockStatus=critical`.
  const stockStatus = parseStockStatus(req.query.stockStatus) ?? (lowStock === 'true' ? 'critical' : null);
  if (stockStatus) {
    Object.assign(where, stockStatusWhere(stockStatus, prisma.inventoryItem.fields.minimumStock));
  }

  const { orderBy, appliedSort, appliedOrder } = resolveSort<Prisma.InventoryItemOrderByWithRelationInput>({
    sort: req.query.sort,
    order: req.query.order,
    specs: INVENTORY_ITEM_SORTS,
    defaultOrderBy: [{ category: 'asc' }, { name: 'asc' }],
    tiebreaker: { id: 'asc' },
    capabilities,
  });

  const { limit, offset } = resolvePage({
    limit: req.query.limit,
    offset: req.query.offset,
    defaultLimit: INVENTORY_LIST_MAX_LIMIT,
    maxLimit: INVENTORY_LIST_MAX_LIMIT,
  });

  try {
    const [total, items] = await Promise.all([
      prisma.inventoryItem.count({ where }),
      prisma.inventoryItem.findMany({
        where,
        include: { purchaseUnit: true, consumptionUnit: true },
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

    // EPIC-05-UX-CONV-001 (production follow-up), GAP 2: "available in the
    // warehouse" — a PRESENTATION aggregate over custody records, never a
    // mutation of currentStock. See stockAvailability.ts's own header.
    const heldOutsideWarehouseAgg = items.length === 0 ? [] : await prisma.inventoryCustodyRecord.groupBy({
      by: ['itemId'],
      where: {
        siteId,
        itemId: { in: items.map((i) => i.id) },
        isActive: true,
        location: { not: 'WAREHOUSE' },
      },
      _sum: { quantity: true },
    });
    const heldOutsideWarehouseByItemId = new Map(heldOutsideWarehouseAgg.map((h) => [h.itemId, h._sum.quantity ?? 0]));

    const result = items.map((item) => ({
      ...projectInventoryCost(item, role),
      isLowStock: item.currentStock <= item.minimumStock,
      warehouseAvailableStock: computeWarehouseAvailableStock({
        currentStock: item.currentStock,
        heldOutsideWarehouse: heldOutsideWarehouseByItemId.get(item.id) ?? 0,
      }),
    }));

    res.json(result);
  } catch (err) {
    logger.error(safeErrorFields(err), 'Inventory list error');
    res.status(500).json({ error: 'Failed to fetch inventory' });
  }
});

// ── GET /inventory/supplier-names ────────────────────────────────────────────
// EPIC-05-UX-CONV-002. `InventoryItem.supplier` is FREE TEXT, not a foreign key
// into the Supplier directory — so the "Supplier" filter is populated from the
// distinct values actually present on this site's own items. Capped.
router.get('/inventory/supplier-names', requireInventoryPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  try {
    const rows = await prisma.inventoryItem.groupBy({
      by: ['supplier'],
      where: { siteId, isActive: true, supplier: { not: null } },
      orderBy: { supplier: 'asc' },
      take: SUPPLIER_NAME_OPTION_LIMIT,
    });
    const suppliers = rows
      .map((r) => r.supplier)
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    res.json({ suppliers, truncated: rows.length === SUPPLIER_NAME_OPTION_LIMIT });
  } catch (err) {
    logger.error(safeErrorFields(err), 'Inventory supplier names error');
    res.status(500).json({ error: 'Failed to fetch supplier names' });
  }
});

// ── GET /inventory/alerts ────────────────────────────────────────────────────
// Low-stock-threshold view over InventoryItem (currentStock <= minimumStock).
// `unitCost` is projected away for roles lacking 'inventory.cost.read'.
router.get('/inventory/alerts', requireInventoryPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId, role } = inventoryContext(req);
  try {
    const items = await prisma.inventoryItem.findMany({ where: { siteId, isActive: true } });
    const lowStock = items.filter((i) => i.currentStock <= i.minimumStock && i.minimumStock > 0);
    res.json({
      total: items.length,
      lowStockCount: lowStock.length,
      items: lowStock.map((i) => ({ ...projectInventoryCost(i, role), isLowStock: true })),
    });
  } catch (err) {
    logger.error(safeErrorFields(err), 'Inventory alerts error');
    res.status(500).json({ error: 'Failed to fetch inventory alerts' });
  }
});

/**
 * Integration context of the history filters (transactionHistoryQuery.ts): only for a session issued by an integration (FEDERATED /
 * DELEGATED); null for native sessions and API keys. `actorSubject` resolves through THIS integration's ExternalIdentity only (the
 * route's site scope is ANDed with the whole filter, so the resolved user can only narrow the caller's own site).
 */
async function historyIntegrationContext(req: AuthRequest): Promise<TransactionHistoryIntegrationContext | null> {
  const integrationId = req.user?.kind === 'session' ? req.user.integrationId ?? null : null;
  if (!integrationId) return null;
  const client = await prisma.integrationClient.findUnique({ where: { id: integrationId }, select: { id: true, kind: true } });
  if (!client) return null;
  const subject = typeof req.query.actorSubject === 'string' ? req.query.actorSubject.trim() : '';
  const identity = subject && subject.length <= 64
    ? await prisma.externalIdentity.findUnique({ where: { integrationId_externalSubject: { integrationId, externalSubject: subject } }, select: { userId: true } })
    : null;
  return { source: integrationSource(client), integrationId, actorUserId: identity?.userId ?? null };
}

// ── GET /inventory/transactions ──────────────────────────────────────────────
// Site-wide, recency-ordered movement feed (EPIC-05-INV-PROC-CONSISTENCY-001
// Group G / UX-CONV-001F): bounded paging + sort + filters, `X-Total-Count`,
// plain array body. Registered BEFORE `GET /inventory/:id` — mount order is
// load-bearing: `:id` would otherwise match "transactions" as an item id.
router.get('/inventory/transactions', requireInventoryPermission('inventory.movement.read'), async (req: AuthRequest, res: Response) => {
  const { siteId, role } = inventoryContext(req);
  const { limit, offset } = resolvePage({
    limit: req.query.limit,
    offset: req.query.offset,
    defaultLimit: TX_HISTORY_DEFAULT_LIMIT,
    maxLimit: TX_HISTORY_MAX_LIMIT,
  });

  try {
    // Calendar-day filters are site-local. The filter fragment is ANDed with —
    // never merged into — the tenant scope, so a foreign itemId/performedById
    // can only narrow to zero rows.
    const timeZone = await siteTimezone(siteId);
    const filterWhere = buildTransactionHistoryWhere(req.query as Record<string, unknown>, timeZone, await historyIntegrationContext(req));
    const where: Prisma.InventoryTransactionWhereInput = { AND: [{ siteId }, filterWhere as Prisma.InventoryTransactionWhereInput] };

    const { orderBy, appliedSort, appliedOrder } = resolveSort<Prisma.InventoryTransactionOrderByWithRelationInput>({
      sort: req.query.sort,
      order: req.query.order,
      specs: TX_HISTORY_SORTS as ReadonlyArray<never>,
      defaultOrderBy: TX_HISTORY_DEFAULT_ORDER_BY as Prisma.InventoryTransactionOrderByWithRelationInput[],
      tiebreaker: TX_HISTORY_TIEBREAKER as Prisma.InventoryTransactionOrderByWithRelationInput,
    });

    const [total, transactions] = await Promise.all([
      prisma.inventoryTransaction.count({ where }),
      prisma.inventoryTransaction.findMany({
        where,
        include: {
          item: { select: { id: true, name: true } },
          performedBy: { select: { id: true, name: true } },
          unit: true,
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

    const result = transactions.map((t) => projectInventoryCost(mayViewSubjectLinkage(role) ? t : stripExternalLinkage(t), role));
    res.json(result);
  } catch (err) {
    if (err instanceof TransactionHistoryFilterError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    logger.error(safeErrorFields(err), 'Inventory transactions fetch error');
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// ── GET /inventory/:id ───────────────────────────────────────────────────────
// Same read-only, cost-stripped, subject-linkage-stripped contract as the list
// route. An id from another site/organization is a 404, never data.
router.get('/inventory/:id', requireInventoryPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const id = getParam(req, 'id');
  const { siteId, role } = inventoryContext(req);

  try {
    const item = await prisma.inventoryItem.findFirst({
      where: { id, siteId },
      include: {
        purchaseUnit: true,
        consumptionUnit: true,
        transactions: {
          include: {
            performedBy: { select: { id: true, name: true } },
            unit: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        },
      },
    });

    if (!item) return res.status(404).json({ error: 'Item not found', code: 'INVENTORY_ITEM_NOT_FOUND' });

    // KVKK minimum-necessary: a role that may not see subject linkage must not
    // receive the embedded history's external refs. `unitCost` on the item AND
    // on each embedded transaction is gated by 'inventory.cost.read'.
    let transactions: any[] = item.transactions;
    if (!mayViewSubjectLinkage(role)) transactions = transactions.map((t) => stripExternalLinkage(t));
    transactions = transactions.map((t) => projectInventoryCost(t, role));
    const projectedItem = projectInventoryCost(item, role);

    res.json({ ...projectedItem, transactions, isLowStock: item.currentStock <= item.minimumStock });
  } catch (err) {
    logger.error(safeErrorFields(err), 'Inventory get error');
    res.status(500).json({ error: 'Failed to fetch inventory item' });
  }
});

// ── POST /inventory ──────────────────────────────────────────────────────────
// Item CREATION stays an INTENTIONAL narrow exception (EPIC-05-RBAC-006-R1):
// not derived from canonical inventory.product.manage (which also holds
// WAREHOUSE_MANAGER) — NoraMedi left creation OWNER/ORG_ADMIN/CLINIC_MANAGER-
// only (here: SITE_MANAGER) and pins that decision with a regression test. The
// guard carries inventory.product.manage; the role set below keeps the exception.
const CREATE_ALLOWED_ROLES: ReadonlySet<string> = new Set(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']);

router.post('/inventory', requireInventoryPermission('inventory.product.manage'), async (req: AuthRequest, res: Response) => {
  const { organizationId, siteId, role } = inventoryContext(req);
  const userId = req.user!.id;
  const body = (req.body ?? {}) as Record<string, any>;
  const { name, category, unit, currentStock, minimumStock, unitCost, supplier, barcode, notes } = body;
  const purchaseUnitId = body.purchaseUnitId != null ? String(body.purchaseUnitId) : null;
  const consumptionUnitId = body.consumptionUnitId != null ? String(body.consumptionUnitId) : null;
  const conversionFactor = body.conversionFactor != null ? Number(body.conversionFactor) : null;

  // Body and query selectors are cross-validated so a caller that sends both
  // never has one silently overridden by the other (the guard authorized one).
  const bodySiteId = typeof body.siteId === 'string' ? body.siteId : undefined;
  const querySiteId = typeof req.query.siteId === 'string' ? req.query.siteId : undefined;
  if (bodySiteId !== undefined && querySiteId !== undefined && bodySiteId !== querySiteId) {
    return res.status(400).json({ error: 'siteId in body and query must match', code: 'INVENTORY_SITE_MISMATCH' });
  }

  if (!CREATE_ALLOWED_ROLES.has(role)) {
    return res.status(403).json({ error: 'Forbidden: Insufficient inventory permissions', code: 'INVENTORY_PERMISSION_DENIED' });
  }

  if (!name || !category || !unit) {
    return res.status(400).json({ error: 'name, category, and unit are required', code: 'INVENTORY_ITEM_FIELDS_REQUIRED' });
  }

  // SEC: opening stock / minimum / unit cost must be finite, non-negative and bounded (a negative opening stock would
  // bypass every guarded decrement; the opening ledger row below is written whenever currentStock > 0, as in NoraMedi).
  for (const [field, v] of [['currentStock', currentStock], ['minimumStock', minimumStock], ['unitCost', unitCost]] as const) {
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > MAX_MOVEMENT_QUANTITY) {
      return res.status(400).json({ error: `${field} must be a non-negative number of at most ${MAX_MOVEMENT_QUANTITY}`, code: 'INVENTORY_QUANTITY_INVALID' });
    }
  }

  // NoraStock addition: optional maximumStock (column exists). Absent/null = unset.
  let maximumStock: number | null = null;
  if (body.maximumStock !== undefined && body.maximumStock !== null) {
    maximumStock = Number(body.maximumStock);
    if (!Number.isFinite(maximumStock) || maximumStock < 0 || maximumStock < (Number(minimumStock) || 0)) {
      return res.status(400).json(MAXIMUM_STOCK_INVALID);
    }
  }

  // EPIC-05-GS1-UDI-001 — optional GS1 product identity, canonicalized to
  // GTIN-14 with a verified check digit; anything else is a 400.
  const gtinInput = body.gtin;
  let gtin: string | null = null;
  if (gtinInput !== undefined && gtinInput !== null && String(gtinInput).trim() !== '') {
    gtin = normalizeGtin(String(gtinInput));
    if (!gtin) return res.status(400).json(GTIN_INVALID);
  }

  // EPIC-05-TRACE-UNIT-001 — omitting trackingType keeps the schema default
  // ('QUANTITY'); anything outside the canonical set is a 400.
  let trackingType: InventoryTrackingType | undefined;
  if (body.trackingType !== undefined) {
    const parsed = parseInventoryTrackingType(body.trackingType);
    if (!parsed) return res.status(400).json(TRACKING_TYPE_INVALID);
    trackingType = parsed;
  }

  // EPIC-05-GS1-UDI-002 — the manual form's opening TRACEABLE parcel: lot/serial
  // identity supplied alongside the quantity writes the item and its first batch
  // together in ONE transaction.
  const openingBatchRaw = body.openingBatch;
  const hasOpeningBatch =
    openingBatchRaw !== undefined && openingBatchRaw !== null && typeof openingBatchRaw === 'object';

  let openingTrace: CanonicalTraceability | null = null;
  let openingQuantity = 0;
  if (hasOpeningBatch) {
    if (!trackingType || trackingType === 'QUANTITY') {
      return res.status(400).json({
        error: 'openingBatch is only valid for a LOT or SERIALIZED item',
        code: 'INVENTORY_OPENING_BATCH_TRACKING_TYPE_INVALID',
      });
    }
    const parsedQuantity = Number(openingBatchRaw.quantity);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0 || parsedQuantity > MAX_MOVEMENT_QUANTITY) {
      return res.status(400).json({
        error: 'openingBatch.quantity must be a positive number',
        code: 'INVENTORY_QUANTITY_INVALID',
      });
    }
    openingQuantity = parsedQuantity;

    const trace = normalizeTraceabilityInput({
      lotNumber: openingBatchRaw.lotNumber,
      serialNumber: openingBatchRaw.serialNumber,
      manufactureDate: openingBatchRaw.manufactureDate,
      expiryDate: openingBatchRaw.expiryDate,
    });
    if (!trace.ok) {
      return res.status(400).json({
        error: 'openingBatch traceability data is invalid',
        code: 'INVENTORY_OPENING_BATCH_TRACEABILITY_INVALID',
        details: trace.errors,
      });
    }
    openingTrace = trace.value;

    try {
      assertLotDataForTrackingType(
        { trackingType },
        {
          lotNo: openingTrace.lotNo,
          expiryDate: openingTrace.expiryDate,
          serialNo: openingTrace.serialNo,
          quantity: openingQuantity,
        },
      );
    } catch (err) {
      if (err instanceof LotDataRequiredError) {
        return res.status(400).json({ error: err.message, code: err.code, missing: err.missing });
      }
      if (err instanceof SerialDataRequiredError || err instanceof SerializedQuantityInvalidError) {
        return res.status(400).json({ error: err.message, code: err.code });
      }
      throw err;
    }
  }

  // Unchanged refusal: opening stock with NO lot/serial identity on a tracked item.
  if (trackingType && trackingType !== 'QUANTITY' && !hasOpeningBatch && Number(currentStock) > 0) {
    return res.status(400).json({
      error:
        'A LOT/SERIALIZED item cannot be created with opening stock; receive its first batch ' +
        'through the batch or purchase-invoice endpoints so the lot/serial records are written too',
      code: 'INVENTORY_TRACKING_TYPE_OPENING_STOCK_UNSUPPORTED',
      trackingType,
    });
  }

  if (!isCoherentUnitConfiguration({ purchaseUnitId, consumptionUnitId, conversionFactor })) {
    return res.status(400).json({
      error: 'purchaseUnitId, consumptionUnitId, and conversionFactor must be provided together',
      code: 'INVENTORY_UNIT_CONFIG_INCOMPLETE',
    });
  }
  if (conversionFactor != null && !isValidConversionFactor(conversionFactor)) {
    return res.status(400).json({ error: 'conversionFactor must be a positive number', code: 'INVENTORY_CONVERSION_FACTOR_INVALID' });
  }

  if (purchaseUnitId) {
    const err = await validateUnitReference(siteId, purchaseUnitId);
    if (err) return res.status(400).json(err);
  }
  if (consumptionUnitId) {
    const err = await validateUnitReference(siteId, consumptionUnitId);
    if (err) return res.status(400).json(err);
  }

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — the opening quantity must obey
  // the same whole-number rule as every later movement on this item.
  const openingQuantityForPrecisionCheck = hasOpeningBatch ? openingQuantity : Number(currentStock) || 0;
  if (openingQuantityForPrecisionCheck > 0) {
    const consumptionUnitForPrecision = consumptionUnitId
      ? await prisma.inventoryUnit.findFirst({ where: { id: consumptionUnitId, siteId }, select: { allowsFractionalQuantity: true } })
      : null;
    try {
      assertQuantityPrecision(openingQuantityForPrecisionCheck, { unit: String(unit), consumptionUnit: consumptionUnitForPrecision });
    } catch (err) {
      if (err instanceof QuantityPrecisionInvalidError) {
        return res.status(400).json({ error: err.message, code: err.code });
      }
      throw err;
    }
  }

  try {
    // Item + opening ledger (+ opening batch) + audit + outbox in ONE transaction.
    const item = await prisma.$transaction(async (tx) => {
      const openingStock = hasOpeningBatch ? openingQuantity : Number(currentStock) || 0;

      const created = await tx.inventoryItem.create({
        data: {
          siteId,
          organizationId,
          name: String(name),
          category: String(category),
          unit: String(unit),
          currentStock: openingStock,
          minimumStock: Number(minimumStock) || 0,
          maximumStock,
          unitCost: unitCost != null ? Number(unitCost) : null,
          supplier: supplier ? String(supplier) : null,
          barcode: barcode ? String(barcode) : null,
          gtin,
          notes: notes ? String(notes) : null,
          purchaseUnitId,
          consumptionUnitId,
          conversionFactor,
          ...(trackingType !== undefined && { trackingType }),
        },
      });

      let batchId: string | null = null;
      if (hasOpeningBatch && openingTrace) {
        const batch = await tx.inventoryBatch.create({
          data: {
            siteId,
            itemId: created.id,
            lotNo: openingTrace.lotNo,
            serialNo: openingTrace.serialNo,
            manufactureDate: openingTrace.manufactureDate,
            expiryDate: openingTrace.expiryDate,
            quantity: openingQuantity,
            receivedQuantity: openingQuantity,
            unitCost: created.unitCost ?? null,
            notes: 'Açılış partisi',
          },
        });
        batchId = batch.id;
      }

      // Opening stock is entered directly in the consumption/base unit, so it
      // is its own base-unit equivalent.
      if (created.currentStock > 0) {
        const opening = await tx.inventoryTransaction.create({
          data: {
            siteId,
            itemId: created.id,
            type: 'in',
            quantity: created.currentStock,
            unitCost: created.unitCost ?? null,
            reason: 'purchase',
            notes: 'Açılış stoğu',
            performedById: userId,
            unitId: created.consumptionUnitId,
            quantityInBaseUnit: created.currentStock,
            ...(batchId ? { batchId } : {}),
          },
        });
        await enqueueMovementRecorded(tx, organizationId, siteId, opening);
      }

      await writeAuditLogInTx(tx, {
        ...auditFromRequest(req),
        organizationId,
        siteId,
        action: INVENTORY_ITEM_CREATED_AUDIT_ACTION,
        entityType: 'inventory_item',
        entityId: created.id,
        metadata: { itemId: created.id, name: created.name, actorRole: role, openingStock: created.currentStock, trackingType: created.trackingType },
      });

      return created;
    });

    res.status(201).json(item);
  } catch (err) {
    // @@unique([siteId, gtin]) — the GTIN is already mapped to another product
    // IN THIS SITE. Surfaced as a 409 with its own code.
    if (isPrismaKnownError(err, 'P2002')) {
      return res.status(409).json(GTIN_ALREADY_MAPPED);
    }
    if (isCrossSiteReference(err)) {
      return res.status(400).json({ error: 'Cross-site reference rejected', code: 'CROSS_SITE_REFERENCE' });
    }
    logger.error(safeErrorFields(err), 'Inventory create error');
    res.status(500).json({ error: 'Failed to create inventory item' });
  }
});

/** Enqueue `stock.movement.recorded` (ids + quantity only) inside the movement's transaction. */
async function enqueueMovementRecorded(
  tx: DbTx,
  organizationId: string,
  siteId: string,
  movement: { id: string; itemId: string; type: string; quantity: number },
): Promise<void> {
  await enqueueOutboxEvent(tx as Parameters<typeof enqueueOutboxEvent>[0], {
    organizationId,
    siteId,
    eventType: 'stock.movement.recorded',
    aggregateType: 'inventory_transaction',
    aggregateId: movement.id,
    payload: { movementId: movement.id, itemId: movement.itemId, type: movement.type, quantity: movement.quantity },
  });
}

// ── PUT /inventory/:id ───────────────────────────────────────────────────────
class InventoryItemNotFoundError extends Error {}
class UnitConfigIncompleteError extends Error {}
class ConsumptionUnitLockedError extends Error {}
class ConversionFactorLockedError extends Error {}
class MaximumStockInvalidError extends Error {}
/** EPIC-05-TRACE-UNIT-001 — carries the pure decision's own refusal code. */
class TrackingTypeTransitionBlockedError extends Error {
  constructor(public readonly refusal: string, message: string) {
    super(message);
  }
}

// Canonical `inventory.product.manage` (OWNER/ORG_ADMIN/SITE_MANAGER/
// WAREHOUSE_MANAGER) — WAREHOUSE_STAFF and the read-only roles get a full 403.
router.put('/inventory/:id', requireInventoryPermission('inventory.product.manage'), async (req: AuthRequest, res: Response) => {
  const id = getParam(req, 'id');
  const userId = req.user!.id;
  const { organizationId, siteId, role } = inventoryContext(req);
  const body = (req.body ?? {}) as Record<string, any>;
  const { name, category, unit, minimumStock, unitCost, supplier, barcode, notes, isActive } = body;
  if (unitCost != null && unitCost !== '' && (!Number.isFinite(Number(unitCost)) || Number(unitCost) < 0 || Number(unitCost) > MAX_MOVEMENT_QUANTITY)) {
    return res.status(400).json({ error: 'unitCost must be a non-negative number', code: 'INVENTORY_UNIT_COST_INVALID' });
  }
  // EPIC-05-UX-CONV-001 — `Boolean("false") === true`, so the lifecycle flag is a strict boolean.
  if (isActive !== undefined && isActive !== null && typeof isActive !== 'boolean') {
    return res.status(400).json({ error: 'isActive must be a boolean', code: 'INVENTORY_ITEM_ACTIVE_INVALID' });
  }
  const purchaseUnitIdProvided = Object.prototype.hasOwnProperty.call(body, 'purchaseUnitId');
  const consumptionUnitIdProvided = Object.prototype.hasOwnProperty.call(body, 'consumptionUnitId');
  const conversionFactorProvided = Object.prototype.hasOwnProperty.call(body, 'conversionFactor');
  const maximumStockProvided = Object.prototype.hasOwnProperty.call(body, 'maximumStock');
  const purchaseUnitId = purchaseUnitIdProvided ? (body.purchaseUnitId != null ? String(body.purchaseUnitId) : null) : undefined;
  const consumptionUnitId = consumptionUnitIdProvided ? (body.consumptionUnitId != null ? String(body.consumptionUnitId) : null) : undefined;
  const conversionFactor = conversionFactorProvided ? (body.conversionFactor != null ? Number(body.conversionFactor) : null) : undefined;

  let maximumStock: number | null | undefined;
  if (maximumStockProvided) {
    if (body.maximumStock === null) {
      maximumStock = null;
    } else {
      maximumStock = Number(body.maximumStock);
      if (!Number.isFinite(maximumStock) || maximumStock < 0) return res.status(400).json(MAXIMUM_STOCK_INVALID);
    }
  }

  // Shape-validated BEFORE the transaction; the SAFETY of a tracking-type
  // transition is decided inside it, after the FOR UPDATE lock.
  let trackingType: InventoryTrackingType | undefined;
  if (body.trackingType !== undefined) {
    const parsed = parseInventoryTrackingType(body.trackingType);
    if (!parsed) return res.status(400).json(TRACKING_TYPE_INVALID);
    trackingType = parsed;
  }

  if (conversionFactor != null && !isValidConversionFactor(conversionFactor)) {
    return res.status(400).json({ error: 'conversionFactor must be a positive number', code: 'INVENTORY_CONVERSION_FACTOR_INVALID' });
  }

  // EPIC-05-GS1-UDI-001 — PATCH semantics: absent = leave, null/'' = clear, value = canonicalize.
  const gtinProvided = Object.prototype.hasOwnProperty.call(body, 'gtin');
  let gtin: string | null = null;
  if (gtinProvided && body.gtin != null && String(body.gtin).trim() !== '') {
    gtin = normalizeGtin(String(body.gtin));
    if (!gtin) return res.status(400).json(GTIN_INVALID);
  }

  try {
    const existingForAuth = await prisma.inventoryItem.findFirst({ where: { id, siteId } });
    if (!existingForAuth) return res.status(404).json({ error: 'Item not found', code: 'INVENTORY_ITEM_NOT_FOUND' });

    // Read-only lookups on InventoryUnit rows — not race-sensitive, safe ahead of the lock.
    if (purchaseUnitIdProvided && purchaseUnitId) {
      const err = await validateUnitReference(siteId, purchaseUnitId);
      if (err) return res.status(400).json(err);
    }
    if (consumptionUnitIdProvided && consumptionUnitId) {
      const err = await validateUnitReference(siteId, consumptionUnitId);
      if (err) return res.status(400).json(err);
    }

    // Concurrency strategy: the consumption-unit lock decision and the item
    // write happen inside one interactive transaction, guarded by a FOR UPDATE
    // lock taken on this row *before* any count is read. Every stock-mutating
    // write on this item (POST /inventory/:id/transactions) takes the same
    // lock, so a transaction-create racing this update always serializes
    // against it.
    const updated = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${id} AND "siteId" = ${siteId} FOR UPDATE`,
      );
      if (locked.length === 0) throw new InventoryItemNotFoundError();

      const existing = await tx.inventoryItem.findUniqueOrThrow({ where: { id } });

      const finalPurchaseUnitId = purchaseUnitIdProvided ? purchaseUnitId : existing.purchaseUnitId;
      const finalConsumptionUnitId = consumptionUnitIdProvided ? consumptionUnitId : existing.consumptionUnitId;
      const finalConversionFactor = conversionFactorProvided ? conversionFactor : existing.conversionFactor;
      if (!isCoherentUnitConfiguration({ purchaseUnitId: finalPurchaseUnitId, consumptionUnitId: finalConsumptionUnitId, conversionFactor: finalConversionFactor })) {
        throw new UnitConfigIncompleteError();
      }

      const finalMinimumStock = minimumStock != null ? Number(minimumStock) : existing.minimumStock;
      const finalMaximumStock = maximumStockProvided ? maximumStock : existing.maximumStock;
      if (finalMaximumStock != null && finalMaximumStock < finalMinimumStock) throw new MaximumStockInvalidError();

      if (consumptionUnitIdProvided) {
        const hasTransactions = (await tx.inventoryTransaction.count({ where: { itemId: id } })) > 0;
        if (isConsumptionUnitChangeBlocked({
          currentConsumptionUnitId: existing.consumptionUnitId,
          nextConsumptionUnitId: consumptionUnitId,
          currentStock: existing.currentStock,
          minimumStock: existing.minimumStock,
          hasTransactions,
        })) {
          throw new ConsumptionUnitLockedError();
        }
      }

      if (conversionFactorProvided && existing.conversionFactor !== null && conversionFactor !== existing.conversionFactor) {
        const normalizedPurchaseTransactionCount = existing.purchaseUnitId
          ? await tx.inventoryTransaction.count({
              where: { itemId: id, unitId: existing.purchaseUnitId, quantityInBaseUnit: { not: null } },
            })
          : 0;
        if (isConversionFactorChangeBlocked({
          currentConversionFactor: existing.conversionFactor,
          nextConversionFactor: conversionFactor,
          hasNormalizedPurchaseTransactions: normalizedPurchaseTransactionCount > 0,
        })) {
          throw new ConversionFactorLockedError();
        }
      }

      // EPIC-05-TRACE-UNIT-001 — tracking-type transition safety, decided HERE,
      // inside the transaction and AFTER the FOR UPDATE lock, against this
      // item's real physical records. Nothing is deleted or rewritten to
      // accommodate a switch — the refusal is the whole mechanism.
      if (trackingType !== undefined && trackingType !== existing.trackingType) {
        // Interactive transactions share one checked-out pg client: await sequentially.
        const batchCount = await tx.inventoryBatch.count({ where: { itemId: id, siteId } });
        const custodyRecordCount = await tx.inventoryCustodyRecord.count({ where: { itemId: id, siteId } });
        const trackingTransactionCount = await tx.inventoryTransaction.count({ where: { itemId: id, siteId } });
        const decision = evaluateTrackingTypeTransition({
          current: existing.trackingType,
          next: trackingType,
          batchCount,
          custodyRecordCount,
          transactionCount: trackingTransactionCount,
          currentStock: existing.currentStock,
        });
        if (!decision.ok) {
          throw new TrackingTypeTransitionBlockedError(decision.refusal, decision.message);
        }
      }

      const changedFields: string[] = [];
      const mark = (field: string, cond: boolean) => { if (cond) changedFields.push(field); };
      mark('name', name != null); mark('category', category != null); mark('unit', unit != null);
      mark('minimumStock', minimumStock != null); mark('maximumStock', maximumStockProvided);
      mark('unitCost', unitCost !== undefined); mark('supplier', supplier !== undefined);
      mark('barcode', barcode !== undefined); mark('gtin', gtinProvided); mark('notes', notes !== undefined);
      mark('isActive', isActive != null); mark('purchaseUnitId', purchaseUnitIdProvided);
      mark('consumptionUnitId', consumptionUnitIdProvided); mark('conversionFactor', conversionFactorProvided);
      mark('trackingType', trackingType !== undefined);

      const updatedRow = await tx.inventoryItem.update({
        where: { id },
        data: {
          ...(name != null && { name: String(name) }),
          ...(category != null && { category: String(category) }),
          ...(unit != null && { unit: String(unit) }),
          ...(minimumStock != null && { minimumStock: Number(minimumStock) }),
          ...(maximumStockProvided && { maximumStock }),
          ...(unitCost !== undefined && { unitCost: unitCost != null ? Number(unitCost) : null }),
          ...(supplier !== undefined && { supplier: supplier ? String(supplier) : null }),
          ...(barcode !== undefined && { barcode: barcode ? String(barcode) : null }),
          ...(gtinProvided && { gtin }),
          ...(notes !== undefined && { notes: notes ? String(notes) : null }),
          ...(isActive != null && { isActive: Boolean(isActive) }),
          ...(purchaseUnitIdProvided && { purchaseUnitId }),
          ...(consumptionUnitIdProvided && { consumptionUnitId }),
          ...(conversionFactorProvided && { conversionFactor }),
          ...(trackingType !== undefined && { trackingType }),
        },
      });

      await writeAuditLogInTx(tx, {
        ...auditFromRequest(req),
        organizationId,
        siteId,
        action: INVENTORY_ITEM_UPDATED_AUDIT_ACTION,
        entityType: 'inventory_item',
        entityId: id,
        metadata: { itemId: id, actorRole: role, changedFields },
      });

      // EPIC-05-UX-CONV-001 — the product lifecycle transition is audited IN
      // THIS TRANSACTION (a status change whose evidence cannot be recorded
      // does not commit). Only a real transition writes a row. Deactivation
      // never zeroes or otherwise touches stock.
      if (typeof isActive === 'boolean' && isActive !== existing.isActive) {
        await writeAuditLogInTx(tx, {
          ...auditFromRequest(req),
          organizationId,
          siteId,
          action: isActive ? INVENTORY_ITEM_REACTIVATED_AUDIT_ACTION : INVENTORY_ITEM_DEACTIVATED_AUDIT_ACTION,
          entityType: 'inventory_item',
          entityId: id,
          metadata: {
            itemId: id,
            actorRole: role,
            description: `${existing.name}: ${existing.isActive ? 'ACTIVE' : 'INACTIVE'} -> ${isActive ? 'ACTIVE' : 'INACTIVE'}`,
            previousStatus: existing.isActive ? 'ACTIVE' : 'INACTIVE',
            newStatus: isActive ? 'ACTIVE' : 'INACTIVE',
            currentStock: existing.currentStock,
          },
        });
      }
      return updatedRow;
    });

    res.json(updated);
  } catch (err) {
    if (err instanceof InventoryItemNotFoundError) return res.status(404).json({ error: 'Item not found', code: 'INVENTORY_ITEM_NOT_FOUND' });
    if (err instanceof UnitConfigIncompleteError) {
      return res.status(400).json({
        error: 'purchaseUnitId, consumptionUnitId, and conversionFactor must be provided together',
        code: 'INVENTORY_UNIT_CONFIG_INCOMPLETE',
      });
    }
    if (err instanceof MaximumStockInvalidError) return res.status(400).json(MAXIMUM_STOCK_INVALID);
    if (err instanceof ConsumptionUnitLockedError) {
      return res.status(409).json({
        error: 'consumptionUnitId cannot be changed or cleared once stock, minimum stock, or transaction history exists for this item',
        code: 'INVENTORY_CONSUMPTION_UNIT_LOCKED',
      });
    }
    if (err instanceof TrackingTypeTransitionBlockedError) {
      return res.status(409).json({
        error: err.message,
        code: 'INVENTORY_TRACKING_TYPE_TRANSITION_BLOCKED',
        refusal: err.refusal,
      });
    }
    if (err instanceof ConversionFactorLockedError) {
      return res.status(409).json({
        error: 'conversionFactor cannot be changed once purchase-unit transactions have been recorded for this item',
        code: 'INVENTORY_CONVERSION_FACTOR_LOCKED',
      });
    }
    // @@unique([siteId, gtin]) — same refusal shape as create.
    if (isPrismaKnownError(err, 'P2002')) {
      return res.status(409).json(GTIN_ALREADY_MAPPED);
    }
    if (isCrossSiteReference(err)) {
      return res.status(400).json({ error: 'Cross-site reference rejected', code: 'CROSS_SITE_REFERENCE' });
    }
    logger.error(safeErrorFields(err), 'Inventory update error');
    res.status(500).json({ error: 'Failed to update inventory item' });
  }
});

// ── POST /inventory/:id/transactions ─────────────────────────────────────────
class InsufficientStockError extends Error {}
class StockReservedError extends Error {}
class AdjustmentUnitUnsupportedError extends Error {}
/**
 * US-05.1's DoD requires that, for a lot/serial-tracked item, the sum of its
 * batch quantities always equals the item's total stock. This generic route
 * moves InventoryItem.currentStock alone and never touches InventoryBatch, so
 * ANY movement it records against a tracked item desynchronises the two.
 * Tracked items therefore move through the batch and custody endpoints.
 *
 * EPIC-05-TRACE-UNIT-001-R6 opens exactly ONE door: an 'out' whose every unit
 * is bound to a physical identity (which carries its own batchId) or to an
 * explicitly named lot's unbacked remainder DOES maintain both sides.
 */
class TrackedItemGenericMovementError extends Error {
  constructor(public readonly trackingType: string) {
    super('Tracked item movements must go through the batch endpoints');
  }
}

/**
 * EPIC-05-TRACE-UNIT-001-R6 — refusals specific to the physical-source
 * reconciliation. Each maps to one `code`; every one fires BEFORE any write
 * (or rolls the whole transaction back), so a refused movement leaves stock,
 * custody and the ledger untouched.
 */
class ManualOutError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function parseIdList(raw: unknown): string[] | null {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return null;
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    ids.push(value.trim());
  }
  return ids;
}

/** AuditLog `action` for every manual negative movement — see the write below. */
export const MANUAL_STOCK_MOVEMENT_AUDIT_ACTION = 'inventory_manual_stock_movement';

/** AuditLog `action`s for the product Active/Inactive lifecycle (PUT /inventory/:id). EPIC-05-UX-CONV-001. */
export const INVENTORY_ITEM_DEACTIVATED_AUDIT_ACTION = 'inventory_item_deactivated';
export const INVENTORY_ITEM_REACTIVATED_AUDIT_ACTION = 'inventory_item_reactivated';
/** NoraStock additions: item create/update and every adjustment are audited in-transaction. */
export const INVENTORY_ITEM_CREATED_AUDIT_ACTION = 'inventory_item_created';
export const INVENTORY_ITEM_UPDATED_AUDIT_ACTION = 'inventory_item_updated';
export const INVENTORY_ADJUSTMENT_AUDIT_ACTION = 'inventory_adjustment';

// Guard: `inventory.receive` is the common denominator of every role that may
// record ANY manual movement (OWNER/ORG_ADMIN/SITE_MANAGER via full access,
// FRONT_DESK and WAREHOUSE_MANAGER via the matrix). The coarse guard alone
// would also let WAREHOUSE_STAFF through, so the type-specific
// canRecordInventoryTransactionType() check below is what actually enforces the
// frozen in/out/adjustment role matrix. Do not treat the guard as the whole
// authorization decision for this route.
router.post('/inventory/:id/transactions', requireInventoryPermission('inventory.receive'), async (req: AuthRequest, res: Response) => {
  const id = getParam(req, 'id');
  const userId = req.user!.id;
  const { organizationId, siteId, role: effectiveRole, permissions: actorPermissions } = inventoryContext(req);
  const body = (req.body ?? {}) as Record<string, any>;
  const {
    type, quantity, unitCost, reason, notes, unitId,
    // EPIC-05-TRACE-UNIT-001-R6 — physical-source reconciliation + command key.
    requestId, custodyRecordIds, unlabeledQuantity, unlabeledBatchId, overrideReason,
  } = body;

  if (!type || !quantity) {
    return res.status(400).json({ error: 'type and quantity are required', code: 'INVENTORY_TRANSACTION_FIELDS_REQUIRED' });
  }
  if (!['in', 'out', 'adjustment'].includes(String(type))) {
    return res.status(400).json({ error: 'type must be in | out | adjustment', code: 'INVENTORY_TRANSACTION_TYPE_INVALID' });
  }

  // NORASTOCK-DECIMAL: quantised to NUMERIC(20,6) here so every later comparison/guard uses the stored value.
  const qty = Number.isFinite(Number(quantity)) ? roundQuantity(Number(quantity)) : Number(quantity);
  if (!isValidQuantity(qty) || qty > MAX_MOVEMENT_QUANTITY) {
    return res.status(400).json({ error: `quantity must be a positive number of at most ${MAX_MOVEMENT_QUANTITY}`, code: 'INVENTORY_QUANTITY_INVALID' });
  }
  if (unitCost != null && unitCost !== '' && (!Number.isFinite(Number(unitCost)) || Number(unitCost) < 0 || Number(unitCost) > MAX_MOVEMENT_QUANTITY)) {
    return res.status(400).json({ error: 'unitCost must be a non-negative number', code: 'INVENTORY_UNIT_COST_INVALID' });
  }

  const txType = String(type) as 'in' | 'out' | 'adjustment';

  // EPIC-05-TRACE-UNIT-001-R6-R2 — the controller-frozen role matrix, enforced
  // before any lock/read/write: a role denied a type never touches stock,
  // custody, or the ledger for it.
  if (!canRecordInventoryTransactionType(effectiveRole, txType)) {
    return res.status(403).json({
      error: 'This role may not record this transaction type',
      code: 'INVENTORY_TRANSACTION_TYPE_PERMISSION_DENIED',
    });
  }

  const requestedUnitId = unitId != null ? String(unitId) : null;
  const reasonCode = reason ? String(reason) : null;

  // Opaque external context (NoraMedi's treatmentCaseId / procedure / service),
  // shape-validated only — the integrated product validates its own references.
  const externalGroupRef = parseExternalRef(body.externalGroupRef);
  const externalRefType = parseExternalRef(body.externalRefType);
  const externalRefId = parseExternalRef(body.externalRefId);
  const externalServiceRef = parseExternalRef(body.externalServiceRef);
  if (
    externalGroupRef === null || externalRefType === null || externalRefId === null || externalServiceRef === null ||
    (externalRefType === undefined) !== (externalRefId === undefined)
  ) {
    return res.status(400).json(EXTERNAL_REF_INVALID);
  }

  // ── R6 request shape. The selection is a REQUEST, never trusted: every id
  // is re-resolved by (id, siteId) under the item lock below.
  const parsedRequestId = requestId != null ? String(requestId) : null;
  if (parsedRequestId !== null && !STOCK_MOVEMENT_REQUEST_ID_PATTERN.test(parsedRequestId)) {
    return res.status(400).json({ error: 'requestId must be 8-64 characters of [A-Za-z0-9_-]', code: 'INVENTORY_REQUEST_ID_INVALID' });
  }
  const selectedIds = parseIdList(custodyRecordIds);
  if (selectedIds === null) {
    return res.status(400).json({ error: 'custodyRecordIds must be an array of non-empty strings', code: 'INVENTORY_OUT_SELECTION_INVALID' });
  }
  const requestedUnlabeled = unlabeledQuantity != null ? Number(unlabeledQuantity) : null;
  if (requestedUnlabeled !== null && (!Number.isFinite(requestedUnlabeled) || requestedUnlabeled < 0)) {
    return res.status(400).json({ error: 'unlabeledQuantity must be a non-negative number', code: 'INVENTORY_OUT_UNLABELED_QUANTITY_INVALID' });
  }
  const requestedUnlabeledBatchId = unlabeledBatchId ? String(unlabeledBatchId) : null;
  const carriesSourceSelection = selectedIds.length > 0 || requestedUnlabeled !== null || requestedUnlabeledBatchId !== null;
  if (txType === 'in' && carriesSourceSelection) {
    return res.status(400).json({
      error: 'A stock-in never removes physical units; do not send a source selection',
      code: 'INVENTORY_SOURCE_SELECTION_NOT_APPLICABLE',
    });
  }

  try {
    const itemForAuth = await prisma.inventoryItem.findFirst({ where: { id, siteId } });
    if (!itemForAuth) return res.status(404).json({ error: 'Item not found', code: 'INVENTORY_ITEM_NOT_FOUND' });

    // EPIC-05-UX-CONV-001 — a Pasif (inactive) product takes no NEW stock. Out /
    // adjustment stay allowed so deactivating a product never strands its stock.
    if (txType === 'in' && !itemForAuth.isActive) {
      return res.status(409).json({
        error: 'This product is inactive; reactivate it before recording new stock',
        code: 'INVENTORY_ITEM_INACTIVE',
      });
    }

    const actorContext: CustodyActorContext = {
      siteId,
      organizationId,
      actorUserId: userId,
      actorRole: effectiveRole,
      actorPermissions,
    };

    const overrideReasonText = overrideReason ? String(overrideReason) : null;
    const notesText = notes ? String(notes) : null;

    // Read-only lookups on InventoryUnit rows — safe ahead of the lock.
    if (requestedUnitId) {
      const unitErr = await validateUnitReference(siteId, requestedUnitId);
      if (unitErr) return res.status(400).json(unitErr);
    }

    // Concurrency strategy: role resolution and quantity conversion are
    // deliberately re-derived *inside* this transaction from a FOR UPDATE
    // locked read. PUT /inventory/:id's unit-config lock takes the same lock.
    // Atomic, race-safe stock mutation: 'in' uses Prisma's atomic increment;
    // 'out' first checks the request against the unbacked-warehouse ceiling
    // (readManualOutUnlabeledCapacityInTx, read off the SAME lock), then uses
    // an updateMany with a currentStock >= quantityInBaseUnit guard so two
    // concurrent depletions cannot both succeed and drive stock negative;
    // 'adjustment' sets the absolute target (last-write-wins).
    //
    // LOCK ORDER (R6): (1) pg_advisory_xact_lock(site, requestId) — only when a
    // command key is sent; (2) InventoryItem FOR UPDATE; (3) InventoryCustodyRecord
    // FOR UPDATE per selected unit. Same order as R3/R5; no cycle.
    const result = await prisma.$transaction(async (tx) => {
      if (parsedRequestId) {
        await acquireManualStockMovementRequestLock(tx, siteId, parsedRequestId);
        const replay = await findReplayedMovement(tx, {
          siteId,
          requestId: parsedRequestId,
          itemId: id,
          type: txType,
          quantity: qty,
          reason: reasonCode,
          unitId: requestedUnitId,
          custodyRecordIds: selectedIds,
          unlabeledQuantity: requestedUnlabeled,
          unlabeledBatchId: requestedUnlabeledBatchId,
        });
        if (replay) return replay;
      }

      await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${id} AND "siteId" = ${siteId} FOR UPDATE`,
      );
      const item = await tx.inventoryItem.findUniqueOrThrow({
        where: { id },
        include: { purchaseUnit: true, consumptionUnit: true },
      });

      // Read from the LOCKED row, not from the itemForAuth snapshot: a
      // concurrent PUT could have switched this item to lot tracking.
      if (item.trackingType !== 'QUANTITY' && !(txType === 'out' && carriesSourceSelection)) {
        throw new TrackedItemGenericMovementError(item.trackingType);
      }

      const unitRole = resolveUnitRole(item, requestedUnitId);

      // Adjustment sets an absolute target quantity — ambiguous in purchase-unit
      // terms, so it is restricted to the consumption/base unit.
      if (unitRole === 'purchase' && txType === 'adjustment') {
        throw new AdjustmentUnitUnsupportedError();
      }

      const quantityInBaseUnit = computeQuantityInBaseUnit({ quantity: qty, role: unitRole, conversionFactor: item.conversionFactor });

      // Validated in the item's BASE unit (what lands on currentStock).
      assertQuantityPrecision(quantityInBaseUnit, item);

      // EPIC-05-COST-001: for 'out'/'adjustment' the item's current cost IS the
      // authoritative movement-time cost (not whatever the caller typed); 'in'
      // is the one case where the caller-supplied cost IS the movement's cost.
      const resolvedUnitCost = txType === 'in' ? (unitCost != null ? Number(unitCost) : null) : (item.unitCost ?? null);

      const previousStock = item.currentStock;

      // The quantity LEAVING stock in base units, or null for a movement that
      // removes nothing ('in', or an adjustment at/above the current stock).
      let negativeQuantity: number | null = null;
      if (txType === 'out') negativeQuantity = quantityInBaseUnit;
      else if (txType === 'adjustment' && quantityInBaseUnit < item.currentStock) negativeQuantity = subRound(item.currentStock, quantityInBaseUnit, SCALE.quantity);

      const transactionId = randomUUID();
      const transactionData = {
        id: transactionId,
        siteId,
        itemId: id,
        type: txType,
        quantity: qty,
        unitCost: resolvedUnitCost,
        reason: reasonCode,
        externalGroupRef: externalGroupRef ?? null,
        externalRefType: externalRefType ?? null,
        externalRefId: externalRefId ?? null,
        externalServiceRef: externalServiceRef ?? null,
        notes: notesText,
        performedById: userId,
        unitId: requestedUnitId,
        quantityInBaseUnit,
        batchId: null as string | null,
        ...(parsedRequestId
          ? { referenceType: STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE, referenceId: parsedRequestId }
          : {}),
      };

      let reconciliation: {
        custodyRecordIds: string[];
        qrCodes: string[];
        custodyEventIds: string[];
        unlabeledQuantity: number;
        batchId: string | null;
        toLocation: string | null;
      } | null = null;

      if (negativeQuantity === null) {
        // ── Positive movement: stock rises (or is set); the new quantity is
        // UNBACKED — labelable later. A physical selection here is a client mistake.
        if (carriesSourceSelection) {
          throw new ManualOutError(
            'INVENTORY_SOURCE_SELECTION_NOT_APPLICABLE',
            'This movement removes no stock; do not send a physical source selection',
            400,
          );
        }
        if (txType === 'in') {
          await tx.inventoryItem.update({ where: { id }, data: { currentStock: { increment: quantityInBaseUnit } } });
        } else {
          await tx.inventoryItem.update({ where: { id }, data: { currentStock: quantityInBaseUnit } });
        }
      } else {
        // ── Negative movement: bind the physical source, then move stock.

        // 1. The terminal each selected identity reaches, by (type, reason).
        const terminal = resolveManualOutTerminal(txType, reasonCode);
        if (selectedIds.length > 0) {
          if (!terminal) {
            throw new ManualOutError(
              'INVENTORY_OUT_REASON_UNSUPPORTED',
              'Removing labeled physical units requires a reason with a physical outcome (usage, treatment_use, wastage, or a count correction)',
              400,
            );
          }
          // 2. Permission: the same one the existing custody path for this
          //    outcome already requires. Nothing is widened.
          if (!actorPermissions.has(terminal.requiredPermission)) {
            throw new ManualOutError(
              'INVENTORY_OUT_SOURCE_PERMISSION_DENIED',
              'This role may not remove labeled physical units through a stock movement',
              403,
              { required: [terminal.requiredPermission] },
            );
          }
        }

        // 3. The anonymous part. A legacy request (no selection fields at all)
        //    means "the whole quantity is unlabeled", bounded by the unbacked
        //    ceiling. Once ANY selection field is present the client states
        //    the split explicitly and nothing is inferred.
        const unlabeled = requestedUnlabeled !== null ? requestedUnlabeled : (selectedIds.length === 0 ? negativeQuantity : 0);

        // The caller-typed unlabeled portion is validated independently, in the
        // item's own base unit (see NoraMedi review round 1, §5).
        assertQuantityPrecision(unlabeled, item);

        // 4. PLAN: lock + validate the exact selection (no write), then the
        //    exactness rule, then the single-lot rule.
        const units = await resolveManualOutUnitsInTx(tx, { siteId, itemId: id, custodyRecordIds: selectedIds });
        const plan = planManualOutSelection({ requestedQuantity: negativeQuantity, selectedUnits: units, unlabeledQuantity: unlabeled });
        if (!plan.ok) {
          throw new ManualOutError(plan.code, plan.message, plan.code === 'INVENTORY_OUT_SELECTION_MISMATCH' ? 409 : 400, {
            requestedQuantity: negativeQuantity,
            selectedPhysicalQuantity: units.reduce((s, u) => s + u.quantity, 0),
            unlabeledQuantity: unlabeled,
          });
        }
        const rawLot = resolveSingleBatch([
          ...units.map((u) => u.batchId),
          ...(unlabeled > 0 && requestedUnlabeledBatchId ? [requestedUnlabeledBatchId] : []),
        ]);
        // EPIC-05-PROD-REMEDIATION-BATCH-002-R1 — "one movement = one lot" is
        // LOT semantics; a SERIALIZED item's canonical storage is one batch per
        // serial, so N serialized units legitimately span N batchIds.
        const lot = rawLot.kind === 'mixed' && item.trackingType === 'SERIALIZED'
          ? { kind: 'single' as const, batchId: null }
          : rawLot;
        if (lot.kind === 'mixed') {
          throw new ManualOutError(
            'INVENTORY_OUT_MIXED_BATCHES',
            'One stock movement must draw from one lot; record a separate movement per lot',
            409,
          );
        }

        // 5. The anonymous part is bounded by the UNBACKED remainder, re-read
        //    after the item lock and (for a lot) the named batch's own remainder.
        let batchForCost: { unitCost: number | null } | null = null;
        if (unlabeled > 0) {
          if (item.trackingType !== 'QUANTITY' && requestedUnlabeledBatchId === null) {
            throw new CustodyServiceError(
              'STOCK_ASSIGNMENT_REQUIRES_BATCH',
              'A LOT/SERIALIZED item has no anonymous warehouse remainder; name the lot/serial batch this movement draws from',
              400,
            );
          }
          const capacity = await readManualOutUnlabeledCapacityInTx(tx, {
            siteId,
            itemId: id,
            currentStock: item.currentStock,
            trackingType: item.trackingType,
            batchId: requestedUnlabeledBatchId,
          });
          if (item.trackingType === 'SERIALIZED' && capacity.batch && (capacity.batch.quantity !== 1 || unlabeled !== 1)) {
            throw new CustodyServiceError(
              'SERIALIZED_BATCH_NOT_A_SINGLE_UNIT',
              'A serialized unit must be removed whole, as exactly one unit identified by its serial batch',
              409,
            );
          }
          if (unlabeled > capacity.unbacked) {
            if (!carriesSourceSelection) throw new InsufficientStockError();
            throw new ManualOutError(
              'INVENTORY_OUT_UNLABELED_INSUFFICIENT',
              'The requested unlabeled quantity exceeds the stock that has no physical identity; select the labeled units instead',
              409,
              { unlabeledRequested: unlabeled, unbackedQuantity: capacity.unbacked },
            );
          }
        } else if (requestedUnlabeledBatchId !== null && item.trackingType === 'QUANTITY') {
          throw new CustodyServiceError(
            'STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE',
            'A QUANTITY-tracked item has no lot/serial parcels; do not name a batchId',
            400,
          );
        }
        if (lot.batchId) {
          batchForCost = await tx.inventoryBatch.findFirst({ where: { id: lot.batchId, siteId }, select: { unitCost: true } });
        }

        // 6. APPLY, in this order: the exact identities leave (one accepted
        //    custody transition each, batch side maintained), the named lot's
        //    anonymous quantity leaves, then stock moves. All inside `tx`.
        const bound = terminal && units.length > 0
          ? await retireManualOutUnitsInTx(tx, actorContext, {
              units,
              terminal,
              eventReason: manualStockOutEventReason(transactionId, reasonCode ?? txType),
              linkage: {
                ...(externalGroupRef !== undefined && { externalGroupRef }),
                ...(externalRefType !== undefined && { externalRefType }),
                ...(externalRefId !== undefined && { externalRefId }),
              },
              overrideReason: overrideReasonText,
            })
          : [];
        if (unlabeled > 0 && lot.batchId) {
          await consumeUnlabeledBatchQuantityInTx(tx, { siteId, itemId: id, batchId: lot.batchId, quantity: unlabeled });
        }

        if (txType === 'out') {
          // Guarded atomic decrement: two concurrent depletions cannot both succeed. SEC: stock promised to ACTIVE unexpired
          // reservations is not available to a native 'out' (the item row is FOR UPDATE-locked and reservations are created under
          // the same lock, so `reserved` cannot change under this write). Adjustments stay allowed (managerial correction).
          const reserved = (await reservedByItem(tx, siteId, [id], new Date())).get(id) ?? 0;
          const updateResult = await tx.inventoryItem.updateMany({
            where: { id, siteId, currentStock: { gte: sumExact([quantityInBaseUnit, reserved], SCALE.quantity) } },
            data: { currentStock: { decrement: quantityInBaseUnit } },
          });
          if (updateResult.count !== 1) {
            if (reserved > 0 && item.currentStock >= quantityInBaseUnit) throw new StockReservedError();
            throw new InsufficientStockError();
          }
        } else {
          await tx.inventoryItem.update({ where: { id }, data: { currentStock: quantityInBaseUnit } });
        }

        transactionData.batchId = lot.batchId;
        if (batchForCost?.unitCost != null) transactionData.unitCost = batchForCost.unitCost;

        reconciliation = {
          custodyRecordIds: bound.map((b) => b.custodyRecordId),
          qrCodes: bound.map((b) => b.qrCode),
          custodyEventIds: bound.map((b) => b.eventId),
          unlabeledQuantity: unlabeled,
          batchId: lot.batchId,
          toLocation: terminal?.toLocation ?? null,
        };
      }

      const created = await tx.inventoryTransaction.create({ data: transactionData });
      const updatedItem = await tx.inventoryItem.findUniqueOrThrow({ where: { id }, select: { currentStock: true } });

      // Outbox in the SAME transaction: the event exists iff the movement committed.
      await enqueueMovementRecorded(tx, organizationId, siteId, created);
      if (negativeQuantity !== null) await enqueueLowStockEvent(tx as Parameters<typeof enqueueLowStockEvent>[0], siteId, id);

      // R6 — the anti-manipulation evidence, written in THIS transaction so a
      // movement whose evidence cannot be recorded does not commit. One row per
      // negative movement, binding the ledger row to the exact physical
      // identities and the anonymous quantity that left. No secrets, no subject data.
      if (reconciliation) {
        await writeAuditLogInTx(tx, {
          ...auditFromRequest(req),
          organizationId,
          siteId,
          action: MANUAL_STOCK_MOVEMENT_AUDIT_ACTION,
          entityType: 'inventory_transaction',
          entityId: created.id,
          metadata: {
            description: `${item.name}: ${txType} ${qty} (${reasonCode ?? 'no reason'})`,
            actorRole: effectiveRole,
            itemId: id,
            transactionId: created.id,
            movementType: txType,
            quantity: qty,
            quantityInBaseUnit,
            removedQuantity: negativeQuantity,
            previousStock,
            resultingStock: updatedItem.currentStock,
            reason: reasonCode,
            unitId: requestedUnitId,
            requestId: parsedRequestId,
            custodyRecordIds: reconciliation.custodyRecordIds,
            qrCodes: reconciliation.qrCodes,
            custodyEventIds: reconciliation.custodyEventIds,
            unlabeledQuantityConsumed: reconciliation.unlabeledQuantity,
            batchId: reconciliation.batchId,
            sourceLocation: 'WAREHOUSE',
            resultingLocation: reconciliation.toLocation,
            externalGroupRef: externalGroupRef ?? null,
          },
        });
      }

      // Every adjustment is audited (NoraStock): absolute-target corrections are
      // the privileged verb of this route.
      if (txType === 'adjustment') {
        await writeAuditLogInTx(tx, {
          ...auditFromRequest(req),
          organizationId,
          siteId,
          action: INVENTORY_ADJUSTMENT_AUDIT_ACTION,
          entityType: 'inventory_transaction',
          entityId: created.id,
          metadata: {
            itemId: id,
            transactionId: created.id,
            actorRole: effectiveRole,
            previousStock,
            resultingStock: updatedItem.currentStock,
            reason: reasonCode,
          },
        });
      }

      return {
        created,
        newStock: updatedItem.currentStock,
        replayed: false as const,
        lowStockCheck: negativeQuantity !== null,
        reconciliation,
      };
    });

    // In-app low-stock notification AFTER commit (a failing statement would poison an open transaction).
    if (!result.replayed && result.lowStockCheck) await notifyLowStock(siteId, id);

    res.status(result.replayed ? 200 : 201).json({
      transaction: result.created,
      newStock: result.newStock,
      replayed: result.replayed,
      reconciliation: result.reconciliation,
    });
  } catch (err) {
    if (err instanceof InsufficientStockError) {
      return res.status(400).json({ error: 'Insufficient stock for this transaction', code: 'INVENTORY_INSUFFICIENT_STOCK' });
    }
    if (err instanceof StockReservedError) {
      return res.status(400).json({ error: 'The requested quantity is reserved by active reservations', code: 'INVENTORY_STOCK_RESERVED' });
    }
    if (err instanceof TrackedItemGenericMovementError) {
      return res.status(400).json({
        error:
          `This item is ${err.trackingType}-tracked; record the movement against a specific lot/serial ` +
          'so batch quantities and total stock stay consistent',
        code: 'INVENTORY_TRACKED_ITEM_REQUIRES_BATCH_MOVEMENT',
        trackingType: err.trackingType,
      });
    }
    if (err instanceof AdjustmentUnitUnsupportedError) {
      return res.status(400).json({
        error: 'Adjustment transactions must use the consumption unit, not the purchase unit',
        code: 'INVENTORY_ADJUSTMENT_UNIT_UNSUPPORTED',
      });
    }
    if (err instanceof QuantityPrecisionInvalidError) {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    if (err instanceof InventoryUnitConversionError) {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    if (err instanceof ManualOutError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code, ...err.extra });
    }
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    if (isCrossSiteReference(err)) {
      return res.status(400).json({ error: 'Cross-site reference rejected', code: 'CROSS_SITE_REFERENCE' });
    }
    logger.error(safeErrorFields(err), 'Inventory transaction error');
    res.status(500).json({ error: 'Failed to create inventory transaction' });
  }
});

/**
 * EPIC-05-TRACE-UNIT-001-R6 — answers a retried command with the movement it
 * already produced, or refuses a key reuse. A `requestId` binds ONE logical
 * command: item, type, entered quantity, unit, reason, AND the exact physical
 * selection (identities + unlabeled quantity + lot). All of it is compared
 * against the persisted ledger row and, for a negative movement, its audit
 * row — nothing is manufactured from the incoming payload. Called under the
 * command's advisory lock, so a racing duplicate waits for the first attempt
 * to commit and then finds it here. A replay enqueues no outbox event.
 */
async function findReplayedMovement(
  tx: DbTx,
  args: {
    siteId: string;
    requestId: string;
    itemId: string;
    type: 'in' | 'out' | 'adjustment';
    quantity: number;
    reason: string | null;
    unitId: string | null;
    custodyRecordIds: string[];
    unlabeledQuantity: number | null;
    unlabeledBatchId: string | null;
  },
): Promise<{
  created: Numeric<Prisma.InventoryTransactionGetPayload<Record<string, never>>>;
  newStock: number;
  replayed: true;
  lowStockCheck: false;
  reconciliation: Record<string, unknown> | null;
} | null> {
  const existing = await tx.inventoryTransaction.findFirst({
    where: { siteId: args.siteId, referenceType: STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE, referenceId: args.requestId },
  });
  if (!existing) return null;

  const conflict = (what: string) =>
    new ManualOutError('INVENTORY_REQUEST_ID_CONFLICT', `This requestId was already used for a different ${what}`, 409);

  if (existing.itemId !== args.itemId) throw conflict('inventory item');
  if (existing.type !== args.type || existing.quantity !== args.quantity) throw conflict('movement type or quantity');
  if ((existing.reason ?? null) !== args.reason) throw conflict('reason');
  if ((existing.unitId ?? null) !== args.unitId) throw conflict('unit');

  const audit = await tx.auditLog.findFirst({
    where: { siteId: args.siteId, action: MANUAL_STOCK_MOVEMENT_AUDIT_ACTION, entityType: 'inventory_transaction', entityId: existing.id },
    orderBy: { createdAt: 'asc' },
  });
  const meta = (audit?.metadata ?? null) as Record<string, unknown> | null;
  if (meta) {
    const persistedIds = [...((meta.custodyRecordIds as string[] | undefined) ?? [])].sort();
    const requestedIds = [...args.custodyRecordIds].sort();
    if (persistedIds.length !== requestedIds.length || persistedIds.some((v, i) => v !== requestedIds[i])) {
      throw conflict('physical unit selection');
    }
    const persistedUnlabeled = Number(meta.unlabeledQuantityConsumed ?? 0);
    const requestedUnlabeled =
      args.unlabeledQuantity !== null ? args.unlabeledQuantity : (args.custodyRecordIds.length === 0 ? Number(meta.removedQuantity ?? 0) : 0);
    if (!quantitiesEqual(persistedUnlabeled, requestedUnlabeled)) throw conflict('unlabeled quantity');
    if (args.unlabeledBatchId !== null && (meta.batchId ?? null) !== args.unlabeledBatchId) throw conflict('lot');
  } else if (args.custodyRecordIds.length > 0 || (args.unlabeledQuantity ?? 0) > 0) {
    // A positive movement never wrote a reconciliation audit row, so a retry
    // that now carries a physical selection is a different command.
    throw conflict('physical source selection');
  }

  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: existing.itemId }, select: { currentStock: true } });
  return {
    created: existing,
    newStock: item.currentStock,
    replayed: true,
    lowStockCheck: false,
    reconciliation: meta
      ? {
          custodyRecordIds: meta.custodyRecordIds ?? [],
          qrCodes: meta.qrCodes ?? [],
          custodyEventIds: meta.custodyEventIds ?? [],
          unlabeledQuantity: meta.unlabeledQuantityConsumed ?? 0,
          batchId: meta.batchId ?? null,
          toLocation: meta.resultingLocation ?? null,
        }
      : null,
  };
}

// ── GET /inventory/:id/transactions ──────────────────────────────────────────
// Per-item movement history. Canonical permission 'inventory.movement.read'
// (PRACTITIONER holds it, ASSISTANT does not). External linkage refs are
// stripped for roles that may not see subject linkage; `unitCost` for roles
// lacking 'inventory.cost.read'.
router.get('/inventory/:id/transactions', requireInventoryPermission('inventory.movement.read'), async (req: AuthRequest, res: Response) => {
  const id = getParam(req, 'id');
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const { siteId, role } = inventoryContext(req);

  try {
    const item = await prisma.inventoryItem.findFirst({ where: { id, siteId } });
    if (!item) return res.status(404).json({ error: 'Item not found', code: 'INVENTORY_ITEM_NOT_FOUND' });

    const transactions = await prisma.inventoryTransaction.findMany({
      where: { itemId: id, siteId },
      include: {
        performedBy: { select: { id: true, name: true } },
        unit: true,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    const withLinkage = mayViewSubjectLinkage(role) ? transactions : transactions.map((t) => stripExternalLinkage(t));
    const result = withLinkage.map((t) => projectInventoryCost(t, role));

    res.json(result);
  } catch (err) {
    logger.error(safeErrorFields(err), 'Inventory transactions fetch error');
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

export default router;
