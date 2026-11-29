/**
 * openingStockTraceability.vitest.test.ts — EPIC-05-GS1-UDI-002.
 *
 * The manual form's opening-parcel contract, tested without mounting anything.
 *
 * The assertion that matters most is the OWNERSHIP one: lot, serial and the
 * two dates must appear ONLY under `openingBatch` and never as top-level
 * product fields. A regression there would still create the item and still
 * look right in the form — the damage would only surface later, as a product
 * master carrying one parcel's lot number, or as stock with no batch behind
 * it. So every payload here is checked for what it must NOT contain as well as
 * for what it must.
 */

import { describe, it, expect } from 'vitest';
import {
  EMPTY_OPENING_STOCK,
  buildOpeningStockPayload,
  openingStockFields,
  inferGs1TrackingType,
  seedOpeningStockFromGs1,
  type OpeningStockFormValues,
} from '../openingStockTraceability';
import type { Gs1Parsed } from '../inventoryApiTypes';

const values = (overrides: Partial<OpeningStockFormValues> = {}): OpeningStockFormValues => ({
  ...EMPTY_OPENING_STOCK,
  ...overrides,
});

const PARCEL_KEYS = ['lotNumber', 'serialNumber', 'manufactureDate', 'expiryDate'] as const;

describe('openingStockFields — which fields each tracking mode owns', () => {
  it('QUANTITY offers a quantity and nothing traceable', () => {
    const f = openingStockFields('QUANTITY');
    expect(f.quantity).toBe(true);
    expect(f.lotNumber).toBe(false);
    expect(f.serialNumber).toBe(false);
    expect(f.manufactureDate).toBe(false);
    expect(f.expiryDate).toBe(false);
  });

  it('LOT requires the lot and the expiry, and offers the manufacture date as optional', () => {
    const f = openingStockFields('LOT');
    expect(f.lotNumber).toBe(true);
    expect(f.lotRequired).toBe(true);
    expect(f.expiryDate).toBe(true);
    expect(f.expiryRequired).toBe(true);
    expect(f.manufactureDate).toBe(true);
    expect(f.serialNumber).toBe(false);
    expect(f.quantityFixedToOne).toBe(false);
  });

  it('SERIALIZED requires a serial, pins the quantity to one, and still allows lot/dates', () => {
    const f = openingStockFields('SERIALIZED');
    expect(f.serialNumber).toBe(true);
    expect(f.serialRequired).toBe(true);
    expect(f.quantityFixedToOne).toBe(true);
    // A serialized device is routinely lot-controlled too, and InventoryBatch
    // carries both — refusing them here would lose real package data.
    expect(f.lotNumber).toBe(true);
    expect(f.lotRequired).toBe(false);
    expect(f.manufactureDate).toBe(true);
    expect(f.expiryDate).toBe(true);
  });
});

describe('buildOpeningStockPayload — QUANTITY is unchanged from before this task', () => {
  it('sends a bare currentStock and no openingBatch', () => {
    const result = buildOpeningStockPayload('QUANTITY', values({ quantity: '12' }));
    expect(result).toEqual({ currentStock: 12 });
  });

  it('treats an empty quantity as no opening stock', () => {
    expect(buildOpeningStockPayload('QUANTITY', values())).toEqual({ currentStock: 0 });
    expect(buildOpeningStockPayload('QUANTITY', values({ quantity: '  ' }))).toEqual({ currentStock: 0 });
    expect(buildOpeningStockPayload('QUANTITY', values({ quantity: '0' }))).toEqual({ currentStock: 0 });
  });

  it('rejects a negative or non-numeric quantity', () => {
    expect(buildOpeningStockPayload('QUANTITY', values({ quantity: '-1' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.quantityInvalid',
    });
    expect(buildOpeningStockPayload('QUANTITY', values({ quantity: 'abc' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.quantityInvalid',
    });
  });
});

describe('buildOpeningStockPayload — LOT', () => {
  it('puts every traceability value under openingBatch and NONE on the product', () => {
    const result = buildOpeningStockPayload(
      'LOT',
      values({
        quantity: '10',
        lotNumber: 'AXWW8',
        manufactureDate: '2023-11-01',
        expiryDate: '2028-10-31',
      }),
    );
    expect(result).toEqual({
      currentStock: 0,
      openingBatch: {
        quantity: 10,
        lotNumber: 'AXWW8',
        manufactureDate: '2023-11-01',
        expiryDate: '2028-10-31',
      },
    });
    // The ownership guard: nothing parcel-shaped at the top level.
    for (const key of PARCEL_KEYS) {
      expect(result).not.toHaveProperty(key);
    }
  });

  it('sends currentStock 0 so the item\'s stock has exactly one source of truth', () => {
    const result = buildOpeningStockPayload(
      'LOT',
      values({ quantity: '10', lotNumber: 'L', expiryDate: '2029-01-01' }),
    );
    expect('openingBatch' in result && result.currentStock).toBe(0);
  });

  it('requires the lot when an opening quantity is entered', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '5', expiryDate: '2029-01-01' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.lotRequired',
    });
  });

  it('requires the expiry when an opening quantity is entered', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '5', lotNumber: 'L' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.expiryRequired',
    });
  });

  it('requires NEITHER when the item is opened empty — a catalog entry ahead of the first delivery', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '' }))).toEqual({ currentStock: 0 });
    expect(buildOpeningStockPayload('LOT', values({ quantity: '0' }))).toEqual({ currentStock: 0 });
  });

  it('refuses a non-ISO date rather than guessing it', () => {
    expect(
      buildOpeningStockPayload(
        'LOT',
        values({ quantity: '1', lotNumber: 'L', expiryDate: '31.10.2028' }),
      ),
    ).toEqual({ error: 'inventory:itemForm.openingStock.errors.dateFormat' });
  });

  it('refuses an expiry that precedes the manufacture date', () => {
    expect(
      buildOpeningStockPayload(
        'LOT',
        values({ quantity: '1', lotNumber: 'L', manufactureDate: '2029-01-01', expiryDate: '2028-01-01' }),
      ),
    ).toEqual({ error: 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture' });
  });

  it('accepts an expiry EQUAL to the manufacture date', () => {
    const result = buildOpeningStockPayload(
      'LOT',
      values({ quantity: '1', lotNumber: 'L', manufactureDate: '2028-01-01', expiryDate: '2028-01-01' }),
    );
    expect('openingBatch' in result).toBe(true);
  });

  it('omits an absent manufacture date rather than sending an empty string', () => {
    const result = buildOpeningStockPayload(
      'LOT',
      values({ quantity: '3', lotNumber: 'L', expiryDate: '2029-01-01' }),
    );
    expect('openingBatch' in result && result.openingBatch).not.toHaveProperty('manufactureDate');
  });
});

