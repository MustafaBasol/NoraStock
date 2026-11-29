// Ported from NoraMedi server/src/routes/inventoryPurchaseSuggestions.ts @35fe2b53 — clinicId→siteId, requireInventoryProPermission (inventory.pro feature gate).
/**
 * inventoryPurchaseSuggestions.ts — EPIC-05-OPS-001.
 *
 * ONE read endpoint, `GET /api/inventory/purchase-suggestions`: the drill-down
 * behind the Pro dashboard's "critical stock" KPI/action-center card, enriched
 * with a deterministic replenishment suggestion, the last approved purchase
 * (supplier + price) and the US-05.4 lot/serial requirements the resulting
 * draft will have to satisfy.
 *
 * WHAT IT IS NOT
 * --------------
 * It places NO order, creates NO invoice, and writes NOTHING. It is a pure
 * read that hands the operator the numbers and a link into the EXISTING draft
 * purchasing flow (POST /api/purchase-invoices, routes/purchaseInvoices.ts).
 * There is deliberately no supplier-facing integration anywhere in this file:
 * "otomatik sipariş verilmez" is an acceptance criterion, and the way to keep
 * it true is to have no code that could ever place one.
 *
 * SECURITY
 * --------
 *   - Tenant, module entitlement and role are all decided by the ONE existing
 *     gate, requireInventoryProPermission() (middleware/inventoryAuth.ts), which
 *     runs tenancy resolution -> feature entitlement (inventory.pro)
 *     -> role permission, in that order. No second isolation mechanism, and a
 *     client-supplied siteId can never widen the scope.
 *   - The route permission is `inventory.purchase.manage` — procurement, not
 *     mere stock reading. WAREHOUSE_STAFF, PRACTITIONER, FRONT_DESK, FINANCE and
 *     ASSISTANT do not hold it and are refused with
 *     `INVENTORY_PERMISSION_DENIED`.
 *   - Financial and supplier fields are gated AGAIN per field, on
 *     `inventory.cost.read` and `inventory.supplier.manage` respectively, and
 *     are returned as `null` rather than merely hidden client-side — the same
 *     shape routes/inventoryDashboard.ts already uses. The queries behind them
 *     do not even run for a caller who lacks the permission.
 *   - Every query is filtered on the verified `siteId`. The last-purchase
 *     lookup filters BOTH the line and its parent invoice on it, so a line
 *     that somehow pointed at another site's invoice still could not surface
 *     that site's supplier or price.
 *
 * The suggestion arithmetic itself lives in the pure, Prisma-free
 * services/inventory/purchaseSuggestion.ts; this file is a thin adapter.
 */

import express, { Response } from 'express';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { safeErrorFields } from '../utils/safeError.js';
import {
  isCriticalStock,
  classifySeverity,
  computeSuggestedQuantity,
  suggestedPurchaseUnitQuantity,
  purchaseLineRequirements,
} from '../services/inventory/purchaseSuggestion.js';

const router = express.Router();

/**
 * How many active, minimum-bearing items are pulled before the critical
 * predicate is applied in-process. The predicate compares two columns
 * (`currentStock <= minimumStock`), which is evaluated by the shared pure
 * isCriticalStock() so the list can never drift from the number the dashboard
 * card shows. A site with more active items than this reports
 * `scanTruncated: true` rather than silently showing a short list.
 */
const ITEM_SCAN_LIMIT = 5000;

/** Rows returned to the client. Ordered by severity, so the cap bites last. */
const SUGGESTION_LIST_LIMIT = 200;

const SEVERITY_ORDER: Record<string, number> = {
  OUT_OF_STOCK: 0,
  BELOW_MINIMUM: 1,
  AT_MINIMUM: 2,
};

