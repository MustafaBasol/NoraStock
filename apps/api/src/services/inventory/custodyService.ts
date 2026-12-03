// Ported from NoraMedi server/src/services/inventory/custodyService.ts @35fe2b53 — clinicId→siteId; membership-based custodian check; opaque subjectRef/external* linkage replaces clinical-reference validation; outbox events (stock.movement.recorded, custody.consumed); audit/notification adapters; in-lock replay for assign-from-stock.
/**
 * custodyService.ts — US-05.5 QR custody chain, DB layer.
 *
 * Every write goes through prisma.$transaction. For every state change the
 * transaction:
 *   1. Takes `SELECT id FROM "InventoryCustodyRecord" WHERE id = $1 AND
 *      "siteId" = $2 FOR UPDATE` BEFORE reading the row's current
 *      location/custodian. This is the DB-side half of "the same serialized
 *      unit cannot be assigned to two users simultaneously": the pure state
 *      machine (custodyStateMachine.ts) only decides whether a transition
 *      *would* be legal given a snapshot — it cannot stop two concurrent
 *      callers from both reading the same pre-transition snapshot and both
 *      deciding "yes, I may take custody". Taking the row lock first forces
 *      the second caller to wait for the first transaction to commit, then
 *      re-read the now-current (already-moved) row, so its own
 *      evaluateTransition() call sees the real state and is correctly
 *      rejected (e.g. NOT_HOLDER, or CUSTODIAN already set).
 *   2. Evaluates evaluateTransition() against that freshly locked row, never
 *      a snapshot read before the lock.
 *   3. Writes the InventoryCustodyEvent row and updates the
 *      InventoryCustodyRecord projection in the same transaction.
 *   4. On CONSUME, also decrements InventoryItem.currentStock and (when the
 *      parcel is batch-tracked) InventoryBatch.quantity, and writes the
 *      InventoryTransaction that explains it — invariant #1: stock never
 *      moves without its explaining row.
 *   5. On any isOverride event, writes an AuditLog row via
 *      writeAuditLogInTx in the SAME transaction — EVERY isOverride event
 *      gets its own AuditLog row keyed to its own custody record; a partial
 *      split (applyMovementOrSplit) can write two isOverride events (source
 *      + destination) in one call, and correspondingly writes two AuditLog
 *      rows, never just one for the pair.
 *
 * Multi-parcel calls (transferCustody, handoverToPractitioner,
 * acceptHandover, returnCustody, consumeCustody, markLost, markDamaged,
 * markExpired, approveLossReport) all accept an array of custody record ids
 * and process them as a SEQUENCE of independent transactions, one per
 * parcel, returning a per-parcel { ok, ... } result. This mirrors
 * scanResolver.ts's batch-resolve contract ("never fail the whole request
 * because one code missed"): one already-claimed parcel in a 12-parcel scan
 * batch must not roll back the other 11 legitimate transfers. Each parcel's
 * own transaction is still fully atomic.
 */

import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { runWithAuditedRawSql } from './custodyRawSql.js';
import { tryHoldLotStatusForDecision, BATCH_STATUS_CHANGING_MESSAGE } from './lotStatusLock.js';
import prisma, { type Tx } from '../../db.js';
import { lockItemAndReadReserved } from '../consumption/common.js';
import type { Tx as DbTx } from '../../db.js';
import { writeAuditLogInTx } from './custodyAudit.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import { ORG_WIDE_ROLES, type StockRole } from '../../permissions/roles.js';
import { hasInventoryPermission, type InventoryPermission } from '../../permissions/inventoryPermissions.js';
import {
  evaluateTransition,
  isCustodiedLocation,
  isTerminalLocation,
  type CustodyLocation,
  type CustodyEventType,
  type CustodyTransitionErrorCode,
} from './custodyStateMachine.js';
import { loadErasedSubjectHashes, redactSubjectRef } from '../../integration/subjectErasure.js';
import { custodyHistoryWhere, type CustodyHistoryScope } from './custodyHistoryVisibility.js';
import { normalizeLinkageRefs, validateLinkageShape, type LinkageField } from './custodyLinkageVisibility.js';
import { notifyCustodyAssignment, type CustodyAssignmentKind } from './custodyNotifications.js';
import { generateParcelQrCode } from './scanResolver.js';
import { assertBatchUsable, isExpired, ExpiredBatchUsageBlockedError } from './batchService.js';
import { assertQuantityPrecision, QuantityPrecisionInvalidError } from './quantityPrecision.js';
import { SCALE, subRound, sumExact } from '../../lib/decimalMath.js';

/** Exact a + b at the quantity scale (NUMERIC(20,6)). */
const addQ = (a: number, b: number): number => sumExact([a, b], SCALE.quantity);
import {
  computeUnmaterializedBatchStock,
  computeUnmaterializedWarehouseStock,
} from './stockAvailability.js';
import {
  computeCustodyComposition,
  rankCustodians,
  type CustodyCompositionBuckets,
} from './custodyAnalytics.js';
import {
  computeWarehouseLabelState,
  isAggregateQuantity,
  planWarehouseLabelPrint,
  type WarehouseLabelPrintMode,
  type WarehouseLabelState,
} from './labelReconciliation.js';
import {
  evaluateManualOutUnitEligibility,
  MANUAL_STOCK_OUT_REASON_PREFIX,
  type ManualOutUnitEligibilityCode,
} from './manualStockOutReconciliation.js';

import { usersBlockedAtSite } from '../../integration/remoteState.js';

type TxClient = DbTx;

/**
 * Outbox: every InventoryTransaction this module writes announces itself in the SAME transaction
 * (`stock.movement.recorded`, payload ids + type + quantity only).
 */
export async function enqueueStockMovementRecorded(
  tx: TxClient,
  ctx: { organizationId: string; siteId: string },
  movement: { movementId: string; itemId: string; type: string; quantity: number },
): Promise<void> {
  await enqueueOutboxEvent(tx as never, {
    organizationId: ctx.organizationId,
    siteId: ctx.siteId,
    eventType: 'stock.movement.recorded',
    aggregateType: 'inventory_transaction',
    aggregateId: movement.movementId,
    payload: { movementId: movement.movementId, itemId: movement.itemId, type: movement.type, quantity: movement.quantity },
  });
}

/** The opaque external-linkage columns carried by a custody event (replaces NoraMedi's patient/appointment/case/procedure ids). */
function linkageData(opts: Partial<Record<LinkageField, string | null | undefined>>): Record<LinkageField, string | null> {
  return {
    subjectRef: opts.subjectRef ?? null,
    externalSource: opts.externalSource ?? null,
    externalRefType: opts.externalRefType ?? null,
    externalRefId: opts.externalRefId ?? null,
    externalGroupRef: opts.externalGroupRef ?? null,
    externalVisitRef: opts.externalVisitRef ?? null,
  };
}

export type CustodyActorContext = {
  siteId: string;
  organizationId: string;
  actorUserId: string;
  actorRole: StockRole;
  actorPermissions: ReadonlySet<InventoryPermission>;
};

export type CustodyServiceErrorCode =
  | CustodyTransitionErrorCode
  | 'CUSTODY_RECORD_NOT_FOUND'
  | 'CUSTODY_STATE_CHANGED'
  | 'INSUFFICIENT_PERMISSION'
  | 'ITEM_NOT_FOUND'
  | 'INVENTORY_STOCK_RESERVED'
  | 'BATCH_NOT_FOUND'
  | 'INSUFFICIENT_CUSTODY_QUANTITY'
  | 'NOT_A_LOSS_REPORT'
  | 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC'
  // DHBS-UIG-002 — a consume named a patient / appointment / treatment case /
  // procedure that is not usable in THIS site, or whose references describe
  // different patients. ONE code and ONE message for every cause (unknown,
  // foreign site/organization, soft-deleted, revoked link, mismatch) so the
  // refusal cannot be used to probe which identifiers exist elsewhere.
  | 'CUSTODY_LINKAGE_INVALID'
  // Mirrors batchService.ts's ExpiredBatchUsageBlockedError.code — reused
  // verbatim (not re-minted) so a caller checking this string gets the same
  // value regardless of whether the guard was tripped via a direct
  // assertBatchUsable() call or through consumeCustody().
  | 'INVENTORY_BATCH_EXPIRED'
  // EPIC-05-UX-CONV-001 (operational convergence) — quantity-split transfer.
  | 'INVALID_TRANSFER_QUANTITY'
  | 'SERIALIZED_CUSTODY_NOT_SPLITTABLE'
  // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect D) — re-minted from
  // quantityPrecision.ts#QuantityPrecisionInvalidError.code so every custody
  // caller sees the SAME code routes/inventory.ts and inventoryBatches.ts
  // already report for the same violation.
  | 'INVENTORY_QUANTITY_PRECISION_INVALID'
  // EPIC-05-CUSTODY-QUANTITY-001 — the quantity-stock -> custody bridge.
  // Warehouse stock with NO custody record backing it (see
  // stockAvailability.ts#computeUnmaterializedWarehouseStock) is materialized
  // lazily on first assignment; these are that path's own refusals.
  | 'INSUFFICIENT_WAREHOUSE_STOCK'
  | 'ASSIGNMENT_REQUEST_ID_CONFLICT'
  // EPIC-05-TRACE-UNIT-001 — the same bridge, extended to LOT/SERIALIZED
  // stock received through POST /inventory/items/:itemId/batches (which
  // writes no custody either). A lot/serial parcel's identity IS its
  // batch, so the caller must name the batch rather than draw from an
  // anonymous remainder.
  //
  // These REPLACE the retired 'STOCK_ASSIGNMENT_REQUIRES_QUANTITY_TRACKING'.
  // That code meant "this bridge only handles QUANTITY", which is no longer
  // true and is no longer reachable — the refusal it stood for is now the
  // narrower, still-true STOCK_ASSIGNMENT_REQUIRES_BATCH ("name the lot"),
  // so it was removed rather than left as a dead branch a caller might
  // still be checking for.
  | 'STOCK_ASSIGNMENT_REQUIRES_BATCH'
  | 'STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE'
  | 'BATCH_NOT_ASSIGNABLE'
  | 'BATCH_STATUS_CHANGING'
  | 'SERIALIZED_BATCH_NOT_A_SINGLE_UNIT'
  // EPIC-05-TRACE-UNIT-001 — label generation. Fail-closed: ANY requested
  // id that is not this site's refuses the WHOLE request.
  | 'CUSTODY_LABEL_RECORDS_NOT_FOUND'
  | 'CUSTODY_LABEL_SELECTION_INVALID'
  // EPIC-05-TRACE-UNIT-001-R1 — "print the labels for THIS delivery". The
  // invoice is resolved by id AND site together, so a foreign invoice is
  // indistinguishable from one that never existed.
  | 'PURCHASE_RECEIPT_NOT_FOUND'
  // EPIC-05-TRACE-UNIT-001-R3 — post-receipt materialization of an aggregate
  // parcel into individually identified physical units. See
  // materializeCustodyUnits() for the full contract.
  | 'CUSTODY_NOT_MATERIALIZABLE'
  // Refused for a tracking mode this domain does not know how to give a
  // per-piece physical identity to. R4 admits all three shipped modes
  // (QUANTITY, LOT, SERIALIZED) — see MATERIALIZABLE_TRACKING_TYPES — so this
  // is now a guard against an unrecognized future mode rather than a product
  // policy. NOTE the distinction it preserves: a physical NoraMedi identity is
  // NOT the item's tracking mode, and nothing on this path ever writes one.
  | 'CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE'
  | 'INVALID_MATERIALIZATION_QUANTITY'
  | 'MATERIALIZATION_REQUEST_ID_CONFLICT'
  // EPIC-05-TRACE-UNIT-001-R4 — the one-click label flow needs to CREATE
  // physical identities, and printing is gated more broadly than creating.
  // Raised (403, before any write) when the printing actor does not hold the
  // mutation permission and the selection cannot be printed without one.
  | 'CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN'
  // EPIC-05-TRACE-UNIT-001-R6 — manual OUT / negative adjustment bound to
  // exact physical identities. The per-unit eligibility refusals come from
  // the pure manualStockOutReconciliation.ts and are re-emitted verbatim.
  | ManualOutUnitEligibilityCode
  // A LOST/DAMAGED parcel whose stock was ALREADY written off (by R6's
  // manual OUT, or by an earlier approval) may not be written off again —
  // approveLossReport's LOST→LOST same-location move used to decrement stock
  // on every repeat.
  | 'CUSTODY_ALREADY_WRITTEN_OFF'
  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section D) — TRANSFER-specific target
  // refusals. Neither applies to HANDOVER: that action's target set is
  // already the dedicated doctor/assistant recipients this one excludes, and
  // "transferring custody to its current holder" is meaningless for a
  // handover (the actor is never the current holder there either).
  | 'INVENTORY_CANNOT_TRANSFER_TO_SELF'
  | 'INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE'
  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section C) — the mirror-image check on
  // the HANDOVER side: nothing previously stopped a handover.create holder
  // (e.g. ASSISTANT) from naming ANY active same-site user as the
  // recipient, not just one whose effective role actually holds
  // `inventory.handover.receive` (PRACTITIONER/ASSISTANT). "Hekime / Asistana
  // Teslim Et" must only ever land on such a recipient.
  | 'INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE'
  // EPIC-05-INV-TRANSFER-001 — physical InventoryLocation -> InventoryLocation
  // transfer within WAREHOUSE custody. See transferPhysicalLocation()'s own
  // header for the full contract each of these guards.
  | 'LOCATION_TRANSFER_NOT_WAREHOUSE_CUSTODY'
  | 'LOCATION_TRANSFER_SOURCE_LOCATION_UNKNOWN'
  | 'LOCATION_TRANSFER_SOURCE_MISMATCH'
  | 'LOCATION_TRANSFER_SAME_LOCATION'
  | 'LOCATION_TRANSFER_DESTINATION_NOT_FOUND'
  | 'LOCATION_TRANSFER_DESTINATION_INACTIVE'
  | 'LOCATION_TRANSFER_REQUEST_ID_CONFLICT';

/** After a failed reservation-aware depletion: INVENTORY_STOCK_RESERVED when physical stock sufficed but reservations hold it. */
async function throwReservedOrInsufficient(tx: Tx, siteId: string, itemId: string, qty: number, reserved: number, insufficientMessage: string): Promise<never> {
  const cur = await tx.inventoryItem.findFirst({ where: { id: itemId, siteId }, select: { currentStock: true } });
  if (reserved > 0 && cur && cur.currentStock >= qty) {
    throw new CustodyServiceError('INVENTORY_STOCK_RESERVED', 'The requested quantity is reserved by active reservations', 409);
  }
  throw new CustodyServiceError('INSUFFICIENT_CUSTODY_QUANTITY', insufficientMessage, 409);
}

