// Ported from NoraMedi server/src/tests/inventoryTraceabilityInput.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryTraceabilityInput.test.ts — EPIC-05-GS1-UDI-002.
 *
 * The canonical traceability-input contract shared by manual entry and Excel
 * import, and — the part that matters most — its PARITY with what the GS1
 * scan path produces for the same package.
 *
 * Run with: cd server && npx tsx src/tests/inventoryTraceabilityInput.test.ts
 *
 * The parity section is not decoration. A scanned lot and a typed lot are the
 * same physical parcel, and if the two paths disagree by a timezone hour or a
 * case fold, FEFO ordering, the expiry report and the recall query all read
 * one of them wrong — silently, and only for the parcels that happened to be
 * entered by the other route. So every assertion there compares this module's
 * output to `parseGs1ElementString`'s output on the SAME data, rather than to
 * a hand-written expected value that could drift with either side.
 */

import assert from 'node:assert/strict';
import { test, section } from './_harness.js';
import {
  GS1_MAX_LOT_LENGTH,
  GS1_MAX_SERIAL_LENGTH,
  normalizeProductIdentityInput,
  normalizeProductNameKey,
  normalizeTraceabilityInput,
  parseTraceabilityDate,
} from '../../../src/services/inventory/traceabilityInput.js';
import {
  GS1_GROUP_SEPARATOR,
  gtinCheckDigit,
  parseGs1ElementString,
} from '../../../src/services/inventory/gs1.js';




const GS = GS1_GROUP_SEPARATOR;
const withCheck = (body: string) => body + String(gtinCheckDigit(body));

