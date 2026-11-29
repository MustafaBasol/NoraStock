import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSession } from '../../context/SessionContext';
import { Alert } from './ui';

/** UI gate only — the server enforces authorization on every request. */
export function AdminOnly({ children, platform }: { children: ReactNode; platform?: boolean }) {
  const { t } = useTranslation(['settings']);
  const { isOrgAdmin, user, organization } = useSession();
  const allowed = platform ? user?.isPlatformAdmin === true : isOrgAdmin && !!organization;
  if (!allowed) return <Alert kind="warning">{organization || platform ? t('settings:noPermission') : t('settings:noOrganization')}</Alert>;
  return <>{children}</>;
}
