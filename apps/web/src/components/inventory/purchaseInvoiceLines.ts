/**
 * purchaseInvoiceLines.ts — EPIC-05-UX-CONV-002. The purchase-invoice form's
 * line arithmetic and its validation rules, with no React and no API client.
 *
 * Kept out of PurchaseInvoiceFormModal.tsx deliberately. These are the rules
 * that decide whether a real financial document is created and what its
 * totals are, and they are exactly the things that must be testable by
 * EXECUTION rather than by scanning the component's source for a regex. A
 * regex over JSX can only say the code still looks the way it looked; running
 * `validate()` says the rule still holds.
 *
 * ── WHAT THESE RULES ARE MIRRORING ───────────────────────────────────────
 * Every refusal here has a backend counterpart, and the backend remains the
 * boundary — this layer exists so the operator is told BEFORE the request:
 *
 *   quantity > 0, unitPrice >= 0   -> routes/purchaseInvoices.ts#parseLines
 *   at least one line              -> parseLines ("items must be a non-empty array")
 *   LOT needs a lot number         -> purchasing.ts PurchaseInvoiceLotNumberRequiredError
 *   SERIALIZED needs whole units   -> trackingType.ts#planSerializedUnits
 *   a serial appears once          -> @@unique([clinicId, itemId, serialNo])
 *
 * The one rule with NO backend counterpart is the duplicate-line rule, and
 * that is intentional: the backend correctly ALLOWS the same item on several
 * lines, because for a LOT or SERIALIZED item two lots of one product are
 * genuinely two lines. It is only for a QUANTITY item — where nothing
 * distinguishes the two lines from each other — that a duplicate is
 * ambiguous rather than meaningful, and this layer refuses it by name instead
 * of letting it be persisted silently.
 */

import { roundMoney, toCanonicalMinorUnits } from '../../utils/money';

export type PurchaseLineTrackingType = 'QUANTITY' | 'LOT' | 'SERIALIZED';

/** The subset of a form line these rules read. */
export interface PurchaseLineFacts {
  inventoryItemId: string;
  itemName: string;
  trackingType: PurchaseLineTrackingType;
  /** Raw input strings — blank is a distinct state from zero, so they stay text. */
  quantity: string;
  unitPrice: string;
  batchLotNo: string;
  serialNumbers: string[];
  /**
   * EPIC-05-INV-PROC-CONSISTENCY-001 (controller review, finding #7/C2) —
   * both optional, `YYYY-MM-DD` or ''. Only their relative order is checked
   * here (a manufacture date after the item's own expiry is invalid data,
   * not merely an unusual one); presence/requiredness is unchanged from
   * before this task, same as batchLotNo's own requiredness rule below.
   */
  expiryDate: string;
  manufactureDate: string;
}

/**
 * Parse a numeric input. A BLANK field is NaN, never 0.
 *
 * That distinction is load-bearing for money: 0 is a real unit price (a free
 * sample, a warranty replacement) that an operator may deliberately enter,
 * while blank means "not filled in yet". Collapsing the two would let an
 * untouched price field post a zero-value purchase line.
 */
export function parseLineNumber(value: string): number {
  const trimmed = value.trim();
  if (trimmed === '') return Number.NaN;
  return Number(trimmed);
}

/**
 * A line's net subtotal, or null when either factor is not yet a number.
 *
 * ROUNDING CONTRACT (US-05.4-E2E131-VAT-001-R1): rounded to cents via the
 * same `roundMoney` rule server/src/routes/purchaseInvoices.ts#computeTotals
 * applies to each line's net amount BEFORE computing VAT from it — this is
 * what keeps this preview's numbers identical to what the backend persists
 * for the same inputs, rather than an independent approximation of them.
 */
export function lineSubtotal(line: { quantity: string; unitPrice: string }): number | null {
  const q = parseLineNumber(line.quantity);
  const p = parseLineNumber(line.unitPrice);
  if (!Number.isFinite(q) || !Number.isFinite(p)) return null;
  return roundMoney(q * p);
}