export class CustodyServiceError extends Error {
  readonly code: CustodyServiceErrorCode;
  readonly statusCode: number;
  constructor(code: CustodyServiceErrorCode, message: string, statusCode = 409) {
    super(message);
    this.name = 'CustodyServiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

type CustodyRow = {
  id: string;
  siteId: string;
  itemId: string;
  batchId: string | null;
  qrCode: string;
  location: string;
  /** EPIC-05-INV-WAREHOUSE-001 — see schema.prisma's field comment. */
  physicalLocationId: string | null;
  custodianUserId: string | null;
  quantity: number;
  isActive: boolean;
  pendingAcceptanceForUserId: string | null;
};

/**
 * Per-parcel result of a batch mutation call. `code`/`message` come straight
 * from evaluateTransition() or a CustodyServiceError — never a generic
 * "something went wrong", so a caller can render "you do not hold this
 * item" instead of a status code (US-05.5 UX requirement).
 */
export type CustodyMutationResult<T = { record: CustodyRow; event: { id: string }; sourceRecord?: CustodyRow }> =
  | ({ custodyRecordId: string; ok: true } & T)
  | { custodyRecordId: string; ok: false; code: CustodyServiceErrorCode; message: string };

async function runBatch<T>(
  ids: string[],
  fn: (id: string) => Promise<T>,
): Promise<CustodyMutationResult<T>[]> {
  const results: CustodyMutationResult<T>[] = [];
  for (const id of ids) {
    try {
      const data = await fn(id);
      results.push({ custodyRecordId: id, ok: true, ...data });
    } catch (err) {
      if (err instanceof CustodyServiceError) {
        results.push({ custodyRecordId: id, ok: false, code: err.code, message: err.message });
      } else {
        throw err;
      }
    }
  }
  return results;
}

/**
 * Locks the custody row FOR UPDATE, then reads it. Must be called first,
 * before anything else in the transaction that decides on the parcel's
 * current location/custodian — see this file's header.
 */
async function lockCustodyRecord(tx: TxClient, id: string, siteId: string): Promise<CustodyRow> {
  const locked = await runWithAuditedRawSql(
    {
      registryKey: 'services/inventoryCustody',
      justification:
        'FOR UPDATE row lock on the custody record before anything that decides on the ' +
        'parcel\'s current location/custodian is read. The statement pins "siteId" to the ' +
        'caller\'s resolved siteId in its own WHERE; zero rows raises ' +
        'CUSTODY_RECORD_NOT_FOUND rather than reading another site\'s parcel.',
    },
    () =>
      tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM "InventoryCustodyRecord" WHERE id = ${id} AND "siteId" = ${siteId} FOR UPDATE`,
    ),
  );
  if (locked.length === 0) {
    throw new CustodyServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site', 404);
  }
  const row = await tx.inventoryCustodyRecord.findUniqueOrThrow({ where: { id } });
  return row as unknown as CustodyRow;
}

/**
 * Cross-tenant custody-write guard. A parcel's `custodianUserId` is just an
 * FK to User — nothing stops a caller from naming a valid user id who simply
 * belongs to a DIFFERENT site, and an FK constraint would happily accept
 * that (it only checks the row exists, not which tenant it belongs to). That
 * would let a warehouse user in site A assign custody to a user in site
 * B, who would then see the parcel in their own /custody/mine — a
 * cross-tenant write, not merely a cosmetic 500-vs-400 issue.
 *
 * Mirrors the access rule utils/clinicScope.ts already establishes for the
 * REQUESTING user (never invents a new one): active, same organization as
 * the target site, and either canAccessAllClinics, or the site is their
 * own default `siteId`, or an active UserClinic row for
 * (userId, siteId) — the exact same UserClinic lookup
 * middleware/inventoryAuth.ts's getUserClinicRole() already uses.
 *
 * Called from applyTransition AFTER the custody row's FOR UPDATE lock (see
 * that function), and reads the target user fresh from `tx` rather than any
 * value cached on the caller's request — so a concurrent revocation of the
 * target's site access (another transaction deactivating their UserClinic
 * row) is serialized against this one rather than raced.
 */
/**
 * `rejectHandoverReceiverRole` — EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section D).
 * Set by TRANSFER call sites only: production showed "Başka Personele
 * Transfer Et" offering the exact same people as "Hekime / Asistana Teslim
 * Et" (any active site member, undifferentiated — see
 * clinicStaffDirectory.ts's own header, which documents this as deliberate
 * for the picker but relies on THIS function for the real enforcement). A
 * doctor/assistant-role recipient must go through the dedicated handover
 * verb (`inventory.handover.receive`), never a generic transfer, so this
 * independently re-checks the target's role here — inside the transaction,
 * against a fresh read — regardless of what the frontend's picker offered.
 */
async function assertCustodianInSite(
  tx: TxClient,
  targetUserId: string,
  siteId: string,
  organizationId: string,
  opts: { rejectHandoverReceiverRole?: boolean; requireHandoverReceiverRole?: boolean } = {},
): Promise<void> {
  const denied = () =>
    new CustodyServiceError(
      'INVENTORY_CUSTODIAN_NOT_IN_CLINIC',
      'Target user is not an active member of this site',
      400,
    );

  // NoraStock: "active member of this site" is derived from Membership/SiteAccess (never from a home-site pointer on the user):
  // the user is active, holds an ACTIVE membership in THIS organization, and either is org-wide / allSites or has a SiteAccess row
  // for exactly this site. The effective role is the site-level role (or the org-wide membership role).
  const user = await tx.user.findUnique({
    where: { id: targetUserId },
    select: { id: true, isActive: true },
  });
  if (!user || !user.isActive) {
    throw denied();
  }
  const membership = await tx.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId: targetUserId } },
    include: { siteAccess: { where: { siteId } } },
  });
  if (!membership || membership.status !== 'ACTIVE') {
    throw denied();
  }
  // NoraMedi-managed state (contract 1.4.0): a disabled subject, or a user federated through an integration that suspended this site, is not site staff.
  if ((await usersBlockedAtSite([targetUserId], organizationId, siteId)).size > 0) throw denied();
  let effectiveRole: StockRole | null;
  if (ORG_WIDE_ROLES.has(membership.role) || membership.allSites) {
    effectiveRole = membership.role;
  } else {
    effectiveRole = membership.siteAccess[0]?.role ?? null;
    if (!effectiveRole) throw denied();
  }

  if (opts.rejectHandoverReceiverRole || opts.requireHandoverReceiverRole) {
    const isHandoverEligible = effectiveRole != null && hasInventoryPermission(effectiveRole, 'inventory.handover.receive');

    if (opts.rejectHandoverReceiverRole && isHandoverEligible) {
      throw new CustodyServiceError(
        'INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE',
        'Target holds a dedicated handover-recipient role; use the handover action instead of a transfer',
        400,
      );
    }

    // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section C) — a HANDOVER's recipient
    // must hold `inventory.handover.receive` (PRACTITIONER/ASSISTANT today, per
    // the canonical matrix), computed fresh from THIS transaction's already-
    // fetched role data — mirrors what GET /users/handover-targets computes
    // for the picker, but that endpoint only shapes the UI list; this is the
    // actual write-path enforcement, so a hand-crafted request naming an
    // ineligible recipient (e.g. FRONT_DESK, or another WAREHOUSE_STAFF)
    // is refused regardless of what the frontend offered.
    if (opts.requireHandoverReceiverRole && !isHandoverEligible) {
      throw new CustodyServiceError(
        'INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE',
        'Target does not hold a role eligible to receive a custody handover',
        400,
      );
    }
  }
}

/**
 * NORASTOCK-008: hold the lot's status for this transaction (shared, non-blocking; lotStatusLock.ts) before a custody decision reads
 * InventoryBatch.status or a custody path writes the lot row. A quarantine / release / recall of this lot that is in flight right now
 * refuses the operation with the retryable 409 BATCH_STATUS_CHANGING instead of letting it decide on the pre-change status.
 */
async function holdLotStatusOrRefuse(tx: TxClient, siteId: string, batchId: string): Promise<void> {
  if (!(await tryHoldLotStatusForDecision(tx, siteId, batchId))) {
    throw new CustodyServiceError('BATCH_STATUS_CHANGING', BATCH_STATUS_CHANGING_MESSAGE, 409);
  }
}

/**
 * SEC (staging finding, data integrity / regulatory) — a quarantined or recalled lot must not move ONWARD.
 *
 * assignFromStock and consume already refuse a non-active batch, but TRANSFER (WAREHOUSE -> STAFF) and HANDOVER
 * (STAFF -> PRACTITIONER, and the accept leg IN_TRANSIT -> PRACTITIONER) of an EXISTING custody record never looked at
 * the batch, so a quarantined/recalled parcel could still be pushed toward patient use.
 *
 * Rule: TRANSFER and HANDOVER (initiate AND accept) are refused when the record's batch status !== 'active'
 * (409 BATCH_NOT_ASSIGNABLE, same error family as assign/consume). No override exists, exactly like consume.
 * RETURN (held -> RETURN_PENDING -> WAREHOUSE) is deliberately NOT guarded: returning suspect stock to the warehouse is the
 * remediation. A parcel stuck IN_TRANSIT toward a practitioner whose lot was quarantined cannot be accepted, but its
 * holder can still RETURN it. Records without a batch are unaffected.
 */
async function assertBatchAllowsOnwardMovement(
  tx: TxClient,
  siteId: string,
  row: { batchId: string | null },
  eventType: CustodyEventType,
): Promise<void> {
  if (eventType !== 'TRANSFER' && eventType !== 'HANDOVER') return;
  if (!row.batchId) return;
  await holdLotStatusOrRefuse(tx, siteId, row.batchId);
  const batch = await tx.inventoryBatch.findFirst({
    where: { id: row.batchId, siteId },
    select: { status: true },
  });
  if (!batch) throw new CustodyServiceError('BATCH_NOT_FOUND', 'Batch not found in this site', 404);
  if (batch.status !== 'active') {
    throw new CustodyServiceError(
      'BATCH_NOT_ASSIGNABLE',
      `A ${batch.status} batch cannot be transferred into custody`,
      409,
    );
  }
}

type ApplyTransitionOpts = {
  isOverride?: boolean;
  overrideReason?: string | null;
  reason?: string | null;
  subjectRef?: string | null;
  externalSource?: string | null;
  externalRefType?: string | null;
  externalRefId?: string | null;
  externalGroupRef?: string | null;
  externalVisitRef?: string | null;
  quantity?: number;
  /** Runs on the freshly locked row before evaluateTransition, so a caller
   * can enforce a precondition (e.g. "must already be LOST/DAMAGED") and
   * throw a precise error instead of relying on the generic transition
   * error. */
  precondition?: (row: CustodyRow) => void;
};

/**
 * The shared core: lock -> precondition -> evaluateTransition -> write event
 * + projection update -> (if isOverride) AuditLog, all inside `tx`. Every
 * exported mutation below is a thin wrapper around this.
 */
async function applyTransition(
  tx: TxClient,
  ctx: CustodyActorContext,
  custodyRecordId: string,
  eventType: CustodyEventType,
  to: { location: CustodyLocation; custodianUserId: string | null },
  opts: ApplyTransitionOpts = {},
): Promise<{ record: CustodyRow; event: { id: string }; before: CustodyRow }> {
  const row = await lockCustodyRecord(tx, custodyRecordId, ctx.siteId);
  opts.precondition?.(row);
  await assertBatchAllowsOnwardMovement(tx, ctx.siteId, row, eventType);

  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section D) — TRANSFER only: naming the
  // record's own current holder as the transfer target is a no-op the state
  // machine would otherwise happily accept (from === to). Checked against
  // `row.custodianUserId` (the record just locked), not `ctx.actorUserId`, so
  // it also catches a manager-initiated override transfer naming the SAME
  // existing holder, not only a holder naming themselves.
  if (eventType === 'TRANSFER' && to.custodianUserId && to.custodianUserId === row.custodianUserId) {
    throw new CustodyServiceError(
      'INVENTORY_CANNOT_TRANSFER_TO_SELF',
      'Cannot transfer custody to its current holder',
      400,
    );
  }

  // Cross-tenant guard — see assertCustodianInSite's own header. Runs
  // AFTER the row lock above, inside this same transaction, so it cannot
  // race a concurrent revocation of the target's site access. Skipped
  // when `to.custodianUserId` is null (nothing is being assigned) or equals
  // the acting user (acceptHandover self-assignment — the actor was already
  // proven to belong to this site by requireInventoryPermission before
  // this call was ever made, so re-checking them here would be redundant).
  if (to.custodianUserId && to.custodianUserId !== ctx.actorUserId) {
    await assertCustodianInSite(tx, to.custodianUserId, ctx.siteId, ctx.organizationId, {
      rejectHandoverReceiverRole: eventType === 'TRANSFER',
      requireHandoverReceiverRole: eventType === 'HANDOVER',
    });
  }

  const decision = evaluateTransition({
    eventType,
    from: { location: row.location as CustodyLocation, custodianUserId: row.custodianUserId },
    to,
    actorUserId: ctx.actorUserId,
    actorPermissions: ctx.actorPermissions,
    isOverride: opts.isOverride,
    overrideReason: opts.overrideReason,
  });

  if (!decision.ok) {
    throw new CustodyServiceError(decision.code, decision.message, 409);
  }

  const quantity = opts.quantity ?? row.quantity;
  const nextIsActive = !isTerminalLocation(to.location);

  // EPIC-05-INV-WAREHOUSE-001 — physicalLocationId is set ONLY by an
  // explicit RECEIVE (receiveIntoWarehouseInTx). Any transition that leaves
  // WAREHOUSE clears it, and a RETURN that brings the parcel back to
  // WAREHOUSE leaves it cleared (the exact shelf is unknown again until a
  // fresh RECEIVE) — never fabricated. The only case that must NOT touch it
  // is staying in WAREHOUSE (there is no such transition today, but this is
  // defensive: it would otherwise erase a just-set location for no reason).
  const clearingPhysicalLocation = !(row.location === 'WAREHOUSE' && to.location === 'WAREHOUSE');

  const updated = await tx.inventoryCustodyRecord.update({
    where: { id: row.id },
    data: {
      location: to.location,
      ...(clearingPhysicalLocation ? { physicalLocationId: null } : {}),
      custodianUserId: to.custodianUserId,
      isActive: nextIsActive,
      // Cleared on every transition unless the caller (handoverToPractitioner)
      // explicitly re-sets it via a follow-up update — see that function.
      pendingAcceptanceForUserId: null,
      lastEventAt: new Date(),
    },
  });

  const event = await tx.inventoryCustodyEvent.create({
    data: {
      siteId: ctx.siteId,
      custodyRecordId: row.id,
      itemId: row.itemId,
      batchId: row.batchId,
      type: eventType,
      fromLocation: row.location,
      fromCustodianUserId: row.custodianUserId,
      toLocation: to.location,
      toCustodianUserId: to.custodianUserId,
      quantity,
      reason: opts.reason ?? null,
      ...linkageData(opts),
      overrideReason: opts.overrideReason ?? null,
      isOverride: opts.isOverride === true,
      actorUserId: ctx.actorUserId,
    },
    select: { id: true },
  });

  // Security boundary (contract §4): any isOverride custody event writes an
  // AuditLog row in the SAME transaction, via writeAuditLogInTx — which
  // requires a TransactionClient and does not swallow errors, so a failed
  // audit write rolls the whole custody mutation back rather than silently
  // succeeding unaudited.
  if (opts.isOverride === true) {
    await writeAuditLogInTx(tx, {
      organizationId: ctx.organizationId,
      siteId: ctx.siteId,
      actorUserId: ctx.actorUserId,
      actorRole: ctx.actorRole,
      action: 'inventory_custody_override',
      entityType: 'inventory_custody_record',
      entityId: row.id,
      description: opts.overrideReason ?? null,
      metadata: {
        eventType,
        fromLocation: row.location,
        fromCustodianUserId: row.custodianUserId,
        toLocation: to.location,
        toCustodianUserId: to.custodianUserId,
        itemId: row.itemId,
        batchId: row.batchId,
      },
    });
  }

  return { record: updated as unknown as CustodyRow, event, before: row };
}

/**
 * TRANSFER or HANDOVER with optional partial-quantity split —
 * EPIC-05-UX-CONV-001 (custody-chain operational-flow correction).
 *
 * A QUANTITY- or LOT-tracked InventoryCustodyRecord carries one `quantity`
 * for the whole parcel; historically every mutation moved that ENTIRE
 * quantity, with no way to assign/hand off only part of a warehouse lot
 * while the remainder stays put. This is additive, schema-free
 * traceability: when `requestedQuantity` is strictly less than the locked
 * row's current quantity (and the item is not SERIALIZED — a physical unit
 * can never be split), the source row's quantity is reduced in place and a
 * NEW destination InventoryCustodyRecord is created at `to` carrying the
 * moved quantity, with its own freshly generated QR
 * (generateParcelQrCode() — the same canonical helper receiveIntoWarehouse
 * uses; a split destination must not inherit or duplicate the source's QR).
 *
 * `eventType` is the caller's own transition type (`TRANSFER` for
 * warehouse<->staff assignment, `HANDOVER` for staff/warehouse ->
 * practitioner) — this function has no opinion on which; it only decides
 * whether the move is whole or split. `handoverToPractitioner` applies its
 * own additional `pendingAcceptanceForUserId` bookkeeping on top of
 * whatever record this function returns (the destination on a split, the
 * transitioned row otherwise) — see that function's own comment.
 *
 * History: TWO InventoryCustodyEvent rows are written, one per record, so
 * neither side of the split is silently unexplained. The source's own event
 * has fromLocation===toLocation (it never moved) and documents only the
 * quantity that left it; its `reason` embeds the destination record id
 * (`SPLIT_SOURCE:<destinationId>`) so the two events can be correlated
 * without a new column, the same "trace id in a free-text field" convention
 * already used elsewhere in this file (e.g. consumeCustody's transaction
 * `notes`). The destination's own event documents the real location/
 * custodian move and embeds the source id (`SPLIT_DEST:<sourceId>`).
 *
 * Auditing (PR #561 controller-review fix): when `opts.isOverride` is true,
 * BOTH of the two events above carry `isOverride: true` — so this function
 * writes TWO AuditLog rows in the same transaction, one per event, each
 * keyed to its own custody record (never just the destination's). See the
 * comment directly above those writes for the full rationale.
 *
 * When `requestedQuantity` equals the full row quantity, this is byte-
 * identical to the pre-existing single-row move: no remainder record, no
 * new QR, one event — `applyTransition` handles it exactly as before.
 *
 * Stock invariant preserved: this function never touches
 * InventoryItem.currentStock, InventoryBatch.quantity, or writes an
 * InventoryTransaction — only CONSUME (and approved write-off) may ever move
 * stock value. Concurrency: the FOR UPDATE lock taken by lockCustodyRecord
 * (inside this same `tx`) serializes every concurrent caller against this
 * exact source row, so two racing partial moves cannot together move more
 * than the row's quantity, and quantity can never go negative.
 */
async function applyMovementOrSplit(
  tx: TxClient,
  ctx: CustodyActorContext,
  custodyRecordId: string,
  eventType: CustodyEventType,
  to: { location: CustodyLocation; custodianUserId: string | null },
  requestedQuantity: number | undefined,
  opts: Pick<
    ApplyTransitionOpts,
    'isOverride' | 'overrideReason' | 'reason' | LinkageField
  >,
): Promise<{ record: CustodyRow; event: { id: string }; before: CustodyRow; sourceRecord?: CustodyRow }> {
  const row = await lockCustodyRecord(tx, custodyRecordId, ctx.siteId);

  const qty = requestedQuantity ?? row.quantity;
  if (!(typeof qty === 'number' && Number.isFinite(qty)) || qty <= 0) {
    throw new CustodyServiceError('INVALID_TRANSFER_QUANTITY', 'Transfer quantity must be a number greater than zero', 400);
  }
  if (qty > row.quantity) {
    throw new CustodyServiceError('INVALID_TRANSFER_QUANTITY', 'Transfer quantity exceeds the available custody quantity', 400);
  }

  if (qty === row.quantity) {
    // Full move — existing single-row semantics, byte-identical.
    const result = await applyTransition(tx, ctx, custodyRecordId, eventType, to, opts);
    return result;
  }

  // Partial split: same batch-status refusal a full move gets (applyTransition).
  await assertBatchAllowsOnwardMovement(tx, ctx.siteId, row, eventType);

  // Partial split. SERIALIZED items must move as one indivisible parcel.
  const item = await tx.inventoryItem.findUniqueOrThrow({
    where: { id: row.itemId },
    select: { trackingType: true, unit: true, consumptionUnit: { select: { allowsFractionalQuantity: true } } },
  });
  if (item.trackingType === 'SERIALIZED') {
    throw new CustodyServiceError(
      'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
      'A serialized unit cannot be partially transferred',
      409,
    );
  }
  // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect D) — a partial custody
  // transfer/handover was the one quantity-mutating custody path that never
  // enforced the canonical unit-precision contract (routes/inventory.ts and
  // inventoryBatches.ts already do, via this same assertQuantityPrecision).
  // Same class of bug as the original 2,03-on-an-indivisible-unit incident,
  // reachable through custody splitting instead of a stock movement.
  try {
    assertQuantityPrecision(qty, item);
  } catch (err) {
    if (err instanceof QuantityPrecisionInvalidError) {
      throw new CustodyServiceError('INVENTORY_QUANTITY_PRECISION_INVALID', err.message, 400);
    }
    throw err;
  }

  // Same cross-tenant guard + legality check a full move would apply —
  // location/custodian legality never depends on the moved quantity. See
  // applyTransition's identical pair of checks for why (Section D).
  if (eventType === 'TRANSFER' && to.custodianUserId && to.custodianUserId === row.custodianUserId) {
    throw new CustodyServiceError(
      'INVENTORY_CANNOT_TRANSFER_TO_SELF',
      'Cannot transfer custody to its current holder',
      400,
    );
  }
  if (to.custodianUserId && to.custodianUserId !== ctx.actorUserId) {
    await assertCustodianInSite(tx, to.custodianUserId, ctx.siteId, ctx.organizationId, {
      rejectHandoverReceiverRole: eventType === 'TRANSFER',
      requireHandoverReceiverRole: eventType === 'HANDOVER',
    });
  }
  const decision = evaluateTransition({
    eventType,
    from: { location: row.location as CustodyLocation, custodianUserId: row.custodianUserId },
    to,
    actorUserId: ctx.actorUserId,
    actorPermissions: ctx.actorPermissions,
    isOverride: opts.isOverride,
    overrideReason: opts.overrideReason,
  });
  if (!decision.ok) {
    throw new CustodyServiceError(decision.code, decision.message, 409);
  }

  const remaining = subRound(row.quantity, qty, SCALE.quantity);

  const updatedSource = await tx.inventoryCustodyRecord.update({
    where: { id: row.id },
    data: { quantity: remaining, lastEventAt: new Date() },
  });

  const destination = await tx.inventoryCustodyRecord.create({
    data: {
      siteId: ctx.siteId,
      itemId: row.itemId,
      batchId: row.batchId,
      qrCode: generateParcelQrCode(),
      location: to.location,
      custodianUserId: to.custodianUserId,
      quantity: qty,
      // Accounting review 2026-11 (L8): a terminal destination (CONSUMED/LOST/DAMAGED/EXPIRED) is NOT in circulation, exactly as
      // applyTransition retires a whole record (`nextIsActive`); isActive:true here inflated "active custody" counts and
      // warehouse-availability derivations with consumed stock.
      isActive: !isTerminalLocation(to.location as CustodyLocation),
      lastEventAt: new Date(),
    },
  });

  const sourceEvent = await tx.inventoryCustodyEvent.create({
    data: {
      siteId: ctx.siteId,
      custodyRecordId: row.id,
      itemId: row.itemId,
      batchId: row.batchId,
      type: eventType,
      fromLocation: row.location,
      fromCustodianUserId: row.custodianUserId,
      toLocation: row.location,
      toCustodianUserId: row.custodianUserId,
      quantity: qty,
      reason: `SPLIT_SOURCE:${destination.id}`,
      isOverride: opts.isOverride === true,
      overrideReason: opts.overrideReason ?? null,
      actorUserId: ctx.actorUserId,
    },
    select: { id: true },
  });

  const destEvent = await tx.inventoryCustodyEvent.create({
    data: {
      siteId: ctx.siteId,
      custodyRecordId: destination.id,
      itemId: row.itemId,
      batchId: row.batchId,
      type: eventType,
      fromLocation: row.location,
      fromCustodianUserId: row.custodianUserId,
      toLocation: to.location,
      toCustodianUserId: to.custodianUserId,
      quantity: qty,
      // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 2) — the SPLIT_DEST
      // marker stays the free-text reason ONLY when the caller supplied none
      // of its own (TRANSFER/HANDOVER never do); a partial CONSUME's own
      // `reason` takes precedence so the split bookkeeping never clobbers the
      // caller's actual reason. Clinical linkage (patientId/appointmentId/
      // treatmentCaseId/treatmentPlanProcedureId) is meaningful only for the
      // portion that actually moved to CONSUMED — it belongs on this
      // destination event, never on the source event below, which documents
      // custody that is still held and was never consumed.
      reason: opts.reason ?? `SPLIT_DEST:${row.id}`,
      ...linkageData(opts),
      isOverride: opts.isOverride === true,
      overrideReason: opts.overrideReason ?? null,
      actorUserId: ctx.actorUserId,
    },
    select: { id: true },
  });

  // Security boundary (contract §4, PR #561 controller-review fix): a
  // partial split writes TWO isOverride custody events above (SPLIT_SOURCE
  // and SPLIT_DEST) whenever opts.isOverride is true — each one now gets its
  // OWN AuditLog row in this SAME transaction, keyed to its own custody
  // record, rather than only the destination's. The prior version wrote a
  // single audit row for the destination and left the source's override
  // event unaudited, violating this file's own header invariant #5 ("ANY
  // custody event with isOverride=true must have AuditLog coverage in the
  // SAME transaction"). Both writes go through the non-swallowing
  // writeAuditLogInTx, so if either fails, the whole split — the source
  // quantity reduction, the destination creation, both events, and any
  // caller's own follow-up write in this same tx (e.g.
  // handoverToPractitioner's pendingAcceptanceForUserId update) — rolls
  // back with it, exactly like a single-record override already does in
  // applyTransition.
  if (opts.isOverride === true) {
    const sharedMetadata = {
      eventType,
      split: true,
      fromLocation: row.location,
      fromCustodianUserId: row.custodianUserId,
      toLocation: to.location,
      toCustodianUserId: to.custodianUserId,
      itemId: row.itemId,
      batchId: row.batchId,
      quantity: qty,
    };
    await writeAuditLogInTx(tx, {
      organizationId: ctx.organizationId,
      siteId: ctx.siteId,
      actorUserId: ctx.actorUserId,
      actorRole: ctx.actorRole,
      action: 'inventory_custody_override',
      entityType: 'inventory_custody_record',
      entityId: row.id,
      description: opts.overrideReason ?? null,
      metadata: {
        ...sharedMetadata,
        role: 'source',
        custodyEventId: sourceEvent.id,
        counterpartCustodyRecordId: destination.id,
        counterpartCustodyEventId: destEvent.id,
      },
    });
    await writeAuditLogInTx(tx, {
      organizationId: ctx.organizationId,
      siteId: ctx.siteId,
      actorUserId: ctx.actorUserId,
      actorRole: ctx.actorRole,
      action: 'inventory_custody_override',
      entityType: 'inventory_custody_record',
      entityId: destination.id,
      description: opts.overrideReason ?? null,
      metadata: {
        ...sharedMetadata,
        role: 'destination',
        custodyEventId: destEvent.id,
        sourceCustodyRecordId: row.id,
        counterpartCustodyRecordId: row.id,
        counterpartCustodyEventId: sourceEvent.id,
      },
    });
  }

  return {
    record: destination as unknown as CustodyRow,
    event: destEvent,
    before: row,
    sourceRecord: updatedSource as unknown as CustodyRow,
  };
}

// ── RECEIVE ──────────────────────────────────────────────────────────────

/**
 * Registers a new parcel into warehouse custody. This does NOT touch
 * InventoryItem.currentStock or InventoryBatch.quantity — the purchasing
 * workflow (services/inventory/purchasing.ts, owned by WS-E) is what brings
 * new stock value into existence and writes its own
 * InventoryCustodyRecord(WAREHOUSE) + InventoryCustodyEvent(RECEIVE) inside
 * ONE approvePurchaseInvoice() transaction per contract §2.5. This function
 * is the standalone primitive for custody-only receipts (e.g. registering
 * QR tracking on stock that predates this module, or a manual "found/
 * recovered parcel" intake) — no route in this task's scope calls it
 * directly; see this workstream's final report.
 */
export async function receiveIntoWarehouse(args: CustodyActorContext & {
  itemId: string;
  batchId?: string | null;
  quantity: number;
  qrCode?: string | null;
}): Promise<{ record: CustodyRow; event: { id: string } }> {
  return prisma.$transaction(async (tx) => {
    const item = await tx.inventoryItem.findFirst({ where: { id: args.itemId, siteId: args.siteId } });
    if (!item) throw new CustodyServiceError('ITEM_NOT_FOUND', 'Inventory item not found in this site', 404);

    if (args.batchId) {
      const batch = await tx.inventoryBatch.findFirst({ where: { id: args.batchId, siteId: args.siteId } });
      if (!batch) throw new CustodyServiceError('BATCH_NOT_FOUND', 'Batch not found in this site', 404);
    }

    return receiveIntoWarehouseInTx(tx, {
      siteId: args.siteId,
      itemId: args.itemId,
      batchId: args.batchId ?? null,
      quantity: args.quantity,
      actorUserId: args.actorUserId,
      qrCode: args.qrCode ?? null,
    });
  });
}

/**
 * Transaction-scoped RECEIVE writer — the `tx` entry point
 * services/inventory/purchasing.ts's own `recordPurchaseReceiptCustody`
 * docblock asked for ("if/when WS-C's custodyService.ts grows a
 * transaction-scoped entry point (e.g. receiveIntoWarehouseInTx(tx, ...)),
 * reconciling is a one-function change"). `receiveIntoWarehouse` above is
 * now a thin validate-then-delegate wrapper around it, and
 * EPIC-05-CUSTODY-QUANTITY-001's stock->custody bridge
 * (assignWarehouseStockToStaff, below) is its second caller — so the
 * WAREHOUSE-record + RECEIVE-event pair is written by ONE function rather
 * than being re-inlined a third time.
 *
 * DELIBERATELY VALIDATES NOTHING. The caller must ALREADY have proven, in
 * this same transaction, that `itemId` (and `batchId`, when given) belong to
 * `siteId`: `receiveIntoWarehouse` does it with its own findFirst pair
 * above, and `assignWarehouseStockToStaff` does it with the `FOR UPDATE`
 * locked read it must take anyway. Re-reading the item here would be a
 * redundant round-trip inside an already-serialized transaction, not an
 * extra safety net.
 *
 * Never touches InventoryItem.currentStock or InventoryBatch.quantity — a
 * RECEIVE registers custody over stock the site already owns; it does not
 * bring stock into existence (see this file's header, invariant #4).
 */
export async function receiveIntoWarehouseInTx(
  tx: TxClient,
  args: {
    siteId: string;
    itemId: string;
    batchId?: string | null;
    quantity: number;
    actorUserId: string;
    /** Caller-controlled parcel code. Defaults to a fresh `NM-<uuid>`. */
    qrCode?: string | null;
    /** Free-text provenance on the RECEIVE event (e.g. `purchase_invoice:<id>`). */
    reason?: string | null;
    /**
     * EPIC-05-INV-WAREHOUSE-001 — concrete physical InventoryLocation this
     * parcel lands in. DELIBERATELY VALIDATES NOTHING, same contract as
     * itemId/batchId above: the caller must already have resolved this in
     * this same transaction via
     * services/inventory/locationService.ts#resolveReceivingLocationInTx.
     * Omitted (or null) for a materialization that is not a genuine physical
     * receipt into a knowable location (e.g. the stock->custody bridges
     * below, which either move the parcel out again in the same
     * transaction or are backing previously-unattributed stock) — never
     * fabricated after the fact.
     */
    locationId?: string | null;
  },
): Promise<{ record: CustodyRow; event: { id: string } }> {
  const record = await tx.inventoryCustodyRecord.create({
    data: {
      siteId: args.siteId,
      itemId: args.itemId,
      batchId: args.batchId ?? null,
      qrCode: args.qrCode ?? generateParcelQrCode(),
      location: 'WAREHOUSE',
      physicalLocationId: args.locationId ?? null,
      custodianUserId: null,
      quantity: args.quantity,
      isActive: true,
      lastEventAt: new Date(),
    },
  });

  const event = await tx.inventoryCustodyEvent.create({
    data: {
      siteId: args.siteId,
      custodyRecordId: record.id,
      itemId: args.itemId,
      batchId: args.batchId ?? null,
      type: 'RECEIVE',
      fromLocation: null,
      fromCustodianUserId: null,
      toLocation: 'WAREHOUSE',
      toCustodianUserId: null,
      quantity: args.quantity,
      reason: args.reason ?? null,
      actorUserId: args.actorUserId,
    },
    select: { id: true },
  });

  return { record: record as unknown as CustodyRow, event };
}

// ── TRANSFER (staff assignment) ─────────────────────────────────────────

export async function transferCustody(args: CustodyActorContext & {
  custodyRecordIds: string[];
  toCustodianUserId: string;
  isOverride?: boolean;
  overrideReason?: string | null;
  /**
   * Optional per-record partial-quantity map, keyed by the SOURCE custody
   * record id. A missing entry (or a value equal to the record's current
   * quantity) is a full transfer, byte-identical to before this field
   * existed. A smaller value splits that record — see
   * applyTransferOrSplit()'s own header for the full contract.
   */
  quantities?: Record<string, number>;
}): Promise<CustodyMutationResult[]> {
  const results = await runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction((tx) =>
      applyMovementOrSplit(tx, args, id, 'TRANSFER', { location: 'STAFF', custodianUserId: args.toCustodianUserId }, args.quantities?.[id], {
        isOverride: args.isOverride,
        overrideReason: args.overrideReason,
      }),
    ),
  );
  await notifyAssignedCustodian(args, results, args.toCustodianUserId, 'TRANSFER');
  return results;
}

/**
 * EPIC-05-NOTIF-001 — tell the new holder, AFTER the fact.
 *
 * Called only once every parcel's own transaction has committed (runBatch has
 * resolved), and only with the ids that actually succeeded, so a rejected
 * transition never produces a notification and a partially-successful batch
 * notifies about exactly the parcels that moved. It cannot throw: the
 * notification path swallows its own infrastructure errors, because a failed
 * nudge must never surface as a failed hand-off.
 *
 * The custody state machine is untouched by this — no state is written here
 * and nothing about the transition depends on the notification's outcome.
 *
 * Uses each succeeded result's `record.id` — not `custodyRecordId` — as the
 * notified id. They are identical for every non-split mutation (the record
 * that moved keeps its own id), but a quantity split (applyTransferOrSplit)
 * returns the NEW destination record as `record` while `custodyRecordId`
 * stays the original SOURCE id; the recipient must be notified about (and
 * linked to) the destination parcel they actually now hold, never the
 * reduced source remainder they never touched.
 */
async function notifyAssignedCustodian(
  ctx: CustodyActorContext,
  results: CustodyMutationResult[],
  recipientUserId: string,
  kind: CustodyAssignmentKind,
): Promise<void> {
  const succeeded = results
    .filter((r): r is Extract<CustodyMutationResult, { ok: true }> => r.ok)
    .map((r) => r.record.id);
  if (succeeded.length === 0) return;
  await notifyCustodyAssignment({
    siteId: ctx.siteId,
    recipientUserId,
    actorUserId: ctx.actorUserId,
    kind,
    succeededCustodyRecordIds: succeeded,
  });
}

// ── PHYSICAL LOCATION TRANSFER (EPIC-05-INV-TRANSFER-001) ───────────────

export type LocationTransferResult = {
  /** The custody record id the caller named — always the SOURCE record. */
  custodyRecordId: string;
  sourceRecordId: string;
  /** Same as sourceRecordId for a full move; a NEW record id for a split. */
  destinationRecordId: string;
  fromLocationId: string;
  toLocationId: string;
  quantity: number;
  eventId: string;
  replayed: boolean;
};

type LocationTransferEventForReplay = {
  id: string;
  fromPhysicalLocationId: string | null;
  toPhysicalLocationId: string | null;
  quantity: number;
  reason: string | null;
  peerCustodyRecordId: string | null;
  requestId: string | null;
};

function conflictingReplay(): never {
  throw new CustodyServiceError(
    'LOCATION_TRANSFER_REQUEST_ID_CONFLICT',
    'This requestId was already used with a different source, destination or quantity',
    409,
  );
}

/**
 * Answers a requestId replay with the already-applied transfer, or refuses a
 * key reuse. Checked BEFORE any state validation (see transferPhysicalLocation)
 * so a retry submitted AFTER the source record has already moved is still
 * recognized as the same command rather than rejected as stale — the row's
 * CURRENT physicalLocationId is irrelevant to a replay decision, only the
 * persisted event matters.
 *
 * `existingEvent` is always looked up by (sourceRecordId, requestId) at every
 * call site (the fast path, the in-tx check, and the P2002 race handler all
 * key on the caller-named `custodyRecordId`), so for a SPLIT transfer it is
 * always the SOURCE event — structurally recognizable because the source
 * record never moves (`fromPhysicalLocationId === toPhysicalLocationId`;
 * a full transfer can never have this shape, since
 * LOCATION_TRANSFER_SAME_LOCATION rejects fromLocationId === toLocationId
 * up front). The source event's own `toPhysicalLocationId` therefore does
 * NOT carry the real destination — only the paired DESTINATION event
 * (`peerCustodyRecordId`) does — so a split replay must fetch that peer
 * event to validate the caller's requested destination and to return the
 * SAME result shape applySplitLocationTransfer's non-replay path returns
 * (destinationRecordId + eventId both from the destination side).
 */
async function replayLocationTransferOrThrow(
  sourceRecordId: string,
  existingEvent: LocationTransferEventForReplay,
  args: { fromLocationId: string; toLocationId: string; quantity?: number },
): Promise<LocationTransferResult> {
  const isSplitSource =
    existingEvent.peerCustodyRecordId !== null &&
    existingEvent.fromPhysicalLocationId === existingEvent.toPhysicalLocationId;

  if (!isSplitSource) {
    if (
      existingEvent.fromPhysicalLocationId !== args.fromLocationId ||
      existingEvent.toPhysicalLocationId !== args.toLocationId ||
      (args.quantity !== undefined && args.quantity !== existingEvent.quantity)
    ) {
      conflictingReplay();
    }
    return {
      custodyRecordId: sourceRecordId,
      sourceRecordId,
      destinationRecordId: sourceRecordId,
      fromLocationId: existingEvent.fromPhysicalLocationId as string,
      toLocationId: existingEvent.toPhysicalLocationId as string,
      quantity: existingEvent.quantity,
      eventId: existingEvent.id,
      replayed: true,
    };
  }

  const destinationRecordId = existingEvent.peerCustodyRecordId as string;
  // The winning transaction that wrote this SOURCE event wrote its paired
  // DESTINATION event in the very same transaction (applySplitLocationTransfer),
  // so by the time this SOURCE event is visible to us at all, its peer is
  // guaranteed already committed too — safe to read with the root `prisma`
  // client even from inside another transaction's replay check.
  const destEvent = existingEvent.requestId
    ? await prisma.inventoryCustodyEvent.findUnique({
        where: { custodyRecordId_requestId: { custodyRecordId: destinationRecordId, requestId: existingEvent.requestId } },
      })
    : null;
  if (!destEvent) conflictingReplay();

  if (
    existingEvent.fromPhysicalLocationId !== args.fromLocationId ||
    destEvent.toPhysicalLocationId !== args.toLocationId ||
    (args.quantity !== undefined && args.quantity !== existingEvent.quantity)
  ) {
    conflictingReplay();
  }

  return {
    custodyRecordId: sourceRecordId,
    sourceRecordId,
    destinationRecordId,
    fromLocationId: existingEvent.fromPhysicalLocationId as string,
    toLocationId: destEvent.toPhysicalLocationId as string,
    quantity: existingEvent.quantity,
    eventId: destEvent.id,
    replayed: true,
  };
}

/** Full-quantity move: the SAME record's physicalLocationId changes in place. */
async function applyFullLocationTransfer(
  tx: TxClient,
  ctx: CustodyActorContext,
  row: CustodyRow,
  toLocationId: string,
  requestId: string | null,
  reason: string | null,
): Promise<LocationTransferResult> {
  const fromLocationId = row.physicalLocationId as string;

  await tx.inventoryCustodyRecord.update({
    where: { id: row.id },
    data: { physicalLocationId: toLocationId, lastEventAt: new Date() },
  });

  const event = await tx.inventoryCustodyEvent.create({
    data: {
      siteId: ctx.siteId,
      custodyRecordId: row.id,
      itemId: row.itemId,
      batchId: row.batchId,
      type: 'LOCATION_TRANSFER',
      // The logical custody state never changes — only the physical shelf
      // does. fromLocation/toLocation stay 'WAREHOUSE' on both sides.
      fromLocation: row.location,
      fromCustodianUserId: null,
      toLocation: row.location,
      toCustodianUserId: null,
      fromPhysicalLocationId: fromLocationId,
      toPhysicalLocationId: toLocationId,
      quantity: row.quantity,
      reason,
      requestId,
      actorUserId: ctx.actorUserId,
    },
    select: { id: true },
  });

  return {
    custodyRecordId: row.id,
    sourceRecordId: row.id,
    destinationRecordId: row.id,
    fromLocationId,
    toLocationId,
    quantity: row.quantity,
    eventId: event.id,
    replayed: false,
  };
}

/**
 * Partial-quantity move: mirrors applyMovementOrSplit's split shape exactly
 * (reduce the source in place, create a new destination record with a fresh
 * QR, write two correlated events) but moves `physicalLocationId` rather than
 * `custodianUserId`/`location` — the logical custody state stays WAREHOUSE on
 * BOTH the source and the new destination record.
 *
 * `reason` (the operator's free text, if any) is written verbatim into BOTH
 * events — it is NOT the correlation channel. Correlation between the two
 * events lives in `peerCustodyRecordId` instead (each event names the
 * OTHER record's id), so a requestId replay of the SOURCE event can recover
 * the real destination location without having to parse `reason` (controller
 * review round 1 — see replayLocationTransferOrThrow's header for why the
 * prior `reason`-embedded correlation made a partial-transfer replay fail
 * closed).
 */
async function applySplitLocationTransfer(
  tx: TxClient,
  ctx: CustodyActorContext,
  row: CustodyRow,
  toLocationId: string,
  qty: number,
  requestId: string | null,
  reason: string | null,
): Promise<LocationTransferResult> {
  const fromLocationId = row.physicalLocationId as string;
  const remaining = subRound(row.quantity, qty, SCALE.quantity);

  await tx.inventoryCustodyRecord.update({
    where: { id: row.id },
    data: { quantity: remaining, lastEventAt: new Date() },
  });

  const destinationRecord = await tx.inventoryCustodyRecord.create({
    data: {
      siteId: ctx.siteId,
      itemId: row.itemId,
      batchId: row.batchId,
      qrCode: generateParcelQrCode(),
      location: 'WAREHOUSE',
      physicalLocationId: toLocationId,
      custodianUserId: null,
      quantity: qty,
      isActive: true,
      lastEventAt: new Date(),
    },
  });

  // Source event: never moved location-wise, documents only the quantity
  // that left it. Correlation to its paired destination event now lives in
  // `peerCustodyRecordId` (controller review round 1) so `reason` is free to
  // carry the operator's own text on BOTH sides, exactly like a full
  // transfer already persists it in `reason` directly.
  await tx.inventoryCustodyEvent.create({
    data: {
      siteId: ctx.siteId,
      custodyRecordId: row.id,
      itemId: row.itemId,
      batchId: row.batchId,
      type: 'LOCATION_TRANSFER',
      fromLocation: row.location,
      toLocation: row.location,
      fromPhysicalLocationId: fromLocationId,
      toPhysicalLocationId: fromLocationId,
      quantity: qty,
      reason,
      peerCustodyRecordId: destinationRecord.id,
      requestId,
      actorUserId: ctx.actorUserId,
    },
    select: { id: true },
  });

  const destEvent = await tx.inventoryCustodyEvent.create({
    data: {
      siteId: ctx.siteId,
      custodyRecordId: destinationRecord.id,
      itemId: row.itemId,
      batchId: row.batchId,
      type: 'LOCATION_TRANSFER',
      fromLocation: row.location,
      toLocation: row.location,
      fromPhysicalLocationId: fromLocationId,
      toPhysicalLocationId: toLocationId,
      quantity: qty,
      reason,
      peerCustodyRecordId: row.id,
      requestId,
      actorUserId: ctx.actorUserId,
    },
    select: { id: true },
  });

  return {
    custodyRecordId: row.id,
    sourceRecordId: row.id,
    destinationRecordId: destinationRecord.id,
    fromLocationId,
    toLocationId,
    quantity: qty,
    eventId: destEvent.id,
    replayed: false,
  };
}

/**
 * Physical InventoryLocation -> InventoryLocation transfer WITHIN warehouse
 * custody — EPIC-05-INV-TRANSFER-001. Distinct from transferCustody() above
 * (which moves stock OUT of the warehouse to a person): this NEVER changes
 * `InventoryCustodyRecord.location` (it stays 'WAREHOUSE') and NEVER touches
 * `InventoryItem.currentStock` / `InventoryBatch.quantity` / any
 * `InventoryTransaction` — this is a pure physical-attribution move, not a
 * stock-out-then-stock-in. The site-wide accounting total before and after
 * is exactly equal by construction: nothing here writes to any of those
 * three surfaces.
 *
 * CONTRACT:
 * - The record named by `custodyRecordId` must currently be WAREHOUSE custody
 *   (LOCATION_TRANSFER_NOT_WAREHOUSE_CUSTODY otherwise — a parcel held by a
 *   person has no physicalLocationId to move).
 * - It must have a KNOWN physicalLocationId (LOCATION_TRANSFER_SOURCE_LOCATION_UNKNOWN
 *   otherwise — an unattributed warehouse parcel cannot honestly be said to
 *   move FROM anywhere; never fabricated).
 * - `fromLocationId` must equal the record's CURRENT physicalLocationId,
 *   checked AFTER the row's FOR UPDATE lock (LOCATION_TRANSFER_SOURCE_MISMATCH
 *   otherwise) — this is what makes two concurrent transfers of the same
 *   parcel to different destinations resolve to exactly one winner: the
 *   loser's stale `fromLocationId` no longer matches the just-moved row.
 * - `toLocationId` must be an ACTIVE location in the same site
 *   (LOCATION_TRANSFER_DESTINATION_NOT_FOUND / _DESTINATION_INACTIVE — cross-
 *   site is indistinguishable from not-found, same as every other site-
 *   scoped lookup in this file). The SOURCE location's active/inactive state
 *   is deliberately NEVER checked here — an inactive location may still be
 *   drained (EPIC-05-INV-TRANSFER-001 spec §13's documented cleanup/
 *   evacuation contract), matching the fact that deactivating a location only
 *   ever gates NEW receipts (resolveReceivingLocationInTx), never freezes
 *   existing custody already sitting there.
 * - `fromLocationId === toLocationId` is refused (LOCATION_TRANSFER_SAME_LOCATION).
 * - A SERIALIZED unit must move as one whole indivisible parcel — same
 *   restriction applyMovementOrSplit enforces for a staff transfer.
 * - Quantity defaults to the record's full current quantity. A smaller value
 *   splits the record exactly like applyMovementOrSplit (see
 *   applySplitLocationTransfer's own header).
 *
 * CONCURRENCY: identical pattern to every other mutation in this file —
 * `lockCustodyRecord` takes the row's FOR UPDATE lock before anything reads
 * or decides on its current physicalLocationId/quantity, so two concurrent
 * partial transfers of the same parcel serialize on this exact row and can
 * never together move more than its quantity.
 *
 * IDEMPOTENCY: an optional `requestId` (same shape as
 * assignWarehouseStockToStaff's — 8-64 chars of [A-Za-z0-9_-]) is checked
 * against `InventoryCustodyEvent`'s `@@unique([custodyRecordId, requestId])`
 * constraint. An early check answers an obvious retry without taking the
 * lock; the constraint itself (caught as P2002) is the race-safe backstop for
 * two concurrent identical retries. A replay must match the ORIGINAL
 * fromLocationId/toLocationId/quantity exactly, or it fails closed as
 * LOCATION_TRANSFER_REQUEST_ID_CONFLICT rather than silently succeeding for a
 * different command reusing the same key — see replayLocationTransferOrThrow's
 * own header for how this is decided for a PARTIAL (split) transfer, whose
 * SOURCE event alone cannot answer it (controller review round 1).
 *
 * OPERATOR REASON (controller review round 1): `args.reason` is persisted
 * verbatim into BOTH events a split writes (source and destination), not
 * only the single event a full transfer writes — see
 * applySplitLocationTransfer's own header.
 */
export async function transferPhysicalLocation(
  args: CustodyActorContext & {
    custodyRecordId: string;
    fromLocationId: string;
    toLocationId: string;
    quantity?: number;
    requestId?: string | null;
    reason?: string | null;
  },
): Promise<LocationTransferResult> {
  const requestId = args.requestId ?? null;
  if (requestId !== null && !REQUEST_ID_PATTERN.test(requestId)) {
    throw new CustodyServiceError(
      'LOCATION_TRANSFER_REQUEST_ID_CONFLICT',
      'requestId must be 8-64 characters of [A-Za-z0-9_-]',
      400,
    );
  }
  if (args.fromLocationId === args.toLocationId) {
    throw new CustodyServiceError('LOCATION_TRANSFER_SAME_LOCATION', 'Source and destination location must differ', 400);
  }

  // Fast path — an obvious retry never re-enters the transaction. The P2002
  // handler below covers the genuine race (two retries in flight at once).
  if (requestId) {
    const existing = await prisma.inventoryCustodyEvent.findUnique({
      where: { custodyRecordId_requestId: { custodyRecordId: args.custodyRecordId, requestId } },
    });
    if (existing) return await replayLocationTransferOrThrow(args.custodyRecordId, existing, args);
  }

  return prisma.$transaction(async (tx) => {
    const row = await lockCustodyRecord(tx, args.custodyRecordId, args.siteId);

    // Replay check FIRST, before any state validation below — a retry
    // submitted after the row has already moved must still be recognized as
    // the same command, not rejected as stale (see this function's header).
    if (requestId) {
      const existingEvent = await tx.inventoryCustodyEvent.findUnique({
        where: { custodyRecordId_requestId: { custodyRecordId: row.id, requestId } },
      });
      if (existingEvent) return await replayLocationTransferOrThrow(row.id, existingEvent, args);
    }

    if (row.location !== 'WAREHOUSE') {
      throw new CustodyServiceError(
        'LOCATION_TRANSFER_NOT_WAREHOUSE_CUSTODY',
        'Only warehouse-held custody can be moved between physical locations',
        409,
      );
    }
    if (!row.physicalLocationId) {
      throw new CustodyServiceError(
        'LOCATION_TRANSFER_SOURCE_LOCATION_UNKNOWN',
        'This parcel has no known physical location to transfer from',
        409,
      );
    }
    if (row.physicalLocationId !== args.fromLocationId) {
      throw new CustodyServiceError(
        'LOCATION_TRANSFER_SOURCE_MISMATCH',
        'This parcel is no longer at the expected source location',
        409,
      );
    }

    const destination = await tx.inventoryLocation.findFirst({
      where: { id: args.toLocationId, siteId: args.siteId },
    });
    if (!destination) {
      throw new CustodyServiceError('LOCATION_TRANSFER_DESTINATION_NOT_FOUND', 'Destination location not found in this site', 404);
    }
    if (!destination.isActive) {
      throw new CustodyServiceError(
        'LOCATION_TRANSFER_DESTINATION_INACTIVE',
        'Destination location is inactive and cannot receive a transfer',
        409,
      );
    }

    const qty = args.quantity ?? row.quantity;
    if (!(typeof qty === 'number' && Number.isFinite(qty)) || qty <= 0) {
      throw new CustodyServiceError('INVALID_TRANSFER_QUANTITY', 'Transfer quantity must be a number greater than zero', 400);
    }
    if (qty > row.quantity) {
      throw new CustodyServiceError('INVALID_TRANSFER_QUANTITY', 'Transfer quantity exceeds the quantity available at this location', 400);
    }

    const item = await tx.inventoryItem.findUniqueOrThrow({
      where: { id: row.itemId },
      select: { trackingType: true, unit: true, consumptionUnit: { select: { allowsFractionalQuantity: true } } },
    });
    if (item.trackingType === 'SERIALIZED' && qty !== row.quantity) {
      throw new CustodyServiceError('SERIALIZED_CUSTODY_NOT_SPLITTABLE', 'A serialized unit cannot be partially transferred', 409);
    }
    // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect D) — a partial physical-
    // location split creates a new custody record at `qty`, exactly like
    // applyMovementOrSplit's own split; same precision contract applies.
    if (qty !== row.quantity) {
      try {
        assertQuantityPrecision(qty, item);
      } catch (err) {
        if (err instanceof QuantityPrecisionInvalidError) {
          throw new CustodyServiceError('INVENTORY_QUANTITY_PRECISION_INVALID', err.message, 400);
        }
        throw err;
      }
    }

    try {
      if (qty === row.quantity) {
        return await applyFullLocationTransfer(tx, args, row, destination.id, requestId, args.reason ?? null);
      }
      return await applySplitLocationTransfer(tx, args, row, destination.id, qty, requestId, args.reason ?? null);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && requestId) {
        const raced = await tx.inventoryCustodyEvent.findUnique({
          where: { custodyRecordId_requestId: { custodyRecordId: row.id, requestId } },
        });
        if (raced) return await replayLocationTransferOrThrow(row.id, raced, args);
      }
      throw err;
    }
  });
}

// ── STOCK -> CUSTODY BRIDGE (EPIC-05-CUSTODY-QUANTITY-001) ───────────────

/**
 * `qrCode` prefix for a parcel materialized by assignWarehouseStockToStaff().
 * Distinct from `NM-` (generateParcelQrCode) and `PI-` (purchasing.ts) so a
 * parcel's provenance is readable straight off its code, and — more
 * importantly — so a client-supplied `requestId` can never be crafted to
 * collide with a code minted by either of those two paths.
 */
const STOCK_ASSIGNMENT_QR_PREFIX = 'SA-';

/** Conservative shape for a client-supplied idempotency key. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type AssignableWarehouseStock = {
  itemId: string;
  trackingType: string;
  currentStock: number;
  heldOutsideWarehouse: number;
  warehouseCustodyQuantity: number;
  /** currentStock - held - warehouseCustody, clamped at 0. */
  unmaterializedWarehouseStock: number;
  /**
   * Whether POST /inventory/custody/assign-from-stock may be used for this
   * item at all.
   *
   * EPIC-05-CUSTODY-QUANTITY-001 shipped this as `trackingType === 'QUANTITY'`,
   * because a lot/serial parcel's identity IS its batch and there was no way
   * to decide WHICH lot an anonymous `currentStock` remainder belongs to
   * without inventing one. EPIC-05-TRACE-UNIT-001 removes that dead end
   * WITHOUT inventing anything: the caller now NAMES the batch (see `lots`
   * below), so the lot identity is supplied rather than guessed, and it is
   * carried onto the materialized parcel's own `batchId`. Never flattened.
   *
   * True here means "the bridge is reachable for this item"; `lots` says which
   * concrete parcels it may draw from, and is always empty for QUANTITY.
   */
  assignableFromStock: boolean;
  /**
   * EPIC-05-TRACE-UNIT-001 — the lot/serial parcels this item can currently
   * materialize custody from, each with the amount that is still unbacked.
   * Empty for a QUANTITY item (its stock is anonymous by design) and empty for
   * a LOT/SERIALIZED item whose batches are all already fully materialized,
   * expired, or not `active`.
   */
  lots: AssignableLot[];
};

/** One batch offered to the lot-aware assignment path. */
export type AssignableLot = {
  batchId: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
  status: string;
  /** InventoryBatch.quantity — what remains of this parcel. */
  batchQuantity: number;
  /** Active custody quantity already carried against this batch. */
  custodyQuantity: number;
  /** batchQuantity - custodyQuantity, clamped at 0 — and never more than the
   * item's own unmaterialized remainder (see computeUnmaterializedBatchStock). */
  unmaterializedQuantity: number;
  /**
   * Reported so the UI can show WHY a lot is not offered rather than silently
   * omitting it. An expired lot is refused by the write path through the
   * SAME canonical guard CONSUME uses (batchService#assertBatchUsable), so
   * this flag and that refusal can never disagree.
   */
  isExpired: boolean;
  /** False when expired, not `active`, or nothing is left to materialize. */
  assignable: boolean;
};

/**
 * EPIC-05-CUSTODY-QUANTITY-002 — exported so `routes/inventory.ts`'s plain
 * stock-OUT transaction can compute the same `unallocated warehouse stock`
 * ceiling this file's own assignment path enforces (see
 * `assignWarehouseStockToStaff` above), instead of duplicating the
 * `groupBy` arithmetic. Called there the same way it is called here: inside
 * the transaction, AFTER the item's `FOR UPDATE` lock, so the read is of the
 * lock holder's own consistent snapshot, not a stale one.
 */
export async function readCustodyQuantities(
  // Structural, not `TxClient`: this read is called BOTH from inside the
  // assignment transaction (where it must see the lock holder's own writes)
  // and standalone from the read-only probe, and the two clients differ only
  // in the methods this function never touches.
  client: Pick<TxClient, 'inventoryCustodyRecord'>,
  siteId: string,
  itemId: string,
): Promise<{ heldOutsideWarehouse: number; warehouseCustodyQuantity: number }> {
  const grouped = await client.inventoryCustodyRecord.groupBy({
    by: ['location'],
    where: { siteId, itemId, isActive: true },
    _sum: { quantity: true },
  });
  let heldOutsideWarehouse = 0;
  let warehouseCustodyQuantity = 0;
  for (const row of grouped) {
    const qty = row._sum.quantity ?? 0;
    if (row.location === 'WAREHOUSE') warehouseCustodyQuantity += qty;
    else heldOutsideWarehouse += qty;
  }
  return { heldOutsideWarehouse, warehouseCustodyQuantity };
}

/**
 * EPIC-05-TRACE-UNIT-001 — active custody quantity carried against ONE batch.
 * Structural client for the same reason readCustodyQuantities above is: called
 * both inside the assignment transaction (where it must see the lock holder's
 * own writes) and standalone from the read-only probe.
 */
async function readBatchCustodyQuantities(
  client: Pick<TxClient, 'inventoryCustodyRecord'>,
  siteId: string,
  itemId: string,
): Promise<Map<string, number>> {
  const grouped = await client.inventoryCustodyRecord.groupBy({
    by: ['batchId'],
    where: { siteId, itemId, isActive: true, batchId: { not: null } },
    _sum: { quantity: true },
  });
  const byBatch = new Map<string, number>();
  for (const row of grouped) {
    if (!row.batchId) continue;
    byBatch.set(row.batchId, row._sum.quantity ?? 0);
  }
  return byBatch;
}

/**
 * GET /inventory/custody/assignable-stock/:itemId — read-only eligibility
 * probe for the stock->custody bridge. Site-scoped by the `itemId +
 * siteId` findFirst below: an item from another site is ITEM_NOT_FOUND,
 * never a zero-valued row that would leak its existence.
 *
 * NOT a substitute for the write path's own re-derivation: this number is
 * read outside any lock and is stale the instant it is returned. The
 * authoritative check is the one assignWarehouseStockToStaff() performs
 * inside its transaction, after taking the item's FOR UPDATE lock.
 */
export async function getAssignableWarehouseStock(args: {
  siteId: string;
  itemId: string;
}): Promise<AssignableWarehouseStock> {
  const item = await prisma.inventoryItem.findFirst({
    where: { id: args.itemId, siteId: args.siteId },
    select: { id: true, currentStock: true, trackingType: true },
  });
  if (!item) throw new CustodyServiceError('ITEM_NOT_FOUND', 'Inventory item not found in this site', 404);

  const { heldOutsideWarehouse, warehouseCustodyQuantity } = await readCustodyQuantities(
    prisma,
    args.siteId,
    args.itemId,
  );

  const unmaterializedWarehouseStock = computeUnmaterializedWarehouseStock({
    currentStock: item.currentStock,
    heldOutsideWarehouse,
    warehouseCustodyQuantity,
  });

  const lots =
    item.trackingType === 'QUANTITY'
      ? []
      : await readAssignableLots(args.siteId, args.itemId, unmaterializedWarehouseStock);

  return {
    itemId: item.id,
    trackingType: item.trackingType,
    currentStock: item.currentStock,
    heldOutsideWarehouse,
    warehouseCustodyQuantity,
    unmaterializedWarehouseStock,
    // EPIC-05-TRACE-UNIT-001: reachable for every tracking type now. For
    // LOT/SERIALIZED the caller must additionally name one of `lots` — the
    // identity is supplied, never inferred from an anonymous remainder.
    assignableFromStock: true,
    lots,
  };
}

/**
 * The lot/serial parcels an item can currently materialize custody from.
 *
 * READ-ONLY AND UNLOCKED, exactly like the probe that calls it: every number
 * here is stale the instant it is returned, and the authoritative decision is
 * the one assignWarehouseStockToStaff() re-derives inside its transaction
 * after taking the item's FOR UPDATE lock. This exists to decide what the
 * assignment UI may OFFER, not to authorize anything.
 *
 * `itemUnmaterialized` clamps every lot's offer: a lot may never offer more
 * than the ITEM as a whole still has unbacked, which is what keeps the sum of
 * all offers from exceeding `currentStock` when the two columns have drifted
 * (see stockAvailability.ts#computeUnmaterializedBatchStock).
 */
async function readAssignableLots(
  siteId: string,
  itemId: string,
  itemUnmaterialized: number,
): Promise<AssignableLot[]> {
  const [batches, custodyByBatch] = await Promise.all([
    prisma.inventoryBatch.findMany({
      where: { siteId, itemId, quantity: { gt: 0 } },
      select: { id: true, lotNo: true, serialNo: true, expiryDate: true, status: true, quantity: true },
      orderBy: [{ expiryDate: 'asc' }, { receivedAt: 'asc' }],
    }),
    readBatchCustodyQuantities(prisma, siteId, itemId),
  ]);

  const now = new Date();
  return batches.map((batch) => {
    const custodyQuantity = custodyByBatch.get(batch.id) ?? 0;
    const batchRemainder = computeUnmaterializedBatchStock({
      batchQuantity: batch.quantity,
      batchCustodyQuantity: custodyQuantity,
    });
    const unmaterializedQuantity = Math.min(batchRemainder, itemUnmaterialized);
    const expired = isExpired(batch, now);
    return {
      batchId: batch.id,
      lotNo: batch.lotNo,
      serialNo: batch.serialNo,
      expiryDate: batch.expiryDate,
      status: batch.status,
      batchQuantity: batch.quantity,
      custodyQuantity,
      unmaterializedQuantity,
      isExpired: expired,
      assignable: unmaterializedQuantity > 0 && !expired && batch.status === 'active',
    };
  });
}

export type StockAssignmentResult = {
  custodyRecordId: string;
  itemId: string;
  /**
   * EPIC-05-TRACE-UNIT-001 — the lot/serial parcel the materialized custody
   * record was attributed to, or null for QUANTITY stock (which has no
   * per-parcel identity by design). Echoed back so the caller can prove the
   * lot identity survived the assignment without a second read.
   */
  batchId: string | null;
  quantity: number;
  toCustodianUserId: string;
  /**
   * True when this call was a REPLAY of an already-applied assignment,
   * matched on (siteId, qrCode) derived from the caller's `requestId` —
   * nothing new was written. See "IDEMPOTENCY" in the header below.
   */
  replayed: boolean;
};

/**
 * EPIC-05-CUSTODY-QUANTITY-001 — assigns QUANTITY-tracked warehouse stock
 * that has NO custody record backing it directly to a staff member, by
 * materializing exactly the assigned quantity into custody on the way.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
 * Production (Gebze Dis Dunyasi, "Magnetic Adhesive", barcode
 * 3617170250219) holds `currentStock = 120` with ZERO
 * InventoryCustodyRecord rows: every custody-record writer today is a
 * purchase-invoice approval, and this stock arrived through the manual
 * stock-in route / Excel import / an item's opening stock, none of which
 * write custody. Every custody mutation contract takes `custodyRecordIds`,
 * so there was literally nothing to name — the transfer modal correctly
 * reported "no eligible record" and the scan surfaces offered no custody
 * action. See stockAvailability.ts#computeUnmaterializedWarehouseStock for
 * the full provenance of that gap.
 *
 * ── LAZY MATERIALIZATION, NOT A BACKFILL ─────────────────────────────────
 * Nothing is materialized until an operator actually assigns. This call
 * creates ONE custody record carrying EXACTLY the assigned quantity, in
 * WAREHOUSE, with a RECEIVE event (so the parcel's history starts where the
 * stock physically was), then immediately moves that whole record to STAFF
 * through the ordinary `applyTransition` — the same evaluateTransition()
 * decision, the same assertCustodianInSite() cross-tenant guard, the same
 * TRANSFER event every record-based transfer writes — inside ONE
 * transaction. The warehouse REMAINDER is deliberately NOT materialized: it
 * stays exactly as it is today, implicit in `currentStock`, which is what
 * keeps `warehouseAvailableStock = currentStock - heldOutsideWarehouse`
 * (stockAvailability.ts) correct with no change to that contract. For the
 * production case above: 120 stays 120, one STAFF record of 10 appears, and
 * `warehouseAvailableStock` becomes 110.
 *
 * ── NO DOUBLE-SPEND, BY CONSTRUCTION ─────────────────────────────────────
 * The eligible quantity is `currentStock - heldOutsideWarehouse -
 * warehouseCustodyQuantity`: every unit already carried by an active custody
 * row is subtracted, so a unit is EITHER backed by a record (and moves
 * through the pre-existing `transferCustody` path) OR unbacked (and moves
 * through this one) — never both. The two contracts partition the stock;
 * they do not overlap.
 *
 * ── CONCURRENCY ──────────────────────────────────────────────────────────
 * The transaction's FIRST statement is `SELECT id FROM "InventoryItem"
 * WHERE id = $1 AND "siteId" = $2 FOR UPDATE` — the SAME row lock
 * routes/inventory.ts's stock-movement route takes, so this path is
 * serialized against concurrent stock in/out/adjustment as well as against
 * itself. Everything the eligibility decision reads (the item's
 * `currentStock`, the custody aggregate) is read AFTER that lock, inside
 * the transaction; under Postgres READ COMMITTED a waiter resumes with a
 * fresh snapshot once the holder commits, so the second of two racing
 * assignments always sees the first one's custody row. Two concurrent
 * requests for 8 against an eligible 10 therefore resolve as "first commits
 * 8, second re-derives 2 and is refused" — never 16. (The custody row this
 * call creates is brand new, so there is no existing custody row to lock;
 * the item row IS the serialization point, and it must be, because the
 * eligibility number is derived from `currentStock`.)
 *
 * ── IDEMPOTENCY ──────────────────────────────────────────────────────────
 * The repository has no general HTTP idempotency contract (the only
 * idempotency ledger, src/outbox/outboxIdempotency.ts, is internal to the
 * outbox dispatcher and keyed on a consumer contract, not on a user
 * request). Rather than introduce a new table, this path reuses the UNIQUE
 * constraint InventoryCustodyRecord ALREADY carries —
 * `@@unique([siteId, qrCode])` — by deriving the materialized parcel's
 * qrCode deterministically from an OPTIONAL caller-supplied `requestId`:
 * `SA-<requestId>`. A retry of the same logical request therefore collides
 * on that constraint instead of assigning a second time; the collision is
 * caught and answered with the ALREADY-APPLIED record and `replayed: true`.
 * A full move keeps the record's own qrCode, so the code survives on the
 * STAFF record and the constraint keeps holding afterwards. Omitting
 * `requestId` is allowed and preserves the pre-existing "no idempotency"
 * behaviour of every other custody mutation — the shipped UI always sends
 * one. A `requestId` binds the WHOLE logical command, not just the item: a
 * retry is only answered as a replay when the persisted STAFF record matches
 * the incoming request on itemId, quantity, AND toCustodianUserId together
 * (see replayOrThrow() below). A `requestId` that resolves to a parcel with
 * ANY of those three different — including the same item at a different
 * quantity, or the same item/quantity handed to a different recipient — is a
 * client error (ASSIGNMENT_REQUEST_ID_CONFLICT), not a silent replay of a
 * different command (controller-review fix, PR #576).
 *
 * ── WHAT THIS NEVER DOES ─────────────────────────────────────────────────
 * Never touches InventoryItem.currentStock (custody movement is not
 * consumption — this file's header, invariant #4), never writes an
 * InventoryTransaction, never creates a second stock ledger, and never
 * bypasses custodyStateMachine.
 *
 * ── LOT / SERIALIZED (EPIC-05-TRACE-UNIT-001) ────────────────────────────
 * EPIC-05-CUSTODY-QUANTITY-001 refused LOT/SERIALIZED outright, because an
 * anonymous `currentStock` remainder cannot be attributed to a lot without
 * inventing one. That reasoning is unchanged and still holds — so this path
 * does not infer a lot, it requires the caller to NAME one (`batchId`). The
 * identity is supplied, and it is carried onto the materialized parcel's own
 * `batchId`, so the lot survives the assignment and every later partial
 * split (applyMovementOrSplit copies `row.batchId` onto the destination).
 * Nothing is flattened and no lot is guessed.
 *
 * The eligible quantity for a named batch is the SMALLER of that batch's own
 * unbacked remainder and the item's — see
 * stockAvailability.ts#computeUnmaterializedBatchStock for why both clamps
 * are needed. An expired batch is refused through the SAME canonical guard
 * CONSUME uses (batchService#assertBatchUsable), with the same override
 * semantics, rather than a second expiry rule written here. A SERIALIZED
 * batch must be exactly one whole unbacked unit: a serialized custody record
 * of quantity > 1 is the very defect this task exists to remove, so a legacy
 * batch that is not a single unit is refused by name rather than materialized
 * into an invariant-violating parcel.
 */
export async function assignWarehouseStockToStaff(args: CustodyActorContext & {
  itemId: string;
  quantity: number;
  toCustodianUserId: string;
  requestId?: string | null;
  /**
   * EPIC-05-TRACE-UNIT-001 — REQUIRED for a LOT/SERIALIZED item, and REFUSED
   * for a QUANTITY one (whose stock carries no batch identity at all, so a
   * batchId here could only be a client-side mistake worth surfacing).
   */
  batchId?: string | null;
  /** Passed straight to batchService#assertBatchUsable for an expired batch. */
  overrideReason?: string | null;
}): Promise<StockAssignmentResult> {
  const { siteId, itemId, quantity, toCustodianUserId } = args;
  const requestedBatchId = args.batchId ?? null;

  if (!(typeof quantity === 'number' && Number.isFinite(quantity)) || quantity <= 0) {
    throw new CustodyServiceError(
      'INVALID_TRANSFER_QUANTITY',
      'Assignment quantity must be a number greater than zero',
      400,
    );
  }

  const requestId = args.requestId ?? null;
  if (requestId !== null && !REQUEST_ID_PATTERN.test(requestId)) {
    throw new CustodyServiceError(
      'ASSIGNMENT_REQUEST_ID_CONFLICT',
      'requestId must be 8-64 characters of [A-Za-z0-9_-]',
      400,
    );
  }
  const qrCode = requestId ? `${STOCK_ASSIGNMENT_QR_PREFIX}${requestId}` : generateParcelQrCode();

  /**
   * Answers a retry with the already-applied assignment, or refuses a key
   * reuse. A `requestId` binds ONE logical command — itemId, quantity, AND
   * toCustodianUserId all together, not just itemId — so a replay must prove
   * the persisted row matches the incoming request on all three before it is
   * safe to answer with `replayed: true`. A successful assignment's STAFF
   * record already carries the recipient in `custodianUserId` and the
   * assigned amount in `quantity` (see applyTransition), so those are
   * compared against the CALLER's own request, never substituted with a
   * fallback — manufacturing a match from the incoming payload would defeat
   * the whole point of proving equivalence (controller-review fix, PR #576).
   * Anything short of an exact match on all three — including a STAFF record
   * with a DIFFERENT quantity/recipient, or one that (unexpectedly) is not
   * even in STAFF location — fails closed as a conflict rather than being
   * treated as a replay.
   */
  const replayOrThrow = async (db: Pick<typeof prisma, 'inventoryCustodyRecord'> = prisma): Promise<StockAssignmentResult | null> => {
    if (!requestId) return null;
    const existing = await db.inventoryCustodyRecord.findFirst({
      where: { siteId, qrCode },
      select: { id: true, itemId: true, batchId: true, quantity: true, custodianUserId: true, location: true },
    });
    if (!existing) return null;
    if (existing.itemId !== itemId) {
      throw new CustodyServiceError(
        'ASSIGNMENT_REQUEST_ID_CONFLICT',
        'This requestId was already used for a different inventory item',
        409,
      );
    }
    if (
      existing.location !== 'STAFF' ||
      existing.quantity !== quantity ||
      existing.custodianUserId !== toCustodianUserId ||
      // EPIC-05-TRACE-UNIT-001: the LOT the command named is part of the
      // command. The same requestId, item, quantity and recipient but a
      // DIFFERENT lot is a different physical parcel leaving the warehouse,
      // so answering it as a replay would report success for an assignment
      // that never happened — the exact class of defect PR #576's controller
      // review fixed for quantity/recipient.
      existing.batchId !== requestedBatchId
    ) {
      throw new CustodyServiceError(
        'ASSIGNMENT_REQUEST_ID_CONFLICT',
        'This requestId was already used with a different quantity, recipient or lot',
        409,
      );
    }
    return {
      custodyRecordId: existing.id,
      itemId: existing.itemId,
      batchId: existing.batchId,
      quantity: existing.quantity,
      toCustodianUserId: existing.custodianUserId,
      replayed: true,
    };
  };

  // Fast path: an obvious retry never re-enters the transaction at all. The
  // P2002 handler below is what covers the genuine race (two retries in
  // flight at once) — this one only avoids the needless lock.
  const earlyReplay = await replayOrThrow();
  if (earlyReplay) return earlyReplay;

  let result: StockAssignmentResult;
  try {
    result = await prisma.$transaction(async (tx) => {
      // Serialization point — see "CONCURRENCY" above. Identical lock to the
      // one routes/inventory.ts takes before a stock movement, so the two
      // paths cannot interleave on the same item.
      const locked = await runWithAuditedRawSql(
        {
          registryKey: 'services/inventoryCustody',
          justification:
            'FOR UPDATE row lock on InventoryItem before warehouse quantity stock is materialized into ' +
            'custody and assigned. The statement pins "siteId" to the caller\'s resolved siteId in ' +
            'its own WHERE; zero rows raises ITEM_NOT_FOUND rather than reading another site\'s item.',
        },
        () =>
          tx.$queryRaw<{ id: string }[]>(
            Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${itemId} AND "siteId" = ${siteId} FOR UPDATE`,
          ),
      );
      if (locked.length === 0) {
        throw new CustodyServiceError('ITEM_NOT_FOUND', 'Inventory item not found in this site', 404);
      }

      // NoraStock hardening (documented deviation): a retry that was already in flight when the first attempt committed is answered
      // from the committed parcel INSIDE the item lock, before the stock-eligibility check. NoraMedi answered it only through the
      // P2002 path, so with tight stock the in-flight duplicate saw the first attempt's own allocation and failed with
      // INSUFFICIENT_WAREHOUSE_STOCK instead of replaying it. No new write happens on this path.
      const inLockReplay = await replayOrThrow(tx);
      if (inLockReplay) return inLockReplay;

      const item = await tx.inventoryItem.findUniqueOrThrow({
        where: { id: itemId },
        select: { currentStock: true, trackingType: true, unit: true, consumptionUnit: { select: { allowsFractionalQuantity: true } } },
      });

      // A QUANTITY item's stock carries no batch identity at all, so naming
      // one can only be a client mistake — refused rather than ignored.
      if (item.trackingType === 'QUANTITY' && requestedBatchId !== null) {
        throw new CustodyServiceError(
          'STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE',
          'A QUANTITY-tracked item has no lot/serial parcels; do not name a batchId',
          400,
        );
      }
      if (item.trackingType !== 'QUANTITY' && requestedBatchId === null) {
        throw new CustodyServiceError(
          'STOCK_ASSIGNMENT_REQUIRES_BATCH',
          'A LOT/SERIALIZED item has no anonymous warehouse remainder; name the lot/serial ' +
            'batch this assignment draws from',
          400,
        );
      }
      // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect D) — this materializes a
      // NEW custody record at `quantity`; same canonical precision contract
      // as any other quantity-mutating write.
      try {
        assertQuantityPrecision(quantity, item);
      } catch (err) {
        if (err instanceof QuantityPrecisionInvalidError) {
          throw new CustodyServiceError('INVENTORY_QUANTITY_PRECISION_INVALID', err.message, 400);
        }
        throw err;
      }

      const { heldOutsideWarehouse, warehouseCustodyQuantity } = await readCustodyQuantities(tx, siteId, itemId);
      const itemEligible = computeUnmaterializedWarehouseStock({
        currentStock: item.currentStock,
        heldOutsideWarehouse,
        warehouseCustodyQuantity,
      });

      let eligible = itemEligible;

      if (requestedBatchId !== null) {
        // Resolved by { id, siteId, itemId } together: a batch from another
        // site, or from another item in this site, is BATCH_NOT_FOUND and
        // locks/reads nothing of its own.
        await holdLotStatusOrRefuse(tx, siteId, requestedBatchId);
        const batch = await tx.inventoryBatch.findFirst({
          where: { id: requestedBatchId, siteId, itemId },
          select: { id: true, quantity: true, status: true, expiryDate: true },
        });
        if (!batch) {
          throw new CustodyServiceError('BATCH_NOT_FOUND', 'Batch not found for this item in this site', 404);
        }
        if (batch.status !== 'active') {
          throw new CustodyServiceError(
            'BATCH_NOT_ASSIGNABLE',
            `A ${batch.status} batch cannot be assigned into custody`,
            409,
          );
        }
        // THE canonical expired-use guard, shared verbatim with CONSUME —
        // same permission, same override contract, same typed error. Handing
        // an expired lot to a practitioner is the same clinical risk as
        // consuming it, so it must not have a weaker rule.
        assertBatchUsable(batch, {
          permissions: args.actorPermissions,
          overrideReason: args.overrideReason,
        });

        const custodyByBatch = await readBatchCustodyQuantities(tx, siteId, itemId);
        const batchEligible = computeUnmaterializedBatchStock({
          batchQuantity: batch.quantity,
          batchCustodyQuantity: custodyByBatch.get(batch.id) ?? 0,
        });
        eligible = Math.min(batchEligible, itemEligible);

        if (item.trackingType === 'SERIALIZED') {
          // A serialized unit is indivisible AND singular. Both halves are
          // checked: the batch must be exactly one unbacked unit, and the
          // request must take exactly that one unit.
          if (batchEligible !== 1) {
            throw new CustodyServiceError(
              'SERIALIZED_BATCH_NOT_A_SINGLE_UNIT',
              'A serialized batch must be exactly one unassigned physical unit; this one is not, ' +
                'so materializing it would create a serialized custody record of quantity != 1',
              409,
            );
          }
          if (quantity !== 1) {
            throw new CustodyServiceError(
              'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
              'A serialized unit must be assigned whole, as exactly one unit',
              409,
            );
          }
        }
      }

      if (quantity > eligible) {
        throw new CustodyServiceError(
          'INSUFFICIENT_WAREHOUSE_STOCK',
          'Assignment quantity exceeds the warehouse stock available for assignment',
          409,
        );
      }

      const { record } = await receiveIntoWarehouseInTx(tx, {
        siteId,
        itemId,
        batchId: requestedBatchId,
        quantity,
        actorUserId: args.actorUserId,
        qrCode,
        reason: 'stock_assignment',
      });

      // Full move of the record we just created — never a split, so this is
      // applyTransition's plain single-row path, with evaluateTransition()
      // and assertCustodianInSite() applied exactly as for any transfer.
      const moved = await applyTransition(
        tx,
        args,
        record.id,
        'TRANSFER',
        { location: 'STAFF', custodianUserId: toCustodianUserId },
        {},
      );

      return {
        custodyRecordId: moved.record.id,
        itemId,
        batchId: requestedBatchId,
        quantity,
        toCustodianUserId,
        replayed: false,
      };
    });
  } catch (err) {
    // The genuine race: two retries of the same requestId in flight, the
    // loser landing on the (siteId, qrCode) unique constraint. Its whole
    // transaction rolled back, so nothing partial was written.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const raced = await replayOrThrow();
      if (raced) return raced;
    }
    // The shared expiry guard throws batchService's own error type; re-mint it
    // as this service's typed error so every custody caller sees ONE error
    // shape — with the SAME code consumeCustody already reports, not a new one.
    if (err instanceof ExpiredBatchUsageBlockedError) {
      throw new CustodyServiceError('INVENTORY_BATCH_EXPIRED', err.message, 409);
    }
    throw err;
  }

  // AFTER the fact, exactly like transferCustody's notifyAssignedCustodian:
  // a failed nudge must never surface as a failed assignment, and a replay
  // never re-notifies (it returns above, before reaching this line).
  if (!result.replayed) {
    await notifyCustodyAssignment({
      siteId,
      recipientUserId: toCustodianUserId,
      actorUserId: args.actorUserId,
      kind: 'TRANSFER',
      succeededCustodyRecordIds: [result.custodyRecordId],
    });
  }

  return result;
}

