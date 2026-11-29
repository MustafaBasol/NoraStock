import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, Button, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

export default function ForgotPassword() {
  const { t } = useTranslation(['auth']);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/password-reset/request', { email: email.trim() });
      setSent(true);
    } catch (err) {
      setError(errorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout title={t('auth:forgot.title')} subtitle={t('auth:forgot.subtitle')} footer={<Link to="/login" className="font-semibold text-primary-600 hover:underline">{t('auth:backToLogin')}</Link>}>
      {sent ? (
        <Alert kind="success">{t('auth:forgot.sent')}</Alert>
      ) : (
        <form onSubmit={submit} className="space-y-5" noValidate>
          {error && <Alert>{error}</Alert>}
          <TextField label={t('auth:fields.email')} type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <Button type="submit" loading={busy} className="w-full" disabled={!email}>{t('auth:forgot.submit')}</Button>
        </form>
      )}
    </AuthLayout>
  );
}
