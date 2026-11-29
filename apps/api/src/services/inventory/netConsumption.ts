/**
 * netConsumption.ts — THE one definition of "net consumption" for NoraStock reporting.
 *
 * PRODUCT DECISION (decisions.md row 20): cancelled or fully reversed consumption must not inflate
 * net consumption reporting or ABC calculations. Every consumer (consumption cost report + exports,
 * ABC classification, dashboard KPIs/trend/top items, risk analytics' last-consumption date)
 * goes through this module, so they cannot disagree.
 *
 * ── LINKAGE RULE ─────────────────────────────────────────────────────────
 * The ledger is append-only. A reversal is a compensating row of `type = 'in'` whose explicit,
 * FK-backed column `reversesTransactionId` points at the original `type = 'out'` row (same site and
 * item — enforced by DB triggers ns_same_site_tx / ns_assert_reversal_target). The original is never
 * edited. Several (partial) reversals may point at one original. consumption/reversal.ts is the only
 * writer today (full reversal, exactly once); partial reversals need no schema change.
 *
 * All quantities here are BASE-unit quantities (consumptionClassification.ts: COALESCE(quantityInBaseUnit, quantity)).
 *
 * ── NET FORMULA (per original row) ───────────────────────────────────────
 *   reversed = min(original.quantity, SUM(reversal.quantity))   — capped, never negative net
 *   net      = original.quantity - reversed                    — 0 for a full reversal
 *   netCost  = net * original.unitCost                         — the ORIGINAL's snapshot cost
 *              (null when the original is unpriced: stays "unpriced", never guessed)
 *
 * ── PERIOD SEMANTICS ─────────────────────────────────────────────────────
 * A reversal is netted against the ORIGINAL's period (the original's `createdAt`), not the period
 * the reversal was recorded in. A reversal made in March of a January consumption therefore
 * corrects January: historical periods are restated, a later period never shows negative
 * consumption, and a window that contains the original always shows the same net regardless of
 * when the reversal happened (as of query time). Reversal rows themselves (`type = 'in'`) are never
 * counted as consumption. Reversals of other items/sites never match (same-site/same-item key).
 */
import { Prisma } from '@prisma/client';
import prisma from '../../db.js';
import { baseQuantity, baseQuantitySql } from './consumptionClassification.js';

const EPS = 1e-9;

import { SCALE, mulRound, subRound, sumExact } from '../../lib/decimalMath.js';

export type NetConsumptionInput = { quantity: number; unitCost: number | null };
export type NetConsumption = {
  grossQuantity: number;
  reversedQuantity: number;
  netQuantity: number;
  /** netQuantity * unitCost; null when the original carries no cost snapshot. */
  netCost: number | null;
};

/** Pure: net of ONE original given the quantities of every reversal pointing at it. */
export function computeNetConsumption(original: NetConsumptionInput, reversalQuantities: readonly number[]): NetConsumption {
  const gross = original.quantity;
  const sum = sumExact(reversalQuantities.filter((q) => Number.isFinite(q) && q > 0), SCALE.quantity);
  const reversed = Math.min(gross, sum);
  let net = subRound(gross, reversed, SCALE.quantity);
  if (net < EPS) net = 0;
  return {
    grossQuantity: gross,
    reversedQuantity: subRound(gross, net, SCALE.quantity),
    netQuantity: net,
    netCost: original.unitCost === null ? null : mulRound(net, original.unitCost, SCALE.unitPrice),
  };
}

/**
 * Pure: aggregate originals into a keyed breakdown (e.g. per item / per month) —
 * the reference implementation the SQL fragments below must agree with.
 */
export function aggregateNet<T extends NetConsumptionInput & { id: string }>(
  originals: readonly T[],
  reversals: readonly { reversesTransactionId: string; quantity: number }[],
  keyOf: (o: T) => string,
): Map<string, { gross: number; reversed: number; net: number; netCost: number; unpricedNetQuantity: number; lines: number }> {
  const byOriginal = new Map<string, number[]>();
  for (const r of reversals) byOriginal.set(r.reversesTransactionId, [...(byOriginal.get(r.reversesTransactionId) ?? []), r.quantity]);
  const out = new Map<string, { gross: number; reversed: number; net: number; netCost: number; unpricedNetQuantity: number; lines: number }>();
  for (const o of originals) {
    const n = computeNetConsumption(o, byOriginal.get(o.id) ?? []);
    const k = keyOf(o);
    const cur = out.get(k) ?? { gross: 0, reversed: 0, net: 0, netCost: 0, unpricedNetQuantity: 0, lines: 0 };
    cur.gross = sumExact([cur.gross, n.grossQuantity], SCALE.quantity);
    cur.reversed = sumExact([cur.reversed, n.reversedQuantity], SCALE.quantity);
    cur.net = sumExact([cur.net, n.netQuantity], SCALE.quantity);
    if (n.netCost === null) cur.unpricedNetQuantity = sumExact([cur.unpricedNetQuantity, n.netQuantity], SCALE.quantity);
    else cur.netCost = sumExact([cur.netCost, n.netCost], SCALE.unitPrice);
    if (n.netQuantity > 0) cur.lines += 1;
    out.set(k, cur);
  }
  return out;
}

/** Prisma-side: total reversed quantity per original id (only `in` rows that explicitly reverse it). Site-scoped. */
export async function fetchReversedQuantities(siteId: string, originalIds: readonly string[]): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  if (originalIds.length === 0) return result;
  const rows = await prisma.inventoryTransaction.findMany({
    where: { siteId, type: 'in', reversesTransactionId: { in: [...originalIds] } },
    select: { reversesTransactionId: true, quantity: true, quantityInBaseUnit: true },
  });
  for (const r of rows) {
    if (!r.reversesTransactionId) continue;
    const list = result.get(r.reversesTransactionId) ?? [];
    list.push(baseQuantity(r)); // BASE units, like the original (consumptionClassification.ts)
    result.set(r.reversesTransactionId, list);
  }
  return result;
}

/**
 * SQL: reversed quantity of the original row aliased `alias` (default `t`), capped at its quantity.
 * Correlated subquery on the (siteId, reversesTransactionId) index.
 */
export function reversedQuantitySql(alias = 't'): Prisma.Sql {
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`LEAST(${baseQuantitySql(alias)}, COALESCE((
    SELECT SUM(${baseQuantitySql('rev')}) FROM "InventoryTransaction" rev
    WHERE rev."siteId" = ${a}."siteId" AND rev."type" = 'in' AND rev."reversesTransactionId" = ${a}."id"
  ), 0))`;
}

/** SQL: net quantity (>= 0) of the original row aliased `alias`. */
export function netQuantitySql(alias = 't'): Prisma.Sql {
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`GREATEST(${baseQuantitySql(alias)} - ${reversedQuantitySql(alias)}, 0)`;
}

/** SQL predicate: the original still has net consumption left (i.e. is not fully reversed). */
export function notFullyReversedSql(alias = 't'): Prisma.Sql {
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`${baseQuantitySql(alias)} - ${reversedQuantitySql(alias)} > ${EPS}`;
}
