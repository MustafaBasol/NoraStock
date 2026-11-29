import type { ReactNode } from 'react';
import { Boxes } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { LOCALES } from './roles';

export function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: string; children: ReactNode; footer?: ReactNode }) {
  const { t, i18n } = useTranslation(['auth']);
  const current = (i18n.resolvedLanguage ?? i18n.language ?? 'en').slice(0, 2);
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F8FAFC] p-4">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mb-5 flex items-center justify-center gap-2.5">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary-600 text-white shadow-sm"><Boxes size={24} aria-hidden /></span>
            <span className="text-left leading-tight">
              <span className="block text-xl font-bold text-gray-900">NoraStock</span>
              <span className="block text-xs text-gray-500">{t('auth:brand.byPeaknova')}</span>
            </span>
          </div>
          <h1 className="text-3xl font-bold text-gray-900">{title}</h1>
          {subtitle && <p className="mt-2 text-gray-500">{subtitle}</p>}
        </div>
        <div className="rounded-3xl border border-gray-100 bg-white p-6 shadow-xl shadow-gray-200/50 sm:p-8">{children}</div>
        {footer && <div className="mt-6 text-center text-sm text-gray-500">{footer}</div>}
        <div className="mt-6 flex justify-center gap-1" role="group" aria-label={t('auth:language')}>
          {LOCALES.map((l) => (
            <button key={l} type="button" onClick={() => void i18n.changeLanguage(l)} aria-pressed={current === l}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium uppercase focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${current === l ? 'bg-primary-50 text-primary-700' : 'text-gray-500 hover:bg-gray-100'}`}>
              {l}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
