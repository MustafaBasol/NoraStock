// Ported from NoraMedi server/src/services/inventory/inventoryImport.ts @35fe2b53 — clinicId→siteId, logActivity→writeAuditLog, outbox 'stock.movement.recorded' for the opening-stock movement, 'klinik' wording → 'site'.
/**
 * inventoryImport.ts — EPIC-05-IMP-001 clinic-facing stock Excel import,
 * extended to GS1/UDI traceability by EPIC-05-GS1-UDI-002.
 *
 * Reuses server/src/utils/excelImport.ts (ExcelJS, formula-safe cell reading,
 * MAX_IMPORT_ROWS/MAX_FILE_SIZE_BYTES) exactly as routes/patientsImport.ts
 * does — no new Excel dependency.
 *
 * ── WHAT EPIC-05-GS1-UDI-002 CHANGED, AND WHY ────────────────────────────
 * v1 was CREATE-ONLY and QUANTITY-ONLY: a LOT/SERIALIZED row was refused with
 * "add it through the purchase-invoice flow", and any row whose barcode/name
 * already existed was refused outright. That is coherent for consumables and
 * unusable for the products this module exists to trace. An implant catalog
 * is precisely the case where ONE product identity legitimately arrives as
 * MANY parcels:
 *
 *     Bio Implant X · GTIN 07630031743299 · LOT-A · exp 2028-10-31 · qty 10
 *     Bio Implant X · GTIN 07630031743299 · LOT-B · exp 2029-05-31 · qty 20
 *
 * must become 1 InventoryItem + 2 InventoryBatch + 30 units, not two unrelated
 * product masters and not one skipped row. So the importer now distinguishes
 * PRODUCT IDENTITY (does this site already have this product?) from BATCH
 * RECEIPT IDENTITY (does this site already have this parcel of it?) and
 * answers each row with an explicit ACTION the operator sees before confirming.
 *
 * ── WHAT DID NOT CHANGE ──────────────────────────────────────────────────
 *   - QUANTITY rows behave EXACTLY as they did in v1, including the
 *     create-only duplicate refusal by barcode then name. A v1 ten-column
 *     workbook is still valid input and still produces the same result; the
 *     new columns are simply absent from it (see parseExcelFile — headers are
 *     read from the sheet, never assumed).
 *   - Preview and confirm still run the SAME pure validator, and confirm
 *     still re-validates server-side against fresh DB state rather than
 *     trusting the client's earlier preview.
 *   - The clinic ALWAYS comes from the permission-resolved
 *     inventoryContext(req).siteId, never from the workbook. Nothing here
 *     takes a siteId as data.
 *   - Value normalization is NOT re-implemented. GTIN/lot/serial/date parsing
 *     is delegated to services/inventory/traceabilityInput.ts (which itself
 *     delegates GTIN canonicalization to gs1.ts), and the receipt-time
 *     tracking-type rules are delegated to batchService and trackingType —
 *     the same functions the batch-receipt route and the purchase-invoice
 *     approval already enforce.
 *
 * ── WHY A BATCH ROW WRITES NO CUSTODY RECORD ─────────────────────────────
 * Deliberate, and it matches the surface this import is the bulk twin of. The
 * scan-driven receipt (`POST /inventory/items/:itemId/batches`, which the GS1
 * receive modal drives) writes batch + 'in' movement + stock increment and NO
 * InventoryCustodyRecord; custody parcels are minted by the purchase-invoice
 * approval path. Minting them here would give imported stock a physical
 * custody chain that the equivalent scanned receipt does not have.
 */

import ExcelJS from 'exceljs';
import prisma from '../../db.js';
import { writeAuditLog } from '../../audit/auditLog.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import {
  assertLotDataForTrackingType,
  LotDataRequiredError,
  SerialDataRequiredError,
  SerializedQuantityInvalidError,
} from './batchService.js';
import {
  INVENTORY_TRACKING_TYPES,
  parseInventoryTrackingType,
  planSerializedUnits,
  SerializedUnitPlanError,
  type InventoryTrackingType,
} from './trackingType.js';
import {
  normalizeProductIdentityInput,
  normalizeProductNameKey,
  normalizeTraceabilityInput,
  parseTraceabilityDate,
  GS1_MAX_LOT_LENGTH,
  GS1_MAX_SERIAL_LENGTH,
} from './traceabilityInput.js';

export const INVENTORY_IMPORT_REFERENCE_TYPE = 'INVENTORY_IMPORT';

export const INVENTORY_CATEGORY_KEYS = [
  'implant',
  'prosthetic',
  'consumable',
  'medication',
  'equipment',
  'other',
] as const;
export type InventoryCategoryKey = (typeof INVENTORY_CATEGORY_KEYS)[number];

export const INVENTORY_UNIT_KEYS = ['piece', 'box', 'ml', 'gram', 'vial', 'set'] as const;
export type InventoryUnitKey = (typeof INVENTORY_UNIT_KEYS)[number];

/**
 * What one valid row will DO. Shown in the preview before anything is written,
 * because "valid" alone is not enough information for a regulated stock
 * change: the operator has to be able to read "this row will add LOT-B to the
 * Bio Implant X you already have" and disagree with it.
 */
export const INVENTORY_IMPORT_ACTIONS = [
  /** New product, no traceable parcel (QUANTITY, or a tracked item opened empty). */
  'CREATE_PRODUCT',
  /** New LOT product + its first batch. */
  'CREATE_PRODUCT_AND_BATCH',
  /** New SERIALIZED product + its first physical unit. */
  'CREATE_PRODUCT_AND_SERIALIZED_UNIT',
  /** Existing LOT product gains another batch. */
  'ADD_BATCH_TO_EXISTING_PRODUCT',
  /** Existing SERIALIZED product gains another physical unit. */
  'ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT',
  /** This exact parcel is already recorded — writing nothing is the correct outcome. */
  'SKIP_DUPLICATE',
] as const;
export type InventoryImportAction = (typeof INVENTORY_IMPORT_ACTIONS)[number];

/** How the row's product was matched to an existing/pending product. */
export type InventoryImportMatchedBy = 'gtin' | 'barcode' | 'name';

/**
 * Which product a row acts on. `pendingRow` means "the product an EARLIER row
 * in this same file creates" — the mechanism that turns two lot rows of one
 * new product into one product with two batches instead of two products.
 */
export type InventoryImportProductRef =
  | { kind: 'existing'; itemId: string; matchedBy: InventoryImportMatchedBy }
  | { kind: 'pendingRow'; rowNumber: number; matchedBy: InventoryImportMatchedBy };

export interface InventoryImportRowData {
  action: InventoryImportAction;
  /** Null for a row that creates its own product. */
  product: InventoryImportProductRef | null;

  name: string;
  category: InventoryCategoryKey;
  unit: InventoryUnitKey;
  trackingType: InventoryTrackingType;
  openingStock: number;
  minimumStock: number;
  unitCost: number | null;
  supplier: string | null;
  barcode: string | null;
  /** Canonical GTIN-14, or null. */
  gtin: string | null;
  notes: string | null;

