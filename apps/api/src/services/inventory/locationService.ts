// Ported from NoraMedi server/src/services/inventory/locationService.ts @35fe2b53 — clinicId→siteId.
/**
 * locationService.ts — EPIC-05-INV-WAREHOUSE-001 physical warehouse/location
 * foundation.
 *
 * This is an ADDITIONAL physical dimension over the existing logical custody
 * state machine (InventoryCustodyRecord.location: WAREHOUSE | STAFF |
 * PRACTITIONER | ...), never a replacement for it and never a second stock
 * ledger — InventoryItem.currentStock remains the sole canonical site-wide
 * accounting total. See schema.prisma's InventoryLocation model comment for
 * the full invariant this file enforces.
 *
 * DEFAULT-LOCATION INVARIANT: every site has AT MOST one row with
 * isDefault=true (a partial unique index on ("siteId") WHERE "isDefault" =
 * true — see this task's migration), and in steady state EXACTLY one, kept
 * true by ensureDefaultLocationInTx()'s self-healing create-on-first-need
 * (covers a site created after this task's one-time migration backfill,
 * without requiring every site-creation code path in the app to be found
 * and touched) and setDefaultLocation()'s transactional swap.
 *
 * RECEIVING-DESTINATION POLICY (contract §5): resolveReceivingLocationInTx()
 * is the ONE place that turns "what the caller asked for" into "the concrete
 * location a receipt is written against". It is called from inside the
 * caller's own transaction, immediately before
 * custodyService.ts#receiveIntoWarehouseInTx, so a request naming a
 * cross-site or inactive location fails the whole receipt atomically
 * rather than partially landing. Frontend filtering is NOT authorization —
 * this function re-validates every requested id against the resolved
 * siteId regardless of what the client already filtered.
 */

import { Prisma, type InventoryLocation } from '@prisma/client';
import prisma from '../../db.js';
import type { Tx as DbTx } from '../../db.js';

type TxClient = DbTx;

export type LocationServiceErrorCode =
  | 'LOCATION_NOT_FOUND'
  | 'LOCATION_INACTIVE'
  | 'LOCATION_NAME_REQUIRED'
  | 'LOCATION_NAME_DUPLICATE'
  | 'LOCATION_CANNOT_DEACTIVATE_DEFAULT'
  // EPIC-05-INV-WAREHOUSE-001 controller review round 1, blocker #4 — see
  // setDefaultLocation()'s own header for the exact race this guards.
  | 'LOCATION_DEFAULT_CONFLICT';

export class LocationServiceError extends Error {
  code: LocationServiceErrorCode;
  statusCode: number;
  constructor(code: LocationServiceErrorCode, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.name = 'LocationServiceError';
  }
}

/** Case/whitespace-insensitive identity for the per-site uniqueness constraint. */
function normalizeLocationName(name: string): string {
  return name.trim().toLowerCase();
}

const DEFAULT_LOCATION_NAME = 'Main Warehouse';

/**
 * Returns the site's default location, creating "Main Warehouse" for it
 * when none exists yet. Idempotent under concurrency: a P2002 from the
 * partial unique index means a racing caller already created it, so this
 * re-reads and returns that row rather than erroring.
 *
 * Every EXISTING site already got its default from this task's migration
 * backfill; this only fires for a site created afterward (or the
 * unexpected case of a site that reached zero locations some other way).
 */
