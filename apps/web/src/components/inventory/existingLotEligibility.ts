/**
 * existingLotEligibility.ts — EPIC-05-INV-PROC-CONSISTENCY-001 (controller
 * review round 3, P0 #3/#4).
 *
 * Which of an item's existing `InventoryBatch` rows the purchase-invoice
 * "fill from an existing lot" picker may offer, and how to distinguish two
 * that share a lot number. Kept out of PurchaseInvoiceFormModal.tsx
 * deliberately, same reasoning as purchaseInvoiceLines.ts's own header: a
 * rule that decides which physical batch identity an operator can silently
 * inherit must be testable by EXECUTION, not by rendering a popover through a
 * stubbed i18n `t()` that would swallow the very interpolation values (an
 * expiry, a manufacture date) two otherwise-identical-looking options are
 * distinguished by.
 *
 * ── ELIGIBILITY ───────────────────────────────────────────────────────────
 * ELIGIBLE EXISTING LOT = `status === 'active'`. This mirrors the rule
 * `src/pages/Inventory.tsx`'s own existing-lot receipt picker already
 * enforces (see `existingLotReceiptMode.test.ts`), not a new interpretation:
 * a depleted, quarantined, recalled or expired lot is not a legitimate
 * template for a NEW delivery of the same identity. `GET
 * /inventory/items/:itemId/batches` deliberately returns every batch
 * unfiltered (routes/inventoryBatches.ts's own header) — filtering to
 * "usable as a template" is this module's job, done once, not the server's.
 *
 * ── ONE OPTION PER BATCH ROW ──────────────────────────────────────────────
 * The accepted `SAME_LOT_RECEIPT_STORAGE_MODEL = A` contract permits several
 * ACTIVE rows to share one `lotNo` (a genuine repeat delivery), and two such
 * rows can carry different manufacture/expiry data. Options are therefore
 * keyed by the BATCH id, never deduplicated by `lotNo` — collapsing them and
 * silently keeping one row's dates would misattribute a delivery to the
 * wrong physical batch. The operator picks the physical batch identity
 * explicitly; `existingLotSublabel` below supplies the dates that let them
 * tell two same-lotNo rows apart.
 */

export interface ExistingLotBatch {
  id: string;
  lotNo?: string | null;
  /** ISO date/datetime string, or null/undefined — as returned by GET .../batches. */
  expiryDate?: string | null;
  manufactureDate?: string | null;
  status?: string | null;
}

export interface ExistingLotChoice {
  id: string;
  lotNo: string;
  expiryDate: string | null;
  manufactureDate: string | null;
}

/** ELIGIBLE EXISTING LOT = status === 'active'. One choice per batch row. */
export function eligibleExistingLots(batches: ExistingLotBatch[]): ExistingLotChoice[] {
  return batches
    .filter((b): b is ExistingLotBatch & { lotNo: string } => b.status === 'active' && !!b.lotNo)
    .map((b) => ({
      id: b.id,
      lotNo: b.lotNo,
      expiryDate: b.expiryDate ?? null,
      manufactureDate: b.manufactureDate ?? null,
    }));
}

/**
 * The i18n key (plus interpolation values) for a choice's disambiguating
 * sublabel, or null when it carries neither date. Returned as a key/values
 * pair rather than a finished string for the same reason
 * `purchaseInvoiceLines.ts#PurchaseLineViolation` does — the caller owns
 * i18n wiring, this stays pure and testable by execution.
 */
export function existingLotSublabel(
  choice: Pick<ExistingLotChoice, 'expiryDate' | 'manufactureDate'>,
): { key: string; values: { expiry: string; manufacture: string } } | null {
  const { expiryDate: expiry, manufactureDate: manufacture } = choice;
  if (expiry && manufacture) {
    return { key: 'inventory:purchaseInvoices.lotSourcing.existingLotSublabelFull', values: { expiry, manufacture } };
  }
  if (manufacture) {
    return {
      key: 'inventory:purchaseInvoices.lotSourcing.existingLotSublabelManufactureOnly',
      values: { expiry: '', manufacture },
    };
  }
  if (expiry) {
    return { key: 'inventory:purchaseInvoices.lotSourcing.existingLotSublabel', values: { expiry, manufacture: '' } };
  }
  return null;
}
