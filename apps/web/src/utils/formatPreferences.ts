/** Locale/currency/timezone aware formatters bound to the organization's settings. */
export interface FormatPreferences { locale: string; currency: string; timezone: string }

export const DEFAULT_FORMAT_PREFERENCES: FormatPreferences = { locale: 'en-GB', currency: 'EUR', timezone: 'UTC' };

type DateInput = string | Date | null | undefined;
const toDate = (v: DateInput): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function formatNumberWithPreference(n: number | null | undefined, p: FormatPreferences): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '-';
  return new Intl.NumberFormat(p.locale, { maximumFractionDigits: 6 }).format(n);
}
export function formatCurrencyWithPreference(n: number | null | undefined, p: FormatPreferences, currency?: string | null): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '-';
  try {
    return new Intl.NumberFormat(p.locale, { style: 'currency', currency: currency || p.currency }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency || p.currency}`;
  }
}
export function formatDateWithPreference(v: DateInput, p: FormatPreferences): string {
  const d = toDate(v);
  return d ? new Intl.DateTimeFormat(p.locale, { dateStyle: 'medium', timeZone: p.timezone }).format(d) : '-';
}
/** Calendar dates (`YYYY-MM-DD`, no time) are formatted in UTC so they never shift a day. */
export function formatCalendarDateWithPreference(v: DateInput, p: FormatPreferences): string {
  const d = toDate(v);
  return d ? new Intl.DateTimeFormat(p.locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(d) : '-';
}
export function formatTimeWithPreference(v: DateInput, p: FormatPreferences): string {
  const d = toDate(v);
  return d ? new Intl.DateTimeFormat(p.locale, { timeStyle: 'short', timeZone: p.timezone }).format(d) : '-';
}
export function formatDateTimeWithPreference(v: DateInput, p: FormatPreferences): string {
  const d = toDate(v);
  return d ? new Intl.DateTimeFormat(p.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: p.timezone }).format(d) : '-';
}
