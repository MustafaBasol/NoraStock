// Ported from NoraMedi server/src/services/inventory/purchasing.ts @35fe2b53 — clinicId→siteId; runWithAuditedRawSql removed (raw FOR UPDATE locks kept, pinned to siteId); organizationId + in-tx audit + 'stock.movement.recorded' outbox per movement added. Error classes/codes unchanged.
/**
 * purchasing.ts — US-05.4 purchase invoice -> stock receipt -> supplier
 * payable. Owner: WS-E. Exact exported signatures per
 * docs/program/EPIC05_IMPLEMENTATION_CONTRACT.md §2.5.
 *
 * Cross-workstream dependencies:
 *
 *   - WS-D's `services/inventory/batchService.ts` (weightedAverageCost) did
 *     not exist yet when this file was first written, so a local fallback
 *     with the identical formula was used. It now exists, and this file
 *     imports the real `weightedAverageCost` from it — no local copy remains.
 *
 *   - WS-C's custody service (`services/inventory/custodyService.ts`) also
 *     did not exist yet when this file was first written. RESOLVED in
 *     EPIC-05-CUSTODY-QUANTITY-001: the objection recorded here was never
 *     about custodyService itself, only about `receiveIntoWarehouse` opening
 *     its OWN `prisma.$transaction` and accepting no transaction client — so
 *     calling it from inside this file's single approve/cancel transaction
 *     would have run as a second, independent transaction (breaking the "one
 *     transaction, all or nothing" contract this story's acceptance criteria
 *     require) or risked a connection-pool deadlock against the same Prisma
 *     client. That function has since been split: `receiveIntoWarehouseInTx(tx,
 *     ...)` is the transaction-scoped writer and `receiveIntoWarehouse` is a
 *     thin validate-then-delegate wrapper around it. This file's
 *     `recordPurchaseReceiptCustody` now delegates to that tx-scoped writer
 *     inside the caller's OWN transaction — same one-transaction guarantee,
 *     one shared writer instead of a duplicate — see its doc comment for
 *     the exact reconciliation path once custodyService.ts grows a
 *     transaction-scoped variant.
 *
 * Historical note (resolved): InventoryTransaction originally had no
 * referenceType/referenceId columns, so the purchase-invoice reference was
 * encoded as a parseable string in `notes`. The coordinator has since added
 * `referenceType`/`referenceId` (+ index) to InventoryTransaction — this file
 * now populates those real columns on every row it writes, and `notes` is
 * plain human-readable text only. Nothing in this codebase parses `notes` to
 * recover a reference anymore.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../db.js';
import type { Tx as DbTx } from '../../db.js';
import { auditFromRequest, writeAuditLogInTx, type AuditInput } from '../../audit/auditLog.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import {
  computeQuantityInBaseUnit,
  resolveUnitRole,
  type InventoryUnitRole,
} from '../inventoryUnitConversion.js';
import { weightedAverageCost } from './batchService.js';
import { receiveIntoWarehouseInTx } from './custodyService.js';
import { resolveReceivingLocationInTx } from './locationService.js';
import { generateParcelQrCode } from './scanResolver.js';
import { planSerializedUnits, SerializedUnitPlanError } from './trackingType.js';
import { assertQuantityPrecision } from './quantityPrecision.js';
import { reservedByItem } from '../consumption/common.js';
import { SCALE, sumExact, mulRound, roundTo, subRound, toDecimal } from '../../lib/decimalMath.js';

// ── Errors ───────────────────────────────────────────────────────────────

export class PurchaseInvoiceNotFoundError extends Error {
  readonly code = 'PURCHASE_INVOICE_NOT_FOUND';
  constructor() {
    super('Purchase invoice not found in this site');
    this.name = 'PurchaseInvoiceNotFoundError';
  }
}

export class PurchaseInvoiceEmptyError extends Error {
  readonly code = 'PURCHASE_INVOICE_EMPTY';
  constructor() {
    super('Purchase invoice has no line items');
    this.name = 'PurchaseInvoiceEmptyError';
  }
}

/** Also thrown when the caller attempts to re-approve an already-approved invoice. */
export class PurchaseInvoiceNotDraftError extends Error {
  readonly code = 'PURCHASE_INVOICE_NOT_DRAFT';
  constructor(status: string) {
    super(`Purchase invoice is not a draft (current status: ${status}); it cannot be approved again`);
    this.name = 'PurchaseInvoiceNotDraftError';
  }
}

