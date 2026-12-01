/**
 * inventoryCoreSemanticErrorCodes.vitest.test.ts — F3-I18N-ERR-MSG-007.
 *
 * Core Inventory / Units / Locations / Custody backend refusals carry a stable
 * semantic `code`. This proves — with the REAL i18next instance and the real
 * locale bundles, no mocks — that:
 *   A. every code the shared resolver handles reads as a specific localized
 *      message in tr/en/fr/de (never the backend text, never the bare token);
 *   B. the feature-specific Inventory maps (translateApiError's
 *      ERROR_CODE_KEYS, custodyErrorMessageKey) resolve the codes the backend
 *      ACTUALLY emits, including the un-prefixed custody state-machine codes
 *      (NOT_HOLDER, TERMINAL_LOCATION_LOCKED, ...) that used to fall through to
 *      the generic message;
 *   C. an uncoded failure (e.g. a 500) yields the caller's localized fallback
 *      and never the raw backend sentence;
 *   D. the four errors.json bundles stay in key parity.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';

import i18n, { i18nReady } from '../../i18n/config';
import { getLocalizedErrorMessage } from '../errors';
import { custodyErrorMessageKey } from '../../components/inventory/custodyLabels';
import { ERROR_CODE_KEYS, translateApiError } from '../../components/inventory/inventoryItemShared';
import trErrors from '../../locales/tr/errors.json';
import enErrors from '../../locales/en/errors.json';
import frErrors from '../../locales/fr/errors.json';
import deErrors from '../../locales/de/errors.json';

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage('tr');
});

afterEach(async () => {
  await i18n.changeLanguage('tr');
});

const LOCALES = ['tr', 'en', 'fr', 'de'] as const;

// code -> legacy text the backend still sends alongside it (flows that resolve
// through the shared errors namespace).
const SHARED_CODES: Record<string, string> = {
  INVENTORY_ITEM_NOT_FOUND: 'Item not found',
  INVENTORY_UNIT_NOT_FOUND: 'Inventory unit not found',
  INVENTORY_PERMISSION_DENIED: 'Forbidden: Insufficient inventory permissions',
  INVENTORY_ITEM_FIELDS_REQUIRED: 'name, category, and unit are required',
  INVENTORY_TRANSACTION_FIELDS_REQUIRED: 'type and quantity are required',
  INVENTORY_TRANSACTION_TYPE_INVALID: 'type must be in | out | adjustment',
  INVENTORY_TRANSACTION_TYPE_PERMISSION_DENIED: 'This role may not record this transaction type',
  LOCATION_NOT_FOUND: 'Location not found in this clinic',
  LOCATION_INACTIVE: 'An inactive location cannot be made the default',
  LOCATION_NAME_REQUIRED: 'name is required',
  LOCATION_NAME_DUPLICATE: 'A location with this name already exists',
  LOCATION_CANNOT_DEACTIVATE_DEFAULT: 'The default location cannot be deactivated',
  LOCATION_DEFAULT_CONFLICT: 'Failed to set the default location',
  CUSTODY_RECORD_NOT_FOUND: 'Custody record not found',
  INVENTORY_CUSTODY_INVALID_LOCATION: 'Invalid location filter',
  CUSTODY_RECORD_IDS_REQUIRED: 'custodyRecordIds (array) is required',
  CUSTODY_RECIPIENT_REQUIRED: 'toCustodianUserId is required',
  CUSTODY_REASON_REQUIRED: 'reason is required',
  CUSTODY_REQUEST_FIELD_REQUIRED: 'fromLocationId is required',
};

// Every custody wire code (custodyStateMachine.ts + custodyService.ts + routes)
// the custody screens resolve through custodyErrorMessageKey().
const CUSTODY_WIRE_CODES = [
  'NOT_HOLDER',
  'TERMINAL_LOCATION_LOCKED',
  'OVERRIDE_REASON_REQUIRED',
  'OVERRIDE_REQUIRES_ADJUST_PERMISSION',
  'CONSUME_REQUIRES_PERMISSION',
  'CUSTODIAN_REQUIRED',
  'CUSTODIAN_MUST_BE_NULL',
  'CONSUMED_CANNOT_RETURN_TO_WAREHOUSE',
  'HANDOVER_REQUIRES_CUSTODIED_SOURCE',
  'RETURN_REQUIRES_HELD_SOURCE',
  'INSUFFICIENT_CUSTODY_QUANTITY',
  'NOT_A_LOSS_REPORT',
  'INVENTORY_CUSTODIAN_NOT_IN_CLINIC',
  'INVENTORY_QUANTITY_PRECISION_INVALID',
  'CUSTODY_ALREADY_WRITTEN_OFF',
  'INVENTORY_CANNOT_TRANSFER_TO_SELF',
  'INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE',
  'INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE',
  'INVALID_TRANSFER_QUANTITY',
  'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
  'ITEM_NOT_FOUND',
  'INSUFFICIENT_WAREHOUSE_STOCK',
  'BATCH_NOT_FOUND',
  'BATCH_NOT_ASSIGNABLE',
  'BATCH_STATUS_CHANGING',
  'STOCK_ASSIGNMENT_REQUIRES_BATCH',
  'STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE',
  'SERIALIZED_BATCH_NOT_A_SINGLE_UNIT',
  'INVENTORY_BATCH_EXPIRED',
  'LOCATION_TRANSFER_NOT_WAREHOUSE_CUSTODY',
  'LOCATION_TRANSFER_SOURCE_LOCATION_UNKNOWN',
  'LOCATION_TRANSFER_SOURCE_MISMATCH',
  'LOCATION_TRANSFER_SAME_LOCATION',
  'LOCATION_TRANSFER_DESTINATION_NOT_FOUND',
  'LOCATION_TRANSFER_DESTINATION_INACTIVE',
  'LOCATION_TRANSFER_REQUEST_ID_CONFLICT',
  'CUSTODY_RECORD_NOT_FOUND',
  'CUSTODY_RECORD_IDS_REQUIRED',
  'CUSTODY_RECIPIENT_REQUIRED',
  'CUSTODY_REASON_REQUIRED',
  'CUSTODY_REQUEST_FIELD_REQUIRED',
  'INVENTORY_CUSTODY_INVALID_LOCATION',
  'INVENTORY_ITEM_NOT_FOUND',
  'LOCATION_NOT_FOUND',
  'LOCATION_INACTIVE',
];

describe('Inventory core semantic codes (MSG-007)', () => {
  for (const locale of LOCALES) {
    it(`shared-namespace codes resolve to a localized message in ${locale}, never the backend text or the token`, async () => {
      await i18n.changeLanguage(locale);
      for (const [code, legacy] of Object.entries(SHARED_CODES)) {
        const message = getLocalizedErrorMessage({ response: { status: 400, data: { error: legacy, code } } }, 'FALLBACK');
        expect(message, `${locale}/${code}`).not.toBe('FALLBACK');
        expect(message, `${locale}/${code} rendered its raw key`).not.toContain('errors:');
        expect(message, `${locale}/${code} rendered the bare token`).not.toBe(code);
        if (locale !== 'en') expect(message, `${locale}/${code} rendered the raw backend text`).not.toBe(legacy);
      }
    });

    it(`every custody wire code maps to a real, non-generic inventory message in ${locale}`, async () => {
      await i18n.changeLanguage(locale);
      const generic = i18n.t('inventory:custody.errors.generic');
      for (const code of CUSTODY_WIRE_CODES) {
        const key = custodyErrorMessageKey(code);
        expect(key, `${code} fell through to the generic key`).not.toBe('inventory:custody.errors.generic');
        expect(i18n.exists(key), `${locale}: ${key} (from ${code}) is missing`).toBe(true);
        const text = i18n.t(key);
        expect(text, `${locale}/${code}`).not.toBe(generic);
        expect(text, `${locale}/${code} rendered its raw key`).not.toContain('inventory:');
      }
    });

    it(`every ERROR_CODE_KEYS entry resolves to a translated string in ${locale}`, async () => {
      await i18n.changeLanguage(locale);
      for (const [code, key] of Object.entries(ERROR_CODE_KEYS)) {
        expect(i18n.exists(key), `${locale}: ${key} (from ${code}) is missing`).toBe(true);
      }
    });
  }

  it('the custody state-machine wire codes the backend emits are wired (regression: only CUSTODY_-prefixed ghosts were mapped)', () => {
    expect(custodyErrorMessageKey('NOT_HOLDER')).toBe('inventory:custody.errors.notHolder');
    expect(custodyErrorMessageKey('TERMINAL_LOCATION_LOCKED')).toBe('inventory:custody.errors.terminalLocation');
    expect(custodyErrorMessageKey('CONSUME_REQUIRES_PERMISSION')).toBe('inventory:custody.errors.consumeNotAllowed');
  });

  it('translateApiError: coded item/unit refusals read localized; legacy text is never shown', async () => {
    await i18n.changeLanguage('tr');
    const t = (k: string) => i18n.t(k);
    const item = translateApiError({ response: { status: 404, data: { error: 'Item not found', code: 'INVENTORY_ITEM_NOT_FOUND' } } }, t, 'inventory:errors.saveFailed');
    expect(item).toBe(i18n.t('inventory:errors.itemNotFound'));
    expect(item).not.toContain('Item not found');
    const unit = translateApiError({ response: { status: 404, data: { error: 'Inventory unit not found', code: 'INVENTORY_UNIT_NOT_FOUND' } } }, t, 'inventory:errors.saveFailed');
    expect(unit).toBe(i18n.t('inventory:errors.unitNotFound'));
  });

  it('translateApiError: an uncoded 500 yields the contextual localized fallback, never the raw sentence', async () => {
    await i18n.changeLanguage('tr');
    const t = (k: string) => i18n.t(k);
    const msg = translateApiError({ response: { status: 500, data: { error: 'Failed to create inventory item' } } }, t, 'inventory:errors.saveFailed');
    expect(msg).toBe('Kayıt sırasında hata oluştu.');
    const unknownCoded = translateApiError({ response: { status: 409, data: { error: 'Some new English sentence', code: 'INVENTORY_SOMETHING_NEW' } } }, t, 'inventory:errors.saveFailed');
    expect(unknownCoded).toBe('Kayıt sırasında hata oluştu.');
  });

  it('custodyErrorMessageKey: unknown / missing code → the generic custody key (never a raw code)', () => {
    expect(custodyErrorMessageKey('SOMETHING_UNKNOWN')).toBe('inventory:custody.errors.generic');
    expect(custodyErrorMessageKey(undefined)).toBe('inventory:custody.errors.generic');
  });

  it('errors.json key sets are identical across tr/en/fr/de', () => {
    const tr = Object.keys(trErrors).sort();
    expect(Object.keys(enErrors).sort()).toEqual(tr);
    expect(Object.keys(frErrors).sort()).toEqual(tr);
    expect(Object.keys(deErrors).sort()).toEqual(tr);
  });
});