// ── UNIT MATERIALIZATION (EPIC-05-TRACE-UNIT-001-R3) ─────────────────────

/**
 * ── IDENTIFIER RULE (R3 revision, controller decision) ───────────────────
 * A newly materialized physical unit gets a CANONICAL NoraMedi parcel code —
 * `generateParcelQrCode()`, i.e. `NM-<uuid>` — exactly like every other new
 * physical unit this system brings into existence. R3 introduces NO new
 * physical-identifier namespace.
 *
 * The first cut of R3 derived unit codes from the requestId (`MU-<rid>.<seq>`)
 * so the `@@unique([siteId, qrCode])` index could double as the idempotency
 * anchor. That was rejected, and correctly: it conflated two different
 * identities.
 *
 *   requestId is a COMMAND identity  — "which split did the operator ask for".
 *   qrCode    is a PHYSICAL identity — "which box is this sticker on".
 *
 * Encoding the first into the second makes every printed label a permanent
 * record of a transport-layer retry key, and makes the identifier namespace a
 * function of the client's request shape. They are decoupled here: idempotency
 * is anchored in PERSISTED PROVENANCE under an advisory lock (below), and the
 * codes stay random.
 *
 * Historical namespaces (`PI-`, `SA-`) are untouched — nothing is rewritten.
 */