export class PurchaseInvoiceAlreadyCancelledError extends Error {
  readonly code = 'PURCHASE_INVOICE_ALREADY_CANCELLED';
  constructor() {
    super('Purchase invoice is already cancelled');
    this.name = 'PurchaseInvoiceAlreadyCancelledError';
  }
}

export class PurchaseInvoiceCrossClinicReferenceError extends Error {
  readonly code = 'PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE';
  constructor(entity: string) {
    super(`Purchase invoice references a ${entity} outside its own site`);
    this.name = 'PurchaseInvoiceCrossClinicReferenceError';
  }
}

export class PurchaseInvoiceLotNumberRequiredError extends Error {
  readonly code = 'PURCHASE_INVOICE_LOT_NUMBER_REQUIRED';
  /**
   * EPIC-05-INV-PROC-CONSISTENCY-001 (Group E) — exposed as its own property,
   * not just embedded in `message`, so the route can report it structurally
   * (mirrors PurchaseInvoiceSerializedUnitPlanError.lineId below) and the
   * frontend can scroll/focus the offending row instead of parsing English
   * prose out of an error string.
   */
  readonly lineId: string;
  constructor(lineId: string) {
    super(`Line ${lineId} is for a LOT-tracked item and must carry a lot number to be approved`);
    this.name = 'PurchaseInvoiceLotNumberRequiredError';
    this.lineId = lineId;
  }
}

export class PurchaseInvoiceSerialNumberRequiredError extends Error {
  readonly code = 'PURCHASE_INVOICE_SERIAL_NUMBER_REQUIRED';
  readonly lineId: string;
  constructor(lineId: string) {
    super(`Line ${lineId} is for a SERIALIZED item and must carry a serial number to be approved`);
    this.name = 'PurchaseInvoiceSerialNumberRequiredError';
    this.lineId = lineId;
  }
}

/**
 * EPIC-05-TRACE-UNIT-001 — a SERIALIZED line whose per-unit serial data does
 * not describe N indivisible units (wrong count, a duplicate serial, or a
 * fractional quantity). Carries the pure planner's own code so the route can
 * report exactly which of the three it was without re-deriving it.
 */
export class PurchaseInvoiceSerializedUnitPlanError extends Error {
  readonly code: string;
  readonly lineId: string;
  readonly expected?: number;
  readonly received?: number;
  readonly duplicate?: string;
  constructor(lineId: string, cause: SerializedUnitPlanError) {
    super(`Line ${lineId}: ${cause.message}`);
    this.name = 'PurchaseInvoiceSerializedUnitPlanError';
    this.code = cause.code;
    this.lineId = lineId;
    this.expected = cause.expected;
    this.received = cause.received;
    this.duplicate = cause.duplicate;
  }
}

/** Cancellation refused because reversing would drive stock (or a batch/custody parcel) negative. */
export class PurchaseInvoiceCancellationStockShortfallError extends Error {
  readonly code = 'PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL';
  constructor(itemId: string) {
    super(`Cannot cancel: stock for item ${itemId} received by this invoice has already been partially consumed below the reversal amount`);
    this.name = 'PurchaseInvoiceCancellationStockShortfallError';
  }
}

/** Cancellation refused because the stock it would remove is promised to ACTIVE reservations (release/commit/expire them first). */
export class PurchaseInvoiceCancellationStockReservedError extends Error {
  readonly code = 'INVENTORY_STOCK_RESERVED';
  constructor(itemId: string) {
    super(`Cannot cancel: stock for item ${itemId} is reserved by active reservations`);
    this.name = 'PurchaseInvoiceCancellationStockReservedError';
  }
}

// ── Typed reference recorded on every InventoryTransaction this file writes ──

/** The one referenceType this file ever writes — see the InventoryTransaction schema doc comment. */
const PURCHASE_INVOICE_REFERENCE_TYPE = 'PURCHASE_INVOICE';

/**
 * unitPrice on a PurchaseInvoiceItem is entered in whatever unit the line
 * itself used (`role`) — e.g. price per Koli. InventoryItem.unitCost and
 * InventoryBatch.unitCost are always per consumption/base unit, matching
 * currentStock's own unit. This normalizes exactly like
 * computeQuantityInBaseUnit normalizes quantity.
 */
