import {
  DEFAULT_FORMAT_PREFERENCES, formatCalendarDateWithPreference, formatCurrencyWithPreference, formatDateTimeWithPreference,
  formatDateWithPreference, formatNumberWithPreference, formatTimeWithPreference,
} from '../utils/formatPreferences';

/**
 * Drop-in value for `vi.mock('<rel>/context/ClinicPreferencesContext', ...)`: the REAL formatters bound to
 * default preferences, so component tests keep exercising the production formatting contract.
 */
export function clinicPreferencesContextMock(overrides: Record<string, unknown> = {}) {
  const preferences = DEFAULT_FORMAT_PREFERENCES;
  const value = {
    preferences,
    loading: false,
    clinicId: 'site-test',
    defaultCurrency: preferences.currency,
    locale: preferences.locale,
    timezone: preferences.timezone,
    refreshPreferences: async () => {},
    formatCurrency: (amount: number | null | undefined, currency?: string | null) => formatCurrencyWithPreference(amount, preferences, currency),
    formatNumber: (amount: number | null | undefined) => formatNumberWithPreference(amount, preferences),
    formatDate: (v: string | Date | null | undefined) => formatDateWithPreference(v, preferences),
    formatCalendarDate: (v: string | Date | null | undefined) => formatCalendarDateWithPreference(v, preferences),
    formatTime: (v: string | Date | null | undefined) => formatTimeWithPreference(v, preferences),
    formatDateTime: (v: string | Date | null | undefined) => formatDateTimeWithPreference(v, preferences),
    ...overrides,
  };
  return { useClinicPreferences: () => value };
}
