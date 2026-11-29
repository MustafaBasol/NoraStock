/**
 * ClinicPreferencesContext — compatibility facade: formatting preferences come
 * from the organization (locale/currency/timezone) instead of a per-clinic
 * preferences service. The display locale follows the UI language.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSession } from './SessionContext';
import {
  DEFAULT_FORMAT_PREFERENCES, formatCalendarDateWithPreference, formatCurrencyWithPreference, formatDateTimeWithPreference,
  formatDateWithPreference, formatNumberWithPreference, formatTimeWithPreference, type FormatPreferences,
} from '../utils/formatPreferences';

type D = string | Date | null | undefined;

export function useClinicPreferences() {
  const { organization } = useSession();
  const { i18n } = useTranslation();
  return useMemo(() => {
    const preferences: FormatPreferences = {
      locale: i18n.language || organization?.defaultLocale || DEFAULT_FORMAT_PREFERENCES.locale,
      currency: organization?.currency ?? DEFAULT_FORMAT_PREFERENCES.currency,
      timezone: organization?.timezone ?? DEFAULT_FORMAT_PREFERENCES.timezone,
    };
    return {
      preferences,
      loading: false,
      clinicId: null as string | null,
      defaultCurrency: preferences.currency,
      locale: preferences.locale,
      timezone: preferences.timezone,
      refreshPreferences: async () => {},
      formatCurrency: (n: number | null | undefined, currency?: string | null) => formatCurrencyWithPreference(n, preferences, currency),
      formatNumber: (n: number | null | undefined) => formatNumberWithPreference(n, preferences),
      formatDate: (v: D) => formatDateWithPreference(v, preferences),
      formatCalendarDate: (v: D) => formatCalendarDateWithPreference(v, preferences),
      formatTime: (v: D) => formatTimeWithPreference(v, preferences),
      formatDateTime: (v: D) => formatDateTimeWithPreference(v, preferences),
    };
  }, [organization, i18n.language]);
}
