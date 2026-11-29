/**
 * custodyHistoryUi.test.ts — EPIC-05-UX-CONV-001D frontend contract for the
 * custody history timeline and the custody action center.
 *
 * The security decision — WHICH events a caller may read — is made entirely
 * server-side (server/src/services/inventory/custodyHistoryVisibility.ts, and
 * proven by server/src/tests/inventoryCustodyHistoryAuthorization.test.ts).
 * What this suite pins is that the CLIENT does not undermine it:
 *
 *   - the modal renders whatever the server returned and never filters,
 *     re-derives, or supplements the event list itself;
 *   - it never asks for a wider projection (no client-chosen scope, no
 *     caller-supplied user id, no patient field requested);
 *   - an empty chain is presented as a legitimate scoped result, not an error;
 *   - a 404 is shown as "not found" rather than a distinguishable "forbidden",
 *     so the dialog cannot be used to probe which record ids exist;
 *   - every event type the state machine can emit has a label in all four
 *     locales, so a new movement never renders as a blank row.
 *
 * Run with: tsx src/components/inventory/__tests__/custodyHistoryUi.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CUSTODY_EVENT_TYPES,
  custodyEventLabelKey,
  custodyEventTone,
  custodyParticipantName,
  custodyHistoryEmptyKey,
  isOverrideEvent,
} from '../custodyEventLabels';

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

const here = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.resolve(here, '../../../locales');
const LOCALES = ['tr', 'en', 'fr', 'de'];

function inventoryJson(locale: string) {
  return JSON.parse(fs.readFileSync(path.join(localesDir, locale, 'inventory.json'), 'utf8'));
}

async function main() {
  section('Event-type labels and tones');

  await test('the client event-type list matches the server state machine exactly', () => {
    const smPath = path.resolve(here, '../../../../../api/src/services/inventory/custodyStateMachine.ts');
    const sm = fs.readFileSync(smPath, 'utf8');
    const block = sm.slice(sm.indexOf('export const CUSTODY_EVENT_TYPES'), sm.indexOf('] as const;', sm.indexOf('export const CUSTODY_EVENT_TYPES')));
    const serverTypes = [...block.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
    assert.deepEqual([...CUSTODY_EVENT_TYPES], serverTypes, 'client/server custody event type lists have drifted');
  });

  await test('every known event type maps to its own namespaced label key', () => {
    for (const type of CUSTODY_EVENT_TYPES) {
      assert.equal(custodyEventLabelKey(type), `inventory:custodyHistory.eventTypes.${type}`);
    }
  });

  await test('an unknown event type falls back to a generic key instead of producing a blank row', () => {
    assert.equal(custodyEventLabelKey('SOMETHING_NEW'), 'inventory:custodyHistory.eventTypes.UNKNOWN');
    assert.equal(custodyEventLabelKey(''), 'inventory:custodyHistory.eventTypes.UNKNOWN');
  });

  await test('loss-type events read as danger and never as success', () => {
    assert.equal(custodyEventTone('LOST'), 'danger');
    assert.equal(custodyEventTone('DAMAGED'), 'danger');
  });

  await test('an unknown event type is neutral, never success', () => {
    assert.equal(custodyEventTone('SOMETHING_NEW'), 'neutral');
  });

  await test('every known event type has a declared tone', () => {
    const valid = ['neutral', 'info', 'success', 'warning', 'danger'];
    for (const type of CUSTODY_EVENT_TYPES) {
      assert.ok(valid.includes(custodyEventTone(type)), `${type} -> ${custodyEventTone(type)}`);
    }
  });

  section('Participant display never leaks a raw identifier');

  await test('a participant renders as a trimmed display name', () => {
    assert.equal(custodyParticipantName({ id: 'u1', firstName: 'Ayse', lastName: 'Yilmaz' }), 'Ayse Yilmaz');
  });

  await test('a missing participant yields null so the caller can render the location instead', () => {
    assert.equal(custodyParticipantName(null), null);
    assert.equal(custodyParticipantName(undefined), null);
  });

  await test('a participant with no usable name yields null rather than a raw user id', () => {
    const userId = 'e4f1c0de-0000-4000-8000-000000000000';
    for (const participant of [
      { id: userId, firstName: '', lastName: '' },
      { id: userId, firstName: '   ', lastName: '   ' },
    ]) {
      const got = custodyParticipantName(participant);
      assert.equal(got, null, `expected null for ${JSON.stringify(participant)}`);
      assert.ok(!String(got ?? '').includes(userId), 'a user id must never reach the UI as a name');
    }
  });

  await test('override events are flagged, non-overrides are not', () => {
    assert.equal(isOverrideEvent({ isOverride: true }), true);
    assert.equal(isOverrideEvent({ isOverride: false }), false);
    assert.equal(isOverrideEvent({}), false);
  });

  section('i18n parity for the custody history subtree');

  await test('all four locales define the custodyHistory subtree with identical key sets', () => {
    const keySets = LOCALES.map((l) => {
      const sub = inventoryJson(l).custodyHistory;
      assert.ok(sub, `${l} is missing the custodyHistory subtree`);
      return Object.keys(sub).sort().join(',');
    });
    assert.equal(new Set(keySets).size, 1, `custodyHistory key sets differ across locales:\n${keySets.join('\n')}`);
  });

  await test('every event type the state machine can emit has a label in every locale, plus the UNKNOWN fallback', () => {
    for (const locale of LOCALES) {
      const labels = inventoryJson(locale).custodyHistory.eventTypes;
      for (const type of [...CUSTODY_EVENT_TYPES, 'UNKNOWN']) {
        assert.ok(
          typeof labels[type] === 'string' && labels[type].trim().length > 0,
          `${locale} is missing custodyHistory.eventTypes.${type}`,
        );
      }
    }
  });

  await test('the scoped-empty explanation and both error strings exist in every locale', () => {
    const emptyKey = custodyHistoryEmptyKey().replace('inventory:custodyHistory.', '');
    for (const locale of LOCALES) {
      const sub = inventoryJson(locale).custodyHistory;
      assert.ok(typeof sub[emptyKey] === 'string' && sub[emptyKey].trim().length > 0, `${locale}.${emptyKey}`);
      assert.ok(typeof sub.errors?.notFound === 'string' && sub.errors.notFound.trim().length > 0, `${locale}.errors.notFound`);
      assert.ok(typeof sub.errors?.generic === 'string' && sub.errors.generic.trim().length > 0, `${locale}.errors.generic`);
    }
  });

  await test('the two new custody board actions are translated in every locale', () => {
    for (const locale of LOCALES) {
      const actions = inventoryJson(locale).custody.actions;
      for (const key of ['receiveReturn', 'history']) {
        assert.ok(typeof actions[key] === 'string' && actions[key].trim().length > 0, `${locale}.custody.actions.${key}`);
      }
    }
  });

  section('CustodyHistoryModal source regression — the client must not undermine the server decision');

  const modalSrc = fs.readFileSync(path.resolve(here, '../CustodyHistoryModal.tsx'), 'utf8');

  await test('the modal reads the canonical endpoint through the shared service, not a hand-built URL', () => {
    assert.match(modalSrc, /inventoryCustodyService\.getOne\(custodyRecordId\)/);
    assert.ok(!/api\.(get|post)\(/.test(modalSrc), 'the modal must not call the axios client directly');
  });

  await test('the modal renders the server list verbatim — no client-side filtering of events', () => {
    assert.match(modalSrc, /const events = detail\?\.events \?\? \[\];/);
    assert.ok(!/events\.filter\(/.test(modalSrc), 'the client must never filter the custody event list');
    assert.ok(!/\.slice\(/.test(modalSrc), 'the client must never truncate the custody event list');
  });

  await test('the modal never sends a scope, a viewer id, or a patient-field request', () => {
    for (const forbidden of ['historyScope', 'viewerUserId', 'includePatientLinkage', 'scope:']) {
      assert.ok(!modalSrc.includes(forbidden), `the client must not send "${forbidden}"`);
    }
  });

  await test('an empty chain is explained as a scoped result, not rendered as an error', () => {
    assert.match(modalSrc, /events\.length === 0/);
    assert.match(modalSrc, /custodyHistoryEmptyKey\(\)/);
  });

  await test('a 404 is surfaced as "not found", identical to an id from another clinic (no enumeration oracle)', () => {
    assert.match(modalSrc, /err\?\.response\?\.status === 404/);
    assert.match(modalSrc, /custodyHistory\.errors\.notFound/);
    assert.ok(!/403/.test(modalSrc), 'the modal must not distinguish a forbidden response from a missing one');
  });

  await test('the external reference is rendered only when the server chose to include it', () => {
    assert.match(modalSrc, /\{ev\.externalRefType && ev\.externalRefId && \(/);
  });

  await test('the modal performs no custody mutation — it is a read surface over append-only history', () => {
    for (const mutator of ['transfer(', 'handover(', 'acceptHandover(', 'initiateReturn(', 'receiveReturn(', 'consume(']) {
      assert.ok(!modalSrc.includes(`inventoryCustodyService.${mutator}`), `the history modal must not call ${mutator}`);
    }
  });

  section('CustodyBoard source regression — action center wiring');

  const boardSrc = fs.readFileSync(path.resolve(here, '../../../pages/inventory/CustodyBoard.tsx'), 'utf8');

  await test('the board offers a history entry point per row', () => {
    assert.match(boardSrc, /setHistoryRecordId\(r\.id\)/);
    assert.match(boardSrc, /<CustodyHistoryModal custodyRecordId=\{historyRecordId\}/);
  });

  await test('the receive-return action is gated by the predicate mirroring inventory.return.receive', () => {
    assert.match(boardSrc, /const canReceiveReturn = canReceiveCustodyReturn\(user\);/);
    assert.match(boardSrc, /\{canReceiveReturn && r\.location === 'RETURN_PENDING' && \(/);
  });

  await test('the receive-return action reuses the canonical endpoint and never picks a target state itself', () => {
    assert.match(boardSrc, /inventoryCustodyService\.receiveReturn\(\[custodyRecordId\]\)/);
    for (const forbidden of ['toLocation', 'location: \'WAREHOUSE\'', 'evaluateTransition']) {
      assert.ok(!boardSrc.includes(forbidden), `the client must not duplicate custody state logic ("${forbidden}")`);
    }
  });

  await test('the board reloads from the server after a mutation rather than patching local state', () => {
    const idx = boardSrc.indexOf('const receiveReturn = useCallback(');
    assert.ok(idx >= 0);
    const body = boardSrc.slice(idx, idx + 900);
    assert.match(body, /await load\(\);/);
    assert.ok(!/setRecords\(/.test(body), 'must not mutate the board list client-side after an action');
  });

  console.log('\n' + '─'.repeat(60));
  console.log(`custodyHistoryUi: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
