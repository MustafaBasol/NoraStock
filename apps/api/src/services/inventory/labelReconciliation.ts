// Ported from NoraMedi server/src/services/inventory/labelReconciliation.ts @35fe2b53 — verbatim (pure).
/**
 * labelReconciliation.ts — EPIC-05-TRACE-UNIT-001-R5.
 *
 * PURE module — no Prisma import, no I/O — the same shape as its two
 * neighbours stockAvailability.ts and custodyStateMachine.ts, and for the same
 * reason: the arithmetic that decides how many labels an operator is offered
 * must be testable without a database, and must be the ONE place that
 * arithmetic lives.
 *
 * ══ THE PRODUCTION DEFECT THIS ANSWERS ═══════════════════════════════════
 *
 * R4 made "print labels for this custody row" create one persistent NM-*
 * identity per physical unit. That is right, and it stays. What R4 could not
 * answer is the question production actually asks:
 *
 *     I am holding 15 boxes of Bonding Ajanı. Ten already carry a sticker.
 *     How many stickers do I still need?
 *
 * R4's modal read raw custody ROWS, so it could only answer "here are the
 * parcels I know about". Stock that entered through a path which writes no
 * custody record at all — an opening stock, an Excel import, a manual
 * `Stok Hareketi Ekle → Giriş`, a positive adjustment — was invisible to it,
 * and the modal said "Etiketlenebilir fiziksel kayıt bulunamadı" over a
 * warehouse shelf holding five boxes.
 *
 * ══ THE RULE THAT MAKES THIS SOURCE-AGNOSTIC ═════════════════════════════
 *
 * HOW STOCK ENTERED THE SYSTEM MUST NOT MATTER TO LABELING.
 *
 * So nothing in this module — and nothing in the reconciliation built on it —
 * looks at a purchase invoice, an import reference, a transaction `reason`, or
 * any other acquisition provenance. It looks at CURRENT PHYSICAL WAREHOUSE
 * STATE and at nothing else. A box is labelable because it is on the shelf,
 * not because of how it got there.
 *
 * That is also, and not coincidentally, what makes double-counting a purchase
 * receipt structurally impossible rather than merely avoided: the unbacked
 * remainder is computed by SUBTRACTING existing custody quantity, so a receipt
 * that already wrote its custody record contributes zero to it. There is no
 * "has this path already run?" flag to get wrong, because there is no per-path
 * branch at all. See `computeWarehouseLabelState` below.
 *
 * ══ THE THREE QUANTITIES, AND THE INVARIANT BETWEEN THEM ═════════════════
 *
 *     warehousePhysicalQuantity = labeledQuantity + unlabeledQuantity
 *
 * with, for one (site, item[, batch]):
 *
 *   warehousePhysicalQuantity
 *       `InventoryItem.currentStock - heldOutsideWarehouse` — the stock
 *       ledger's own answer to "how much of this is on the warehouse shelf
 *       right now", already established by
 *       stockAvailability.ts#computeWarehouseAvailableStock and rendered as
 *       "Depoda Kullanılabilir" today. NOT derived from the number of custody
 *       identities: see THE COUNT IS NOT THE STOCK below.
 *
 *   labeledQuantity
 *       The quantity sitting under active WAREHOUSE custody rows that ARE
 *       per-unit physical identities — one row, one box, one persisted NM-*
 *       code, one sticker. See `isPhysicalIdentityQuantity`.
 *
 *   unlabeledQuantity = aggregateQuantity + unbackedQuantity
 *       Everything on the shelf that has no sticker of its own yet, and it
 *       comes in exactly two shapes:
 *         - `aggregateQuantity`: an active WAREHOUSE custody row of integer
 *           quantity > 1. It HAS a parcel code, but that code identifies a
 *           carton of N boxes, not any one box. A purchase receipt's own
 *           record is this shape. Turning it into N stickers is R4's existing
 *           materialization, unchanged.
 *         - `unbackedQuantity`: shelf quantity with no custody row of any kind
 *           behind it — exactly
 *           stockAvailability.ts#computeUnmaterializedWarehouseStock, which
 *           EPIC-05-CUSTODY-QUANTITY-001 already established as the canonical
 *           name for this. This is the opening-stock / manual-Giriş /
 *           import / adjustment remainder, and it is what R4's row-reading
 *           modal was blind to.
 *
 * REUSING THE EXISTING BRIDGE, NOT BUILDING A SECOND ONE. `unbackedQuantity`
 * is not a new idea and deliberately not a new formula: it IS
 * `computeUnmaterializedWarehouseStock`, the lazy stock->custody bridge
 * EPIC-05-CUSTODY-QUANTITY-001 shipped for staff assignment, called here with
 * the same three inputs. R5 adds a second consumer of that one bridge; it does
 * not add a competing one. If the two ever disagreed about how much stock is
 * unbacked, the assignment path and the label path would fight over the same
 * boxes — so they share the function rather than each spelling the subtraction.
 *
 * ══ WHY `labeled` IS NOT "HAS A CUSTODY ROW" ═════════════════════════════
 *
 * The distinction between `labeledQuantity` and `aggregateQuantity` is the
 * whole reason PRODUCTION ACCEPTANCE 2 can pass. Ten boxes labeled, then five
 * more arrive on a purchase invoice:
 *
 *   - the ten are ten active WAREHOUSE rows of quantity 1  -> labeled 10
 *   - the five are ONE active WAREHOUSE row of quantity 5  -> aggregate 5
 *
 * The operator must be told "Kayıtlı etiketler: 10, Yeni/etiketsiz: 5". If
 * `labeled` meant "quantity under any custody row" it would read 15/0 and the
 * five new boxes could never be offered a sticker. Counting rows instead of
 * quantity is wrong in the mirror image: it would read 11.
 *
 * ══ THE COUNT IS NOT THE STOCK ═══════════════════════════════════════════
 *
 * `InventoryItem.currentStock` remains the single source of truth for how much
 * the site owns, and nothing here or downstream ever writes it, nor ever
 * derives it from the number of NM-* identities. Identity count and stock
 * quantity are related but not identical, and at least four ordinary states
 * separate them: unlabeled stock, fractional quantities, historical/consumed
 * units, and legacy rows that predate the custody module. Creating or
 * reprinting a label is not acquisition and not consumption; nothing physical
 * appeared or left.
 *
 * ══ DRIFT IS REPORTED, NEVER PAPERED OVER ════════════════════════════════
 *
 * `sum(active custody quantity) <= currentStock` is NOT an invariant this
 * system fully enforces — stockAvailability.ts's header documents the two
 * ordinary paths that break it (treatment material deduction and an absolute
 * 'adjustment' both move `currentStock` without touching custody). So the
 * headline invariant above can be violated by pre-existing data that R5 did
 * not cause and must not silently "fix".
 *
 * The honest handling, and the one implemented below: keep every input
 * primitive, clamp only the DERIVED remainder at zero (there is nothing left
 * to label, not a negative amount to invent), and report `reconciled: false`
 * so a caller can say so rather than quietly showing numbers that do not add
 * up. A drifted item still reprints its existing labels and still materializes
 * its aggregates — neither touches stock — it is only offered no NEW unbacked
 * quantity, which is exactly right: the shelf does not hold it.
 */

