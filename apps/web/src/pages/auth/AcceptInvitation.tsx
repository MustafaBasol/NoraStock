import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { SessionTokensResponse } from '@norastock/contracts';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, Button, PageLoading, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

type Preview = { organizationName: string; role: string; emailMasked: string; expiresAt: string };

export default function AcceptInvitation() {
  const { t } = useTranslation(['auth', 'settings']);
  const { token = '' } = useParams();
  const { status, adoptSession, user } = useSession();
  const navigate = useNavigate();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.get<Preview>(`/invitations/${encodeURIComponent(token)}`)
      .then((r) => { if (alive) setPreview(r.data); })
      .catch((e) => { if (alive) setLoadError(errorMessage(t, e, 'auth:invite.invalid')); });
    return () => { alive = false; };
  }, [token, t]);

  const accept = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const { data } = await api.post<SessionTokensResponse>(`/invitations/${encodeURIComponent(token)}/accept`, body);
      await adoptSession(data);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(t, err));
      setBusy(false);
    }
  };

  const submitNew = (e: FormEvent) => { e.preventDefault(); void accept({ name: name.trim(), password }); };
  const short = password.length > 0 && password.length < 10;

  if (status === 'loading' || (!preview && !loadError)) return <PageLoading label={t('auth:loading')} />;

  return (
    <AuthLayout title={t('auth:invite.title')} subtitle={preview ? t('auth:invite.subtitle', { organization: preview.organizationName }) : undefined}>
      {loadError || !preview ? (
        <div className="space-y-4">
          <Alert>{loadError ?? t('auth:invite.invalid')}</Alert>
          <Link to="/login" className="block text-center text-sm font-semibold text-primary-600 hover:underline">{t('auth:backToLogin')}</Link>
        </div>
      ) : (
        <div className="space-y-5">
          <dl className="space-y-2 rounded-xl bg-gray-50 p-4 text-sm">
            <div className="flex justify-between gap-3"><dt className="text-gray-500">{t('auth:invite.organization')}</dt><dd className="font-medium text-gray-900">{preview.organizationName}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-gray-500">{t('auth:invite.role')}</dt><dd className="font-medium text-gray-900">{t(`settings:roles.${preview.role}`, { defaultValue: preview.role })}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-gray-500">{t('auth:fields.email')}</dt><dd className="font-medium text-gray-900">{preview.emailMasked}</dd></div>
          </dl>
          {error && <Alert>{error}</Alert>}
          {status === 'authenticated' ? (
            <div className="space-y-3">
              <p className="text-sm text-gray-600">{t('auth:invite.signedInAs', { email: user?.email ?? '' })}</p>
              <Button className="w-full" loading={busy} onClick={() => void accept({})}>{t('auth:invite.acceptExisting')}</Button>
            </div>
          ) : (
            <form onSubmit={submitNew} className="space-y-4" noValidate>
              <TextField label={t('auth:fields.name')} autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />
              <TextField label={t('auth:fields.password')} type="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} hint={t('auth:passwordHint')} error={short ? t('auth:passwordTooShort') : null} />
              <Button type="submit" className="w-full" loading={busy} disabled={!name || !password || short}>{t('auth:invite.accept')}</Button>
              <p className="text-center text-sm text-gray-500">{t('auth:invite.haveAccount')} <Link to={`/login?next=${encodeURIComponent(`/invite/${token}`)}`} className="font-semibold text-primary-600 hover:underline">{t('auth:login.submit')}</Link></p>
            </form>
          )}
        </div>
      )}
    </AuthLayout>
  );
}
