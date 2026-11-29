/**
 * errorsLocalized.vitest.test.ts — F3-I18N-ERR-MSG-002.
 *
 * Contract of the STRICT user-facing resolver `getLocalizedErrorMessage` and
 * of the opt-in `{ allowRawBackendMessage: false }` on the legacy resolvers:
 *
 *   recognized semantic code -> localized `errors:<CODE>`
 *   structured validation    -> localized known zod messages
 *   anything else            -> the caller's localized fallback
 *
 * An arbitrary raw backend/framework English string must never be returned.
 * The legacy `getErrorMessage(err, fallback)` (no options) keeps returning it
 * so callers that intentionally depend on raw text are unaffected.
 *
 * Real i18next instance + real locale bundles (no mocks).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';

import i18n, { i18nReady } from '../../i18n/config';
import {
  getErrorMessage,
  getLocalizedErrorMessage,
  getApiErrorMessage,
  getTransportAwareErrorMessage,
} from '../errors';

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage('tr');
});

afterEach(async () => {
  await i18n.changeLanguage('tr');
});

const axiosError = (status: number, data: unknown) => ({ response: { status, data } });
const FALLBACK_TR = 'Randevu kaydedilirken bir hata oluştu.';

describe('getLocalizedErrorMessage — known semantic code (A)', () => {
  it('shows the Turkish translation and never the raw English', () => {
    const msg = getLocalizedErrorMessage(
      axiosError(403, { code: 'INSUFFICIENT_PERMISSIONS', error: 'Forbidden: Insufficient permissions' }),
      FALLBACK_TR,
    );
    expect(msg).toBe('Bu işlemi gerçekleştirmek için yeterli yetkiniz yok.');
    expect(msg).not.toMatch(/Forbidden|Insufficient/);
  });

  const EXPECTED: Record<string, string> = {
    tr: 'Bu işlemi gerçekleştirmek için yeterli yetkiniz yok.',
    en: 'You do not have sufficient permissions to perform this action.',
    fr: "Vous n'avez pas les autorisations suffisantes pour effectuer cette action.",
    de: 'Sie haben nicht die erforderlichen Berechtigungen für diese Aktion.',
  };
  for (const locale of ['tr', 'en', 'fr', 'de'] as const) {
    it(`locale switching (D): ${locale}`, async () => {
      await i18n.changeLanguage(locale);
      const err = axiosError(403, { code: 'INSUFFICIENT_PERMISSIONS', error: 'Forbidden: Insufficient permissions' });
      expect(getLocalizedErrorMessage(err, 'fallback')).toBe(EXPECTED[locale]);
    });
  }
});

describe('getLocalizedErrorMessage — unknown raw backend text (B)', () => {
  it.each([
    ['error string', { error: 'Database connection temporarily unavailable' }],
    ['message string', { message: 'Database connection temporarily unavailable' }],
    ['details array', { details: ['Database connection temporarily unavailable'] }],
    ['unrecognized code + error', { code: 'SOME_UNTRANSLATED_CODE', error: 'Database connection temporarily unavailable' }],
    ['plain string body', 'Database connection temporarily unavailable'],
    ['html gateway body', '<html>502 Bad Gateway</html>'],
  ])('returns the localized fallback for %s', (_label, data) => {
    expect(getLocalizedErrorMessage(axiosError(500, data), FALLBACK_TR)).toBe(FALLBACK_TR);
  });

  it('does not surface the transport Error.message ("Network Error" / axios status text)', () => {
    expect(getLocalizedErrorMessage(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }), FALLBACK_TR)).toBe(FALLBACK_TR);
    expect(getLocalizedErrorMessage(new Error('Request failed with status code 500'), FALLBACK_TR)).toBe(FALLBACK_TR);
    expect(getLocalizedErrorMessage('raw string', FALLBACK_TR)).toBe(FALLBACK_TR);
    expect(getLocalizedErrorMessage(undefined, FALLBACK_TR)).toBe(FALLBACK_TR);
  });

  it('never returns an object (React #31 guard preserved)', () => {
    expect(typeof getLocalizedErrorMessage(axiosError(400, { error: { nested: { deeper: 1 } } }), FALLBACK_TR)).toBe('string');
  });
});

describe('getLocalizedErrorMessage — structured validation (C)', () => {
  it('localizes zod default messages from `issues`', () => {
    const msg = getLocalizedErrorMessage(
      axiosError(400, { issues: [{ path: 'email', message: 'Invalid email' }] }),
      FALLBACK_TR,
    );
    expect(msg).toBe(i18n.t('validation:invalidEmail'));
    expect(msg).not.toBe('Invalid email');
  });

  it('localizes the zod format() tree carried under `error`', () => {
    const msg = getLocalizedErrorMessage(
      axiosError(400, { error: { firstName: { _errors: ['Required'] } } }),
      FALLBACK_TR,
    );
    expect(msg).toBe(i18n.t('validation:required'));
  });

  it('keeps a developer-authored (already localized) zod message verbatim', () => {
    expect(
      getLocalizedErrorMessage(axiosError(400, { issues: [{ path: 'name', message: 'Ad gereklidir' }] }), FALLBACK_TR),
    ).toBe('Ad gereklidir');
  });
});

describe('legacy resolvers are unchanged unless the option is passed', () => {
  const raw = axiosError(500, { error: 'Database connection temporarily unavailable' });

  it('getErrorMessage still returns raw backend text by default', () => {
    expect(getErrorMessage(raw, FALLBACK_TR)).toBe('Database connection temporarily unavailable');
    expect(getErrorMessage(new Error('boom'), FALLBACK_TR)).toBe('boom');
  });

  it('getErrorMessage(..., { allowRawBackendMessage: false }) === getLocalizedErrorMessage', () => {
    expect(getErrorMessage(raw, FALLBACK_TR, { allowRawBackendMessage: false })).toBe(FALLBACK_TR);
  });

  it('getTransportAwareErrorMessage forwards the option', () => {
    expect(getTransportAwareErrorMessage(raw, FALLBACK_TR)).toBe('Database connection temporarily unavailable');
    expect(getTransportAwareErrorMessage(raw, FALLBACK_TR, { allowRawBackendMessage: false })).toBe(FALLBACK_TR);
  });

  it('getApiErrorMessage forwards the option, including for blob bodies', async () => {
    const blobErr = {
      response: { status: 500, data: new Blob([JSON.stringify({ error: 'Proposal generation failed' })], { type: 'application/json' }) },
    };
    expect(await getApiErrorMessage(blobErr, FALLBACK_TR)).toBe('Proposal generation failed');
    expect(await getApiErrorMessage(blobErr, FALLBACK_TR, { allowRawBackendMessage: false })).toBe(FALLBACK_TR);

    const codeBlobErr = {
      response: { status: 403, data: new Blob([JSON.stringify({ code: 'INSUFFICIENT_PERMISSIONS', error: 'Forbidden' })], { type: 'application/json' }) },
    };
    expect(await getApiErrorMessage(codeBlobErr, FALLBACK_TR, { allowRawBackendMessage: false })).toBe(
      'Bu işlemi gerçekleştirmek için yeterli yetkiniz yok.',
    );
  });
});

describe('inventory business-rule codes registered in the errors namespace', () => {
  const CODES = [
    'SUPPLIER_NAME_DUPLICATE',
    'SUPPLIER_NOT_FOUND',
    'LOCATION_NAME_DUPLICATE',
    'INVENTORY_ITEM_NOT_FOUND',
    'CUSTODY_RECORD_NOT_FOUND',
  ];
  for (const locale of ['tr', 'en', 'fr', 'de'] as const) {
    it(`${locale}: each code resolves to its own translation, never the raw text or the fallback`, async () => {
      await i18n.changeLanguage(locale);
      for (const code of CODES) {
        const msg = getLocalizedErrorMessage(axiosError(409, { code, error: `raw ${code}` }), 'FALLBACK');
        expect(msg).toBe(i18n.t(`errors:${code}`));
        expect(msg).not.toContain('raw ');
        expect(msg).not.toBe('FALLBACK');
      }
    });
  }
});
