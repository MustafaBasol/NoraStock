// Ported from NoraMedi server/src/tests/inventoryTrackingTypeContract.test.ts @35fe2b53 — sections A-C (pure trackingType.ts logic; node:assert → vitest, every assertion kept). Sections D (source-grep of routes/inventory.ts) are replaced by behavioural DB tests; E-G (purchasing.ts, custodyLabelPdf.ts, label route) belong to other workstreams.
import {
  INVENTORY_TRACKING_TYPES,
  DEFAULT_TRACKING_TYPE,
  isInventoryTrackingType,
  parseInventoryTrackingType,
  evaluateTrackingTypeTransition,
  planSerializedUnits,
  SerializedUnitPlanError,
} from '../../../src/services/inventory/trackingType.js';
import { it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// vitest adapter for the NoraMedi node:assert scripts: `test`/`section` keep the
// original call shape so every assertion below is carried over verbatim.
let currentSection = '';
const src = (relPath: string) => readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};

section('A. The canonical trackingType enum');

await test('exactly three values, in the documented order', () => {
  assert.deepEqual([...INVENTORY_TRACKING_TYPES], ['QUANTITY', 'LOT', 'SERIALIZED']);
  assert.equal(DEFAULT_TRACKING_TYPE, 'QUANTITY');
});

await test('the schema default matches DEFAULT_TRACKING_TYPE', () => {
  // A drift here means every existing row is silently a different tracking
  // type than this module believes.
  const schema = src('../../../prisma/schema.prisma');
  assert.match(schema, /trackingType\s+String\s+@default\("QUANTITY"\)/);
});

await test('parse accepts exactly the three canonical values', () => {
  for (const value of INVENTORY_TRACKING_TYPES) {
    assert.equal(parseInventoryTrackingType(value), value);
    assert.equal(isInventoryTrackingType(value), true);
  }
});

await test('parse refuses case variants, padded values and free text — it is not a lenient parser', () => {
  // Deliberate: the persisted value is compared with `===` against a string
  // literal in four different files, so a leniently-parsed " quantity " would
  // land in the database and silently match none of them.
  for (const bad of ['quantity', 'Quantity', ' QUANTITY', 'QUANTITY ', 'BATCH', '', 'SERIAL', 'LOTS']) {
    assert.equal(parseInventoryTrackingType(bad), null, `should refuse: ${JSON.stringify(bad)}`);
  }
});