async function ensureDefaultLocationInTx(tx: TxClient, siteId: string): Promise<InventoryLocation> {
  const existingDefault = await tx.inventoryLocation.findFirst({ where: { siteId, isDefault: true } });
  if (existingDefault) return existingDefault;

  try {
    return await tx.inventoryLocation.create({
      data: {
        siteId,
        name: DEFAULT_LOCATION_NAME,
        normalizedName: normalizeLocationName(DEFAULT_LOCATION_NAME),
        isActive: true,
        isDefault: true,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const raced = await tx.inventoryLocation.findFirst({ where: { siteId, isDefault: true } });
      if (raced) return raced;
    }
    throw err;
  }
}

/**
 * Listing also self-heals via ensureDefaultLocationInTx so a brand-new
 * site's Warehouses & Locations screen never shows an empty list with no
 * way to receive stock — "single-warehouse sites require no extra
 * operational setup" (contract §3.F).
 */
export async function listLocations(
  siteId: string,
  opts: { includeInactive?: boolean } = {},
): Promise<InventoryLocation[]> {
  return prisma.$transaction(async (tx) => {
    await ensureDefaultLocationInTx(tx, siteId);
    return tx.inventoryLocation.findMany({
      where: { siteId, ...(opts.includeInactive ? {} : { isActive: true }) },
      orderBy: [{ isDefault: 'desc' }, { isActive: 'desc' }, { name: 'asc' }],
    });
  });
}

export async function createLocation(siteId: string, rawName: string): Promise<InventoryLocation> {
  const name = rawName?.trim();
  if (!name) throw new LocationServiceError('LOCATION_NAME_REQUIRED', 'name is required');

  try {
    return await prisma.inventoryLocation.create({
      data: { siteId, name, normalizedName: normalizeLocationName(name), isActive: true, isDefault: false },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new LocationServiceError(
        'LOCATION_NAME_DUPLICATE',
        'A location with this name already exists in this site',
        409,
      );
    }
    throw err;
  }
}

export async function updateLocation(
  siteId: string,
  id: string,
  patch: { name?: string; isActive?: boolean },
): Promise<InventoryLocation> {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.inventoryLocation.findFirst({ where: { id, siteId } });
    if (!existing) throw new LocationServiceError('LOCATION_NOT_FOUND', 'Location not found in this site', 404);

    if (patch.isActive === false && existing.isDefault) {
      throw new LocationServiceError(
        'LOCATION_CANNOT_DEACTIVATE_DEFAULT',
        'The default location cannot be deactivated — set another location as default first',
        409,
      );
    }

    const data: Prisma.InventoryLocationUpdateInput = {};
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new LocationServiceError('LOCATION_NAME_REQUIRED', 'name cannot be empty');
      data.name = trimmed;
      data.normalizedName = normalizeLocationName(trimmed);
    }
    if (patch.isActive !== undefined) data.isActive = patch.isActive;

    try {
      return await tx.inventoryLocation.update({ where: { id }, data });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new LocationServiceError(
          'LOCATION_NAME_DUPLICATE',
          'A location with this name already exists in this site',
          409,
        );
      }
      throw err;
    }
  });
}

/**
 * Transactional default swap. Unsets whatever currently holds isDefault=true
 * for the site (normally exactly one row) and sets the target — both in
 * one transaction, so the partial unique index never has to reject an
 * intermediate two-TRUE state.
 *
 * CONCURRENT SWAP TO TWO *DIFFERENT* TARGETS (controller review round 1,
 * blocker #4): the transaction above only serializes two callers against
 * EACH OTHER when they contend on the SAME row — the "unset" step's `WHERE
 * isDefault = true` does that (the second caller blocks on the first's row
 * lock, then re-evaluates and finds nothing left to unset). But the two
 * callers' own "set MY target true" updates touch DIFFERENT rows (id=B vs.
 * id=C), so nothing serializes those against each other — without this
 * retry, the second caller's own update commits fine too, and the *partial
 * unique index* is what actually catches the resulting two-TRUE state, as a
 * live P2002 raised from deep inside `tx.inventoryLocation.update()`, at a
 * point where THIS caller has no idea another one just won. Left uncaught,
 * that P2002 used to propagate straight through this function to
 * routes/inventoryLocations.ts's generic catch-all — a raw 500 with no
 * discriminated code, for a perfectly legitimate "someone else changed the
 * default a moment ago" race, not a real server fault.
 *
 * FIX: catch that P2002 and retry the whole read-unset-set sequence from
 * scratch. The retry re-reads the NOW-current default (the other caller's
 * already-committed winner) and unsets THAT one instead, so this caller's
 * own requested target still ends up the default — deterministically "the
 * last attempt to actually commit wins", with every concurrent caller's own
 * intent honored in turn, and no raw Prisma error ever reaching the route.
 * Bounded so a pathological stampede fails closed with a typed, documented
 * conflict code instead of retrying forever.
 *
 * Detection is deliberately just "P2002 raised by THIS transaction", not a
 * string/target match against the index name: Prisma does not recognize this
 * hand-authored partial index (it has no DSL representation — see
 * schema.prisma's InventoryLocation.isDefault comment) and reports a P2002
 * from a plain `update({ data: { isDefault: true } })` with `meta.target`
 * holding bare column names (`siteId`), not the constraint name — unlike
 * the constraint name Postgres puts in a RAW SQL error (see the DB test
 * asserting directly against `$executeRawUnsafe`, section D). Structurally,
 * the ONLY unique constraint this specific `tx.inventoryLocation.update()`
 * call can ever violate is `InventoryLocation_one_default_per_clinic`: the
 * update's `data` never touches `normalizedName` (the other per-site
 * unique key) and never changes `id` (the new cross-site composite key),
 * so no other constraint is reachable from this call.
 */
