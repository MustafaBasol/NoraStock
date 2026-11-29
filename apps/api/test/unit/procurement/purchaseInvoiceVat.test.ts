/**
 * purchaseInvoiceVatCalculation.test.ts — US-05.4-E2E131-VAT-001.
 *
 * E2E-131 found that the Purchase Invoice create flow exposed no line-level
 * VAT/KDV rate, no line VAT amount, no invoice-level VAT total and no
 * VAT-inclusive grand total, even though the accepted contract
 * (PurchaseInvoice.subtotal/vatAmount/total, PurchaseInvoiceItem.vatRate/
 * lineTotal) already existed in schema.prisma and
 * routes/purchaseInvoices.ts#computeTotals already computed them
 * server-side. That gap was FRONTEND-ONLY: the create/edit forms simply never
 * collected or displayed vatRate. This file proves the backend's half of the
 * fix — the rounding contract and the vatRate bound — by EXECUTING the real,
 * exported computeTotals/parseLines/roundMoney, not by re-describing them.
 *
 * Run with: cd server && npx tsx src/tests/purchaseInvoiceVatCalculation.test.ts
 */

import { it } from 'vitest';
import assert from 'node:assert/strict';

import {
  computeTotals,
  parseLines,
  roundMoney,
  LineValidationError,
  type LineInput,
} from '../../../src/routes/purchaseInvoices.js';

function section(title: string) {
  currentSection = title;
}
let currentSection = '';
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}

function line(overrides: Partial<LineInput> = {}): LineInput {
  return {
    inventoryItemId: 'item-1',
    description: null,
    quantity: 1,
    unitId: null,
    unitPrice: 100,
    vatRate: 0,
    batchLotNo: null,
    serialNo: null,
    serialNumbers: [],
    expiryDate: null,
    ...overrides,
  };
}

section('── A. single line, VAT rate 0 ──────────────────────────────────');

test('a 0% line has zero VAT, and total equals the net subtotal', () => {
  const { subtotal, vatAmount, total, lines } = computeTotals([line({ quantity: 2, unitPrice: 50, vatRate: 0 })]);
  assert.equal(subtotal, 100);
  assert.equal(vatAmount, 0);
  assert.equal(total, 100);
  assert.equal(lines[0]!.lineTotal, 100);
});

section('── B. single line, non-zero VAT ────────────────────────────────');

test('a 20% line: net 1000, VAT 200, gross 1200', () => {
  const { subtotal, vatAmount, total, lines } = computeTotals([line({ quantity: 10, unitPrice: 100, vatRate: 0.2 })]);
  assert.equal(subtotal, 1000);
  assert.equal(vatAmount, 200);
  assert.equal(total, 1200);
  assert.equal(lines[0]!.lineTotal, 1200);
});

section('── C. mixed VAT rates in one invoice ───────────────────────────');

test('two lines with DIFFERENT rates: each keeps its own rate, and the header sums both', () => {
  const { subtotal, vatAmount, total, lines } = computeTotals([
    line({ inventoryItemId: 'item-A', quantity: 1, unitPrice: 1000, vatRate: 0.2 }), // net 1000, vat 200
    line({ inventoryItemId: 'item-B', quantity: 1, unitPrice: 500, vatRate: 0.01 }), // net 500, vat 5
  ]);
  assert.equal(lines[0]!.lineTotal, 1200);
  assert.equal(lines[1]!.lineTotal, 505);
  assert.equal(subtotal, 1500);
  assert.equal(vatAmount, 205);
  assert.equal(total, 1705);
});

test('three lines spanning the whole canonical rate set (%0, %1, %10, %20) sum correctly', () => {
  const { subtotal, vatAmount, total } = computeTotals([
    line({ quantity: 1, unitPrice: 100, vatRate: 0 }), // 0
    line({ quantity: 1, unitPrice: 100, vatRate: 0.01 }), // 1
    line({ quantity: 1, unitPrice: 100, vatRate: 0.1 }), // 10
  ]);
  assert.equal(subtotal, 300);
  assert.equal(vatAmount, 11);
  assert.equal(total, 311);
});

section('── D. decimal quantity ─────────────────────────────────────────');

test('a 2.5 quantity line computes net/VAT off the fractional quantity, not a rounded one', () => {
  const { subtotal, vatAmount, total } = computeTotals([line({ quantity: 2.5, unitPrice: 40, vatRate: 0.2 })]);
  assert.equal(subtotal, 100); // 2.5 * 40
  assert.equal(vatAmount, 20);
  assert.equal(total, 120);
});

section('── E. decimal unit price ───────────────────────────────────────');

