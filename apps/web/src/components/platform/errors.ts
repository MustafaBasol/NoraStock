import type { TFunction } from 'i18next';
import { apiErrorCode } from '../../lib/api';

/** Localized message for an API error: `auth:errors.<CODE>` when known, else the server text. */
export function errorMessage(t: TFunction, err: unknown, fallbackKey = 'auth:errors.GENERIC'): string {
  const { code, message } = apiErrorCode(err);
  const key = `auth:errors.${code}`;
  const MISSING = '__missing__';
  const localized = t(key, { defaultValue: MISSING });
  if (localized && localized !== MISSING) return localized;
  return message && code !== 'NETWORK_ERROR' ? message : t(fallbackKey);
}