/**
 * Free-text provenance correlating the two halves of one materialization, in
 * the same "trace id in a free-text field" convention applyMovementOrSplit()
 * already uses for `SPLIT_SOURCE:` / `SPLIT_DEST:` — no new column, no new
 * table, and the whole command is reconstructable from the append-only event
 * log alone.
 *
 * ── THIS IS THE IDEMPOTENCY RECORD, SO ITS SHAPE IS A CONTRACT ──────────
 * Once the qrCode stopped carrying the requestId, these two reasons became
 * the ONLY persisted answer to "what command did requestId X represent, and
 * what did it create?". Both are therefore deterministic and parseable, and
 * `inventoryUnitMaterializationDb.test.ts` §C pins them:
 *
 *   SOURCE event, written on the aggregate row:
 *     reason          = `UNIT_MATERIALIZE_SOURCE:<requestId>`
 *     custodyRecordId = the source parcel      → the SOURCE binding
 *     quantity        = units materialized     → the QUANTITY binding
 *
 *   UNIT event, written on each created unit:
 *     reason          = `UNIT_MATERIALIZE_UNIT:<requestId>:<sourceRecordId>`
 *     custodyRecordId = the created unit       → recovers the created set
 *
 * `:` is deliberately NOT a character REQUEST_ID_PATTERN admits, so the split
 * at the first `:` after the prefix is unambiguous: a requestId can never
 * contain one and swallow the source id. The requestId is on the UNIT event
 * too (it was not, in the first cut) because a source may legitimately be
 * split MORE THAN ONCE — a partial split of 10, then the remaining 20 — and
 * "which units did THIS command create" must not answer with the other
 * command's units.
 *
 * Exported because the DB verification suite and the evidence doc must name
 * the one constant rather than re-spelling the literal.
 */
export const MATERIALIZE_SOURCE_REASON_PREFIX = 'UNIT_MATERIALIZE_SOURCE:';
export const MATERIALIZE_UNIT_REASON_PREFIX = 'UNIT_MATERIALIZE_UNIT:';

/** `UNIT_MATERIALIZE_SOURCE:<requestId>` — the command's own anchor. */
function materializeSourceReason(requestId: string): string {
  return `${MATERIALIZE_SOURCE_REASON_PREFIX}${requestId}`;
}

/** `UNIT_MATERIALIZE_UNIT:<requestId>:<sourceCustodyRecordId>`. */
function materializeUnitReason(requestId: string, sourceCustodyRecordId: string): string {
  return `${MATERIALIZE_UNIT_REASON_PREFIX}${requestId}:${sourceCustodyRecordId}`;
}

/**
 * Deterministic `pg_advisory_xact_lock(int4, int4)` key pair for ONE
 * materialization command, scoped to (site, requestId).
 *
 * Same derivation shape as computeSlotLockKey() in
 * services/appointmentRequestSafety.ts — SHA-256 of a domain-separated key
 * string, first 8 bytes split into two signed int32s — because that is this
 * repository's one accepted advisory-lock convention, including the int4/int4
 * overload (PostgreSQL has no (bigint, bigint) form, and Prisma binds JS
 * numbers as int8, which is why the call site casts explicitly).
 *
 * TENANT SCOPE IS IN THE KEY. `siteId` is the first component, so two
 * sites that happen to mint the same requestId never contend, and — more
 * importantly — one site's command can never be answered with another's.
 * The domain prefix keeps this namespace disjoint from every other advisory
 * lock in the codebase even though they all share the same 2^64 key space.
 *
 * Exported for unit testing only.
 */
export function computeMaterializationLockKey(siteId: string, requestId: string): [number, number] {
  const hash = createHash('sha256')
    .update(`inventory-custody-unit-materialization:${siteId}:${requestId}`, 'utf8')
    .digest();
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

/**
 * Serializes every attempt at ONE (site, requestId) command.
 *
 * MUST be the FIRST statement in the transaction, before the provenance probe
 * and before the source row lock. The source row lock alone cannot carry the
 * idempotency guarantee, because two calls naming the same requestId but
 * DIFFERENT sources never contend for the same row — under the old design the
 * unique qrCode index made them contend, and this lock is what replaces it.
 *
 * Lock ORDER is always (requestId advisory) → (source row), and no other
 * custody path takes the advisory lock at all, so no cycle exists to deadlock
 * on. The lock releases with the transaction, commit or rollback.
 */
async function acquireMaterializationRequestLock(
  tx: TxClient,
  siteId: string,
  requestId: string,
): Promise<void> {
  const [key1, key2] = computeMaterializationLockKey(siteId, requestId);
  await runWithAuditedRawSql(
    {
      registryKey: 'services/inventoryCustody',
      justification:
        'pg_advisory_xact_lock returns a lock, not rows: it reads no table and therefore crosses ' +
        'no tenant boundary. The key is derived from the caller\'s resolved siteId plus the ' +
        'requestId, so the critical section is per-site by construction.',
    },
    () => tx.$executeRaw`SELECT pg_advisory_xact_lock(${key1}::int4, ${key2}::int4)`,
  );
}

/**
 * Upper bound on physical units created by ONE materialization call.
 * Deliberately equal to MAX_LABELS_PER_REQUEST: the whole point of
 * materializing is to print a label per unit, so a split that could not then
 * be printed in one sheet request is refused rather than half-served. It also
 * bounds the transaction (two `createMany`-shaped statements, not 480
 * round-trips).
 */
export const MAX_MATERIALIZED_UNITS_PER_REQUEST = 240;

/**
 * Custody locations from which an aggregate parcel may be split into physical
 * units. WAREHOUSE/STAFF/PRACTITIONER are the locations where a parcel is
 * simply SITTING somewhere and an operator can physically pick the boxes up
 * and put stickers on them.
 *
 * ── WHY IN_TRANSIT AND RETURN_PENDING ARE NOT HERE ──────────────────────
 * Not a guess: both are mid-flight legs with a pending counterparty action
 * against ONE named parcel.
 *   - IN_TRANSIT carries `pendingAcceptanceForUserId`, and acceptHandover()
 *     transitions THAT record. Splitting underneath the recipient would leave
 *     them accepting a parcel whose quantity silently shrank between the
 *     handover and their accept, and would create units in IN_TRANSIT that
 *     carry no pending-acceptance flag at all — custody limbo.
 *   - RETURN_PENDING is the same shape from the other direction: a warehouse
 *     actor is about to receive that record back, and returnCustody()'s
 *     second leg names it.
 * Terminal locations (CONSUMED/LOST/DAMAGED/EXPIRED) are excluded for the
 * obvious reason: there is no physical box left to put a sticker on, and
 * splitting a written-off record would manufacture "live" units out of stock
 * that has already left the site's control.
 *
 * The rule is enforced against the FRESHLY LOCKED row, so a parcel that moves
 * into IN_TRANSIT while a split request is in flight is refused, not raced.
 */
const MATERIALIZABLE_LOCATIONS: ReadonlySet<CustodyLocation> = new Set([
  'WAREHOUSE',
  'STAFF',
  'PRACTITIONER',
]);

/**
 * The tracking modes a parcel may be given per-piece PHYSICAL identities in.
 *
 * ── R4 SUPERSEDES R3'S SERIALIZED-ONLY RULE, DELIBERATELY ────────────────
 * R3 admitted SERIALIZED alone, on the reading that minting per-piece
 * identities for a QUANTITY or LOT product would silently re-track it. That
 * reading conflated two different things, and production proved it wrong: an
 * operator holding thirty separate boxes of a QUANTITY-tracked bonding agent
 * needs thirty scannable stickers to hand them out, take them back and find
 * them again, and refusing that does not protect the product's accounting
 * model — it just leaves the boxes anonymous.
 *
 * The two identities are SEPARATE and both survive:
 *   - `InventoryItem.trackingType` is the ACCOUNTING model (how stock is
 *     valued, counted and consumed). It is NEVER written by this path — see
 *     the assertions in unitTraceabilityUi.test.ts §K4b — so a QUANTITY
 *     product stays QUANTITY forever, and a LOT parcel keeps its ONE batch.
 *   - `InventoryCustodyRecord` of quantity 1 with its own `NM-` code is the
 *     OPERATIONAL identity: what a scanner resolves, what a custody handover
 *     names, what a label carries.
 *
 * All three shipped modes are admitted. The set (rather than "no check at
 * all") is what makes a future fourth mode fail closed here instead of
 * silently inheriting a behaviour nobody designed for it.
 *
 * Resolved SERVER-SIDE from the item behind the locked source row. The client
 * never supplies it — see materializeCustodyUnits().
 */
const MATERIALIZABLE_TRACKING_TYPES: ReadonlySet<string> = new Set([
  'QUANTITY',
  'LOT',
  'SERIALIZED',
]);

/** One physical unit created by a materialization. */
export type MaterializedUnit = {
  id: string;
  qrCode: string;
  quantity: number;
};

export type MaterializeUnitsResult = {
  sourceRecord: { id: string; qrCode: string; quantity: number; isActive: boolean };
  createdRecords: MaterializedUnit[];
  /**
   * True when this call was a REPLAY of an already-applied materialization,
   * matched on the PERSISTED PROVENANCE of the caller's `requestId` — nothing
   * new was written, and the codes returned are the ones the database already
   * held.
   */
  replayed: boolean;
};

/**
 * EPIC-05-TRACE-UNIT-001-R3 — splits an AGGREGATE SERIALIZED custody parcel
 * into N individually identified physical units, at any time after receipt.
 *
 * ── WHY THIS EXISTS, AND WHAT IT IS NOT ─────────────────────────────────
 * EPIC-05-TRACE-UNIT-001 fixed receipt so a SERIALIZED item can no longer
 * produce a custody row of quantity > 1. Rows written BEFORE that fix still
 * exist: a single record claiming to be "one individually tracked unit" while
 * physically being thirty boxes. That row is a defect — the item's own
 * tracking mode promises one identity per unit and the data does not deliver
 * it — and until R3 there was no way to repair it after receipt, because the
 * receipt-time path is long gone by the time the boxes are on the shelf.
 *
 * This is that repair, and it is a STATE MUTATION, deliberately separate from
 * printing. Printing still creates nothing, ever.
 *
 * It is NOT a way to start tracking an aggregate product piece-by-piece. See
 * MATERIALIZABLE_TRACKING_TYPE: QUANTITY and LOT are refused, by design, with
 * CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE.
 *
 * ── WHAT IT DOES, EXACTLY ───────────────────────────────────────────────
 * Source parcel quantity 30, request 30:
 *   source.quantity 30 -> 0, source.isActive -> false (no ghost parcel), and
 *   30 new records of quantity 1 appear at the SOURCE's own location and
 *   custodian, each with its own persistent qrCode.
 * Source parcel quantity 30, request 10:
 *   source.quantity 30 -> 20 (still active, still its own qrCode), and 10 new
 *   records of quantity 1 appear. Represented quantity is 20 + 10 = 30, never
 *   40. The operator may repeat the operation later for the remaining 20.
 *
 * ── NOT A STOCK OPERATION ───────────────────────────────────────────────
 * InventoryItem.currentStock, InventoryBatch.quantity and InventoryTransaction
 * are untouched, exactly as in applyMovementOrSplit(): this changes how much
 * stock is REPRESENTED BY WHICH ROWS, not how much stock exists. The
 * arithmetic that makes that true is `source.quantity -= n` paired with
 * `n` rows of quantity 1, in one transaction — so readCustodyQuantities()'s
 * `_sum(quantity)` over active rows is byte-identical before and after, and
 * therefore so is stockAvailability.ts's warehouse-available figure.
 *
 * ── IDENTITY: CANONICAL, RANDOM, AND NOT THE IDEMPOTENCY KEY ────────────
 * Every created unit gets `generateParcelQrCode()` — `NM-<uuid>` — the same
 * canonical helper receiveIntoWarehouse() and every other new-parcel path
 * uses. R3 mints no namespace of its own. See the IDENTIFIER RULE block above
 * for why the requestId is deliberately NOT encoded into the code.
 *
 * ── CONCURRENCY AND IDEMPOTENCY ─────────────────────────────────────────
 * `requestId` is REQUIRED here (unlike assignWarehouseStockToStaff, where it
 * is optional for backwards compatibility): a retried split that assigned a
 * second set of identities to the same physical boxes is exactly the defect
 * this task exists to prevent, so there is no non-idempotent mode to fall
 * back to.
 *
 * The transaction takes TWO locks, in this order, and the order matters:
 *
 *   1. `pg_advisory_xact_lock` on (siteId, requestId) —
 *      acquireMaterializationRequestLock(). This is the COMMAND critical
 *      section. Every attempt at one requestId serializes here, including two
 *      that name DIFFERENT source records, which is precisely the pair the
 *      source row lock cannot serialize because they contend for nothing.
 *   2. `SELECT id ... FOR UPDATE` on the SOURCE row — lockCustodyRecord(),
 *      the same serialization point every other custody mutation takes. This
 *      is the QUANTITY critical section.
 *
 * Under (1), the persisted provenance of the requestId is read (the SOURCE
 * event, see MATERIALIZE_SOURCE_REASON_PREFIX) and decides the call:
 *   - no provenance                               -> apply;
 *   - same source, same quantity                  -> replay, nothing written,
 *     answered with the units the DB already holds and `replayed: true`;
 *   - same requestId, DIFFERENT quantity          -> 409;
 *   - same requestId, DIFFERENT source            -> 409.
 * Both facts are read from what was actually persisted, never substituted
 * from the incoming payload — manufacturing a match from the request would
 * defeat the point of proving equivalence (the lesson of PR #576's controller
 * review on the assignment path).
 *
 * Under (2), two concurrent requests for 20 against an aggregate of 30
 * resolve as "first commits 20, second re-reads quantity 10 and is refused
 * with INSUFFICIENT_CUSTODY_QUANTITY", never as 40 units or a negative
 * remainder. Under READ COMMITTED the waiter resumes with a fresh snapshot
 * after the holder commits, so the eligibility decision is always made
 * against the post-commit quantity, never the pre-lock one.
 *
 * No schema table and no generic idempotency framework: the guarantee rides
 * on the append-only event log this domain already keeps, plus the advisory
 * lock convention already used by appointment booking, medical history and
 * communication consent.
 *
 * ── ALL THREE TRACKING MODES (R4 revision) ──────────────────────────────
 * The tracking type is still resolved SERVER-SIDE from the item behind the
 * LOCKED source row, and must be one of MATERIALIZABLE_TRACKING_TYPES —
 * QUANTITY, LOT and SERIALIZED all qualify. R3 admitted SERIALIZED alone; see
 * that constant for why production overturned it. Nothing is silently
 * converted: the item's `trackingType` is never written by this path, so a
 * QUANTITY product stays QUANTITY and a LOT parcel keeps its one batch. What
 * is created is a per-piece OPERATIONAL identity, not an accounting model.
 *
 * `batchId` is copied verbatim onto every unit, exactly as
 * applyMovementOrSplit() copies it onto a split destination: the lot identity
 * survives, and no lot is invented or flattened. For a SERIALIZED batch that
 * means N units share one serialNo — see this function's KNOWN LIMITATION in
 * the R3 evidence doc; inventing per-unit serial numbers would be
 * manufacturing manufacturer data, which is strictly worse.
 *
 * ── AUDIT ───────────────────────────────────────────────────────────────
 * One InventoryCustodyEvent per record (source + every unit), all ADJUSTMENT
 * with fromLocation === toLocation because NOTHING MOVED, plus ONE AuditLog
 * row naming the actor, the source, the quantity, the requestId and every
 * created unit id — written with writeAuditLogInTx in the SAME transaction,
 * so a failed audit rolls the whole split back rather than leaving unaudited
 * identities in circulation.
 */
export async function materializeCustodyUnits(args: CustodyActorContext & {
  custodyRecordId: string;
  quantity: number;
  requestId: string;
}): Promise<MaterializeUnitsResult> {
  const { siteId, custodyRecordId, quantity } = args;
  const requestId = args.requestId ?? '';

  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new CustodyServiceError(
      'MATERIALIZATION_REQUEST_ID_CONFLICT',
      'requestId is required and must be 8-64 characters of [A-Za-z0-9_-]',
      400,
    );
  }

  // A physical unit is a whole box. A fractional split would produce records
  // of quantity 1 that do not add up to what left the source.
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new CustodyServiceError(
      'INVALID_MATERIALIZATION_QUANTITY',
      'The number of units to materialize must be a whole number greater than zero',
      400,
    );
  }
  if (quantity > MAX_MATERIALIZED_UNITS_PER_REQUEST) {
    throw new CustodyServiceError(
      'INVALID_MATERIALIZATION_QUANTITY',
      `At most ${MAX_MATERIALIZED_UNITS_PER_REQUEST} units may be materialized in one request`,
      400,
    );
  }

  /**
   * Answers a retry with the already-created units, or refuses a key reuse.
   *
   * A requestId binds ONE logical command — the source record AND the unit
   * count together — so a replay must prove the persisted command matches the
   * incoming request on both before it is safe to answer `replayed: true`.
   * Both facts come from the SOURCE event this command wrote (which record it
   * was written against, and the quantity it recorded), never from the
   * incoming payload.
   *
   * MUST be called with the (siteId, requestId) advisory lock already held:
   * outside it, two concurrent first attempts would both read "no provenance"
   * and both apply.
   */
  const replayOrThrow = async (tx: TxClient): Promise<MaterializeUnitsResult | null> => {
    // The command's anchor. `type` is pinned alongside `reason` so the read
    // rides the existing `@@index([siteId, type, createdAt])` rather than
    // scanning the site's whole event log — no new index, and therefore no
    // schema change, is needed for this path.
    const sourceEvent = await tx.inventoryCustodyEvent.findFirst({
      where: { siteId, type: 'ADJUSTMENT', reason: materializeSourceReason(requestId) },
      select: { custodyRecordId: true, quantity: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!sourceEvent) return null;

    if (sourceEvent.custodyRecordId !== custodyRecordId) {
      throw new CustodyServiceError(
        'MATERIALIZATION_REQUEST_ID_CONFLICT',
        'This requestId was already used to materialize units from a different custody record',
        409,
      );
    }
    if (sourceEvent.quantity !== quantity) {
      throw new CustodyServiceError(
        'MATERIALIZATION_REQUEST_ID_CONFLICT',
        'This requestId was already used to materialize a different number of units',
        409,
      );
    }

    // Which rows did THIS command create? Its unit events name it, so a
    // source that was split twice does not answer one command with the
    // other's units. The codes are read back from the records themselves —
    // nothing is regenerated, and the client's memory of them is irrelevant.
    const unitEvents = await tx.inventoryCustodyEvent.findMany({
      where: {
        siteId,
        type: 'ADJUSTMENT',
        reason: materializeUnitReason(requestId, sourceEvent.custodyRecordId),
      },
      select: { custodyRecordId: true },
    });
    const units = await tx.inventoryCustodyRecord.findMany({
      where: { siteId, id: { in: unitEvents.map((e) => e.custodyRecordId) } },
      select: { id: true, qrCode: true, quantity: true },
      orderBy: { qrCode: 'asc' },
    });

    const source = await tx.inventoryCustodyRecord.findFirst({
      where: { id: custodyRecordId, siteId },
      select: { id: true, qrCode: true, quantity: true, isActive: true },
    });
    if (!source) {
      throw new CustodyServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site', 404);
    }

    return { sourceRecord: source, createdRecords: units, replayed: true };
  };

  return await prisma.$transaction(async (tx) => {
    // COMMAND critical section, taken first. Every attempt at this
    // (site, requestId) serializes here — including two naming different
    // sources, which contend for nothing else.
    await acquireMaterializationRequestLock(tx, siteId, requestId);

    const replay = await replayOrThrow(tx);
    if (replay) return replay;

    // QUANTITY critical section. Everything below decides against THIS
    // snapshot, taken after the command lock.
    const row = await lockCustodyRecord(tx, custodyRecordId, siteId);

    if (!row.isActive || !MATERIALIZABLE_LOCATIONS.has(row.location as CustodyLocation)) {
      throw new CustodyServiceError(
        'CUSTODY_NOT_MATERIALIZABLE',
        `A parcel in ${row.location} cannot be split into physical units`,
        409,
      );
    }

    // Tracking type is the ITEM's, read server-side behind the locked row —
    // the request body never carries one, so a client cannot ask for a
    // QUANTITY parcel to be treated as serialized. Scoped by siteId as
    // well as id: `itemId` is a plain FK, and a scalar FK is not proof of
    // same-tenancy.
    const item = await tx.inventoryItem.findFirst({
      where: { id: row.itemId, siteId },
      select: { trackingType: true },
    });
    if (!item) {
      throw new CustodyServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site', 404);
    }
    if (!MATERIALIZABLE_TRACKING_TYPES.has(item.trackingType)) {
      throw new CustodyServiceError(
        'CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE',
        `A product tracked as ${item.trackingType} cannot be given per-unit physical identities`,
        409,
      );
    }

    if (row.quantity <= 1) {
      throw new CustodyServiceError(
        'CUSTODY_NOT_MATERIALIZABLE',
        'This record already represents a single physical unit; there is nothing to split',
        409,
      );
    }
    if (quantity > row.quantity) {
      throw new CustodyServiceError(
        'INSUFFICIENT_CUSTODY_QUANTITY',
        'Requested unit count exceeds the quantity this parcel still represents',
        409,
      );
    }

    const { updatedSource, created } = await applyUnitMaterialization(tx, args, row, quantity, requestId);

    return {
      sourceRecord: updatedSource,
      createdRecords: created,
      replayed: false,
    };
  });
}

/**
 * The WRITE half of a materialization, against an ALREADY-LOCKED source row.
 *
 * Extracted in R4 so the explicit split verb (materializeCustodyUnits, which
 * takes an operator-chosen quantity) and the one-click label flow
 * (ensurePrintablePhysicalUnits, which always takes the whole parcel) create
 * identities through EXACTLY the same statements — same canonical codes, same
 * two event shapes, same audit row, same stock invariant. Two code paths that
 * both mint physical identities is how two subtly different identity models
 * get born; there is one, and it is here.
 *
 * PRECONDITIONS, all enforced by the caller against the freshly LOCKED row:
 * the row is active, in a MATERIALIZABLE_LOCATIONS location, its item's
 * tracking mode is in MATERIALIZABLE_TRACKING_TYPES, and
 * `0 < quantity <= row.quantity`. This function re-validates none of them —
 * it is not exported, and calling it without the row lock would reintroduce
 * exactly the race the lock exists to close.
 */
async function applyUnitMaterialization(
  tx: TxClient,
  actor: CustodyActorContext,
  row: CustodyRow,
  quantity: number,
  requestId: string,
): Promise<{
  updatedSource: { id: string; qrCode: string; quantity: number; isActive: boolean };
  created: MaterializedUnit[];
}> {
    const { siteId } = actor;
    const remaining = subRound(row.quantity, quantity, SCALE.quantity);
    const now = new Date();

    // The aggregate keeps its own qrCode while it still represents
    // something. When the split is exhaustive it is deactivated rather than
    // deleted: the row, its code and its whole event history remain
    // readable (provenance is preserved — nothing is rewritten), but it
    // stops appearing in every "in circulation" listing, which is what
    // "no ghost active parcel" means. It is NOT moved to a terminal
    // location, because it was not consumed, lost or written off; claiming
    // otherwise would be a false custody event.
    //
    // `{ quantity: remaining, isActive: remaining > 0 }` on a parcel that
    // stays put is not a new idea here: purchasing.ts's receipt reversal
    // already writes exactly that pair, with exactly this ADJUSTMENT
    // fromLocation === toLocation event shape, for an exhausted WAREHOUSE
    // parcel. Deactivating a non-terminal exhausted record is therefore an
    // established state in this schema, not one invented by R3.
    const updatedSource = await tx.inventoryCustodyRecord.update({
      where: { id: row.id },
      data: { quantity: remaining, isActive: remaining > 0, lastEventAt: now },
      select: { id: true, qrCode: true, quantity: true, isActive: true },
    });

    const unitData = Array.from({ length: quantity }, () => ({
      siteId,
      itemId: row.itemId,
      // Lot identity survives verbatim — never inferred, never flattened.
      batchId: row.batchId,
      // CANONICAL identity, random, carrying nothing about the command that
      // created it, the site, the source or the sequence. Uniqueness is
      // enforced by `@@unique([siteId, qrCode])`, as for every other
      // NM- parcel in the system.
      qrCode: generateParcelQrCode(),
      // The units are where the boxes are: the source's own location,
      // physical location, and holder. A split is not a movement, so
      // nothing changes hands.
      location: row.location,
      physicalLocationId: row.physicalLocationId,
      custodianUserId: row.custodianUserId,
      quantity: 1,
      isActive: true,
      lastEventAt: now,
    }));

    // Sorted by qrCode so a first application and its later replay (which
    // reads the rows back in that order) return byte-identical payloads.
    const created = (
      await tx.inventoryCustodyRecord.createManyAndReturn({
        data: unitData,
        select: { id: true, qrCode: true, quantity: true },
      })
    ).sort((a, b) => (a.qrCode < b.qrCode ? -1 : a.qrCode > b.qrCode ? 1 : 0));

    // The source's own event: it did not move, and it documents only the
    // quantity that left it, keyed to the requestId that took it.
    await tx.inventoryCustodyEvent.create({
      data: {
        siteId,
        custodyRecordId: row.id,
        itemId: row.itemId,
        batchId: row.batchId,
        type: 'ADJUSTMENT',
        fromLocation: row.location,
        fromCustodianUserId: row.custodianUserId,
        toLocation: row.location,
        toCustodianUserId: row.custodianUserId,
        quantity,
        reason: materializeSourceReason(requestId),
        isOverride: false,
        actorUserId: actor.actorUserId,
      },
      select: { id: true },
    });

    // One event per unit, so no created identity is silently unexplained.
    await tx.inventoryCustodyEvent.createMany({
      data: created.map((unit) => ({
        siteId,
        custodyRecordId: unit.id,
        itemId: row.itemId,
        batchId: row.batchId,
        type: 'ADJUSTMENT',
        fromLocation: row.location,
        fromCustodianUserId: row.custodianUserId,
        toLocation: row.location,
        toCustodianUserId: row.custodianUserId,
        quantity: 1,
        reason: materializeUnitReason(requestId, row.id),
        isOverride: false,
        actorUserId: actor.actorUserId,
      })),
    });

    // Not an override, but audited unconditionally all the same: this call
    // brings NEW permanent identities into existence, which is a stronger
    // reason to have an AuditLog row than any transition that merely moves
    // one. writeAuditLogInTx does not swallow failures, so an unaudited
    // split cannot commit.
    await writeAuditLogInTx(tx, {
      organizationId: actor.organizationId,
      siteId,
      actorUserId: actor.actorUserId,
      actorRole: actor.actorRole,
      action: 'inventory_custody_units_materialized',
      entityType: 'inventory_custody_record',
      entityId: row.id,
      description: `${quantity} fiziksel birim oluşturuldu`,
      metadata: {
        requestId,
        sourceCustodyRecordId: row.id,
        sourceQrCode: row.qrCode,
        sourceQuantityBefore: row.quantity,
        sourceQuantityAfter: remaining,
        itemId: row.itemId,
        batchId: row.batchId,
        location: row.location,
        unitCount: created.length,
        createdCustodyRecordIds: created.map((unit) => unit.id),
      },
    });

    return {
      updatedSource,
      created: created.map((unit) => ({ id: unit.id, qrCode: unit.qrCode, quantity: unit.quantity })),
    };
}

// ── LABELS (EPIC-05-TRACE-UNIT-001) ──────────────────────────────────────

/**
 * Upper bound on parcels in ONE label request. 24 labels fit on a sheet, so
 * 240 is ten full sheets — far more than any single picking round, and small
 * enough that the PDF is built well inside a request timeout.
 */
export const MAX_LABELS_PER_REQUEST = 240;

/**
 * Resolves the custody records a label sheet will be rendered from — the READ
 * half of label generation, kept here so the "which parcels may I print"
 * decision lives beside every other custody read rather than in a route.
 *
 * ── FAIL-CLOSED, DELIBERATELY NOT A SUBSET ──────────────────────────────
 * Every requested id must resolve INSIDE the caller's own site. If even one
 * does not, the whole request is refused with CUSTODY_LABEL_RECORDS_NOT_FOUND
 * and NO ids are named in the error.
 *
 * Returning "the ones we found" would be an existence oracle: a caller could
 * probe ids and learn from the response size which of them exist somewhere in
 * the system, and (worse) an operator would silently receive fewer stickers
 * than the boxes in front of them and mislabel the remainder. The
 * `{ id: { in }, siteId }` predicate is what makes a foreign-site id
 * indistinguishable from a nonexistent one — both simply do not come back.
 *
 * ── READS ONLY ──────────────────────────────────────────────────────────
 * No write of any kind: no transaction, no custody event, no stock touch, no
 * identifier minted. `qrCode` is read from the row and handed to the renderer
 * verbatim, which is exactly what makes a reprint reprint the SAME code.
 */
export async function resolveCustodyRecordsForLabels(args: {
  siteId: string;
  custodyRecordIds: string[];
}): Promise<
  Array<{
    id: string;
    qrCode: string;
    quantity: number;
    itemName: string;
    unitLabel: string | null;
    lotNo: string | null;
    serialNo: string | null;
    expiryDate: Date | null;
  }>
> {
  const requested = args.custodyRecordIds;
  if (requested.length === 0) {
    throw new CustodyServiceError(
      'CUSTODY_LABEL_SELECTION_INVALID',
      'custodyRecordIds must name at least one custody record',
      400,
    );
  }
  if (requested.length > MAX_LABELS_PER_REQUEST) {
    throw new CustodyServiceError(
      'CUSTODY_LABEL_SELECTION_INVALID',
      `A label request may name at most ${MAX_LABELS_PER_REQUEST} custody records`,
      400,
    );
  }

  const unique = Array.from(new Set(requested));
  const rows = await prisma.inventoryCustodyRecord.findMany({
    where: { id: { in: unique }, siteId: args.siteId },
    select: {
      id: true,
      qrCode: true,
      quantity: true,
      item: { select: { name: true, unit: true } },
      batch: { select: { lotNo: true, serialNo: true, expiryDate: true } },
    },
  });

  if (rows.length !== unique.length) {
    throw new CustodyServiceError(
      'CUSTODY_LABEL_RECORDS_NOT_FOUND',
      'One or more custody records were not found in this site',
      404,
    );
  }

  const byId = new Map(rows.map((row) => [row.id, row]));
  // Returned in the CALLER's requested order, duplicates included: "print
  // these ids" must yield exactly that many labels, in that order.
  return requested.map((id) => {
    const row = byId.get(id)!;
    return {
      id: row.id,
      qrCode: row.qrCode,
      quantity: row.quantity,
      itemName: row.item.name,
      unitLabel: row.item.unit ?? null,
      lotNo: row.batch?.lotNo ?? null,
      serialNo: row.batch?.serialNo ?? null,
      expiryDate: row.batch?.expiryDate ?? null,
    };
  });
}

// ── ONE-CLICK PHYSICAL IDENTITY (EPIC-05-TRACE-UNIT-001-R4) ───────────────

/** What one SELECTED row expands to on the label sheet. */
export type PrintableUnitGroup = {
  /** The row the operator ticked. */
  selectedCustodyRecordId: string;
  /** The rows whose ALREADY-PERSISTED codes the sheet will carry for it. */
  printableCustodyRecordIds: string[];
  /** Identities THIS call brought into existence for it. 0 on every reprint. */
  createdCount: number;
};

export type EnsurePrintableUnitsResult = {
  groups: PrintableUnitGroup[];
  /** Flattened in selection order — exactly what the sheet renders. */
  printableCustodyRecordIds: string[];
  /** Total created by THIS call. 0 means every label on the sheet is a reprint. */
  createdCount: number;
};

/**
 * Recovers the physical units a given AGGREGATE source was materialized into
 * — the REPRINT-GROUP question, answered from persisted domain data alone.
 *
 * ── WHY THIS IS ANSWERABLE WITHOUT A SCHEMA CHANGE ──────────────────────
 * R3 already writes two event shapes for every materialization, and between
 * them they carry the whole mapping:
 *
 *   SOURCE event   custodyRecordId = the aggregate
 *                  reason          = `UNIT_MATERIALIZE_SOURCE:<requestId>`
 *   UNIT event     custodyRecordId = the created unit
 *                  reason          = `UNIT_MATERIALIZE_UNIT:<requestId>:<sourceId>`
 *
 * So: read the aggregate's OWN source events (an indexed lookup —
 * `@@index([siteId, custodyRecordId, createdAt])`), recover the requestIds
 * that split it, and read back the unit events those exact requestIds wrote
 * FOR THIS SOURCE. Both hops are exact-string matches on append-only rows. No
 * new column, no new table, no backfill, and — the part that matters — no
 * heuristic: this is not "the newest N rows of the same item", which would
 * happily sweep in units created from a different parcel, a different
 * delivery or a different lot.
 *
 * The `:<sourceId>` suffix on the unit reason is what makes a source that was
 * split TWICE (R3 allowed a partial split of 10, then the remaining 20)
 * answer with all thirty of ITS units and none of another parcel's.
 *
 * ── WHAT IT DELIBERATELY DOES NOT RETURN ────────────────────────────────
 *   - another site's rows: `siteId` is pinned on every one of the three
 *     reads, and the caller's site comes from the authenticated context;
 *   - units from a different aggregate: the reason names THIS source id;
 *   - units that are no longer in circulation: `isActive: false` (consumed,
 *     lost, written off) has no box left to put a sticker on.
 *
 * Ordered by qrCode, the same order applyUnitMaterialization() returns a
 * fresh split in, so the first print and every reprint list the same codes in
 * the same sequence.
 */
async function findMaterializedUnitIdsForSource(
  tx: TxClient,
  siteId: string,
  sourceCustodyRecordId: string,
): Promise<string[]> {
  const sourceEvents = await tx.inventoryCustodyEvent.findMany({
    where: {
      siteId,
      custodyRecordId: sourceCustodyRecordId,
      type: 'ADJUSTMENT',
      reason: { startsWith: MATERIALIZE_SOURCE_REASON_PREFIX },
    },
    select: { reason: true },
  });
  if (sourceEvents.length === 0) return [];

  const unitReasons = sourceEvents.map((event) =>
    materializeUnitReason(
      (event.reason ?? '').slice(MATERIALIZE_SOURCE_REASON_PREFIX.length),
      sourceCustodyRecordId,
    ),
  );
  const unitEvents = await tx.inventoryCustodyEvent.findMany({
    where: { siteId, type: 'ADJUSTMENT', reason: { in: unitReasons } },
    select: { custodyRecordId: true },
  });
  if (unitEvents.length === 0) return [];

  const units = await tx.inventoryCustodyRecord.findMany({
    where: {
      siteId,
      id: { in: Array.from(new Set(unitEvents.map((event) => event.custodyRecordId))) },
      isActive: true,
    },
    select: { id: true },
    orderBy: { qrCode: 'asc' },
  });
  return units.map((unit) => unit.id);
}

/**
 * EPIC-05-TRACE-UNIT-001-R4 — turns "print labels for these rows" into "every
 * physical unit those rows represent has a persistent identity, and here they
 * are", in ONE operator click.
 *
 * ── THE PRODUCTION DEFECT THIS CLOSES ───────────────────────────────────
 * An operator holding thirty boxes of a QUANTITY-tracked bonding agent picked
 * the row, pressed Etiketleri Yazdır, and got ONE sticker. R3's answer was a
 * second, separately-permissioned verb the operator had to know to press
 * first — and, for QUANTITY and LOT, no verb at all. Production rejected
 * that: thirty boxes need thirty scannable stickers, and asking the operator
 * to first understand the difference between an accounting tracking mode and
 * a physical identity is not a workflow.
 *
 * So the ensure step moved INTO the print path, and the split dialog, the
 * quantity prompt and the "tekil ürün barkodu üretilemez" wording are gone.
 *
 * ── WHAT THE OPERATOR'S ONE CLICK ACTUALLY DOES ─────────────────────────
 * Per selected row, decided against the FRESHLY LOCKED row and never against
 * anything the client sent:
 *
 *   active, integer quantity > 1  ->  materialize ALL of it. The source goes
 *                                     to quantity 0 / isActive false and N
 *                                     rows of quantity 1 take its place.
 *                                     There is no partial split here: the
 *                                     operator was never asked for a number.
 *   active, quantity 1            ->  it already IS one physical unit. One
 *                                     label, its own persisted code, nothing
 *                                     created.
 *   active, FRACTIONAL quantity   ->  one label. 2.5 kg of alginate is one
 *                                     container; there is no half a physical
 *                                     unit to identify, and inventing three
 *                                     would misstate what is on the shelf.
 *   inactive                      ->  the reprint case. Its already-created
 *                                     units are recovered from persisted
 *                                     provenance (see
 *                                     findMaterializedUnitIdsForSource) and
 *                                     printed with the codes they already
 *                                     carry. Nothing is created. An inactive
 *                                     row with no such provenance prints its
 *                                     own code, exactly as it always did.
 *
 * ── REPRINT IS AN INVARIANT, NOT A HEURISTIC ────────────────────────────
 * Print the same selection again and the answer is IDENTICAL, because the
 * answer is derived from STATE, not from a key:
 *   - the aggregate is now inactive, so its branch is the recovery branch;
 *   - a unit row is quantity 1, so its branch creates nothing.
 * The second, third and tenth print therefore carry the same codes as the
 * first, and `createdCount` is 0. This holds even when the retry arrives with
 * a DIFFERENT requestId — a fresh browser session, another operator, a client
 * that lost its state — which a key-based idempotency scheme alone could
 * never guarantee.
 *
 * ── CONCURRENCY: TWO LOCKS, NEITHER OPTIONAL ────────────────────────────
 *   1. `pg_advisory_xact_lock` on (siteId, requestId) — the same command
 *      critical section R3 established, serializing a double-click retry.
 *   2. `SELECT ... FOR UPDATE` on EVERY selected source, taken in ASCENDING
 *      ID ORDER. The deterministic order is what makes two overlapping
 *      multi-row selections unable to deadlock each other, and the row lock
 *      is what stops two DIFFERENT requestIds from both materializing the
 *      same aggregate: the loser waits, re-reads a row that is now inactive,
 *      and takes the recovery branch. Thirty units, never sixty.
 *
 * ── PERMISSION: THE PRINT GATE IS BROADER THAN THE WRITE GATE ───────────
 * Printing is `inventory.location.read`; creating identities is
 * `inventory.transfer.create`. PRACTITIONER and ASSISTANT hold the first and NOT
 * the second. Rather than widen either — which would hand a courier role the
 * authority to mint permanent inventory identities — this refuses, closed and
 * loudly, with CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN, BEFORE any write, and
 * only when the selection genuinely cannot be printed without creating
 * something. A PRACTITIONER reprinting already-materialized units is unaffected,
 * because that path writes nothing.
 *
 * ── STOCK IS UNTOUCHED, AS ALWAYS ───────────────────────────────────────
 * Same invariant as R3, for the same reason: `source.quantity -= n` paired
 * with n rows of quantity 1 leaves the sum over active rows byte-identical.
 * InventoryItem.currentStock, InventoryBatch.quantity and
 * InventoryTransaction are never written on this path. This is not
 * acquisition and not consumption; nothing physical appeared or left.
 *
 * ── THE CAP IS CHECKED AGAINST THE EXPANDED COUNT, BEFORE ANY WRITE ─────
 * A selection of three aggregates totalling 450 units is refused with
 * CUSTODY_LABEL_SELECTION_INVALID while the transaction has written nothing.
 * The alternative — materialize 450, then discover the renderer takes 240 —
 * would leave 450 permanent identities behind for a sheet that never
 * printed. Planning fully before applying is what makes that impossible.
 */
export async function ensurePrintablePhysicalUnits(args: CustodyActorContext & {
  custodyRecordIds: string[];
  requestId: string;
}): Promise<EnsurePrintableUnitsResult> {
  const { siteId } = args;
  const requestId = args.requestId ?? '';

  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new CustodyServiceError(
      'MATERIALIZATION_REQUEST_ID_CONFLICT',
      'requestId is required and must be 8-64 characters of [A-Za-z0-9_-]',
      400,
    );
  }

  // Deduplicated but ORDER-PRESERVING: the sheet comes off the printer in the
  // order the operator ticked the rows.
  const selection = Array.from(new Set(args.custodyRecordIds));
  if (selection.length === 0) {
    throw new CustodyServiceError(
      'CUSTODY_LABEL_SELECTION_INVALID',
      'custodyRecordIds must name at least one custody record',
      400,
    );
  }
  if (selection.length > MAX_LABELS_PER_REQUEST) {
    throw new CustodyServiceError(
      'CUSTODY_LABEL_SELECTION_INVALID',
      `A label request may name at most ${MAX_LABELS_PER_REQUEST} custody records`,
      400,
    );
  }

  // Read from the AUTHENTICATED actor's resolved permission set, never from
  // the request body — see the PERMISSION note above.
  const mayMaterialize = args.actorPermissions.has('inventory.transfer.create');

  return await prisma.$transaction(
    async (tx) => {
      await acquireMaterializationRequestLock(tx, siteId, requestId);

      // ASCENDING ID ORDER, deliberately not selection order: two operators
      // ticking the same two rows in opposite orders must not deadlock.
      const locked = new Map<string, CustodyRow>();
      for (const id of [...selection].sort()) {
        try {
          locked.set(id, await lockCustodyRecord(tx, id, siteId));
        } catch (err) {
          if (err instanceof CustodyServiceError && err.code === 'CUSTODY_RECORD_NOT_FOUND') {
            // Fail-closed and NAMELESS, matching
            // resolveCustodyRecordsForLabels: a foreign id and a nonexistent
            // one answer identically, so the response is no existence oracle.
            throw new CustodyServiceError(
              'CUSTODY_LABEL_RECORDS_NOT_FOUND',
              'One or more custody records were not found in this site',
              404,
            );
          }
          throw err;
        }
      }

      // ── PASS 1: PLAN. Nothing is written here, so every refusal below
      // leaves the database exactly as it found it.
      type UnitPlan = { row: CustodyRow; printableIds: string[]; materializeCount: number };
      const plans: UnitPlan[] = [];

      for (const id of selection) {
        const row = locked.get(id)!;

        // An aggregate an operator can physically reach, holding a whole
        // number of boxes, is the case this task exists for.
        //
        // R5 replaced the inline `quantity > 1 && Number.isInteger(quantity)`
        // with the shared predicate rather than leaving a second copy of it:
        // labelReconciliation.ts's read model decides "labeled vs unlabeled"
        // by the NEGATION of this exact test, so if the two ever spelled it
        // differently the modal would offer a sticker count the print path
        // then refused to produce. Same rule, one place.
        if (row.isActive && isAggregateQuantity(row.quantity)) {
          if (!MATERIALIZABLE_LOCATIONS.has(row.location as CustodyLocation)) {
            throw new CustodyServiceError(
              'CUSTODY_NOT_MATERIALIZABLE',
              `A parcel in ${row.location} cannot be given per-unit physical identities`,
              409,
            );
          }
          // The ITEM's tracking mode, read tenant-scoped behind the locked
          // row. `itemId` is a plain FK and a scalar FK is not proof of
          // same-tenancy, so `siteId` is pinned alongside it.
          const item = await tx.inventoryItem.findFirst({
            where: { id: row.itemId, siteId },
            select: { trackingType: true },
          });
          if (!item) {
            throw new CustodyServiceError(
              'CUSTODY_LABEL_RECORDS_NOT_FOUND',
              'One or more custody records were not found in this site',
              404,
            );
          }
          if (!MATERIALIZABLE_TRACKING_TYPES.has(item.trackingType)) {
            throw new CustodyServiceError(
              'CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE',
              `A product tracked as ${item.trackingType} cannot be given per-unit physical identities`,
              409,
            );
          }
          if (row.quantity > MAX_MATERIALIZED_UNITS_PER_REQUEST) {
            throw new CustodyServiceError(
              'CUSTODY_LABEL_SELECTION_INVALID',
              `At most ${MAX_LABELS_PER_REQUEST} labels may be printed in one request`,
              400,
            );
          }
          plans.push({ row, printableIds: [], materializeCount: row.quantity });
          continue;
        }

        // Already one unit, or a fractional parcel that is physically one
        // container: print the code it already carries.
        if (row.isActive) {
          plans.push({ row, printableIds: [row.id], materializeCount: 0 });
          continue;
        }

        // The reprint branch — an exhausted aggregate resolved to the units
        // that replaced it. A stale client still holding the aggregate's id
        // therefore reprints the right sheet instead of being refused.
        const existing = await findMaterializedUnitIdsForSource(tx, siteId, row.id);
        plans.push({
          row,
          printableIds: existing.length > 0 ? existing : [row.id],
          materializeCount: 0,
        });
      }

      const plannedLabels = plans.reduce(
        (total, plan) => total + (plan.materializeCount > 0 ? plan.materializeCount : plan.printableIds.length),
        0,
      );
      if (plannedLabels > MAX_LABELS_PER_REQUEST) {
        throw new CustodyServiceError(
          'CUSTODY_LABEL_SELECTION_INVALID',
          `At most ${MAX_LABELS_PER_REQUEST} labels may be printed in one request; this selection needs ${plannedLabels}`,
          400,
        );
      }

      if (!mayMaterialize && plans.some((plan) => plan.materializeCount > 0)) {
        throw new CustodyServiceError(
          'CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN',
          'Printing labels for this selection requires creating physical unit identities, ' +
            'which this role may not do',
          403,
        );
      }

      // ── PASS 2: APPLY. Everything above has already agreed this is legal
      // and printable.
      const groups: PrintableUnitGroup[] = [];
      for (const plan of plans) {
        if (plan.materializeCount === 0) {
          groups.push({
            selectedCustodyRecordId: plan.row.id,
            printableCustodyRecordIds: plan.printableIds,
            createdCount: 0,
          });
          continue;
        }
        const { created } = await applyUnitMaterialization(
          tx,
          args,
          plan.row,
          plan.materializeCount,
          requestId,
        );
        groups.push({
          selectedCustodyRecordId: plan.row.id,
          printableCustodyRecordIds: created.map((unit) => unit.id),
          createdCount: created.length,
        });
      }

      return {
        groups,
        printableCustodyRecordIds: groups.flatMap((group) => group.printableCustodyRecordIds),
        createdCount: groups.reduce((total, group) => total + group.createdCount, 0),
      };
    },
    // A 240-unit split is four statements, not 240 round-trips, but it also
    // waits on row locks another operator may be holding. The default 5s
    // interactive-transaction budget is tight enough for that to surface as a
    // spurious failure under contention.
    { timeout: 20_000, maxWait: 10_000 },
  );
}