/**
 * The invoice's net total (KDV hariç Ara Toplam): the sum of every
 * computable line's NET amount.
 *
 * A line whose subtotal is not yet computable contributes 0 rather than
 * making the whole total unknown — the running total stays useful while the
 * operator is still typing, and `validate()` refuses the submission anyway
 * if such a line is still incomplete at save time.
 *
 * Summed as integer cents (mirroring computeTotals' own reduce), not by
 * adding the already-rounded per-line floats directly — many lines of an
 * amount like 0.10 can otherwise reaccumulate the same float drift the
 * per-line rounding was meant to eliminate.
 */
export function grandTotal(lines: Array<{ quantity: string; unitPrice: string }>): number {
  const totalMinorUnits = lines.reduce((sum, line) => sum + toCanonicalMinorUnits(lineSubtotal(line) ?? 0), 0);
  return totalMinorUnits / 100;
}

/**
 * US-05.4-E2E131-VAT-001 — the canonical KDV rates this form offers, as
 * fractions (0.20 = %20). This is the smallest bounded tax contract this
 * codebase has: no other canonical VAT/KDV rate list exists anywhere in the
 * repository (grepped before adding this), so rather than a free-typed
 * percentage — which would let an operator fat-finger "20" where the backend
 * expects the fraction "0.20" — the rate is a closed set of the current
 * Turkish KDV regime: the %1 super-reduced, %10 reduced and %20 standard
 * rates (in force since July 2023), plus %0 for an exempt/zero-rated
 * purchase. routes/purchaseInvoices.ts#parseLines independently bounds
 * vatRate to [0, 1] — this list is a UI convenience on top of that bound,
 * never a replacement for it.
 */
export const PURCHASE_INVOICE_VAT_RATES: ReadonlyArray<number> = [0, 0.01, 0.1, 0.2];

/** The rate a fresh, untouched line starts at — the current TR standard KDV rate. */
export const DEFAULT_VAT_RATE = 0.2;

/**
 * A line's VAT amount (net × rate), or null when the net amount is not yet
 * computable. `net` is already cent-rounded (lineSubtotal); this result is
 * rounded to cents again — the exact `vat = roundMoney(net * vatRate)` step
 * computeTotals performs, so the two never disagree on the same inputs.
 */
export function lineVatAmount(line: { quantity: string; unitPrice: string; vatRate: number }): number | null {
  const net = lineSubtotal(line);
  if (net === null) return null;
  return roundMoney(net * line.vatRate);
}

/** A line's GROSS total (net + VAT), or null when the net amount is not yet computable. Rounded to cents, mirroring computeTotals' `lineTotal = roundMoney(net + vat)`. */
export function lineGrossTotal(line: { quantity: string; unitPrice: string; vatRate: number }): number | null {
  const net = lineSubtotal(line);
  const vat = lineVatAmount(line);
  if (net === null || vat === null) return null;
  return roundMoney(net + vat);
}

/** The invoice's VAT total: the sum of every computable line's VAT amount. Mirrors grandTotal's "0 for incomplete lines" rule and its integer-cent summation. */
export function invoiceVatTotal(lines: Array<{ quantity: string; unitPrice: string; vatRate: number }>): number {
  const totalMinorUnits = lines.reduce((sum, line) => sum + toCanonicalMinorUnits(lineVatAmount(line) ?? 0), 0);
  return totalMinorUnits / 100;
}

/**
 * The invoice's VAT-inclusive grand total (Genel Toplam) — a PREVIEW that now
 * uses the EXACT SAME rounding contract as the backend's authoritative
 * routes/purchaseInvoices.ts#computeTotals (US-05.4-E2E131-VAT-001-R1): each
 * line's net and VAT are rounded to cents before this sums them as integer
 * cents, so `visiblePreview === backendPersisted` for identical inputs. The
 * backend remains the source of truth for what is actually persisted — this
 * function exists only so the operator sees that same number before they
 * submit, never a different one.
 */
