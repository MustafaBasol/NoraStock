/**
 * errors.vitest.test.ts — F3-I18N-ERR-MSG-001.
 *
 * `getErrorMessage`/`getApiErrorMessage` are the app's shared, canonical
 * error-to-string resolver (70+ call sites across pages/components). This
 * covers the localization contract added on top of it:
 *
 *   1. A known backend semantic `code` (or the older `errorCode` field) wins
 *      over any raw `error`/`message` text the same payload also carries,
 *      and resolves through the real i18next instance in all four
 *      supported languages.
 *   2. An unknown/absent code falls through to the pre-existing behaviour
 *      unchanged (raw text, then the caller-supplied fallback) — this proves
 *      the change is additive, not a silent behavior flip for the ~2000
 *      backend responses this PR does not touch.
 *   3. Zod's own default English validation messages ("Required", "String
 *      must contain at least N character(s)", ...) are translated through
 *      the `validation` namespace; a developer-authored custom zod message
 *      is left exactly as written.
 *   4. The blob-based (`getApiErrorMessage`) and transport-aware paths
 *      inherit all of the above, since they delegate to `getErrorMessage`.
 *
 * Uses the real i18next instance and real locale bundles — never a mock of
 * `i18next`/`react-i18next` — so a typo in a translation key breaks this
 * test exactly as it would break the app.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';

import i18n, { i18nReady } from '../../i18n/config';
import { getErrorMessage, getApiErrorMessage, getTransportAwareErrorMessage } from '../errors';

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage('tr');
});

afterEach(async () => {
  await i18n.changeLanguage('tr');
});

function axiosError(status: number, data: unknown) {
  return { response: { status, data } };
}

describe('getErrorMessage — known semantic error code', () => {
  const EXPECTED: Record<string, string> = {
    tr: 'Bu işlemi gerçekleştirmek için yeterli yetkiniz yok.',
    en: 'You do not have sufficient permissions to perform this action.',
    fr: "Vous n'avez pas les autorisations suffisantes pour effectuer cette action.",
    de: 'Sie haben nicht die erforderlichen Berechtigungen für diese Aktion.',
  };

  for (const locale of ['tr', 'en', 'fr', 'de'] as const) {
    it(`resolves INSUFFICIENT_PERMISSIONS in ${locale} instead of the raw backend English`, async () => {
      await i18n.changeLanguage(locale);
      const err = axiosError(403, { error: 'Forbidden: Insufficient permissions', code: 'INSUFFICIENT_PERMISSIONS' });

      const message = getErrorMessage(err, 'unused fallback');

      expect(message).toBe(EXPECTED[locale]);
      expect(message).not.toContain('Forbidden');
      expect(message).not.toContain('Insufficient permissions');
    });
  }

  it('also resolves through the older `errorCode` field name (CommunicationPreferencesPanel-style payloads)', () => {
    const err = axiosError(400, { error: 'Unknown channel: sms', errorCode: 'SITE_NOT_FOUND' });
    expect(getErrorMessage(err, 'unused')).toBe('Şube bulunamadı.');
  });

  it('a known code wins even when the payload also carries a plain-string `message`', () => {
    const err = axiosError(403, { message: 'Access is forbidden', code: 'ORGANIZATION_SUSPENDED' });
    expect(getErrorMessage(err, 'unused')).toBe(
      'Bu organizasyon hesabı şu anda aktif değil. Lütfen yöneticinizle iletişime geçin.',
    );
  });
});

describe('getErrorMessage — unknown/absent code falls through unchanged', () => {
  it('an unrecognized code still surfaces the raw backend `error` text (pre-existing, unchanged behavior)', () => {
    const err = axiosError(400, { error: 'Message too long (max 1000 characters)', code: 'SOME_FUTURE_UNKNOWN_CODE' });
    expect(getErrorMessage(err, 'fallback')).toBe('Message too long (max 1000 characters)');
  });

  it('no code at all: raw `error` string still wins over the caller fallback (pre-existing behavior)', () => {
    const err = axiosError(404, { error: 'Patient not found' });
    expect(getErrorMessage(err, 'fallback')).toBe('Patient not found');
  });

  it('no response body at all: the caller-supplied fallback is used', () => {
    expect(getErrorMessage(new Error('boom'), 'fallback')).toBe('boom');
    expect(getErrorMessage(null, 'fallback')).toBe('fallback');
  });
});

describe('getErrorMessage — Zod default-message translation', () => {
  it('translates the "Required" default message via the validation namespace', () => {
    const err = axiosError(400, { error: { name: { _errors: ['Required'] } } });
    expect(getErrorMessage(err, 'unused')).toBe('Bu alan zorunludur');
  });

  it('translates a "String must contain at least N character(s)" default message, interpolated', () => {
    const err = axiosError(400, { error: { name: { _errors: ['String must contain at least 3 character(s)'] } } });
    expect(getErrorMessage(err, 'unused')).toBe('En az 3 karakter olmalıdır');
  });

  it('translates the same default messages carried in the `issues[]` shape', () => {
    const err = axiosError(400, { issues: [{ path: ['email'], message: 'Invalid email' }] });
    expect(getErrorMessage(err, 'unused')).toBe('Lütfen geçerli bir e-posta adresi girin');
  });

  it('leaves a developer-authored custom zod message unchanged (not a recognized default)', () => {
    const err = axiosError(400, { error: { tckn: { _errors: ['TCKN 11 haneli olmalıdır'] } } });
    expect(getErrorMessage(err, 'unused')).toBe('TCKN 11 haneli olmalıdır');
  });

  it('resolves in English when the active language is en', async () => {
    await i18n.changeLanguage('en');
    const err = axiosError(400, { error: { name: { _errors: ['Required'] } } });
    expect(getErrorMessage(err, 'unused')).toBe('This field is required');
  });
});

describe('getApiErrorMessage — blob-response path inherits code resolution', () => {
  it('parses a Blob JSON body and still prefers the semantic code over its raw error text', async () => {
    const body = JSON.stringify({ error: 'Forbidden: Insufficient permissions', code: 'INSUFFICIENT_PERMISSIONS' });
    const blob = new Blob([body], { type: 'application/json' });
    const err = axiosError(403, blob);

    const message = await getApiErrorMessage(err, 'unused fallback');
    expect(message).toBe('Bu işlemi gerçekleştirmek için yeterli yetkiniz yok.');
  });

  it('falls back to the synchronous resolution when the blob is not JSON', async () => {
    const blob = new Blob(['not json'], { type: 'text/plain' });
    const err = axiosError(500, blob);
    expect(await getApiErrorMessage(err, 'fallback used')).toBe('fallback used');
  });
});

describe('getTransportAwareErrorMessage — unaffected by the code-resolution change', () => {
  it('still prefers the fallback over ANY body on a 502/503/504, even one carrying a known code', () => {
    const err = axiosError(503, { error: 'Forbidden: Insufficient permissions', code: 'INSUFFICIENT_PERMISSIONS' });
    expect(getTransportAwareErrorMessage(err, 'Veriler yüklenemedi.')).toBe('Veriler yüklenemedi.');
  });

  it('a normal response status still resolves the known code as usual', () => {
    const err = axiosError(403, { error: 'Forbidden: Insufficient permissions', code: 'INSUFFICIENT_PERMISSIONS' });
    expect(getTransportAwareErrorMessage(err, 'fallback')).toBe('Bu işlemi gerçekleştirmek için yeterli yetkiniz yok.');
  });
});
