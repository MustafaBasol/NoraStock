/**
 * i18n bootstrap. EVERY `src/locales/<lang>/<namespace>.json` is loaded eagerly
 * (namespace = file name), so a new namespace file is picked up automatically.
 * Language order: signed-in user's locale -> localStorage -> navigator -> 'en'.
 */
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

export const SUPPORTED_LANGUAGES = ['en', 'tr', 'de', 'fr'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export const FALLBACK_LANGUAGE: SupportedLanguage = 'en';
export const LANGUAGE_STORAGE_KEY = 'norastock.language';
export const LANGUAGE_LABELS: Record<SupportedLanguage, string> = { en: 'English', tr: 'Türkçe', de: 'Deutsch', fr: 'Français' };

const modules = import.meta.glob('../locales/*/*.json', { eager: true, import: 'default' }) as Record<string, Record<string, unknown>>;

export function buildResources(mods: Record<string, Record<string, unknown>> = modules) {
  const resources: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const [path, json] of Object.entries(mods)) {
    const m = /locales\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (!m) continue;
    (resources[m[1]] ??= {})[m[2]] = json;
  }
  return resources;
}

export function normalizeLanguage(raw: string | null | undefined): SupportedLanguage | null {
  if (!raw) return null;
  const base = raw.toLowerCase().split(/[-_]/)[0];
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(base) ? (base as SupportedLanguage) : null;
}

function readStored(): string | null {
  try { return localStorage.getItem(LANGUAGE_STORAGE_KEY); } catch { return null; }
}

export function detectLanguage(userLocale?: string | null): SupportedLanguage {
  return normalizeLanguage(userLocale)
    ?? normalizeLanguage(readStored())
    ?? normalizeLanguage(typeof navigator !== 'undefined' ? navigator.language : null)
    ?? FALLBACK_LANGUAGE;
}

const resources = buildResources();

/** Resolves once the bundles are loaded (resources are bundled, so this is effectively immediate). */
export const i18nReady: Promise<unknown> = i18n.isInitialized ? Promise.resolve() : (
  i18n.use(initReactI18next).init({
    resources,
    lng: detectLanguage(),
    fallbackLng: FALLBACK_LANGUAGE,
    supportedLngs: [...SUPPORTED_LANGUAGES],
    ns: Object.keys(resources[FALLBACK_LANGUAGE] ?? {}),
    defaultNS: 'common',
    interpolation: { escapeValue: false },
    returnNull: false,
  })
);

export async function setLanguage(lang: SupportedLanguage): Promise<void> {
  try { localStorage.setItem(LANGUAGE_STORAGE_KEY, lang); } catch { /* ignore */ }
  await i18n.changeLanguage(lang);
  if (typeof document !== 'undefined') document.documentElement.lang = lang;
}

export default i18n;
