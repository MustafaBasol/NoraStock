/**
 * KVKK free-text ownership (session API, `/api/v1`).
 *
 * POST /api/v1/inventory/free-text-ownership — which free-text fields of the given rows were WRITTEN (changed by an
 * UPDATE) in NoraStock after insert. NoraMedi's BFF must treat every returned (id, field) pair as NoraStock-owned and
 * never fill it from its retained pre-migration copy (the importer never carries free text). Ids of rows outside the
 * caller's resolved site, unknown ids and fields never written are simply absent (no existence oracle). The response
 * carries no text content.
 */
import { z } from 'zod';

export const FREE_TEXT_OWNERSHIP_PATH = '/inventory/free-text-ownership';
export const FREE_TEXT_OWNERSHIP_MAX_IDS = 500;
/** Row ids are UUIDs today; the bound only keeps the request small. */
export const FREE_TEXT_OWNERSHIP_MAX_ID_LENGTH = 200;

/** Free-text columns that are recorded, per table (DB trigger `ns_record_free_text_write`). Field names are the API/DB column names. */
export const FREE_TEXT_OWNERSHIP_FIELDS = {
  InventoryItem: ['notes'],
  InventoryBatch: ['notes'],
  Supplier: ['notes'],
  PurchaseInvoice: ['notes', 'documentKey', 'cancellationReason'],
  InventoryCountSession: ['notes', 'reconciliationReason'],
  InventoryCountLine: ['note'],
  SupplierTransaction: ['description'],
} as const;

export const FreeTextOwnershipRequest = z.object({
  ids: z
    .array(z.string().min(1).max(FREE_TEXT_OWNERSHIP_MAX_ID_LENGTH))
    .min(1)
    .max(FREE_TEXT_OWNERSHIP_MAX_IDS)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'ids must be unique' }),
  /** Optional site selector (same as every inventory route: query.siteId / body.siteId / x-site-id). */
  siteId: z.string().min(1).optional(),
});
export type FreeTextOwnershipRequest = z.infer<typeof FreeTextOwnershipRequest>;

export type FreeTextOwnershipResponse = {
  /** Every (row id, field) pair of the resolved site whose free text was written in NoraStock. Sorted by id, then field. */
  owned: Array<{ id: string; field: string }>;
};