/** Unwraps a successful result, failing loudly (not silently) otherwise. */
function ok<T>(result: { ok: true; value: T } | { ok: false; errors: unknown[] }): T {
  assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`);
  return (result as { ok: true; value: T }).value;
}

function codes(result: { ok: boolean; errors?: { code: string }[] }): string[] {
  assert.equal(result.ok, false, 'expected a refusal');
  return (result.errors ?? []).map((e) => e.code);
}

section('── Dates: only unambiguous ISO is accepted ─────────────────────');

await test('a bare ISO calendar date becomes UTC midnight of that day', () => {
  const r = parseTraceabilityDate('2028-10-31');
  assert.ok(r.ok);
  assert.equal(r.date!.toISOString(), '2028-10-31T00:00:00.000Z');
});

await test('a full ISO instant is truncated to its UTC calendar day (scan round-trip is lossless)', () => {
  const r = parseTraceabilityDate('2028-10-31T00:00:00.000Z');
  assert.ok(r.ok);
  assert.equal(r.date!.toISOString(), '2028-10-31T00:00:00.000Z');
});

await test('an empty / absent value is "not supplied", not an error', () => {
  for (const raw of ['', '   ', null, undefined]) {
    const r = parseTraceabilityDate(raw);
    assert.ok(r.ok, `expected ${JSON.stringify(raw)} to be accepted as absent`);
    assert.equal(r.date, null);
  }
});

await test('a locale date is REFUSED rather than guessed', () => {
  for (const raw of ['31.10.2028', '10/31/2028', '31/10/2028', '2028', 'Oct 31 2028', '45231']) {
    assert.equal(parseTraceabilityDate(raw).ok, false, `${raw} must be refused`);
  }
});

await test('an impossible calendar day is refused, not rolled into the next month', () => {
  // Date.UTC(2026, 1, 30) silently becomes 2 March. If that reached storage,
  // an expiry would slide forward two days with no error anywhere.
  assert.equal(parseTraceabilityDate('2026-02-30').ok, false);
  assert.equal(parseTraceabilityDate('2026-13-01').ok, false);
  assert.equal(parseTraceabilityDate('2026-00-10').ok, false);
  assert.equal(parseTraceabilityDate('2026-04-31').ok, false);
});

await test('a real leap day is accepted', () => {
  const r = parseTraceabilityDate('2028-02-29');
  assert.ok(r.ok);
  assert.equal(r.date!.toISOString(), '2028-02-29T00:00:00.000Z');
});

section('── Product identity ────────────────────────────────────────────');

await test('a GTIN-13 is canonicalized to zero-padded GTIN-14', () => {
  const ean13 = withCheck('401234567890');
  const value = ok(normalizeProductIdentityInput({ gtin: ean13 }));
  assert.equal(value.gtin, `0${ean13}`);
  assert.equal(value.gtin!.length, 14);
});

await test('a bad check digit is refused, never stored', () => {
  const bad = withCheck('0401234567890').slice(0, -1) + '0';
  const result = normalizeProductIdentityInput({ gtin: bad });
  assert.deepEqual(codes(result), ['GTIN_INVALID']);
});

await test('barcode is trimmed and otherwise left exactly as typed', () => {
  const value = ok(normalizeProductIdentityInput({ barcode: '  Ab-01_x  ' }));
  assert.equal(value.barcode, 'Ab-01_x');
});

await test('an absent gtin/barcode is null, not an error', () => {
  const value = ok(normalizeProductIdentityInput({}));
  assert.deepEqual(value, { barcode: null, gtin: null });
});

section('── Parcel traceability ─────────────────────────────────────────');

await test('lot and serial are trimmed and NOT case-folded or stripped', () => {
  const value = ok(
    normalizeTraceabilityInput({ lotNumber: '  AXWW8 ', serialNumber: ' SN/00-1a ' }),
  );
  assert.equal(value.lotNo, 'AXWW8');
  assert.equal(value.serialNo, 'SN/00-1a', 'a manufacturer serial must survive verbatim');
});

await test('a lot/serial longer than the GS1 field is refused', () => {
  assert.deepEqual(codes(normalizeTraceabilityInput({ lotNumber: 'L'.repeat(GS1_MAX_LOT_LENGTH + 1) })), [
    'LOT_TOO_LONG',
  ]);
  assert.deepEqual(codes(normalizeTraceabilityInput({ serialNumber: 'S'.repeat(GS1_MAX_SERIAL_LENGTH + 1) })), [
    'SERIAL_TOO_LONG',
  ]);
});

await test('a lot/serial of exactly the GS1 maximum is accepted', () => {
  const value = ok(
    normalizeTraceabilityInput({
      lotNumber: 'L'.repeat(GS1_MAX_LOT_LENGTH),
      serialNumber: 'S'.repeat(GS1_MAX_SERIAL_LENGTH),
    }),
  );
  assert.equal(value.lotNo!.length, GS1_MAX_LOT_LENGTH);
  assert.equal(value.serialNo!.length, GS1_MAX_SERIAL_LENGTH);
});

await test('expiry BEFORE manufacture is refused', () => {
  assert.deepEqual(
    codes(normalizeTraceabilityInput({ manufactureDate: '2027-01-01', expiryDate: '2026-12-31' })),
    ['EXPIRY_BEFORE_MANUFACTURE'],
  );
});

await test('expiry EQUAL to manufacture is accepted (real packages print this)', () => {
  const value = ok(normalizeTraceabilityInput({ manufactureDate: '2027-01-01', expiryDate: '2027-01-01' }));
  assert.equal(value.expiryDate!.toISOString(), value.manufactureDate!.toISOString());
});

await test('the cross-field rule is not evaluated when either date is unparseable — the parse error wins', () => {
  const result = normalizeTraceabilityInput({ manufactureDate: '31.10.2028', expiryDate: '2026-01-01' });
  assert.deepEqual(codes(result), ['MANUFACTURE_DATE_INVALID']);
});

await test('every refusal is reported at once, not one at a time', () => {
  const result = normalizeTraceabilityInput({
    lotNumber: 'L'.repeat(GS1_MAX_LOT_LENGTH + 1),
    serialNumber: 'S'.repeat(GS1_MAX_SERIAL_LENGTH + 1),
    manufactureDate: 'nope',
  });
  assert.deepEqual(codes(result).sort(), ['LOT_TOO_LONG', 'MANUFACTURE_DATE_INVALID', 'SERIAL_TOO_LONG']);
});

section('── Name key ────────────────────────────────────────────────────');

await test('the name key is case-insensitive and collapses whitespace', () => {
  assert.equal(normalizeProductNameKey('  Bio   Implant  X '), 'bio implant x');
  assert.equal(normalizeProductNameKey('BIO IMPLANT X'), normalizeProductNameKey('bio implant x'));
});

await test('the name key uses locale-INDEPENDENT lowercasing', () => {
  // Under tr-TR, toLocaleLowerCase('I') is 'ı' (dotless). A server whose
  // locale happened to be Turkish would then key English product names
  // differently from one that was not — a matching bug that only reproduces
  // on some hosts.
  assert.equal(normalizeProductNameKey('IMPLANT'), 'implant');
  assert.notEqual(normalizeProductNameKey('IMPLANT'), 'ımplant');
});

section('── GS1 PARITY: scanned and typed must normalize identically ────');

/**
 * The three product examples from the EPIC-05-GS1-UDI-002 brief, each
 * expressed BOTH as a GS1 element string and as the calendar values an
 * operator would type.
 *
 * ONLY THE FIRST is used verbatim. `07630031743299` carries a correct GS1
 * mod-10 check digit; the brief's other two (`08056691012382`,
 * `07898978024555`) do NOT, and `normalizeGtin` refuses both — see the
 * dedicated test below, which pins that refusal rather than hiding it. Their
 * lot/date values are still exercised here, against a GTIN whose check digit
 * is derived so the fixture cannot silently become invalid.
 */
const PARITY_CASES = [
  { gtin: '07630031743299', lot: 'AXWW8', manufacture: '2023-11-01', expiry: '2028-10-31' },
  { gtin: withCheck('0805669101238'), lot: '01272417024', manufacture: '2024-09-12', expiry: '2029-09-12' },
  { gtin: withCheck('0789897802455'), lot: 'JCXV4', manufacture: '2024-09-13', expiry: '2029-09-12' },
];

const yymmdd = (iso: string) => iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10);

for (const c of PARITY_CASES) {
  await test(`GTIN ${c.gtin} / lot ${c.lot}: scan and manual entry produce identical values`, () => {
    const element = `01${c.gtin}11${yymmdd(c.manufacture)}17${yymmdd(c.expiry)}10${c.lot}${GS}`;
    const scanned = parseGs1ElementString(element, { referenceYear: 2026, datePolicy: 'regulated_healthcare' });
    assert.equal(scanned.status, 'parsed', JSON.stringify(scanned));
    assert.ok(scanned.status === 'parsed');

    const typedIdentity = ok(normalizeProductIdentityInput({ gtin: c.gtin }));
    const typedTrace = ok(
      normalizeTraceabilityInput({
        lotNumber: c.lot,
        manufactureDate: c.manufacture,
        expiryDate: c.expiry,
      }),
    );

    assert.equal(typedIdentity.gtin, scanned.fields.gtin, 'GTIN must match the scanned canonical form');
    assert.equal(typedTrace.lotNo, scanned.fields.lot, 'lot must match');
    assert.equal(
      typedTrace.manufactureDate!.getTime(),
      scanned.fields.manufactureDate!.getTime(),
      'manufacture date must be the SAME INSTANT, not merely the same calendar day',
    );
    assert.equal(
      typedTrace.expiryDate!.getTime(),
      scanned.fields.expiryDate!.getTime(),
      'expiry date must be the SAME INSTANT',
    );
  });

  await test(`GTIN ${c.gtin}: the scan's own ISO output round-trips back through the typed path unchanged`, () => {
    // This is the actual production path when an operator reviews a scanned
    // package in a form: the server hands the client ISO instants, the client
    // hands them back. If the typed parser narrowed them, the round-trip would
    // lose a day.
    const element = `01${c.gtin}17${yymmdd(c.expiry)}`;
    const scanned = parseGs1ElementString(element, { referenceYear: 2026, datePolicy: 'regulated_healthcare' });
    assert.ok(scanned.status === 'parsed');
    const iso = scanned.fields.expiryDate!.toISOString();
    const reparsed = parseTraceabilityDate(iso);
    assert.ok(reparsed.ok);
    assert.equal(reparsed.date!.getTime(), scanned.fields.expiryDate!.getTime());
  });
}