export function invoiceGrandTotal(lines: Array<{ quantity: string; unitPrice: string; vatRate: number }>): number {
  const totalMinorUnits = lines.reduce((sum, line) => sum + toCanonicalMinorUnits(lineGrossTotal(line) ?? 0), 0);
  return totalMinorUnits / 100;
}

/**
 * The VAT rate options a line's rate <select> should offer.
 *
 * US-05.4-E2E131-VAT-001-R1 — an existing line may carry a rate from OUTSIDE
 * the current canonical set (e.g. a pre-July-2023 KDV regime's 0.08 or
 * 0.18). A React controlled <select> whose `value` matches none of its
 * <option>s cannot display it — the browser shows some other option instead,
 * even though the underlying state (and what would be re-submitted) is still
 * the true persisted rate. That is confusing at best and an invitation to
 * "fix" a correct historical rate at worst, so the line's own current rate is
 * added as an extra option whenever it is not already one of the canonical
 * ones. This never changes what is stored: the state is untouched until the
 * operator explicitly picks a different option.
 */
export function vatRateOptionsFor(currentRate: number | null | undefined): ReadonlyArray<number> {
  if (currentRate == null || !Number.isFinite(currentRate) || PURCHASE_INVOICE_VAT_RATES.includes(currentRate)) {
    return PURCHASE_INVOICE_VAT_RATES;
  }
  return [...PURCHASE_INVOICE_VAT_RATES, currentRate].sort((a, b) => a - b);
}

/** A line the operator has actually started (an item was picked). */
export function isStartedLine(line: { inventoryItemId: string }): boolean {
  return line.inventoryItemId !== '';
}

/**
 * How many per-unit serial slots a line offers.
 *
 * A SERIALIZED line materializes ONE physical unit per whole unit received,
 * so the count is the quantity. A non-integer quantity offers NO slots and is
 * refused by `validate()` rather than rounded — rounding would silently mint
 * or lose a physical unit.
 */
export function serialSlotCount(line: { trackingType: PurchaseLineTrackingType; quantity: string }): number {
  if (line.trackingType !== 'SERIALIZED') return 0;
  const quantity = parseLineNumber(line.quantity);
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 0;
}

/**
 * Which control the operator has to go and fix.
 *
 * EPIC-05-TRACE-UNIT-001-R1, PRODUCTION FINDING C. A validation refusal used
 * to be only a message. The form renders that message at the TOP of a
 * scrollable dialog, so an operator who had scrolled down to the line items
 * and pressed "Kaydet" saw absolutely nothing happen — the modal looked
 * broken, and the natural next move is to press it again.
 *
 * Rather than scatter per-field validation through the JSX, the CENTRAL
 * validator now also says WHERE the problem is. The component's only job is
 * to look that up and move the focus there; the rules stay in one place, and
 * a test can assert the target without rendering anything.
 */
export type PurchaseLineField =
  | 'supplier'
  | 'invoiceNo'
  | 'lineItem'
  | 'lineQuantity'
  | 'lineUnitPrice'
  | 'lineLotNo'
  | 'lineExpiryDate'
  | 'lineSerial';

/**
 * A translation key plus its interpolation values. Returned instead of a
 * finished string so these rules stay free of i18n wiring and a test can
 * assert WHICH rule fired rather than matching translated prose.
 */
export interface PurchaseLineViolation {
  key: string;
  values?: Record<string, string | number>;
  /** The control to focus. */
  field: PurchaseLineField;
  /**
   * Index into the `lines` array AS PASSED IN — not into the filtered
   * "started" subset, which would point at the wrong row the moment an
   * untouched spare line sits above the offending one. `null` for a header
   * field (supplier / invoice number).
   */
  lineIndex: number | null;
  /** Which per-unit serial slot, when the violation is about one. */
  serialIndex?: number;
}