await test('parse refuses non-string values (null, numbers, objects, arrays)', () => {
  for (const bad of [null, undefined, 0, 1, {}, [], true, ['LOT']]) {
    assert.equal(parseInventoryTrackingType(bad), null, `should refuse: ${JSON.stringify(bad)}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('B. Transition safety');

const CLEAN = { batchCount: 0, custodyRecordCount: 0, transactionCount: 0, currentStock: 0 };

await test('a no-op change is always allowed, even on a heavily used item', () => {
  // An idempotent PUT that re-sends the current value must not 409.
  const decision = evaluateTrackingTypeTransition({
    current: 'LOT',
    next: 'LOT',
    batchCount: 12,
    custodyRecordCount: 40,
    transactionCount: 300,
    currentStock: 500,
  });
  assert.equal(decision.ok, true);
});

await test('a brand-new, unused item may change to any of the three types', () => {
  for (const next of INVENTORY_TRACKING_TYPES) {
    for (const current of INVENTORY_TRACKING_TYPES) {
      if (current === next) continue;
      const decision = evaluateTrackingTypeTransition({ current, next, ...CLEAN });
      assert.equal(decision.ok, true, `${current} -> ${next} should be allowed on an unused item`);
    }
  }
});

await test('any batch row blocks the change', () => {
  const decision = evaluateTrackingTypeTransition({ current: 'LOT', next: 'QUANTITY', ...CLEAN, batchCount: 1 });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.refusal, 'TRACKING_TYPE_HAS_BATCHES');
});

await test('a HISTORICAL custody record blocks the change, not only an active one', () => {
  // The count the route takes is deliberately unfiltered by isActive: a
  // consumed parcel still recorded its quantity under the old contract, and
  // its InventoryCustodyEvent history is append-only and permanent.
  const decision = evaluateTrackingTypeTransition({
    current: 'QUANTITY',
    next: 'SERIALIZED',
    ...CLEAN,
    custodyRecordCount: 1,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.refusal, 'TRACKING_TYPE_HAS_CUSTODY');
});

await test('stock movement history blocks the change', () => {
  const decision = evaluateTrackingTypeTransition({
    current: 'QUANTITY',
    next: 'LOT',
    ...CLEAN,
    transactionCount: 1,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.refusal, 'TRACKING_TYPE_HAS_MOVEMENTS');
});

await test('non-zero current stock blocks the change — including NEGATIVE stock', () => {
  for (const currentStock of [0.5, 1, 120, -3]) {
    const decision = evaluateTrackingTypeTransition({ current: 'QUANTITY', next: 'LOT', ...CLEAN, currentStock });
    assert.equal(decision.ok, false, `currentStock ${currentStock} must block`);
    assert.equal(decision.ok === false && decision.refusal, 'TRACKING_TYPE_HAS_STOCK');
  }
});

await test('the refusal is reported in a stable precedence, so the message never flickers', () => {
  // All four conditions true at once: batches are reported first. A caller
  // showing the reason to a user must get the same answer every time.
  const decision = evaluateTrackingTypeTransition({
    current: 'QUANTITY',
    next: 'SERIALIZED',
    batchCount: 3,
    custodyRecordCount: 3,
    transactionCount: 3,
    currentStock: 3,
  });
  assert.equal(decision.ok === false && decision.refusal, 'TRACKING_TYPE_HAS_BATCHES');
});

await test('every refusal carries a non-empty human message', () => {
  const cases = [
    { ...CLEAN, batchCount: 1 },
    { ...CLEAN, custodyRecordCount: 1 },
    { ...CLEAN, transactionCount: 1 },
    { ...CLEAN, currentStock: 1 },
  ];
  for (const extra of cases) {
    const decision = evaluateTrackingTypeTransition({ current: 'QUANTITY', next: 'LOT', ...extra });
    assert.equal(decision.ok, false);
    assert.ok(decision.ok === false && decision.message.length > 20);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('C. Serialized unit planner — N units, each quantity 1');

await test('N supplied serials produce exactly N units, in order, each preserved verbatim', () => {
  const plan = planSerializedUnits({ quantity: 3, serialNumbers: ['SN-A', 'SN-B', 'SN-C'] });
  assert.equal(plan.length, 3);
  assert.deepEqual(plan.map((u) => u.serialNo), ['SN-A', 'SN-B', 'SN-C']);
});

await test('an EMPTY entry means "no manufacturer serial for this unit" — null, never an invented one', () => {
  const plan = planSerializedUnits({ quantity: 4, serialNumbers: ['SN-A', '', '  ', 'SN-D'] });
  assert.equal(plan.length, 4);
  assert.deepEqual(plan.map((u) => u.serialNo), ['SN-A', null, null, 'SN-D']);
  // Nothing that looks like a fabricated manufacturer serial appears anywhere.
  for (const unit of plan) {
    if (unit.serialNo === null) continue;
    assert.ok(!/^NM-|^NMU-|^AUTO/.test(unit.serialNo), 'the planner must never mint a serial');
  }
});

await test('entries are trimmed, so a whitespace-padded scan is not a distinct serial', () => {
  const plan = planSerializedUnits({ quantity: 2, serialNumbers: ['  SN-A  ', 'SN-B'] });
  assert.deepEqual(plan.map((u) => u.serialNo), ['SN-A', 'SN-B']);
});

await test('a fully internal line (every entry empty) is allowed and yields N null-serial units', () => {
  const plan = planSerializedUnits({ quantity: 5, serialNumbers: ['', '', '', '', ''] });
  assert.equal(plan.length, 5);
  assert.ok(plan.every((u) => u.serialNo === null));
});

await test('a serial count that does not match the unit count is refused', () => {
  for (const [quantity, serials] of [[3, ['A', 'B']], [2, ['A', 'B', 'C']]] as const) {
    assert.throws(
      () => planSerializedUnits({ quantity, serialNumbers: [...serials] }),
      (err: unknown) =>
        err instanceof SerializedUnitPlanError && err.code === 'SERIALIZED_SERIAL_COUNT_MISMATCH',
    );
  }
});

await test('the count-mismatch refusal reports both the expected and the received count', () => {
  try {
    planSerializedUnits({ quantity: 10, serialNumbers: ['A', 'B'] });
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err instanceof SerializedUnitPlanError);
    assert.equal((err as SerializedUnitPlanError).expected, 10);
    assert.equal((err as SerializedUnitPlanError).received, 2);
  }
});

await test('a duplicate NON-EMPTY serial inside one line is refused, and names the duplicate', () => {
  // Caught here rather than as an opaque P2002 halfway through writing the
  // batch rows: @@unique([clinicId, itemId, serialNo]) would refuse it anyway.
  try {
    planSerializedUnits({ quantity: 3, serialNumbers: ['SN-A', 'SN-B', 'SN-A'] });
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err instanceof SerializedUnitPlanError);
    assert.equal((err as SerializedUnitPlanError).code, 'SERIALIZED_SERIAL_DUPLICATE');
    assert.equal((err as SerializedUnitPlanError).duplicate, 'SN-A');
  }
});

await test('several EMPTY entries are NOT duplicates — NULLs are distinct in a Postgres unique index', () => {
  const plan = planSerializedUnits({ quantity: 3, serialNumbers: ['', '', ''] });
  assert.equal(plan.length, 3);
});

await test('a fractional or zero or negative unit count is refused — a unit cannot be split', () => {
  for (const quantity of [2.5, 0, -1, 0.1, Number.NaN]) {
    assert.throws(
      () => planSerializedUnits({ quantity, serialNumbers: [] }),
      (err: unknown) =>
        err instanceof SerializedUnitPlanError && err.code === 'SERIALIZED_QUANTITY_NOT_WHOLE_UNITS',
      `quantity ${quantity} must be refused`,
    );
  }
});

await test('LEGACY: no serialNumbers + one unit + a serialNo is the pre-existing single-serial contract, unchanged', () => {
  const plan = planSerializedUnits({ quantity: 1, serialNumbers: [], legacySerialNo: 'LEGACY-1' });
  assert.deepEqual(plan, [{ serialNo: 'LEGACY-1' }]);
});

await test('LEGACY: no serialNumbers + MORE than one unit is refused — the old shape could not describe it', () => {
  // This is precisely the defect: quantity 5 with one serial used to become
  // one batch of quantity 5.
  assert.throws(
    () => planSerializedUnits({ quantity: 5, serialNumbers: [], legacySerialNo: 'LEGACY-1' }),
    (err: unknown) =>
      err instanceof SerializedUnitPlanError && err.code === 'SERIALIZED_SERIAL_COUNT_MISMATCH',
  );
});

await test('a null/undefined serialNumbers behaves exactly like an empty array', () => {
  assert.deepEqual(planSerializedUnits({ quantity: 1, serialNumbers: null, legacySerialNo: 'X' }), [{ serialNo: 'X' }]);
  assert.deepEqual(planSerializedUnits({ quantity: 1, legacySerialNo: 'X' }), [{ serialNo: 'X' }]);
});

// ─────────────────────────────────────────────────────────────────────────────