/**
 * Whether a custody row's quantity makes it ONE physical thing an operator can
 * put ONE sticker on.
 *
 * This is R4's own branch, extracted so the read model and the write path
 * cannot drift apart. `ensurePrintablePhysicalUnits` materializes a row iff it
 * is active with an integer quantity > 1; every other active row prints the
 * code it already carries. So "is a physical identity" is precisely the
 * negation, and both now ask this function.
 *
 * A FRACTIONAL quantity is a physical identity, deliberately. 2.5 kg of
 * alginate is one container; there is no half a physical unit to identify, and
 * inventing three would misstate what is on the shelf. R4 settled that and R5
 * does not reopen it.
 */
export function isPhysicalIdentityQuantity(quantity: number): boolean {
  return !isAggregateQuantity(quantity);
}

/**
 * The mirror of `isPhysicalIdentityQuantity` — a whole number of boxes under
 * one parcel code, which is what materialization exists to break apart.
 */
export function isAggregateQuantity(quantity: number): boolean {
  return quantity > 1 && Number.isInteger(quantity);
}

export type WarehouseLabelStateInput = {
  /**
   * `InventoryItem.currentStock` for an item-level group, or
   * `InventoryBatch.quantity` for a LOT/SERIALIZED batch-level group — the
   * owned-quantity denominator this group is measured against.
   */
  ownedQuantity: number;
  /**
   * Sum of `quantity` over ACTIVE custody rows for this group whose location
   * is NOT WAREHOUSE (0 when nothing is out with a custodian). Subtracted
   * because a box in Dr. Ayşe's bag is not a warehouse box: the warehouse
   * label modal must not offer it a "new/unlabeled" sticker.
   */
  heldOutsideWarehouse: number;
  /**
   * Sum of `quantity` over ACTIVE WAREHOUSE custody rows that ARE per-unit
   * physical identities (`isPhysicalIdentityQuantity`).
   */
  labeledWarehouseQuantity: number;
  /**
   * How MANY such rows there are — i.e. how many stickers already exist.
   *
   * Not the same number as `labeledWarehouseQuantity`, and the difference is
   * load-bearing: a single 2.5 kg alginate container is one identity carrying
   * 2.5 of quantity. Quantity is what the shelf invariant is measured in;
   * count is what comes off the printer. Conflating them would make a reprint
   * of that container ask for two labels and a cap check believe a sheet is
   * bigger than it is.
   */
  labeledWarehouseIdentityCount: number;
  /**
   * Sum of `quantity` over ACTIVE WAREHOUSE custody rows that are AGGREGATES
   * (`isAggregateQuantity`) — carton codes, not box codes.
   */
  aggregateWarehouseQuantity: number;
};