// ── EPIC-05-LOT-MOVEMENT-UX-001-R2 — production Finding 1 ──────────────────
// A LOT/SERIALIZED item was created with lot/expiry visibly typed into the
// form, yet zero InventoryBatch rows exist for it: the operator left the
// opening quantity blank/zero, and the pre-fix payload builder silently
// dropped every traceability field it had just validated the shape of.
describe('buildOpeningStockPayload — a typed lot/serial with no quantity is refused, never silently dropped', () => {
  it('LOT: typed lotNumber with a BLANK quantity is refused, not silently discarded', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '', lotNumber: 'AXWW8' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity',
    });
  });

  it('LOT: typed expiryDate with quantity "0" is refused, not silently discarded', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '0', expiryDate: '2029-01-01' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity',
    });
  });

  it('SERIALIZED: a typed serialNumber with no quantity is refused, not silently discarded', () => {
    expect(buildOpeningStockPayload('SERIALIZED', values({ quantity: '', serialNumber: 'SN-1' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity',
    });
  });

  it('a manufactureDate alone (no lot/serial/expiry) with no quantity is still refused', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '', manufactureDate: '2024-01-01' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity',
    });
  });

  it('QUANTITY items never trip this refusal — they have no traceability fields to begin with', () => {
    expect(buildOpeningStockPayload('QUANTITY', values({ quantity: '' }))).toEqual({ currentStock: 0 });
  });

  it('truly empty (no quantity, no traceability at all) is still the legitimate empty-catalog-entry case', () => {
    expect(buildOpeningStockPayload('LOT', values({ quantity: '' }))).toEqual({ currentStock: 0 });
    expect(buildOpeningStockPayload('SERIALIZED', values({ quantity: '0' }))).toEqual({ currentStock: 0 });
  });
});