  // ── Parcel-level traceability. ISO `YYYY-MM-DD` strings, not Date objects:
  // this shape crosses the HTTP boundary verbatim in the preview response.
  lotNumber: string | null;
  serialNumber: string | null;
  manufactureDate: string | null;
  expiryDate: string | null;
}

export type InventoryImportRowResult =
  | { rowNumber: number; status: 'valid'; data: InventoryImportRowData }
  | { rowNumber: number; status: 'invalid'; errors: string[] };

interface RawInventoryImportRow {
  name?: string;
  category?: string;
  unit?: string;
  openingStock?: string;
  minimumStock?: string;
  unitCost?: string;
  supplier?: string;
  barcode?: string;
  gtin?: string;
  trackingType?: string;
  notes?: string;
  lotNumber?: string;
  manufactureDate?: string;
  expiryDate?: string;
  serialNumber?: string;
}

/** Existing product projection the matcher reads. Site-scoped by the caller. */
export interface ExistingInventoryItemForImport {
  id: string;
  name: string;
  barcode: string | null;
  gtin: string | null;
  trackingType: string;
}

/**
 * Existing parcel projection — the BATCH RECEIPT IDENTITY half of the
 * duplicate question. Site-scoped by the caller.
 */
export interface ExistingInventoryBatchForImport {
  itemId: string;
  lotNo: string | null;
  serialNo: string | null;
  manufactureDate: Date | null;
  expiryDate: Date | null;
}

function parseNonNegativeNumber(raw: string | undefined): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return { ok: false };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return { ok: false };
  return { ok: true, value };
}

function isoDay(date: Date | null): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}

/**
 * The identity of ONE parcel, as a comparable string. Deliberately includes
 * BOTH dates alongside the lot: two deliveries labelled `LOT-A` with different
 * expiry dates are not the same parcel, and collapsing them would hide a real
 * data problem behind a "already imported" skip.
 */
function batchIdentityKey(parcel: {
  lotNo: string | null;
  serialNo: string | null;
  manufactureDate: string | null;
  expiryDate: string | null;
}): string {
  return [parcel.lotNo ?? '', parcel.serialNo ?? '', parcel.manufactureDate ?? '', parcel.expiryDate ?? ''].join('|');
}

// ── Product matching ────────────────────────────────────────────────────────

/**
 * The product half of an `InventoryImportProductRef`, before the matcher
 * records HOW it was matched. Spelled out as its own union rather than as
 * `Omit<InventoryImportProductRef, 'matchedBy'>`: `Omit` over a union keeps
 * only the keys common to every member, which would erase `itemId` and
 * `rowNumber` — the two fields that carry all the information.
 */
type ImportProductTarget =
  | { kind: 'existing'; itemId: string }
  | { kind: 'pendingRow'; rowNumber: number };

/** A product the matcher can resolve to: already in the DB, or created by an earlier row. */
type MatchCandidate = {
  ref: ImportProductTarget;
  name: string;
  barcode: string | null;
  gtin: string | null;
  trackingType: string;
};

type ProductMatch =
  | { kind: 'none' }
  | { kind: 'matched'; candidate: MatchCandidate; matchedBy: InventoryImportMatchedBy }
  | { kind: 'ambiguous'; message: string };

/**
 * THE product-matching hierarchy, stated once.
 *
 *   1. GTIN     — the only globally-agreed product identifier, and the only
 *                 one with a uniqueness constraint (`@@unique([siteId, gtin])`),
 *                 so a hit is definitive and a hit can never be plural.
 *   2. barcode  — legacy free text, NO uniqueness constraint. A hit on two
 *                 rows is a genuine ambiguity, not a tiebreak to resolve.
 *   3. name     — checked only when no barcode was supplied, preserving v1's
 *                 precedence exactly.
 *
 * Nothing here reads a clinic: the candidate list handed in is ALREADY the
 * caller's single clinic. That is the tenancy boundary, and it is the reason
 * this function can be pure — a "global GTIN lookup" is impossible from here
 * because there is no query to widen.
 *
 * ── THE UNMAPPED-COLLISION REFUSAL ───────────────────────────────────────
 * A row carrying a GTIN that matches nothing, whose barcode or name matches an
 * existing product that has NO GTIN of its own, is AMBIGUOUS rather than a
 * create. That existing row is very probably the same physical product, not yet
 * mapped — and silently creating a second master would split the clinic's stock
 * for that product in two, permanently, with the FEFO and recall queries
 * looking at only half of it. The operator resolves it by putting the GTIN on
 * the existing product (one click in the item form) and re-importing.
 *
 * An existing product that HAS a different GTIN is not a collision: two GS1
 * identities are two products, and a shared name is a coincidence a catalog is
 * allowed to have.
 */
function resolveProductMatch(
  row: { gtin: string | null; barcode: string | null; nameKey: string },
  candidates: MatchCandidate[],
): ProductMatch {
  if (row.gtin) {
    const byGtin = candidates.filter((c) => c.gtin === row.gtin);
    if (byGtin.length === 1) return { kind: 'matched', candidate: byGtin[0], matchedBy: 'gtin' };
    if (byGtin.length > 1) {
      return {
        kind: 'ambiguous',
        message: `Bu GTIN birden fazla stok kalemiyle eşleşiyor: ${row.gtin} — içe aktarmadan önce kataloğu düzeltin`,
      };
    }

    const unmappedCollisions = candidates.filter(
      (c) =>
        c.gtin === null &&
        ((row.barcode !== null && c.barcode === row.barcode) || normalizeProductNameKey(c.name) === row.nameKey),
    );
    if (unmappedCollisions.length > 0) {
      return {
        kind: 'ambiguous',
        message:
          `Bu GTIN (${row.gtin}) hiçbir kaleme tanımlı değil, ancak aynı barkod/isimle GTIN'siz bir kalem zaten var: ` +
          `"${unmappedCollisions[0].name}". Yeni bir ürün oluşturmak yerine önce mevcut kaleme GTIN tanımlayın, sonra tekrar içe aktarın.`,
      };
    }
    return { kind: 'none' };
  }

  if (row.barcode) {
    const byBarcode = candidates.filter((c) => c.barcode === row.barcode);
    if (byBarcode.length === 1) return { kind: 'matched', candidate: byBarcode[0], matchedBy: 'barcode' };
    if (byBarcode.length > 1) {
      return {
        kind: 'ambiguous',
        message: `Bu barkod birden fazla stok kalemiyle eşleşiyor: ${row.barcode} — içe aktarmadan önce kataloğu düzeltin`,
      };
    }
    // v1 precedence: a supplied barcode is the identifier; the name is not
    // consulted as a fallback when it is present.
    return { kind: 'none' };
  }

  const byName = candidates.filter((c) => normalizeProductNameKey(c.name) === row.nameKey);
  if (byName.length === 1) return { kind: 'matched', candidate: byName[0], matchedBy: 'name' };
  if (byName.length > 1) {
    return {
      kind: 'ambiguous',
      message: `Bu isim birden fazla stok kalemiyle eşleşiyor — barkod veya GTIN sütununu doldurarak hangi kalem olduğunu belirtin`,
    };
  }
  return { kind: 'none' };
}