export function computeUnitCostPerBaseUnit(params: {
  unitPrice: number;
  role: InventoryUnitRole;
  conversionFactor: number | null;
}): number {
  const { unitPrice, role, conversionFactor } = params;
  if (role === 'purchase') {
    // computeQuantityInBaseUnit already validates conversionFactor for the
    // 'purchase' role before this is ever reached in the real call site.
    // Exact decimal division, quantised once to the unit-cost scale (NUMERIC(18,6)).
    return roundTo(toDecimal(unitPrice).div(toDecimal(conversionFactor as number)), SCALE.unitPrice);
  }
  return unitPrice;
}

// ── addDays (pure) ───────────────────────────────────────────────────────

/**
 * UTC-safe by construction (setUTCDate/getUTCDate, never the local-timezone
 * setDate/getDate): invoiceDate is parsed from a plain "YYYY-MM-DD" input as
 * UTC midnight, and this must add calendar days consistently regardless of
 * the host process's timezone — a local-time implementation would silently
 * shift the result by a day depending on where the server runs.
 */
export function addDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

// ── Custody writer (single call site — see file header re: receiveIntoWarehouse) ──

/**
 * Writes the InventoryCustodyRecord(WAREHOUSE) + InventoryCustodyEvent(RECEIVE)
 * pair for one received purchase-invoice line, inside the CALLER's already-open
 * transaction (`tx`).
 *
 * RECONCILED IN EPIC-05-CUSTODY-QUANTITY-001. This function's prior body
 * hand-wrote both rows, with its own docblock recording exactly what would
 * retire it: "if/when WS-C's custodyService.ts grows a transaction-scoped
 * entry point (e.g. receiveIntoWarehouseInTx(tx, ...)), reconciling is a
 * one-function change: replace this body with a call to that function." That
 * entry point now exists — the stock->custody bridge needed the same
 * tx-scoped RECEIVE writer — so this is that one-function change, made
 * rather than leaving a THIRD hand-written copy of the pair in the tree.
 *
 * IDENTIFIER CONVERGENCE (EPIC-05-TRACE-UNIT-001). This helper used to mint
 * its own `PI-<uuid>` qrCode. It now calls `generateParcelQrCode()` — the
 * canonical `NM-<uuid>` generator — like every other NEW parcel in the tree.
 * The `PI-` namespace was never an idempotency contract (unlike `SA-`, which
 * is DERIVED from a caller-supplied requestId and must stay separate so a
 * crafted key cannot collide with a generated code); it existed only so a
 * parcel's provenance was readable off its printed code. Provenance is
 * already carried authoritatively and queryably by the RECEIVE event's
 * `reason: purchase_invoice:<id>`, which is unchanged — so the prefix was a
 * second, weaker copy of a fact the event already owns, and one that put
 * tenant-irrelevant business context into a string that gets printed on a
 * physical label and photographed.
 *
 * EXISTING `PI-` CODES ARE NEVER REWRITTEN. They remain valid forever: the
 * scan resolver matches `InventoryCustodyRecord.qrCode` literally with no
 * knowledge of any prefix, and a reprint reprints the persisted string. Only
 * newly minted codes change namespace.
 *
 * Everything else is byte-for-byte what it was: the same
 * `purchase_invoice:<id>` provenance on the RECEIVE event, the same
 * WAREHOUSE/null-custodian/active shape, and still no
 * touch of InventoryItem.currentStock or InventoryBatch.quantity from this
 * function (the caller's own stock increment below is what brings the value
 * into existence). receiveIntoWarehouseInTx validates nothing by contract;
 * approvePurchaseInvoice has already resolved `item` and `batchId` inside
 * this same transaction against `siteId`, which is exactly the precondition
 * that function documents.
 */
async function recordPurchaseReceiptCustody(
  tx: DbTx,
  args: {
    siteId: string;
    itemId: string;
    batchId: string | null;
    quantity: number;
    actorUserId: string;
    invoiceId: string;
    /** EPIC-05-INV-WAREHOUSE-001 — already resolved by the caller against
     * this same site via locationService.ts#resolveReceivingLocationInTx. */
    locationId: string;
  },
): Promise<{ id: string }> {
  const { record } = await receiveIntoWarehouseInTx(tx, {
    siteId: args.siteId,
    itemId: args.itemId,
    batchId: args.batchId,
    quantity: args.quantity,
    actorUserId: args.actorUserId,
    qrCode: generateParcelQrCode(),
    reason: `purchase_invoice:${args.invoiceId}`,
    locationId: args.locationId,
  });
  return record;
}

