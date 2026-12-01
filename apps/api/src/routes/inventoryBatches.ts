// Ported from NoraMedi server/src/routes/inventoryBatches.ts @35fe2b53 — requireInventoryProPermission; org-wide aggregate reads via aggregateScope (?scope=organization); supplier site check; outbox stock.movement.recorded / batch.status_changed.
/**
 * inventoryBatches.ts — US-05.1 lot/serial/expiry API.
 *
 * Owner: WS-D. Every route is gated with requireInventoryProPermission(...),
 * which composes tenant resolution + module entitlement + role permission
 * (see middleware/inventoryAuth.ts) and populates req.inventoryContext. The
 * site for every query comes from inventoryContext(req).siteId, never
 * from a client-supplied siteId directly (EPIC05_IMPLEMENTATION_CONTRACT.md
 * §1 invariant #3).
 */

import express, { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db.js';
import type { Tx as DbTx, Numeric } from '../db.js';
import { runWithAuditedRawSql } from '../services/inventory/custodyRawSql.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { requireInventoryProScope, inventoryReadScope, scopeSiteIds } from '../services/inventory/aggregateScope.js';
import { getParam } from '../utils/helpers.js';
import { projectInventoryCost } from '../permissions/inventoryPermissions.js';
import { safeErrorFields } from '../utils/safeError.js';
import { writeAuditLogInTx } from '../services/inventory/custodyAudit.js';
import { enqueueOutboxEvent } from '../integration/outbox.js';
import {
  orderBatchesFefo,
  isExpired,
  isExpiringSoon,
  weightedAverageCost,
  assertLotDataForTrackingType,
  DEFAULT_EXPIRY_WARNING_DAYS,
  LotDataRequiredError,
  SerialDataRequiredError,
  SerializedQuantityInvalidError,
} from '../services/inventory/batchService.js';
import { assertQuantityPrecision, QuantityPrecisionInvalidError } from '../services/inventory/quantityPrecision.js';
import {
  resolveSort,
  resolvePage,
  normalizeSearchTerm,
  type SortSpec,
} from '../services/inventory/listQuery.js';
import {
  STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE,
  STOCK_MOVEMENT_REQUEST_ID_PATTERN,
} from '../services/inventory/manualStockOutReconciliation.js';
import { acquireManualStockMovementRequestLock, enqueueStockMovementRecorded } from '../services/inventory/custodyService.js';
import { lockLotStatusForChange } from '../services/inventory/lotStatusLock.js';

const router = express.Router();

/**
 * ORG-ALL-CLINICS-001 → org-wide aggregate READ. NoraMedi's requireInventoryPermissionAggregateRead / inventoryClinicWhere are
 * replaced by the shared NoraStock read scope (services/inventory/aggregateScope.ts): `?scope=organization` answers for every site
 * where the caller holds the permission; any other request is the single-site guard. A site the caller cannot read is absent.
 */
const requireProAggregateRead = requireInventoryProScope;

/** Prisma `siteId` filter: one site, or the aggregate set. */
function batchSiteWhere(req: AuthRequest): { siteId: string } | { siteId: { in: string[] } } {
  const scope = inventoryReadScope(req);
  return scope.aggregate ? { siteId: { in: scopeSiteIds(scope) } } : { siteId: scope.sites[0]!.siteId };
}

function isPrismaKnownError(err: unknown, code: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;
}

function withFlags<T extends { expiryDate: Date | null }>(batch: T, now: Date) {
  return {
    ...batch,
    isExpired: isExpired(batch, now),
    isExpiringSoon: isExpiringSoon(batch, DEFAULT_EXPIRY_WARNING_DAYS, now),
  };
}

function parseWithinDays(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EXPIRY_WARNING_DAYS;
}

// ── EPIC-05-UX-CONV-002: the "Lot / Seri / SKT" filter surface ───────────────

/** Batch lifecycle values, mirroring InventoryBatch.status in schema.prisma. */
const BATCH_STATUSES = ['active', 'depleted', 'quarantined', 'recalled', 'expired'] as const;

/**
 * The expiry presets the page's quick chips send. `expired` is "already
 * past", the numeric windows are "expires within N days, and is not already
 * expired" — matching batchService#isExpiringSoon, which deliberately
 * excludes an already-expired lot so the two buckets never double-count one
 * batch.
 */
const EXPIRY_PRESETS = ['expired', '30', '60', '90'] as const;

const BATCH_SEARCH_DEFAULT_LIMIT = 50;
const BATCH_SEARCH_MAX_LIMIT = 500;

const BATCH_SORTS: ReadonlyArray<SortSpec<Prisma.InventoryBatchOrderByWithRelationInput>> = [
  { key: 'item', build: (o) => [{ item: { name: o } }, { expiryDate: 'asc' }] },
  { key: 'lotNo', build: (o) => [{ lotNo: o }] },
  { key: 'serialNo', build: (o) => [{ serialNo: o }] },
  { key: 'quantity', build: (o) => [{ quantity: o }] },
  // Nulls last in BOTH directions: a lot with no expiry date is not "the
  // soonest to expire", and it is not "the furthest away" either — it is
  // simply not part of the expiry ordering, so it sinks either way.
  { key: 'expiryDate', build: (o) => [{ expiryDate: { sort: o, nulls: 'last' } }] },
  { key: 'receivedAt', build: (o) => [{ receivedAt: o }] },
  { key: 'status', build: (o) => [{ status: o }, { expiryDate: 'asc' }] },
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Turn either a preset (`?expiry=30|60|90|expired`) or an explicit
 * `?expiryFrom=&expiryTo=` pair into one Prisma date filter.
 *
 * The preset wins when both are supplied — a chip is an explicit user action
 * and should not be silently intersected with a stale custom range left in
 * the URL.
 *
 * `expiryTo` is treated as an INCLUSIVE calendar day: the bound sent is the
 * start of that day, so `lte` alone would drop every lot expiring later the
 * same day. The exclusive upper bound is the start of the NEXT day.
 */
function resolveExpiryWindow(
  preset: unknown,
  fromRaw: unknown,
  toRaw: unknown,
  now: Date,
): Prisma.DateTimeNullableFilter | undefined {
  const key = typeof preset === 'string' ? preset : '';
  if ((EXPIRY_PRESETS as readonly string[]).includes(key)) {
    if (key === 'expired') return { lt: now, not: null };
    const days = Number(key);
    return { gte: now, lte: new Date(now.getTime() + days * MS_PER_DAY) };
  }

  const from = typeof fromRaw === 'string' && fromRaw ? new Date(fromRaw) : null;
  const to = typeof toRaw === 'string' && toRaw ? new Date(toRaw) : null;
  const hasFrom = from !== null && !Number.isNaN(from.getTime());
  const hasTo = to !== null && !Number.isNaN(to.getTime());
  if (!hasFrom && !hasTo) return undefined;

  return {
    ...(hasFrom && { gte: from as Date }),
    ...(hasTo && { lt: new Date((to as Date).getTime() + MS_PER_DAY) }),
    not: null,
  };
}

/** A `requestId` reused for a materially different receipt — see findReplayedReceipt. */
class ReceiptRequestConflictError extends Error {}

/**
 * EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 — the closed
 * receive-reason vocabulary for a NEW-lot receipt (POST .../batches).
 * Mirrors the pre-existing Giriş reason vocabulary TransactionModal's UI
 * already offers for a non-tracked stock-in (reasonOptions for
 * form.type === 'in'): a batch physically arrived either because it was
 * purchased or because it came back on a return. Unlike the legacy
 * generic-movement route, this endpoint does not accept an arbitrary
 * client-supplied reason string.
 */
const RECEIVE_BATCH_REASONS = ['purchase', 'return'] as const;
type ReceiveBatchReason = (typeof RECEIVE_BATCH_REASONS)[number];
function isReceiveBatchReason(value: unknown): value is ReceiveBatchReason {
  return typeof value === 'string' && (RECEIVE_BATCH_REASONS as readonly string[]).includes(value);
}

/**
 * EPIC-05-GS1-UDI-001 — answers a retried batch receipt with the receipt it
 * already produced, or refuses a key reuse.
 *
 * Mirrors routes/inventory.ts#findReplayedMovement deliberately, down to the
 * refusal code, because it is the SAME contract: one `requestId` binds ONE
 * logical command. Everything compared here is read back from the persisted
 * ledger row and its batch — nothing is reconstructed from the incoming
 * payload, so a second request that merely *claims* to be the first cannot
 * talk its way into a replay.
 *
 * A mismatch is a 409 rather than a fresh receipt: two different physical
 * deliveries sharing one command key is a client bug, and silently receiving
 * the second one is the exact double-count this guard exists to stop.
 *
 * Called under the command's advisory lock, so a racing duplicate blocks until
 * the first attempt commits and then finds it here.
 */
async function findReplayedReceipt(
  tx: DbTx,
  args: {
    siteId: string;
    requestId: string;
    itemId: string;
    quantity: number;
    lotNo: string | null;
    serialNo: string | null;
    expiryDate: Date | null;
    manufactureDate: Date | null;
    unitCost: number | null;
    supplierId: string | null;
    reason: ReceiveBatchReason;
  },
): Promise<{
  batch: Numeric<Prisma.InventoryBatchGetPayload<Record<string, never>>>;
  transaction: Numeric<Prisma.InventoryTransactionGetPayload<Record<string, never>>>;
  newStock: number;
  replayed: true;
} | null> {
  const existing = await tx.inventoryTransaction.findFirst({
    where: {
      siteId: args.siteId,
      referenceType: STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE,
      referenceId: args.requestId,
    },
  });
  if (!existing) return null;

  const conflict = (what: string) =>
    new ReceiptRequestConflictError(`This requestId was already used for a different ${what}`);

  if (existing.itemId !== args.itemId) throw conflict('inventory item');
  if (existing.type !== 'in') throw conflict('movement type');
  if (existing.quantity !== args.quantity) throw conflict('quantity');
  if ((existing.unitCost ?? null) !== args.unitCost) throw conflict('unit cost');
  // EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 — a requestId
  // reused with a different receive reason (e.g. the first call said
  // "purchase", the retry says "return") is a client bug describing two
  // different physical events, not a retry of the same one.
  if ((existing.reason ?? null) !== args.reason) throw conflict('reason');
  // The key may have been minted by the manual-movement route, which records
  // no batch. Replaying that as a batch receipt would fabricate a lot row that
  // never existed, so it is a conflict, not a replay.
  if (!existing.batchId) throw conflict('movement kind (no batch was received under this key)');

  const batch = await tx.inventoryBatch.findFirst({
    where: { id: existing.batchId, siteId: args.siteId },
  });
  if (!batch) throw conflict('movement kind (its batch no longer exists)');

  // PR-review fix. A command key binds the WHOLE logical receipt, not just its
  // item and quantity — the LOT IDENTITY is the part that matters most here.
  // Comparing only (item, type, quantity) meant a client that reused one key
  // across two different lots was answered with the FIRST lot's receipt and the
  // second delivery silently vanished: no error, no row, and a stock figure
  // that looks right. Every field below is read back off the PERSISTED batch,
  // never reconstructed from the incoming payload, so a second request cannot
  // talk its way into a replay by merely claiming to be the first.
  //
  // `notes` and `manufacturerBarcode` are deliberately NOT compared: they are
  // free-text/provenance, carry no stock or traceability meaning, and differ
  // harmlessly between a camera retry and a keyboard-wedge retry of the same
  // physical receipt.
  const sameDate = (a: Date | null, b: Date | null) =>
    (a?.getTime() ?? null) === (b?.getTime() ?? null);
  if ((batch.lotNo ?? null) !== args.lotNo) throw conflict('lot number');
  if ((batch.serialNo ?? null) !== args.serialNo) throw conflict('serial number');
  if (!sameDate(batch.expiryDate, args.expiryDate)) throw conflict('expiry date');
  if (!sameDate(batch.manufactureDate, args.manufactureDate)) throw conflict('manufacture date');
  if ((batch.supplierId ?? null) !== args.supplierId) throw conflict('supplier');

  const item = await tx.inventoryItem.findFirst({
    where: { id: args.itemId, siteId: args.siteId },
    select: { currentStock: true },
  });

  return { batch, transaction: existing, newStock: item?.currentStock ?? 0, replayed: true };
}

// ── GET /api/inventory/items/:itemId/batches ─────────────────────────────────
// FEFO-ordered batches for one item, each flagged isExpired/isExpiringSoon.
router.get(
  '/inventory/items/:itemId/batches',
  requireInventoryProPermission('inventory.read'),
  async (req: AuthRequest, res: Response) => {
    const itemId = getParam(req, 'itemId');
    const { siteId, role, permissions } = inventoryContext(req);

    try {
      const item = await prisma.inventoryItem.findFirst({ where: { id: itemId, siteId } });
      if (!item) return res.status(404).json({ error: 'Item not found' });

      const batches = await prisma.inventoryBatch.findMany({ where: { itemId, siteId } });
      const ordered = orderBatchesFefo(batches);
      const now = new Date();

      // SEC (NoraStock hardening; NoraMedi returns whole rows to every inventory.read role): batch unitCost needs
      // inventory.cost.read, expiry data needs inventory.expiry.read (consistent with the /batches/expiring family).
      const canReadExpiry = permissions.has('inventory.expiry.read');
      res.json(
        ordered.map((b) => {
          const row = projectInventoryCost(withFlags(b, now), role);
          if (canReadExpiry) return row;
          const { expiryDate: _e, manufactureDate: _m, isExpired: _x, isExpiringSoon: _s, ...rest } = row;
          return rest;
        }),
      );
    } catch (err) {
      console.error('Inventory batches list error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to fetch batches' });
    }
  },
);

// ── GET /api/inventory/items/:itemId/fefo-recommendation ─────────────────────
// US-05.1-FEFO-R1-R2 — RECOMMENDS the lot/serial the caller should consume
// next; never allocates or mutates stock. `/batches` above already returns
// every batch FEFO-ordered but unfiltered (quarantined/recalled/depleted/
// expired batches included, for the report views that need to show them) —
// this endpoint applies the "usable right now" filter that view deliberately
// doesn't, so a consumption UI can surface one explicit recommendation
// without re-deriving these rules client-side.
//
// R2 review fix: "usable right now" means usable BY THIS ACTOR, not merely
// somewhere in the site. MyCustody (the real consumption flow) only ever
// shows the records listMyCustodyRecords() returns — `custodianUserId: the
// caller, isActive: true` — so a recommendation must be scoped to that exact
// same set, or the badge can point at a lot the caller has no card for at
// all (earliest-expiry lot sitting in the warehouse or held by a colleague).
router.get(
  '/inventory/items/:itemId/fefo-recommendation',
  requireInventoryProPermission('inventory.read'),
  async (req: AuthRequest, res: Response) => {
    const itemId = getParam(req, 'itemId');
    const { siteId, permissions } = inventoryContext(req);
    const actorUserId = req.user!.id;

    try {
      const item = await prisma.inventoryItem.findFirst({ where: { id: itemId, siteId } });
      if (!item) return res.status(404).json({ error: 'Item not found' });

      const candidates = await prisma.inventoryBatch.findMany({
        where: {
          itemId,
          siteId,
          status: 'active',
          quantity: { gt: 0 },
          // Same "assigned to me" definition as listMyCustodyRecords(): an
          // active custody record held by the requesting actor. A batch
          // whose only active parcels belong to someone else, or sit in the
          // warehouse (custodianUserId null), is never recommended to this
          // actor even though it may be perfectly consumable by its actual
          // holder.
          custodyRecords: { some: { isActive: true, custodianUserId: actorUserId } },
        },
      });

      const now = new Date();
      const usable = candidates.filter((b) => !isExpired(b, now));
      const [recommended] = orderBatchesFefo(usable);

      res.json({
        recommendation: recommended
          ? {
              batchId: recommended.id,
              lotNo: recommended.lotNo,
              serialNo: recommended.serialNo,
              expiryDate: permissions.has('inventory.expiry.read') ? recommended.expiryDate : null,
              quantity: recommended.quantity,
            }
          : null,
      });
    } catch (err) {
      console.error('Inventory FEFO recommendation error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to compute FEFO recommendation' });
    }
  },
);

