import { useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useSession } from '../../context/SessionContext';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, Button, PageLoading, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { safeNextPath } from '../../lib/safePath';

export default function Login() {
  const { t } = useTranslation(['auth']);
  const { login, status } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNextPath(params.get('next'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status === 'loading') return <PageLoading label={t('auth:loading')} />;
  if (status === 'authenticated' && !busy) return <Navigate to={next} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
      navigate(next, { replace: true });
    } catch (err) {
      setError(errorMessage(t, err, 'auth:login.failed'));
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title={t('auth:login.title')}
      subtitle={t('auth:login.subtitle')}
      footer={<>{t('auth:login.noAccount')} <Link to={`/signup${next !== '/' ? `?next=${encodeURIComponent(next)}` : ''}`} className="font-semibold text-primary-600 hover:underline">{t('auth:login.signUp')}</Link></>}
    >
      <form onSubmit={submit} className="space-y-5" noValidate>
        {error && <Alert>{error}</Alert>}
        <TextField label={t('auth:fields.email')} type="email" name="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextField label={t('auth:fields.password')} type="password" name="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <div className="text-right">
          <Link to="/forgot-password" className="text-sm font-medium text-primary-600 hover:underline">{t('auth:login.forgot')}</Link>
        </div>
        <Button type="submit" loading={busy} className="w-full" disabled={!email || !password}>{t('auth:login.submit')}</Button>
      </form>
    </AuthLayout>
  );
}