/**
 * A stable key for the DOM element a violation should move the focus to.
 *
 * The component registers one element per key; nothing here knows about the
 * DOM, so the mapping is testable on its own and cannot drift from the
 * violations the validator actually produces.
 */
export function violationFocusKey(violation: PurchaseLineViolation): string {
  const parts: Array<string | number> = [violation.field];
  if (violation.lineIndex !== null) parts.push(violation.lineIndex);
  if (violation.serialIndex !== undefined) parts.push(violation.serialIndex);
  return parts.join(':');
}

/**
 * The `min`/`step` a line's quantity spinner must offer for its tracking type.
 *
 * EPIC-05-TRACE-UNIT-001-R1, PRODUCTION FINDING B. Every line used
 * `step="0.01"`, so clicking the spinner on a SERIALIZED line went
 * 1 -> 1.01 -> 1.02. A serialized line materializes ONE physical unit per
 * whole unit received (services/inventory/trackingType.ts#planSerializedUnits
 * refuses a fractional count outright), so 1.01 units is not a quantity that
 * can exist — the control was offering the operator a value the backend is
 * obliged to reject.
 *
 * QUANTITY and LOT keep the fractional step they have always had: 2.5 litres
 * of a solution or 0.5 kg of a material are real received quantities, and the
 * backend accepts them. This is deliberately NOT a global change to step=1.
 */
export function quantityInputAttrs(trackingType: PurchaseLineTrackingType): { min: number; step: number } {
  return trackingType === 'SERIALIZED' ? { min: 1, step: 1 } : { min: 0.01, step: 0.01 };
}

/**
 * Everything that must hold before a draft is posted. Returns the FIRST
 * violation, or null when the form is submittable.
 *
 * Order matters and is deliberate: header fields first (a missing supplier is
 * the cheapest thing to fix), then per-line completeness, then the
 * cross-line duplicate rules — so an operator is never told about a duplicate
 * lot on a line whose quantity is not valid yet.
 */
