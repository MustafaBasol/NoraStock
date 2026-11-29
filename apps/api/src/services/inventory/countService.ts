// Ported from NoraMedi server/src/services/inventory/countService.ts @35fe2b53 — clinicId→siteId, CLINIC scope→SITE (+CATEGORY), audit via writeAuditLogInTx, outbox 'stock.movement.recorded' per adjustment.
/**
 * countService.ts — EPIC-05-INV-CYCLE-001 Physical Inventory Count &
 * Reconciliation.
 *
 * PRE-EXISTING STATE (verified on fresh origin/main before this task): the
 * schema already had InventoryCountSession/InventoryCountLine (US-05.5,
 * migration 20260823120000_add_epic05_inventory_procurement) and
 * `inventory.count` / `inventory.count.approve` already existed in
 * utils/inventoryPermissions.ts. NOTHING in server/src or src/ referenced
 * either model outside two generated metadata files
 * (tenantModelClassification.ts, tenantRelationGraph.ts) — there was no
 * route, service, or frontend surface. This file, routes/inventoryCount.ts
 * and the frontend surface under src/components/inventory are the first
 * runtime implementation.
 *
 * HARD INVARIANTS PRESERVED (see EPIC05_IMPLEMENTATION_CONTRACT.md and this
 * task's own evidence doc for the full contract):
 *   A. InventoryItem.currentStock stays the canonical site-wide total.
 *   B. InventoryLocation stays a physical dimension, never a second ledger.
 *   C. InventoryTransaction stays the canonical movement/value ledger — every
 *      approved non-zero variance posts exactly one row, type 'adjustment',
 *      absolute-target semantics: the final currentStock/batch.quantity IS
 *      the counted value, exactly like `POST /inventory/:id/transactions`
 *      (routes/inventory.ts) already means by an 'adjustment'. That route is
 *      NOT called or duplicated wholesale — it is QUANTITY-only (it throws
 *      TrackedItemGenericMovementError for LOT/SERIALIZED,
 *      routes/inventory.ts ~line 1206), so it has no equivalent at all for a
 *      batch-level count correction, and its positive-side write really is
 *      the one-line `currentStock: quantityInBaseUnit` this file's own
 *      compare-and-swap generalizes (item- or batch-scoped, guarded by the
 *      expected-baseline WHERE clause instead of a prior FOR UPDATE read).
 *      What IS reused verbatim, because it is the one actual SAFETY RULE
 *      (not just arithmetic) at stake on a decrease: the "unbacked" ceiling
 *      from custodyService.ts#readManualOutUnlabeledCapacityInTx — the same
 *      function the route's own negative-movement branch calls for its
 *      unlabeled portion. A count never selects specific labeled custody
 *      units to remove (there is no scan-a-unit-to-delete UX here — see §9),
 *      so it is only ever entitled to draw the decrease from that SAME
 *      unbacked remainder; it deliberately does not reimplement the route's
 *      labeled-selection/custody-event-writing machinery for a case
 *      (removing a SPECIFIC labeled parcel by count) that cannot arise here.
 *   D. Custody stays separate physical truth — this file never creates,
 *      mutates or infers an InventoryCustodyRecord; LOCATION-scope reads
 *      existing custody rows only, and (see §STALE-COUNT + §LOCATION SCOPE
 *      below) refuses to adjust custody-partitioned stock automatically.
 *   E/F/G/etc. — see the section comments below.
 *
 * COUNT SCOPE (§4/§7): SITE reconciles against the canonical site-wide
 * total (InventoryItem.currentStock for QUANTITY, InventoryBatch.quantity for
 * LOT/SERIALIZED) — no location filtering, no fabricated precision.
 * LOCATION restricts count entry to LOT/SERIALIZED batches whose current
 * custody sits in the session's InventoryLocation (via
 * InventoryCustodyRecord.physicalLocationId) — a QUANTITY-tracked item has NO
 * physical-location attribution at all in this schema (see that column's own
 * comment) and is refused in a LOCATION-scoped session
 * (COUNT_LOCATION_SCOPE_UNSUPPORTED_TRACKING_TYPE) rather than silently
 * counted against the site-wide total or assigned to a default location.
 *
 * EXPECTED-QUANTITY SNAPSHOT (§5): a line's expectedQuantity is captured ONCE,
 * on the first manual entry or scan of that (itemId, batchId) pair within the
 * session (lines are created LAZILY — a scope is never eagerly materialized
 * into one line per catalog item at session-open time), and is NEVER
 * recomputed afterward. A countedQuantity update never touches
 * InventoryItem.currentStock or InventoryBatch.quantity — those only change
 * at approval.
 *
 * STALE-COUNT POLICY (§6): approval never blindly trusts the snapshot. For
 * every line whose countedQuantity != expectedQuantity, approval performs a
 * single atomic compare-and-swap UPDATE ... WHERE <canonical column> =
 * <the line's own expectedQuantity> — not a SELECT-then-UPDATE, so there is no
 * read/write race window and no raw SQL / FOR UPDATE lock is needed (same
 * `updateMany` compare-and-swap idiom the pre-existing 'out' movement path in
 * routes/inventory.ts already uses for its own concurrency safety). If ANY
 * line's compare-and-swap affects zero rows, the canonical value moved after
 * the count baseline was taken — the whole approval throws
 * InventoryCountError('INVENTORY_COUNT_STALE', ...) naming every stale line,
 * which rolls back the ENTIRE `prisma.$transaction` (including every other
 * line's already-applied compare-and-swap and the session's own
 * submitted->approved transition) — so a legitimate movement recorded after
 * the count started is NEVER silently overwritten, and no partial adjustment
 * ever commits. The session stays `submitted`; the caller recounts the stale
 * lines and re-submits/re-approves.
 *
 * LOCATION-SCOPE APPROVAL — DOCUMENTED LIMITATION (§7/§12, spec's own
 * explicit escape valve: "implement the safe supported subset and document
 * the blocker rather than fabricating data"): a LOCATION-scoped session may
 * be opened, counted (manually or by scan) and submitted exactly like a
 * SITE-scoped one. But automatically reconciling a non-zero LOCATION-scope
 * variance would require mutating the SPECIFIC custody record(s) that make up
 * that location's share of a batch (custody rows can split a single lot
 * across several holders/locations) while keeping
 * batch.quantity/item.currentStock/custody all consistent — the same class of
 * multi-invariant custody mutation this task's non-goals (§19) reserve for a
 * dedicated transfer/reconciliation task, and getting it subtly wrong risks
 * violating the custody-chain invariants this epic must preserve. This file
 * therefore FAILS CLOSED: approveCountSession() refuses
 * (INVENTORY_COUNT_LOCATION_ADJUSTMENT_UNSUPPORTED) a LOCATION-scoped session
 * that carries ANY non-zero-variance line, before opening any transaction —
 * the session stays `submitted` for manual reconciliation via the existing
 * custody tools, or a follow-up SITE-scoped count. A LOCATION-scoped
 * session whose lines are ALL zero-variance (the common case — verifying
 * nothing moved) approves normally with zero writes to reconcile.
 *
 * NEGATIVE-VARIANCE / CUSTODY SAFETY (§12): a count finding LESS than
 * expected does not by itself license removing stock a custody record has
 * already claimed (a labeled parcel someone is holding, or a lot's
 * custody-backed portion). Before the compare-and-swap, a decreasing line is
 * bounded by the SAME "unbacked" ceiling the canonical manual-movement route
 * already enforces — readManualOutUnlabeledCapacityInTx() from
 * custodyService.ts, reused verbatim, not reimplemented. A decrease that
 * exceeds it throws INVENTORY_COUNT_CUSTODY_CONFLICT and commits nothing.
 * countedQuantity itself is rejected up front (isFiniteNonNegative) if
 * negative — a count can never assert less than zero physical units.
 *
 * IDEMPOTENCY (§16): approving an already-`approved` session is a read-only
 * no-op that returns the SAME summary the first approval produced,
 * reconstructed from InventoryCountLine.adjustmentTransactionId — never a
 * second InventoryTransaction. The race between two SIMULTANEOUS first
 * approvals is closed by a compare-and-swap on the session row itself
 * (`UPDATE ... WHERE status = 'submitted'`, inside the same transaction as
 * every line's adjustment) — Postgres's row lock during that UPDATE
 * serializes the two attempts under default READ COMMITTED, so the loser's
 * WHERE clause matches zero rows once it runs and it takes the idempotent
 * no-op path instead of a second write. See
 * inventoryCountReconciliationDb.test.ts's concurrent-double-approval case.
 */