describe('buildOpeningStockPayload — SERIALIZED', () => {
  it('accepts exactly one unit with its serial', () => {
    const result = buildOpeningStockPayload('SERIALIZED', values({ quantity: '1', serialNumber: 'SN-1' }));
    expect(result).toEqual({ currentStock: 0, openingBatch: { quantity: 1, serialNumber: 'SN-1' } });
  });

  it('REFUSES more than one unit — a serial cannot stand for N units', () => {
    expect(buildOpeningStockPayload('SERIALIZED', values({ quantity: '3', serialNumber: 'SN-1' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.serializedQuantityMustBeOne',
    });
  });

  it('requires the serial when a unit is being created', () => {
    expect(buildOpeningStockPayload('SERIALIZED', values({ quantity: '1' }))).toEqual({
      error: 'inventory:itemForm.openingStock.errors.serialRequired',
    });
  });

  it('does not require a serial when the item is opened empty', () => {
    expect(buildOpeningStockPayload('SERIALIZED', values({ quantity: '' }))).toEqual({ currentStock: 0 });
  });

  it('carries lot and dates alongside the serial when the package has them', () => {
    const result = buildOpeningStockPayload(
      'SERIALIZED',
      values({
        quantity: '1',
        serialNumber: 'SN-1',
        lotNumber: 'L9',
        manufactureDate: '2024-01-01',
        expiryDate: '2030-01-01',
      }),
    );
    expect(result).toEqual({
      currentStock: 0,
      openingBatch: {
        quantity: 1,
        lotNumber: 'L9',
        manufactureDate: '2024-01-01',
        expiryDate: '2030-01-01',
        serialNumber: 'SN-1',
      },
    });
  });

  it('preserves the serial EXACTLY — only surrounding whitespace is trimmed', () => {
    const result = buildOpeningStockPayload(
      'SERIALIZED',
      values({ quantity: '1', serialNumber: '  SN/00-1a  ' }),
    );
    expect('openingBatch' in result && result.openingBatch?.serialNumber).toBe('SN/00-1a');
  });
});

// ── EPIC-05-GS1-UDI-002-R2 — GS1 scan -> new-product continuation ───────────

const gs1 = (overrides: Partial<Gs1Parsed> = {}): Gs1Parsed => ({
  gtin: '07630031743299',
  lot: null,
  manufactureDate: null,
  expiryDate: null,
  serial: null,
  unsupportedAi: null,
  ...overrides,
});

describe('inferGs1TrackingType — the ONLY three signals this may key on', () => {
  it('no context at all -> QUANTITY (the pre-existing default)', () => {
    expect(inferGs1TrackingType(null)).toBe('QUANTITY');
    expect(inferGs1TrackingType(undefined)).toBe('QUANTITY');
  });

  it('GTIN only -> QUANTITY', () => {
    expect(inferGs1TrackingType(gs1())).toBe('QUANTITY');
  });

  it('a lot (AI 10) alone -> LOT', () => {
    expect(inferGs1TrackingType(gs1({ lot: 'MFGP2' }))).toBe('LOT');
  });

  it('a manufacture date (AI 11) alone, with no lot -> LOT', () => {
    expect(inferGs1TrackingType(gs1({ manufactureDate: '2025-03-24T00:00:00.000Z' }))).toBe('LOT');
  });

  it('an expiry (AI 17) alone, with no lot -> LOT', () => {
    expect(inferGs1TrackingType(gs1({ expiryDate: '2030-03-23T00:00:00.000Z' }))).toBe('LOT');
  });

  it('a serial (AI 21) -> SERIALIZED, even with no lot/dates at all', () => {
    expect(inferGs1TrackingType(gs1({ serial: 'SN-1' }))).toBe('SERIALIZED');
  });

  it('serial WINS over a lot/dates also present on the same package', () => {
    expect(
      inferGs1TrackingType(gs1({ serial: 'SN-1', lot: 'L1', manufactureDate: '2024-01-01T00:00:00.000Z', expiryDate: '2029-01-01T00:00:00.000Z' })),
    ).toBe('SERIALIZED');
  });

  it('the EXACT production package (ClickUp 869eycv9g) infers LOT', () => {
    expect(
      inferGs1TrackingType(
        gs1({ gtin: '07630031707048', lot: 'MFGP2', manufactureDate: '2025-03-24T00:00:00.000Z', expiryDate: '2030-03-23T00:00:00.000Z' }),
      ),
    ).toBe('LOT');
  });
});

describe('seedOpeningStockFromGs1 — the parcel default, never the quantity', () => {
  it('no context at all -> EMPTY_OPENING_STOCK, unchanged', () => {
    expect(seedOpeningStockFromGs1(null)).toEqual(EMPTY_OPENING_STOCK);
    expect(seedOpeningStockFromGs1(undefined)).toEqual(EMPTY_OPENING_STOCK);
  });

  it('quantity is ALWAYS blank, regardless of what the package carries — it is operator-entered', () => {
    const seeded = seedOpeningStockFromGs1(gs1({ lot: 'MFGP2', expiryDate: '2030-03-23T00:00:00.000Z' }));
    expect(seeded.quantity).toBe('');
  });

  it('carries lot/serial through verbatim and converts the dates to a calendar day (not a raw ISO slice)', () => {
    const seeded = seedOpeningStockFromGs1(
      gs1({ lot: 'MFGP2', serial: 'SN-1', manufactureDate: '2025-03-24T00:00:00.000Z', expiryDate: '2030-03-23T00:00:00.000Z' }),
    );
    expect(seeded).toEqual({
      quantity: '',
      lotNumber: 'MFGP2',
      manufactureDate: '2025-03-24',
      expiryDate: '2030-03-23',
      serialNumber: 'SN-1',
    });
  });

  it('an absent field seeds an empty string, never a fabricated value', () => {
    expect(seedOpeningStockFromGs1(gs1({ lot: 'MFGP2' }))).toEqual({
      quantity: '',
      lotNumber: 'MFGP2',
      manufactureDate: '',
      expiryDate: '',
      serialNumber: '',
    });
  });
});
