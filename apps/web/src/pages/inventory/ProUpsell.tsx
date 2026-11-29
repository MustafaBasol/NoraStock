/**
 * ProUpsell.tsx — EPIC-05-UX-002 "Stok ve Tedarik Pro" locked upsell page.
 *
 * Reachable ONLY via the single locked sidebar entry shown to management
 * roles when the inventory module is NOT entitled for the clinic (see
 * MainLayout.tsx). Deliberately calls no inventory API — this page renders
 * from static copy alone, so a clinic without the module never triggers a
 * 403 just by looking at what the module offers.
 *
 * No self-activation: per the workstream contract, only the Platform Admin
 * can turn ClinicModuleEntitlement on. This page's only CTA is "contact
 * your platform administrator" — no pricing, no in-app toggle.
 *
 * NOT mounted under RequireInventoryModule in App.tsx (that guard redirects
 * away exactly when the module is disabled, which is the one case this page
 * exists for) — it sits alongside the legacy /inventory route instead.
 */

import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';

export default function ProUpsell() {
  const { t } = useTranslation('inventory');

  return (
    <div className="max-w-2xl mx-auto">
      <div className="card p-8 text-center">
        <div className="w-14 h-14 bg-indigo-100 dark:bg-indigo-900 rounded-full flex items-center justify-center mx-auto mb-4">
          <Sparkles size={26} className="text-indigo-600 dark:text-indigo-400" />
        </div>
        <h1 className="text-xl font-bold text-gray-900 dark:text-white mb-2">{t('proUpsell.title')}</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-6">{t('proUpsell.description')}</p>

        <ul className="text-sm text-left text-gray-600 dark:text-gray-300 space-y-2 mb-6 inline-block">
          <li>• {t('proUpsell.features.dashboard')}</li>
          <li>• {t('proUpsell.features.lots')}</li>
          <li>• {t('proUpsell.features.custody')}</li>
          <li>• {t('proUpsell.features.procurement')}</li>
        </ul>

        <p className="text-xs text-gray-400">{t('proUpsell.activationNote')}</p>
      </div>
    </div>
  );
}