// ── Physical unit plan (EPIC-05-TRACE-UNIT-001) ──────────────────────────

/** One physical record to materialize from one received invoice line. */
type ReceiptUnit = {
  /** null for QUANTITY — an anonymous parcel with no lot/serial identity. */
  batch: { lotNo: string | null; serialNo: string | null } | null;
  /** This unit's share of the line, in the item's consumption/base unit. */
  quantityInBaseUnit: number;
  /** This unit's share of the line, in the LINE's own entered unit. */
  lineQuantity: number;
};

/**
 * Turns one received invoice line into the exact list of physical records it
 * materializes. Pure apart from the typed refusals it raises; writes nothing.
 *
 * SERIALIZED delegates the whole decision to
 * `services/inventory/trackingType.ts#planSerializedUnits` — the SAME pure
 * planner the invoice-line validation in routes/purchaseInvoices.ts uses, so
 * "N units, one serial each" is decided once rather than re-implemented per
 * receipt path.
 *
 * The legacy single-`serialNo` contract is preserved EXACTLY: a line that
 * supplies neither `serialNumbers` nor `serialNo` still raises
 * PurchaseInvoiceSerialNumberRequiredError, unchanged, so a user who simply
 * forgot to type the serial is still refused rather than silently given a
 * unit with no manufacturer identity. Internal (NoraMedi-issued) identity is
 * an EXPLICIT opt-in: the caller sends one `serialNumbers` entry per unit and
 * leaves the entries it has no manufacturer serial for empty.
 */
function planReceiptUnits(
  trackingType: string,
  line: { id: string; quantity: number; batchLotNo: string | null; serialNo: string | null; serialNumbers: string[] },
  quantityInBaseUnit: number,
): ReceiptUnit[] {
  if (trackingType === 'LOT') {
    if (!line.batchLotNo) throw new PurchaseInvoiceLotNumberRequiredError(line.id);
    return [
      {
        batch: { lotNo: line.batchLotNo, serialNo: null },
        quantityInBaseUnit,
        lineQuantity: line.quantity,
      },
    ];
  }

  if (trackingType === 'SERIALIZED') {
    const suppliedPerUnit = (line.serialNumbers ?? []).length > 0;
    if (!suppliedPerUnit && !line.serialNo) {
      throw new PurchaseInvoiceSerialNumberRequiredError(line.id);
    }
    let plan;
    try {
      plan = planSerializedUnits({
        quantity: quantityInBaseUnit,
        serialNumbers: line.serialNumbers ?? [],
        legacySerialNo: line.serialNo,
      });
    } catch (err) {
      if (err instanceof SerializedUnitPlanError) {
        throw new PurchaseInvoiceSerializedUnitPlanError(line.id, err);
      }
      throw err;
    }
    // Each unit carries 1 base unit, and correspondingly 1/N of the line's
    // own entered quantity — so the N rows still sum to exactly what the line
    // said, in both units, and a cancellation reversing all N nets to zero.
    // NUMERIC(20,6) cannot hold 1/3, so the shares are quantised and the LAST
    // unit takes the remainder: the N rows sum to EXACTLY the line quantity.
    const perUnitLineQuantity = roundTo(toDecimal(line.quantity).div(plan.length), SCALE.quantity);
    return plan.map((unit, index) => ({
      batch: { lotNo: null, serialNo: unit.serialNo },
      quantityInBaseUnit: 1,
      lineQuantity:
        index === plan.length - 1
          ? subRound(line.quantity, mulRound(perUnitLineQuantity, plan.length - 1, SCALE.quantity), SCALE.quantity)
          : perUnitLineQuantity,
    }));
  }

  // QUANTITY (and any future default): one anonymous parcel, no batch.
  return [{ batch: null, quantityInBaseUnit, lineQuantity: line.quantity }];
}

// ── approvePurchaseInvoice ───────────────────────────────────────────────

/**
 * NoraStock additions (not in NoraMedi): `organizationId` (outbox fan-out + audit scope) and an
 * optional `audit` request context (actor/ip/userAgent from `auditFromRequest(req)`). The audit
 * row and every `stock.movement.recorded` outbox event are written INSIDE the same transaction
 * as the stock/ledger changes — they exist iff the approval/cancellation committed.
 */
export type PurchasingAuditContext = Pick<AuditInput, 'actorUserId' | 'actorType' | 'integrationId' | 'ip' | 'userAgent' | 'requestId'>;

