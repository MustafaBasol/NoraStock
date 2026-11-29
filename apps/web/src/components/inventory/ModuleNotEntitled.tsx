/**
 * ModuleNotEntitled.tsx — shared "module not enabled" state (US-05.6 UX
 * side). The backend is the real gate: every inventory route enforces
 * requireModuleEntitlement and 403s with `code: 'MODULE_NOT_ENTITLED'` when a
 * clinic's Stok module is off. Every inventory page in this workstream
 * catches that code (via `isModuleNotEntitledError`) and renders this
 * component instead of a generic error toast, per the contract's explicit
 * UX requirement.
 */

import { PackageX } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** True when an axios error is the backend's module-not-entitled 403. */
export function isModuleNotEntitledError(err: unknown): boolean {
  const code = (err as { response?: { data?: { code?: string } } } | undefined)?.response?.data?.code;
  return code === 'MODULE_NOT_ENTITLED';
}

export default function ModuleNotEntitled() {
  const { t } = useTranslation('inventory');
  return (
    <div className="card p-8 text-center">
      <div className="w-14 h-14 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto mb-4">
        <PackageX size={26} className="text-gray-400" />
      </div>
      <p className="text-gray-900 dark:text-white font-semibold">{t('errors.moduleNotEntitledTitle')}</p>
      <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-md mx-auto">
        {t('errors.moduleNotEntitled')}
      </p>
    </div>
  );
}
