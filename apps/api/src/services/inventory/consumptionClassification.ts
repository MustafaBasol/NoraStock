/**
 * consumptionClassification.ts — THE one definition of "what counts as consumption" (accounting review 2026-11, H1/H2).
 *
 * Every consumer — the consumption cost report and its exports, ABC classification, risk analytics' last-consumption
 * date, the dashboard KPIs/trend/top items and netConsumption.ts — goes through the predicates and quantity expression
 * exported here, so they cannot disagree (dashboard == report for the same period).
 *
 * ── WHAT IS CONSUMPTION ──────────────────────────────────────────────────
 * An `out` InventoryTransaction row is clinical/treatment consumption when ANY of:
 *   1. NATIVE consumption reason: treatment_use | usage | external_consumption (custody consume, manual usage, the
 *      integration default) | reservation_committed (written by consumption/reservations.ts when a reservation is
 *      committed) | kit_consumption (native consumption-kit default).
 *   2. KIT consumption: `kitId IS NOT NULL` (a kit was expanded by consumeStock; the free `reason` of the native kit
 *      endpoint must not hide it).
 *   3. INTEGRATION-authored consumption: `externalSource IS NOT NULL` (only the integration API / an integration session
 *      writes it — native callers can never set it, custodyService strips it) AND the free `reason` (contract: max 60
 *      chars) is NOT one of NON_CONSUMPTION_REASONS. An unknown integration reason is therefore CONSUMPTION: the
 *      integration `/consume` and `/reservations/:id/commit` endpoints exist to record consumption, and a product-specific
 *      label such as 'treatment_done' must not silently drop cost out of every report. The contract keeps `reason` a free
 *      string (additive compatible; constraining it to an enum would break existing integrators without a benefit).
 *
 * NOT consumption (never counted, whatever the source): wastage / loss / damage / expiry write-offs (reported
 * separately by custody analytics), purchase-invoice cancellation outs, stock assignment, inventory-count corrections,
 * manual outs with any reason outside the native set, and every `in` row (including reversals — those are netted
 * against their original by netConsumption.ts).
 *
 * ── QUANTITY ─────────────────────────────────────────────────────────────
 * `InventoryTransaction.quantity` is the ENTERED quantity (possibly in the item's purchase unit);
 * `quantityInBaseUnit` is the movement in the item's base (consumption) unit and is what moved `currentStock`.
 * `unitCost` is a cost per BASE unit, so consumption cost = baseQuantity × unitCost. Every aggregation uses
 * COALESCE(quantityInBaseUnit, quantity) (legacy rows without a base quantity were base-unit entries).
 */
import { Prisma } from '@prisma/client';

/** The original clinical reasons (custody consume, manual usage, the integration default). */
export const CLINICAL_CONSUMPTION_REASONS = ['treatment_use', 'usage', 'external_consumption'] as const;

/** Native (non-integration) `out` reasons that are consumption: the clinical ones + committed reservations + kit consumption. */
export const NATIVE_CONSUMPTION_REASONS = [...CLINICAL_CONSUMPTION_REASONS, 'reservation_committed', 'kit_consumption'] as const;

/**
 * Reasons that are never consumption, even on an integration-authored row. Wastage/loss are reported separately;
 * the rest are bookkeeping movements that must not be attributed to a consuming subject.
 */
export const NON_CONSUMPTION_REASONS = [
  'wastage',
  'waste',
  'loss',
  'lost',
  'damaged',
  'damage',
  'expired',
  'expiry',
  'write_off',
  'purchase_invoice_cancellation',
  'stock_assignment',
  'inventory_count',
  'correction',
  'adjustment',
  'return_to_supplier',
  'external_reversal',
] as const;

/** Prisma `where` fragment: `out` rows that are consumption. Spread into a findMany/groupBy `where` (it owns `type` and `OR`). */
export function consumptionWhere(): Prisma.InventoryTransactionWhereInput {
  return {
    type: 'out',
    OR: [
      { reason: { in: [...NATIVE_CONSUMPTION_REASONS] } },
      { kitId: { not: null } },
      {
        externalSource: { not: null },
        OR: [{ reason: null }, { reason: { notIn: [...NON_CONSUMPTION_REASONS] } }],
      },
    ],
  };
}

/** SQL predicate for the transaction aliased `alias` (default `t`): the same classification as `consumptionWhere`. */
export function consumptionPredicateSql(alias = 't'): Prisma.Sql {
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`(${a}."type" = 'out' AND (
    ${a}."reason" IN (${Prisma.join([...NATIVE_CONSUMPTION_REASONS])})
    OR ${a}."kitId" IS NOT NULL
    OR (${a}."externalSource" IS NOT NULL AND (${a}."reason" IS NULL OR ${a}."reason" NOT IN (${Prisma.join([...NON_CONSUMPTION_REASONS])})))
  ))`;
}

/** SQL: the movement quantity in BASE units for the row aliased `alias` (see header). */
export function baseQuantitySql(alias = 't'): Prisma.Sql {
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`COALESCE(${a}."quantityInBaseUnit", ${a}."quantity")`;
}

/** Pure twin of `baseQuantitySql` for rows already in memory. */
export function baseQuantity(row: { quantity: number; quantityInBaseUnit?: number | null }): number {
  return row.quantityInBaseUnit ?? row.quantity;
}

/** Pure twin of the predicate (used by unit tests / property checks to prove SQL and TS agree). */
export function isConsumptionRow(row: { type: string; reason: string | null; kitId?: string | null; externalSource?: string | null }): boolean {
  if (row.type !== 'out') return false;
  if (row.reason && (NATIVE_CONSUMPTION_REASONS as readonly string[]).includes(row.reason)) return true;
  if (row.kitId) return true;
  if (row.externalSource) return !row.reason || !(NON_CONSUMPTION_REASONS as readonly string[]).includes(row.reason);
  return false;
}
