// Ported from NoraMedi server/src/services/inventory/recipeTrackedItems.ts @35fe2b53 — clinicId → siteId..
/**
 * recipeTrackedItems.ts — UIG-003, SAVE-time half of the tracked-recipe guard.
 *
 * A treatment recipe line (AppointmentTypeMaterial / TreatmentPackageMaterial)
 * that is NOT optional is consumed automatically when the treatment completes
 * (services/treatmentStockDeduction.ts), and that path can only consume
 * QUANTITY items (see trackingType.ts#supportsRecipeAutoConsumption). This
 * refuses to SAVE such a line for a LOT/SERIALIZED item, so the operator learns
 * at recipe-authoring time instead of at the chair when completion is refused.
 *
 * Optional lines (`isOptional: true`) are never auto-deducted — they exist for
 * cost/reporting only — so a tracked item is allowed there.
 *
 * This is a usability guard, not the safety net: the item's tracking type can
 * still change after the recipe is saved, and recipes saved before this guard
 * existed may already name tracked items. The DEDUCTION path re-checks and
 * fails closed regardless.
 */

import prisma from '../../db.js';
import { supportsRecipeAutoConsumption } from './trackingType.js';

export const RECIPE_TRACKED_ITEM_UNSUPPORTED = 'RECIPE_TRACKED_ITEM_UNSUPPORTED';

export type RecipeTrackedItemRefusal = {
  error: string;
  code: typeof RECIPE_TRACKED_ITEM_UNSUPPORTED;
  trackedItems: { inventoryItemId: string; name: string; trackingType: string }[];
};

/**
 * Returns the refusal body for the 400 response, or null when every
 * auto-consumed line names a QUANTITY item. Lookup is site-scoped; an id
 * that is not found in this site is NOT reported here — the callers'
 * existing "invalid or inactive item" validation owns that answer.
 */
export async function findRecipeTrackedItemRefusal(
  siteId: string,
  materials: readonly { inventoryItemId: string; isOptional?: boolean }[],
): Promise<RecipeTrackedItemRefusal | null> {
  const consumedIds = Array.from(
    new Set(materials.filter(material => material.isOptional !== true).map(material => material.inventoryItemId)),
  );
  if (consumedIds.length === 0) return null;

  const items = await prisma.inventoryItem.findMany({
    where: { id: { in: consumedIds }, siteId },
    select: { id: true, name: true, trackingType: true },
  });
  const trackedItems = items
    .filter(item => !supportsRecipeAutoConsumption(item.trackingType))
    .map(item => ({ inventoryItemId: item.id, name: item.name, trackingType: item.trackingType }));
  if (trackedItems.length === 0) return null;

  const detail = trackedItems.map(item => `${item.name} (${item.trackingType})`).join(', ');
  return {
    error:
      `Recete LOT/SERI takipli stok kalemini otomatik tuketemez: ${detail}. ` +
      'Bu kalemi zorunlu receteye eklemeyin; istege bagli olarak isaretleyin veya lot/seri bazli tuketim yoluyla kaydedin.',
    code: RECIPE_TRACKED_ITEM_UNSUPPORTED,
    trackedItems,
  };
}