export type WarehouseLabelState = {
  /** `ownedQuantity - heldOutsideWarehouse`, clamped at 0. "Depoda". */
  warehousePhysicalQuantity: number;
  /** Boxes already carrying their own persisted NM-* code. "Kayıtlı etiket". */
  labeledQuantity: number;
  /** How many stickers those boxes already carry — see the input field's note. */
  labeledIdentityCount: number;
  /** `aggregateQuantity + unbackedQuantity`. "Yeni / etiketsiz". */
  unlabeledQuantity: number;
  /** The part of `unlabeledQuantity` sitting under an aggregate parcel code. */
  aggregateQuantity: number;
  /** The part of `unlabeledQuantity` with no custody row at all. */
  unbackedQuantity: number;
  /**
   * Whether `warehousePhysicalQuantity === labeledQuantity +
   * unlabeledQuantity` actually held for this group's inputs. False means
   * pre-existing custody/stock drift (see DRIFT above), never a bug in the
   * caller's request.
   */
  reconciled: boolean;
};

/**
 * The whole R5 read model for ONE group, from four numbers the caller has
 * already read tenant-scoped.
 *
 * Every clamp here is a real state, not defensive padding:
 *   - `warehousePhysicalQuantity` clamps because a negative shelf is not a
 *     shelf; an item whose custody is held out beyond its own recorded stock
 *     has nothing in the warehouse, not a negative amount of it.
 *   - `unbackedQuantity` clamps for exactly the reason
 *     `computeUnmaterializedWarehouseStock` does, and by calling the same
 *     subtraction: an aggregate whose custody rows already exceed the shelf
 *     has nothing left to bring into custody.
 */