const MAX_DEFAULT_SWAP_ATTEMPTS = 5;

export async function setDefaultLocation(siteId: string, id: string): Promise<InventoryLocation> {
  for (let attempt = 1; attempt <= MAX_DEFAULT_SWAP_ATTEMPTS; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const target = await tx.inventoryLocation.findFirst({ where: { id, siteId } });
        if (!target) throw new LocationServiceError('LOCATION_NOT_FOUND', 'Location not found in this site', 404);
        if (!target.isActive) {
          throw new LocationServiceError('LOCATION_INACTIVE', 'An inactive location cannot be made the default', 409);
        }
        if (target.isDefault) return target;

        await tx.inventoryLocation.updateMany({ where: { siteId, isDefault: true }, data: { isDefault: false } });
        return tx.inventoryLocation.update({ where: { id }, data: { isDefault: true } });
      });
    } catch (err) {
      const lostDefaultRace = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
      if (lostDefaultRace && attempt < MAX_DEFAULT_SWAP_ATTEMPTS) {
        continue;
      }
      if (lostDefaultRace) {
        // Exhausted retries — surfaced as a typed, deterministic conflict
        // rather than letting the final P2002 escape raw. Not expected in
        // normal operation: it takes MAX_DEFAULT_SWAP_ATTEMPTS callers
        // colliding on the exact same site in immediate succession.
        throw new LocationServiceError(
          'LOCATION_DEFAULT_CONFLICT',
          'Too many concurrent attempts to change the default location for this site — please retry',
          409,
        );
      }
      throw err;
    }
  }
  // Unreachable: the loop above always either returns or throws.
  throw new LocationServiceError('LOCATION_DEFAULT_CONFLICT', 'Failed to set the default location', 409);
}

/**
 * THE canonical stock-in destination resolver (contract §5). Called from
 * inside the caller's own receiving transaction, immediately before
 * custodyService.ts#receiveIntoWarehouseInTx — never validates against a
 * stale pre-transaction read.
 *
 *   - `requestedLocationId` set: must resolve to an ACTIVE location owned by
 *     `siteId`, or this throws (LOCATION_NOT_FOUND for wrong-site/
 *     unknown id — fails closed exactly like every other cross-site
 *     reference check in this codebase; LOCATION_INACTIVE for a deactivated
 *     one). A caller-supplied id is never trusted merely because the
 *     frontend already filtered its dropdown to the active list.
 *   - `requestedLocationId` omitted/null: resolves the site's default,
 *     self-healing one into existence if this is a post-migration site
 *     that has none yet. This is what keeps every single-warehouse
 *     workflow (manual stock-in, GS1/UDI scan receipt, the
 *     EPIC-05-CUSTODY-QUANTITY-001 stock->custody bridge) working with zero
 *     behavior change: none of those callers pass a requestedLocationId, so
 *     they all silently receive into the one default location that already
 *     existed for their site before this task.
 */
export async function resolveReceivingLocationInTx(
  tx: TxClient,
  siteId: string,
  requestedLocationId?: string | null,
): Promise<string> {
  if (requestedLocationId) {
    const location = await tx.inventoryLocation.findFirst({ where: { id: requestedLocationId, siteId } });
    if (!location) {
      throw new LocationServiceError('LOCATION_NOT_FOUND', 'Location not found in this site', 404);
    }
    if (!location.isActive) {
      throw new LocationServiceError(
        'LOCATION_INACTIVE',
        'This location is inactive and cannot receive new stock',
        409,
      );
    }
    return location.id;
  }

  const fallback = await ensureDefaultLocationInTx(tx, siteId);
  return fallback.id;
}

/**
 * Non-transactional validation for a route accepting an optional
 * `locationId` at write time (e.g. saving a purchase-invoice draft's
 * requested destination) where no receipt is being written yet. Re-validated
 * again at actual receipt time by resolveReceivingLocationInTx, since a
 * location can be deactivated between a draft's creation and its approval.
 */
export async function validateLocationForSite(siteId: string, locationId: string): Promise<void> {
  await prisma.$transaction((tx) => resolveReceivingLocationInTx(tx, siteId, locationId));
}