/**
 * Which existing products this workbook could possibly touch.
 *
 * The route uses this to narrow the parcel query: without it, deciding
 * "is this lot already recorded?" would mean loading every InventoryBatch the
 * clinic has ever received, which grows without bound while the answer only
 * ever depends on at most MAX_IMPORT_ROWS products.
 *
 * Deliberately OVER-inclusive and never under-inclusive: it collects a hit on
 * gtin OR barcode OR name for every row, ignoring the precedence rules the
 * real matcher applies. Returning a superset costs one extra row in an `IN`
 * clause; returning a subset would hide an existing parcel from the duplicate
 * check and let a re-uploaded workbook double a lot's stock.
 *
 * Pure, and reads no clinic: the `items` handed in are already one clinic's.
 */
export function collectImportMatchCandidateItemIds(
  rows: RawInventoryImportRow[],
  items: ExistingInventoryItemForImport[],
): string[] {
  const byGtin = new Map<string, string[]>();
  const byBarcode = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, id: string) => {
    const list = map.get(key);
    if (list) list.push(id);
    else map.set(key, [id]);
  };

  for (const item of items) {
    if (item.gtin) push(byGtin, item.gtin, item.id);
    const barcode = item.barcode?.trim();
    if (barcode) push(byBarcode, barcode, item.id);
    push(byName, normalizeProductNameKey(item.name), item.id);
  }

  const ids = new Set<string>();
  for (const row of rows) {
    const identity = normalizeProductIdentityInput({ barcode: row.barcode, gtin: row.gtin });
    if (identity.ok && identity.value.gtin) {
      for (const id of byGtin.get(identity.value.gtin) ?? []) ids.add(id);
    }
    if (identity.ok && identity.value.barcode) {
      for (const id of byBarcode.get(identity.value.barcode) ?? []) ids.add(id);
    }
    const name = row.name?.trim();
    if (name) {
      for (const id of byName.get(normalizeProductNameKey(name)) ?? []) ids.add(id);
    }
  }
  return [...ids];
}

// ── Validation ──────────────────────────────────────────────────────────────

/**
 * Validates and normalizes parsed workbook rows against a clinic's existing
 * products AND parcels. Pure — no Prisma access — so it is usable from both
 * the side-effect-free preview endpoint and the confirm endpoint's own
 * re-validation against fresh DB state.
 *
 * Rows are processed IN ORDER and each row can see the products and parcels
 * the earlier rows of the same file will create. That is what makes
 * "two lot rows of one new product" resolve to one product with two batches.
 */
