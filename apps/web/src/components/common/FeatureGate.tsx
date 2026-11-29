import { Lock } from 'lucide-react';
import { Navigate, Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { FeatureKeyName } from '@norastock/contracts';
import { useSession } from '../../context/SessionContext';

/**
 * UX gate for a route subtree keyed on an entitlement feature. NOT the
 * authorization: the API enforces entitlements and permissions on every call
 * (403 MODULE_NOT_ENTITLED); this only avoids rendering a page of failing requests.
 *  - `inventory` is the base module (stock management) and never upsells.
 *  - a missing paid feature sends the user to the locked upsell page.
 */
export default function FeatureGate({ feature, to = '/inventory/pro-upsell' }: { feature: FeatureKeyName; to?: string }) {
  const { hasFeature } = useSession();
  if (hasFeature(feature)) return <Outlet />;
  return <Navigate to={to} replace />;
}

/** Inline notice for a locked area (used when there is no sensible redirect). */
export function FeatureLockedNotice() {
  const { t } = useTranslation('common');
  return (
    <div className="card mx-auto mt-10 max-w-md p-8 text-center" data-testid="feature-locked">
      <Lock className="mx-auto mb-3 text-gray-400" size={26} aria-hidden="true" />
      <p className="font-semibold text-gray-900 dark:text-white">{t('featureLocked')}</p>
      <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t('featureLockedBody')}</p>
    </div>
  );
}
