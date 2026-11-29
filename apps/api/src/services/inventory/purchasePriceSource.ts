// Ported from NoraMedi server/src/services/inventory/purchasePriceSource.ts @35fe2b53 — clinicId→siteId.
/**
 * purchasePriceSource.ts — EPIC-05-UX-CONV-002. "When the operator picks an
 * inventory item on a purchase invoice line, what unit price do we suggest?"
 *
 * ── THE ONE DECISION THIS MODULE EXISTS TO MAKE, AND WHY ─────────────────
 * The task brief offered a priority chain whose first rung was "an explicit
 * default / standard PURCHASE price stored on the item, IF such a field
 * truly exists and has the correct semantics".
 *
 * It does not. `InventoryItem.unitCost` is the only money column on the
 * item, and it is emphatically NOT a purchase price:
 *
 *   1. It is a WEIGHTED-AVERAGE ACQUISITION COST, recomputed on every
 *      invoice approval by `purchasing.ts`:
 *        weightedAverageCost({ qty: currentStock, unitCost: item.unitCost },
 *                            { qty: received,     unitCost: received price })
 *      So it is a blend of history, not the price of the next purchase.
 *   2. It is stored PER CONSUMPTION/BASE UNIT, while an invoice line's
 *      `unitPrice` is entered in whatever unit the LINE uses — typically the
 *      purchase unit (a price per Koli, not per Adet). `purchasing.ts`'s own
 *      `computeUnitCostPerBaseUnit()` divides by `conversionFactor` precisely
 *      because the two are different quantities.
 *
 * Prefilling a line's "Birim Alış Fiyatı" from `item.unitCost` would
 * therefore have written a per-adet blended average into a per-koli price
 * field. On an item with a conversion factor of 100 that is a 100× error in
 * a number that flows straight into supplier payable, weighted-average cost
 * and every downstream profitability figure. That is exactly the class of
 * silent financial corruption the brief's own §7 warns about, so rung 1 is
 * DELIBERATELY UNUSED — not because the field is missing, but because the
 * field that exists means something else.
 *
 * ── WHAT IS USED INSTEAD ────────────────────────────────────────────────
 * Rung 2: the most recent APPROVED purchase-invoice line for that item.
 * `PurchaseInvoiceItem.unitPrice` is purchase-price truth by construction —
 * it is the number a human typed off a real supplier invoice — and it
 * carries its own `unitId`, so the unit ambiguity above is answerable rather
 * than assumed.
 *
 *   - APPROVED only. A `draft` line is an unverified intention and a
 *     `cancelled` one was repudiated; neither is evidence of what this
 *     site pays. A site that never approves invoices therefore gets no
 *     suggestion, which is the correct answer, not a gap.
 *   - The `unitId` is RETURNED, never assumed. The caller fills the field
 *     only when the line's own unit matches; a price per Koli is never
 *     converted into a price per Adet here. Conversion is arithmetically
 *     possible (divide by conversionFactor) and is still refused: it would
 *     present a derived number as an observed one.
 *   - Rung 3 (nothing found) leaves the field EMPTY. It is never zero-filled:
 *     a zero unit price is a real, meaningful value (a free sample, a
 *     warranty replacement) and must stay something the operator typed.
 *
 * ── TENANCY ─────────────────────────────────────────────────────────────
 * `siteId` is supplied by the caller from `inventoryContext(req)` — the
 * permission-resolved site, never a client-supplied value — and is pinned
 * on BOTH the line and its parent invoice. A price is the kind of commercial
 * fact a competitor site would want, so the join is scoped at both levels
 * rather than trusting the FK chain.
 */

import prisma from '../../db.js';

/** Where a suggested price came from. One value today; a union so a future rung is additive. */
export type PurchasePriceSource = 'APPROVED_PURCHASE_INVOICE';

export type LastPurchasePrice = {
  inventoryItemId: string;
  unitPrice: number;
  /**
   * The unit the price was ENTERED in. `null` for a legacy item with no
   * configured purchase/consumption unit. The caller must compare this with
   * the unit its own line will use before adopting the number.
   */
  unitId: string | null;
  currency: string;
  invoiceId: string;
  invoiceNo: string;
  invoiceDate: string;
  source: PurchasePriceSource;
};

/**
 * Upper bound on how many items one lookup may ask about. The purchase form
 * asks per selected line, so this only ever matters for the
 * recommendation-to-draft prefill; 50 is far above any real receipt.
 */
export const MAX_PRICE_LOOKUP_ITEMS = 50;

/**
 * Most recent approved purchase price for each of `inventoryItemIds`.
 *
 * Returns one entry per item that HAS such a price; an item with none is
 * simply absent from the result (never present with a zero).
 *
 * Ordering is `invoiceDate desc, createdAt desc`: the invoice's own date is
 * the commercial fact, and `createdAt` breaks the tie for two invoices dated
 * the same day deterministically.
 */
export async function findLastApprovedPurchasePrices(params: {
  siteId: string;
  inventoryItemIds: string[];
}): Promise<LastPurchasePrice[]> {
  const ids = [...new Set(params.inventoryItemIds.filter((id) => typeof id === 'string' && id.length > 0))]
    .slice(0, MAX_PRICE_LOOKUP_ITEMS);
  if (ids.length === 0) return [];

  // ONE `take: 1` lookup PER ITEM, run in small concurrent batches.
  //
  // A single `findMany({ where: { inventoryItemId: { in: ids } }, take: N })`
  // over all items at once was tried first and is WRONG: with a shared row
  // budget, one item with a long purchase history fills the window and the
  // items behind it come back as "no price on record" — a silent, invisible
  // false negative in a financial field. Each item therefore gets its own
  // bounded, index-backed query (`@@index([siteId, inventoryItemId])`),
  // and the request as a whole is bounded by MAX_PRICE_LOOKUP_ITEMS.
  // Concurrency is capped so a 50-item prefill cannot claim the whole
  // connection pool.
  const results: LastPurchasePrice[] = [];
  for (let i = 0; i < ids.length; i += PRICE_LOOKUP_CONCURRENCY) {
    const batch = ids.slice(i, i + PRICE_LOOKUP_CONCURRENCY);
    const found = await Promise.all(
      batch.map((inventoryItemId) =>
        prisma.purchaseInvoiceItem.findFirst({
          where: {
            siteId: params.siteId,
            inventoryItemId,
            invoice: { siteId: params.siteId, status: 'approved' },
          },
          select: {
            inventoryItemId: true,
            unitPrice: true,
            unitId: true,
            invoice: { select: { id: true, invoiceNo: true, invoiceDate: true, currency: true } },
          },
          orderBy: [{ invoice: { invoiceDate: 'desc' } }, { createdAt: 'desc' }],
        }),
      ),
    );
    for (const line of found) {
      if (!line) continue;
      results.push({
        inventoryItemId: line.inventoryItemId,
        unitPrice: line.unitPrice,
        unitId: line.unitId,
        currency: line.invoice.currency,
        invoiceId: line.invoice.id,
        invoiceNo: line.invoice.invoiceNo,
        invoiceDate: line.invoice.invoiceDate.toISOString(),
        source: 'APPROVED_PURCHASE_INVOICE',
      });
    }
  }

  return results;
}

/** Concurrent per-item price lookups in flight at once. */
const PRICE_LOOKUP_CONCURRENCY = 8;
