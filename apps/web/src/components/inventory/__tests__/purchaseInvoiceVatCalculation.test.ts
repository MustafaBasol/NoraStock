/**
 * purchaseInvoiceVatCalculation.test.ts — US-05.4-E2E131-VAT-001.
 *
 * Pure-logic coverage for the VAT/KDV preview calculations added to
 * purchaseInvoiceLines.ts (lineVatAmount, lineGrossTotal, invoiceVatTotal,
 * invoiceGrandTotal, PURCHASE_INVOICE_VAT_RATES, DEFAULT_VAT_RATE). This
 * preview is no longer an approximation — US-05.4-E2E131-VAT-001-R1 made it
 * apply the EXACT SAME cent-rounding contract as the backend's authoritative
 * routes/purchaseInvoices.ts#computeTotals (via utils/money.ts, imported by
 * both), so section "── Rounding parity with backend computeTotals" below
 * asserts the SAME edge cases server/src/tests/purchaseInvoiceVatCalculation.test.ts
 * asserts against the real backend function — a divergence between the two
 * files would fail exactly one of them.
 *
 * Run with: tsx src/components/inventory/__tests__/purchaseInvoiceVatCalculation.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';

import {
  lineVatAmount,
  lineGrossTotal,
  lineSubtotal,
  grandTotal,
  invoiceVatTotal,
  invoiceGrandTotal,
  vatRateOptionsFor,
  PURCHASE_INVOICE_VAT_RATES,
  DEFAULT_VAT_RATE,
} from '../purchaseInvoiceLines';
import { roundMoney } from '../../../utils/money';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ ${name}`);
    console.error(`     ${err?.message ?? err}`);
    failed++;
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

section('── PURCHASE_INVOICE_VAT_RATES / DEFAULT_VAT_RATE ─────────────────');

await test('the canonical rate set is exactly the current TR KDV regime: 0%, 1%, 10%, 20%', () => {
  assert.deepEqual([...PURCHASE_INVOICE_VAT_RATES], [0, 0.01, 0.1, 0.2]);
});

await test('DEFAULT_VAT_RATE is one of the canonical rates (the standard %20)', () => {
  assert.ok(PURCHASE_INVOICE_VAT_RATES.includes(DEFAULT_VAT_RATE));
  assert.equal(DEFAULT_VAT_RATE, 0.2);
});

section('── lineVatAmount / lineGrossTotal ─────────────────────────────────');

await test('a blank quantity or price makes the VAT amount and gross total null, mirroring lineSubtotal', () => {
  assert.equal(lineVatAmount({ quantity: '3', unitPrice: '', vatRate: 0.2 }), null);
  assert.equal(lineGrossTotal({ quantity: '', unitPrice: '5', vatRate: 0.2 }), null);
});

await test('a 0% line has zero VAT and a gross total equal to its net', () => {
  assert.equal(lineVatAmount({ quantity: '4', unitPrice: '25', vatRate: 0 }), 0);
  assert.equal(lineGrossTotal({ quantity: '4', unitPrice: '25', vatRate: 0 }), 100);
});

await test('a 10% line: net 100, VAT 10, gross 110', () => {
  assert.equal(lineVatAmount({ quantity: '10', unitPrice: '10', vatRate: 0.1 }), 10);
  assert.equal(lineGrossTotal({ quantity: '10', unitPrice: '10', vatRate: 0.1 }), 110);
});

await test('unitPrice "0" (a real zero price, not blank) still computes a real zero VAT, not null', () => {
  assert.equal(lineVatAmount({ quantity: '3', unitPrice: '0', vatRate: 0.2 }), 0);
  assert.equal(lineGrossTotal({ quantity: '3', unitPrice: '0', vatRate: 0.2 }), 0);
});

section('── invoiceVatTotal / invoiceGrandTotal — mixed VAT rates ───────────');

await test('mixed rates across lines: each line keeps its own rate, and the invoice sums both', () => {
  const lines = [
    { quantity: '1', unitPrice: '1000', vatRate: 0.2 }, // net 1000, vat 200
    { quantity: '1', unitPrice: '500', vatRate: 0.01 }, // net 500, vat 5
  ];
  assert.equal(grandTotal(lines), 1500);
  assert.equal(invoiceVatTotal(lines), 205);
  assert.equal(invoiceGrandTotal(lines), 1705);
});

await test('an incomplete line contributes 0 to the VAT total, same "computable-so-far" rule as grandTotal', () => {
  const lines = [
    { quantity: '2', unitPrice: '10', vatRate: 0.2 }, // net 20, vat 4
    { quantity: '', unitPrice: '', vatRate: 0.2 }, // not yet computable
  ];
  assert.equal(invoiceVatTotal(lines), 4);
  assert.equal(invoiceGrandTotal(lines), 24);
});

await test('an empty invoice (no lines) has a zero VAT total and a zero grand total', () => {
  assert.equal(invoiceVatTotal([]), 0);
  assert.equal(invoiceGrandTotal([]), 0);
});

section('── Rounding parity with backend computeTotals (US-05.4-E2E131-VAT-001-R1) ──');

await test('a net amount landing exactly on a half-cent (…0.005) rounds UP, matching money.ts#toCanonicalMinorUnits', () => {
  // Same case as server/src/tests/purchaseInvoiceVatCalculation.test.ts section F.
  assert.equal(roundMoney(0.125), 0.13);
  assert.equal(lineSubtotal({ quantity: '1', unitPrice: '0.125' }), 0.13);
});

await test('a fractional unit price (19.99) times a 10% rate: net 59.97, VAT rounds 5.997 up to 6, gross 65.97 — same as the backend for identical inputs', () => {
  const line = { quantity: '3', unitPrice: '19.99', vatRate: 0.1 };
  assert.equal(lineSubtotal(line), 59.97);
  assert.equal(lineVatAmount(line), 6);
  assert.equal(lineGrossTotal(line), 65.97);
});

await test('mixed-VAT lines never accumulate float drift across many lines (1000 lines of 3 different rates) — same stress case as the backend test', () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({
    quantity: '1',
    unitPrice: '0.1',
    vatRate: [0, 0.01, 0.1, 0.2][i % 4]!,
  }));
  const subtotal = grandTotal(many);
  const vatTotal = invoiceVatTotal(many);
  const total = invoiceGrandTotal(many);
  assert.equal(subtotal, 100); // 1000 * 0.10
  assert.equal(roundMoney(subtotal + vatTotal), total);
});

await test('subtotal + vatTotal === grandTotal to the cent, for the same quantity/price/rate combinations the backend test proves this for', () => {
  const cases: Array<Array<{ quantity: string; unitPrice: string; vatRate: number }>> = [
    [
      { quantity: '1', unitPrice: '33.33', vatRate: 0.2 },
      { quantity: '7', unitPrice: '1.11', vatRate: 0.1 },
    ],
    [{ quantity: '0.3', unitPrice: '10', vatRate: 0.01 }],
    [{ quantity: '1000', unitPrice: '0.01', vatRate: 0.2 }],
  ];
  for (const lines of cases) {
    const subtotal = grandTotal(lines);
    const vatTotal = invoiceVatTotal(lines);
    const total = invoiceGrandTotal(lines);
    assert.equal(roundMoney(subtotal + vatTotal), total, `subtotal ${subtotal} + vat ${vatTotal} must equal total ${total}`);
  }
});

section('── vatRateOptionsFor — historical VAT rate compatibility (US-05.4-E2E131-VAT-001-R1) ──');

await test('a current canonical rate yields exactly the canonical list, unchanged', () => {
  assert.deepEqual(vatRateOptionsFor(0.1), PURCHASE_INVOICE_VAT_RATES);
  assert.deepEqual(vatRateOptionsFor(0), PURCHASE_INVOICE_VAT_RATES);
});

await test('null/undefined (a brand-new line) yields exactly the canonical list', () => {
  assert.deepEqual(vatRateOptionsFor(null), PURCHASE_INVOICE_VAT_RATES);
  assert.deepEqual(vatRateOptionsFor(undefined), PURCHASE_INVOICE_VAT_RATES);
});

await test('a historical pre-2023 rate (8% or 18%) is added as an extra option, in sorted position, without altering the canonical list', () => {
  assert.deepEqual([...vatRateOptionsFor(0.08)], [0, 0.01, 0.08, 0.1, 0.2]);
  assert.deepEqual([...vatRateOptionsFor(0.18)], [0, 0.01, 0.1, 0.18, 0.2]);
  // The canonical constant itself must never be mutated by this call.
  assert.deepEqual([...PURCHASE_INVOICE_VAT_RATES], [0, 0.01, 0.1, 0.2]);
});

// ─── Summary ──────────────────────────────────────────────────────────────
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