// ── Receipt-scoped labels (EPIC-05-TRACE-UNIT-001-R1) ──────────────────────

/**
 * The provenance string an approved purchase invoice stamps on the RECEIVE
 * event of every parcel it materializes.
 *
 * Written by purchasing.ts#recordPurchaseReceiptCustody as
 * `purchase_invoice:<invoiceId>`, and unchanged since EPIC-05-TRACE-UNIT-001
 * (which deliberately kept it when it retired the `PI-` qrCode prefix,
 * precisely because THIS is where receipt provenance authoritatively lives).
 * Exported so a caller and a test name the one constant instead of each
 * re-spelling the literal.
 */
export const PURCHASE_RECEIPT_REASON_PREFIX = 'purchase_invoice:';

/**
 * Resolves the custody parcels one approved purchase invoice materialized —
 * the read behind "print the labels for THIS delivery".
 *
 * ── WHY THE RECEIVE EVENT, AND NOT ANYTHING ELSE ────────────────────────
 * The parcel row itself carries no invoice column, and adding one would be a
 * migration for a fact the system already records. Its RECEIVE event does:
 * `reason = purchase_invoice:<invoiceId>`, written inside
 * approvePurchaseInvoice's own transaction, one event per materialized unit.
 * That is authoritative provenance, not a heuristic — which is exactly what
 * matching on item, date, "the newest N rows" or the retired `PI-` qrCode
 * prefix would have been. A parcel that was NOT created by this invoice
 * cannot carry this reason, and one that was cannot lose it (custody events
 * are append-only).
 *
 * A parcel that has since been split, transferred, consumed or written off
 * keeps its original RECEIVE event, so it still resolves here — which is
 * correct: relabelling a box that has moved is an ordinary reprint, and the
 * identifier it carries is the same string it has always carried.
 *
 * ── TENANT SCOPE: TWO INDEPENDENT CLINIC PREDICATES ─────────────────────
 * The invoice is resolved by `{ id, siteId }` TOGETHER, so a foreign or
 * nonexistent invoice both answer PURCHASE_RECEIPT_NOT_FOUND with no id named
 * — no existence oracle, and no cross-site subset can be reached by
 * guessing an id. The parcel query then carries `siteId` again on BOTH the
 * record and its events, so even a (impossible) reason string crafted in
 * another site could not pull a row across the boundary. The caller's
 * site comes from inventoryContext(req); the body/params never name one.
 *
 * ── READS ONLY, AND MINTS NOTHING ───────────────────────────────────────
 * This is the same kind of read as resolveCustodyRecordsForLabels above: no
 * transaction, no custody event, no stock touch, and — the invariant that
 * matters — NO identifier. It returns each parcel's ALREADY-PERSISTED
 * `qrCode`, so printing this delivery's sheet ten times prints the same ten
 * codes. It is deliberately incapable of materializing a unit that the
 * receipt did not already create: it has no create path at all.
 */
export async function resolvePurchaseReceiptLabelRecords(args: {
  siteId: string;
  purchaseInvoiceId: string;
}): Promise<
  Array<{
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
    expiryDate: Date | null;
    /**
     * EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect A) — how
     * many labels PRINTING THIS ROW actually produces, so the receipt label
     * SELECTION UI can show and sum real counts instead of assuming
     * one-row-equals-one-label. Computed with the SAME rule
     * ensurePrintablePhysicalUnits' own PLAN pass uses, never a second copy
     * that could drift: an active aggregate materializes `quantity` labels,
     * an already-single-unit row prints its own one code, and an exhausted
     * (already reprinted-elsewhere) aggregate resolves to however many
     * materialized units replaced it via the same
     * findMaterializedUnitIdsForSource lookup the print path itself uses.
     */
    labelCount: number;
  }>
> {
  const invoiceId = (args.purchaseInvoiceId ?? '').trim();
  if (!invoiceId) {
    throw new CustodyServiceError('PURCHASE_RECEIPT_NOT_FOUND', 'Purchase invoice not found', 404);
  }

  const invoice = await prisma.purchaseInvoice.findFirst({
    where: { id: invoiceId, siteId: args.siteId },
    select: { id: true },
  });
  if (!invoice) {
    throw new CustodyServiceError('PURCHASE_RECEIPT_NOT_FOUND', 'Purchase invoice not found', 404);
  }

  const rows = await prisma.inventoryCustodyRecord.findMany({
    where: {
      siteId: args.siteId,
      events: {
        some: {
          siteId: args.siteId,
          type: 'RECEIVE',
          reason: `${PURCHASE_RECEIPT_REASON_PREFIX}${invoice.id}`,
        },
      },
    },
    select: {
      id: true,
      qrCode: true,
      quantity: true,
      isActive: true,
      location: true,
      itemId: true,
      item: { select: { name: true, unit: true, trackingType: true } },
      batch: { select: { lotNo: true, serialNo: true, expiryDate: true } },
    },
    // Receipt order: the sheet comes off the printer in the order the units
    // were materialized, which is the order the boxes came off the pallet.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const labelCounts = await Promise.all(
    rows.map(async (row) => {
      if (row.isActive) {
        return isAggregateQuantity(row.quantity) ? row.quantity : 1;
      }
      // Exhausted aggregate: it was already split (by this action or a
      // different one, e.g. the warehouse-wide label dialog) into the units
      // that now carry its labels. Same reprint-resolution the print path
      // itself runs, so this count can never disagree with what actually
      // gets printed.
      const existing = await findMaterializedUnitIdsForSource(prisma, args.siteId, row.id);
      return existing.length > 0 ? existing.length : 1;
    }),
  );

  return rows.map((row, index) => ({
    id: row.id,
    qrCode: row.qrCode,
    quantity: row.quantity,
    isActive: row.isActive,
    location: row.location,
    itemId: row.itemId,
    itemName: row.item.name,
    unitLabel: row.item.unit ?? null,
    trackingType: row.item.trackingType,
    lotNo: row.batch?.lotNo ?? null,
    serialNo: row.batch?.serialNo ?? null,
    expiryDate: row.batch?.expiryDate ?? null,
    labelCount: labelCounts[index],
  }));
}

// ── HANDOVER (staff/warehouse -> practitioner, two-step accept) ────────────

/**
 * Initiates a handover. Moves the parcel to IN_TRANSIT with
 * custodianUserId set to the INTENDED recipient (not null) — this is a
 * deliberate modeling choice: it makes acceptHandover()'s own holder check
 * ("the accepting actor must equal the IN_TRANSIT custodian") fall out of
 * the exact same evaluateTransition() rule used everywhere else, with no
 * special case for "pending" custody. pendingAcceptanceForUserId is set to
 * the same user purely as an explicit, queryable "awaiting my accept" flag
 * for the /custody/mine view.
 *
 * Optional partial-quantity split — EPIC-05-UX-CONV-001 (production
 * follow-up, GAP 1). Reuses the exact same applyMovementOrSplit() a
 * partial TRANSFER already goes through (same validation, same
 * QUANTITY/LOT-only + SERIALIZED-indivisible rule, same FOR-UPDATE
 * concurrency guarantee, same stock invariant), with `eventType: 'HANDOVER'`
 * and a target location of IN_TRANSIT instead of STAFF. The
 * pendingAcceptanceForUserId follow-up update below is applied to
 * `result.record.id` — the destination split record on a partial handover,
 * the transitioned row itself on a full one — so the recipient's
 * "awaiting my accept" flag always lands on the parcel they can actually
 * accept, never the reduced source they never touched.
 */
export async function handoverToPractitioner(args: CustodyActorContext & {
  custodyRecordIds: string[];
  toPractitionerUserId: string;
  isOverride?: boolean;
  overrideReason?: string | null;
  quantities?: Record<string, number>;
}): Promise<CustodyMutationResult[]> {
  const results = await runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction(async (tx) => {
      const result = await applyMovementOrSplit(
        tx,
        args,
        id,
        'HANDOVER',
        { location: 'IN_TRANSIT', custodianUserId: args.toPractitionerUserId },
        args.quantities?.[id],
        { isOverride: args.isOverride, overrideReason: args.overrideReason },
      );
      const record = await tx.inventoryCustodyRecord.update({
        where: { id: result.record.id },
        data: { pendingAcceptanceForUserId: args.toPractitionerUserId },
      });
      return { record: record as unknown as CustodyRow, event: result.event, sourceRecord: result.sourceRecord };
    }),
  );
  await notifyAssignedCustodian(args, results, args.toPractitionerUserId, 'HANDOVER');
  return results;
}

export async function acceptHandover(args: CustodyActorContext & {
  custodyRecordIds: string[];
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction((tx) =>
      applyTransition(tx, args, id, 'HANDOVER', { location: 'PRACTITIONER', custodianUserId: args.actorUserId }, {
        // SEC (NoraStock hardening; pre-existing NoraMedi gap): only the INTENDED recipient may accept, and only a
        // parcel that is actually IN_TRANSIT. The generic holder check is a no-op for RETURN_PENDING (no individual
        // custodian) and would let any handover-permitted actor "accept" a pending return into their own custody.
        precondition: (row) => {
          if (row.location !== 'IN_TRANSIT' || row.pendingAcceptanceForUserId !== args.actorUserId) {
            throw new CustodyServiceError('NOT_HOLDER', 'This parcel is not awaiting your acceptance', 409);
          }
        },
      }),
    ),
  );
}

// ── RETURN (practitioner/staff -> RETURN_PENDING -> warehouse) ─────────────

/**
 * Single function for both legs of a return, per the contract's minimum
 * export list. Which leg runs is derived from the locked row's CURRENT
 * location, not from a caller-supplied flag:
 *   - held (STAFF/PRACTITIONER) -> RETURN_PENDING: the holder initiates the
 *     return (gated on inventory.return.create at the route).
 *   - RETURN_PENDING -> WAREHOUSE: the warehouse confirms physical receipt
 *     (gated on inventory.return.receive at the route). RETURN_PENDING has
 *     no individual custodian (see custodyStateMachine.ts header, decision
 *     3), so this leg is not holder-checked — any actor with
 *     return.receive may accept it.
 * No stock ever moves on a return: the parcel was never consumed, so
 * InventoryItem.currentStock/InventoryBatch.quantity are untouched.
 */
export async function returnCustody(args: CustodyActorContext & {
  custodyRecordIds: string[];
  reason?: string | null;
  isOverride?: boolean;
  overrideReason?: string | null;
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction(async (tx) => {
      const peek = await tx.inventoryCustodyRecord.findFirst({
        where: { id, siteId: args.siteId },
        select: { location: true },
      });
      if (!peek) throw new CustodyServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site', 404);
      const peekedLocation = peek.location;

      const to: { location: CustodyLocation; custodianUserId: string | null } =
        peek.location === 'RETURN_PENDING'
          ? { location: 'WAREHOUSE', custodianUserId: null }
          : { location: 'RETURN_PENDING', custodianUserId: null };

      return applyTransition(tx, args, id, 'RETURN', to, {
        reason: args.reason,
        isOverride: args.isOverride,
        overrideReason: args.overrideReason,
        // SEC: the leg is authorised from the LOCKED row, in the service (not only at the route): the warehouse
        // receipt leg needs inventory.return.receive, the initiating leg needs inventory.return.create.
        precondition: (row) => {
          if (row.location !== peekedLocation) {
            throw new CustodyServiceError('CUSTODY_STATE_CHANGED', 'Custody record changed concurrently; retry', 409);
          }
          const needed = row.location === 'RETURN_PENDING' ? 'inventory.return.receive' : 'inventory.return.create';
          if (!args.actorPermissions.has(needed)) {
            throw new CustodyServiceError('INSUFFICIENT_PERMISSION', `This action requires ${needed}`, 403);
          }
        },
      });
    }),
  );
}

// ── CONSUME ──────────────────────────────────────────────────────────────

// resolveTreatmentCaseLinkage (NoraMedi) is REMOVED: NoraStock has no treatment cases; the integrated product resolves its own references.

/**
 * DHBS-UIG-002 — the canonical clinical-linkage guard for a custody CONSUME.
 *
 * `patientId`, `appointmentId`, `treatmentCaseId` and `treatmentPlanProcedureId`
 * arrive in the request body. Before this guard they were persisted on the
 * CONSUME event and the stock InventoryTransaction after nothing more than a
 * foreign-key EXISTENCE check, so a practitioner holding `inventory.consume`
 * could attach another site's (or another organization's) patient, visit or
 * procedure to a stock movement, and later surface that patient's identity in
 * the recall lookup and the custody history of the attacker's own site.
 *
 * It runs INSIDE the consume transaction, on `tx`, before any stock, batch,
 * custody-event or audit write, so a refusal leaves the database exactly as it
 * was and the checks see the same snapshot the writes commit against:
 *
 *   - treatmentCase    : this site, not soft-deleted
 *   - procedure        : this site; belongs to the named case when one is named, otherwise
 *                        its own case must be live (a procedure has no soft-delete of its own)
 *   - appointment      : this site, not soft-deleted
 *   - every reference above, plus the body patientId, must name ONE patient
 *   - that patient     : this organization, not soft-deleted, and served by this
 *                        site under the product's single definition
 *                        (patientInClinicWhere: owner site, preferred branch,
 *                        or an ACTIVE PatientClinic link — a REVOKED link grants
 *                        nothing)
 *
 * `treatmentCaseId` keeps its documented precedence: the patient is the case's
 * patient. A body `patientId` that contradicts it is refused here (the HTTP
 * route derives the patient from the case before calling, so it never sends
 * a contradiction). A missing `patientId` is filled in from the validated
 * references (case, procedure or appointment — they must all agree on one
 * patient), so an appointment-only or procedure-only consume is recorded
 * against its verified patient instead of silently losing the attribution.
 * Nothing is inferred beyond what those site-owned rows state.
 *
 * Every failure is the same CUSTODY_LINKAGE_INVALID with the same message and
 * never echoes an identifier. A concurrent change of a link/appointment/case
 * is serializable with this check in either order (consume-then-change and
 * change-then-consume both leave a state the other order could have produced),
 * so no extra row lock is taken.
 */