export function validateInventoryImportRows(
  rows: RawInventoryImportRow[],
  existingItems: ExistingInventoryItemForImport[],
  existingBatches: ExistingInventoryBatchForImport[] = [],
): InventoryImportRowResult[] {
  const candidates: MatchCandidate[] = existingItems.map((i) => ({
    ref: { kind: 'existing', itemId: i.id },
    name: i.name,
    barcode: i.barcode?.trim() || null,
    gtin: i.gtin,
    trackingType: i.trackingType,
  }));

  /** Parcel identity keys already recorded, per product ref key. */
  const parcelKeys = new Map<string, Set<string>>();
  /** Serials already recorded, per product ref key. Serial identity is per item. */
  const serialKeys = new Map<string, Set<string>>();

  const refKey = (ref: ImportProductTarget): string =>
    ref.kind === 'existing' ? `item:${ref.itemId}` : `row:${ref.rowNumber}`;

  for (const batch of existingBatches) {
    const key = `item:${batch.itemId}`;
    if (!parcelKeys.has(key)) parcelKeys.set(key, new Set());
    parcelKeys.get(key)!.add(
      batchIdentityKey({
        lotNo: batch.lotNo,
        serialNo: batch.serialNo,
        manufactureDate: isoDay(batch.manufactureDate),
        expiryDate: isoDay(batch.expiryDate),
      }),
    );
    if (batch.serialNo) {
      if (!serialKeys.has(key)) serialKeys.set(key, new Set());
      serialKeys.get(key)!.add(batch.serialNo);
    }
  }

  const results: InventoryImportRowResult[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = i + 2; // Excel row number (header = 1)
    const errors: string[] = [];

    const name = row.name?.trim() ?? '';
    if (!name) errors.push('name zorunludur');

    const categoryRaw = row.category?.trim().toLowerCase() ?? '';
    const category = INVENTORY_CATEGORY_KEYS.includes(categoryRaw as InventoryCategoryKey)
      ? (categoryRaw as InventoryCategoryKey)
      : null;
    if (!category) {
      errors.push(`category geçersiz: "${row.category ?? ''}" (${INVENTORY_CATEGORY_KEYS.join(' / ')})`);
    }

    const unitRaw = row.unit?.trim().toLowerCase() ?? '';
    const unit = INVENTORY_UNIT_KEYS.includes(unitRaw as InventoryUnitKey) ? (unitRaw as InventoryUnitKey) : null;
    if (!unit) {
      errors.push(`unit geçersiz: "${row.unit ?? ''}" (${INVENTORY_UNIT_KEYS.join(' / ')})`);
    }

    const openingStockResult = parseNonNegativeNumber(row.openingStock);
    if (!openingStockResult.ok) {
      errors.push(`openingStock geçersiz: "${row.openingStock ?? ''}" (0 veya pozitif sayı olmalı)`);
    }

    const minimumStockResult = parseNonNegativeNumber(row.minimumStock);
    if (!minimumStockResult.ok) {
      errors.push(`minimumStock geçersiz: "${row.minimumStock ?? ''}" (0 veya pozitif sayı olmalı)`);
    }

    const unitCostResult = parseNonNegativeNumber(row.unitCost);
    if (!unitCostResult.ok) {
      errors.push(`unitCost geçersiz: "${row.unitCost ?? ''}" (0 veya pozitif sayı olmalı)`);
    }

    // EPIC-05-GS1-UDI-002: all three tracking types are accepted. Blank still
    // means QUANTITY, so a v1 workbook (and a v1 row with no trackingType
    // column at all) is unchanged. The value is parsed by the SAME canonical
    // parser routes/inventory.ts uses, except that the workbook is allowed to
    // be case-insensitive — a spreadsheet cell is typed by a human, not sent
    // by an API client.
    const trackingTypeRaw = row.trackingType?.trim().toUpperCase() ?? '';
    const trackingType: InventoryTrackingType | null = trackingTypeRaw
      ? parseInventoryTrackingType(trackingTypeRaw)
      : 'QUANTITY';
    if (!trackingType) {
      errors.push(`trackingType geçersiz: "${row.trackingType ?? ''}" (${INVENTORY_TRACKING_TYPES.join(' / ')})`);
    }

    // Identity + traceability normalization — the SAME contract the manual
    // form and the GS1 scan resolve through (services/inventory/traceabilityInput.ts).
    const identity = normalizeProductIdentityInput({ barcode: row.barcode, gtin: row.gtin });
    if (!identity.ok) {
      for (const e of identity.errors) {
        if (e.code === 'GTIN_INVALID') {
          errors.push(`gtin geçersiz: "${e.value}" (GTIN-8/12/13/14, kontrol hanesi doğrulanır)`);
        }
      }
    }

    const trace = normalizeTraceabilityInput({
      lotNumber: row.lotNumber,
      serialNumber: row.serialNumber,
      manufactureDate: row.manufactureDate,
      expiryDate: row.expiryDate,
    });
    if (!trace.ok) {
      for (const e of trace.errors) {
        switch (e.code) {
          case 'LOT_TOO_LONG':
            errors.push(`lotNumber çok uzun: en fazla ${GS1_MAX_LOT_LENGTH} karakter (GS1 AI 10)`);
            break;
          case 'SERIAL_TOO_LONG':
            errors.push(`serialNumber çok uzun: en fazla ${GS1_MAX_SERIAL_LENGTH} karakter (GS1 AI 21)`);
            break;
          case 'MANUFACTURE_DATE_INVALID':
            errors.push(`manufactureDate geçersiz: "${e.value}" (YYYY-MM-DD biçiminde olmalı)`);
            break;
          case 'EXPIRY_DATE_INVALID':
            errors.push(`expiryDate geçersiz: "${e.value}" (YYYY-MM-DD biçiminde olmalı)`);
            break;
          case 'EXPIRY_BEFORE_MANUFACTURE':
            errors.push('expiryDate, manufactureDate tarihinden önce olamaz');
            break;
          default:
            break;
        }
      }
    }

    if (errors.length > 0) {
      results.push({ rowNumber, status: 'invalid', errors });
      continue;
    }

    // Everything below is on validated, normalized values.
    const gtin = identity.ok ? identity.value.gtin : null;
    const barcode = identity.ok ? identity.value.barcode : null;
    const parcel = {
      lotNo: trace.ok ? trace.value.lotNo : null,
      serialNo: trace.ok ? trace.value.serialNo : null,
      manufactureDate: isoDay(trace.ok ? trace.value.manufactureDate : null),
      expiryDate: isoDay(trace.ok ? trace.value.expiryDate : null),
    };
    const openingStock = (openingStockResult as { ok: true; value: number | null }).value ?? 0;
    const tracking = trackingType as InventoryTrackingType;
    const nameKey = normalizeProductNameKey(name);

    // ── Tracking-type / traceability coherence ────────────────────────────
    // A QUANTITY row carrying regulated traceability data is REFUSED, never
    // silently stripped: the model has nowhere to put a lot or a serial on a
    // QUANTITY item, and dropping it would give the operator a green import
    // and an untraceable parcel.
    if (tracking === 'QUANTITY') {
      const supplied: string[] = [];
      if (parcel.lotNo) supplied.push('lotNumber');
      if (parcel.serialNo) supplied.push('serialNumber');
      if (parcel.manufactureDate) supplied.push('manufactureDate');
      if (parcel.expiryDate) supplied.push('expiryDate');
      if (supplied.length > 0) {
        errors.push(
          `trackingType QUANTITY olan bir satır izlenebilirlik verisi taşıyamaz (${supplied.join(', ')}) — ` +
            'bu ürün için trackingType sütununu LOT veya SERIALIZED yapın.',
        );
      }
    }

    if (tracking === 'LOT' && parcel.serialNo) {
      errors.push(
        'trackingType LOT olan bir satırda serialNumber kullanılamaz — seri numarası ile izlenen ürünler için SERIALIZED seçin.',
      );
    }

    if (tracking === 'SERIALIZED' && openingStock > 0 && !Number.isInteger(openingStock)) {
      errors.push('SERIALIZED satırda openingStock tam sayı olmalıdır');
    }

    if (tracking === 'SERIALIZED' && openingStock > 1) {
      errors.push(
        `SERIALIZED satırda openingStock en fazla 1 olabilir (girilen: ${openingStock}) — ` +
          'her fiziksel birim kendi seri numarasıyla KENDİ SATIRINDA olmalıdır.',
      );
    }

    if (tracking === 'SERIALIZED' && openingStock === 1 && !parcel.serialNo) {
      errors.push('SERIALIZED satırda açılış birimi oluşturmak için serialNumber zorunludur');
    }

    if (tracking === 'LOT' && openingStock > 0) {
      // The SAME receipt-time rule the batch endpoint enforces — imported
      // stock is not allowed to be less traceable than scanned stock.
      try {
        assertLotDataForTrackingType(
          { trackingType: 'LOT' },
          {
            lotNo: parcel.lotNo,
            expiryDate: parcel.expiryDate,
            serialNo: parcel.serialNo,
            quantity: openingStock,
          },
        );
      } catch (err) {
        if (err instanceof LotDataRequiredError) {
          errors.push(`LOT satırda açılış stoğu için zorunlu alanlar eksik: ${err.missing.join(', ')}`);
        } else {
          throw err;
        }
      }
    }

    if (errors.length > 0) {
      results.push({ rowNumber, status: 'invalid', errors });
      continue;
    }

    // ── Product matching ──────────────────────────────────────────────────
    const match = resolveProductMatch({ gtin, barcode, nameKey }, candidates);
    if (match.kind === 'ambiguous') {
      results.push({ rowNumber, status: 'invalid', errors: [match.message] });
      continue;
    }

    let action: InventoryImportAction;
    let product: InventoryImportProductRef | null = null;

    if (match.kind === 'matched') {
      const candidate = match.candidate;
      const key = refKey(candidate.ref);
      const inFile = candidate.ref.kind === 'pendingRow';

      // QUANTITY keeps v1's create-only refusal verbatim. There is no safe
      // "add anonymous stock to an existing product" action: a QUANTITY item
      // has no parcel identity, so a re-uploaded workbook would double its
      // stock with nothing to detect the repeat by.
      if (tracking === 'QUANTITY') {
        if (match.matchedBy === 'gtin') {
          errors.push(inFile ? `Bu GTIN dosyada tekrar ediyor: ${gtin}` : `Bu GTIN zaten kayıtlı: ${gtin}`);
        } else if (match.matchedBy === 'barcode') {
          errors.push(inFile ? `Bu barkod dosyada tekrar ediyor: ${barcode}` : `Bu barkod zaten kayıtlı: ${barcode}`);
        } else {
          errors.push(
            inFile
              ? `Bu isim dosyada tekrar ediyor: ${name}`
              : `Bu isimde bir stok kalemi zaten kayıtlı: ${name}`,
          );
        }
        results.push({ rowNumber, status: 'invalid', errors });
        continue;
      }

      // A tracked row may only join a product tracked the SAME way. Adding a
      // LOT batch to a SERIALIZED product (or to a QUANTITY one) would create
      // physical records under a contract that product was never opened with.
      if (candidate.trackingType !== tracking) {
        results.push({
          rowNumber,
          status: 'invalid',
          errors: [
            `Eşleşen stok kaleminin takip yöntemi "${candidate.trackingType}", bu satır ise "${tracking}" — ` +
              'takip yöntemi mevcut kalemle aynı olmalıdır.',
          ],
        });
        continue;
      }

      if (openingStock <= 0) {
        results.push({
          rowNumber,
          status: 'invalid',
          errors: [
            'Mevcut bir stok kalemine eklenecek miktar yok — openingStock sütununa bu partinin/birimin miktarını yazın.',
          ],
        });
        continue;
      }

      // ── Parcel-level duplicate handling ────────────────────────────────
      if (tracking === 'SERIALIZED') {
        const serials = serialKeys.get(key);
        if (parcel.serialNo && serials?.has(parcel.serialNo)) {
          // Loud, never a skip. A repeated manufacturer serial is either the
          // same physical unit imported twice or two units mislabelled — both
          // are things an operator must see, and the DB's
          // @@unique([siteId, itemId, serialNo]) would refuse it anyway.
          results.push({
            rowNumber,
            status: 'invalid',
            errors: [`Bu seri numarası bu ürün için zaten kayıtlı: ${parcel.serialNo}`],
          });
          continue;
        }
        action = 'ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT';
      } else {
        const parcels = parcelKeys.get(key);
        const identityKey = batchIdentityKey(parcel);
        if (parcels?.has(identityKey)) {
          if (inFile) {
            // Inside ONE workbook a repeated parcel is a copy/paste mistake,
            // not an idempotent re-run; say so rather than silently skipping.
            results.push({
              rowNumber,
              status: 'invalid',
              errors: [`Bu lot dosyada tekrar ediyor: ${parcel.lotNo ?? ''}`],
            });
            continue;
          }
          action = 'SKIP_DUPLICATE';
        } else {
          action = 'ADD_BATCH_TO_EXISTING_PRODUCT';
        }
      }

      product = { ...candidate.ref, matchedBy: match.matchedBy } as InventoryImportProductRef;

      if (action !== 'SKIP_DUPLICATE') {
        if (!parcelKeys.has(key)) parcelKeys.set(key, new Set());
        parcelKeys.get(key)!.add(batchIdentityKey(parcel));
        if (parcel.serialNo) {
          if (!serialKeys.has(key)) serialKeys.set(key, new Set());
          serialKeys.get(key)!.add(parcel.serialNo);
        }
      }
    } else {
      // No match: this row creates its own product, and later rows in this
      // same file can attach further parcels to it.
      if (tracking === 'QUANTITY') {
        action = 'CREATE_PRODUCT';
      } else if (openingStock <= 0) {
        // A tracked product opened EMPTY — exactly what the manual form does
        // when no opening batch is supplied. Valid and useful for catalog
        // onboarding ahead of the first delivery.
        action = 'CREATE_PRODUCT';
      } else {
        action = tracking === 'SERIALIZED' ? 'CREATE_PRODUCT_AND_SERIALIZED_UNIT' : 'CREATE_PRODUCT_AND_BATCH';
      }

      const newRef = { kind: 'pendingRow' as const, rowNumber };
      candidates.push({
        ref: newRef,
        name,
        barcode,
        gtin,
        trackingType: tracking,
      });
      const key = refKey(newRef);
      if (action !== 'CREATE_PRODUCT') {
        parcelKeys.set(key, new Set([batchIdentityKey(parcel)]));
        if (parcel.serialNo) serialKeys.set(key, new Set([parcel.serialNo]));
      }
    }

    results.push({
      rowNumber,
      status: 'valid',
      data: {
        action,
        product,
        name,
        category: category as InventoryCategoryKey,
        unit: unit as InventoryUnitKey,
        trackingType: tracking,
        openingStock,
        minimumStock: (minimumStockResult as { ok: true; value: number | null }).value ?? 0,
        unitCost: (unitCostResult as { ok: true; value: number | null }).value,
        supplier: row.supplier?.trim() || null,
        barcode,
        gtin,
        notes: row.notes?.trim() || null,
        lotNumber: parcel.lotNo,
        serialNumber: parcel.serialNo,
        manufactureDate: parcel.manufactureDate,
        expiryDate: parcel.expiryDate,
      },
    });
  }

  return results;
}

