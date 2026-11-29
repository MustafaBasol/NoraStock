// Ported from NoraMedi server/src/services/inventory/stockAvailability.ts @35fe2b53 — verbatim (pure); "clinic" wording → "site"..
/**
 * stockAvailability.ts — EPIC-05-UX-CONV-001 (production follow-up), GAP 2:
 * "Mevcut Stok" / stock-list availability semantics.
 *
 * PURE module — no Prisma import, no I/O — same shape as
 * custodyStateMachine.ts / purchaseSuggestion.ts in this folder.
 *
 * THE PROBLEM
 * -----------
 * `InventoryItem.currentStock` is the clinic's TOTAL owned physical stock —
 * it is written down ONLY by the canonical consumption/write-off contract
 * (CONSUME, and an approved loss report) and is otherwise invariant across
 * every custody movement (RECEIVE/TRANSFER/HANDOVER/RETURN never touch it —
 * see custodyService.ts's own header, and applyMovementOrSplit's docblock).
 * That is correct and must NOT change: custody movement is not consumption.
 *
 * But Stok Yönetimi → Stok Listesi's "Mevcut Stok" column renders exactly
 * that number, and once ANY quantity has been custody-transferred out of the
 * warehouse (to a staff member, a practitioner, or in transit between them),
 * "Mevcut Stok: 80" no longer answers the question an operator asks that
 * screen: "how much do I have sitting in the warehouse right now?" A
 * warehouse holding 60 of an 80-unit total reads, misleadingly, as if it
 * still holds all 80.
 *
 * THE FIX — a derived PRESENTATION aggregate, never a mutation
 * --------------------------------------------------------------
 * `warehouseAvailableStock = currentStock - heldOutsideWarehouse`, where
 * `heldOutsideWarehouse` is the sum of `quantity` across every ACTIVE
 * InventoryCustodyRecord for the item whose `location` is anything other
 * than `WAREHOUSE` (i.e. STAFF, PRACTITIONER, IN_TRANSIT, RETURN_PENDING —
 * every non-terminal in-flight/held location; see custodyStateMachine.ts's
 * own `CUSTODY_LOCATIONS`/`isTerminalLocation`). A terminal record (CONSUMED/
 * LOST/DAMAGED/EXPIRED — `isActive: false`) is excluded: its quantity was
 * already written down out of `currentStock` through its own canonical
 * event, so subtracting it again here would double-count.
 *
 * An item with NO custody records at all — never custody-tracked, or the
 * Pro inventory module disabled for this clinic — yields `heldOutsideWarehouse
 * === 0`, so `warehouseAvailableStock` defaults to exactly `currentStock`:
 * the pre-existing, unchanged number for every clinic that has never moved a
 * unit through the custody chain. This is why the aggregate is safe to
 * compute unconditionally, with no module-entitlement branch of its own.
 *
 * Invariant this preserves: `currentStock === warehouseAvailableStock +
 * heldOutsideWarehouse`, where `heldOutsideWarehouse` is ONLY the active
 * (non-terminal) held-elsewhere quantity. A terminal (consumed/lost/damaged/
 * expired) quantity is NOT part of either side of that sum — it was already
 * subtracted out of `currentStock` through its own canonical event (see the
 * exclusion above), so adding it back here would double-count rather than
 * reconstruct anything. Custody movement only ever reshuffles WHERE the
 * still-owned quantity sits between "available" and "held"; it says nothing
 * about quantity that has already left ownership entirely.
 *
 * LOW-STOCK / REORDER STAYS ON `currentStock` — A DELIBERATE, DOCUMENTED
 * DECISION, NOT AN OVERSIGHT
 * -----------------------------------------------------------------------
 * `isCriticalStock()` (purchaseSuggestion.ts) and `isLowStock` (routes/
 * inventory.ts) are BOTH intentionally left keyed on `currentStock`, not on
 * `warehouseAvailableStock`. A reorder-from-supplier decision answers "how
 * much does this clinic own in total", and a unit that is out with a
 * practitioner right now still exists and will come back (RETURN) or be
 * consumed (CONSUME) exactly like warehouse stock would — it is not lost
 * inventory. Keying the reorder threshold on warehouse-only availability
 * would force a clinic to reorder every time a normal, temporary custody
 * handover pushed enough units out of the warehouse, even though nothing was
 * actually depleted — the exact "custody movement is not consumption"
 * principle this whole task is built on, applied to purchasing instead of
 * the stock-list display. `warehouseAvailableStock` is a presentation-only
 * aggregate for the human deciding whether to physically walk to the shelf;
 * it never feeds a reorder/critical-stock/purchase-suggestion computation.
 */