// ── POST /api/inventory/items/:itemId/batches ────────────────────────────────
// Receive a new batch/parcel. Enforces the item's trackingType data
// requirements, then writes InventoryBatch + InventoryTransaction(type:'in')
// + InventoryItem.currentStock increment atomically (contract invariant #1).
router.post(
  '/inventory/items/:itemId/batches',
  requireInventoryProPermission('inventory.receive'),
  async (req: AuthRequest, res: Response) => {
    const itemId = getParam(req, 'itemId');
    const userId = req.user!.id;
    const { siteId, organizationId } = inventoryContext(req);

    const {
      lotNo,
      serialNo,
      manufacturerBarcode,
      expiryDate,
      manufactureDate,
      quantity,
      unitCost,
      supplierId,
      notes,
      receivedAt,
      requestId,
      reason,
    } = req.body ?? {};

    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e9) {
      return res.status(400).json({ error: 'quantity must be a positive number of at most 1e9', code: 'INVENTORY_QUANTITY_INVALID' });
    }
    if (unitCost != null && unitCost !== '' && (!Number.isFinite(Number(unitCost)) || Number(unitCost) < 0 || Number(unitCost) > 1e9)) {
      return res.status(400).json({ error: 'unitCost must be a non-negative number', code: 'INVENTORY_UNIT_COST_INVALID' });
    }
    const parsedExpiryDate = expiryDate ? new Date(expiryDate) : null;
    if (expiryDate && Number.isNaN(parsedExpiryDate?.getTime())) {
      return res.status(400).json({ error: 'expiryDate is not a valid date', code: 'INVENTORY_BATCH_EXPIRY_INVALID' });
    }
    // EPIC-05-GS1-UDI-001 — GS1 AI (11). Validated exactly like expiryDate:
    // an unparseable value is a 400, never a silently-stored Invalid Date.
    const parsedManufactureDate = manufactureDate ? new Date(manufactureDate) : null;
    if (manufactureDate && Number.isNaN(parsedManufactureDate?.getTime())) {
      return res.status(400).json({ error: 'manufactureDate is not a valid date', code: 'INVENTORY_BATCH_MANUFACTURE_DATE_INVALID' });
    }
    const parsedReceivedAt = receivedAt ? new Date(receivedAt) : undefined;
    if (receivedAt && Number.isNaN(parsedReceivedAt?.getTime())) {
      return res.status(400).json({ error: 'receivedAt is not a valid date', code: 'INVENTORY_BATCH_RECEIVED_AT_INVALID' });
    }

    // EPIC-05-GS1-UDI-001 — OPTIONAL command key, reusing the inventory lane's
    // EXISTING idempotency contract verbatim (R6's advisory lock + the
    // (siteId, referenceType, referenceId) ledger anchor on
    // InventoryTransaction). No new mechanism, no queue, no separate table.
    //
    // WHY THIS ROUTE NEEDS ONE NOW: before GS1 scanning, a receipt was typed,
    // so a double-submit was a human double-click. A scan-driven receipt is
    // confirmed from a phone on site wi-fi, where a retried POST after a
    // dropped response is routine — and would otherwise receive the same
    // physical box twice. Omitting requestId preserves the previous
    // behaviour exactly (every existing caller is unaffected).
    const parsedRequestId = requestId != null ? String(requestId) : null;
    if (parsedRequestId !== null && !STOCK_MOVEMENT_REQUEST_ID_PATTERN.test(parsedRequestId)) {
      return res.status(400).json({ error: 'requestId must be 8-64 characters of [A-Za-z0-9_-]', code: 'INVENTORY_REQUEST_ID_INVALID' });
    }

    // EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 — closed
    // receive-reason vocabulary. Omitting reason preserves the exact
    // pre-existing behaviour (every caller before this change is
    // unaffected); an explicit, non-vocabulary reason is refused rather
    // than silently coerced or stored as free text.
    let receiveReason: ReceiveBatchReason = 'purchase';
    if (reason != null) {
      if (!isReceiveBatchReason(reason)) {
        return res.status(400).json({
          error: `reason must be one of: ${RECEIVE_BATCH_REASONS.join(', ')}`,
          code: 'INVENTORY_BATCH_RECEIVE_REASON_INVALID',
        });
      }
      receiveReason = reason;
    }

    try {
      const result = await prisma.$transaction(async (tx) => {
        // LOCK ORDER — identical to routes/inventory.ts's manual-movement
        // route, so the two cannot deadlock against each other:
        //   (1) pg_advisory_xact_lock(site, requestId)  — only when a
        //       command key is sent; a concurrent retry then WAITS for the
        //       first attempt to commit and is answered from the ledger
        //       below instead of racing it into a second receipt;
        //   (2) InventoryItem FOR UPDATE                   — the row below.
        if (parsedRequestId) {
          await acquireManualStockMovementRequestLock(tx, siteId, parsedRequestId);
          const replay = await findReplayedReceipt(tx, {
            siteId,
            requestId: parsedRequestId,
            itemId,
            quantity: qty,
            lotNo: lotNo ? String(lotNo) : null,
            serialNo: serialNo ? String(serialNo) : null,
            expiryDate: parsedExpiryDate,
            manufactureDate: parsedManufactureDate,
            unitCost: unitCost != null ? Number(unitCost) : null,
            supplierId: supplierId ? String(supplierId) : null,
            reason: receiveReason,
          });
          if (replay) return replay;
        }

        // Row-lock the item before reading trackingType/currentStock/unitCost
        // and deciding on them — same FOR UPDATE pattern as routes/inventory.ts
        // (contract invariant #5).
        const locked = await runWithAuditedRawSql(
          {
            registryKey: 'routes/inventoryBatches',
            justification:
              'FOR UPDATE row lock on InventoryItem before trackingType/currentStock/unitCost are ' +
              'read and decided on (contract invariant #5). The statement pins "siteId" to the ' +
              'permission-resolved siteId in its own WHERE.',
          },
          () =>
            tx.$queryRaw<{ id: string }[]>(
              Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${itemId} AND "siteId" = ${siteId} FOR UPDATE`,
            ),
        );
        if (locked.length === 0) {
          const err = new Error('Item not found') as Error & { httpStatus: number };
          err.httpStatus = 404;
          throw err;
        }
        const item = await tx.inventoryItem.findUniqueOrThrow({
          where: { id: itemId },
          include: { consumptionUnit: true },
        });

        // EPIC-05-UX-CONV-001 — receiving a batch is NEW stock. A Pasif
        // (inactive) product takes none until it is reactivated; the check
        // runs under the item's row lock, so it cannot race a deactivation.
        // Everything that moves or consumes stock already on hand is untouched.
        if (!item.isActive) {
          const inactive = new Error('This product is inactive; reactivate it before receiving new stock') as Error & {
            httpStatus: number;
            errorCode: string;
          };
          inactive.httpStatus = 409;
          inactive.errorCode = 'INVENTORY_ITEM_INACTIVE';
          throw inactive;
        }

        // Tenant isolation (never trust a body id): the supplier must belong to this site. (NoraMedi relied on the FK alone.)
        if (supplierId) {
          const supplier = await tx.supplier.findFirst({ where: { id: String(supplierId), siteId }, select: { id: true } });
          if (!supplier) {
            const err = new Error('Supplier not found') as Error & { httpStatus: number; errorCode: string };
            err.httpStatus = 404;
            err.errorCode = 'SUPPLIER_NOT_FOUND';
            throw err;
          }
        }

        assertLotDataForTrackingType(item, {
          lotNo: lotNo ?? null,
          expiryDate: parsedExpiryDate,
          serialNo: serialNo ?? null,
          quantity: qty,
        });

        // INV-E2E-177-RECEIVE-001 — a scanned GS1/HIBC package that decoded a
        // lot but no expiry is GS1-plausible either way (services/inventory/
        // gs1.ts's own design rule: a lost separator's variable-length LOT
        // field must never have its boundary guessed, so "the whole tail is
        // one long lot" and "an expiry got swallowed into the lot" are both
        // still on the table). For a LOT-tracked item this is already
        // impossible to receive (assertLotDataForTrackingType above already
        // demanded expiryDate unconditionally); this closes the SAME gap for
        // a QUANTITY/SERIALIZED item, where lot/expiry are optional
        // traceability metadata a scan could otherwise commit unexamined —
        // the exact silent-acceptance risk the parser-regression evidence
        // doc (INV-E2E-177) left open as a separate product/UX finding.
        //
        // `manufacturerBarcode` is the signal that this receipt originated
        // from a scan rather than the pre-existing manual stock-in entry,
        // which never sends it (components/inventory/inventoryReceiveBatch.ts)
        // — so a manual receipt is completely unaffected by this gate
        // regardless of what it types into lotNo/expiryDate (D42). This is an
        // operator-ATTESTATION gate, not a cryptographic or physically-
        // verified one: `labelVerified` is a client-supplied boolean the
        // server trusts at face value, and a request that omits
        // `manufacturerBarcode` entirely (i.e. is shaped like manual entry)
        // skips this check by design, exactly like a real manual receipt
        // does. The point is to stop the SCAN UI itself from silently
        // committing an ambiguous read when the operator went through
        // Gs1ReceiveModal — it does not, and is not intended to, prevent a
        // deliberate direct API caller from setting `labelVerified: true`
        // without ever running the confirmation step.
        const receivedViaScan =
          typeof manufacturerBarcode === 'string' ? manufacturerBarcode.trim() !== '' : Boolean(manufacturerBarcode);
        const hasScannedLot = typeof lotNo === 'string' ? lotNo.trim() !== '' : Boolean(lotNo);
        if (receivedViaScan && hasScannedLot && !parsedExpiryDate && req.body?.labelVerified !== true) {
          const err = new Error(
            'This scan did not resolve an expiry date. Confirm the lot against the physical label before receiving, or use manual entry.',
          ) as Error & { httpStatus: number; errorCode: string };
          err.httpStatus = 400;
          err.errorCode = 'INVENTORY_BATCH_LABEL_VERIFICATION_REQUIRED';
          throw err;
        }

        // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — a LOT receipt is a
        // "normal quantity movement" for precision purposes exactly like a
        // Çıkış: an integer-only unit (e.g. Adet) must not accept 2.03 here
        // either. SERIALIZED already has its own exact-1 rule above; this is
        // additionally authoritative for LOT/QUANTITY-shaped receipts.
        assertQuantityPrecision(qty, item);

        const batch = await tx.inventoryBatch.create({
          data: {
            siteId,
            itemId,
            lotNo: lotNo ? String(lotNo) : null,
            serialNo: serialNo ? String(serialNo) : null,
            manufacturerBarcode: manufacturerBarcode ? String(manufacturerBarcode) : null,
            expiryDate: parsedExpiryDate,
            manufactureDate: parsedManufactureDate,
            quantity: qty,
            receivedQuantity: qty,
            unitCost: unitCost != null ? Number(unitCost) : null,
            supplierId: supplierId ? String(supplierId) : null,
            notes: notes ? String(notes) : null,
            ...(parsedReceivedAt ? { receivedAt: parsedReceivedAt } : {}),
          },
        });

        const transaction = await tx.inventoryTransaction.create({
          data: {
            siteId,
            itemId,
            type: 'in',
            quantity: qty,
            unitCost: unitCost != null ? Number(unitCost) : null,
            reason: receiveReason,
            notes: notes ? String(notes) : null,
            performedById: userId,
            batchId: batch.id,
            // The ledger row IS the idempotency record — findReplayedReceipt
            // reads exactly this pair back. Nothing else is persisted for it.
            ...(parsedRequestId
              ? { referenceType: STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE, referenceId: parsedRequestId }
              : {}),
          },
        });

        await enqueueStockMovementRecorded(tx, { organizationId, siteId }, { movementId: transaction.id, itemId, type: 'in', quantity: qty });

        const newUnitCost =
          unitCost != null
            ? weightedAverageCost(
                { quantity: item.currentStock, unitCost: item.unitCost },
                { quantity: qty, unitCost: Number(unitCost) },
              )
            : item.unitCost;

        const updatedItem = await tx.inventoryItem.update({
          where: { id: itemId },
          data: { currentStock: { increment: qty }, unitCost: newUnitCost },
        });

        return { batch, transaction, newStock: updatedItem.currentStock, replayed: false as const };
      });

      // A replay is not a creation: 200, not 201, so a client can tell the
      // difference between "your receipt happened" and "your receipt happened
      // EARLIER and this call changed nothing".
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (err: any) {
      if (err?.httpStatus === 404 && err?.errorCode === 'SUPPLIER_NOT_FOUND') {
        return res.status(404).json({ error: 'Supplier not found', code: 'SUPPLIER_NOT_FOUND' });
      }
      if (err?.httpStatus === 404) return res.status(404).json({ error: 'Item not found' });
      if (err?.httpStatus === 409 && err?.errorCode === 'INVENTORY_ITEM_INACTIVE') {
        return res.status(409).json({ error: err.message, code: 'INVENTORY_ITEM_INACTIVE' });
      }
      if (err?.httpStatus === 400 && err?.errorCode === 'INVENTORY_BATCH_LABEL_VERIFICATION_REQUIRED') {
        return res.status(400).json({ error: err.message, code: 'INVENTORY_BATCH_LABEL_VERIFICATION_REQUIRED' });
      }
      if (err instanceof ReceiptRequestConflictError) {
        return res.status(409).json({ error: err.message, code: 'INVENTORY_REQUEST_ID_CONFLICT' });
      }
      if (err instanceof LotDataRequiredError) {
        return res.status(400).json({ error: err.message, code: err.code, missing: err.missing });
      }
      if (err instanceof SerialDataRequiredError || err instanceof SerializedQuantityInvalidError) {
        return res.status(400).json({ error: err.message, code: err.code });
      }
      if (err instanceof QuantityPrecisionInvalidError) {
        return res.status(400).json({ error: err.message, code: err.code });
      }
      if (isPrismaKnownError(err, 'P2002')) {
        return res.status(409).json({
          error: 'A batch with this serial number already exists for this item',
          code: 'INVENTORY_BATCH_DUPLICATE_SERIAL',
        });
      }
      console.error('Inventory batch receive error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to receive batch' });
    }
  },
);

// ── GET /api/inventory/batches/expiring ──────────────────────────────────────
// "SKT yaklaşan ürünler raporu" — ?withinDays=60 (default), optional itemId.
router.get(
  '/inventory/batches/expiring',
  requireProAggregateRead('inventory.expiry.read'),
  async (req: AuthRequest, res: Response) => {
    const siteWhere = batchSiteWhere(req);
    const withinDays = parseWithinDays(req.query.withinDays);
    const itemId = typeof req.query.itemId === 'string' ? req.query.itemId : undefined;

    try {
      const batches = await prisma.inventoryBatch.findMany({
        where: {
          ...siteWhere,
          ...(itemId ? { itemId } : {}),
          status: { not: 'recalled' },
          quantity: { gt: 0 },
          expiryDate: { not: null },
        },
        include: { item: { select: { id: true, name: true, trackingType: true } } },
      });

      const now = new Date();
      const expiringSoon = batches.filter((b) => isExpiringSoon(b, withinDays, now));
      const ordered = orderBatchesFefo(expiringSoon);

      res.json({
        withinDays,
        total: ordered.length,
        batches: ordered.map((b) => withFlags(b, now)),
      });
    } catch (err) {
      console.error('Inventory expiring batches error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to fetch expiring batches' });
    }
  },
);

// ── GET /api/inventory/batches/expired ───────────────────────────────────────
router.get(
  '/inventory/batches/expired',
  requireProAggregateRead('inventory.expiry.read'),
  async (req: AuthRequest, res: Response) => {
    const siteWhere = batchSiteWhere(req);
    const itemId = typeof req.query.itemId === 'string' ? req.query.itemId : undefined;

    try {
      const batches = await prisma.inventoryBatch.findMany({
        where: {
          ...siteWhere,
          ...(itemId ? { itemId } : {}),
          status: { not: 'recalled' },
          quantity: { gt: 0 },
          expiryDate: { not: null },
        },
        include: { item: { select: { id: true, name: true, trackingType: true } } },
      });

      const now = new Date();
      const expired = batches.filter((b) => isExpired(b, now));
      const ordered = orderBatchesFefo(expired);

      res.json({
        total: ordered.length,
        batches: ordered.map((b) => withFlags(b, now)),
      });
    } catch (err) {
      console.error('Inventory expired batches error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to fetch expired batches' });
    }
  },
);

// ── GET /api/inventory/batches/search ────────────────────────────────────────
// EPIC-05-UX-CONV-002 — the filterable, sortable, paginated read behind the
// "Lot / Seri / SKT" page.
//
// WHY A NEW ROUTE RATHER THAN A PARAMETER ON AN EXISTING ONE
// ----------------------------------------------------------
// The three reads this page had (`/batches/expiring`, `/batches/expired`, and
// the dashboard's `/batches/attention`) each answer ONE fixed question with a
// hardcoded window and no filters — `/expiring` even excludes already-expired
// lots by design (isExpiringSoon's own contract), so "show me expired stock"
// is unreachable from it. They are all still here and still behave exactly as
// they did; this is the general read the filter bar needs, and it is a strict
// superset rather than a rewrite of any of them.
//
// The FEFO ordering helper is reused verbatim for the default ordering, so a
// user who applies no sort sees the same first-expiry-first sequence the rest
// of the module uses. Filtering and paging happen in the QUERY (the point of
// this task), never over a page the browser already holds.
//
// SAME GATE as its siblings: `inventory.expiry.read`. No permission invented,
// nothing widened; the site comes from inventoryContext(req).
router.get(
  '/inventory/batches/search',
  requireInventoryProPermission('inventory.expiry.read'),
  async (req: AuthRequest, res: Response) => {
    const { siteId } = inventoryContext(req);
    const now = new Date();

    const where: Prisma.InventoryBatchWhereInput = { siteId };

    const itemId = typeof req.query.itemId === 'string' && req.query.itemId ? req.query.itemId : undefined;
    if (itemId) where.itemId = itemId;

    const status = typeof req.query.status === 'string' ? req.query.status : '';
    if ((BATCH_STATUSES as readonly string[]).includes(status)) where.status = status;

    // The item-level constraints share ONE `where.item`, so category and the
    // product status filter below compose instead of overwriting each other.
    const itemWhere: Prisma.InventoryItemWhereInput = {};
    const category = typeof req.query.category === 'string' && req.query.category ? req.query.category : undefined;
    if (category) itemWhere.category = category;

    // EPIC-05-UX-CONV-001 — PRODUCT status (InventoryItem.isActive), a separate
    // axis from the LOT status filter above (InventoryBatch.status). Absent or
    // `all` applies no constraint, which is exactly what this route did before:
    // a deactivated product's lots are still physical stock and still expire,
    // so they keep appearing unless the operator asks otherwise.
    const productStatus = typeof req.query.productStatus === 'string' ? req.query.productStatus : '';
    if (productStatus === 'active') itemWhere.isActive = true;
    else if (productStatus === 'inactive') itemWhere.isActive = false;

    if (Object.keys(itemWhere).length > 0) where.item = itemWhere;

    // One search box over both identifiers plus the product name — an
    // operator holding a physical box reads whichever of the three is
    // printed on it and should not have to know which field it is.
    const searchTerm = normalizeSearchTerm(req.query.search);
    if (searchTerm) {
      where.OR = [
        { lotNo: { contains: searchTerm, mode: 'insensitive' } },
        { serialNo: { contains: searchTerm, mode: 'insensitive' } },
        { item: { name: { contains: searchTerm, mode: 'insensitive' } } },
      ];
    }

    // `expiry` is the preset the page's quick chips send. Every preset is
    // expressed as a date-range `where`, so a preset and a hand-picked custom
    // range are the same mechanism and can never disagree.
    //
    // `expired` deliberately means "expiry strictly in the past", matching
    // batchService#isExpired, rather than "status = 'expired'": the status
    // column is only written when something walks the batch, so a lot that
    // simply aged past its date still reads `active`.
    const expiryWindow = resolveExpiryWindow(req.query.expiry, req.query.expiryFrom, req.query.expiryTo, now);
    if (expiryWindow) where.expiryDate = expiryWindow;

    // A depleted lot is history, not stock to act on. `includeDepleted=true`
    // is offered for a recall investigation, which genuinely needs it.
    if (req.query.includeDepleted !== 'true') where.quantity = { gt: 0 };

    const { orderBy, appliedSort, appliedOrder } = resolveSort<Prisma.InventoryBatchOrderByWithRelationInput>({
      sort: req.query.sort,
      order: req.query.order,
      specs: BATCH_SORTS,
      // FEFO by default: soonest expiry first, nulls last — the same
      // preference orderBatchesFefo() encodes, expressed as an orderBy so it
      // survives pagination (an in-memory sort could only order one page).
      defaultOrderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { receivedAt: 'asc' }],
      tiebreaker: { id: 'asc' },
    });

    const { limit, offset } = resolvePage({
      limit: req.query.limit,
      offset: req.query.offset,
      defaultLimit: BATCH_SEARCH_DEFAULT_LIMIT,
      maxLimit: BATCH_SEARCH_MAX_LIMIT,
    });

    try {
      const [total, batches] = await Promise.all([
        prisma.inventoryBatch.count({ where }),
        prisma.inventoryBatch.findMany({
          where,
          include: { item: { select: { id: true, name: true, category: true, trackingType: true, isActive: true } } },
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
      res.json({ total, batches: batches.map((b) => withFlags(b, now)) });
    } catch (err) {
      console.error('Inventory batch search error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to search batches' });
    }
  },
);

// ── PATCH /api/inventory/batches/:id/quarantine ──────────────────────────────
// EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section E) — this used to be a bare status
// flip: no required reason, no AuditLog row, no transaction. Rebuilt to match
// the recall/register endpoint's own contract (see routes/inventoryRecall.ts):
// a non-empty reason is required, the status change and the AuditLog write
// happen in one transaction, and the actor/timestamp are captured the same
// way. Unlike a recall, quarantining a lot does not, on its own, assert
// anything about parcels ALREADY in custody — see consumeCustody's own
// status check (custodyService.ts) for where an in-flight parcel is stopped.
//
// R2 review fix: a batch already `recalled` could be silently DOWNGRADED to
// `quarantined` by this route — recall is the more severe, formally audited
// state (patient-facing lookup, `recalledAt`/`recallReference` populated),
// and overwriting its `status` column back to `quarantined` would drop it out
// of every "recalled" view (`/batches/attention`, the Lot/Seri/SKT `recalled`
// preset) while `recalledAt`/`recallReference` stay populated underneath —
// a real regression that undermines this task's own "preserve... history
// integrity" requirement. Quarantining an `active` batch, or a batch that is
// already `quarantined` (idempotent re-quarantine, e.g. to record a new
// reason), is unchanged.
router.patch(
  '/inventory/batches/:id/quarantine',
  requireInventoryProPermission('inventory.product.manage'),
  async (req: AuthRequest, res: Response) => {
    const id = getParam(req, 'id');
    const userId = req.user!.id;
    const { siteId, role, organizationId } = inventoryContext(req);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    if (!reason) {
      return res.status(400).json({ error: 'reason is required', code: 'INVENTORY_QUARANTINE_REASON_REQUIRED' });
    }

    try {
      const updated = await prisma.$transaction(async (tx) => {
        // NORASTOCK-008: exclusive lot-status lock FIRST (services/inventory/lotStatusLock.ts) — a concurrent custody decision on
        // this lot either finished before this change or refuses with BATCH_STATUS_CHANGING; it never decides on the old status.
        await lockLotStatusForChange(tx, siteId, [id]);
        const batch = await tx.inventoryBatch.findFirst({ where: { id, siteId } });
        if (!batch) {
          const err = new Error('Batch not found') as Error & { httpStatus: number };
          err.httpStatus = 404;
          throw err;
        }
        if (batch.status === 'recalled') {
          const err = new Error('A recalled batch cannot be quarantined') as Error & {
            httpStatus: number;
            code: string;
          };
          err.httpStatus = 409;
          err.code = 'INVENTORY_BATCH_ALREADY_RECALLED';
          throw err;
        }

        const result = await tx.inventoryBatch.update({
          where: { id },
          data: {
            status: 'quarantined',
            notes: `${batch.notes ? `${batch.notes}\n` : ''}[quarantine] ${reason}`,
          },
        });

        await writeAuditLogInTx(tx, {
          organizationId,
          siteId,
          actorUserId: userId,
          actorRole: role,
          action: 'inventory_batch_quarantined',
          entityType: 'InventoryBatch',
          entityId: id,
          description: `Lot quarantined: ${reason}`,
          metadata: { batchId: id, itemId: batch.itemId, lotNo: batch.lotNo, reason },
        });
        await enqueueOutboxEvent(tx, {
          organizationId,
          siteId,
          eventType: 'batch.status_changed',
          aggregateType: 'inventory_batch',
          aggregateId: id,
          payload: { batchId: id, itemId: batch.itemId, previousStatus: batch.status, status: 'quarantined' },
        });

        return result;
      });

      res.json(updated);
    } catch (err: any) {
      if (err?.httpStatus === 404) {
        return res.status(404).json({ error: 'Batch not found', code: 'INVENTORY_BATCH_NOT_FOUND' });
      }
      if (err?.httpStatus === 409) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      console.error('Inventory batch quarantine error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to quarantine batch' });
    }
  },
);

// ── PATCH /api/inventory/batches/:id/release ─────────────────────────────────
// EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section E) — "Karantinadan Çıkar /
// Serbest Bırak". The release-from-quarantine transition R1 investigated and
// deliberately left unimplemented pending a design decision (see the parent
// evidence doc's Section E "NOT COMPLETED"). The decision, made here:
//
//   RELEASE IS A PURE LIFECYCLE-STATUS FLIP, `quarantined` -> `active`, AND
//   NOTHING ELSE. It never touches `quantity`, never touches any
//   InventoryCustodyRecord/InventoryCustodyEvent row, and never clears
//   `recalledAt`/`recallReference` (those belong to the separate, terminal
//   recall lifecycle and a release cannot reach a recalled batch at all — see
//   below). Quantity was never mutated by quarantine in the first place
//   (consumeCustody/assignFromStock already refuse a non-active batch — see
//   this file's own quarantine handler and custodyService.ts), so a release
//   restores exactly the SAME quantity a plain re-`active` batch would carry:
//   nothing is "restored" because nothing was taken. Releasing therefore only
//   REOPENS the two paths that were closed, both already gated on
//   `batch.status === 'active'` with no code change needed here.
//
// ONLY a `quarantined` batch may be released — 409 `INVENTORY_BATCH_NOT_QUARANTINED`
// otherwise. In particular a `recalled` batch can NEVER reach `active` through
// this route: recall is intentionally treated as the more severe, one-way
// state (the existing domain contract has no "recall closure" endpoint — see
// inventoryRecall.ts — and this task's own instruction is not to invent that
// transition without explicit domain support). Reason required, same
// transaction+AuditLog contract as quarantine, so a release is exactly as
// auditable as the quarantine it reverses.
router.patch(
  '/inventory/batches/:id/release',
  requireInventoryProPermission('inventory.product.manage'),
  async (req: AuthRequest, res: Response) => {
    const id = getParam(req, 'id');
    const userId = req.user!.id;
    const { siteId, role, organizationId } = inventoryContext(req);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    if (!reason) {
      return res.status(400).json({ error: 'reason is required', code: 'INVENTORY_RELEASE_REASON_REQUIRED' });
    }

    try {
      const updated = await prisma.$transaction(async (tx) => {
        // NORASTOCK-008: exclusive lot-status lock FIRST (services/inventory/lotStatusLock.ts) — a concurrent custody decision on
        // this lot either finished before this change or refuses with BATCH_STATUS_CHANGING; it never decides on the old status.
        await lockLotStatusForChange(tx, siteId, [id]);
        const batch = await tx.inventoryBatch.findFirst({ where: { id, siteId } });
        if (!batch) {
          const err = new Error('Batch not found') as Error & { httpStatus: number };
          err.httpStatus = 404;
          throw err;
        }
        if (batch.status !== 'quarantined') {
          const err = new Error(`A ${batch.status} batch cannot be released from quarantine`) as Error & {
            httpStatus: number;
            code: string;
          };
          err.httpStatus = 409;
          err.code = 'INVENTORY_BATCH_NOT_QUARANTINED';
          throw err;
        }

        // Quantity and every custody record/event are untouched by design —
        // only the lifecycle status changes. See the route header above.
        const result = await tx.inventoryBatch.update({
          where: { id },
          data: {
            status: 'active',
            notes: `${batch.notes ? `${batch.notes}\n` : ''}[release] ${reason}`,
          },
        });

        await writeAuditLogInTx(tx, {
          organizationId,
          siteId,
          actorUserId: userId,
          actorRole: role,
          action: 'inventory_batch_released',
          entityType: 'InventoryBatch',
          entityId: id,
          description: `Lot released from quarantine: ${reason}`,
          metadata: { batchId: id, itemId: batch.itemId, lotNo: batch.lotNo, reason },
        });
        await enqueueOutboxEvent(tx, {
          organizationId,
          siteId,
          eventType: 'batch.status_changed',
          aggregateType: 'inventory_batch',
          aggregateId: id,
          payload: { batchId: id, itemId: batch.itemId, previousStatus: batch.status, status: 'active' },
        });

        return result;
      });

      res.json(updated);
    } catch (err: any) {
      if (err?.httpStatus === 404) {
        return res.status(404).json({ error: 'Batch not found', code: 'INVENTORY_BATCH_NOT_FOUND' });
      }
      if (err?.httpStatus === 409) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      console.error('Inventory batch release error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to release batch from quarantine' });
    }
  },
);

export default router;