// ── Execution ───────────────────────────────────────────────────────────────

/** Thrown when a row's product target cannot be resolved at execution time. */
export class InventoryImportProductUnresolvedError extends Error {
  readonly code = 'INVENTORY_IMPORT_PRODUCT_UNRESOLVED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InventoryImportProductUnresolvedError';
  }
}

/**
 * Thrown when the matched product changed underneath the import between
 * validation and execution — it was deleted, moved clinic, or had its
 * tracking type switched. A refusal, never a best-effort write.
 */
export class InventoryImportProductChangedError extends Error {
  readonly code = 'INVENTORY_IMPORT_PRODUCT_CHANGED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InventoryImportProductChangedError';
  }
}

export interface InventoryImportRowOutcome {
  itemId: string | null;
  itemName: string;
  createdProduct: boolean;
  createdBatch: boolean;
  skipped: boolean;
}

/**
 * Applies ONE validated row. Everything a row does — product creation, batch
 * creation, the stock movement and the stock increment — happens inside ONE
 * `prisma.$transaction`, so a row can never leave a product without the ledger
 * row that explains its stock, or a batch without the movement that received
 * it (EPIC05_IMPLEMENTATION_CONTRACT.md §1 invariant #1).
 *
 * Row-level atomicity, not file-level: this preserves v1's accepted import
 * semantics (one bad row is skipped and reported, the rest still import)
 * rather than changing it as a side effect of adding traceability.
 *
 * `resolveCreatedItemId` maps an earlier row's number to the product it
 * actually created, which is how a second lot row of a new product finds the
 * product the first row made.
 *
 * ── WHY THE EXISTING-PRODUCT PATH USES A CONDITIONAL UPDATE ──────────────
 * `updateMany({ where: { id, siteId, trackingType } })` is a compare-and-swap:
 * the stock increment only lands if the product is STILL in this site and
 * STILL tracked the way validation saw it. A plain `update` would apply the
 * increment regardless, so an item whose tracking type was switched to
 * QUANTITY between preview and confirm would end up holding a LOT batch it can
 * no longer interpret. `count !== 1` aborts the row's transaction, discarding
 * the batch this same transaction just created.
 *
 * `InventoryItem.unitCost` is deliberately NOT recomputed when adding to an
 * EXISTING product. The batch carries its own `unitCost`, and a bulk file must
 * not silently move an established product's cost basis; recomputing it would
 * also mean a read-then-write on a column with no lock, which is how
 * concurrent imports lose one another's updates.
 */
