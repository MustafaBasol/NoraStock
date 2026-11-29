/**
 * custodyLabels.test.ts — custody-state display-label helpers.
 *
 * Run with: tsx src/components/inventory/__tests__/custodyLabels.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';

import {
  CUSTODY_LOCATIONS,
  custodyLocationLabelKey,
  custodyLocationTone,
  isTerminalLocation,
  isUnassignedLocation,
  custodyHolderDisplay,
  custodyErrorMessageKey,
  parseCustodyQuantityInput,
  type CustodyLocation,
} from '../custodyLabels';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { console.log(`  ✓ ${name}`); passed++; })
    .catch((err: unknown) => {
      console.error(`  ✗ ${name}`);
      console.error(`      ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    });
}

function section(title: string) {
  console.log(`\n${title}`);
}

async function main() {
  section('── custodyLocationLabelKey ──────────────────────────────────────');

  await test('every location has a distinct i18n key', () => {
    const keys = CUSTODY_LOCATIONS.map(custodyLocationLabelKey);
    assert.equal(new Set(keys).size, CUSTODY_LOCATIONS.length);
    assert.equal(custodyLocationLabelKey('WAREHOUSE'), 'inventory:custody.locations.WAREHOUSE');
  });

  section('── custodyLocationTone ──────────────────────────────────────────');

  await test('terminal / loss locations are danger except CONSUMED (success)', () => {
    assert.equal(custodyLocationTone('LOST'), 'danger');
    assert.equal(custodyLocationTone('DAMAGED'), 'danger');
    assert.equal(custodyLocationTone('EXPIRED'), 'danger');
    assert.equal(custodyLocationTone('CONSUMED'), 'success');
  });

  await test('in-motion locations (IN_TRANSIT, RETURN_PENDING) are warning', () => {
    assert.equal(custodyLocationTone('IN_TRANSIT'), 'warning');
    assert.equal(custodyLocationTone('RETURN_PENDING'), 'warning');
  });

  await test('held-by-a-person locations (STAFF, PRACTITIONER) are info', () => {
    assert.equal(custodyLocationTone('STAFF'), 'info');
    assert.equal(custodyLocationTone('PRACTITIONER'), 'info');
  });

  await test('WAREHOUSE is neutral', () => {
    assert.equal(custodyLocationTone('WAREHOUSE'), 'neutral');
  });

  await test('every CustodyLocation maps to a defined tone', () => {
    for (const loc of CUSTODY_LOCATIONS) {
      assert.ok(custodyLocationTone(loc));
    }
  });

  section('── isTerminalLocation / isUnassignedLocation ───────────────────');

  await test('terminal locations are exactly CONSUMED, LOST, DAMAGED, EXPIRED', () => {
    const terminal: CustodyLocation[] = CUSTODY_LOCATIONS.filter(isTerminalLocation);
    assert.deepEqual(terminal.sort(), ['CONSUMED', 'DAMAGED', 'EXPIRED', 'LOST'].sort());
  });

  await test('STAFF/PRACTITIONER/IN_TRANSIT/RETURN_PENDING are not terminal', () => {
    assert.equal(isTerminalLocation('STAFF'), false);
    assert.equal(isTerminalLocation('PRACTITIONER'), false);
    assert.equal(isTerminalLocation('IN_TRANSIT'), false);
    assert.equal(isTerminalLocation('RETURN_PENDING'), false);
  });

  await test('WAREHOUSE and every terminal location are unassigned (no personal custodian)', () => {
    assert.equal(isUnassignedLocation('WAREHOUSE'), true);
    assert.equal(isUnassignedLocation('CONSUMED'), true);
    assert.equal(isUnassignedLocation('LOST'), true);
  });

  await test('STAFF/PRACTITIONER/IN_TRANSIT require a custodian and are not "unassigned"', () => {
    assert.equal(isUnassignedLocation('STAFF'), false);
    assert.equal(isUnassignedLocation('PRACTITIONER'), false);
    assert.equal(isUnassignedLocation('IN_TRANSIT'), false);
  });

  section('── custodyHolderDisplay ────────────────────────────────────────');

  await test('a named custodian yields the generic "person" key plus the name', () => {
    const display = custodyHolderDisplay({ location: 'PRACTITIONER', custodianName: 'Dr. Ayşe Yılmaz' });
    assert.equal(display.labelKey, 'inventory:custody.holder.person');
    assert.equal(display.custodianName, 'Dr. Ayşe Yılmaz');
  });

  await test('no custodian falls back to a location-specific plain-language key', () => {
    const display = custodyHolderDisplay({ location: 'WAREHOUSE', custodianName: null });
    assert.equal(display.labelKey, 'inventory:custody.holder.location.WAREHOUSE');
    assert.equal(display.custodianName, null);
  });

  section('── custodyErrorMessageKey ───────────────────────────────────────');

  await test('a known rule-violation code maps to its plain-language key', () => {
    assert.equal(custodyErrorMessageKey('CUSTODY_NOT_HOLDER'), 'inventory:custody.errors.notHolder');
    assert.equal(custodyErrorMessageKey('CUSTODY_TERMINAL_LOCATION'), 'inventory:custody.errors.terminalLocation');
  });

  await test('MODULE_NOT_ENTITLED maps to the module-disabled key, not a generic error', () => {
    assert.equal(custodyErrorMessageKey('MODULE_NOT_ENTITLED'), 'inventory:errors.moduleNotEntitled');
  });

  await test('an unrecognized or missing code falls back to the generic key (never shows a raw status code)', () => {
    assert.equal(custodyErrorMessageKey('SOME_FUTURE_CODE'), 'inventory:custody.errors.generic');
    assert.equal(custodyErrorMessageKey(undefined), 'inventory:custody.errors.generic');
    assert.equal(custodyErrorMessageKey(null), 'inventory:custody.errors.generic');
  });

  section('── parseCustodyQuantityInput (EPIC-05-UX-CONV-001 controller-review fix) ──');

  await test('a blank input (including whitespace-only) is "blank" — the caller treats this as a full transfer', () => {
    assert.deepEqual(parseCustodyQuantityInput('', 100), { kind: 'blank' });
    assert.deepEqual(parseCustodyQuantityInput('   ', 100), { kind: 'blank' });
  });

  await test('a valid in-range value parses to its number', () => {
    assert.deepEqual(parseCustodyQuantityInput('40', 100), { kind: 'valid', value: 40 });
  });

  await test('the exact max is valid (submits as a full transfer, not rejected)', () => {
    assert.deepEqual(parseCustodyQuantityInput('100', 100), { kind: 'valid', value: 100 });
  });

  await test('zero is invalid, never silently treated as blank/absent', () => {
    assert.deepEqual(parseCustodyQuantityInput('0', 100), { kind: 'invalid' });
  });

  await test('a negative value is invalid', () => {
    assert.deepEqual(parseCustodyQuantityInput('-5', 100), { kind: 'invalid' });
  });

  await test('a non-numeric value is invalid', () => {
    assert.deepEqual(parseCustodyQuantityInput('abc', 100), { kind: 'invalid' });
  });

  await test('Infinity (and -Infinity) are invalid — not finite', () => {
    assert.deepEqual(parseCustodyQuantityInput('Infinity', 100), { kind: 'invalid' });
    assert.deepEqual(parseCustodyQuantityInput('-Infinity', 100), { kind: 'invalid' });
  });

  await test('a value greater than max is invalid', () => {
    assert.deepEqual(parseCustodyQuantityInput('101', 100), { kind: 'invalid' });
  });

  // ─── Summary ──────────────────────────────────────────────────────────────
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
