/**
 * inventoryReceiveBatch.vitest.test.ts — EPIC-05-LOT-MOVEMENT-UX-001.
 *
 * Pure-function coverage of buildReceiveBatchPayload: the validation rules
 * a Giriş (stock-in) on a LOT/SERIALIZED item must satisfy before the modal
 * calls POST /inventory/items/:itemId/batches, and exactly which fields
 * survive into the request body.
 */

import { describe, it, expect } from 'vitest';
import { buildReceiveBatchPayload, EMPTY_RECEIVE_BATCH_FORM, type ReceiveBatchFormValues } from '../inventoryReceiveBatch';

const values = (overrides: Partial<ReceiveBatchFormValues> = {}): ReceiveBatchFormValues => ({
  ...EMPTY_RECEIVE_BATCH_FORM,
  ...overrides,
});

describe('EPIC-05-LOT-MOVEMENT-UX-001 — buildReceiveBatchPayload', () => {
  it('LOT: requires a lot number and an expiry date, manufacture date optional', () => {
    expect(buildReceiveBatchPayload('LOT', 3, values(), 'req-1')).toEqual({
      error: 'inventory:itemForm.openingStock.errors.lotRequired',
    });
    expect(
      buildReceiveBatchPayload('LOT', 3, values({ lotNumber: 'L1' }), 'req-1'),
    ).toEqual({ error: 'inventory:itemForm.openingStock.errors.expiryRequired' });
    expect(
      buildReceiveBatchPayload('LOT', 3, values({ lotNumber: 'L1', expiryDate: '2028-01-01' }), 'req-1'),
    ).toEqual({
      payload: { quantity: 3, lotNo: 'L1', expiryDate: '2028-01-01', requestId: 'req-1', reason: 'purchase' },
    });
  });

  it('LOT: a supplied manufacture date is carried into the payload', () => {
    const result = buildReceiveBatchPayload(
      'LOT',
      3,
      values({ lotNumber: 'L1', expiryDate: '2028-01-01', manufactureDate: '2026-01-01' }),
      'req-1',
    );
    expect(result).toEqual({
      payload: { quantity: 3, lotNo: 'L1', manufactureDate: '2026-01-01', expiryDate: '2028-01-01', requestId: 'req-1', reason: 'purchase' },
    });
  });

  it('SERIALIZED: requires a serial number and pins quantity to exactly 1', () => {
    expect(buildReceiveBatchPayload('SERIALIZED', 1, values(), 'req-1')).toEqual({
      error: 'inventory:itemForm.openingStock.errors.serialRequired',
    });
    expect(
      buildReceiveBatchPayload('SERIALIZED', 2, values({ serialNumber: 'SN-1' }), 'req-1'),
    ).toEqual({ error: 'inventory:itemForm.openingStock.errors.serializedQuantityMustBeOne' });
    expect(
      buildReceiveBatchPayload('SERIALIZED', 1, values({ serialNumber: 'SN-1' }), 'req-1'),
    ).toEqual({ payload: { quantity: 1, serialNo: 'SN-1', requestId: 'req-1', reason: 'purchase' } });
  });

  it('rejects a non-positive quantity before any lot/serial rule', () => {
    expect(buildReceiveBatchPayload('LOT', 0, values({ lotNumber: 'L1', expiryDate: '2028-01-01' }), 'req-1')).toEqual({
      error: 'inventory:itemForm.openingStock.errors.quantityInvalid',
    });
    expect(buildReceiveBatchPayload('LOT', -1, values({ lotNumber: 'L1', expiryDate: '2028-01-01' }), 'req-1')).toEqual({
      error: 'inventory:itemForm.openingStock.errors.quantityInvalid',
    });
    expect(buildReceiveBatchPayload('LOT', Number.NaN, values(), 'req-1')).toEqual({
      error: 'inventory:itemForm.openingStock.errors.quantityInvalid',
    });
  });

  it('rejects a non-ISO date and an expiry before manufacture', () => {
    expect(
      buildReceiveBatchPayload('LOT', 3, values({ lotNumber: 'L1', expiryDate: '01/01/2028' }), 'req-1'),
    ).toEqual({ error: 'inventory:itemForm.openingStock.errors.dateFormat' });
    expect(
      buildReceiveBatchPayload(
        'LOT',
        3,
        values({ lotNumber: 'L1', manufactureDate: '2028-01-01', expiryDate: '2026-01-01' }),
        'req-1',
      ),
    ).toEqual({ error: 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture' });
  });

  it('carries an optional unit cost and notes, trimmed, only when non-empty', () => {
    const result = buildReceiveBatchPayload(
      'LOT',
      3,
      values({ lotNumber: 'L1', expiryDate: '2028-01-01', unitCost: '  12.5  ', notes: '  from supplier X  ' }),
      'req-1',
    );
    expect(result).toEqual({
      payload: {
        quantity: 3,
        lotNo: 'L1',
        expiryDate: '2028-01-01',
        unitCost: 12.5,
        notes: 'from supplier X',
        requestId: 'req-1',
        reason: 'purchase',
      },
    });
  });

  it('a LOT item never sends serialNo, even if a serial number was typed', () => {
    // openingStockFields('LOT').serialNumber is false — LOT is never
    // serial-identified, so a stray typed value must not leak into the body.
    const lotResult = buildReceiveBatchPayload(
      'LOT',
      3,
      values({ lotNumber: 'L1', expiryDate: '2028-01-01', serialNumber: 'SN-should-not-leak' }),
      'req-1',
    );
    expect(lotResult).toEqual({ payload: { quantity: 3, lotNo: 'L1', expiryDate: '2028-01-01', requestId: 'req-1', reason: 'purchase' } });
  });

  it('a SERIALIZED item may legitimately carry a lot number too (lot-controlled serial devices)', () => {
    const serialResult = buildReceiveBatchPayload(
      'SERIALIZED',
      1,
      values({ serialNumber: 'SN-1', lotNumber: 'LOT-9' }),
      'req-1',
    );
    expect(serialResult).toEqual({
      payload: { quantity: 1, lotNo: 'LOT-9', serialNo: 'SN-1', requestId: 'req-1', reason: 'purchase' },
    });
  });

  it('the requestId is carried through verbatim, for retry-safe idempotency', () => {
    const result = buildReceiveBatchPayload('LOT', 3, values({ lotNumber: 'L1', expiryDate: '2028-01-01' }), 'stable-key-123');
    expect(result).toMatchObject({ payload: { requestId: 'stable-key-123' } });
  });

  // EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 (BLOCKER 2) — the
  // receive reason (purchase vs. return) must survive into the payload sent
  // to POST /inventory/items/:itemId/batches, and default to 'purchase' when
  // the caller never set it (EMPTY_RECEIVE_BATCH_FORM's default), matching
  // the pre-existing hardcoded server behaviour byte-for-byte.
  it('defaults the receive reason to purchase when unset', () => {
    const result = buildReceiveBatchPayload('LOT', 3, values({ lotNumber: 'L1', expiryDate: '2028-01-01' }), 'req-1');
    expect(result).toEqual({
      payload: { quantity: 3, lotNo: 'L1', expiryDate: '2028-01-01', requestId: 'req-1', reason: 'purchase' },
    });
  });

  it('carries an explicit return reason through to the payload', () => {
    const result = buildReceiveBatchPayload(
      'LOT',
      3,
      values({ lotNumber: 'L1', expiryDate: '2028-01-01', reason: 'return' }),
      'req-1',
    );
    expect(result).toEqual({
      payload: { quantity: 3, lotNo: 'L1', expiryDate: '2028-01-01', requestId: 'req-1', reason: 'return' },
    });
  });
});