export async function approvePurchaseInvoice(args: {
  organizationId: string;
  siteId: string;
  invoiceId: string;
  actorUserId: string;
  audit?: PurchasingAuditContext;
}): Promise<{ invoiceId: string; batchIds: string[] }> {
  const { organizationId, siteId, invoiceId, actorUserId, audit } = args;

  return prisma.$transaction(async (tx) => {
    // Lock the invoice row before reading anything we then decide on.
    const lockedInvoice = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM "PurchaseInvoice" WHERE id = ${invoiceId} AND "siteId" = ${siteId} FOR UPDATE`,
      );
    if (lockedInvoice.length === 0) throw new PurchaseInvoiceNotFoundError();

    const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { items: true, supplier: true },
    });

    if (invoice.status !== 'draft') {
      // Covers re-approval (already 'approved') and approving a cancelled
      // invoice — both are refused, never a silent no-op or a double post.
      throw new PurchaseInvoiceNotDraftError(invoice.status);
    }
    if (invoice.items.length === 0) throw new PurchaseInvoiceEmptyError();
    if (invoice.supplier.siteId !== siteId) {
      throw new PurchaseInvoiceCrossClinicReferenceError('supplier');
    }

    // EPIC-05-INV-WAREHOUSE-001 — resolved ONCE per invoice (not per line:
    // approval is one transaction per invoice, and every line receives into
    // the same physical destination). Re-validates invoice.receivingLocationId
    // against THIS site and its CURRENT active status, never trusting the
    // value a draft may have carried since before this transaction started.
    const receivingLocationId = await resolveReceivingLocationInTx(
      tx,
      siteId,
      invoice.receivingLocationId,
    );

    const dueDate =
      invoice.dueDate ??
      (invoice.supplier.paymentTermDays != null
        ? addDays(invoice.invoiceDate, invoice.supplier.paymentTermDays)
        : null);

    // ── SupplierTransaction debit — the payable this invoice creates ──────
    await tx.supplierTransaction.create({
      data: {
        siteId,
        supplierId: invoice.supplierId,
        type: 'debit',
        amount: invoice.total,
        currency: invoice.currency,
        description: `Satın alma faturası ${invoice.invoiceNo}`,
        referenceType: 'purchase_invoice',
        referenceId: invoice.id,
        dueDate,
        createdById: actorUserId,
      },
    });

    const batchIds: string[] = [];

    for (const line of invoice.items) {
      const lockedItem = await tx.$queryRaw<{ id: string }[]>(
          Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${line.inventoryItemId} AND "siteId" = ${siteId} FOR UPDATE`,
        );
      if (lockedItem.length === 0) {
        throw new PurchaseInvoiceCrossClinicReferenceError('inventory item');
      }
      const item = await tx.inventoryItem.findUniqueOrThrow({
        where: { id: line.inventoryItemId },
        include: { consumptionUnit: true },
      });

      // Normalize the entered quantity to the item's base/consumption unit.
      const role = resolveUnitRole(item, line.unitId);
      const quantityInBaseUnit = computeQuantityInBaseUnit({
        quantity: line.quantity,
        role,
        conversionFactor: item.conversionFactor,
      });
      const unitCostPerBaseUnit = computeUnitCostPerBaseUnit({
        unitPrice: line.unitPrice,
        role,
        conversionFactor: item.conversionFactor,
      });

      // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect D) — a purchase-invoice
      // approval was the one receipt path that never enforced the canonical
      // unit-precision contract (routes/inventory.ts's stock movement and
      // routes/inventoryBatches.ts's LOT receipt already do, via this same
      // assertQuantityPrecision). Checked on the BASE-unit quantity, exactly
      // like those two — a purchase-unit entry (e.g. "2 Koli") that converts
      // to a whole number of base units is fine even if the purchase-unit
      // figure itself looked fractional, and vice versa.
      assertQuantityPrecision(quantityInBaseUnit, item);

      await tx.purchaseInvoiceItem.update({
        where: { id: line.id },
        data: { quantityInBaseUnit },
      });

      // ── PHYSICAL UNIT PLAN (EPIC-05-TRACE-UNIT-001) ───────────────────
      // How many indivisible physical records does this line materialize?
      //
      //   QUANTITY / LOT — ONE parcel carrying the whole line quantity. A lot
      //     is a pool by definition; splitting it into N rows would invent a
      //     per-unit identity the lot does not have.
      //   SERIALIZED     — N parcels of quantity 1. This is the defect this
      //     task fixes: a line of quantity N previously produced ONE batch of
      //     quantity N and ONE custody record of quantity N, which makes the
      //     serialized invariant ("a serialized unit is a batch with quantity
      //     1 and its own serial") false for every multi-unit receipt, leaves
      //     N-1 units with no scannable identity, and lets
      //     SERIALIZED_CUSTODY_NOT_SPLITTABLE strand the whole parcel.
      //
      // The plan is decided BEFORE any row is written, so a refusal (wrong
      // serial count, duplicate serial, fractional unit count) aborts the
      // transaction with nothing partial behind it.
      const unitPlan = planReceiptUnits(item.trackingType, line, quantityInBaseUnit);

      for (const unit of unitPlan) {
        let batchId: string | null = null;
        if (unit.batch) {
          const batch = await tx.inventoryBatch.create({
            data: {
              siteId,
              itemId: item.id,
              lotNo: unit.batch.lotNo,
              serialNo: unit.batch.serialNo,
              expiryDate: line.expiryDate ?? null,
              // EPIC-05-INV-PROC-CONSISTENCY-001 (controller review, finding
              // #7/C2) — carried the same way expiryDate already is, from
              // whatever the draft line captured (GS1 prefill, an existing-
              // lot selection, or manual entry).
              manufactureDate: line.manufactureDate ?? null,
              quantity: unit.quantityInBaseUnit,
              receivedQuantity: unit.quantityInBaseUnit,
              unitCost: unitCostPerBaseUnit,
              supplierId: invoice.supplierId,
            },
          });
          batchId = batch.id;
          batchIds.push(batch.id);
        }

        // ── Custody: the received parcel enters the custody chain ────────
        await recordPurchaseReceiptCustody(tx, {
          siteId,
          itemId: item.id,
          batchId,
          quantity: unit.quantityInBaseUnit,
          actorUserId,
          invoiceId: invoice.id,
          locationId: receivingLocationId,
        });

        // ── InventoryTransaction (value-movement ledger) ──────────────────
        // ONE row per physical unit, so `batchId` keeps pointing at the exact
        // batch the row moved — which is what cancelPurchaseInvoice() reverses
        // against. A single row for N serialized units could only name one of
        // the N batches, leaving N-1 of them unreversible. For QUANTITY/LOT
        // there is exactly one unit, so this is the same single row as before,
        // with the same `quantity` (in the line's own unit) and the same
        // `quantityInBaseUnit`.
        const movement = await tx.inventoryTransaction.create({
          data: {
            siteId,
            itemId: item.id,
            type: 'in',
            quantity: unit.lineQuantity,
            unitCost: unitCostPerBaseUnit,
            reason: 'purchase',
            performedById: actorUserId,
            unitId: line.unitId,
            quantityInBaseUnit: unit.quantityInBaseUnit,
            batchId,
            referenceType: PURCHASE_INVOICE_REFERENCE_TYPE,
            referenceId: invoice.id,
            notes: `Satın alma faturası ${invoice.invoiceNo}`,
          },
        });
        await enqueueOutboxEvent(tx, {
          organizationId,
          siteId,
          eventType: 'stock.movement.recorded',
          aggregateType: 'InventoryTransaction',
          aggregateId: movement.id,
          payload: { movementId: movement.id, itemId: item.id, type: 'in', quantity: unit.quantityInBaseUnit },
        });
      }

      // ── Stock + weighted-average cost update ────────────────────────────
      const newUnitCost = weightedAverageCost(
        { quantity: item.currentStock, unitCost: item.unitCost },
        { quantity: quantityInBaseUnit, unitCost: unitCostPerBaseUnit },
      );
      await tx.inventoryItem.update({
        where: { id: item.id },
        data: {
          currentStock: { increment: quantityInBaseUnit },
          unitCost: newUnitCost,
        },
      });
    }

    const approved = await tx.purchaseInvoice.update({
      where: { id: invoiceId },
      data: {
        status: 'approved',
        approvedAt: new Date(),
        approvedById: actorUserId,
      },
    });

    await writeAuditLogInTx(tx, {
      ...(audit ?? {}),
      actorUserId: audit?.actorUserId ?? actorUserId,
      organizationId,
      siteId,
      action: 'purchase_invoice.approve',
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      metadata: { invoiceNo: invoice.invoiceNo, supplierId: invoice.supplierId, total: invoice.total, currency: invoice.currency, batchCount: batchIds.length },
    });

    return { invoiceId: approved.id, batchIds };
  });
}