export type ConsumeClinicalLinkage = Partial<Record<LinkageField, string | null>>;

function linkageInvalid(): CustodyServiceError {
  return new CustodyServiceError(
    'CUSTODY_LINKAGE_INVALID',
    'A linkage reference (subjectRef, externalSource, externalRefType, externalRefId, externalGroupRef, externalVisitRef) must be a string of at most 200 characters',
    400,
  );
}

/**
 * The per-parcel result runBatch() yields when the linkage guard refuses, built from the very same error.
 */
export function consumeLinkageRefusalResults(custodyRecordIds: string[]): CustodyMutationResult<never>[] {
  const err = linkageInvalid();
  return custodyRecordIds.map((custodyRecordId) => ({ custodyRecordId, ok: false as const, code: err.code, message: err.message }));
}

/**
 * NoraStock replacement of NoraMedi's assertConsumeLinkageInTx: the clinical-reference validation (patient / appointment /
 * treatment case / procedure ownership, sharing and visibility) is REMOVED — the integrated product validates its own references
 * before calling and NoraStock stores them opaquely. Only the SHAPE is checked (strings, at most 200 characters; blank → null),
 * and the result is the normalized set of columns written on the CONSUME event and the stock movement. Refusal is the same
 * CUSTODY_LINKAGE_INVALID / 400 and runs before any stock, batch, custody-event or audit write.
 */
export function assertConsumeLinkageShape(linkage: Record<string, unknown>): Record<LinkageField, string | null> {
  const shape = validateLinkageShape(linkage);
  if (!shape.ok) throw linkageInvalid();
  return normalizeLinkageRefs(linkage);
}

export async function consumeCustody(args: CustodyActorContext & {
  custodyRecordIds: string[];
  reason?: string | null;
  subjectRef?: string | null;
  externalSource?: string | null;
  externalRefType?: string | null;
  externalRefId?: string | null;
  externalGroupRef?: string | null;
  externalVisitRef?: string | null;
  /** Required to consume an EXPIRED batch; ignored (and unaudited) for a
   * usable one. See assertBatchUsable() below. */
  overrideReason?: string | null;
  /**
   * EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 2) — optional per-record
   * partial-quantity map, keyed by custodyRecordId, same contract as
   * transferCustody()/handoverToPractitioner()'s own `quantities`. A missing
   * entry (or a value equal to the record's current quantity) consumes the
   * FULL record, byte-identical to before this field existed. A smaller
   * value splits the record via applyMovementOrSplit: the split-off portion
   * is what actually transitions to CONSUMED (and is what leaves stock), the
   * remainder stays exactly where and with whomever it already was.
   * SERIALIZED items reject anything but the full quantity (a physical unit
   * is indivisible) — applyMovementOrSplit enforces this the same way it
   * already does for a partial transfer/handover.
   */
  quantities?: Record<string, number>;
  /** IntegrationClient id of an integration session whose `externalSource` was verified as its own (null otherwise); see routes/inventoryCustody.ts. */
  actorIntegrationId?: string | null;
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction(async (tx) => {
      // Same FOR UPDATE lock applyTransition takes internally (postgres row
      // locks are reentrant within one transaction, so applyTransition's own
      // lockCustodyRecord call below just re-reads the row it already
      // holds) — acquired here FIRST so the expired-batch guard can run,
      // and roll the whole draw back via a thrown error, BEFORE the CONSUME
      // transition/event is ever written. batchService.ts's assertBatchUsable
      // doc comment: "the single shared guard ... MUST call this before
      // committing the draw" — reused as-is, not re-implemented here.
      const row = await lockCustodyRecord(tx, id, args.siteId);
      // Item row lock + reservation read BEFORE any write (lock order custody record -> item, the same order the stock decrement always
      // implied): taking it later, after the event insert's FK share-lock on the item, deadlocks two concurrent consumes of one item.
      const reservedNow = await lockItemAndReadReserved(tx, args.siteId, row.itemId);

      // NoraMedi parity (orchestrator decision): the holder check for CONSUME is
      // the state machine's — enforced in applyMovementOrSplit below — and fires
      // only when the parcel is in an individually-held location (STAFF /
      // PRACTITIONER / IN_TRANSIT): nobody can consume another person's custody.
      // A role holding `inventory.consume` may still consume a WAREHOUSE parcel
      // directly (e.g. scan-to-consume), exactly as in NoraMedi. The stricter
      // "own custody only" reading of the permission matrix comment is recorded
      // as an open product decision (docs/extraction/decisions.md), not enforced.

      // DHBS-UIG-002 — clinical linkage is proven HERE, inside the canonical
      // transaction and before the batch checks, the custody event, the stock
      // decrement and any audit row, so a refusal writes nothing. The patient
      // recorded below is the guard's resolved one (case precedence).
      const linkage = assertConsumeLinkageShape({
        subjectRef: args.subjectRef,
        externalSource: args.externalSource,
        externalRefType: args.externalRefType,
        externalRefId: args.externalRefId,
        externalGroupRef: args.externalGroupRef,
        externalVisitRef: args.externalVisitRef,
      });

      let overridden = false;
      // EPIC-05-COST-001: the batch this specific parcel was drawn from is
      // the authoritative movement-time cost — captured here (same query
      // that already fetches the batch for the expiry check) so the
      // InventoryTransaction below can snapshot it, instead of leaving
      // unitCost null for the dashboard to reconstruct from CURRENT
      // batch/item price later.
      let batchUnitCostAtEvent: number | null = null;
      if (row.batchId) {
        await holdLotStatusOrRefuse(tx, args.siteId, row.batchId);
        const batch = await tx.inventoryBatch.findFirst({
          where: { id: row.batchId, siteId: args.siteId },
          select: { id: true, status: true, expiryDate: true, unitCost: true },
        });
        if (!batch) throw new CustodyServiceError('BATCH_NOT_FOUND', 'Batch not found in this site', 404);
        batchUnitCostAtEvent = batch.unitCost;

        // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section E) — assignFromStock
        // (this same file) already refuses drawing NEW custody from a
        // non-active batch; this parcel may have been checked out into
        // STAFF/PRACTITIONER custody BEFORE its batch was quarantined or
        // recalled, and until now nothing stopped it being consumed
        // afterward. No override exists for this — a quarantined/recalled
        // lot's whole point is that it must not enter patient use, unlike an
        // expiry, which assertBatchUsable() below lets a privileged actor
        // override with a reason.
        if (batch.status !== 'active') {
          throw new CustodyServiceError(
            'BATCH_NOT_ASSIGNABLE',
            `A ${batch.status} batch cannot be consumed`,
            409,
          );
        }

        try {
          overridden = assertBatchUsable(batch, {
            permissions: args.actorPermissions,
            overrideReason: args.overrideReason,
          }).overridden;
        } catch (err) {
          if (err instanceof ExpiredBatchUsageBlockedError) {
            // Covers both refusal branches assertBatchUsable documents:
            // no inventory.expiry.override permission, OR the permission
            // without a non-blank reason. Same code/message either way —
            // a caller-supplied reason from an unprivileged actor does not
            // change the outcome, per that function's own contract.
            throw new CustodyServiceError('INVENTORY_BATCH_EXPIRED', err.message, 403);
          }
          throw err;
        }
      }

      const result = await applyMovementOrSplit(tx, args, id, 'CONSUME', { location: 'CONSUMED', custodianUserId: null }, args.quantities?.[id], {
        reason: args.reason,
        ...linkage,
        // Only when assertBatchUsable actually granted an override — a
        // non-expired batch (or a parcel with no batch at all) must consume
        // exactly as before: isOverride stays falsy, no AuditLog row, event
        // recorded as an ordinary CONSUME. This is what reuses
        // applyTransition's EXISTING isOverride branch (AuditLog action
        // 'inventory_custody_override', entityType 'inventory_custody_record')
        // instead of inventing a second audit write path.
        isOverride: overridden ? true : undefined,
        overrideReason: overridden ? args.overrideReason : undefined,
      });

      // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 2) — `result.record` is
      // the record that actually transitioned to CONSUMED: on a full consume
      // (no quantities[id], or it equals the held quantity) that's the
      // original row, whose quantity field is untouched by a full move, so
      // this is identical to the old `result.before.quantity` in that case.
      // On a PARTIAL consume, `result.before` is still the row's quantity
      // BEFORE the split (the wrong amount to decrement) — `result.record`
      // is the newly-created destination record carrying exactly the
      // split-off (consumed) quantity, which is what stock must actually
      // move by.
      const qty = result.record.quantity;

      // Stock leaving the warehouse for custody was NEVER a consumption
      // (contract's whole point). Only here, on CONSUME, does
      // InventoryItem.currentStock actually move — guarded updateMany, same
      // race-safe pattern as inventory.ts's 'out' path and
      // treatmentStockDeduction.ts (no separate FOR UPDATE lock on
      // InventoryItem: the InventoryCustodyRecord lock already serializes
      // concurrent custody mutations on this exact parcel, and the guarded
      // WHERE currentStock >= qty makes the decrement itself safe against
      // any other concurrent writer of this item's stock).
      const item = await tx.inventoryItem.findUniqueOrThrow({
        where: { id: result.before.itemId },
        select: { consumptionUnitId: true, unitCost: true },
      });

      // Accounting review 2026-11 (M6): stock promised to ACTIVE integration reservations is not available to a custody consume
      // (decisions.md row 26). Practitioners keep consuming directly from the warehouse (row 10); only the reserved part is protected.
      const itemUpdate = await tx.inventoryItem.updateMany({
        where: { id: result.before.itemId, siteId: args.siteId, currentStock: { gte: sumExact([qty, reservedNow], SCALE.quantity) } },
        data: { currentStock: { decrement: qty } },
      });
      if (itemUpdate.count !== 1) {
        await throwReservedOrInsufficient(tx, args.siteId, result.before.itemId, qty, reservedNow, 'Insufficient item stock to consume this parcel');
      }

      if (result.before.batchId) {
        const batchUpdate = await tx.inventoryBatch.updateMany({
          where: { id: result.before.batchId, siteId: args.siteId, quantity: { gte: qty } },
          data: { quantity: { decrement: qty } },
        });
        if (batchUpdate.count !== 1) {
          throw new CustodyServiceError('INSUFFICIENT_CUSTODY_QUANTITY', 'Insufficient batch quantity to consume this parcel', 409);
        }
      }

      // EPIC-05-COST-001: snapshot the movement-time cost onto the
      // transaction itself — the batch this parcel came from when one is
      // linked, else the item's own cost. Neither InventoryBatch.unitCost
      // nor InventoryItem.unitCost is guaranteed to still hold this value by
      // the time anything reads this row later (both can legitimately drift
      // after receipt), so this must be captured now, not re-derived then.
      const unitCostAtEvent = batchUnitCostAtEvent ?? item.unitCost ?? null;

      const consumeMovement = await tx.inventoryTransaction.create({
        data: {
          siteId: args.siteId,
          itemId: result.before.itemId,
          type: 'out',
          quantity: qty,
          unitCost: unitCostAtEvent,
          // NoraMedi: treatment procedure/case id present → 'treatment_use'. NoraStock: the opaque external ref / group present.
          reason: linkage.externalRefId || linkage.externalGroupRef ? 'treatment_use' : 'usage',
          // Ledger identity (reversal authorization): only a verified integration session may set it (routes/inventoryCustody.ts).
          externalSource: args.actorIntegrationId ? linkage.externalSource : null,
          writtenByIntegrationId: args.actorIntegrationId ?? null,
          externalRefType: linkage.externalRefType,
          externalRefId: linkage.externalRefId,
          externalGroupRef: linkage.externalGroupRef,
          batchId: result.before.batchId,
          performedById: args.actorUserId,
          unitId: item.consumptionUnitId,
          quantityInBaseUnit: qty,
          notes: `Custody consume: ${id}`,
          // Traces this stock movement back to the exact custody event that
          // caused it. treatmentPlanProcedureId/treatmentCaseId above stay
          // the authoritative clinical linkage — this is purely for
          // "why did stock move" custody-side traceability.
          referenceType: 'CUSTODY_EVENT',
          referenceId: result.event.id,
        },
        select: { id: true },
      });

      // Integration events (same tx): the canonical movement, and the custody-level consume. Payloads are ids + quantity only —
      // NEVER subjectRef or any other linkage value.
      await enqueueStockMovementRecorded(tx, args, { movementId: consumeMovement.id, itemId: result.before.itemId, type: 'out', quantity: qty });
      await enqueueOutboxEvent(tx, {
        organizationId: args.organizationId,
        siteId: args.siteId,
        eventType: 'custody.consumed',
        aggregateType: 'custody_record',
        aggregateId: result.record.id,
        payload: {
          custodyRecordId: result.record.id,
          custodyEventId: result.event.id,
          movementId: consumeMovement.id,
          itemId: result.before.itemId,
          batchId: result.before.batchId ?? null,
          quantity: qty,
        },
      });

      return { record: result.record, event: result.event };
    }),
  );
}

// ── LOSS / DAMAGE / EXPIRY reporting ────────────────────────────────────

export async function markLost(args: CustodyActorContext & {
  custodyRecordIds: string[];
  reason: string;
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction((tx) =>
      applyTransition(tx, args, id, 'LOST', { location: 'LOST', custodianUserId: null }, { reason: args.reason }),
    ),
  );
}

export async function markDamaged(args: CustodyActorContext & {
  custodyRecordIds: string[];
  reason: string;
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction((tx) =>
      applyTransition(tx, args, id, 'DAMAGED', { location: 'DAMAGED', custodianUserId: null }, { reason: args.reason }),
    ),
  );
}

export async function markExpired(args: CustodyActorContext & {
  custodyRecordIds: string[];
  reason?: string | null;
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction((tx) =>
      applyTransition(tx, args, id, 'EXPIRED', { location: 'EXPIRED', custodianUserId: null }, { reason: args.reason }),
    ),
  );
}

/**
 * Finalizes a loss/damage report: requires inventory.loss.approve (route
 * layer) and inventory.adjust (state-machine terminal-location override —
 * WAREHOUSE_MANAGER holds both). Writes the stock write-off
 * (InventoryTransaction reason 'wastage') that markLost/markDamaged
 * deliberately did NOT write, and — because this always runs with
 * isOverride:true — an AuditLog row in the same transaction.
 */
export async function approveLossReport(args: CustodyActorContext & {
  custodyRecordIds: string[];
  reason: string;
}): Promise<CustodyMutationResult[]> {
  return runBatch(args.custodyRecordIds, (id) =>
    prisma.$transaction(async (tx) => {
      // Peek (no lock yet — applyTransition's own lockCustodyRecord takes
      // the authoritative FOR UPDATE lock immediately after this) just to
      // know which terminal location to target: the approval is a
      // same-location no-op move (LOST -> LOST or DAMAGED -> DAMAGED), which
      // the terminal-lock path still requires ADJUSTMENT+override for even
      // though the destination equals the origin — this call exists to
      // record and audit the approval, not to relocate the parcel. If the
      // location changes between this peek and the lock, evaluateTransition
      // re-validates against the freshly locked row and simply rejects a
      // now-stale target (e.g. NOT_A_LOSS_REPORT never fires falsely; a
      // genuine race instead surfaces as a normal transition failure).
      const peek = await tx.inventoryCustodyRecord.findFirst({
        where: { id, siteId: args.siteId },
        select: { location: true, itemId: true },
      });
      if (!peek) throw new CustodyServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site', 404);
      if (peek.location !== 'LOST' && peek.location !== 'DAMAGED') {
        throw new CustodyServiceError('NOT_A_LOSS_REPORT', 'This parcel is not in a lost/damaged state', 409);
      }
      const terminal = peek.location as 'LOST' | 'DAMAGED';
      // Item lock + reservation read before any write (deadlock-free order; see consumeCustody).
      const reservedNow = await lockItemAndReadReserved(tx, args.siteId, peek.itemId);

      const result = await applyTransition(
        tx,
        args,
        id,
        'ADJUSTMENT',
        { location: terminal, custodianUserId: null },
        {
          isOverride: true,
          overrideReason: args.reason,
          reason: args.reason,
          precondition: (row) => {
            if (row.location !== 'LOST' && row.location !== 'DAMAGED') {
              throw new CustodyServiceError('NOT_A_LOSS_REPORT', 'This parcel is not in a lost/damaged state', 409);
            }
          },
        },
      );

      const qty = result.before.quantity;

      // EPIC-05-TRACE-UNIT-001-R6: a parcel whose stock was already written
      // off — through R6's manual OUT/adjustment (which moves a unit to
      // DAMAGED/LOST AND writes its ledger row in one transaction), or
      // through an earlier approval of this very report — must not be
      // written off twice. The witness is the ledger itself: any
      // InventoryTransaction referencing one of this record's custody
      // events already moved currentStock for this physical unit. Checked
      // AFTER the row lock (applyTransition above holds it), so two racing
      // approvals serialize onto one write-off.
      const priorEvents = await tx.inventoryCustodyEvent.findMany({
        where: { siteId: args.siteId, custodyRecordId: id, id: { not: result.event.id } },
        select: { id: true, reason: true },
      });
      // An R6 manual OUT / negative adjustment retires the unit AND writes
      // its ledger row in ONE transaction; its custody event carries the
      // ledger row's id in `MANUAL_STOCK_OUT:<transactionId>:<reason>`. That
      // event is itself the witness that stock already moved for this unit.
      if (priorEvents.some((e) => e.reason?.startsWith(MANUAL_STOCK_OUT_REASON_PREFIX))) {
        throw new CustodyServiceError(
          'CUSTODY_ALREADY_WRITTEN_OFF',
          'This parcel left stock through a manual stock movement; approving it again would double-count',
          409,
        );
      }
      if (priorEvents.length > 0) {
        const writtenOff = await tx.inventoryTransaction.findFirst({
          where: {
            siteId: args.siteId,
            referenceType: 'CUSTODY_EVENT',
            referenceId: { in: priorEvents.map((e) => e.id) },
          },
          select: { id: true },
        });
        if (writtenOff) {
          throw new CustodyServiceError(
            'CUSTODY_ALREADY_WRITTEN_OFF',
            'This parcel\'s stock has already been written off; approving it again would double-count',
            409,
          );
        }
      }

      // EPIC-05-COST-001: read cost BEFORE the mutations below — same
      // authoritative source as consumeCustody (the specific batch this
      // parcel came from, else the item's own cost), snapshotted onto the
      // write-off transaction so it survives any later item/batch price
      // drift. Neither updateMany below returns column values, so these are
      // separate reads.
      const itemForCost = await tx.inventoryItem.findUniqueOrThrow({
        where: { id: result.before.itemId },
        select: { unitCost: true },
      });
      let batchUnitCostAtEvent: number | null = null;
      if (result.before.batchId) {
        // NORASTOCK-008: this path decrements the lot row below; holding the lot status first keeps it out of a recall's
        // lot-row -> custody-row (event FK) lock order (the recall waits for this commit, or this refuses while the recall runs).
        await holdLotStatusOrRefuse(tx, args.siteId, result.before.batchId);
        const batchForCost = await tx.inventoryBatch.findFirst({
          where: { id: result.before.batchId, siteId: args.siteId },
          select: { unitCost: true },
        });
        batchUnitCostAtEvent = batchForCost?.unitCost ?? null;
      }
      const unitCostAtEvent = batchUnitCostAtEvent ?? itemForCost.unitCost ?? null;

      // Accounting review 2026-11 (M6): an approved write-off may not eat into stock promised to an ACTIVE reservation
      // (decisions.md row 26). The loss REPORT stays recorded; the approval can be retried once the reservation is released,
      // committed or expired.
      const itemUpdate = await tx.inventoryItem.updateMany({
        where: { id: result.before.itemId, siteId: args.siteId, currentStock: { gte: sumExact([qty, reservedNow], SCALE.quantity) } },
        data: { currentStock: { decrement: qty } },
      });
      if (itemUpdate.count !== 1) {
        await throwReservedOrInsufficient(tx, args.siteId, result.before.itemId, qty, reservedNow, 'Insufficient item stock to write off this parcel');
      }

      if (result.before.batchId) {
        const batchUpdate = await tx.inventoryBatch.updateMany({
          where: { id: result.before.batchId, siteId: args.siteId, quantity: { gte: qty } },
          data: { quantity: { decrement: qty } },
        });
        if (batchUpdate.count !== 1) {
          throw new CustodyServiceError('INSUFFICIENT_CUSTODY_QUANTITY', 'Insufficient batch quantity to write off this parcel', 409);
        }
      }

      const wastageMovement = await tx.inventoryTransaction.create({
        data: {
          siteId: args.siteId,
          itemId: result.before.itemId,
          type: 'out',
          quantity: qty,
          unitCost: unitCostAtEvent,
          reason: 'wastage',
          batchId: result.before.batchId,
          performedById: args.actorUserId,
          notes: `Custody loss approval (${terminal.toLowerCase()}): ${id} — ${args.reason}`,
          // Same traceability as consumeCustody — not explicitly required by
          // the CONSUME-only instruction, but this write-off is equally a
          // custody-event-caused stock movement, so it gets the same trail.
          referenceType: 'CUSTODY_EVENT',
          referenceId: result.event.id,
        },
        select: { id: true },
      });
      await enqueueStockMovementRecorded(tx, args, { movementId: wastageMovement.id, itemId: result.before.itemId, type: 'out', quantity: qty });

      return { record: result.record, event: result.event };
    }),
  );
}

// ── Reads ────────────────────────────────────────────────────────────────

/**
 * EPIC-05-TRACE-UNIT-001-R2 — the hard row cap on GET /inventory/custody.
 *
 * The number is not new (it has been a bare `take: 200` since the custody
 * board shipped); naming and exporting it is. The label dialog on the Pro
 * overview lists this endpoint's rows and offers "select all visible", so a
 * site holding more parcels than the cap would have been shown a truncated
 * list with nothing on screen saying so — an operator ticking "select all"
 * would believe they had every parcel of that product and get the newest 200.
 *
 * The honest fix is disclosure, not a bigger number: the frontend mirrors
 * this constant (components/inventory/CustodyLabelPrintModal.tsx) and says
 * outright when the list is capped, telling the operator to narrow by
 * product — and the product filter is applied HERE, in the query, so
 * narrowing genuinely reaches past the cap instead of re-filtering the same
 * 200 rows client-side.
 */
export const CUSTODY_LIST_LIMIT = 200;

export async function listCustodyRecords(args: {
  siteId: string;
  location?: CustodyLocation;
  custodianUserId?: string;
  itemId?: string;
  /**
   * EPIC-05-INV-TRANSFER-001 — restrict to parcels physically sitting in one
   * InventoryLocation. Powers the transfer UI's "what is available to move
   * out of this shelf" list. Unset by default, same as every other filter
   * here — every pre-existing caller keeps its exact prior result set.
   */
  physicalLocationId?: string;
  /**
   * EPIC-05-UX-CONV-002 — filter by whether the parcel is STILL a live
   * custody record. Optional and UNSET by default, so every pre-existing
   * caller keeps the historical behaviour of seeing both open and closed
   * records; the board offers it because "who is holding something right
   * now" and "everything that was ever held" are different questions and the
   * page could previously only ask the second one.
   */
  isActive?: boolean;
}) {
  const where: Prisma.InventoryCustodyRecordWhereInput = { siteId: args.siteId };
  if (args.location) where.location = args.location;
  if (args.custodianUserId) where.custodianUserId = args.custodianUserId;
  if (args.itemId) where.itemId = args.itemId;
  if (args.physicalLocationId) where.physicalLocationId = args.physicalLocationId;
  if (args.isActive !== undefined) {
    where.isActive = args.isActive;
    // ── EPIC-05-TRACE-UNIT-001-R5, PRODUCTION DEFECT 2 ──────────────────
    // "Still a live custody record" must also mean "still represents
    // something physical".
    //
    // THE REPORTED DEFECT was a retired materialization source on the
    // operational board, offering actions over a parcel of nothing:
    //
    //     Bonding Ajanı · Miktar 0 · Depo · [Etiket Yazdır] [Geçmiş]
    //
    // R4 retires a fully-split aggregate as `quantity: 0, isActive: false`
    // (deliberately, to preserve provenance), so THAT row is already
    // excluded by the `isActive` predicate above. What actually put it on
    // screen was the board sending no status filter at all, which meant
    // "open AND closed" — fixed in CustodyBoard.tsx by defaulting to open.
    //
    // THIS GUARD IS THE SECOND HALF, and it is deliberately defensive
    // rather than load-bearing for that specific row. No current write path
    // produces an ACTIVE quantity-0 record: applyUnitMaterialization pairs
    // `quantity: 0` with `isActive: false`, and applyMovementOrSplit only
    // reaches its split branch when `qty < row.quantity`, so its remainder
    // is always positive. The guard exists for EXISTING PRODUCTION DATA,
    // which predates both of those invariants and is known to carry mixed
    // old/new representation — an empty-but-active parcel there would
    // otherwise be offered a sticker it has no box for. It is pinned by a
    // test that seeds exactly that legacy shape, so it is falsifiable
    // rather than merely plausible.
    //
    // Scoped to `isActive: true`, and that scoping is the point: `false` is
    // the HISTORY question ("everything that was ever held"), which is
    // precisely what a retired source answers. R4's reprint resolves through
    // those rows (findMaterializedUnitIdsForSource reads the retired
    // aggregate's own events), so hiding them from the closed view would
    // break reprint provenance — the one thing R5 must not regress. Nothing
    // is deleted and nothing is rewritten; one view stops showing tombstones.
    if (args.isActive) where.quantity = { gt: 0 };
  }

  return prisma.inventoryCustodyRecord.findMany({
    where,
    include: {
      item: { select: { id: true, name: true, trackingType: true, unit: true } },
      batch: { select: { id: true, lotNo: true, serialNo: true, expiryDate: true } },
      custodian: { select: { id: true, name: true } },
    },
    orderBy: { lastEventAt: 'desc' },
    take: CUSTODY_LIST_LIMIT,
  });
}

export async function listMyCustodyRecords(args: { siteId: string; custodianUserId: string }) {
  return prisma.inventoryCustodyRecord.findMany({
    where: { siteId: args.siteId, custodianUserId: args.custodianUserId, isActive: true },
    include: {
      item: { select: { id: true, name: true, trackingType: true, unit: true } },
      batch: { select: { id: true, lotNo: true, serialNo: true, expiryDate: true } },
    },
    orderBy: { lastEventAt: 'desc' },
  });
}

/**
 * GET /inventory/custody/assigned-to-me/:id — EPIC-05-UX-CONV-001 (PR #555
 * controller review). A generic custody TRANSFER/HANDOVER recipient is not
 * role-restricted (assertCustodianInSite above checks only active +
 * in-site membership), so FRONT_DESK/FINANCE can legally be handed
 * custody while holding NEITHER `inventory.assigned.read` nor
 * `inventory.location.read` — every other custody read 403s for them.
 *
 * This is the ownership-scoped fallback: access is proven by the query
 * itself (`id` + `custodianUserId` must both match), never by a permission,
 * so it is intentionally NOT registered behind requireInventoryPermission().
 * The route still re-verifies tenant + module entitlement for the record's
 * OWN site (checkInventoryAccessForSite with zero required permissions)
 * before returning it.
 *
 * Projection is minimum-necessary: identity, quantity, location, and the
 * lot/serial/expiry of the specific parcel. No patient linkage, no cost
 * field, no event history, no site-wide custody data — this is a single
 * row the recipient already physically holds, not a browsing surface.
 */
export async function getAssignedCustodyRecordForRecipient(args: {
  custodyRecordId: string;
  recipientUserId: string;
}) {
  return prisma.inventoryCustodyRecord.findFirst({
    where: { id: args.custodyRecordId, custodianUserId: args.recipientUserId },
    select: {
      id: true,
      siteId: true,
      quantity: true,
      location: true,
      lastEventAt: true,
      item: { select: { id: true, name: true, trackingType: true, unit: true } },
      batch: { select: { lotNo: true, serialNo: true, expiryDate: true } },
    },
  });
}

/**
 * GET /inventory/custody/assigned-to-me (list) — EPIC-05-UX-CONV-001
 * (custody-chain operational-flow correction), GAP 2.
 *
 * WAREHOUSE_STAFF can legally become the custodian of a STAFF-location
 * record (a holder-to-staff transfer, or a warehouse-manager assignment,
 * names them as `toCustodianUserId` — assertCustodianInSite has no role
 * check), but it does not hold `inventory.assigned.read`, so
 * GET /inventory/custody/mine (gated on that permission, and built for the
 * practitioner/courier home screen — consume, patient-linked return) 403s
 * for it. Widening `inventory.assigned.read` to WAREHOUSE_STAFF was
 * rejected (see PR #555 §12.2's own "Option B" reasoning, which applies
 * here identically): MyCustody.tsx renders Consume/patient-search
 * unconditionally, with no per-action permission projection, so admitting a
 * role that must never reach patient data would require rebuilding that
 * page's gating — a materially larger and riskier change than adding a
 * narrow ownership-scoped read.
 *
 * This is the LIST sibling of getAssignedCustodyRecordForRecipient above,
 * same ownership-only contract: access is proven by
 * `custodianUserId === recipientUserId` in the WHERE clause itself, never by
 * an `inventory.*` permission, so its route is deliberately NOT registered
 * behind requireInventoryPermission() either — see
 * inventoryRecordScopedGate.test.ts's OWNERSHIP_SCOPED_ROUTES allowlist.
 * Projection is the same minimum-necessary shape: no patient linkage, no
 * cost field, no event history, no `custodianUserId`, no QR identifier, no
 * pending-handover-acceptance flag — a caller who cannot open the Custody Board
 * (FRONT_DESK/FINANCE) or /my-custody (every role but
 * OWNER/ORG_ADMIN/SITE_MANAGER/PRACTITIONER/ASSISTANT) still needs to see what
 * they are physically holding, nothing more.
 */
export async function listAssignedCustodyRecordsForRecipient(args: {
  recipientUserId: string;
}) {
  return prisma.inventoryCustodyRecord.findMany({
    where: { custodianUserId: args.recipientUserId, isActive: true },
    select: {
      id: true,
      siteId: true,
      quantity: true,
      location: true,
      lastEventAt: true,
      item: { select: { id: true, name: true, trackingType: true, unit: true } },
      batch: { select: { lotNo: true, serialNo: true, expiryDate: true } },
    },
    orderBy: { lastEventAt: 'desc' },
  });
}

/**
 * GET /inventory/custody/:id — record + event history. `includeSubjectLinkage`
 * controls whether the opaque subjectRef/external* linkage fields are even
 * SELECTED on the events, not whether they're stripped afterward (contract
 * §4: "the custody read projection served to warehouse roles must omit
 * patient identity entirely" / "Do not select-then-strip").
 *
 * EPIC-05-UX-CONV-001D — `historyScope` narrows WHICH events of the chain the
 * caller may read (services/inventory/custodyHistoryVisibility.ts). It is
 * applied as a WHERE predicate, never as a post-fetch filter, so the `take`
 * budget below is never spent on rows the caller may not see and those rows
 * are never materialised. The RECORD itself is deliberately NOT narrowed by
 * scope: "where is this parcel and who holds it" is the pre-existing locate
 * capability that `inventory.location.read` grants and that the scan
 * workspace depends on; only the event history is minimum-necessary.
 *
 * No cost figure is selected anywhere in this function — not on the item, not
 * on the batch, not on the events — so a custody read can never become a
 * back door around `inventory.cost.read`. custodyHistoryAuthorization.test.ts
 * asserts that as a regression.
 */