await test('two of the brief\'s three example GTINs fail the GS1 check digit and are REFUSED', () => {
  // Recorded deliberately. `07630031743299` is a well-formed GTIN-14;
  // `08056691012382` and `07898978024555` are not — their mod-10 check digit
  // does not verify, in either the 14-digit reading or as a zero-padded
  // 13-digit one. The correct behaviour for a UDI catalog key is to refuse
  // them rather than store an identifier no scan will ever match, and this
  // test exists so that behaviour cannot be "fixed" into silent acceptance.
  assert.equal(ok(normalizeProductIdentityInput({ gtin: '07630031743299' })).gtin, '07630031743299');
  for (const bad of ['08056691012382', '07898978024555']) {
    assert.deepEqual(codes(normalizeProductIdentityInput({ gtin: bad })), ['GTIN_INVALID'], `${bad} must be refused`);
  }
});

await test('a serialized package parses to the same serial the typed path stores', () => {
  const gtin = withCheck('0763003174329');
  const scanned = parseGs1ElementString(`01${gtin}21SN/00-1a${GS}`, { referenceYear: 2026 });
  assert.ok(scanned.status === 'parsed');
  const typed = ok(normalizeTraceabilityInput({ serialNumber: 'SN/00-1a' }));
  assert.equal(typed.serialNo, scanned.fields.serial);
});