export async function executeInventoryImportRow(args: {
  siteId: string;
  organizationId: string;
  actorUserId: string;
  data: InventoryImportRowData;
  resolveCreatedItemId: (rowNumber: number) => string | undefined;
}): Promise<InventoryImportRowOutcome> {
  const { siteId, organizationId, actorUserId, data } = args;

  if (data.action === 'SKIP_DUPLICATE') {
    return { itemId: null, itemName: data.name, createdProduct: false, createdBatch: false, skipped: true };
  }

  const manufactureDate = parseTraceabilityDate(data.manufactureDate);
  const expiryDate = parseTraceabilityDate(data.expiryDate);
  if (!manufactureDate.ok || !expiryDate.ok) {
    // Unreachable via the validator, which already refused these. Kept as a
    // hard stop so a hand-built call can never persist an Invalid Date.
    throw new InventoryImportProductChangedError('Row carries an unparseable traceability date');
  }

  const createsBatch =
    data.action === 'CREATE_PRODUCT_AND_BATCH' ||
    data.action === 'CREATE_PRODUCT_AND_SERIALIZED_UNIT' ||
    data.action === 'ADD_BATCH_TO_EXISTING_PRODUCT' ||
    data.action === 'ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT';

  // SERIALIZED materialization goes through the SAME pure planner the
  // purchase-invoice approval uses, so "one physical unit = one batch row with
  // quantity 1" is decided in one place rather than re-implemented per path.
  if (data.trackingType === 'SERIALIZED' && createsBatch) {
    try {
      planSerializedUnits({ quantity: data.openingStock, serialNumbers: [data.serialNumber ?? ''] });
    } catch (err) {
      if (err instanceof SerializedUnitPlanError) {
        throw new InventoryImportProductChangedError(err.message);
      }
      throw err;
    }
  }

  let targetItemId: string | null = null;
  if (data.product) {
    if (data.product.kind === 'existing') {
      targetItemId = data.product.itemId;
    } else {
      const created = args.resolveCreatedItemId(data.product.rowNumber);
      if (!created) {
        throw new InventoryImportProductUnresolvedError(
          `Bu satırın bağlı olduğu ${data.product.rowNumber}. satırdaki ürün oluşturulamadı`,
        );
      }
      targetItemId = created;
    }
  }

  return prisma.$transaction(async (tx) => {
    let itemId: string;
    let itemName: string;
    let createdProduct = false;

    if (targetItemId === null) {
      const item = await tx.inventoryItem.create({
        data: {
          siteId,
          organizationId,
          name: data.name,
          category: data.category,
          unit: data.unit,
          trackingType: data.trackingType,
          // The product is created holding its opening quantity. For a tracked
          // product that quantity is simultaneously written as a batch below,
          // in this same transaction, so stock and parcel identity can never
          // disagree.
          currentStock: data.openingStock,
          minimumStock: data.minimumStock,
          unitCost: data.unitCost,
          supplier: data.supplier,
          barcode: data.barcode,
          gtin: data.gtin,
          notes: data.notes,
        },
      });
      itemId = item.id;
      itemName = item.name;
      createdProduct = true;
    } else {
      const existing = await tx.inventoryItem.findFirst({
        where: { id: targetItemId, siteId },
        select: { id: true, name: true, trackingType: true },
      });
      if (!existing) {
        throw new InventoryImportProductChangedError('Eşleşen stok kalemi artık bu sitede bulunamıyor');
      }
      if (existing.trackingType !== data.trackingType) {
        throw new InventoryImportProductChangedError(
          `Eşleşen stok kaleminin takip yöntemi değişmiş ("${existing.trackingType}")`,
        );
      }
      itemId = existing.id;
      itemName = existing.name;
    }

    let batchId: string | null = null;
    if (createsBatch) {
      // The final domain gate, and the SAME one the batch-receipt route
      // applies — imported stock passes exactly the checks scanned stock does.
      assertLotDataForTrackingType(
        { trackingType: data.trackingType },
        {
          lotNo: data.lotNumber,
          expiryDate: expiryDate.date,
          serialNo: data.serialNumber,
          quantity: data.openingStock,
        },
      );

      const batch = await tx.inventoryBatch.create({
        data: {
          siteId,
          itemId,
          lotNo: data.lotNumber,
          serialNo: data.serialNumber,
          manufactureDate: manufactureDate.date,
          expiryDate: expiryDate.date,
          quantity: data.openingStock,
          receivedQuantity: data.openingStock,
          unitCost: data.unitCost,
          notes: 'Excel içe aktarma ile açılış partisi',
        },
      });
      batchId = batch.id;
    }

    if (data.openingStock > 0) {
      const openingMovement = await tx.inventoryTransaction.create({
        data: {
          siteId,
          itemId,
          type: 'in',
          quantity: data.openingStock,
          unitCost: data.unitCost,
          reason: 'purchase',
          notes: 'Excel içe aktarma ile açılış stoğu',
          performedById: actorUserId,
          quantityInBaseUnit: data.openingStock,
          ...(batchId ? { batchId } : {}),
          referenceType: INVENTORY_IMPORT_REFERENCE_TYPE,
        },
      });
      await enqueueOutboxEvent(tx, {
        organizationId,
        siteId,
        eventType: 'stock.movement.recorded',
        aggregateType: 'InventoryTransaction',
        aggregateId: openingMovement.id,
        payload: { movementId: openingMovement.id, itemId, type: 'in', quantity: data.openingStock },
      });
    }

    if (!createdProduct && data.openingStock > 0) {
      const applied = await tx.inventoryItem.updateMany({
        where: { id: itemId, siteId, trackingType: data.trackingType },
        data: { currentStock: { increment: data.openingStock } },
      });
      if (applied.count !== 1) {
        throw new InventoryImportProductChangedError(
          'Eşleşen stok kalemi içe aktarma sırasında değişti — satır uygulanmadı',
        );
      }
    }

    return {
      itemId,
      itemName,
      createdProduct,
      createdBatch: batchId !== null,
      skipped: false,
    };
  });
}

/**
 * Back-compat wrapper for the v1 entry point. Kept so any caller written
 * against EPIC-05-IMP-001 keeps compiling; the route uses
 * executeInventoryImportRow directly.
 */
export async function createInventoryItemFromImportRow(args: {
  siteId: string;
  organizationId: string;
  actorUserId: string;
  data: InventoryImportRowData;
}): Promise<{ id: string; name: string }> {
  const outcome = await executeInventoryImportRow({
    ...args,
    resolveCreatedItemId: () => undefined,
  });
  return { id: outcome.itemId ?? '', name: outcome.itemName };
}

/** Summary audit entry for one import run — who/when/how many, never row contents. */
export async function logInventoryImportActivity(args: {
  siteId: string;
  organizationId: string;
  userId: string;
  imported: number;
  skipped: number;
}): Promise<void> {
  await writeAuditLog({
    organizationId: args.organizationId,
    siteId: args.siteId,
    actorUserId: args.userId,
    action: 'inventory_import',
    entityType: 'inventory_import',
    entityId: args.siteId,
    metadata: { description: `Excel import: ${args.imported} row(s) applied, ${args.skipped} row(s) skipped`, imported: args.imported, skipped: args.skipped },
  });
}

/** Maps an execution-time refusal to the message the operator sees on the row. */
export function importRowErrorMessage(err: unknown): string {
  if (err instanceof LotDataRequiredError) {
    return `LOT satırda zorunlu alanlar eksik: ${err.missing.join(', ')}`;
  }
  if (err instanceof SerialDataRequiredError) {
    return 'SERIALIZED satırda serialNumber zorunludur';
  }
  if (err instanceof SerializedQuantityInvalidError) {
    return 'SERIALIZED satırda miktar tam olarak 1 olmalıdır';
  }
  if (err instanceof InventoryImportProductUnresolvedError || err instanceof InventoryImportProductChangedError) {
    return err.message;
  }
  const code = (err as { code?: string } | null)?.code;
  if (code === 'P2002') return 'Bu kayıt zaten mevcut (tekil alan çakışması)';
  if (code === 'P2003') return 'Geçersiz klinik veya organizasyon referansı';
  return 'Beklenmeyen bir hata oluştu';
}