export async function locateParcel(args: {
  siteId: string;
  /** Kept for call-site compatibility; NoraStock resolves no identity, so it is not needed. */
  organizationId?: string;
  custodyRecordId: string;
  includeSubjectLinkage: boolean;
  historyScope: CustodyHistoryScope;
  viewerUserId: string;
}) {
  const record = await prisma.inventoryCustodyRecord.findFirst({
    where: { id: args.custodyRecordId, siteId: args.siteId },
    include: {
      item: { select: { id: true, name: true, trackingType: true, unit: true } },
      batch: { select: { id: true, lotNo: true, serialNo: true, expiryDate: true, manufacturerBarcode: true } },
      custodian: { select: { id: true, name: true } },
      pendingAcceptanceFor: { select: { id: true, name: true } },
    },
  });
  if (!record) return null;

  const scopeWhere = custodyHistoryWhere(args.historyScope, args.viewerUserId);
  if (scopeWhere === false) {
    // Fail closed: the caller may read the parcel's location but none of its
    // movement history. An empty chain, never a partial leak.
    return { record, events: [] as Awaited<ReturnType<typeof prisma.inventoryCustodyEvent.findMany>> };
  }

  const events = await prisma.inventoryCustodyEvent.findMany({
    where: { custodyRecordId: record.id, siteId: args.siteId, ...(scopeWhere ?? {}) },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: {
      id: true,
      type: true,
      fromLocation: true,
      fromCustodianUserId: true,
      toLocation: true,
      toCustodianUserId: true,
      quantity: true,
      reason: true,
      isOverride: true,
      overrideReason: true,
      actorUserId: true,
      createdAt: true,
      // EPIC-05-UX-CONV-001D — STAFF display names for the three participation
      // roles, so the custody timeline reads "Ayse -> Mehmet" instead of two
      // UUIDs. Deliberately first/last name only: no e-mail, no phone, no
      // role. These are colleagues in the caller's own site whose names the
      // caller already sees on the custody board's holder column, and the
      // caller only ever reaches events their history scope already allows.
      // Patient identity remains separately gated below and is NOT included
      // here.
      fromCustodian: { select: { id: true, name: true } },
      toCustodian: { select: { id: true, name: true } },
      actor: { select: { id: true, name: true } },
      ...(args.includeSubjectLinkage
        ? ({
            // NoraStock: the linkage is OPAQUE (nothing to resolve or sanitise against a patient registry), but it is still only
            // SELECTED for roles that pass mayViewSubjectLinkage — never select-then-strip.
            subjectRef: true,
            externalSource: true,
            externalRefType: true,
            externalRefId: true,
            externalGroupRef: true,
            externalVisitRef: true,
          } as const)
        : {}),
    },
  });

  if (!args.includeSubjectLinkage || events.length === 0) return { record, events };

  // SEC (KVKK): an erased subject reference is never served again. Every linkage field of an event whose subjectRef was
  // erased is nulled (the external* refs can identify the same subject).
  const organizationId =
    args.organizationId ?? (await prisma.site.findUnique({ where: { id: args.siteId }, select: { organizationId: true } }))?.organizationId;
  if (!organizationId) return { record, events };
  const erased = await loadErasedSubjectHashes(organizationId);
  if (erased.size === 0) return { record, events };
  const redacted = events.map((e) => {
    const ev = e as typeof e & Partial<Record<LinkageField, string | null>>;
    if (!ev.subjectRef || redactSubjectRef(ev.subjectRef, erased) !== null) return e;
    return {
      ...e,
      subjectRef: null,
      externalSource: null,
      externalRefType: null,
      externalRefId: null,
      externalGroupRef: null,
      externalVisitRef: null,
    };
  });
  return { record, events: redacted as typeof events };
}

// ══ EPIC-05-TRACE-UNIT-001-R5 ════════════════════════════════════════════
// Source-agnostic warehouse labeling, labeled/unlabeled reconciliation, and
// the aggregated custody read model.
//
// R4 answered "print labels for THESE ROWS". Production asks "how many
// stickers does this PRODUCT still need", and the two are not the same
// question: stock that entered through a path writing no custody record —
// opening stock, Excel import, manual `Stok Hareketi Ekle → Giriş`, a
// positive adjustment — has no row to tick, so R4's row-reading modal
// answered "Etiketlenebilir fiziksel kayıt bulunamadı" over a full shelf.
//
// The arithmetic lives in the pure labelReconciliation.ts; this section is
// the tenant-scoped I/O around it. See that module's header for the model,
// the invariant, and why counting rows would be wrong.

/**
 * Upper bound on GROUPS one label-reconciliation read returns.
 *
 * Deliberately the same number as CUSTODY_LIST_LIMIT, and disclosed the same
 * way: R2 established that a silently truncated list paired with a
 * "select all" control is the dangerous combination, because the operator
 * cannot tell a full list from a cut-off one. A group list is far shorter than
 * the row list it replaces (one entry per PRODUCT, not per box), so reaching
 * this cap at all means a genuinely large catalogue — and the product filter
 * is a SERVER parameter, so narrowing reaches past it rather than re-filtering
 * the same page.
 */
export const WAREHOUSE_LABEL_GROUP_LIMIT = 200;

/**
 * One labelable warehouse group — a PRODUCT for QUANTITY stock, a PRODUCT +
 * BATCH for LOT/SERIALIZED stock.
 *
 * This is the shape the label modal renders, and it is deliberately the
 * product-level answer rather than a list of parcels: production showed ten
 * identical `Bonding Ajanı qty1` rows where the operator needed one line
 * reading "Depoda 10 · Kayıtlı etiket 10 · Yeni 0".
 */
export type WarehouseLabelGroup = WarehouseLabelState & {
  /** Stable key for the group, safe to use as a React key and as a request id pair. */
  groupKey: string;
  itemId: string;
  itemName: string;
  unit: string | null;
  trackingType: string;
  /**
   * The lot/serial parcel this group is scoped to, or null.
   *
   * Null means two different things, distinguished by `trackingType`:
   *   - QUANTITY — the item's stock is anonymous by design, and the item IS
   *     the group;
   *   - LOT/SERIALIZED — the LEGACY group: active custody rows carrying no
   *     batchId at all, which predate lot attribution. Its `unbackedQuantity`
   *     is 0 by construction (see readWarehouseGroupState), because offering
   *     NEW unattributed quantity on a lot-tracked item would be inventing a
   *     lot identity, which this design forbids everywhere else.
   */
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
  /** Expired lots are shown, and say why, rather than silently vanishing. */
  isExpired: boolean;
  /** How many labels "yeni/etiketsiz" would print. 0 when nothing is unlabeled. */
  newLabelCount: number;
  /** How many labels "mevcut etiketleri yeniden yazdır" would print. */
  existingLabelCount: number;
};

type GroupCustodyRows = {
  /** Active WAREHOUSE rows that are per-unit physical identities, qrCode-ordered. */
  labeled: Array<{ id: string; qrCode: string; quantity: number }>;
  /** Active WAREHOUSE rows that are aggregates (integer quantity > 1). */
  aggregates: Array<{ id: string; qrCode: string; quantity: number }>;
  /** Sum of quantity over active rows held anywhere but the warehouse. */
  heldOutsideWarehouse: number;
};

/**
 * The custody rows behind ONE group, tenant-scoped and classified.
 *
 * Structural client (not `TxClient`) for the same reason readCustodyQuantities
 * is: called BOTH unlocked from the read model and from inside the print
 * transaction after the item's FOR UPDATE lock, where it must observe the lock
 * holder's own writes. The two clients differ only in methods this never
 * touches.
 *
 * `quantity: { gt: 0 }` alongside `isActive: true` is the same tombstone
 * exclusion listCustodyRecords applies — a retired qty-0 source is provenance,
 * not a box, and must contribute to neither the labeled nor the unlabeled side
 * of the invariant.
 */
async function readGroupCustodyRows(
  client: Pick<TxClient, 'inventoryCustodyRecord'>,
  siteId: string,
  itemId: string,
  batchFilter: { batchId?: string | null },
): Promise<GroupCustodyRows> {
  const rows = await client.inventoryCustodyRecord.findMany({
    where: {
      siteId,
      itemId,
      isActive: true,
      quantity: { gt: 0 },
      ...batchFilter,
    },
    select: { id: true, qrCode: true, quantity: true, location: true },
    orderBy: { qrCode: 'asc' },
  });

  const labeled: GroupCustodyRows['labeled'] = [];
  const aggregates: GroupCustodyRows['aggregates'] = [];
  let heldOutsideWarehouse = 0;

  for (const row of rows) {
    if (row.location !== 'WAREHOUSE') {
      // A box in a practitioner's bag is not a warehouse box. The warehouse
      // label modal must not offer it a "new/unlabeled" sticker, and must not
      // count it as one already carrying one — it is simply somewhere else.
      // (STAFF, PRACTITIONER, IN_TRANSIT, RETURN_PENDING — every non-terminal
      // held/in-flight location; terminal ones are already `isActive: false`.)
      heldOutsideWarehouse = addQ(heldOutsideWarehouse, row.quantity);
      continue;
    }
    const entry = { id: row.id, qrCode: row.qrCode, quantity: row.quantity };
    if (isAggregateQuantity(row.quantity)) aggregates.push(entry);
    else labeled.push(entry);
  }

  return { labeled, aggregates, heldOutsideWarehouse };
}

/**
 * Turns one group's rows plus its owned-quantity denominator into the frozen
 * labeled/unlabeled model.
 *
 * `ownedQuantity` is the ONE place the three group kinds differ, and each
 * choice is the denominator that domain already maintains:
 *   QUANTITY              -> InventoryItem.currentStock
 *   LOT/SERIALIZED batch  -> InventoryBatch.quantity
 *   LOT/SERIALIZED legacy -> held + labeled + aggregate, which makes
 *                            `unbackedQuantity` exactly 0 by construction
 *                            rather than by a special case downstream.
 */
function deriveGroupState(rows: GroupCustodyRows, ownedQuantity: number): WarehouseLabelState {
  let labeledWarehouseQuantity = 0;
  for (const row of rows.labeled) labeledWarehouseQuantity = addQ(labeledWarehouseQuantity, row.quantity);
  let aggregateWarehouseQuantity = 0;
  for (const row of rows.aggregates) aggregateWarehouseQuantity = addQ(aggregateWarehouseQuantity, row.quantity);

  return computeWarehouseLabelState({
    ownedQuantity,
    heldOutsideWarehouse: rows.heldOutsideWarehouse,
    labeledWarehouseQuantity,
    labeledWarehouseIdentityCount: rows.labeled.length,
    aggregateWarehouseQuantity,
  });
}

/** The group kinds, resolved from the item's own tracking mode. */
type GroupSpec = {
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
  isExpired: boolean;
  /** Absent for QUANTITY: its rows are read without a batch predicate at all. */
  batchFilter: { batchId?: string | null };
  ownedQuantity: number | null;
};

/**
 * GET /inventory/custody/label-groups — the R5 read model.
 *
 * ── READS ONLY, AND THAT IS A DELIBERATE CHOICE ─────────────────────────
 * Nothing here writes, and in particular nothing here reconciles unbacked
 * stock into custody. The task brief's own instruction is that production
 * data must not be mutated outside a normal business action, and OPENING A
 * MODAL IS NOT ONE. So the read reports what is unlabeled; the identities are
 * created only when an operator presses print, inside the transaction that
 * prints them. That also means a site can browse this screen all day
 * without leaving a single new row behind.
 *
 * ── SOURCE-AGNOSTIC ─────────────────────────────────────────────────────
 * No branch anywhere below looks at how stock arrived. There is no purchase
 * invoice, import reference, or transaction reason in any predicate. The
 * unlabeled quantity is a SUBTRACTION over current physical state, which is
 * what makes an opening stock, a manual Giriş and an approved invoice reach
 * the same answer through the same code — and what makes double-counting a
 * receipt impossible rather than merely avoided.
 *
 * ── TENANT SCOPE ────────────────────────────────────────────────────────
 * `siteId` is pinned on every one of the four reads (items, custody rows,
 * batches) and comes from the authenticated context, never from a body. An
 * `itemId` from another site simply matches no item and yields no groups —
 * the same non-oracle shape resolveCustodyRecordsForLabels uses.
 */
export async function listWarehouseLabelGroups(args: {
  siteId: string;
  itemId?: string;
}): Promise<{ groups: WarehouseLabelGroup[]; capped: boolean }> {
  const { siteId } = args;

  const items = await prisma.inventoryItem.findMany({
    where: {
      siteId,
      isActive: true,
      ...(args.itemId ? { id: args.itemId } : {}),
    },
    select: { id: true, name: true, unit: true, trackingType: true, currentStock: true },
    orderBy: { name: 'asc' },
    take: WAREHOUSE_LABEL_GROUP_LIMIT + 1,
  });
  const capped = items.length > WAREHOUSE_LABEL_GROUP_LIMIT;
  const page = capped ? items.slice(0, WAREHOUSE_LABEL_GROUP_LIMIT) : items;

  const groups: WarehouseLabelGroup[] = [];
  for (const item of page) {
    for (const spec of await resolveGroupSpecs(prisma, siteId, item)) {
      const rows = await readGroupCustodyRows(prisma, siteId, item.id, spec.batchFilter);
      const state = deriveGroupState(
        rows,
        spec.ownedQuantity ?? rows.heldOutsideWarehouse + sumQuantity(rows.labeled) + sumQuantity(rows.aggregates),
      );

      // An item with nothing on the shelf AND no sticker outstanding is not a
      // labeling decision the operator has to make. Dropping it here keeps
      // the modal to the products that actually need attention, and it is a
      // presentation filter only — no state is hidden from any other reader.
      if (state.warehousePhysicalQuantity <= 0 && state.labeledIdentityCount === 0) continue;

      groups.push(toLabelGroup(item, spec, state));
    }
  }

  return { groups, capped };
}

function sumQuantity(rows: Array<{ quantity: number }>): number {
  return sumExact(rows.map((row) => row.quantity), SCALE.quantity);
}

function toLabelGroup(
  item: { id: string; name: string; unit: string | null; trackingType: string },
  spec: GroupSpec,
  state: WarehouseLabelState,
): WarehouseLabelGroup {
  return {
    ...state,
    groupKey: `${item.id}::${spec.batchId ?? ''}`,
    itemId: item.id,
    itemName: item.name,
    unit: item.unit ?? null,
    trackingType: item.trackingType,
    batchId: spec.batchId,
    lotNo: spec.lotNo,
    serialNo: spec.serialNo,
    expiryDate: spec.expiryDate,
    isExpired: spec.isExpired,
    newLabelCount: planWarehouseLabelPrint(state, 'NEW').labelCount,
    existingLabelCount: planWarehouseLabelPrint(state, 'EXISTING').labelCount,
  };
}

/**
 * Which groups one item expands to, and each group's owned-quantity
 * denominator.
 *
 * ── LOT BATCHES ARE NEVER MIXED ─────────────────────────────────────────
 * A LOT/SERIALIZED item yields ONE group PER BATCH, so Batch A (10 warehouse,
 * 8 labeled, 2 unlabeled) and Batch B (5 warehouse, 0 labeled, 5 unlabeled)
 * are two lines showing 2 and 5, never one line showing 7. New identities
 * created for a batch group carry that batch's `batchId` verbatim — lot
 * identity is supplied, never inferred, exactly as the assignment path
 * already requires.
 *
 * ── THE SHARED ITEM BUDGET ──────────────────────────────────────────────
 * `InventoryBatch.quantity` and `InventoryItem.currentStock` are maintained
 * by different writers and can legitimately disagree (treatment material
 * deduction and an absolute 'adjustment' both move currentStock without
 * touching batches — see stockAvailability.ts). So a batch may never offer
 * more unbacked quantity than the ITEM as a whole still has unbacked, and the
 * budget is ALLOCATED ACROSS BATCHES rather than handed to each in full:
 * clamping every batch by the same item remainder — which is what the
 * assignment probe readAssignableLots does — would let two batches each be
 * offered the same last unit and both print it, minting more identities than
 * there are boxes.
 *
 * The allocation order is `expiryDate asc, receivedAt asc`, the same
 * deterministic order readAssignableLots uses, so the read model and the
 * write path (which re-derives this under the item's FOR UPDATE lock) reach
 * the identical answer rather than racing to different ones.
 */
async function resolveGroupSpecs(
  client: Pick<TxClient, 'inventoryBatch' | 'inventoryCustodyRecord'>,
  siteId: string,
  item: { id: string; trackingType: string; currentStock: number },
): Promise<GroupSpec[]> {
  if (item.trackingType === 'QUANTITY') {
    return [
      {
        batchId: null,
        lotNo: null,
        serialNo: null,
        expiryDate: null,
        isExpired: false,
        // No batch predicate at all: a QUANTITY item's stock is anonymous, so
        // every one of its custody rows belongs to the single item group.
        batchFilter: {},
        ownedQuantity: item.currentStock,
      },
    ];
  }

  const batches = await client.inventoryBatch.findMany({
    where: { siteId, itemId: item.id, quantity: { gt: 0 } },
    select: {
      id: true,
      lotNo: true,
      serialNo: true,
      expiryDate: true,
      status: true,
      quantity: true,
    },
    orderBy: [{ expiryDate: 'asc' }, { receivedAt: 'asc' }],
  });

  // The item-wide remainder this item's batches must share. Computed from the
  // ITEM's own totals (every active row, whatever batch it carries), so it is
  // the same number the assignment path and the plain-OUT guard compute.
  const { heldOutsideWarehouse, warehouseCustodyQuantity } = await readCustodyQuantities(
    client as Pick<TxClient, 'inventoryCustodyRecord'>,
    siteId,
    item.id,
  );
  let itemBudget = computeUnmaterializedWarehouseStock({
    currentStock: item.currentStock,
    heldOutsideWarehouse,
    warehouseCustodyQuantity,
  });

  const now = new Date();
  const specs: GroupSpec[] = [];
  for (const batch of batches) {
    const batchCustody = await client.inventoryCustodyRecord.aggregate({
      where: { siteId, itemId: item.id, batchId: batch.id, isActive: true, quantity: { gt: 0 } },
      _sum: { quantity: true },
    });
    const batchRemainder = computeUnmaterializedBatchStock({
      batchQuantity: batch.quantity,
      batchCustodyQuantity: batchCustody._sum.quantity ?? 0,
    });
    const granted = Math.min(batchRemainder, itemBudget);
    itemBudget = subRound(itemBudget, granted, SCALE.quantity);

    // `ownedQuantity` is reduced to exactly what this batch may account for:
    // its already-backed quantity plus the share of the item budget it was
    // granted. That is what makes the group's own unbacked figure equal
    // `granted` without a second clamp downstream.
    specs.push({
      batchId: batch.id,
      lotNo: batch.lotNo,
      serialNo: batch.serialNo,
      expiryDate: batch.expiryDate,
      isExpired: isExpired(batch, now),
      batchFilter: { batchId: batch.id },
      ownedQuantity: addQ(batchCustody._sum.quantity ?? 0, granted),
    });
  }

  // The LEGACY group: active custody rows on a lot-tracked item that carry no
  // batchId. They exist in production (they predate lot attribution), they
  // hold real boxes, and their labels must still be reprintable — but they may
  // never be offered NEW unbacked quantity, because attributing anonymous
  // remainder to "no lot" on a lot-tracked item would invent exactly the
  // identity this design refuses to guess. `ownedQuantity: null` below asks
  // the caller to use "whatever these rows already account for", which makes
  // the unbacked figure 0 by construction rather than by a later special case.
  const batchless = await client.inventoryCustodyRecord.count({
    where: { siteId, itemId: item.id, batchId: null, isActive: true, quantity: { gt: 0 } },
  });
  if (batchless > 0) {
    specs.push({
      batchId: null,
      lotNo: null,
      serialNo: null,
      expiryDate: null,
      isExpired: false,
      batchFilter: { batchId: null },
      ownedQuantity: null,
    });
  }

  return specs;
}

/**
 * The provenance stamped on the RECEIVE event of a custody record created to
 * back previously-UNBACKED warehouse stock.
 *
 * Distinct from `purchase_invoice:<id>` on purpose: this record is not a
 * receipt. Nothing arrived. It registers custody over stock the site already
 * owned and had already counted, which is exactly what
 * receiveIntoWarehouseInTx's contract describes ("registering QR tracking on
 * stock that predates this module"). Stamping it distinctly is what lets an
 * auditor tell "5 boxes were delivered" from "5 boxes already on the shelf
 * were given identities", which are different facts about the same shelf.
 */
export const WAREHOUSE_RECONCILE_REASON_PREFIX = 'WAREHOUSE_LABEL_RECONCILE:';

export type WarehouseLabelPrintResult = {
  /** The group state the plan was decided against, read under the item lock. */
  state: WarehouseLabelState;
  mode: WarehouseLabelPrintMode;
  /** Exactly what the sheet renders, in order: existing codes then new ones. */
  printableCustodyRecordIds: string[];
  /** Identities THIS call brought into existence. 0 for EXISTING, always. */
  createdCount: number;
  /** Already-persisted identities on the sheet. 0 for NEW, always. */
  reprintCount: number;
};

/**
 * EPIC-05-TRACE-UNIT-001-R5 — the group-level print. "This product needs N
 * stickers" resolved to concrete persistent identities, in ONE transaction.
 *
 * ── THE THREE ACTIONS, AND WHAT EACH ONE MAY WRITE ──────────────────────
 * Decided against the group state re-derived INSIDE the item's row lock, never
 * against anything the client sent:
 *
 *   NEW       create exactly the missing identities and print ONLY those.
 *             Ten already-labeled boxes plus five new ones prints five.
 *   EXISTING  create NOTHING and print the persisted codes of the boxes that
 *             already carry one. This is the reprint, and its zero-write
 *             guarantee is the invariant R4 established and R5 must not
 *             regress: the same ten codes, every time, forever.
 *   ALL       create the missing identities and print existing + new.
 *
 * NEW and ALL create identically many identities. They differ only in what
 * reaches the sheet, so "print everything" can never be a way to accidentally
 * remint what already exists.
 *
 * ── WHY THE EXISTING TEN ARE NEVER REMINTED ─────────────────────────────
 * Because they are never SELECTED for creation. The unlabeled quantity is a
 * subtraction that has already removed them (labeledQuantity is on the other
 * side of the invariant), so the create step's own input is the remainder and
 * the ten are simply not in it. This is the same state-derived — not
 * key-derived — idempotency R4 rests on: pressing NEW twice finds
 * `unlabeledQuantity === 0` the second time and creates nothing, even from a
 * fresh browser session carrying a different requestId.
 *
 * ── THE TWO SHAPES OF UNLABELED, AND THE ONE THAT IS NEW IN R5 ──────────
 *   aggregates    an active WAREHOUSE row of integer quantity > 1 (a purchase
 *                 receipt's own record is this). Materialized by R4's
 *                 unchanged applyUnitMaterialization.
 *   unbacked      shelf quantity with NO custody row at all — the opening
 *                 stock / Excel import / manual `Giriş` / positive adjustment
 *                 remainder that R4 was blind to, and PRODUCTION DEFECTS 3
 *                 and 4. Backed here by ONE receiveIntoWarehouseInTx record,
 *                 then split by the same applyUnitMaterialization.
 *
 * Routing the unbacked remainder through receive-then-materialize rather than
 * creating N rows directly is what keeps ONE writer for the
 * WAREHOUSE-record + RECEIVE-event pair, and gives the created units the same
 * provenance chain (SOURCE/UNIT events) every other materialized unit has — so
 * findMaterializedUnitIdsForSource resolves them on a later reprint exactly
 * like an aggregate's units, with no second recovery path to keep in step.
 *
 * ── NO DOUBLE-COUNTING A PURCHASE RECEIPT, BY CONSTRUCTION ──────────────
 * `unbacked = shelf - labeled - aggregate`. A receipt that already wrote its
 * custody record contributed that record's quantity to `aggregate`, so it is
 * subtracted out and contributes ZERO to what gets created here. There is no
 * "has this receipt been reconciled?" flag to get wrong, because there is no
 * per-source branch at all — see labelReconciliation.ts's header.
 *
 * ── CONCURRENCY: TWO LOCKS, NEITHER OPTIONAL ────────────────────────────
 *   1. `pg_advisory_xact_lock` on (siteId, requestId) — R3's command
 *      critical section, serializing a double-clicked retry.
 *   2. `SELECT ... FOR UPDATE` on the ITEM — the SAME row lock
 *      assignWarehouseStockToStaff and routes/inventory.ts's stock-movement
 *      route take. That is what makes this path serialized against a
 *      concurrent stock-in, stock-out, adjustment and staff assignment, so
 *      the unbacked remainder it acts on cannot be spent by another
 *      transaction between the read and the write. Two operators pressing
 *      NEW at the same instant: the loser waits, re-derives
 *      `unlabeledQuantity === 0`, and creates nothing. Five identities, never
 *      ten.
 *
 * The item lock alone would not serialize two DIFFERENT requestIds against the
 * same item — it would, in fact, and that is the point: unlike R4 (whose rows
 * could differ per request) every caller here locks the one item row, so the
 * advisory lock is the retry-idempotency layer and the row lock is the
 * correctness layer. Lock ORDER is always (advisory) -> (item), and no other
 * path takes the advisory lock, so no cycle exists to deadlock on.
 *
 * ── PERMISSION: UNCHANGED, AND STILL THE NARROWER GATE FOR WRITES ───────
 * Printing is `inventory.location.read`; creating identities is
 * `inventory.transfer.create`. R5 widens NEITHER. A PRACTITIONER may reprint
 * (EXISTING writes nothing) and is refused, closed and before any write, on
 * NEW/ALL when the group genuinely needs an identity created.
 *
 * ── STOCK IS UNTOUCHED ──────────────────────────────────────────────────
 * InventoryItem.currentStock, InventoryBatch.quantity and InventoryTransaction
 * are never written here. Backing unbacked stock with a custody record is
 * registration, not acquisition: `receiveIntoWarehouseInTx` moves no stock
 * value by contract, and materialization's `source -= n` against n rows of 1
 * leaves the active-quantity sum byte-identical. Nothing physical appeared.
 *
 * ── THE CAP IS CHECKED BEFORE ANY WRITE ─────────────────────────────────
 * 200 existing + 50 unlabeled is a 250-label PRINT_ALL, and it is refused
 * while zero of the 50 identities exist. Materializing 50 and then discovering
 * the sheet takes 240 would leave 50 permanent identities behind for a print
 * that never happened — so the plan is complete before anything is applied.
 * There is no partial hidden materialization on any path.
 */