import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../db.js';
import { writeAuditLogInTx } from '../../audit/auditLog.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import { resolveScan, type ScanMatch } from './scanResolver.js';
import { readManualOutUnlabeledCapacityInTx } from './custodyService.js';
import { assertQuantityPrecision, QuantityPrecisionInvalidError, type QuantityPrecisionSubject } from './quantityPrecision.js';
import { SCALE, subRound } from '../../lib/decimalMath.js';

export type CountScopeType = 'SITE' | 'LOCATION' | 'CATEGORY';
export type CountSessionStatus = 'open' | 'submitted' | 'approved' | 'cancelled';

export type CountServiceErrorCode =
  | 'INVENTORY_COUNT_SESSION_NOT_FOUND'
  | 'INVENTORY_COUNT_LOCATION_NOT_FOUND'
  | 'INVENTORY_COUNT_LOCATION_INACTIVE'
  | 'INVENTORY_COUNT_LOCATION_REQUIRED'
  | 'INVENTORY_COUNT_INVALID_SCOPE'
  | 'INVENTORY_COUNT_INVALID_STATE'
  | 'INVENTORY_COUNT_ITEM_NOT_FOUND'
  | 'INVENTORY_COUNT_BATCH_NOT_FOUND'
  | 'INVENTORY_COUNT_BATCH_REQUIRED'
  | 'INVENTORY_COUNT_BATCH_NOT_APPLICABLE'
  | 'INVENTORY_COUNT_CATEGORY_MISMATCH'
  | 'INVENTORY_COUNT_LOCATION_SCOPE_UNSUPPORTED_TRACKING_TYPE'
  | 'INVENTORY_COUNT_LOCATION_MISMATCH'
  | 'INVENTORY_COUNT_QUANTITY_INVALID'
  | 'INVENTORY_COUNT_QUANTITY_NEGATIVE'
  | 'INVENTORY_COUNT_SERIALIZED_QUANTITY_INVALID'
  | 'INVENTORY_COUNT_SCAN_UNRESOLVED'
  | 'INVENTORY_COUNT_REASON_REQUIRED'
  | 'INVENTORY_COUNT_STALE'
  | 'INVENTORY_COUNT_CUSTODY_CONFLICT'
  | 'INVENTORY_COUNT_LOCATION_ADJUSTMENT_UNSUPPORTED'
  | 'INVENTORY_QUANTITY_PRECISION_INVALID';