// ─── Template ──────────────────────────────────────────────────────────────

/** Header text -> the key parseExcelFile derives from it. Kept adjacent so the two never drift. */
const TEMPLATE_COLUMNS: { header: string; key: string; width: number }[] = [
  { header: 'name *', key: 'name', width: 28 },
  { header: `category * (${INVENTORY_CATEGORY_KEYS.join('/')})`, key: 'category', width: 30 },
  { header: `unit * (${INVENTORY_UNIT_KEYS.join('/')})`, key: 'unit', width: 24 },
  { header: `trackingType (${INVENTORY_TRACKING_TYPES.join('/')})`, key: 'trackingType', width: 30 },
  { header: 'openingStock', key: 'openingStock', width: 16 },
  { header: 'minimumStock', key: 'minimumStock', width: 16 },
  { header: 'unitCost', key: 'unitCost', width: 14 },
  { header: 'supplier', key: 'supplier', width: 22 },
  { header: 'barcode', key: 'barcode', width: 20 },
  { header: 'gtin', key: 'gtin', width: 20 },
  { header: 'lotNumber', key: 'lotNumber', width: 18 },
  { header: 'manufactureDate', key: 'manufactureDate', width: 20 },
  { header: 'expiryDate', key: 'expiryDate', width: 20 },
  { header: 'serialNumber', key: 'serialNumber', width: 20 },
  { header: 'notes', key: 'notes', width: 30 },
];

/**
 * Template v2 — the v1 ten columns plus `gtin` and the four traceability
 * columns, in one flat sheet because the importer is row-based.
 *
 * DATE COLUMNS ARE TEXT-FORMATTED (`@`) ON PURPOSE. Left as General, Excel
 * reinterprets `2028-10-31` under the workstation's locale and can write back
 * `31.10.2028` or a serial number, either of which this importer refuses. `@`
 * makes what the operator typed survive the round-trip verbatim, which is the
 * whole point of asking for an unambiguous ISO date.
 *
 * A workbook produced by v1 (no trackingType/gtin/traceability columns, or
 * with the v1 `trackingType (QUANTITY)` header) still imports: parseExcelFile
 * reads whatever headers the sheet actually has, and a missing column is
 * simply an absent key — which every rule here treats as "not supplied".
 */