import { SCALE, subRound } from '../../lib/decimalMath.js';

export type WarehouseAvailabilityInput = {
  /** InventoryItem.currentStock — total physical stock owned by the site. */
  currentStock: number;
  /** Sum of `quantity` across every ACTIVE InventoryCustodyRecord for this
   * item whose location is not WAREHOUSE (0 when the item has no custody
   * records, or none are currently held outside the warehouse). */
  heldOutsideWarehouse: number;
};

/**
 * `currentStock - heldOutsideWarehouse`. Never negative in a coherent state
 * (the custody row-lock + `applyMovementOrSplit`'s own quantity validation
 * ensure `heldOutsideWarehouse` can never exceed the quantity that was ever
 * received into custody), but this function does not itself re-validate that
 * invariant — it is a pure derivation over whatever the caller already read.
 */
export function computeWarehouseAvailableStock(input: WarehouseAvailabilityInput): number {
  return subRound(input.currentStock, input.heldOutsideWarehouse, SCALE.quantity);
}

/**
 * ── EPIC-05-CUSTODY-QUANTITY-001 — UNMATERIALIZED WAREHOUSE STOCK ─────────
 *
 * THE PRODUCTION GAP THIS ANSWERS
 * -------------------------------
 * `InventoryCustodyRecord` rows are created today by exactly two paths:
 * `approvePurchaseInvoice()` (services/inventory/purchasing.ts, one WAREHOUSE
 * record + RECEIVE event per received line) and a partial-quantity split's
 * destination row (custodyService.ts#applyMovementOrSplit). NOTHING else
 * does — not the manual stock-in route (`POST /inventory/:id/transactions`,
 * type 'in'), not the batch-receipt route (`POST /inventory/items/:id/batches`),
 * not the Excel import (services/inventory/inventoryImport.ts), and not an
 * item created with an opening `currentStock`.
 *
 * So a clinic can legally, and in production routinely does, hold
 * `currentStock = 120` for a QUANTITY item with ZERO custody records of any
 * kind. Every custody mutation contract in this codebase takes
 * `custodyRecordIds` — there is no record to name, so that stock was
 * unreachable for staff assignment: the transfer modal showed "no eligible
 * record", and the scan surfaces offered no custody action at all.
 *
 * THE DERIVED QUANTITY
 * --------------------
 *   unmaterializedWarehouseStock
 *     = currentStock - heldOutsideWarehouse - warehouseCustodyQuantity
 *
 * — the portion of the clinic's owned physical stock that is sitting in the
 * warehouse WITHOUT a custody record backing it. It is the exact quantity a
 * lazy "materialize on first assignment" bridge may turn into custody, and
 * not one unit more: every unit already carried by an active custody row
 * (whether in the warehouse or held outside it) is subtracted, so a unit can
 * never be materialized twice.
 *
 * WHY IT IS CLAMPED AT ZERO — NOT A DEFENSIVE `Math.max`, A REAL STATE
 * -------------------------------------------------------------------
 * `sum(active custody quantity) <= currentStock` is NOT an invariant this
 * system fully enforces, and the negative case is still reachable through
 * ordinary, correct use: `services/treatmentStockDeduction.ts` and
 * `routes/treatmentCases.ts` decrement `currentStock` for a treatment's
 * material use WITHOUT touching custody records, and `POST
 * /inventory/:id/transactions` type 'adjustment' does the same (it sets an
 * absolute target, so it can move `currentStock` below outstanding custody
 * in either direction). A clinic that received 120 through a purchase
 * invoice (custody: WAREHOUSE 120) and then consumed 20 through a treatment
 * has `currentStock = 100` against 120 units of custody — a genuinely
 * negative unmaterialized remainder. Clamping to 0 is the correct reading of
 * that state ("there is nothing left to materialize"), and it is what keeps
 * the bridge from inventing stock out of an accounting mismatch it did not
 * cause.
 *
 * EPIC-05-CUSTODY-QUANTITY-002 closed ONE of these doors: `POST
 * /inventory/:id/transactions` type 'out' now reads this exact function's
 * result (via `readCustodyQuantities` + `computeUnmaterializedWarehouseStock`,
 * inside its own transaction and after the same `InventoryItem` `FOR UPDATE`
 * lock `assignWarehouseStockToStaff` takes) and refuses to take a plain OUT
 * below outstanding custody. Treatment material consumption and 'adjustment'
 * are DELIBERATELY left as-is by that change — see its PR for why widening
 * the guard to either was judged out of scope — so the clamp above remains
 * load-bearing for both.
 *
 * PRESENTATION/ELIGIBILITY ONLY — NEVER A MUTATION, NEVER A LEDGER
 * ---------------------------------------------------------------
 * Like `computeWarehouseAvailableStock` above, this is a pure derivation
 * over rows the caller already read. It does not introduce a second stock
 * ledger: `InventoryItem.currentStock` remains the single source of truth
 * for total clinic-owned physical stock, and materializing custody against
 * this number never changes it (the custody chain's own
 * "RECEIVE/TRANSFER/HANDOVER/RETURN never move stock value" rule is
 * untouched — only CONSUME and an approved write-off may).
 */

