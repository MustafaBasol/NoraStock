import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, PageLoading } from '../../components/platform/ui';

/** E-mail verification link target: POST /auth/email-verification/confirm {token} (single use). */
export default function VerifyEmail() {
  const { t } = useTranslation(['auth']);
  const { token = '' } = useParams();
  const [state, setState] = useState<'pending' | 'done' | 'failed'>('pending');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // tokens are single-use: never post twice (StrictMode)
    started.current = true;
    void (async () => {
      try {
        await api.post('/auth/email-verification/confirm', { token });
        setState('done');
      } catch {
        setState('failed');
      }
    })();
  }, [token]);

  const next = <Link to="/" className="font-semibold text-primary-600 hover:underline">{t('auth:verifyEmail.continue')}</Link>;
  return (
    <AuthLayout title={t('auth:verifyEmail.title')} subtitle={t('auth:verifyEmail.subtitle')} footer={next}>
      {state === 'pending' ? <PageLoading label={t('auth:verifyEmail.subtitle')} /> : state === 'done' ? <Alert kind="success">{t('auth:verifyEmail.done')}</Alert> : <Alert>{t('auth:verifyEmail.failed')}</Alert>}
    </AuthLayout>
  );
}
