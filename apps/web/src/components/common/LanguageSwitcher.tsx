import { Languages } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { LANGUAGE_LABELS, SUPPORTED_LANGUAGES, normalizeLanguage, setLanguage } from '../../i18n';

export default function LanguageSwitcher({ className = '' }: { className?: string }) {
  const { t, i18n } = useTranslation('common');
  const current = normalizeLanguage(i18n.language) ?? 'en';
  return (
    <label className={`inline-flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-300 ${className}`}>
      <Languages size={16} aria-hidden="true" />
      <span className="sr-only">{t('language')}</span>
      <select
        value={current}
        onChange={(e) => void setLanguage(e.target.value as (typeof SUPPORTED_LANGUAGES)[number])}
        className="rounded-lg border border-gray-300 bg-white px-2 py-1 text-sm dark:border-gray-600 dark:bg-gray-800"
        data-testid="language-switcher"
      >
        {SUPPORTED_LANGUAGES.map((l) => (
          <option key={l} value={l}>{LANGUAGE_LABELS[l]}</option>
        ))}
      </select>
    </label>
  );
}