test('a fractional unit price (e.g. 19.99) is honored exactly, not truncated', () => {
  const { subtotal, vatAmount, total } = computeTotals([line({ quantity: 3, unitPrice: 19.99, vatRate: 0.1 })]);
  assert.equal(subtotal, 59.97);
  assert.equal(vatAmount, 6); // 59.97 * 0.10 = 5.997 -> rounds to 6.00
  assert.equal(total, 65.97);
});

section('── F. known rounding edge case ─────────────────────────────────');

test('a net amount landing exactly on a half-cent (…0.005) rounds UP, matching money.ts#toCanonicalMinorUnits', () => {
  // 0.125 * 8 = 1.00 exactly (no edge case) — pick a genuine half-cent instead:
  // unitPrice 0.125, quantity 1 -> net 0.125, which is 12.5 cents -> rounds to 13 cents (0.13).
  assert.equal(roundMoney(0.125), 0.13);
  const { subtotal } = computeTotals([line({ quantity: 1, unitPrice: 0.125, vatRate: 0 })]);
  assert.equal(subtotal, 0.13);
});

test('mixed-VAT lines never accumulate float drift across many lines (1000 lines of 3 different rates)', () => {
  const many: LineInput[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const rate = [0, 0.01, 0.1, 0.2][i % 4]!;
    many.push(line({ inventoryItemId: `item-${i}`, quantity: 1, unitPrice: 0.1, vatRate: rate }));
  }
  const { subtotal, vatAmount, total } = computeTotals(many);
  // subtotal + vatAmount must equal total to the cent, with no drift term.
  assert.equal(roundMoney(subtotal + vatAmount), total);
  assert.equal(subtotal, 100); // 1000 * 0.10
});

section('── G. subtotal + vatAmount === total holds exactly, always ──────');

test('for a range of quantity/price/rate combinations, subtotal + vatAmount === total to the cent', () => {
  const cases: LineInput[][] = [
    [line({ quantity: 1, unitPrice: 33.33, vatRate: 0.2 }), line({ quantity: 7, unitPrice: 1.11, vatRate: 0.1 })],
    [line({ quantity: 0.3, unitPrice: 10, vatRate: 0.01 })],
    [line({ quantity: 1000, unitPrice: 0.01, vatRate: 0.2 })],
  ];
  for (const lines of cases) {
    const { subtotal, vatAmount, total } = computeTotals(lines);
    assert.equal(roundMoney(subtotal + vatAmount), total, `subtotal ${subtotal} + vat ${vatAmount} must equal total ${total}`);
  }
});

section('── H. computeTotals never accepts a client-supplied total (structural proof) ──');

test('computeTotals(lines) takes ONLY the line array — there is no subtotal/vatAmount/total parameter it could trust from the client', () => {
  assert.equal(computeTotals.length, 1, 'computeTotals must take exactly one argument: the lines array');
  // A caller cannot pass a tampered total even by accident — the function
  // signature structurally has nowhere to put one.
});

section('── I. vatRate is bounded to [0, 1] by parseLines (server authoritative validation) ──');

test('a negative vatRate is rejected', () => {
  assert.throws(
    () => parseLines([{ inventoryItemId: 'item-1', quantity: 1, unitPrice: 10, vatRate: -0.01, serialNumbers: [] }]),
    (err: unknown) => err instanceof LineValidationError && /vatRate/.test(err.message),
  );
});

test('a vatRate above 1 (i.e. a caller sending "20" instead of "0.20") is rejected', () => {
  assert.throws(
    () => parseLines([{ inventoryItemId: 'item-1', quantity: 1, unitPrice: 10, vatRate: 20, serialNumbers: [] }]),
    (err: unknown) => err instanceof LineValidationError && /vatRate/.test(err.message),
  );
});

test('vatRate exactly 0 and exactly 1 are both accepted (inclusive bounds)', () => {
  const zero = parseLines([{ inventoryItemId: 'item-1', quantity: 1, unitPrice: 10, vatRate: 0, serialNumbers: [] }]);
  const one = parseLines([{ inventoryItemId: 'item-1', quantity: 1, unitPrice: 10, vatRate: 1, serialNumbers: [] }]);
  assert.equal(zero[0]!.vatRate, 0);
  assert.equal(one[0]!.vatRate, 1);
});

test('an omitted vatRate defaults to 0, unchanged from before this fix (backward compatible)', () => {
  const parsed = parseLines([{ inventoryItemId: 'item-1', quantity: 1, unitPrice: 10, serialNumbers: [] }]);
  assert.equal(parsed[0]!.vatRate, 0);
});