export async function buildInventoryImportTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'NoraStock';
  wb.created = new Date();

  const ws = wb.addWorksheet('Stok');
  ws.columns = TEMPLATE_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));

  ws.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });
  ws.getRow(1).height = 22;

  // Four example rows, chosen to demonstrate the three tracking types AND the
  // one behaviour a flat sheet cannot express in a single row: the same
  // product arriving as two different lots.
  ws.addRow({
    name: 'Bio-Oss 0.25g',
    category: 'consumable',
    unit: 'box',
    trackingType: 'QUANTITY',
    openingStock: 10,
    minimumStock: 2,
    unitCost: 450,
    supplier: 'Örnek Tedarikçi Ltd.',
    notes: 'Lot takibi gerekmeyen sarf malzeme',
  });
  ws.addRow({
    name: 'Örnek İmplant X',
    category: 'implant',
    unit: 'piece',
    trackingType: 'LOT',
    openingStock: 10,
    minimumStock: 2,
    unitCost: 1200,
    supplier: 'Örnek Tedarikçi Ltd.',
    gtin: '07630031743299',
    lotNumber: 'LOT-A',
    manufactureDate: '2023-11-01',
    expiryDate: '2028-10-31',
    notes: 'Aynı ürünün 1. partisi',
  });
  ws.addRow({
    name: 'Örnek İmplant X',
    category: 'implant',
    unit: 'piece',
    trackingType: 'LOT',
    openingStock: 20,
    gtin: '07630031743299',
    lotNumber: 'LOT-B',
    manufactureDate: '2024-05-02',
    expiryDate: '2029-05-31',
    notes: 'Aynı ürünün 2. partisi — TEK ürün, İKİ parti oluşur',
  });
  ws.addRow({
    name: 'Örnek Cerrahi Motor',
    category: 'equipment',
    unit: 'piece',
    trackingType: 'SERIALIZED',
    openingStock: 1,
    unitCost: 48000,
    // Check-digit-valid GTIN-14. Every example GTIN in this template is
    // verified by inventoryImportTemplateV2.test.ts, which re-imports the
    // template's own rows: an example the importer would refuse is worse than
    // no example, because the operator copies it.
    gtin: '08056691012381',
    serialNumber: 'SN-000001',
    notes: 'Bir satır = bir fiziksel birim',
  });

  const categoryListFormula = `"${INVENTORY_CATEGORY_KEYS.join(',')}"`;
  const unitListFormula = `"${INVENTORY_UNIT_KEYS.join(',')}"`;
  const trackingListFormula = `"${INVENTORY_TRACKING_TYPES.join(',')}"`;
  const columnLetter = (key: string) => {
    const index = TEMPLATE_COLUMNS.findIndex((c) => c.key === key);
    return String.fromCharCode('A'.charCodeAt(0) + index);
  };
  const categoryCol = columnLetter('category');
  const unitCol = columnLetter('unit');
  const trackingCol = columnLetter('trackingType');
  const dateCols = [columnLetter('manufactureDate'), columnLetter('expiryDate')];
  const textCols = [columnLetter('gtin'), columnLetter('lotNumber'), columnLetter('serialNumber'), columnLetter('barcode')];

  for (let rowNum = 2; rowNum <= 200; rowNum++) {
    ws.getCell(`${categoryCol}${rowNum}`).dataValidation = {
      type: 'list',
      allowBlank: false,
      formulae: [categoryListFormula],
      showErrorMessage: true,
      errorTitle: 'Geçersiz kategori',
      error: `Lütfen listeden bir kategori seçin: ${INVENTORY_CATEGORY_KEYS.join(', ')}`,
    };
    ws.getCell(`${unitCol}${rowNum}`).dataValidation = {
      type: 'list',
      allowBlank: false,
      formulae: [unitListFormula],
      showErrorMessage: true,
      errorTitle: 'Geçersiz birim',
      error: `Lütfen listeden bir birim seçin: ${INVENTORY_UNIT_KEYS.join(', ')}`,
    };
    ws.getCell(`${trackingCol}${rowNum}`).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [trackingListFormula],
      showErrorMessage: true,
      errorTitle: 'Geçersiz takip yöntemi',
      error: `Lütfen listeden bir takip yöntemi seçin: ${INVENTORY_TRACKING_TYPES.join(', ')}`,
    };
    // GTIN/lot/serial/barcode are IDENTIFIERS, not numbers: without '@' Excel
    // turns 07630031743299 into 7.63003E+12 and strips the leading zero, and
    // the importer would then refuse a GTIN the operator typed correctly.
    for (const col of [...dateCols, ...textCols]) {
      ws.getCell(`${col}${rowNum}`).numFmt = '@';
    }
  }

  const wsInfo = wb.addWorksheet('Talimatlar');
  wsInfo.getColumn(1).width = 104;
  const lines: [string, boolean?][] = [
    ['Stok Excel Şablonu (v2) — Kullanım Talimatları', true],
    [''],
    ['Zorunlu Alanlar', true],
    ['  • name          — Malzeme adı (boş bırakılamaz)'],
    [`  • category      — ${INVENTORY_CATEGORY_KEYS.join(' / ')} (hücredeki açılır listeden seçilebilir)`],
    [`  • unit          — ${INVENTORY_UNIT_KEYS.join(' / ')} (hücredeki açılır listeden seçilebilir)`],
    [''],
    ['Takip Yöntemi (trackingType)', true],
    ['  Bu sürümde ÜÇ takip yöntemi de desteklenir. Boş bırakılırsa QUANTITY varsayılır.'],
    ['  • QUANTITY   — Adet bazlı sarf malzeme. Lot / seri / tarih sütunları BOŞ olmalıdır.'],
    ['  • LOT        — Parti (lot) bazlı izlenebilirlik. Açılış stoğu girilen her satırda lotNumber ve expiryDate ZORUNLUDUR.'],
    ['  • SERIALIZED — Her fiziksel birim kendi seri numarasıyla izlenir. BİR SATIR = BİR FİZİKSEL BİRİM.'],
    ['  • Takip yöntemi, eşleşen mevcut kalemin takip yöntemiyle AYNI olmalıdır; farklıysa satır reddedilir.'],
    [''],
    ['Ürün Kimliği Sütunları', true],
    ['  • barcode  — Eski serbest metin barkod / stok kodu. Benzersizlik garantisi yoktur.'],
    ['  • gtin     — GS1/UDI ürün kimliği (DataMatrix AI 01). GTIN-8/12/13/14 kabul edilir, kontrol hanesi doğrulanır'],
    ['               ve GTIN-14 olarak saklanır. Okutulan bir DataMatrix ile elle yazılan GTIN aynı ürüne düşer.'],
    ['               Hücre metin (@) biçimlidir: baştaki sıfırlar korunur.'],
    [''],
    ['İzlenebilirlik Sütunları (parti / birim düzeyi)', true],
    ['  • lotNumber       — Parti/lot numarası (GS1 AI 10). En fazla 20 karakter. Ürünün değil, PARTİNİN özelliğidir.'],
    ['  • manufactureDate — Üretim tarihi (GS1 AI 11). YYYY-MM-DD biçiminde, örn. 2023-11-01.'],
    ['  • expiryDate      — Son kullanma tarihi (GS1 AI 17). YYYY-MM-DD biçiminde, örn. 2028-10-31.'],
    ['  • serialNumber    — Üretici seri numarası (GS1 AI 21). En fazla 20 karakter. Yalnızca SERIALIZED satırlarda.'],
    ['  • Tarihler YALNIZCA YYYY-MM-DD biçiminde kabul edilir. 31.10.2028 veya 10/31/2028 gibi yerel biçimler reddedilir.'],
    ['  • expiryDate, manufactureDate tarihinden önce olamaz.'],
    ['  • Seri numaraları hiçbir şekilde değiştirilmez (yalnızca baş/son boşluk temizlenir); büyük/küçük harf korunur.'],
    [''],
    ['Aynı Ürünün Birden Fazla Partisi', true],
    ['  • Aynı ürünü farklı partilerle içe aktarmak için AYNI ürün kimliğiyle (gtin veya barcode) BİRDEN FAZLA SATIR yazın.'],
    ['  • Örnek: gtin 07630031743299 · LOT-A · 10 adet ve gtin 07630031743299 · LOT-B · 20 adet'],
    ['  • Sonuç: 1 stok kalemi, 2 parti, toplam 30 adet. İki ayrı ürün OLUŞMAZ.'],
    ['  • SERIALIZED ürünlerde her fiziksel birim için ayrı bir satır yazın; bir satır birden fazla seri numarasını temsil edemez.'],
    [''],
    ['Eşleştirme (Mevcut Ürün Bulma) Sırası', true],
    ['  1. gtin doluysa — GTIN ile eşleşen kalem aranır (klinik içinde benzersizdir).'],
    ['  2. gtin boş, barcode doluysa — barkod ile eşleşen kalem aranır.'],
    ['  3. İkisi de boşsa — isim (büyük/küçük harf ve fazla boşluk duyarsız) ile eşleşen kalem aranır.'],
    ['  • Birden fazla kalemle eşleşen satır İÇE AKTARILMAZ; önizlemede belirsiz eşleşme hatası verilir.'],
    ['  • gtin dolu ama hiçbir kaleme tanımlı değilse ve aynı barkod/isimde GTIN\'siz bir kalem varsa satır reddedilir:'],
    ['    önce mevcut kaleme GTIN tanımlayın, sonra tekrar içe aktarın. (Aynı ürünün ikiye bölünmesini önler.)'],
    ['  • Eşleştirme YALNIZCA seçili klinik içinde yapılır. İçe aktarma hiçbir zaman klinik sınırını aşmaz.'],
    [''],
    ['Önizlemede Görünen İşlemler', true],
    ['  • CREATE_PRODUCT                            — Yeni stok kalemi oluşturulur.'],
    ['  • CREATE_PRODUCT_AND_BATCH                  — Yeni kalem + ilk parti oluşturulur.'],
    ['  • CREATE_PRODUCT_AND_SERIALIZED_UNIT        — Yeni kalem + ilk fiziksel birim oluşturulur.'],
    ['  • ADD_BATCH_TO_EXISTING_PRODUCT             — Mevcut kaleme yeni parti eklenir.'],
    ['  • ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT   — Mevcut kaleme yeni fiziksel birim eklenir.'],
    ['  • SKIP_DUPLICATE                            — Bu parti zaten kayıtlı; hiçbir şey yazılmaz.'],
    [''],
    ['Kurallar', true],
    ['  • QUANTITY satırları yalnızca YENİ stok kalemi oluşturur — mevcut bir kalemi güncellemez veya stoğunu artırmaz.'],
    ['  • QUANTITY satırlarında barcode doluysa aynı barkodlu kalem varsa satır reddedilir; barcode boşsa aynı isim kontrol edilir.'],
    ['  • Aynı dosyayı tekrar yüklemek stoğu ikiye katlamaz: kayıtlı bir parti SKIP_DUPLICATE olarak atlanır,'],
    ['    kayıtlı bir seri numarası ise hata verir, QUANTITY satırları ise yinelenen olarak reddedilir.'],
    ['  • Bir satırın tüm yazma işlemleri tek bir veritabanı işlemi içindedir: yarım kalmış ürün/parti oluşmaz.'],
    ['  • Açılış stoğu, ilgili stok kaleminin İşlem Geçmişi\'nde bir "Giriş" hareketi olarak görünür.'],
    ['  • Eski (v1) 10 sütunlu QUANTITY şablonları geçerliliğini korur — yeni sütunlar isteğe bağlıdır.'],
    ['  • Maksimum 500 satır içe aktarılabilir.'],
  ];
  lines.forEach(([text, bold], i) => {
    const row = wsInfo.getRow(i + 1);
    row.getCell(1).value = text;
    if (bold) row.getCell(1).font = { bold: true, size: text === lines[0][0] ? 13 : undefined };
  });

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}
