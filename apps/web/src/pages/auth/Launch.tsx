import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { SessionTokensResponse } from '@norastock/contracts';
import { api, setTenantSelection } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, PageLoading } from '../../components/platform/ui';
import { safeNextPath } from '../../lib/safePath';

type LaunchResponse = SessionTokensResponse & { organizationId: string; siteId: string | null; returnPath?: string | null };

/** One-time launch from an integrated product (e.g. NoraMedi): POST /auth/launch {code}. */
export default function Launch() {
  const { t } = useTranslation(['auth']);
  const [params] = useSearchParams();
  const { adoptSession, selectOrganization, selectSite } = useSession();
  const navigate = useNavigate();
  const [failed, setFailed] = useState<'missing' | 'failed' | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // codes are single-use: never post twice (StrictMode)
    started.current = true;
    const code = params.get('code');
    if (!code) { setFailed('missing'); return; }
    void (async () => {
      try {
        const { data } = await api.post<LaunchResponse>('/auth/launch', { code });
        await adoptSession(data);
        if (data.organizationId) {
          setTenantSelection(data.organizationId, data.siteId ?? null);
          await selectOrganization(data.organizationId);
          if (data.siteId) selectSite(data.siteId);
        }
        navigate(safeNextPath(data.returnPath, '/'), { replace: true });
      } catch {
        setFailed('failed');
      }
    })();
  }, [params, adoptSession, selectOrganization, selectSite, navigate]);

  return (
    <AuthLayout title={t('auth:launch.title')}>
      {failed ? (
        <div className="space-y-4">
          <Alert>{failed === 'missing' ? t('auth:launch.missing') : t('auth:launch.expired')}</Alert>
          <Link to="/login" className="block text-center text-sm font-semibold text-primary-600 hover:underline">{t('auth:backToLogin')}</Link>
        </div>
      ) : (
        <PageLoading label={t('auth:launch.working')} />
      )}
    </AuthLayout>
  );
}
