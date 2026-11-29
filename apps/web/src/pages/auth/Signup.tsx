import { useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { SessionTokensResponse } from '@norastock/contracts';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, Button, PageLoading, SelectField, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { INDUSTRIES, LOCALES } from '../../components/platform/roles';
import { safeNextPath } from '../../lib/safePath';

export default function Signup() {
  const { t, i18n } = useTranslation(['auth', 'settings']);
  const { adoptSession, status } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNextPath(params.get('next'));
  const initialLocale = (i18n.resolvedLanguage ?? 'en').slice(0, 2);
  const [form, setForm] = useState({ name: '', email: '', password: '', organizationName: '', industry: 'GENERIC', locale: (LOCALES as readonly string[]).includes(initialLocale) ? initialLocale : 'en' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const weak = form.password.length > 0 && form.password.length < 10;

  if (status === 'loading') return <PageLoading label={t('auth:loading')} />;
  if (status === 'authenticated' && !busy) return <Navigate to={next} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || weak) return;
    setBusy(true);
    setError(null);
    try {
      const { data } = await api.post<SessionTokensResponse>('/auth/signup', { ...form, name: form.name.trim(), email: form.email.trim(), organizationName: form.organizationName.trim() });
      await adoptSession(data);
      void i18n.changeLanguage(form.locale);
      navigate(next, { replace: true });
    } catch (err) {
      setError(errorMessage(t, err));
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title={t('auth:signup.title')}
      subtitle={t('auth:signup.subtitle')}
      footer={<>{t('auth:signup.haveAccount')} <Link to="/login" className="font-semibold text-primary-600 hover:underline">{t('auth:signup.signIn')}</Link></>}
    >
      <form onSubmit={submit} className="space-y-4" noValidate>
        {error && <Alert>{error}</Alert>}
        <TextField label={t('auth:fields.name')} autoComplete="name" required value={form.name} onChange={set('name')} />
        <TextField label={t('auth:fields.email')} type="email" autoComplete="email" required value={form.email} onChange={set('email')} />
        <TextField label={t('auth:fields.password')} type="password" autoComplete="new-password" required value={form.password} onChange={set('password')} hint={t('auth:passwordHint')} error={weak ? t('auth:passwordTooShort') : null} />
        <TextField label={t('auth:fields.organizationName')} required value={form.organizationName} onChange={set('organizationName')} />
        <SelectField label={t('auth:fields.industry')} value={form.industry} onChange={set('industry')}>
          {INDUSTRIES.map((i) => <option key={i} value={i}>{t(`settings:industries.${i}`)}</option>)}
        </SelectField>
        <SelectField label={t('auth:fields.language')} value={form.locale} onChange={set('locale')}>
          {LOCALES.map((l) => <option key={l} value={l}>{t(`settings:languages.${l}`)}</option>)}
        </SelectField>
        <Button type="submit" loading={busy} className="w-full" disabled={!form.name || !form.email || !form.password || !form.organizationName}>{t('auth:signup.submit')}</Button>
      </form>
    </AuthLayout>
  );
}
