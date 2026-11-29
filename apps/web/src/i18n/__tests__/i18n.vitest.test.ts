import { afterEach, describe, expect, it } from 'vitest';
import i18n, { FALLBACK_LANGUAGE, LANGUAGE_STORAGE_KEY, buildResources, detectLanguage, normalizeLanguage, setLanguage } from '../index';

afterEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage('en');
});

describe('i18n bootstrap', () => {
  it('loads every namespace file of every language eagerly (namespace = file name)', () => {
    const r = buildResources();
    for (const lang of ['en', 'tr', 'de', 'fr']) {
      expect(Object.keys(r[lang])).toEqual(expect.arrayContaining(['common', 'inventory', 'auth', 'settings']));
    }
    expect(i18n.exists('inventory:nav.pro.overview', { lng: 'tr' })).toBe(true);
  });

  it('falls back to English', () => {
    expect(FALLBACK_LANGUAGE).toBe('en');
    expect(i18n.options.fallbackLng).toEqual(['en']);
  });

  it('language order: user locale -> localStorage -> navigator -> en', () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'de');
    expect(detectLanguage('fr-CA')).toBe('fr');
    expect(detectLanguage(null)).toBe('de');
    localStorage.clear();
    expect(detectLanguage('xx')).toBe(normalizeLanguage(navigator.language) ?? 'en');
  });

  it('setLanguage switches the active language and remembers it', async () => {
    await setLanguage('tr');
    expect(i18n.language).toBe('tr');
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('tr');
    expect(i18n.t('common:logout')).toBe('Çıkış');
  });
});