export type UnmaterializedWarehouseInput = {
  /** InventoryItem.currentStock — total physical stock owned by the site. */
  currentStock: number;
  /** Sum of `quantity` across ACTIVE custody records whose location is NOT WAREHOUSE. */
  heldOutsideWarehouse: number;
  /** Sum of `quantity` across ACTIVE custody records whose location IS WAREHOUSE. */
  warehouseCustodyQuantity: number;
};

export function computeUnmaterializedWarehouseStock(input: UnmaterializedWarehouseInput): number {
  const remainder = subRound(subRound(input.currentStock, input.heldOutsideWarehouse, SCALE.quantity), input.warehouseCustodyQuantity, SCALE.quantity);
  return remainder > 0 ? remainder : 0;
}

/**
 * EPIC-05-TRACE-UNIT-001 — the same derivation as
 * computeUnmaterializedWarehouseStock, narrowed to ONE InventoryBatch.
 *
 * WHY A SECOND FUNCTION AND NOT A PARAMETER
 * -----------------------------------------
 * The item-level number answers "how much of this item's stock has no custody
 * record", and its denominator is `InventoryItem.currentStock` — the single
 * source of truth for what the clinic owns. The batch-level number answers
 * "how much of THIS LOT has no custody record", and its denominator is
 * `InventoryBatch.quantity`, a different column maintained by a different set
 * of writers. They are not the same quantity viewed through a filter: for a
 * LOT-tracked item the two can legitimately disagree, because
 * `services/treatmentStockDeduction.ts` and `POST /inventory/:id/transactions`
 * decrement `currentStock` without touching either batches or custody.
 *
 * The lot-aware assignment path therefore clamps by BOTH: a lot may never
 * hand out more than the lot itself still holds, AND the item may never hand
 * out more than it owns in total. Taking the smaller of the two is what keeps
 * "availability never exceeds owned lot quantity/current stock" true even
 * while the two columns disagree.
 *
 * Clamped at zero for exactly the reason the item-level function is: a batch
 * whose custody rows already exceed its remaining quantity (a lot consumed
 * through the treatment path, whose custody parcels were never reduced) has
 * nothing left to materialize, not a negative amount to invent.
 */
export type UnmaterializedBatchInput = {
  /** InventoryBatch.quantity — what remains of this lot/serial parcel. */
  batchQuantity: number;
  /** Sum of `quantity` across ACTIVE custody records carrying this batchId. */
  batchCustodyQuantity: number;
};

export function computeUnmaterializedBatchStock(input: UnmaterializedBatchInput): number {
  const remainder = input.batchQuantity - input.batchCustodyQuantity;
  return remainder > 0 ? remainder : 0;
}