export function validatePurchaseInvoiceDraft(input: {
  supplierId: string;
  invoiceNo: string;
  lines: PurchaseLineFacts[];
}): PurchaseLineViolation | null {
  const { supplierId, invoiceNo, lines } = input;

  if (!supplierId) {
    return { key: 'inventory:purchaseInvoices.errors.supplierRequired', field: 'supplier', lineIndex: null };
  }
  if (!invoiceNo.trim()) {
    return { key: 'inventory:purchaseInvoices.errors.invoiceNoRequired', field: 'invoiceNo', lineIndex: null };
  }

  // Indexed pairs, so every refusal below can name the row AS THE OPERATOR
  // SEES IT rather than its position in the filtered subset.
  const started = lines
    .map((line, lineIndex) => ({ line, lineIndex }))
    .filter(({ line }) => isStartedLine(line));

  if (started.length === 0) {
    return { key: 'inventory:purchaseInvoices.errors.lineRequired', field: 'lineItem', lineIndex: 0 };
  }

  // A row the operator TOUCHED but left without an item is refused rather
  // than dropped. Silently discarding a half-filled line is how an invoice
  // ends up missing a product nobody notices until the stock does not
  // arrive. An UNTOUCHED spare row (still at its defaults) is ignored — that
  // is what "+ Satır Ekle" then changing your mind should do.
  const touchedButItemless = lines.findIndex(
    (line) => !isStartedLine(line) && (line.quantity.trim() !== DEFAULT_LINE_QUANTITY || line.unitPrice.trim() !== ''),
  );
  if (touchedButItemless >= 0) {
    return {
      key: 'inventory:purchaseInvoices.errors.incompleteLine',
      field: 'lineItem',
      lineIndex: touchedButItemless,
    };
  }

  for (const { line, lineIndex } of started) {
    const quantity = parseLineNumber(line.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return {
        key: 'inventory:purchaseInvoices.errors.lineQuantity',
        values: { item: line.itemName },
        field: 'lineQuantity',
        lineIndex,
      };
    }
    const price = parseLineNumber(line.unitPrice);
    if (!Number.isFinite(price) || price < 0) {
      return {
        key: 'inventory:purchaseInvoices.errors.linePrice',
        values: { item: line.itemName },
        field: 'lineUnitPrice',
        lineIndex,
      };
    }
    if (line.trackingType === 'LOT' && !line.batchLotNo.trim()) {
      return { key: 'inventory:purchaseInvoices.errors.lotNoRequired', field: 'lineLotNo', lineIndex };
    }
    // EPIC-05-INV-PROC-CONSISTENCY-001 (controller review, finding #7/C2) —
    // both fields are optional, but if BOTH are filled a manufacture date
    // after the expiry it carries is invalid package data, not merely an
    // unusual one: refuse it before it becomes a traceability record.
    if (
      line.trackingType === 'LOT' &&
      line.manufactureDate.trim() &&
      line.expiryDate.trim() &&
      line.manufactureDate.trim() > line.expiryDate.trim()
    ) {
      return {
        key: 'inventory:purchaseInvoices.errors.manufactureAfterExpiry',
        values: { item: line.itemName },
        field: 'lineExpiryDate',
        lineIndex,
      };
    }
    // A fractional SERIALIZED quantity points at the QUANTITY box, not at the
    // serial slots: the slots do not exist yet precisely because the count is
    // not a whole number, so telling the operator to fix a serial would send
    // them to a control that is not on screen.
    if (line.trackingType === 'SERIALIZED' && !Number.isInteger(quantity)) {
      return {
        key: 'inventory:purchaseInvoices.errors.serializedWholeUnits',
        values: { item: line.itemName },
        field: 'lineQuantity',
        lineIndex,
      };
    }
  }

  // ── Duplicates, refused only where they would be ambiguous ────────────
  const quantityItems = new Set<string>();
  const lotKeys = new Set<string>();
  const serials = new Set<string>();

  for (const { line, lineIndex } of started) {
    if (line.trackingType === 'QUANTITY') {
      if (quantityItems.has(line.inventoryItemId)) {
        return {
          key: 'inventory:purchaseInvoices.errors.duplicateItem',
          values: { item: line.itemName },
          field: 'lineItem',
          lineIndex,
        };
      }
      quantityItems.add(line.inventoryItemId);
    }

    if (line.trackingType === 'LOT') {
      const lot = line.batchLotNo.trim();
      const key = `${line.inventoryItemId}::${lot}`;
      if (lotKeys.has(key)) {
        return {
          key: 'inventory:purchaseInvoices.errors.duplicateLot',
          values: { item: line.itemName, lot },
          field: 'lineLotNo',
          lineIndex,
        };
      }
      lotKeys.add(key);
    }

    for (let serialIndex = 0; serialIndex < line.serialNumbers.length; serialIndex += 1) {
      const serial = line.serialNumbers[serialIndex].trim();
      // An EMPTY slot is an explicit "this unit has no manufacturer serial"
      // (EPIC-05-TRACE-UNIT-001), which the backend answers with a
      // NoraStock-issued identity. Any number of them may coexist, so an
      // empty slot is never a duplicate.
      if (!serial) continue;
      const key = `${line.inventoryItemId}::${serial}`;
      if (serials.has(key)) {
        return {
          key: 'inventory:purchaseInvoices.errors.serialDuplicate',
          values: { serial },
          field: 'lineSerial',
          lineIndex,
          serialIndex,
        };
      }
      serials.add(key);
    }
  }

  return null;
}

/** The quantity a fresh, untouched line starts at. */
export const DEFAULT_LINE_QUANTITY = '1';