// ── GET /api/inventory/purchase-suggestions ──────────────────────────────────
router.get(
  '/inventory/purchase-suggestions',
  requireInventoryProPermission('inventory.purchase.manage'),
  async (req: AuthRequest, res: Response) => {
    const { siteId, permissions } = inventoryContext(req);
    const canCost = permissions.has('inventory.cost.read');
    const canSupplier = permissions.has('inventory.supplier.manage');

    try {
      const scanned = await prisma.inventoryItem.findMany({
        where: { siteId, isActive: true, minimumStock: { gt: 0 } },
        select: {
          id: true,
          name: true,
          category: true,
          unit: true,
          trackingType: true,
          currentStock: true,
          minimumStock: true,
          conversionFactor: true,
          purchaseUnitId: true,
          purchaseUnit: { select: { id: true, name: true, abbreviation: true } },
          consumptionUnit: { select: { id: true, name: true, abbreviation: true } },
        },
        orderBy: { name: 'asc' },
        take: ITEM_SCAN_LIMIT,
      });

      const critical = scanned.filter((item) =>
        isCriticalStock({ currentStock: item.currentStock, minimumStock: item.minimumStock }),
      );

      critical.sort((a, b) => {
        const sa = SEVERITY_ORDER[classifySeverity({ currentStock: a.currentStock, minimumStock: a.minimumStock })];
        const sb = SEVERITY_ORDER[classifySeverity({ currentStock: b.currentStock, minimumStock: b.minimumStock })];
        if (sa !== sb) return sa - sb;
        return a.name.localeCompare(b.name);
      });

      const visible = critical.slice(0, SUGGESTION_LIST_LIMIT);
      const itemIds = visible.map((i) => i.id);

      // Last approved purchase per item.
      //
      // "Last" = the most recently RECORDED line (PurchaseInvoiceItem.createdAt)
      // on an APPROVED invoice — deliberately the line's own creation time
      // rather than the invoice's back-dated invoiceDate, so a correction
      // entered today wins over an older document typed in later.
      //
      // Draft and cancelled invoices are excluded: a draft is a proposal, not
      // a price the site ever paid, and treating one as history would let an
      // unapproved number drive the next suggestion.
      //
      // PurchaseInvoiceItem.unitPrice is per `unitId` — which MAY be the
      // purchase unit (koli), not the base unit. It is therefore returned
      // together with that unit and never normalized or multiplied by
      // suggestedQty here: a confidently-wrong total is worse than no total.
      const lastPurchaseRows =
        itemIds.length > 0 && (canCost || canSupplier)
          ? await prisma.purchaseInvoiceItem.findMany({
              where: {
                siteId,
                inventoryItemId: { in: itemIds },
                invoice: { siteId, status: 'approved' },
              },
              distinct: ['inventoryItemId'],
              orderBy: { createdAt: 'desc' },
              select: {
                inventoryItemId: true,
                unitPrice: true,
                quantity: true,
                createdAt: true,
                unit: { select: { id: true, name: true, abbreviation: true } },
                invoice: {
                  select: {
                    id: true,
                    invoiceNo: true,
                    invoiceDate: true,
                    currency: true,
                    supplier: { select: { id: true, name: true } },
                  },
                },
              },
            })
          : [];

      const lastPurchaseByItem = new Map(lastPurchaseRows.map((row) => [row.inventoryItemId, row]));

      const items = visible.map((item) => {
        const levels = { currentStock: item.currentStock, minimumStock: item.minimumStock };
        const suggestion = computeSuggestedQuantity(levels);
        const last = lastPurchaseByItem.get(item.id);
        const requirements = purchaseLineRequirements(item.trackingType);

        return {
          itemId: item.id,
          name: item.name,
          category: item.category,
          trackingType: item.trackingType,
          severity: classifySeverity(levels),

          currentStock: item.currentStock,
          minimumStock: item.minimumStock,
          baseUnit: item.consumptionUnit
            ? { id: item.consumptionUnit.id, name: item.consumptionUnit.name, abbreviation: item.consumptionUnit.abbreviation }
            : null,
          legacyUnitLabel: item.unit,

          targetStock: suggestion.targetStock,
          targetStockSource: suggestion.targetStockSource,
          suggestedQty: suggestion.suggestedQty,
          purchaseRequired: suggestion.purchaseRequired,
          suggestionBasis: suggestion.basis,
          manualEntryReason: suggestion.manualEntryReason,

          purchaseUnit: item.purchaseUnit
            ? { id: item.purchaseUnit.id, name: item.purchaseUnit.name, abbreviation: item.purchaseUnit.abbreviation }
            : null,
          conversionFactor: item.conversionFactor,
          suggestedPurchaseUnitQty: suggestedPurchaseUnitQuantity(suggestion.suggestedQty, item.conversionFactor),

          requiresLotNoOnPurchase: requirements.requiresLotNo,
          requiresSerialNoOnPurchase: requirements.requiresSerialNo,

          lastPurchase: last
            ? {
                // Supplier identity and price are independently gated. A role
                // holding only one of them sees only that half.
                supplierId: canSupplier ? last.invoice.supplier.id : null,
                supplierName: canSupplier ? last.invoice.supplier.name : null,
                invoiceId: canSupplier ? last.invoice.id : null,
                invoiceNo: canSupplier ? last.invoice.invoiceNo : null,
                invoiceDate: last.invoice.invoiceDate.toISOString(),
                unitPrice: canCost ? last.unitPrice : null,
                currency: canCost ? last.invoice.currency : null,
                unit: last.unit
                  ? { id: last.unit.id, name: last.unit.name, abbreviation: last.unit.abbreviation }
                  : null,
              }
            : null,
        };
      });

      res.json({
        items,
        criticalStockItemCount: critical.length,
        returnedCount: items.length,
        truncated: critical.length > items.length,
        scanTruncated: scanned.length === ITEM_SCAN_LIMIT,
        // Explicit, machine-readable statement of the two things this endpoint
        // guarantees it does NOT do. Asserted by the test suite so neither can
        // be quietly dropped from the contract.
        automaticOrderingEnabled: false,
        draftPurchaseFlow: 'POST /api/purchase-invoices',
        generatedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('[inventoryPurchaseSuggestions] failed to compute suggestions:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to compute purchase suggestions' });
    }
  },
);

export default router;
