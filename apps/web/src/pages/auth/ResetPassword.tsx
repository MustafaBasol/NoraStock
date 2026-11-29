import { useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, Button, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

export default function ResetPassword() {
  const { t } = useTranslation(['auth']);
  const [params] = useSearchParams();
  // The e-mailed link is /reset-password/<token>; ?token= stays supported.
  const { token: pathToken } = useParams();
  const token = pathToken ?? params.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const short = password.length > 0 && password.length < 10;
  const mismatch = confirm.length > 0 && confirm !== password;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (short || mismatch) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/password-reset/confirm', { token, newPassword: password });
      setDone(true);
    } catch (err) {
      setError(errorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const back = <Link to="/login" className="font-semibold text-primary-600 hover:underline">{t('auth:backToLogin')}</Link>;
  return (
    <AuthLayout title={t('auth:reset.title')} subtitle={t('auth:reset.subtitle')} footer={back}>
      {!token ? (
        <Alert>{t('auth:reset.missingToken')}</Alert>
      ) : done ? (
        <Alert kind="success">{t('auth:reset.done')}</Alert>
      ) : (
        <form onSubmit={submit} className="space-y-5" noValidate>
          {error && <Alert>{error}</Alert>}
          <TextField label={t('auth:fields.newPassword')} type="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} hint={t('auth:passwordHint')} error={short ? t('auth:passwordTooShort') : null} />
          <TextField label={t('auth:fields.confirmPassword')} type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} error={mismatch ? t('auth:passwordMismatch') : null} />
          <Button type="submit" loading={busy} className="w-full" disabled={!password || !confirm}>{t('auth:reset.submit')}</Button>
        </form>
      )}
    </AuthLayout>
  );
}