export function computeWarehouseLabelState(input: WarehouseLabelStateInput): WarehouseLabelState {
  const shelf = input.ownedQuantity - input.heldOutsideWarehouse;
  const warehousePhysicalQuantity = shelf > 0 ? shelf : 0;

  const labeledQuantity = input.labeledWarehouseQuantity;
  const aggregateQuantity = input.aggregateWarehouseQuantity;

  const remainder = warehousePhysicalQuantity - labeledQuantity - aggregateQuantity;
  const unbackedQuantity = remainder > 0 ? remainder : 0;

  const unlabeledQuantity = aggregateQuantity + unbackedQuantity;

  return {
    warehousePhysicalQuantity,
    labeledQuantity,
    labeledIdentityCount: input.labeledWarehouseIdentityCount,
    unlabeledQuantity,
    aggregateQuantity,
    unbackedQuantity,
    reconciled: warehousePhysicalQuantity === labeledQuantity + unlabeledQuantity,
  };
}

/**
 * How many labels each of the three operator actions will put on the sheet,
 * and how many NEW identities each will bring into existence.
 *
 * Kept pure and separate from the write path so the CAP can be checked against
 * the honest total BEFORE the transaction writes anything — the same rule R4
 * established ("planning fully before applying"), extended to the group. A
 * PRINT_ALL of 200 existing + 50 unlabeled is 250 labels and must be refused
 * while zero of the 50 identities exist, not after.
 *
 * `NEW` and `ALL` create identically many identities; they differ only in
 * whether the sheet ALSO carries the codes that already existed. `EXISTING`
 * creates none, which is what makes a reprint a reprint.
 */
export type WarehouseLabelPrintMode = 'NEW' | 'EXISTING' | 'ALL';

export type WarehouseLabelPrintPlan = {
  /** Identities this action will mint. 0 for EXISTING, always. */
  createCount: number;
  /** Already-persisted identities the sheet will carry. 0 for NEW, always. */
  reprintCount: number;
  /** Total stickers off the printer — what the cap is checked against. */
  labelCount: number;
};

export function planWarehouseLabelPrint(
  state: Pick<WarehouseLabelState, 'labeledIdentityCount' | 'aggregateQuantity' | 'unbackedQuantity'>,
  mode: WarehouseLabelPrintMode,
): WarehouseLabelPrintPlan {
  // Only WHOLE boxes can be minted an identity each. A fractional unbacked
  // remainder (2.5 kg with no custody row) is one container and gets one
  // identity — never two, and never "2.5 identities", which is not a thing.
  // Same rule R4 applies to a fractional row it declines to split, reached
  // here one step earlier: before the row exists rather than after.
  //
  // THE TWO SHAPES OF UNLABELED ARE COUNTED SEPARATELY, and this is not a
  // stylistic choice. `aggregateQuantity` is a sum of integer quantities > 1
  // (that is what isAggregateQuantity admits), so it always mints exactly
  // that many identities. `unbackedQuantity` is the only one that can be
  // fractional. Applying the fractional rule to their SUM would be wrong in
  // the dangerous direction: an aggregate of 5 plus an unbacked 2.5 sums to a
  // non-integer 7.5, which would plan ONE label while the write path went on
  // to create six — under-reporting the count the cap and the permission
  // check are both decided against.
  const mintableUnbacked =
    state.unbackedQuantity > 0 && !Number.isInteger(state.unbackedQuantity) ? 1 : state.unbackedQuantity;
  const mintable = state.aggregateQuantity + mintableUnbacked;

  // COUNTS, not quantities: `reprintCount` is how many stickers already exist,
  // which is `labeledIdentityCount` and NOT `labeledQuantity` — see that
  // field's own note for the 2.5 kg container that separates the two.
  const createCount = mode === 'EXISTING' ? 0 : mintable;
  const reprintCount = mode === 'NEW' ? 0 : state.labeledIdentityCount;
  return { createCount, reprintCount, labelCount: createCount + reprintCount };
}