// ── cancelPurchaseInvoice ────────────────────────────────────────────────

export async function cancelPurchaseInvoice(args: {
  organizationId: string;
  siteId: string;
  invoiceId: string;
  actorUserId: string;
  reason: string;
  audit?: PurchasingAuditContext;
}): Promise<void> {
  const { organizationId, siteId, invoiceId, actorUserId, reason, audit } = args;

  await prisma.$transaction(async (tx) => {
    const lockedInvoice = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM "PurchaseInvoice" WHERE id = ${invoiceId} AND "siteId" = ${siteId} FOR UPDATE`,
      );
    if (lockedInvoice.length === 0) throw new PurchaseInvoiceNotFoundError();

    const invoice = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: invoiceId } });

    if (invoice.status === 'cancelled') throw new PurchaseInvoiceAlreadyCancelledError();

    if (invoice.status === 'approved') {
      // ── Compensating SupplierTransaction credit (never edits the debit) ──
      await tx.supplierTransaction.create({
        data: {
          siteId,
          supplierId: invoice.supplierId,
          type: 'credit',
          amount: invoice.total,
          currency: invoice.currency,
          description: `Satın alma faturası iptali: ${invoice.invoiceNo} (${reason})`,
          referenceType: 'purchase_invoice_cancellation',
          referenceId: invoice.id,
          createdById: actorUserId,
        },
      });

      // Every original receipt this invoice posted — found via the typed
      // (referenceType, referenceId) pair, not by re-deriving it from
      // PurchaseInvoiceItem rows or by parsing notes. `type: 'in'` excludes
      // any reversal row a PRIOR cancellation might have written under the
      // same reference (structurally unreachable here anyway, since a
      // second cancel attempt is refused above, but kept explicit).
      const originalTxs = await tx.inventoryTransaction.findMany({
        where: {
          siteId,
          type: 'in',
          referenceType: PURCHASE_INVOICE_REFERENCE_TYPE,
          referenceId: invoice.id,
        },
      });

      for (const originalTx of originalTxs) {
        if (originalTx.quantityInBaseUnit == null) continue; // structurally impossible for this file's own writes
        const reduceBy = originalTx.quantityInBaseUnit;

        const lockedItem = await tx.$queryRaw<{ id: string }[]>(
            Prisma.sql`SELECT id FROM "InventoryItem" WHERE id = ${originalTx.itemId} AND "siteId" = ${siteId} FOR UPDATE`,
          );
        if (lockedItem.length === 0) {
          throw new PurchaseInvoiceCrossClinicReferenceError('inventory item');
        }

        // Guarded depletion — never let a reversal drive stock negative
        // (the same currentStock >= qty pattern as routes/inventory.ts's
        // 'out' path).
        // Accounting review 2026-11 (M6, decisions.md row 26): stock promised to ACTIVE reservations is not available to a
        // cancellation either (the item row is already FOR UPDATE-locked above, the lock reservations are computed under).
        const reservedNow = (await reservedByItem(tx, siteId, [originalTx.itemId], new Date())).get(originalTx.itemId) ?? 0;
        const stockUpdate = await tx.inventoryItem.updateMany({
          where: { id: originalTx.itemId, siteId, currentStock: { gte: sumExact([reduceBy, reservedNow], SCALE.quantity) } },
          data: { currentStock: { decrement: reduceBy } },
        });
        if (stockUpdate.count !== 1) {
          if (reservedNow > 0) {
            const cur = await tx.inventoryItem.findFirst({ where: { id: originalTx.itemId, siteId }, select: { currentStock: true } });
            if (cur && cur.currentStock >= reduceBy) throw new PurchaseInvoiceCancellationStockReservedError(originalTx.itemId);
          }
          throw new PurchaseInvoiceCancellationStockShortfallError(originalTx.itemId);
        }

        if (originalTx.batchId) {
          const batchUpdate = await tx.inventoryBatch.updateMany({
            where: { id: originalTx.batchId, quantity: { gte: reduceBy } },
            data: { quantity: { decrement: reduceBy } },
          });
          if (batchUpdate.count !== 1) {
            throw new PurchaseInvoiceCancellationStockShortfallError(originalTx.itemId);
          }
        }

        // ── Custody reversal ────────────────────────────────────────────
        // A LOT/SERIALIZED receipt's custody record is found EXACTLY, via
        // its unique batchId (each approval creates a brand-new batch, so
        // batchId uniquely identifies the one custody record it created). A
        // QUANTITY-tracked receipt has no batch and therefore no per-parcel
        // identity in this data model — this reduces AN active WAREHOUSE
        // custody record for the item with enough quantity. That is
        // best-effort, not a structural FK-backed guarantee; the stock/
        // batch guards above (not this) are what actually prevent a
        // negative reversal.
        //
        // EPIC-05-CUSTODY-QUANTITY-001 note: the unification
        // recordPurchaseReceiptCustody's doc comment used to point forward to
        // has landed for the RECEIVE half only — that helper now delegates to
        // custodyService.ts#receiveIntoWarehouseInTx. This REVERSAL is
        // deliberately NOT part of it: it is an isOverride ADJUSTMENT that
        // reduces an existing warehouse parcel, not a receipt, and custodyService
        // exposes no tx-scoped primitive for that shape. It stays local and
        // unchanged.
        const custodyRecord = originalTx.batchId
          ? await tx.inventoryCustodyRecord.findFirst({ where: { siteId, batchId: originalTx.batchId } })
          : await tx.inventoryCustodyRecord.findFirst({
              where: {
                siteId,
                itemId: originalTx.itemId,
                batchId: null,
                location: 'WAREHOUSE',
                isActive: true,
                quantity: { gte: reduceBy },
              },
            });
        if (custodyRecord && custodyRecord.quantity >= reduceBy) {
          const remaining = subRound(custodyRecord.quantity, reduceBy, SCALE.quantity);
          await tx.inventoryCustodyRecord.update({
            where: { id: custodyRecord.id },
            data: { quantity: remaining, isActive: remaining > 0, lastEventAt: new Date() },
          });
          await tx.inventoryCustodyEvent.create({
            data: {
              siteId,
              custodyRecordId: custodyRecord.id,
              itemId: originalTx.itemId,
              batchId: originalTx.batchId,
              type: 'ADJUSTMENT',
              fromLocation: 'WAREHOUSE',
              fromCustodianUserId: null,
              toLocation: 'WAREHOUSE',
              toCustodianUserId: null,
              quantity: reduceBy,
              reason: `purchase_invoice_cancellation:${invoice.id}`,
              isOverride: true,
              overrideReason: reason,
              actorUserId,
            },
          });
        }
        // No matching/sufficient custody record is not treated as fatal —
        // see the comment above. The stock/batch guards already ran first.

        // ── Reversing InventoryTransaction ('out') — original row untouched ──
        // Same referenceType/referenceId as the row it reverses, so
        // "everything this invoice did to stock" is one indexed query that
        // nets to zero once both rows exist.
        const reversal = await tx.inventoryTransaction.create({
          data: {
            siteId,
            itemId: originalTx.itemId,
            type: 'out',
            quantity: originalTx.quantity,
            unitCost: originalTx.unitCost,
            reason: 'purchase_invoice_cancellation',
            performedById: actorUserId,
            unitId: originalTx.unitId,
            quantityInBaseUnit: reduceBy,
            batchId: originalTx.batchId,
            referenceType: PURCHASE_INVOICE_REFERENCE_TYPE,
            referenceId: invoice.id,
            notes: `Satın alma faturası iptali: ${invoice.invoiceNo} (${reason})`,
          },
        });
        await enqueueOutboxEvent(tx, {
          organizationId,
          siteId,
          eventType: 'stock.movement.recorded',
          aggregateType: 'InventoryTransaction',
          aggregateId: reversal.id,
          payload: { movementId: reversal.id, itemId: originalTx.itemId, type: 'out', quantity: reduceBy },
        });
      }
    }
    // status === 'draft': nothing was ever posted, so nothing to reverse —
    // falling straight through to the status update below.

    await tx.purchaseInvoice.update({
      where: { id: invoiceId },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelledById: actorUserId,
        cancellationReason: reason,
      },
    });

    await writeAuditLogInTx(tx, {
      ...(audit ?? {}),
      actorUserId: audit?.actorUserId ?? actorUserId,
      organizationId,
      siteId,
      action: 'purchase_invoice.cancel',
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      metadata: { invoiceNo: invoice.invoiceNo, previousStatus: invoice.status, reason, total: invoice.total, currency: invoice.currency },
    });
  });
}