export async function printWarehouseLabelGroup(args: CustodyActorContext & {
  itemId: string;
  batchId?: string | null;
  mode: WarehouseLabelPrintMode;
  requestId: string;
}): Promise<WarehouseLabelPrintResult> {
  const { siteId, mode } = args;
  const requestId = args.requestId ?? '';

  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw new CustodyServiceError(
      'MATERIALIZATION_REQUEST_ID_CONFLICT',
      'requestId is required and must be 8-64 characters of [A-Za-z0-9_-]',
      400,
    );
  }

  const mayMaterialize = args.actorPermissions.has('inventory.transfer.create');

  return await prisma.$transaction(
    async (tx) => {
      await acquireMaterializationRequestLock(tx, siteId, requestId);

      // The item row lock — taken BEFORE the group state is read, so every
      // number the plan rests on comes from the lock holder's own snapshot.
      const locked = await runWithAuditedRawSql(
        {
          registryKey: 'services/inventoryCustody',
          justification:
            'FOR UPDATE row lock on InventoryItem before the labeled/unlabeled warehouse split is ' +
            'derived and unbacked stock is backed with custody records. The statement pins ' +
            '"siteId" to the caller\'s resolved siteId in its own WHERE; zero rows raises ' +
            'ITEM_NOT_FOUND rather than reading another site\'s item.',
        },
        () =>
          tx.$queryRaw<{ id: string }[]>(
            Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${args.itemId} AND "siteId" = ${siteId} FOR UPDATE`,
          ),
      );
      if (locked.length === 0) {
        throw new CustodyServiceError('ITEM_NOT_FOUND', 'Inventory item not found in this site', 404);
      }

      const item = await tx.inventoryItem.findFirstOrThrow({
        where: { id: args.itemId, siteId },
        select: { id: true, name: true, unit: true, trackingType: true, currentStock: true },
      });

      // The group the caller named, re-resolved from the item's OWN tracking
      // mode. A caller cannot invent a group shape: naming a batch on a
      // QUANTITY item, or omitting one on a LOT item that has batches, is
      // refused rather than quietly reinterpreted.
      const requestedBatchId = args.batchId ?? null;
      const specs = await resolveGroupSpecs(tx, siteId, item);
      const spec = specs.find((candidate) => candidate.batchId === requestedBatchId);
      if (!spec) {
        throw new CustodyServiceError(
          'CUSTODY_LABEL_RECORDS_NOT_FOUND',
          'No labelable warehouse group matches this product and batch in this site',
          404,
        );
      }

      const rows = await readGroupCustodyRows(tx, siteId, item.id, spec.batchFilter);
      const state = deriveGroupState(
        rows,
        spec.ownedQuantity ??
          rows.heldOutsideWarehouse + sumQuantity(rows.labeled) + sumQuantity(rows.aggregates),
      );

      // ── PLAN. Nothing is written above or below this point until every
      // refusal has had its chance, so a refused request leaves the database
      // exactly as it found it.
      const plan = planWarehouseLabelPrint(state, mode);

      if (plan.labelCount === 0) {
        throw new CustodyServiceError(
          'CUSTODY_LABEL_SELECTION_INVALID',
          mode === 'EXISTING'
            ? 'This product has no printed labels to reprint'
            : 'This product has no unlabeled warehouse stock to label',
          400,
        );
      }
      if (plan.labelCount > MAX_LABELS_PER_REQUEST) {
        throw new CustodyServiceError(
          'CUSTODY_LABEL_SELECTION_INVALID',
          `At most ${MAX_LABELS_PER_REQUEST} labels may be printed in one request; this selection needs ${plan.labelCount}`,
          400,
        );
      }
      if (plan.createCount > MAX_MATERIALIZED_UNITS_PER_REQUEST) {
        throw new CustodyServiceError(
          'CUSTODY_LABEL_SELECTION_INVALID',
          `At most ${MAX_MATERIALIZED_UNITS_PER_REQUEST} physical identities may be created in one request`,
          400,
        );
      }
      if (plan.createCount > 0 && !mayMaterialize) {
        throw new CustodyServiceError(
          'CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN',
          'Printing these labels requires creating physical unit identities, which this role may not do',
          403,
        );
      }
      if (plan.createCount > 0 && !MATERIALIZABLE_TRACKING_TYPES.has(item.trackingType)) {
        throw new CustodyServiceError(
          'CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE',
          `A product tracked as ${item.trackingType} cannot be given per-unit physical identities`,
          409,
        );
      }

      // ── APPLY.
      const reprintIds = mode === 'NEW' ? [] : rows.labeled.map((row) => row.id);
      const createdIds: string[] = [];

      if (plan.createCount > 0) {
        // 1. The aggregates already on the shelf — a receipt's own parcel
        //    code broken into one code per box. R4's writer, unchanged.
        for (const aggregate of rows.aggregates) {
          const source = await lockCustodyRecord(tx, aggregate.id, siteId);
          const { created } = await applyUnitMaterialization(tx, args, source, source.quantity, requestId);
          for (const unit of created) createdIds.push(unit.id);
        }

        // 2. The unbacked remainder — stock the site owns and counted, with
        //    no custody row behind it. ONE record registers custody over it
        //    (no stock value moves), and it is then split by the same writer,
        //    so the units carry the ordinary SOURCE/UNIT provenance chain.
        if (state.unbackedQuantity > 0) {
          const backing = state.unbackedQuantity;
          const { record } = await receiveIntoWarehouseInTx(tx, {
            siteId,
            itemId: item.id,
            // Lot identity is CARRIED, never invented: a batch group's new
            // record belongs to that batch, and the legacy group can never
            // reach here (its unbacked quantity is 0 by construction).
            batchId: spec.batchId,
            quantity: backing,
            actorUserId: args.actorUserId,
            reason: `${WAREHOUSE_RECONCILE_REASON_PREFIX}${requestId}`,
          });

          if (isAggregateQuantity(backing)) {
            const { created } = await applyUnitMaterialization(tx, args, record, backing, requestId);
            for (const unit of created) createdIds.push(unit.id);
          } else {
            // One box, or one fractional container: the record IS the
            // identity. Splitting a quantity-1 row would create a duplicate
            // of itself and retire the original for nothing.
            createdIds.push(record.id);
          }
        }
      }

      return {
        state,
        mode,
        // Existing codes first, then the new ones — so an ALL sheet reads in
        // the same order as the EXISTING sheet the operator printed before it.
        printableCustodyRecordIds: [...reprintIds, ...createdIds],
        createdCount: createdIds.length,
        reprintCount: reprintIds.length,
      };
    },
    // Same budget ensurePrintablePhysicalUnits uses, for the same reason: a
    // 240-unit split is a handful of statements but may wait on row locks
    // another operator holds, and the default 5s interactive budget is tight
    // enough for that to surface as a spurious failure under contention.
    { timeout: 20_000, maxWait: 10_000 },
  );
}

// ── AGGREGATED CUSTODY BOARD (PRODUCTION DEFECT 1) ────────────────────────

/**
 * Upper bound on GROUPS one summary read returns — see
 * WAREHOUSE_LABEL_GROUP_LIMIT for why a group list may keep the same number
 * the row list used.
 */
export const CUSTODY_SUMMARY_LIMIT = 200;

export type CustodySummaryRow = {
  groupKey: string;
  itemId: string;
  itemName: string;
  unit: string | null;
  trackingType: string;
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
  /** Sum over every active, non-empty custody row in the group. */
  totalActiveQuantity: number;
  warehouseQuantity: number;
  /** STAFF + PRACTITIONER — "zimmetli", the number the board headlines. */
  assignedQuantity: number;
  inTransitQuantity: number;
  returnPendingQuantity: number;
  /** How many physical custody rows the group aggregates. */
  recordCount: number;
  /** Who is holding it, for the groups where anyone is. */
  custodians: Array<{
    userId: string;
    /** NoraStock users have a single display `name` (NoraMedi's firstName/lastName pair). */
    name: string | null;
    quantity: number;
  }>;
};

/**
 * GET /inventory/custody/summary — the DEFAULT Zimmet Panosu read model.
 *
 * ── THE PRODUCTION DEFECT ───────────────────────────────────────────────
 * After R4 gave ten boxes of bonding agent ten persistent identities — which
 * is correct, and stays — the board rendered them as ten rows:
 *
 *     Bonding Ajanı  qty1
 *     Bonding Ajanı  qty1
 *     ... eight more
 *
 * Operationally that is noise: nobody asks "which of my ten identical boxes
 * is this". They ask "do I have ten, and where are they". A site with a few
 * hundred labeled units also blew straight past the 200-row cap, so the board
 * became both unreadable AND incomplete at the same moment labeling started
 * working.
 *
 * ── AGGREGATED ON THE SERVER, NOT OVER A CAPPED PAGE ────────────────────
 * The aggregation is a `groupBy` in the database over EVERY matching row, so
 * the totals are the site's real totals. Summing the 200 rows the old list
 * endpoint returned would have produced a confidently wrong number — the
 * exact failure mode R2's cap disclosure exists to prevent — and it is why
 * this is a new endpoint rather than a client-side `reduce` over the old one.
 *
 * ── THE PHYSICAL LEDGER IS UNCHANGED ────────────────────────────────────
 * Nothing here writes, and the per-unit quantity=1 rows remain exactly as they
 * were. This is a projection for the DEFAULT view; every individual unit stays
 * reachable through QR scan, the item drill-down (GET /inventory/custody
 * filtered by itemId), assignment detail, history, and single-unit reprint.
 * Aggregation removes page spam, never control.
 *
 * ── QTY-0 AND INACTIVE ARE EXCLUDED (PRODUCTION DEFECT 2) ───────────────
 * `isActive: true, quantity: { gt: 0 }` — the same tombstone exclusion
 * listCustodyRecords applies to its own active view. A retired materialization
 * source contributes to no total and appears in no group. It remains in the
 * database, its history is intact, and the reprint path still resolves through
 * it.
 *
 * ── TENANT SCOPE ────────────────────────────────────────────────────────
 * `siteId` is pinned on all three reads and comes from the authenticated
 * context. Grouping happens INSIDE that predicate, so no total can ever span
 * two sites.
 */
export async function listCustodySummary(args: {
  siteId: string;
  location?: CustodyLocation;
  custodianUserId?: string;
  itemId?: string;
}): Promise<{ rows: CustodySummaryRow[]; capped: boolean }> {
  const where: Prisma.InventoryCustodyRecordWhereInput = {
    siteId: args.siteId,
    isActive: true,
    quantity: { gt: 0 },
  };
  if (args.location) where.location = args.location;
  if (args.custodianUserId) where.custodianUserId = args.custodianUserId;
  if (args.itemId) where.itemId = args.itemId;

  // Grouped by (item, batch, location). A QUANTITY item's rows all carry
  // batchId null, so this collapses to one group per product; a LOT item's
  // rows separate by batch on their own. One expression, both behaviours, no
  // trackingType branch to keep in step.
  const grouped = await prisma.inventoryCustodyRecord.groupBy({
    by: ['itemId', 'batchId', 'location'],
    where,
    _sum: { quantity: true },
    _count: { _all: true },
  });

  type Accumulator = Omit<CustodySummaryRow, 'itemName' | 'unit' | 'trackingType' | 'lotNo' | 'serialNo' | 'expiryDate'>;
  const byGroup = new Map<string, Accumulator>();
  for (const row of grouped) {
    const groupKey = `${row.itemId}::${row.batchId ?? ''}`;
    let entry = byGroup.get(groupKey);
    if (!entry) {
      entry = {
        groupKey,
        itemId: row.itemId,
        batchId: row.batchId,
        totalActiveQuantity: 0,
        warehouseQuantity: 0,
        assignedQuantity: 0,
        inTransitQuantity: 0,
        returnPendingQuantity: 0,
        recordCount: 0,
        custodians: [],
      };
      byGroup.set(groupKey, entry);
    }
    const quantity = row._sum.quantity ?? 0;
    entry.totalActiveQuantity = addQ(entry.totalActiveQuantity, quantity);
    entry.recordCount += row._count._all;
    if (row.location === 'WAREHOUSE') entry.warehouseQuantity = addQ(entry.warehouseQuantity, quantity);
    else if (row.location === 'IN_TRANSIT') entry.inTransitQuantity = addQ(entry.inTransitQuantity, quantity);
    else if (row.location === 'RETURN_PENDING') entry.returnPendingQuantity = addQ(entry.returnPendingQuantity, quantity);
    // STAFF and PRACTITIONER are both "someone is holding this" — the board's
    // "Zimmetli" column — and the exact role is in the custodian breakdown.
    else entry.assignedQuantity = addQ(entry.assignedQuantity, quantity);
  }

  const capped = byGroup.size > CUSTODY_SUMMARY_LIMIT;
  const keys = Array.from(byGroup.keys()).slice(0, CUSTODY_SUMMARY_LIMIT);
  const itemIds = Array.from(new Set(keys.map((key) => byGroup.get(key)!.itemId)));
  const batchIds = keys
    .map((key) => byGroup.get(key)!.batchId)
    .filter((batchId): batchId is string => batchId !== null);

  const [items, batches, custodianGroups] = await Promise.all([
    prisma.inventoryItem.findMany({
      where: { id: { in: itemIds }, siteId: args.siteId },
      select: { id: true, name: true, unit: true, trackingType: true },
    }),
    batchIds.length === 0
      ? Promise.resolve([])
      : prisma.inventoryBatch.findMany({
          where: { id: { in: Array.from(new Set(batchIds)) }, siteId: args.siteId },
          select: { id: true, lotNo: true, serialNo: true, expiryDate: true },
        }),
    prisma.inventoryCustodyRecord.groupBy({
      by: ['itemId', 'batchId', 'custodianUserId'],
      where: { ...where, custodianUserId: { not: null } },
      _sum: { quantity: true },
    }),
  ]);

  const custodianIds = Array.from(
    new Set(custodianGroups.map((row) => row.custodianUserId).filter((id): id is string => !!id)),
  );
  // Display names only — first/last, no e-mail, no phone, no role. These are
  // colleagues whose names the caller already sees on the board's holder
  // column; the aggregation must not become a wider profile read than the
  // rows it replaces.
  const custodians =
    custodianIds.length === 0
      ? []
      : await prisma.user.findMany({
          where: { id: { in: custodianIds } },
          select: { id: true, name: true },
        });
  const custodianById = new Map(custodians.map((user) => [user.id, user]));

  for (const row of custodianGroups) {
    const entry = byGroup.get(`${row.itemId}::${row.batchId ?? ''}`);
    if (!entry || !row.custodianUserId) continue;
    const user = custodianById.get(row.custodianUserId);
    entry.custodians.push({
      userId: row.custodianUserId,
      name: user?.name ?? null,
      quantity: row._sum.quantity ?? 0,
    });
  }

  const itemById = new Map(items.map((item) => [item.id, item]));
  const batchById = new Map(batches.map((batch) => [batch.id, batch]));

  const rows: CustodySummaryRow[] = [];
  for (const key of keys) {
    const entry = byGroup.get(key)!;
    const item = itemById.get(entry.itemId);
    // An item the site-scoped read did not return cannot be rendered, and
    // must not be guessed at: skipping is the fail-closed direction.
    if (!item) continue;
    const batch = entry.batchId ? batchById.get(entry.batchId) : undefined;
    rows.push({
      ...entry,
      itemName: item.name,
      unit: item.unit ?? null,
      trackingType: item.trackingType,
      lotNo: batch?.lotNo ?? null,
      serialNo: batch?.serialNo ?? null,
      expiryDate: batch?.expiryDate ?? null,
    });
  }

  rows.sort((a, b) => a.itemName.localeCompare(b.itemName, 'tr') || a.groupKey.localeCompare(b.groupKey));
  return { rows, capped };
}

// ── MANAGER ANALYTICS (EPIC-05-INV-CUSTODY-UX-RBAC-001-R2, Section F) ───────
// Thin, site-scoped Prisma reads. All arithmetic (bucketing, ranking) lives
// in the PURE services/inventory/custodyAnalytics.ts, per that file's own
// header — these two functions exist only to fetch the minimal columns that
// arithmetic needs and to resolve display names, mirroring listCustodySummary
// above. Neither route caller widens any permission: both are gated on
// `inventory.product.manage` in routes/inventoryCustody.ts.

/** Chart 1 — "Depoda / Zimmette / Karantinada". See custodyAnalytics.ts for
 * the metric definitions and the reasoning behind them. */
export async function getCustodyCompositionAnalytics(args: {
  siteId: string;
}): Promise<CustodyCompositionBuckets> {
  const records = await prisma.inventoryCustodyRecord.findMany({
    where: { siteId: args.siteId, isActive: true },
    select: { location: true, batch: { select: { status: true } } },
  });
  return computeCustodyComposition(
    records.map((r) => ({ location: r.location, batchStatus: r.batch?.status ?? null })),
  );
}

/** Chart 2 — top current custodians. See custodyAnalytics.ts for the ranking
 * rules (deterministic, quarantine-status-agnostic by design). */
export async function getTopCustodianAnalytics(args: {
  siteId: string;
  topN?: number;
}): Promise<{
  top: Array<{ userId: string; name: string | null; count: number }>;
  otherCount: number;
  otherCustodianCount: number;
  totalCustodians: number;
  totalRecords: number;
}> {
  const records = await prisma.inventoryCustodyRecord.findMany({
    where: { siteId: args.siteId, isActive: true, custodianUserId: { not: null } },
    select: { custodianUserId: true },
  });
  const ranking = rankCustodians(records, args.topN);

  const userIds = ranking.top.map((r) => r.custodianUserId);
  // Display names only — same minimal projection listCustodySummary already
  // uses for the board's custodian breakdown; no e-mail, no phone, no role.
  const users =
    userIds.length === 0
      ? []
      : await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        });
  const userById = new Map(users.map((u) => [u.id, u]));

  return {
    top: ranking.top.map((r) => {
      const user = userById.get(r.custodianUserId);
      return {
        userId: r.custodianUserId,
        name: user?.name ?? null,
        count: r.count,
      };
    }),
    otherCount: ranking.otherCount,
    otherCustodianCount: ranking.otherCustodianCount,
    totalCustodians: ranking.totalCustodians,
    totalRecords: ranking.totalRecords,
  };
}

// ── MANUAL OUT / NEGATIVE ADJUSTMENT RECONCILIATION (EPIC-05-TRACE-UNIT-001-R6) ──

/**
 * ══ WHY THIS LIVES HERE ══════════════════════════════════════════════════
 * The stock-movement route (routes/inventory.ts) owns the InventoryTransaction
 * ledger contract and the InventoryItem.currentStock write. It does NOT own
 * custody transitions — applyTransition() is this file's, and it is the ONLY
 * writer that may retire a physical identity (evaluateTransition + row lock +
 * event + projection, all in one place). So R6 splits the work along the
 * existing domain seam:
 *
 *   routes/inventory.ts   — request parsing, the command lock, the item lock,
 *                           the ledger row, the stock decrement, the audit row
 *   custodyService.ts     — everything that touches an InventoryCustodyRecord
 *                           or an InventoryBatch quantity, via the functions
 *                           below, called INSIDE the route's own transaction
 *
 * Nothing here takes its own transaction: `tx` is the caller's, so the ledger
 * row, the stock decrement, the custody transitions, the batch decrements and
 * the audit row commit or roll back together.
 *
 * ══ LOCK ORDER ═══════════════════════════════════════════════════════════
 *   (1) pg_advisory_xact_lock(site, requestId)   — acquireManualStockMovementRequestLock
 *   (2) InventoryItem FOR UPDATE                    — the route (same statement as (2)/(3) above)
 *   (3) InventoryCustodyRecord FOR UPDATE, per unit — lockCustodyRecord, in caller-selection order
 * Identical to R3/R5's (advisory) → (item) → (custody rows), and the item lock
 * is the same one assignWarehouseStockToStaff, printWarehouseLabelGroup and
 * the batch-receipt route take, so every stock/custody writer on one item
 * serializes on one row and no cycle exists.
 */

/** Deterministic advisory-lock key for ONE manual stock-movement command. Exported for unit testing. */
export function computeManualStockMovementLockKey(siteId: string, requestId: string): [number, number] {
  const hash = createHash('sha256')
    .update(`inventory-manual-stock-movement:${siteId}:${requestId}`, 'utf8')
    .digest();
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

/**
 * Serializes every attempt at ONE (site, requestId) stock-movement command.
 * MUST be the first statement in the route's transaction, before the replay
 * probe and before the item lock — a double-clicked retry then either finds
 * the committed movement (and is answered as a replay) or waits for it.
 */
export async function acquireManualStockMovementRequestLock(
  tx: TxClient,
  siteId: string,
  requestId: string,
): Promise<void> {
  const [key1, key2] = computeManualStockMovementLockKey(siteId, requestId);
  await runWithAuditedRawSql(
    {
      registryKey: 'services/inventoryCustody',
      justification:
        'pg_advisory_xact_lock returns a lock, not rows: it reads no table and therefore crosses ' +
        'no tenant boundary. The key is derived from the caller\'s resolved siteId plus the ' +
        'stock-movement requestId, so the critical section is per-site by construction.',
    },
    () => tx.$executeRaw`SELECT pg_advisory_xact_lock(${key1}::int4, ${key2}::int4)`,
  );
}

export type ManualOutEligibleUnit = {
  custodyRecordId: string;
  qrCode: string;
  quantity: number;
  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
};

export type ManualOutSources = {
  itemId: string;
  trackingType: string;
  /** Labeled warehouse units the operator may scan or pick — the ONLY identities a manual OUT may consume. */
  units: ManualOutEligibleUnit[];
  /** Stock on the shelf with NO custody row — consumable anonymously, item-level (QUANTITY items). */
  unbackedQuantity: number;
  /** Warehouse quantity under carton rows — NOT consumable through a manual OUT until labeled. */
  aggregateQuantity: number;
  /** LOT/SERIALIZED: the same two numbers per batch, since an unlabeled draw must name its lot. */
  batches: Array<{
    batchId: string;
    lotNo: string | null;
    serialNo: string | null;
    expiryDate: Date | null;
    status: string;
    unbackedQuantity: number;
    aggregateQuantity: number;
  }>;
};

/**
 * GET /inventory/custody/out-sources/:itemId — the read behind the stock
 * movement modal's "Çıkacak ürünleri seçin" list. Site-scoped by the
 * `{ id, siteId }` item lookup (a foreign item is ITEM_NOT_FOUND), item-
 * scoped, active, WAREHOUSE-only, physical identities only. Advisory: the
 * write path re-resolves every id under the item lock regardless.
 */
export async function readManualOutSources(args: { siteId: string; itemId: string }): Promise<ManualOutSources> {
  const { siteId, itemId } = args;
  const item = await prisma.inventoryItem.findFirst({
    where: { id: itemId, siteId },
    select: { id: true, trackingType: true, currentStock: true },
  });
  if (!item) throw new CustodyServiceError('ITEM_NOT_FOUND', 'Inventory item not found in this site', 404);

  const rows = await prisma.inventoryCustodyRecord.findMany({
    where: {
      siteId,
      itemId,
      isActive: true,
      location: 'WAREHOUSE',
      quantity: { gt: 0 },
      // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 2) — this read is the
      // ELIGIBLE-sources list a manual OUT may pick from; it must mirror the
      // same rule the write path already enforces (consumeCustody /
      // materializeManualStockOut: "A {status} batch cannot be consumed").
      // Before this fix a quarantined/recalled lot's labeled units still
      // appeared here — offered in the picker, only refused a step later at
      // submit. A custody record with no batch at all (batchId null — a
      // QUANTITY item's anonymous stock) is unaffected by a batch's lifecycle
      // and stays eligible.
      OR: [{ batchId: null }, { batch: { status: 'active' } }],
    },
    orderBy: [{ createdAt: 'asc' }, { qrCode: 'asc' }],
    select: {
      id: true,
      qrCode: true,
      quantity: true,
      batchId: true,
      batch: { select: { lotNo: true, serialNo: true, expiryDate: true } },
    },
    take: CUSTODY_LIST_LIMIT,
  });

  const units: ManualOutEligibleUnit[] = [];
  let aggregateQuantity = 0;
  const aggregateByBatch = new Map<string, number>();
  for (const row of rows) {
    if (isAggregateQuantity(row.quantity)) {
      aggregateQuantity = addQ(aggregateQuantity, row.quantity);
      if (row.batchId) aggregateByBatch.set(row.batchId, addQ(aggregateByBatch.get(row.batchId) ?? 0, row.quantity));
      continue;
    }
    units.push({
      custodyRecordId: row.id,
      qrCode: row.qrCode,
      quantity: row.quantity,
      batchId: row.batchId,
      lotNo: row.batch?.lotNo ?? null,
      serialNo: row.batch?.serialNo ?? null,
      expiryDate: row.batch?.expiryDate ?? null,
    });
  }

  const { heldOutsideWarehouse, warehouseCustodyQuantity } = await readCustodyQuantities(prisma, siteId, itemId);
  const itemUnbacked = computeUnmaterializedWarehouseStock({
    currentStock: item.currentStock,
    heldOutsideWarehouse,
    warehouseCustodyQuantity,
  });

  const batches: ManualOutSources['batches'] = [];
  if (item.trackingType !== 'QUANTITY') {
    const batchRows = await prisma.inventoryBatch.findMany({
      // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 2) — `status: 'active'`
      // mirrors the same write-path rule as the custody filter above: a
      // quarantined/recalled/expired-status lot must not be an ELIGIBLE
      // unlabeled-draw source, only ever a refusal the operator hits after
      // already picking it. Depleted lots are already excluded by
      // `quantity: { gt: 0 }`.
      where: { siteId, itemId, status: 'active', quantity: { gt: 0 } },
      orderBy: [{ expiryDate: 'asc' }, { receivedAt: 'asc' }],
      select: { id: true, lotNo: true, serialNo: true, expiryDate: true, status: true, quantity: true },
    });
    const custodyByBatch = await readBatchCustodyQuantities(prisma, siteId, itemId);
    for (const batch of batchRows) {
      const batchUnbacked = computeUnmaterializedBatchStock({
        batchQuantity: batch.quantity,
        batchCustodyQuantity: custodyByBatch.get(batch.id) ?? 0,
      });
      batches.push({
        batchId: batch.id,
        lotNo: batch.lotNo,
        serialNo: batch.serialNo,
        expiryDate: batch.expiryDate,
        status: batch.status,
        unbackedQuantity: Math.min(batchUnbacked, itemUnbacked),
        aggregateQuantity: aggregateByBatch.get(batch.id) ?? 0,
      });
    }
  }

  return {
    itemId: item.id,
    trackingType: item.trackingType,
    units,
    unbackedQuantity: item.trackingType === 'QUANTITY' ? itemUnbacked : 0,
    aggregateQuantity,
    batches,
  };
}

/**
 * The anonymous quantity a manual OUT may draw WITHOUT naming an identity,
 * re-derived inside the caller's transaction after the item lock. Item-level
 * for a QUANTITY item; for a LOT/SERIALIZED item the caller must name the
 * batch and the answer is bounded by BOTH the batch's own unbacked remainder
 * and the item's (the same double clamp assignWarehouseStockToStaff uses).
 */
export async function readManualOutUnlabeledCapacityInTx(
  tx: TxClient,
  args: { siteId: string; itemId: string; currentStock: number; trackingType: string; batchId: string | null },
): Promise<{ unbacked: number; batch: { id: string; quantity: number; status: string; expiryDate: Date | null } | null }> {
  const { siteId, itemId } = args;
  const { heldOutsideWarehouse, warehouseCustodyQuantity } = await readCustodyQuantities(tx, siteId, itemId);
  const itemUnbacked = computeUnmaterializedWarehouseStock({
    currentStock: args.currentStock,
    heldOutsideWarehouse,
    warehouseCustodyQuantity,
  });

  if (args.trackingType === 'QUANTITY') {
    if (args.batchId !== null) {
      throw new CustodyServiceError(
        'STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE',
        'A QUANTITY-tracked item has no lot/serial parcels; do not name a batchId',
        400,
      );
    }
    return { unbacked: itemUnbacked, batch: null };
  }

  if (args.batchId === null) {
    throw new CustodyServiceError(
      'STOCK_ASSIGNMENT_REQUIRES_BATCH',
      'A LOT/SERIALIZED item has no anonymous warehouse remainder; name the lot/serial batch this movement draws from',
      400,
    );
  }
  await holdLotStatusOrRefuse(tx, siteId, args.batchId);
  const batch = await tx.inventoryBatch.findFirst({
    where: { id: args.batchId, siteId, itemId },
    select: { id: true, quantity: true, status: true, expiryDate: true },
  });
  if (!batch) throw new CustodyServiceError('BATCH_NOT_FOUND', 'Batch not found for this item in this site', 404);
  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 2) — production found that an
  // UNLABELED draw naming a batch id had NO lifecycle check at all (unlike
  // the labeled-custody-unit consumption path a few hundred lines above,
  // which already refuses a non-active batch with this exact code/message).
  // The read-side out-sources list is now filtered to active batches too
  // (readManualOutSources), but that list is a UX courtesy; THIS is the
  // write path's own authority, and it must independently refuse a
  // quarantined/recalled/otherwise-non-active batch regardless of what the
  // client sends — a stale client-side list, or a client bypassing the UI
  // entirely, must not be able to draw from a lot that must not enter use.
  if (batch.status !== 'active') {
    throw new CustodyServiceError('BATCH_NOT_ASSIGNABLE', `A ${batch.status} batch cannot be consumed`, 409);
  }
  const custodyByBatch = await readBatchCustodyQuantities(tx, siteId, itemId);
  const batchUnbacked = computeUnmaterializedBatchStock({
    batchQuantity: batch.quantity,
    batchCustodyQuantity: custodyByBatch.get(batch.id) ?? 0,
  });
  return { unbacked: Math.min(batchUnbacked, itemUnbacked), batch };
}

export type ManualOutBoundUnit = {
  custodyRecordId: string;
  qrCode: string;
  quantity: number;
  batchId: string | null;
  eventId: string;
  fromLocation: string;
  toLocation: string;
};

/** A selected unit after the row lock and the eligibility rule — what the route plans against. */
export type ManualOutResolvedUnit = {
  id: string;
  qrCode: string;
  quantity: number;
  batchId: string | null;
  location: string;
};

/**
 * PLAN HALF. Locks and validates EXACTLY the physical units the operator
 * selected, in selection order, inside the caller's transaction and under the
 * caller's item lock — and writes nothing.
 *
 * Per unit: FOR UPDATE row lock scoped by site (a foreign or unknown id is
 * CUSTODY_RECORD_NOT_FOUND — the non-oracle shape every custody read uses)
 * → the pure eligibility rule (right item, active, on the WAREHOUSE shelf, a
 * single physical identity). The route then checks the exactness rule and
 * the single-lot rule against these rows BEFORE anything is retired, so a
 * refused request leaves the database exactly as it found it — R4's "plan
 * fully before applying", carried into R6.
 *
 * NOTHING IS SELECTED HERE. This function receives ids and validates them;
 * it never queries for "some units of this item".
 */
export async function resolveManualOutUnitsInTx(
  tx: TxClient,
  args: { siteId: string; itemId: string; custodyRecordIds: string[] },
): Promise<ManualOutResolvedUnit[]> {
  const resolved: ManualOutResolvedUnit[] = [];
  for (const id of args.custodyRecordIds) {
    const row = await lockCustodyRecord(tx, id, args.siteId);
    const eligibility = evaluateManualOutUnitEligibility(row, { itemId: args.itemId });
    if (!eligibility.ok) {
      throw new CustodyServiceError(
        eligibility.code,
        eligibility.message,
        eligibility.code === 'INVENTORY_OUT_UNIT_WRONG_ITEM' ? 400 : 409,
      );
    }
    resolved.push({ id: row.id, qrCode: row.qrCode, quantity: row.quantity, batchId: row.batchId, location: row.location });
  }
  return resolved;
}

/**
 * APPLY HALF. Retires the units resolveManualOutUnitsInTx returned, one
 * accepted custody transition each: the expired-batch guard when the terminal
 * is a USE (the same assertBatchUsable consumeCustody runs) → applyTransition
 * with the reason-resolved event type and terminal location → the
 * InventoryBatch.quantity decrement when the unit is lot/serial-bound
 * (guarded updateMany, same as consumeCustody).
 *
 * The state machine's own checks still run inside applyTransition: CONSUME
 * without inventory.consume is CONSUME_REQUIRES_PERMISSION, a terminal source
 * is TERMINAL_LOCATION_LOCKED. The route has already refused a role lacking
 * the terminal's required permission, so those are defence in depth.
 */
export async function retireManualOutUnitsInTx(
  tx: TxClient,
  ctx: CustodyActorContext,
  args: {
    units: ManualOutResolvedUnit[];
    terminal: { eventType: CustodyEventType; toLocation: CustodyLocation; appliesExpiryGuard: boolean };
    /** The custody events' `reason` — see manualStockOutEventReason(). */
    eventReason: string;
    /** Opaque external linkage (shape-validated); `subjectRef` is recorded only on a CONSUME terminal. */
    linkage?: ConsumeClinicalLinkage;
    overrideReason?: string | null;
  },
): Promise<ManualOutBoundUnit[]> {
  const bound: ManualOutBoundUnit[] = [];
  // Shape-only validation of the opaque linkage (the clinical-reference proof NoraMedi ran here is removed). A manual stock-out of
  // a traced lot that is a CONSUME keeps its subjectRef, otherwise it would be invisible to the recall lookup; other terminals
  // (loss, damage, expiry) never carry subject identity.
  const manualOutLinkage = assertConsumeLinkageShape((args.linkage ?? {}) as Record<string, unknown>);
  if (args.terminal.eventType !== 'CONSUME') manualOutLinkage.subjectRef = null;
  for (const unit of args.units) {
    let overridden = false;
    if (unit.batchId) {
      // NORASTOCK-008 (review F1): hold the lot status before reading it and before the lot decrement below (keeps this path out of a
      // recall's lot-row -> custody-row order), and refuse a CONSUME terminal of a non-active lot exactly like consumeCustody does.
      // Loss / damage / expiry terminals of a quarantined or recalled unit stay allowed: they take it OUT of use (corrective path).
      await holdLotStatusOrRefuse(tx, ctx.siteId, unit.batchId);
      const batch = await tx.inventoryBatch.findFirst({
        where: { id: unit.batchId, siteId: ctx.siteId },
        select: { id: true, expiryDate: true, status: true },
      });
      if (!batch) throw new CustodyServiceError('BATCH_NOT_FOUND', 'Batch not found in this site', 404);
      if (args.terminal.eventType === 'CONSUME' && batch.status !== 'active') {
        throw new CustodyServiceError('BATCH_NOT_ASSIGNABLE', `A ${batch.status} batch cannot be consumed`, 409);
      }
      if (args.terminal.appliesExpiryGuard) {
        try {
          overridden = assertBatchUsable(batch, {
            permissions: ctx.actorPermissions,
            overrideReason: args.overrideReason,
          }).overridden;
        } catch (err) {
          if (err instanceof ExpiredBatchUsageBlockedError) {
            throw new CustodyServiceError('INVENTORY_BATCH_EXPIRED', err.message, 403);
          }
          throw err;
        }
      }
    }

    // applyTransition re-locks (reentrant within this tx) and re-reads the
    // row, so the transition is decided on the same locked state the plan
    // half validated.
    const result = await applyTransition(
      tx,
      ctx,
      unit.id,
      args.terminal.eventType,
      { location: args.terminal.toLocation, custodianUserId: null },
      {
        reason: args.eventReason,
        ...manualOutLinkage,
        isOverride: overridden ? true : undefined,
        overrideReason: overridden ? args.overrideReason : undefined,
      },
    );

    if (unit.batchId) {
      const batchUpdate = await tx.inventoryBatch.updateMany({
        where: { id: unit.batchId, siteId: ctx.siteId, quantity: { gte: unit.quantity } },
        data: { quantity: { decrement: unit.quantity } },
      });
      if (batchUpdate.count !== 1) {
        throw new CustodyServiceError('INSUFFICIENT_CUSTODY_QUANTITY', 'Insufficient batch quantity to remove this unit', 409);
      }
    }

    bound.push({
      custodyRecordId: unit.id,
      qrCode: unit.qrCode,
      quantity: unit.quantity,
      batchId: unit.batchId,
      eventId: result.event.id,
      fromLocation: unit.location,
      toLocation: args.terminal.toLocation,
    });
  }
  return bound;
}

/**
 * The anonymous half of a LOT movement: an explicitly named batch's unbacked
 * remainder leaves stock. No custody row exists for it, so no custody row
 * changes — only the batch's own quantity, guarded exactly as consumeCustody
 * guards it. The caller has already verified `quantity <= unbacked`.
 */
export async function consumeUnlabeledBatchQuantityInTx(
  tx: TxClient,
  args: { siteId: string; itemId: string; batchId: string; quantity: number },
): Promise<void> {
  const batchUpdate = await tx.inventoryBatch.updateMany({
    where: { id: args.batchId, siteId: args.siteId, itemId: args.itemId, quantity: { gte: args.quantity } },
    data: { quantity: { decrement: args.quantity } },
  });
  if (batchUpdate.count !== 1) {
    throw new CustodyServiceError('INSUFFICIENT_CUSTODY_QUANTITY', 'Insufficient batch quantity for this movement', 409);
  }
}