section('── GS1 length parity drift guard ───────────────────────────────');

await test('GS1_MAX_LOT_LENGTH matches the parser\'s ACTUAL AI (10) limit', () => {
  const gtin = withCheck('0763003174329');
  const atLimit = parseGs1ElementString(`01${gtin}10${'L'.repeat(GS1_MAX_LOT_LENGTH)}${GS}`, { referenceYear: 2026 });
  assert.equal(atLimit.status, 'parsed', 'a lot of exactly the mirrored max must still parse');

  const overLimit = parseGs1ElementString(`01${gtin}10${'L'.repeat(GS1_MAX_LOT_LENGTH + 1)}${GS}`, {
    referenceYear: 2026,
  });
  assert.equal(overLimit.status, 'malformed', 'one character more must be rejected BY THE PARSER');
  assert.ok(overLimit.status === 'malformed');
  assert.equal(overLimit.reason, 'FIELD_TOO_LONG');
});

await test('GS1_MAX_SERIAL_LENGTH matches the parser\'s ACTUAL AI (21) limit', () => {
  const gtin = withCheck('0763003174329');
  const atLimit = parseGs1ElementString(`01${gtin}21${'S'.repeat(GS1_MAX_SERIAL_LENGTH)}${GS}`, {
    referenceYear: 2026,
  });
  assert.equal(atLimit.status, 'parsed');

  const overLimit = parseGs1ElementString(`01${gtin}21${'S'.repeat(GS1_MAX_SERIAL_LENGTH + 1)}${GS}`, {
    referenceYear: 2026,
  });
  assert.equal(overLimit.status, 'malformed');
  assert.ok(overLimit.status === 'malformed');
  assert.equal(overLimit.reason, 'FIELD_TOO_LONG');
});

section('── The GS1 parser itself is untouched by this task ─────────────');

await test('DATE_DAY_UNSPECIFIED remains fail-closed under the regulated-healthcare policy', () => {
  const gtin = withCheck('0763003174329');
  const result = parseGs1ElementString(`01${gtin}17281000`, {
    referenceYear: 2026,
    datePolicy: 'regulated_healthcare',
  });
  assert.equal(result.status, 'malformed');
  assert.ok(result.status === 'malformed');
  assert.equal(result.reason, 'DATE_DAY_UNSPECIFIED');
  assert.equal(result.partialFields.gtin, gtin, 'the already-verified GTIN is still recovered');
});

await test('a non-GS1 string is still reported as not_gs1, not as broken GS1', () => {
  assert.equal(parseGs1ElementString('PLAIN-BARCODE-123').status, 'not_gs1');
});