export class InventoryCountError extends Error {
  code: CountServiceErrorCode;
  statusCode: number;
  extra: Record<string, unknown>;
  constructor(code: CountServiceErrorCode, message: string, statusCode = 400, extra: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.extra = extra;
    this.name = 'InventoryCountError';
  }
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// ── Session CRUD ─────────────────────────────────────────────────────────────

export interface CreateCountSessionInput {
  siteId: string;
  startedById: string;
  scopeType: CountScopeType;
  locationId?: string | null;
  category?: string | null;
  notes?: string | null;
}

export async function createCountSession(input: CreateCountSessionInput) {
  const scopeType = input.scopeType;
  if (scopeType !== 'SITE' && scopeType !== 'LOCATION' && scopeType !== 'CATEGORY') {
    throw new InventoryCountError('INVENTORY_COUNT_INVALID_SCOPE', 'scopeType must be SITE, LOCATION or CATEGORY');
  }
  const category = input.category?.trim() || null;
  // NoraStock: CATEGORY scope = site-wide reconciliation restricted to one item category.
  if (scopeType === 'CATEGORY' && !category) {
    throw new InventoryCountError('INVENTORY_COUNT_INVALID_SCOPE', 'category is required for a CATEGORY-scoped count');
  }
  let locationId: string | null = null;
  if (scopeType === 'LOCATION') {
    locationId = input.locationId?.trim() || null;
    if (!locationId) {
      throw new InventoryCountError('INVENTORY_COUNT_LOCATION_REQUIRED', 'locationId is required for a LOCATION-scoped count');
    }
    const location = await prisma.inventoryLocation.findFirst({ where: { id: locationId, siteId: input.siteId } });
    if (!location) {
      throw new InventoryCountError('INVENTORY_COUNT_LOCATION_NOT_FOUND', 'Location not found', 404);
    }
    if (!location.isActive) {
      throw new InventoryCountError('INVENTORY_COUNT_LOCATION_INACTIVE', 'Cannot start a count against an inactive location', 409);
    }
  }

  return prisma.inventoryCountSession.create({
    data: {
      siteId: input.siteId,
      startedById: input.startedById,
      scopeType,
      locationId,
      category,
      notes: input.notes?.trim() || null,
      status: 'open',
    },
  });
}

export async function listCountSessions(siteId: string, filters: { status?: string } = {}) {
  const sessions = await prisma.inventoryCountSession.findMany({
    where: { siteId, ...(filters.status ? { status: filters.status } : {}) },
    include: {
      // NoraStock's User has a single `name` column (NoraMedi: firstName/lastName).
      startedBy: { select: { id: true, name: true } },
      approvedBy: { select: { id: true, name: true } },
      location: { select: { id: true, name: true } },
      _count: { select: { lines: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });

  // Variance summary per session — cheap aggregate, not a second N+1 query
  // per session: one groupBy per listed session id.
  const sessionIds = sessions.map((s) => s.id);
  const lines = sessionIds.length
    ? await prisma.inventoryCountLine.findMany({
        where: { sessionId: { in: sessionIds } },
        select: { sessionId: true, expectedQuantity: true, countedQuantity: true },
      })
    : [];
  const varianceBySession = new Map<string, { variantLines: number; totalLines: number }>();
  for (const line of lines) {
    const bucket = varianceBySession.get(line.sessionId) ?? { variantLines: 0, totalLines: 0 };
    bucket.totalLines += 1;
    if (line.countedQuantity !== line.expectedQuantity) bucket.variantLines += 1;
    varianceBySession.set(line.sessionId, bucket);
  }

  return sessions.map((s) => ({
    ...s,
    varianceSummary: varianceBySession.get(s.id) ?? { variantLines: 0, totalLines: 0 },
  }));
}

export async function getCountSessionDetail(siteId: string, sessionId: string) {
  const session = await prisma.inventoryCountSession.findFirst({
    where: { id: sessionId, siteId },
    include: {
      startedBy: { select: { id: true, name: true } },
      approvedBy: { select: { id: true, name: true } },
      location: { select: { id: true, name: true } },
      lines: {
        orderBy: { createdAt: 'asc' },
        include: {
          item: { select: { id: true, name: true, category: true, trackingType: true, unit: true } },
          batch: { select: { id: true, lotNo: true, serialNo: true, expiryDate: true } },
        },
      },
    },
  });
  if (!session) throw new InventoryCountError('INVENTORY_COUNT_SESSION_NOT_FOUND', 'Count session not found', 404);
  return session;
}

async function loadOpenSession(siteId: string, sessionId: string) {
  const session = await prisma.inventoryCountSession.findFirst({ where: { id: sessionId, siteId } });
  if (!session) throw new InventoryCountError('INVENTORY_COUNT_SESSION_NOT_FOUND', 'Count session not found', 404);
  if (session.status !== 'open') {
    throw new InventoryCountError(
      'INVENTORY_COUNT_INVALID_STATE',
      `Count session is '${session.status}'; lines can only be entered while it is 'open'`,
      409,
    );
  }
  return session;
}

// ── Target resolution (shared by manual entry and scan entry) ──────────────

interface ResolvedCountTarget {
  itemId: string;
  batchId: string | null;
  trackingType: string;
  /** The canonical value this line would snapshot AS OF NOW, if this is a new line. */
  expectedQuantity: number;
  /**
   * EPIC-05-LOT-MOVEMENT-UX-001-R2 (controller review round 1, §2) — the
   * item's unit/consumptionUnit, carried through so upsertCountLine can
   * validate countedQuantity with the SAME canonical resolver
   * routes/inventory.ts and routes/inventoryBatches.ts already enforce on
   * every other quantity-mutation route. A physical count is a quantity
   * mutation exactly like those — nothing about "count" makes 2.03 pieces
   * any less nonsensical than a stock-out of 2.03 pieces.
   */
  quantityPrecisionSubject: QuantityPrecisionSubject;
}

async function resolveCountTarget(
  session: { siteId: string; scopeType: string; locationId: string | null; category: string | null },
  target: { itemId: string; batchId?: string | null },
): Promise<ResolvedCountTarget> {
  const item = await prisma.inventoryItem.findFirst({
    where: { id: target.itemId, siteId: session.siteId },
    include: { consumptionUnit: true },
  });
  if (!item) throw new InventoryCountError('INVENTORY_COUNT_ITEM_NOT_FOUND', 'Item not found', 404);
  const quantityPrecisionSubject: QuantityPrecisionSubject = { unit: item.unit, consumptionUnit: item.consumptionUnit };
  if (session.category && item.category !== session.category) {
    throw new InventoryCountError(
      'INVENTORY_COUNT_CATEGORY_MISMATCH',
      `This item's category ('${item.category}') is outside this count session's category filter ('${session.category}')`,
    );
  }

  if (item.trackingType === 'QUANTITY') {
    if (target.batchId) {
      throw new InventoryCountError('INVENTORY_COUNT_BATCH_NOT_APPLICABLE', 'A QUANTITY-tracked item has no lot/serial batch');
    }
    if (session.scopeType === 'LOCATION') {
      throw new InventoryCountError(
        'INVENTORY_COUNT_LOCATION_SCOPE_UNSUPPORTED_TRACKING_TYPE',
        'QUANTITY-tracked items have no physical-location attribution and cannot be counted in a LOCATION-scoped session',
      );
    }
    return { itemId: item.id, batchId: null, trackingType: 'QUANTITY', expectedQuantity: item.currentStock, quantityPrecisionSubject };
  }

  // LOT / SERIALIZED — a canonical InventoryBatch is required.
  if (!target.batchId) {
    throw new InventoryCountError('INVENTORY_COUNT_BATCH_REQUIRED', 'A LOT/SERIALIZED item requires a batchId identifying the exact lot/serial');
  }
  const batch = await prisma.inventoryBatch.findFirst({ where: { id: target.batchId, siteId: session.siteId, itemId: item.id } });
  if (!batch) throw new InventoryCountError('INVENTORY_COUNT_BATCH_NOT_FOUND', 'Batch not found for this item', 404);

  if (session.scopeType !== 'LOCATION') {
    return { itemId: item.id, batchId: batch.id, trackingType: item.trackingType, expectedQuantity: batch.quantity, quantityPrecisionSubject };
  }

  // LOCATION scope — only the quantity of THIS batch actually attributed
  // (InventoryCustodyRecord.physicalLocationId) to the session's location,
  // currently sitting in WAREHOUSE custody, counts. Never fabricated from the
  // batch total, and unattributed (physicalLocationId = null) custody rows
  // are excluded, not silently folded into any location.
  const attributed = await prisma.inventoryCustodyRecord.aggregate({
    where: { siteId: session.siteId, batchId: batch.id, location: 'WAREHOUSE', isActive: true, physicalLocationId: session.locationId },
    _sum: { quantity: true },
  });
  const attributedQuantity = attributed._sum.quantity ?? 0;
  if (attributedQuantity <= 0) {
    const anyCustody = await prisma.inventoryCustodyRecord.findFirst({
      where: { siteId: session.siteId, batchId: batch.id, location: 'WAREHOUSE', isActive: true },
      select: { id: true },
    });
    throw new InventoryCountError(
      'INVENTORY_COUNT_LOCATION_MISMATCH',
      anyCustody
        ? 'This lot/serial has no quantity attributed to this location (it may be unattributed or held elsewhere) — counting it here would fabricate location precision the system does not have'
        : 'This lot/serial has no active warehouse custody at all',
      409,
    );
  }
  return { itemId: item.id, batchId: batch.id, trackingType: item.trackingType, expectedQuantity: attributedQuantity, quantityPrecisionSubject };
}

// ── Eligible batch/serial picker (F3-EPIC05-PROD-REMEDIATION-BATCH-001,
// Finding 1) ─────────────────────────────────────────────────────────────────
//
// Production found the manual-entry batchId field was a raw text input — the
// operator had no way to discover the canonical InventoryBatch id
// resolveCountTarget() above already requires. This is the read side of that
// same contract, never a second eligibility rule:
//   SITE scope   — every batch for the item, ANY status. A count's whole
//     point is verifying physical reality against the canonical total, which
//     includes a quarantined/recalled/expired lot; resolveCountTarget()
//     itself places no status filter on a SITE-scoped target, so the picker
//     must not invent one either (a stricter list here would silently hide a
//     batch the write path would have accepted).
//   LOCATION scope — only batches with a positive quantity actually
//     attributed (InventoryCustodyRecord.physicalLocationId) to the session's
//     location, exactly mirroring resolveCountTarget()'s own LOCATION branch
//     — offering a batch here that resolveCountTarget would then refuse with
//     INVENTORY_COUNT_LOCATION_MISMATCH would be a picker that lies.
export interface EligibleCountBatch {
  batchId: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
  status: string;
  /** SITE scope: the batch's own total quantity. LOCATION scope: only the
   * quantity attributed to this session's location (never the batch total —
   * see the file header on fabricated location precision). */
  quantity: number;
}

export interface EligibleCountBatchesResult {
  trackingType: string;
  batches: EligibleCountBatch[];
}

export async function listEligibleCountBatches(args: {
  siteId: string;
  sessionId: string;
  itemId: string;
}): Promise<EligibleCountBatchesResult> {
  const session = await loadOpenSession(args.siteId, args.sessionId);
  const item = await prisma.inventoryItem.findFirst({
    where: { id: args.itemId, siteId: args.siteId },
    select: { id: true, trackingType: true, category: true },
  });
  if (!item) throw new InventoryCountError('INVENTORY_COUNT_ITEM_NOT_FOUND', 'Item not found', 404);
  if (session.category && item.category !== session.category) {
    throw new InventoryCountError(
      'INVENTORY_COUNT_CATEGORY_MISMATCH',
      `This item's category ('${item.category}') is outside this count session's category filter ('${session.category}')`,
    );
  }
  if (item.trackingType === 'QUANTITY') {
    return { trackingType: 'QUANTITY', batches: [] };
  }

  const batchRows = await prisma.inventoryBatch.findMany({
    where: { siteId: args.siteId, itemId: item.id },
    orderBy: [{ expiryDate: 'asc' }, { receivedAt: 'asc' }],
    select: { id: true, lotNo: true, serialNo: true, expiryDate: true, status: true, quantity: true },
  });

  if (session.scopeType !== 'LOCATION') {
    return {
      trackingType: item.trackingType,
      batches: batchRows.map((b) => ({
        batchId: b.id,
        lotNo: b.lotNo,
        serialNo: b.serialNo,
        expiryDate: b.expiryDate,
        status: b.status,
        quantity: b.quantity,
      })),
    };
  }

  // LOCATION scope — same attribution query as resolveCountTarget's own
  // LOCATION branch, grouped by batch instead of narrowed to one.
  const attributed = await prisma.inventoryCustodyRecord.groupBy({
    by: ['batchId'],
    where: {
      siteId: args.siteId,
      itemId: item.id,
      location: 'WAREHOUSE',
      isActive: true,
      physicalLocationId: session.locationId,
      batchId: { not: null },
    },
    _sum: { quantity: true },
  });
  const attributedByBatch = new Map<string, number>();
  for (const row of attributed) {
    if (row.batchId) attributedByBatch.set(row.batchId, row._sum.quantity ?? 0);
  }

  const batches: EligibleCountBatch[] = [];
  for (const b of batchRows) {
    const attributedQuantity = attributedByBatch.get(b.id) ?? 0;
    if (attributedQuantity <= 0) continue;
    batches.push({
      batchId: b.id,
      lotNo: b.lotNo,
      serialNo: b.serialNo,
      expiryDate: b.expiryDate,
      status: b.status,
      quantity: attributedQuantity,
    });
  }
  return { trackingType: item.trackingType, batches };
}

// ── Manual entry ─────────────────────────────────────────────────────────────

export interface UpsertCountLineInput {
  siteId: string;
  sessionId: string;
  itemId: string;
  batchId?: string | null;
  countedQuantity: number;
  note?: string | null;
}

export async function upsertCountLine(input: UpsertCountLineInput) {
  if (!isFiniteNonNegative(input.countedQuantity)) {
    throw new InventoryCountError('INVENTORY_COUNT_QUANTITY_NEGATIVE', 'countedQuantity must be a non-negative number');
  }
  const session = await loadOpenSession(input.siteId, input.sessionId);
  const resolved = await resolveCountTarget(session, { itemId: input.itemId, batchId: input.batchId ?? null });

  // SERIALIZED — exact-unit identity (batchService.ts: "quantity must be
  // exactly 1"; a consumed/missing unit is 0, never anything else — see
  // that invariant's own doc comment). A manual count against one serialized
  // batch can therefore only assert "present" (1) or "missing" (0); 2, 3, ...
  // would silently invent duplicate physical units of a single serial
  // identity that this schema can never actually hold.
  if (resolved.trackingType === 'SERIALIZED' && input.countedQuantity !== 0 && input.countedQuantity !== 1) {
    throw new InventoryCountError(
      'INVENTORY_COUNT_SERIALIZED_QUANTITY_INVALID',
      'A SERIALIZED batch represents exactly one physical unit; countedQuantity must be 0 (missing) or 1 (present)',
    );
  }

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (controller review round 1, §2) — a
  // physical count is a quantity mutation exactly like a stock-out or a LOT
  // receipt: an integer-only unit (e.g. Adet) must not accept 2.03 here
  // either. Authoritative at entry time (this function), and mirrored again
  // at approval time below — the same defense-in-depth already applied to
  // the SERIALIZED check just above. A no-op for SERIALIZED, whose 0/1 rule
  // above already forces an integer. Re-thrown as InventoryCountError so
  // the route's single error handler covers it like every other count error.
  try {
    assertQuantityPrecision(input.countedQuantity, resolved.quantityPrecisionSubject);
  } catch (err) {
    if (err instanceof QuantityPrecisionInvalidError) {
      throw new InventoryCountError(err.code, err.message, 400, { itemId: resolved.itemId, batchId: resolved.batchId });
    }
    throw err;
  }

  const existing = await prisma.inventoryCountLine.findFirst({
    where: { sessionId: session.id, itemId: resolved.itemId, batchId: resolved.batchId },
  });

  if (existing) {
    return prisma.inventoryCountLine.update({
      where: { id: existing.id },
      data: { countedQuantity: input.countedQuantity, note: input.note?.trim() || null },
    });
  }

  return prisma.inventoryCountLine.create({
    data: {
      siteId: session.siteId,
      sessionId: session.id,
      itemId: resolved.itemId,
      batchId: resolved.batchId,
      expectedQuantity: resolved.expectedQuantity,
      countedQuantity: input.countedQuantity,
      note: input.note?.trim() || null,
    },
  });
}

// ── Scan entry (§9) — reuses the canonical scanResolver, never a second parser ──

export interface ScanCountInput {
  siteId: string;
  sessionId: string;
  code: string;
}

export async function applyScanToSession(input: ScanCountInput): Promise<{ line: unknown; match: ScanMatch }> {
  const session = await loadOpenSession(input.siteId, input.sessionId);
  const match = await resolveScan(input.siteId, input.code);

  let itemId: string;
  let batchId: string | null;
  switch (match.kind) {
    case 'item_barcode':
      itemId = match.itemId;
      batchId = null;
      break;
    case 'batch_barcode':
    case 'batch_serial':
      itemId = match.itemId;
      batchId = match.batchId;
      break;
    case 'custody_qr':
      if (!match.batchId) {
        // A custody QR with no batch identity carries no exact relational
        // identity this line model can key on — fail closed rather than
        // guessing (§8/§9: unknown/insufficiently-identified fails closed).
        throw new InventoryCountError('INVENTORY_COUNT_SCAN_UNRESOLVED', 'Scanned parcel has no lot/serial identity to count against', 422);
      }
      itemId = match.itemId;
      batchId = match.batchId;
      break;
    case 'ambiguous_serial':
      // Post-rebase (controller review round 1 §6): main added this
      // ScanMatch kind (EPIC-05-INV-CUSTODY-UX-RBAC-001 §H) — a serial is
      // unique only WITHIN one item, so a bare serial with no other
      // identifying context can match batches on more than one item. A
      // count can only ever key one line to one exact (itemId, batchId), so
      // resolving to an arbitrary candidate would risk counting the WRONG
      // product's batch. Fail closed exactly like an unresolved scan — never
      // guess between the candidates.
      throw new InventoryCountError(
        'INVENTORY_COUNT_SCAN_UNRESOLVED',
        'This serial number matches more than one product; scan a code with more identifying context (e.g. the product barcode) or enter the count manually',
        422,
        { serialNo: match.serialNo, candidateItemIds: match.candidates.map((c) => c.itemId) },
      );
    case 'gs1_unmapped':
    case 'hibc_unmapped':
    case 'not_found':
    default:
      throw new InventoryCountError('INVENTORY_COUNT_SCAN_UNRESOLVED', 'Scanned code did not resolve to a known item/lot/serial in this site', 422);
  }

  const resolved = await resolveCountTarget(session, { itemId, batchId });

  // SERIALIZED: exact unit identity — a duplicate scan of the SAME serial's
  // batch is idempotent (stays at 1), never double-counted. LOT/QUANTITY:
  // each scan event represents one more physical unit found, so it
  // increments (§9 "repeated QUANTITY scans may increment").
  const isSerialized = resolved.trackingType === 'SERIALIZED';

  const line = await upsertScanCountLine({
    siteId: session.siteId,
    sessionId: session.id,
    itemId: resolved.itemId,
    batchId: resolved.batchId,
    expectedQuantity: resolved.expectedQuantity,
    isSerialized,
  });
  return { line, match };
}

/**
 * Concurrency-safe scan increment/create — see EPIC-05-INV-CYCLE-001
 * controller review round 1 §4. The original implementation read
 * `existing.countedQuantity`, added 1 in JS, and wrote the literal back: two
 * concurrent scans of the SAME target both read the same baseline and both
 * write baseline+1, silently losing one increment (a classic lost-update
 * race — no DB error, just a wrong count).
 *
 * Fixed two ways, both reused from this same module's sibling
 * locationService.ts#ensureDefaultLocationInTx precedent for the identical
 * "concurrent create on a partial/unique index" shape:
 *
 *   1. An EXISTING line is updated via Prisma's `{ increment: 1 }`, which
 *      Postgres compiles to an atomic `SET "countedQuantity" =
 *      "countedQuantity" + 1 WHERE id = ...` — concurrent UPDATEs to the SAME
 *      row are serialized by the row lock, so N concurrent increments can
 *      never lose one. SERIALIZED sets the value to 1 unconditionally
 *      instead (idempotent by identity, never additive).
 *   2. Two scans of a target with NO existing line race to CREATE one — the
 *      loser hits the (sessionId, itemId, batchId) unique index (or the
 *      partial null-batchId index for QUANTITY items — see
 *      InventoryCountLine's own schema comment), caught as Prisma P2002
 *      rather than left to leak as a raw 500. The loser's own scan is a real
 *      physical event too, so it does not just discard itself on conflict —
 *      it re-reads the winner's row and applies the SAME atomic
 *      increment/set from (1) to it, so N concurrent first-scans of a brand
 *      new target still land on exactly N (or exactly 1, for SERIALIZED).
 */
async function upsertScanCountLine(input: {
  siteId: string;
  sessionId: string;
  itemId: string;
  batchId: string | null;
  expectedQuantity: number;
  isSerialized: boolean;
}) {
  const applyScanTo = (lineId: string) =>
    prisma.inventoryCountLine.update({
      where: { id: lineId },
      data: input.isSerialized ? { countedQuantity: 1 } : { countedQuantity: { increment: 1 } },
    });

  const existing = await prisma.inventoryCountLine.findFirst({
    where: { sessionId: input.sessionId, itemId: input.itemId, batchId: input.batchId },
  });
  if (existing) return applyScanTo(existing.id);

  try {
    return await prisma.inventoryCountLine.create({
      data: {
        siteId: input.siteId,
        sessionId: input.sessionId,
        itemId: input.itemId,
        batchId: input.batchId,
        expectedQuantity: input.expectedQuantity,
        countedQuantity: 1,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const raced = await prisma.inventoryCountLine.findFirst({
        where: { sessionId: input.sessionId, itemId: input.itemId, batchId: input.batchId },
      });
      if (raced) return applyScanTo(raced.id);
    }
    throw err;
  }
}

// ── Submit ────────────────────────────────────────────────────────────────

export async function submitCountSession(siteId: string, sessionId: string, reconciliationReason?: string | null) {
  const session = await loadOpenSession(siteId, sessionId);
  const lines = await prisma.inventoryCountLine.findMany({ where: { sessionId: session.id } });
  const hasVariance = lines.some((l) => l.countedQuantity !== l.expectedQuantity);
  const reason = reconciliationReason?.trim() || session.reconciliationReason || null;
  if (hasVariance && !reason) {
    throw new InventoryCountError('INVENTORY_COUNT_REASON_REQUIRED', 'A reconciliation reason is required before submitting a count with a non-zero variance');
  }

  const updated = await prisma.inventoryCountSession.updateMany({
    where: { id: session.id, siteId, status: 'open' },
    data: { status: 'submitted', submittedAt: new Date(), reconciliationReason: hasVariance ? reason : session.reconciliationReason },
  });
  if (updated.count === 0) {
    throw new InventoryCountError('INVENTORY_COUNT_INVALID_STATE', 'Count session is no longer open', 409);
  }
  return prisma.inventoryCountSession.findFirstOrThrow({ where: { id: session.id } });
}

// ── Cancel ────────────────────────────────────────────────────────────────

export async function cancelCountSession(siteId: string, sessionId: string) {
  const session = await prisma.inventoryCountSession.findFirst({ where: { id: sessionId, siteId } });
  if (!session) throw new InventoryCountError('INVENTORY_COUNT_SESSION_NOT_FOUND', 'Count session not found', 404);
  if (session.status !== 'open' && session.status !== 'submitted') {
    throw new InventoryCountError('INVENTORY_COUNT_INVALID_STATE', `Cannot cancel a count session that is already '${session.status}'`, 409);
  }
  const updated = await prisma.inventoryCountSession.updateMany({
    where: { id: session.id, siteId, status: session.status },
    data: { status: 'cancelled' },
  });
  if (updated.count === 0) {
    throw new InventoryCountError('INVENTORY_COUNT_INVALID_STATE', 'Count session state changed concurrently; reload and retry', 409);
  }
  return prisma.inventoryCountSession.findFirstOrThrow({ where: { id: session.id } });
}

// ── Approve (§6/§10/§11/§12/§16) ────────────────────────────────────────────

export interface ApprovedLineResult {
  lineId: string;
  itemId: string;
  batchId: string | null;
  expectedQuantity: number;
  countedQuantity: number;
  variance: number;
  transactionId: string | null;
}

export interface ApprovalResult {
  session: { id: string; status: string; approvedAt: Date | null; approvedById: string | null };
  lines: ApprovedLineResult[];
  idempotent: boolean;
}

function lineToResult(line: {
  id: string;
  itemId: string;
  batchId: string | null;
  expectedQuantity: number;
  countedQuantity: number;
  adjustmentTransactionId: string | null;
}): ApprovedLineResult {
  return {
    lineId: line.id,
    itemId: line.itemId,
    batchId: line.batchId,
    expectedQuantity: line.expectedQuantity,
    countedQuantity: line.countedQuantity,
    variance: subRound(line.countedQuantity, line.expectedQuantity, SCALE.quantity),
    transactionId: line.adjustmentTransactionId,
  };
}

export async function approveCountSession(siteId: string, sessionId: string, actorUserId: string, reconciliationReason?: string | null): Promise<ApprovalResult> {
  const preCheck = await prisma.inventoryCountSession.findFirst({
    where: { id: sessionId, siteId },
    include: { lines: true },
  });
  if (!preCheck) throw new InventoryCountError('INVENTORY_COUNT_SESSION_NOT_FOUND', 'Count session not found', 404);

  if (preCheck.status === 'approved') {
    // Idempotent replay — no write, same evidence as the first approval.
    return {
      session: { id: preCheck.id, status: preCheck.status, approvedAt: preCheck.approvedAt, approvedById: preCheck.approvedById },
      lines: preCheck.lines.map(lineToResult),
      idempotent: true,
    };
  }
  if (preCheck.status !== 'submitted') {
    throw new InventoryCountError('INVENTORY_COUNT_INVALID_STATE', `Count session is '${preCheck.status}'; only a 'submitted' session can be approved`, 409);
  }

  const variantLines = preCheck.lines.filter((l) => l.countedQuantity !== l.expectedQuantity);
  const reason = reconciliationReason?.trim() || preCheck.reconciliationReason || null;
  if (variantLines.length > 0 && !reason) {
    throw new InventoryCountError('INVENTORY_COUNT_REASON_REQUIRED', 'A reconciliation reason is required to approve a count with a non-zero variance');
  }
  if (preCheck.scopeType === 'LOCATION' && variantLines.length > 0) {
    throw new InventoryCountError(
      'INVENTORY_COUNT_LOCATION_ADJUSTMENT_UNSUPPORTED',
      'Automatic stock reconciliation for a LOCATION-scoped count is not supported when a variance exists (documented limitation — ' +
        'reconcile via the existing custody tools, or run a SITE-scoped count). Zero-variance LOCATION counts approve normally.',
      409,
    );
  }

  const staleLineIds: string[] = [];
  const finalLines: ApprovedLineResult[] = [];

  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.inventoryCountSession.updateMany({
      where: { id: preCheck.id, siteId, status: 'submitted' },
      data: { status: 'approved', approvedAt: new Date(), approvedById: actorUserId, reconciliationReason: reason },
    });
    if (claimed.count === 0) {
      // Lost the race to a concurrent approval (or a concurrent cancel).
      // Re-read and decide: approved -> idempotent replay; anything else ->
      // a genuine conflict for the caller to retry against fresh state.
      const current = await tx.inventoryCountSession.findUniqueOrThrow({ where: { id: preCheck.id }, include: { lines: true } });
      if (current.status === 'approved') {
        return {
          session: { id: current.id, status: current.status, approvedAt: current.approvedAt, approvedById: current.approvedById },
          lines: current.lines.map(lineToResult),
          idempotent: true,
        } satisfies ApprovalResult;
      }
      throw new InventoryCountError('INVENTORY_COUNT_INVALID_STATE', `Count session concurrently changed to '${current.status}'`, 409);
    }

    for (const line of preCheck.lines) {
      const variance = subRound(line.countedQuantity, line.expectedQuantity, SCALE.quantity);
      if (variance === 0) {
        finalLines.push(lineToResult(line));
        continue;
      }

      // Single per-line item+unit read, reused below by the SERIALIZED
      // guard, the quantity-precision guard, and (on a decrease) the
      // custody-capacity check — one row lock instead of re-fetching it
      // for each check separately.
      const lineItem = await tx.inventoryItem.findUniqueOrThrow({
        where: { id: line.itemId },
        select: { trackingType: true, currentStock: true, unit: true, consumptionUnit: true },
      });

      // Defense-in-depth mirror of the upsertCountLine guard above: approval
      // itself must never be able to set a SERIALIZED batch's quantity
      // outside {0,1}, even if a line somehow reached 'submitted' with a
      // different value (upsertCountLine is the only entry point today, but
      // this invariant must hold independently of that being true forever).
      if (line.batchId && lineItem.trackingType === 'SERIALIZED' && line.countedQuantity !== 0 && line.countedQuantity !== 1) {
        throw new InventoryCountError(
          'INVENTORY_COUNT_SERIALIZED_QUANTITY_INVALID',
          'A SERIALIZED batch represents exactly one physical unit; approval refuses a countedQuantity outside {0,1}',
          409,
          { lineId: line.id, itemId: line.itemId, batchId: line.batchId },
        );
      }

      // EPIC-05-LOT-MOVEMENT-UX-001-R2 (controller review round 1, §2) —
      // same defense-in-depth as the SERIALIZED guard above, for the
      // canonical quantity-precision rule this task's own upsertCountLine
      // enforces at entry: approval must never persist a fractional
      // quantity for an integer-only unit, even if a line somehow reached
      // 'submitted' carrying one.
      try {
        assertQuantityPrecision(line.countedQuantity, lineItem);
      } catch (err) {
        if (err instanceof QuantityPrecisionInvalidError) {
          throw new InventoryCountError(err.code, err.message, 409, { lineId: line.id, itemId: line.itemId, batchId: line.batchId });
        }
        throw err;
      }

      // §12/§2.D — a physical count finding LESS than expected does not by
      // itself license removing stock that is already claimed by an active
      // custody record (a labeled parcel someone is holding, or a lot's
      // custody-backed portion): that would silently cannibalize a physical
      // reality this count never observed. Bound the removable amount by the
      // SAME "unbacked" ceiling the canonical manual-movement route already
      // enforces (readManualOutUnlabeledCapacityInTx — reused, not
      // reimplemented) BEFORE the compare-and-swap below. A decrease that
      // exceeds it fails the whole approval closed with
      // INVENTORY_COUNT_CUSTODY_CONFLICT rather than adjusting anyway.
      if (variance < 0) {
        // lineItem was freshly read above (never the line's own baseline) —
        // this is a live capacity check, not the stale-count comparison
        // below, so it must not be fooled by a QUANTITY item's stale
        // expectedQuantity snapshot.
        const capacity = await readManualOutUnlabeledCapacityInTx(tx, {
          siteId,
          itemId: line.itemId,
          currentStock: lineItem.currentStock,
          trackingType: line.batchId ? lineItem.trackingType : 'QUANTITY',
          batchId: line.batchId,
        });
        if (capacity.unbacked < -variance) {
          throw new InventoryCountError(
            'INVENTORY_COUNT_CUSTODY_CONFLICT',
            'This count would remove more stock than is unclaimed by any active custody record; resolve custody before approving',
            409,
            { lineId: line.id, itemId: line.itemId, batchId: line.batchId, unbacked: capacity.unbacked, requested: -variance },
          );
        }
      }

      if (line.batchId) {
        const cas = await tx.inventoryBatch.updateMany({
          where: { id: line.batchId, siteId, quantity: line.expectedQuantity },
          data: { quantity: line.countedQuantity },
        });
        if (cas.count === 0) {
          staleLineIds.push(line.id);
          continue;
        }
      } else {
        const cas = await tx.inventoryItem.updateMany({
          where: { id: line.itemId, siteId, currentStock: line.expectedQuantity },
          data: { currentStock: line.countedQuantity },
        });
        if (cas.count === 0) {
          staleLineIds.push(line.id);
          continue;
        }
      }
      // Defer transaction-row creation until every line's CAS is proven —
      // see loop below.
      finalLines.push({ ...lineToResult(line), transactionId: 'PENDING' });
    }

    if (staleLineIds.length > 0) {
      throw new InventoryCountError(
        'INVENTORY_COUNT_STALE',
        'Canonical stock moved after this count was taken; recount the affected line(s) and resubmit',
        409,
        { staleLineIds },
      );
    }

    // All CAS writes proven safe — now post the canonical adjustment
    // evidence for every non-zero-variance line, same transaction.
    const approvalSite = await tx.site.findUniqueOrThrow({ where: { id: siteId }, select: { organizationId: true } });
    for (let i = 0; i < finalLines.length; i++) {
      const pending = finalLines[i];
      if (pending.transactionId !== 'PENDING') continue;
      const line = preCheck.lines.find((l) => l.id === pending.lineId)!;

      const transactionId = randomUUID();
      const created = await tx.inventoryTransaction.create({
        data: {
          id: transactionId,
          siteId,
          itemId: line.itemId,
          batchId: line.batchId,
          type: 'adjustment',
          quantity: line.countedQuantity,
          reason: 'inventory_count',
          performedById: actorUserId,
          notes: `Physical count adjustment — session ${preCheck.id}, line ${line.id} (expected ${line.expectedQuantity}, counted ${line.countedQuantity})`,
          referenceType: 'COUNT_SESSION',
          referenceId: preCheck.id,
        },
      });
      await tx.inventoryCountLine.update({ where: { id: line.id }, data: { adjustmentTransactionId: created.id } });
      await enqueueOutboxEvent(tx, {
        organizationId: approvalSite.organizationId,
        siteId,
        eventType: 'stock.movement.recorded',
        aggregateType: 'InventoryTransaction',
        aggregateId: created.id,
        payload: { movementId: created.id, itemId: line.itemId, type: 'adjustment', quantity: line.countedQuantity },
      });

      if (line.batchId) {
        // Batch quantity was already set absolutely above; keep the
        // site-wide total in sync by the SAME delta (mirrors the
        // receipt-route convention of batch + item moving together).
        await tx.inventoryItem.update({ where: { id: line.itemId }, data: { currentStock: { increment: pending.variance } } });
      }

      finalLines[i] = { ...pending, transactionId: created.id };
    }

    await writeAuditLogInTx(tx, {
      organizationId: approvalSite.organizationId,
      siteId,
      actorUserId,
      action: 'inventory_count_approved',
      entityType: 'inventory_count_session',
      entityId: preCheck.id,
      metadata: {
        description: `Physical count session approved: ${finalLines.filter((l) => l.variance !== 0).length} of ${finalLines.length} line(s) reconciled`,
        sessionId: preCheck.id,
        scopeType: preCheck.scopeType,
        locationId: preCheck.locationId,
        reconciliationReason: reason,
        lines: finalLines as unknown as Prisma.InputJsonValue,
      },
    });

    const updatedSession = await tx.inventoryCountSession.findUniqueOrThrow({ where: { id: preCheck.id } });
    return {
      session: { id: updatedSession.id, status: updatedSession.status, approvedAt: updatedSession.approvedAt, approvedById: updatedSession.approvedById },
      lines: finalLines,
      idempotent: false,
    } satisfies ApprovalResult;
  });

  return result;
}
